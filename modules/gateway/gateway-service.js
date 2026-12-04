import ApiError from "../../utils/api-error.js";
import dotenv from "dotenv";
import GatewayValidator from "./gateway-validator.js";
import OpenMRSLocationRepository from "../openmrs/location/openmrs-location-repository.js";
import TeamRepository from "../openmrs/team/openmrs-team-repository.js";
import openmrsApiClient from "../../utils/openmrs-api-client.js";
import TeamMemberRepository from "../openmrs/team-member/openmrs-team-member-repository.js";
import MemberRoleRepository from "../openmrs/member-role/openmrs-member-role-repository.js";
import EmailService from "../../utils/email-service.js";
import ApiLogger from "../../utils/api-logger.js";
import GenerateActivationSlug from "../../utils/generate-activation-slug.js";
import GenerateSwahiliPassword from "../../utils/generate-swahili-password.js";
import CHWEligibilityStatuses from "./helpers/chw-eligibility-statuses.js";
import PayloadContent from "./helpers/payload-content.js";
import OpenmrsHelper from "./helpers/openmrs-helper.js";
import LocationResolver from "./helpers/location-resolver.js";
import TeamMemberService from "../openmrs/team-member/openmrs-team-member-service.js";
import mysqlClient from "../../utils/mysql-client.js";
import { FfarsSignature } from "../../utils/ffars-signature.js";
import prisma from "../../config/prisma.js";
import UserService from "../user/user-service.js";
import { formatNin, ninsMatch, normalizeHrhisPayloadNins } from "../../utils/nin-format.js";

dotenv.config();

class GatewayService {
  static buildUsernameFromPhoneNumber(phoneNumber, firstName = "", lastName = "") {
    return phoneNumber && phoneNumber.startsWith("+255")
      ? phoneNumber.replace("+255", "0")
      : (firstName.substring(0, 2) + lastName.substring(0, 2)).toLowerCase();
  }

  static genderToSexLabel(gender) {
    if (gender === "M") return "MALE";
    if (gender === "F") return "FEMALE";
    return gender || null;
  }

  static recordFieldChange(fieldChanges, field, oldValue, newValue) {
    const oldNorm = oldValue === undefined || oldValue === "" ? null : oldValue;
    const newNorm = newValue === undefined || newValue === "" ? null : newValue;
    if (oldNorm === newNorm) return;
    fieldChanges[field] = { old: oldNorm, new: newNorm };
  }

  static ensureOpenMrsResponse(response, action) {
    if (!response || response.isAxiosError || response.response) {
      const message = response?.response?.data?.error?.message || response?.message || "Unknown OpenMRS error";
      throw new ApiError(`${action}: ${message}`, response?.response?.status || 500, 5);
    }

    return response;
  }

  /**
   * True when the OpenMRS team member UUID still resolves (not voided/deleted).
   */
  static async openMrsTeamMemberExists(openMrsUuid) {
    return TeamMemberRepository.openMrsTeamMemberExists(openMrsUuid);
  }

  static async assertUsernameAvailableForUser(username, userUuid) {
    const existingUsers = await openmrsApiClient.get("user", {
      q: username,
      v: "custom:(uuid,username,retired)",
    });
    GatewayService.ensureOpenMrsResponse(existingUsers, `Unable to check username availability for ${username}`);

    const duplicateUser = existingUsers?.results?.find((user) => user.username === username && user.uuid !== userUuid);
    if (duplicateUser) {
      throw new ApiError(`Username ${username} is already assigned to another OpenMRS user.`, 409, 6);
    }
  }

  static async updateOpenMrsUserUsername(userUuid, username) {
    if (!userUuid) {
      throw new ApiError("Cannot update CHW username because userUuid is missing.", 400, 7);
    }

    await GatewayService.assertUsernameAvailableForUser(username, userUuid);
    const updatedUser = await openmrsApiClient.post(`user/${userUuid}`, {
      username,
      systemId: username,
    });

    return GatewayService.ensureOpenMrsResponse(updatedUser, `Unable to update OpenMRS username for user ${userUuid}`);
  }

  static async upsertPersonAttribute(personUuid, existingPerson, attributeTypeUuid, value, label) {
    if (!attributeTypeUuid) {
      throw new ApiError(`${label} attribute type UUID is not configured.`, 500, 5);
    }

    const newValue = value.trim();
    const existingAttribute = (existingPerson.attributes || []).find((attr) => attr.attributeType?.uuid === attributeTypeUuid && !attr.voided);
    const existingValue = existingAttribute?.value?.trim();

    if (!existingAttribute) {
      const createdAttribute = await openmrsApiClient.post(`person/${personUuid}/attribute`, {
        attributeType: attributeTypeUuid,
        value: newValue,
      });
      GatewayService.ensureOpenMrsResponse(createdAttribute, `Unable to create ${label} attribute for person ${personUuid}`);
      return true;
    }

    if (existingValue !== newValue) {
      const updatedAttribute = await openmrsApiClient.post(`person/${personUuid}/attribute/${existingAttribute.uuid}`, {
        value: newValue,
      });
      GatewayService.ensureOpenMrsResponse(updatedAttribute, `Unable to update ${label} attribute for person ${personUuid}`);
      return true;
    }

    return false;
  }

  // Generate message ID
  static async generateMessageId() {
    const now = new Date();

    const yyyy = now.getFullYear();
    const MM = String(now.getMonth() + 1).padStart(2, "0");
    const dd = String(now.getDate()).padStart(2, "0");

    const HH = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    const ss = String(now.getSeconds()).padStart(2, "0");
    const SSS = String(now.getMilliseconds()).padStart(3, "0");

    return `${yyyy}-${MM}-${dd} ${HH}:${mm}:${ss}${SSS}`;
  }

  // Get CHW monthly status by HFR code

  static async getChwMonthlyStatus(req, res, next) {
    try {
      const { message, signature } = req.body;
      if (!message || !message.header || !message.body) {
        throw new CustomError("Both message body and header are required for verification.", 400);
      }
      if (!signature) {
        throw new CustomError("Signature is required for verification.", 400);
      }
      const isVerified = await GatewayService.verifyMessageFromFfars(message, signature);
      // @TODO: Uncomment this when signature verification is needed
      // if (!isVerified) {
      //   throw new ApiError("Signature verification failed. Invalid message signature.", 401, 1);
      // }

      const body = req.body.message.body;
      const month = body.month;
      const year = body.year;

      GatewayValidator.validateMonthAndYear(month, year);
      const hfrCode = body.FacilityCode;
      const teamMembers = await TeamMemberRepository.getTeamMembersByLocationHfrCode(hfrCode);

      if (!teamMembers) {
        throw new ApiError("CHW monthly activity statistics not found.", 404, 5);
      }

      console.log("🔄 Getting monthly status for team members...");
      const payload = await CHWEligibilityStatuses.get(month, year, teamMembers);
      console.log("✅ Statuses obtained and sent!");

      await ApiLogger.log(req, payload);

      return payload;
    } catch (error) {
      await ApiLogger.log(req, { statusCode: error.statusCode || 500, body: error.message });
      if (!(error instanceof ApiError)) {
        throw new ApiError(error.message, 500, 5);
      }
      throw error;
    }
  }

  /**
   * Notify a CHW by email when credential-related fields change.
   * Always emails the current (post-update) address when email/phone/username changed.
   */
  static async notifyChwOfCredentialChanges(member, updatedFields) {
    const credentialFields = ["email", "phoneNumber", "username"];
    const changed = credentialFields.filter((field) => updatedFields.includes(field));
    if (!changed.length || !member?.email) {
      return;
    }

    const username = member.username || "";
    const phone = member.phoneNumber || "";
    const email = member.email;
    const name = [member.firstName, member.lastName].filter(Boolean).join(" ") || "WAJA";

    try {
      await EmailService.sendEmail({
        to: email,
        subject: "Taarifa ya Mabadiliko ya Akaunti ya UCS/WAJA",
        text:
          `Habari ${name},\n\n` +
          `Taarifa zako za akaunti ya UCS/WAJA zimebadilishwa.\n` +
          `Barua pepe: ${email}\n` +
          `Namba ya simu: ${phone}\n` +
          `Jina la mtumiaji: ${username}\n\n` +
          `Ikiwa hukuomba mabadiliko haya, tafadhali wasiliana na mratibu wa afya-jamii wa halmashauri yako.`,
        html:
          `<p>Habari <strong>${name}</strong>,</p>` +
          `<p>Taarifa zako za akaunti ya UCS/WAJA zimebadilishwa.</p>` +
          `<ul>` +
          `<li>Barua pepe: <strong>${email}</strong></li>` +
          `<li>Namba ya simu: <strong>${phone}</strong></li>` +
          `<li>Jina la mtumiaji: <strong>${username}</strong></li>` +
          `</ul>` +
          `<p>Ikiwa hukuomba mabadiliko haya, tafadhali wasiliana na mratibu wa afya-jamii wa halmashauri yako.</p>`,
      });
      console.log(`✅ Credential-change email sent to ${email} (fields: ${changed.join(", ")})`);
    } catch (emailError) {
      // Do not roll back the demographic update if notification fails.
      console.error(`⚠️ Failed to send credential-change email to ${email}:`, emailError.message);
    }
  }

  /**
   * Apply demographic updates for a single existing CHW (by NIN).
   * Shared by /chw/update and by /chw/register when the NIN already exists.
   * @returns {Promise<{ message: string, nin: string, personUuid: string, updatedFields: string[], fieldChanges: Object, member: Object }>}
   */
  static async applyChwDemographicUpdate(req, res, next, chw, teamMember, { skipSideEffects = false } = {}) {
    const canonicalNin = formatNin(chw.NIN);
    if (canonicalNin) chw.NIN = canonicalNin;

    const teamMemberDetails = await openmrsApiClient.get(`team/teammember/${teamMember.openMrsUuid}`, {
      v: "custom:(uuid,person:(uuid))",
    });
    GatewayService.ensureOpenMrsResponse(teamMemberDetails, `Unable to fetch team member ${teamMember.openMrsUuid}`);

    const personUuid = teamMemberDetails.person?.uuid;
    if (!personUuid) {
      throw new ApiError(`Person UUID not found for NIN ${chw.NIN}`, 400, 7);
    }

    const existingPerson = await openmrsApiClient.get(`person/${personUuid}`, {
      v: "full",
    });
    GatewayService.ensureOpenMrsResponse(existingPerson, `Unable to fetch person ${personUuid}`);

    const personUpdatePayload = {};
    const updatedFields = [];
    const fieldChanges = {};

    if (canonicalNin && ninsMatch(teamMember.NIN, canonicalNin)) {
      const ninAttributeTypeUuid = process.env.NIN_ATTRIBUTE_TYPE_UUID;
      const existingNinAttr = ninAttributeTypeUuid
        ? (existingPerson.attributes || []).find((attr) => attr.attributeType?.uuid === ninAttributeTypeUuid && !attr.voided)
        : null;
      const openMrsNin = existingNinAttr?.value?.trim() || null;
      const localNin = teamMember.NIN?.trim() || null;
      const openMrsNeedsDashes = Boolean(openMrsNin && openMrsNin !== canonicalNin);
      const localNeedsDashes = Boolean(localNin && localNin !== canonicalNin);

      if (openMrsNeedsDashes) {
        await GatewayService.upsertPersonAttribute(personUuid, existingPerson, ninAttributeTypeUuid, canonicalNin, "NIN");
      }
      if (localNeedsDashes || openMrsNeedsDashes) {
        await TeamMemberRepository.alignNinFormatting(teamMember, canonicalNin);
      }
      if (localNeedsDashes) {
        updatedFields.push("NIN");
        GatewayService.recordFieldChange(fieldChanges, "NIN", localNin, canonicalNin);
        teamMember.NIN = canonicalNin;
      }
    }
    const emailAttributeTypeUuid = process.env.EMAIL_ATTRIBUTE_TYPE_UUID || "c60b17ba-1c41-454b-89a1-6c329c75417e";
    const phoneNumberAttributeTypeUuid = process.env.PHONE_NUMBER_ATTRIBUTE_TYPE_UUID || "c1aa993d-251b-4295-9e58-4c5d8a73397e";
    let currentUsername = teamMember.username;

    if (chw.sex && (chw.sex.toUpperCase() === "MALE" || chw.sex.toUpperCase() === "FEMALE")) {
      const gender = chw.sex.toUpperCase() === "MALE" ? "M" : "F";
      if (gender !== existingPerson.gender) {
        personUpdatePayload.gender = gender;
        updatedFields.push("sex");
        GatewayService.recordFieldChange(
          fieldChanges,
          "sex",
          GatewayService.genderToSexLabel(existingPerson.gender),
          chw.sex.toUpperCase()
        );
      }
    }

    const existingName = existingPerson.preferredName || {};
    const nameUpdate = {};
    let nameChanged = false;

    if (chw.firstName && chw.firstName !== existingName.givenName) {
      nameUpdate.givenName = chw.firstName;
      updatedFields.push("firstName");
      nameChanged = true;
      GatewayService.recordFieldChange(fieldChanges, "firstName", existingName.givenName || null, chw.firstName);
    }
    if (chw.middleName !== undefined && chw.middleName !== existingName.middleName) {
      nameUpdate.middleName = chw.middleName;
      updatedFields.push("middleName");
      nameChanged = true;
      GatewayService.recordFieldChange(fieldChanges, "middleName", existingName.middleName ?? null, chw.middleName);
    }
    if (chw.lastName && chw.lastName !== existingName.familyName) {
      nameUpdate.familyName = chw.lastName;
      updatedFields.push("lastName");
      nameChanged = true;
      GatewayService.recordFieldChange(fieldChanges, "lastName", existingName.familyName || null, chw.lastName);
    }

    if (nameChanged) {
      nameUpdate.givenName = nameUpdate.givenName || existingName.givenName || "";
      nameUpdate.middleName = nameUpdate.middleName !== undefined ? nameUpdate.middleName : existingName.middleName || null;
      nameUpdate.familyName = nameUpdate.familyName || existingName.familyName || "";
      personUpdatePayload.names = [nameUpdate];
    }

    if (chw.email) {
      const newEmail = chw.email.trim();
      const existingEmailAttr = (existingPerson.attributes || []).find(
        (attr) => attr.attributeType?.uuid === emailAttributeTypeUuid && !attr.voided
      );
      const oldEmail = teamMember.email?.trim() || existingEmailAttr?.value?.trim() || null;
      const emailChanged = await GatewayService.upsertPersonAttribute(personUuid, existingPerson, emailAttributeTypeUuid, newEmail, "Email");
      if (emailChanged || newEmail !== teamMember.email?.trim()) {
        updatedFields.push("email");
        GatewayService.recordFieldChange(fieldChanges, "email", oldEmail, newEmail);
      }
    }

    if (chw.phoneNumber) {
      const newPhoneNumber = chw.phoneNumber.trim();
      const existingPhoneAttr = (existingPerson.attributes || []).find(
        (attr) => attr.attributeType?.uuid === phoneNumberAttributeTypeUuid && !attr.voided
      );
      const existingOpenMrsPhoneNumber = existingPhoneAttr?.value?.trim();
      const existingLocalPhoneNumber = teamMember.phoneNumber?.trim();
      const phoneNumberChanged = newPhoneNumber !== existingOpenMrsPhoneNumber || newPhoneNumber !== existingLocalPhoneNumber;
      const newUsername = GatewayService.buildUsernameFromPhoneNumber(
        newPhoneNumber,
        chw.firstName ?? teamMember.firstName ?? "",
        chw.lastName ?? teamMember.lastName ?? ""
      );

      if (newUsername !== teamMember.username) {
        await GatewayService.updateOpenMrsUserUsername(teamMember.userUuid, newUsername);
        currentUsername = newUsername;
        updatedFields.push("username");
        GatewayService.recordFieldChange(fieldChanges, "username", teamMember.username || null, newUsername);
      }

      if (phoneNumberChanged) {
        await GatewayService.upsertPersonAttribute(personUuid, existingPerson, phoneNumberAttributeTypeUuid, newPhoneNumber, "Phone number");
        updatedFields.push("phoneNumber");
        GatewayService.recordFieldChange(
          fieldChanges,
          "phoneNumber",
          existingLocalPhoneNumber || existingOpenMrsPhoneNumber || null,
          newPhoneNumber
        );
      }
    }

    if (Object.keys(personUpdatePayload).length > 0) {
      const updatedPerson = await openmrsApiClient.post(`person/${personUuid}`, personUpdatePayload);
      GatewayService.ensureOpenMrsResponse(updatedPerson, `Unable to update person ${personUuid}`);
    }

    const member = {
      identifier: teamMember.identifier,
      firstName: chw.firstName ?? teamMember.firstName,
      middleName: chw.middleName ?? teamMember.middleName,
      lastName: chw.lastName ?? teamMember.lastName,
      email: chw.email ?? teamMember.email,
      phoneNumber: chw.phoneNumber ?? teamMember.phoneNumber,
      personUuid,
      userUuid: teamMember.userUuid,
      username: currentUsername,
      teamUuid: teamMember.teamUuid,
      teamName: teamMember.teamName,
      teamIdentifier: teamMember.teamIdentifier,
      locationUuid: teamMember.locationUuid,
      locationName: teamMember.locationName,
      locationDescription: teamMember.locationDescription,
      openMrsUuid: teamMember.openMrsUuid,
      NIN: chw.NIN,
      updatedAt: new Date(),
    };

    await TeamMemberRepository.upsertTeamMembers([member]);

    const credentialsChanged =
      updatedFields.includes("email") || updatedFields.includes("phoneNumber") || updatedFields.includes("username");

    // Not-yet-activated CHWs: sync pending activation row, invalidate duplicate slugs, resend email.
    let sentActivationResend = false;
    if (!skipSideEffects && credentialsChanged) {
      const refreshed = await UserService.refreshPendingActivationAfterCredentialChange(member, { req });
      if (refreshed.sent) {
        sentActivationResend = true;
      }
    }

    // Already-activated (or no open slug): send a change notification instead.
    if (!skipSideEffects && credentialsChanged && !sentActivationResend) {
      await GatewayService.notifyChwOfCredentialChanges(member, updatedFields);
    }

    return {
      message: updatedFields.length > 0 ? "CHW demographic updated." : "No fields were updated for this CHW.",
      nin: chw.NIN,
      personUuid,
      updatedFields,
      fieldChanges,
      member,
    };
  }

  /**
   * Reassign a CHW's OpenMRS team-member location when HFR is unchanged (same facility).
   * Used by duplicate merge — not for duty-station (HFR) changes.
   */
  static async applyChwLocationAssignmentUpdate(teamMember, incoming, registeredLocationFields) {
    const registeredHfr = String(registeredLocationFields?.hfrCode || "").trim();
    const incomingHfr = String(incoming?.hfrCode || registeredHfr || "").trim();

    if (!registeredHfr) {
      throw new ApiError("Cannot merge location: registered HFR is unknown.", 400, 8);
    }
    if (incomingHfr !== registeredHfr) {
      throw new ApiError(
        "Location merge requires the same HFR as the registered facility. Use HRHIS /chw/station for duty station changes.",
        400,
        9
      );
    }

    const locationCode = String(incoming?.locationCode || "").trim();
    if (!locationCode) {
      throw new ApiError("Location merge requires locationCode in the incoming submission.", 400, 10);
    }

    const resolved = await LocationResolver.resolve(locationCode, incoming?.locationType);
    const currentAssignmentUuid = registeredLocationFields?.assignmentLocationUuid || null;

    if (resolved.uuid === currentAssignmentUuid) {
      return {
        message: "Location assignment already matches.",
        updatedFields: [],
        fieldChanges: {},
        resolvedLocationUuid: resolved.uuid,
      };
    }

    const updateResponse = await openmrsApiClient.post(`team/teammember/${teamMember.openMrsUuid}`, {
      locations: [{ uuid: resolved.uuid }],
    });
    GatewayService.ensureOpenMrsResponse(
      updateResponse,
      `Unable to update team member location ${teamMember.openMrsUuid}`
    );

    const newLocationCode = resolved.locationCode || locationCode;
    const newLocationType = incoming?.locationType ?? resolved.type ?? null;
    const fieldChanges = {
      locationCode: {
        old: registeredLocationFields?.locationCode ?? null,
        new: newLocationCode,
      },
      locationType: {
        old: registeredLocationFields?.locationType ?? null,
        new: newLocationType,
      },
    };

    const openActivation = await prisma.accountActivation.findFirst({
      where: { userUuid: teamMember.userUuid, slugType: "ACTIVATION", isUsed: false },
      select: { id: true },
    });
    if (openActivation) {
      await prisma.accountActivation.update({
        where: { id: openActivation.id },
        data: { locationCode: newLocationCode },
      });
    }

    return {
      message: "CHW location assignment updated.",
      updatedFields: ["locationCode", "locationType"],
      fieldChanges,
      resolvedLocationUuid: resolved.uuid,
    };
  }

  // Register new CHW from HRHIS (or update demographics when NIN already exists)
  static async registerChwFromHrhis(req, res, next) {
    console.log("TASK: Registering CHW from HRHIS...");
    let newPerson = null;
    try {
      const payload = req.body;
      normalizeHrhisPayloadNins(payload);
      GatewayValidator.validateChwDemographics(payload);

      const chw = payload.message.body[0];
      const existingMember = await TeamMemberRepository.getTeamMemberByNin(chw.NIN);

      // Local row exists: update if still present in OpenMRS; otherwise purge
      // orphaned Postgres rows (failed registration + delete_person) and create anew.
      if (existingMember) {
        const existsInOpenMrs = await GatewayService.openMrsTeamMemberExists(existingMember.openMrsUuid);

        if (existsInOpenMrs) {
          console.log(`ℹ️ CHW NIN ${chw.NIN} already exists in OpenMRS — applying as update.`);
          const result = await GatewayService.applyChwDemographicUpdate(req, res, next, chw, existingMember);
          await ApiLogger.log(req, {
            action: "REGISTER_AS_UPDATE",
            nin: chw.NIN,
            updatedFields: result.updatedFields,
            fieldChanges: result.fieldChanges,
          });
          return {
            created: false,
            updated: true,
            message:
              result.updatedFields.length === 0
                ? "No fields were updated for this CHW."
                : "CHW details updated successfully.",
            nin: chw.NIN,
            updatedFields: result.updatedFields,
          };
        }

        console.warn(
          `⚠️ CHW NIN ${chw.NIN} exists locally (openMrsUuid=${existingMember.openMrsUuid}) but not in OpenMRS. ` +
            `Purging local records and re-running registration.`
        );
        await TeamMemberRepository.purgeLocalChwRecords(existingMember);
        await ApiLogger.log(req, {
          action: "REGISTER_PURGE_ORPHAN_AND_RECREATE",
          nin: chw.NIN,
          purgedOpenMrsUuid: existingMember.openMrsUuid,
        });
      }

      // New CHW create path
      const payloadContent = new PayloadContent(payload);
      const validatedContent = await payloadContent.validate();

      // Create a new person and attributes
      newPerson = await OpenmrsHelper.createOpenmrsPerson(payload);

      // Capture the person ID for reverting deletion
      const newPersonId = await openmrsApiClient.get(`person/${newPerson.uuid}`, {
        v: "custom:(id)",
      });
      newPerson.id = newPersonId.id;

      // Create a new OpenMRS user
      const newUser = await OpenmrsHelper.createOpenmrsUser(payload, newPerson);

      // Create a new team member in OpenMRS and in UCS
      const newTeamMember = await TeamMemberService.createTeamMember(newUser, payload, validatedContent, newPerson);

      // Generate an activation slug and record
      const slug = await GenerateActivationSlug.generate(newUser.uuid, payload, newTeamMember, "ACTIVATION", 32);
      const backendUrl = process.env.BACKEND_URL || "https://ucs.moh.go.tz";
      const activationUrl = `${backendUrl}/api/v1/user/chw/activate/${slug}`;

      // Send email to the CHW with their login credentials.
      // Settings location-recovery sets req.hrhisRecovery so we do not block the
      // batch on slow SMTP, and we do not roll back a successful OpenMRS create
      // if mail fails (activation can be resent from Settings).
      const emailPayload = {
        to: payload.message.body[0].email,
        subject: "Kufungua Akaunti ya UCS/WAJA",
        text: `Hongera, umeandikishwa katika mfumo wa UCS. Tafadhali fuata linki hii kuweza kufungua akaunti yako ili uweze kutumia kishkwambi(Tablet) cha kazi: ${activationUrl}. Upatapo kishkwambi chako, tumia namba yako ya simu kama jina la mtumiaji (${newUser.username}).`,
        html: `<h1><strong>Hongera!</strong></h1> <p>Umeandikishwa katika mfumo wa UCS. Tafadhali fuata linki hii kuweza kuhuisha akaunti yako ili uweze kutumia kishkwambi(Tablet) chako.</p>
             <p><a href="${activationUrl}" style="color:#2596be; text-decoration:underline; font-size:1.1rem;">Fungua Akaunti</a></p>
             <p>Upatapo kishkwambi chako, tumia namba yako ya simu kama jina la mtumiaji: <strong>(${newUser.username})</strong>.</p><br>`,
      };

      if (req.hrhisRecovery) {
        EmailService.sendEmail(emailPayload)
          .then(() => console.log(`✅ Recovery activation email sent to ${emailPayload.to}`))
          .catch((emailError) =>
            console.error(
              `⚠️ Recovery created CHW ${chw.NIN} but activation email failed for ${emailPayload.to}:`,
              emailError.message
            )
          );
      } else {
        try {
          await EmailService.sendEmail(emailPayload);
          console.log("✅ Email sent successfully to CHW");
        } catch (emailError) {
          // Delete the created person and user when email sending fails
          if (newPerson && newPerson.id) {
            try {
              await mysqlClient.query("USE openmrs");
              await mysqlClient.query("CALL delete_person(?)", [newPerson.id]);
              console.log(` REVERT: Successfully deleted person with ID: ${newPerson.id} due to email failure`);
            } catch (deleteError) {
              console.error(`❌ Failed to delete person with ID: ${newPerson.id}`, deleteError);
            }
          }

          // Throw the email error to be caught by the outer catch block
          throw new ApiError(`Failed to send activation email: ${emailError.message}`, 500, 5);
        }
      }

      // Log the entire brouhaha
      await ApiLogger.log(req, { member: newTeamMember, slug });
      return {
        created: true,
        updated: false,
        message: "Facility and personnel details processed successfully.",
        nin: chw.NIN,
      };
    } catch (error) {
      await ApiLogger.log(req, { statusCode: error.statusCode || 500, body: error.message });

      // Remove the created person and user if any error occurs
      if (newPerson && newPerson.id) {
        try {
          await mysqlClient.query("USE openmrs");
          await mysqlClient.query("CALL delete_person(?)", [newPerson.id]);
          console.log(`Successfully deleted person with ID: ${newPerson.id}`);
        } catch (deleteError) {
          console.error(`Failed to delete person with ID: ${newPerson.id}`, deleteError);
        }
      }

      console.error("❌ Error while registering CHW from HRHIS:", error.message);

      // Rethrow with CustomError for the controller to catch
      if (!(error instanceof ApiError)) {
        throw new ApiError(error.message, 500, 5);
      }
      throw error;
    }
  }

  /**
   * Build a CHW_DEPLOYMENT payload from a demographic-update CHW object so we can run the normal create flow.
   * Uses optional chw fields when present; otherwise env DEFAULT_PHONE, DEFAULT_HFR_CODE, DEFAULT_LOCATION_CODE, DEFAULT_LOCATION_TYPE.
   */
  static buildDeploymentPayloadFromDemographicUpdate(updatePayload, chw) {
    const hfrCode = chw.hfrCode || process.env.DEFAULT_HFR_CODE;
    const locationCode = chw.locationCode || process.env.DEFAULT_LOCATION_CODE;
    const phoneNumber = chw.phoneNumber || process.env.DEFAULT_PHONE || "+255700000000";
    const locationType = chw.locationType || process.env.DEFAULT_LOCATION_TYPE || "health facility";

    if (!hfrCode || !locationCode) {
      throw new ApiError(
        "Cannot create CHW from demographic update: DEFAULT_HFR_CODE and DEFAULT_LOCATION_CODE (or hfrCode/locationCode in payload) are required when CHW is not found in UCS.",
        400,
        6
      );
    }

    const header = { ...updatePayload.message.header, messageType: "CHW_DEPLOYMENT" };
    const body = [
      {
        firstName: chw.firstName || "Unknown",
        middleName: chw.middleName ?? "",
        lastName: chw.lastName || "Unknown",
        NIN: chw.NIN,
        sex: chw.sex || "MALE",
        email: chw.email || "",
        phoneNumber,
        hfrCode,
        locationCode,
        locationType,
      },
    ];
    return { message: { header, body } };
  }

  // Update CHW demographics from HRHIS
  static async updateChwDemographics(req, res, next) {
    try {
      const payload = req.body;
      normalizeHrhisPayloadNins(payload);

      // Validate the payload
      GatewayValidator.validateChwDemographicUpdate(payload);

      const chwUpdates = Array.isArray(payload.message.body) ? payload.message.body : [payload.message.body];

      const results = [];

      for (const chw of chwUpdates) {
        const teamMember = await TeamMemberRepository.getTeamMemberByNin(chw.NIN);

        if (!teamMember || !teamMember.openMrsUuid) {
          await ApiLogger.log(req, {
            action: "UPDATE_DEMOGRAPHICS_CREATE_FALLBACK",
            reason: "CHW with NIN not found in UCS; attempting create-from-update fallback",
            nin: chw.NIN,
            chw: { NIN: chw.NIN, firstName: chw.firstName, lastName: chw.lastName, email: chw.email },
          });
          console.log(`CHW with NIN ${chw.NIN} not found in UCS; attempting create-from-update fallback.`);

          const deploymentPayload = GatewayService.buildDeploymentPayloadFromDemographicUpdate(payload, chw);
          const createReq = { ...req, body: deploymentPayload };
          await GatewayService.registerChwFromHrhis(createReq, res, next);

          results.push({
            message: "CHW created (was not in UCS).",
            nin: chw.NIN,
            created: true,
          });
          continue;
        }

        const result = await GatewayService.applyChwDemographicUpdate(req, res, next, chw, teamMember);
        await ApiLogger.log(req, {
          action: "UPDATE_DEMOGRAPHICS",
          nin: result.nin,
          updatedFields: result.updatedFields,
          fieldChanges: result.fieldChanges,
        });
        results.push({
          message: result.message,
          nin: result.nin,
          personUuid: result.personUuid,
          updatedFields: result.updatedFields,
          fieldChanges: result.fieldChanges,
        });
      }

      console.log("✅ CHW demographic updates processed.");
      return results;
    } catch (error) {
      console.error("❌ Error in updateChwDemographics:", error.message);
      if (!(error instanceof ApiError)) {
        throw new ApiError(error.message, 500, 5);
      }
      throw error;
    }
  }

  // Change CHW duty station
  static async changeChwDutyStation(req, _res, _next) {
    console.log("🔄 Changing CHW Duty Station...");
    try {
      const payload = req.body;
      normalizeHrhisPayloadNins(payload);

      // Validate payload (e.g., NIN and new HFR code)
      GatewayValidator.validateChwDutyStationChange(payload);

      const chw = payload.message.body[0];
      const existingMember = await TeamMemberRepository.getTeamMemberByNin(chw.NIN);
      const existingHfrCode = await TeamMemberRepository.getLocationHfrCodeByUuid(existingMember.locationUuid);
      console.log("EXISTING HFR", existingHfrCode);
      console.log("INCOMING HFR", chw.newHfrCode);
      // Check if the HFR code is new
      if (existingHfrCode === chw.newHfrCode) {
        throw new ApiError(`This is the current ${existingMember.firstName} ${existingMember.lastName}'s Location. No change!`, 400, 4);
      }

      const newLocation = await OpenMRSLocationRepository.getLocationByHfrCode(chw.newHfrCode);
      if (!newLocation) {
        throw new ApiError(`Invalid HFR code ${chw.newHfrCode}`, 404, 5);
      }

      if (!existingMember || !existingMember.openMrsUuid) {
        throw new ApiError(`CHW with NIN ${chw.NIN} not found.`, 404, 6);
      }

      // 1. Get the existing OpenMRS team member details
      const currentTeamMember = await openmrsApiClient.get(`team/teammember/${existingMember.openMrsUuid}`, {
        v: "full",
      });

      // 2. Void the old team member in OpenMRS
      await openmrsApiClient.post(`team/teammember/${existingMember.openMrsUuid}?!purge`, {
        voided: true,
        voidReason: "Duty-Station-Change",
      });

      // Step 1: Get existing user by username
      const phone = existingMember.phoneNumber;
      const existingUsername =
        phone && phone.startsWith("+255")
          ? phone.replace("+255", "0")
          : (existingMember.firstName?.substring(0, 2) + existingMember.lastName?.substring(0, 2)).toLowerCase() + Math.floor(100 + Math.random() * 900);

      const existingUsers = await openmrsApiClient.get(`user`, {
        q: existingUsername,
        v: "custom:(uuid,username,person:(uuid),retired)",
      });

      const existingUser = existingUsers?.results?.find((user) => user.username === existingUsername);

      // Step 2: Retire the existing user if found and not already retired
      if (existingUser && !existingUser.retired) {
        // 1. Retire the user
        await openmrsApiClient.delete(`user/${existingUser.uuid}?reason=Duty Station Change&purge=true`);
      }

      // Step 3: Create new user (same username, new password, and same person UUID)
      const roleUuid = await MemberRoleRepository.getRoleUuidByRoleName("iCCHW");

      let usernameCounter = await TeamMemberRepository.getUsernameCounterByNin(chw.NIN);
      let counter = usernameCounter?.counter || 0;

      const counterTicker = Number(counter) + 1;
      console.log("COUNTER TICKER", counterTicker);

      await TeamMemberRepository.updateUsernameCounterStats(chw.NIN, counterTicker);

      const newUserObject = {
        username: existingUsername + "_" + counterTicker,
        password: GenerateSwahiliPassword.generate(),
        roles: [roleUuid],
        person: {
          uuid: currentTeamMember.person.uuid,
        },
        systemId: existingUsername + "_" + counterTicker,
      };

      const newUser = await openmrsApiClient.post("user", newUserObject);

      if (!newUser) {
        throw new ApiError("User could not be created after duty station change", 400, 3);
      }

      // Step 4. Check if team exists at new location
      let newTeam = await TeamRepository.getTeamByLocationUuid(newLocation.uuid);
      if (!newTeam) {
        const teamName = newLocation.name + " - " + newLocation.hfrCode + " - Team";
        const teamIdentifier = teamName.replace(/-/g, "").replace(/\s+/g, "").toLowerCase();
        const teamObject = {
          location: newLocation.uuid,
          teamName,
          teamIdentifier,
        };
        newTeam = await openmrsApiClient.post("team/team", teamObject);
        await TeamRepository.upsertTeam(newTeam);
      }

      // Step 5. Create new team member using same person UUID and teamRole
      const newTeamMemberObject = {
        identifier: existingMember.username + "_" + counterTicker + newLocation.hfrCode.replace("-", ""),
        locations: [{ uuid: newLocation.uuid }],
        joinDate: new Date().toISOString().split("T")[0],
        team: { uuid: newTeam.uuid },
        // teamRole: { uuid: currentTeamMember.teamRole?.uuid },
        teamRole: currentTeamMember.teamRole?.uuid,
        person: { uuid: currentTeamMember.person.uuid },
        isDataProvider: "false",
      };

      const newTeamMember = await openmrsApiClient.post("team/teammember", newTeamMemberObject);

      // Step 6. Get updated member details
      const updatedDetails = await openmrsApiClient.get(`team/teammember/${newTeamMember.uuid}`, {
        v: "custom:(uuid,identifier,dateCreated,teamRole,person:(uuid,preferredName:(givenName,middleName,familyName)),team:(uuid,teamName,teamIdentifier,location:(uuid,name,description)))",
      });

      const formatted = {
        identifier: updatedDetails.identifier,
        firstName: updatedDetails.person?.preferredName?.givenName,
        middleName: updatedDetails.person?.preferredName?.middleName,
        lastName: updatedDetails.person?.preferredName?.familyName,
        personUuid: updatedDetails.person?.uuid,
        username: newUser.username,
        userUuid: newUser.uuid,
        NIN: existingMember.NIN,
        phoneNumber: existingMember.phoneNumber,
        email: existingMember.email,
        openMrsUuid: updatedDetails.uuid,
        teamUuid: updatedDetails.team?.uuid,
        teamName: updatedDetails.team?.teamName,
        teamIdentifier: updatedDetails.team?.teamIdentifier,
        locationUuid: updatedDetails.team?.location?.uuid,
        locationName: updatedDetails.team?.location?.name,
        locationDescription: updatedDetails.team?.location?.description,
        roleUuid: updatedDetails.teamRole?.uuid,
        roleName: updatedDetails.teamRole?.name,
        updatedAt: new Date(),
      };

      // Step 7. Update local DB record
      const localUpdated = await TeamMemberRepository.upsertTeamMember(formatted);

      console.log("✅ Duty station changed successfully.");
      await EmailService.sendEmail({
        to: formatted.email,
        subject: "Kubadili Akaunti ya UCS/WAJA",
        text: `Tumepokea maombi ya kuhamisha akaunti yako kutoka kituo ulichokuwa awali ${existingMember.teamName} kwenda kwenye kituo chako kipya cha kazi ${formatted.teamName}. Jina la kutumia kwa akaunti hii ni: ${formatted.username}. Tafadhali tumia link hii hapa chini kuhuisha upya akaunti yako mpya: https://ucs.moh.go.tz/user-management/move?username=${formatted.username}`,
        html: `<p>Tumepokea maombi ya kuhamisha akaunti yako kutoka kituo ulichokuwa awali ${existingMember.teamName} kwenda kwenye kituo chako kipya cha kazi ${formatted.teamName}.</p> <p>Jina la kutumia kwa akaunti hii ni: <em>${formatted.username}</em>.</p> <p>Tafadhali tumia link hii hapa chini kuhuisha upya akaunti yako mpya:</p>
           <p><a href="https://ucs.moh.go.tz/user-management/move?username=${formatted.username}" style="color:#2596be; text-decoration:underline; font-size:1.1rem;">Huisha Akaunti</a></p>`,
      });

      return "CHW duty station changed successfully!";
    } catch (error) {
      console.error("❌ Error in changing duty station:", error.message);
      if (!(error instanceof ApiError)) {
        throw new ApiError(error.message, 500, 5);
      }
      throw error;
    }
  }

  // Random password generator
  static generateRandomPassword() {
    const length = 8;
    const charset = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    let retVal = "";
    for (let i = 0, n = charset.length; i < length; ++i) {
      retVal += charset.charAt(Math.floor(Math.random() * n));
    }
    return retVal;
  }

  // Generate HRHIS Response Parts
  static async generateHrhisReponseParts(req) {
    const header = req.body.message.header;
    // const signature = req.body.signature;
    const responseHeader = {};
    responseHeader.sender = header.receiver;
    responseHeader.receiver = header.sender;
    responseHeader.messageType = header.messageType.endsWith("_REQUEST") ? header.messageType.replace("_REQUEST", "_RESPONSE") : header.messageType + "_RESPONSE";
    responseHeader.messageId = await this.generateMessageId();
    responseHeader.createdAt = new Date().toISOString();
    const responseObject = {};
    responseObject.header = responseHeader;
    // req.signature = signature;

    return responseObject;
  }

  // Test Signature
  static async testSignature() {
    const ffarsSignature = new FfarsSignature();
    const verified = ffarsSignature.test();
    return verified;
  }

  // Verify Message from FFARS
  static async verifyMessageFromFfars(message, signature) {
    const ffarsSignature = new FfarsSignature();
    const isVerified = ffarsSignature.verifyMessageFromFfars(message, signature);
    return isVerified;
  }

  // Verify Message from UCS
  static async verifyMessageFromUcs(message, signature) {
    const ffarsSignature = new FfarsSignature();
    const isVerified = ffarsSignature.verifyMessageFromUcs(message, signature);
    return isVerified;
  }

  // Sign Message
  static async signMessage(message) {
    const ffarsSignature = new FfarsSignature();
    const signature = ffarsSignature.signMessage(message);
    return signature;
  }
}

export default GatewayService;
