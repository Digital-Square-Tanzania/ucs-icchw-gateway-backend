import dotenv from "dotenv";
import { randomUUID } from "crypto";
import pLimit from "p-limit";
import CustomError from "../../../utils/custom-error.js";
import openmrsApiClient from "../../../utils/openmrs-api-client.js";
import TeamRoleRepository from "../team-role/openmrs-team-role-repository.js";
import TeamMemberRepository from "./openmrs-team-member-repository.js";
import mysqlClient from "../../../utils/mysql-client.js";
import ApiError from "../../../utils/api-error.js";
import { CsvProcessor } from "../../../utils/csv-processor.js";
import EmailService from "../../../utils/email-service.js";
import ApiLogger from "../../../utils/api-logger.js";
import OpenmrsHelper from "../../gateway/helpers/openmrs-helper.js";
import prisma from "../../../config/prisma.js";
import WebSocketService from "../../../utils/websocket-service.js";
import {
  extractPersonContactAttributes,
  genderToSexLabel,
} from "../../../utils/person-attribute-helper.js";
import { displayNin, formatNin, ninDigits, ninsMatch } from "../../../utils/nin-format.js";
import ExtractDateFromNIN from "../../../utils/extract-date-from-nin.js";

dotenv.config();

function assertOpenMrs(response, action) {
  if (!response || response.isAxiosError || response.response) {
    const message = response?.response?.data?.error?.message || response?.message || "Unknown OpenMRS error";
    throw new CustomError(`${action}: ${message}`, response?.response?.status || 500);
  }
  return response;
}

function managerLabel(user) {
  if (!user) return null;
  const email = String(user.email || "").trim();
  if (email) return email;
  const name = [user.firstName, user.lastName].filter(Boolean).join(" ").trim();
  return name || null;
}

function buildNinRows(currentNin, history) {
  const current = displayNin(currentNin);
  const active = (history || []).find((row) => !row.voided && current && ninDigits(row.nin) === ninDigits(current));
  const rows = [];
  if (current) {
    rows.push({
      nin: current,
      voided: false,
      updatedBy: managerLabel(active?.updatedBy),
      updatedAt: active?.createdAt || null,
      retiredAt: null,
    });
  }

  const retired = (history || [])
    .filter((row) => row.voided)
    .filter((row) => !current || ninDigits(row.nin) !== ninDigits(current))
    .sort((a, b) => new Date(b.retiredAt || b.createdAt) - new Date(a.retiredAt || a.createdAt));

  for (const row of retired) {
    rows.push({
      nin: displayNin(row.nin) || row.nin,
      voided: true,
      updatedBy: managerLabel(row.updatedBy),
      updatedAt: row.createdAt,
      retiredAt: row.retiredAt,
    });
  }
  return rows;
}

const TEAM_MEMBER_REPRESENTATION =
  "custom:(uuid,identifier,dateCreated,teamRole:(uuid,name),person:(id,uuid,gender,attributes:(uuid,display,value,voided,attributeType:(uuid,display)),preferredName:(givenName,middleName,familyName)),team:(uuid,teamName,teamIdentifier,location:(uuid,name,description)),locations:(uuid))";

class TeamMemberService {
  constructor() {
    this.baseUrl = process.env.OPENMRS_API_URL + "team/teammember";
    this.auth = {
      username: process.env.OPENMRS_API_USERNAME,
      password: process.env.OPENMRS_API_PASSWORD,
    };
  }

  static async getTeamMembers(page = 1, limit = 10, search = null, roleName = null) {
    return await TeamMemberRepository.getTeamMembers(page, limit, search, roleName);
  }

  static async syncTeamMembers(pageSize = 500) {
    const stats = await TeamMemberService.syncTeamMembersFromOpenMrs({ pageSize });
    return stats;
  }

  static formatOpenMrsTeamMember(member) {
    if (!member?.identifier || !member?.uuid || !member?.person) {
      throw new Error("Missing identifier or person data");
    }

    const userDetailsPromise = mysqlClient.query(
      "SELECT user_id, uuid, username, person_id FROM users WHERE person_id = ?",
      [member.person.id]
    );

    return userDetailsPromise.then((userDetails) => {
      if (userDetails.length === 0) {
        throw new Error(`Missing OpenMRS user for team member ${member.uuid}`);
      }

      const { nin, email, phoneNumber } = extractPersonContactAttributes(member.person?.attributes);

      return {
        identifier: member.identifier,
        firstName: member.person?.preferredName?.givenName || "",
        middleName: member.person?.preferredName?.middleName || null,
        lastName: member.person?.preferredName?.familyName || "",
        personUuid: member.person?.uuid,
        openMrsUuid: member.uuid,
        teamUuid: member.team?.uuid || null,
        teamName: member.team?.teamName || null,
        teamIdentifier: member.team?.teamIdentifier || null,
        locationUuid: member.team?.location?.uuid || null,
        locationName: member.team?.location?.name || null,
        locationDescription: member.team?.location?.description || null,
        roleUuid: member.teamRole?.uuid || null,
        roleName: member.teamRole?.name || null,
        NIN: displayNin(nin) || nin,
        email,
        phoneNumber,
        username: userDetails[0].username,
        userUuid: userDetails[0].uuid,
        createdAt: member.dateCreated ? new Date(member.dateCreated) : new Date(),
      };
    });
  }

  static async syncTeamMembersFromOpenMrs({ pageSize = 500, onProgress } = {}) {
    try {
      console.log("🔄 Syncing Team Members from OpenMRS in batches...");

      let fetchedRecords = 0;
      let totalEstimated = 0;
      const stats = {
        fetched: 0,
        upserted: 0,
        skipped: 0,
        errors: 0,
      };
      const concurrency = Math.max(1, parseInt(process.env.P_LIMIT_CONCURRENCY || "10", 10) || 10);
      const limit = pLimit(concurrency);

      const emit = (extra = {}) => {
        onProgress?.({
          phase: "syncing",
          processed: fetchedRecords,
          total: totalEstimated,
          ...stats,
          ...extra,
        });
      };

      emit();

      while (true) {
        const response = await openmrsApiClient.get("team/teammember", {
          v: TEAM_MEMBER_REPRESENTATION,
          startIndex: fetchedRecords,
          limit: pageSize,
        });

        const teamMembers = response.results || [];
        if (typeof response.totalCount === "number") {
          totalEstimated = response.totalCount;
        } else if (totalEstimated === 0 && teamMembers.length > 0) {
          totalEstimated = fetchedRecords + teamMembers.length;
        }

        if (teamMembers.length === 0) {
          break;
        }

        const formattedMembers = [];
        for (const member of teamMembers) {
          try {
            formattedMembers.push(await TeamMemberService.formatOpenMrsTeamMember(member));
          } catch (err) {
            stats.skipped += 1;
            console.warn(` > ⚠️ Skipping team member due to error: ${err.message} (UUID: ${member?.uuid || "N/A"})`);
            emit({
              current: {
                openMrsUuid: member?.uuid || null,
                action: "skip",
                message: err.message,
              },
            });
          }
        }

        const uniqueMembers = [];
        const seenIdentifiers = new Set();
        for (const member of formattedMembers) {
          if (!seenIdentifiers.has(member.identifier)) {
            seenIdentifiers.add(member.identifier);
            uniqueMembers.push(member);
          } else {
            stats.skipped += 1;
          }
        }

        await Promise.allSettled(
          uniqueMembers.map((member) =>
            limit(async () => {
              try {
                await TeamMemberRepository.upsertTeamMember(member);
                stats.upserted += 1;
                emit({
                  current: {
                    openMrsUuid: member.openMrsUuid,
                    username: member.username,
                    name: [member.firstName, member.lastName].filter(Boolean).join(" ") || null,
                    action: "upsert",
                  },
                });
              } catch (err) {
                if (err.code === "P2002") {
                  stats.skipped += 1;
                  return;
                }
                stats.errors += 1;
                console.error(`❌ Error upserting member ${member.identifier}:`, err.message);
                emit({
                  current: {
                    openMrsUuid: member.openMrsUuid,
                    username: member.username,
                    action: "error",
                    message: err.message,
                  },
                });
              }
            })
          )
        );

        stats.fetched += teamMembers.length;
        fetchedRecords += teamMembers.length;
        emit();
      }

      console.log(
        `✅ OpenMRS Team Members Sync Completed. fetched=${stats.fetched} upserted=${stats.upserted} skipped=${stats.skipped} errors=${stats.errors}`
      );
      return stats;
    } catch (error) {
      throw new CustomError("❌ OpenMRS Team Members Sync Error: " + error);
    }
  }

  static async syncLocalTeamMembersFromOpenMrs({ pageSize = 500, onProgress } = {}) {
    const syncStats = await TeamMemberService.syncTeamMembersFromOpenMrs({ pageSize, onProgress });
    const purgeStats = await TeamMemberService.purgeOrphanedLocalRecords({ onProgress });
    return { sync: syncStats, purge: purgeStats };
  }

  static startSyncLocalTeamMembersAsync({ pageSize = 500 } = {}) {
    const jobId = randomUUID();
    const broadcast = (payload) => {
      const phase = payload.phase === "complete" || payload.phase === "error" ? payload.phase : payload.phase || "syncing";
      WebSocketService.broadcast({
        ...payload,
        jobId,
        path: "teammember-sync",
        timestamp: new Date().toISOString(),
        type:
          phase === "complete" || phase === "error"
            ? "teammember-sync-complete"
            : "teammember-sync-progress",
      });
    };

    setImmediate(() => {
      TeamMemberService.syncLocalTeamMembersFromOpenMrs({
        pageSize,
        onProgress: (progress) => broadcast({ ...progress }),
      })
        .then((summary) => {
          broadcast({
            phase: "complete",
            status: "complete",
            sync: summary.sync,
            purge: summary.purge,
            processed:
              (summary.sync?.fetched || 0) + (summary.purge?.scanned || 0),
            total: (summary.sync?.fetched || 0) + (summary.purge?.scanned || 0),
            upserted: summary.sync?.upserted || 0,
            skipped: (summary.sync?.skipped || 0) + (summary.purge?.skipped || 0),
            purged: summary.purge?.purged || 0,
            kept: summary.purge?.kept || 0,
            errors: (summary.sync?.errors || 0) + (summary.purge?.errors || 0),
            message: `Sync complete: upserted ${summary.sync?.upserted || 0}, purged ${summary.purge?.purged || 0} orphan(s).`,
          });
          console.log(`✅ Team member sync job ${jobId} finished.`);
        })
        .catch((error) => {
          console.error(`❌ Team member sync job ${jobId} failed:`, error.message);
          broadcast({
            phase: "error",
            status: "error",
            message: error.message,
            upserted: 0,
            purged: 0,
            kept: 0,
            errors: 1,
          });
        });
    });

    return { started: true, jobId };
  }

  static async getTeamMemberByUuid(uuid) {
    const teamMember = await TeamMemberRepository.findByUuid(uuid);
    if (!teamMember) {
      throw new CustomError("Team member not found.", 404);
    }

    let liveMember = null;
    try {
      liveMember = await openmrsApiClient.get(`team/teammember/${uuid}`, {
        v: TEAM_MEMBER_REPRESENTATION,
      });
    } catch (error) {
      console.warn(`⚠️ Could not load live OpenMRS team member ${uuid}:`, error.message);
    }

    const liveContacts = extractPersonContactAttributes(liveMember?.person?.attributes);
    let username = teamMember.username;
    let userUuid = teamMember.userUuid;

    if (liveMember?.person?.id) {
      try {
        const userDetails = await mysqlClient.query(
          "SELECT uuid, username FROM users WHERE person_id = ?",
          [liveMember.person.id]
        );
        if (userDetails[0]) {
          username = userDetails[0].username;
          userUuid = userDetails[0].uuid;
        }
      } catch {
        // keep local username
      }
    }

    const facilityUuid = liveMember?.team?.location?.uuid || teamMember.locationUuid;
    let facility = null;
    if (facilityUuid) {
      facility = await prisma.openMRSLocation.findUnique({
        where: { uuid: facilityUuid },
        select: { hfrCode: true, locationCode: true, type: true, name: true },
      });
    }

    const assignmentUuid = liveMember?.locations?.[0]?.uuid || null;
    let assignment = null;
    if (assignmentUuid) {
      assignment = await prisma.openMRSLocation.findUnique({
        where: { uuid: assignmentUuid },
        select: { locationCode: true, type: true, name: true },
      });
    }

    let accountStatus = "Unknown";
    let activationEmail = null;
    let activationPhone = null;
    let activationUsedAt = null;
    if (userUuid) {
      const activation = await prisma.accountActivation.findFirst({
        where: { userUuid, slugType: "ACTIVATION" },
        orderBy: { createdAt: "desc" },
        select: {
          isUsed: true,
          expiryDate: true,
          usedAt: true,
          email: true,
          phoneNumber: true,
        },
      });
      activationEmail = activation?.email || null;
      activationPhone = activation?.phoneNumber || null;
      activationUsedAt = activation?.usedAt || null;

      if (!activation) {
        accountStatus = "No activation record";
      } else if (activation.isUsed) {
        accountStatus = "Activated";
      } else if (new Date(activation.expiryDate) < new Date()) {
        accountStatus = "Activation expired";
      } else {
        accountStatus = "Pending activation";
      }
    } else {
      accountStatus = "No OpenMRS user linked";
    }

    const sex = liveMember?.person?.gender
      ? genderToSexLabel(liveMember.person.gender)
      : null;

    const firstName = liveMember?.person?.preferredName?.givenName ?? teamMember.firstName;
    const middleName = liveMember?.person?.preferredName?.middleName ?? teamMember.middleName;
    const lastName = liveMember?.person?.preferredName?.familyName ?? teamMember.lastName;
    const currentNin = displayNin(teamMember.NIN) || displayNin(liveContacts.nin) || teamMember.NIN || liveContacts.nin || null;
    const ninHistory = await TeamMemberRepository.listNinHistory(teamMember.id);

    return {
      uuid: teamMember.openMrsUuid,
      openMrsUuid: teamMember.openMrsUuid,
      identifier: liveMember?.identifier || teamMember.identifier,
      username,
      firstName,
      middleName,
      lastName,
      NIN: currentNin,
      nins: buildNinRows(currentNin, ninHistory),
      email: liveContacts.email || activationEmail || teamMember.email,
      phoneNumber: liveContacts.phoneNumber || activationPhone || teamMember.phoneNumber,
      activationEmail,
      activationPhone,
      activationUsedAt,
      sex,
      roleName: liveMember?.teamRole?.name || teamMember.roleName,
      roleUuid: liveMember?.teamRole?.uuid || teamMember.roleUuid,
      teamName: liveMember?.team?.teamName || teamMember.teamName,
      teamUuid: liveMember?.team?.uuid || teamMember.teamUuid,
      teamIdentifier: liveMember?.team?.teamIdentifier || teamMember.teamIdentifier,
      facilityName: facility?.name || liveMember?.team?.location?.name || teamMember.locationName,
      facilityHfrCode: facility?.hfrCode || null,
      facilityLocationUuid: facilityUuid,
      locationName: liveMember?.team?.location?.name || teamMember.locationName,
      locationDescription: liveMember?.team?.location?.description || teamMember.locationDescription,
      assignmentLocationUuid: assignmentUuid,
      assignmentLocationName: assignment?.name || null,
      assignmentLocationCode: assignment?.locationCode || null,
      assignmentLocationType: assignment?.type || null,
      personUuid: liveMember?.person?.uuid || teamMember.personUuid,
      userUuid,
      accountStatus,
      dataSource: liveMember ? "openmrs-live" : "local-cache",
      createdAt: teamMember.createdAt,
      updatedAt: teamMember.updatedAt,
    };
  }

  /**
   * Replace a CHW NIN. The previous value is voided in OpenMRS and kept as a retired row.
   * @param {string} openMrsUuid
   * @param {string} rawNin
   * @param {string} managerUserId users.id of the gateway manager, not the OpenMRS user
   */
  static async updateTeamMemberNin(openMrsUuid, rawNin, managerUserId) {
    if (!managerUserId) {
      throw new CustomError("Manager user is required to update a NIN.", 401);
    }

    const canonical = formatNin(rawNin);
    if (!canonical) {
      throw new CustomError(
        "NIN must be 20 digits in the form YYYYMMDD-XXXXX-XXXXX-XX. Dashes are optional.",
        400
      );
    }

    const teamMember = await TeamMemberRepository.findByUuid(openMrsUuid);
    if (!teamMember) {
      throw new CustomError("Team member not found.", 404);
    }

    if (teamMember.NIN && ninsMatch(teamMember.NIN, canonical)) {
      throw new CustomError("That NIN is already the current one.", 400);
    }

    const taken = await TeamMemberRepository.getTeamMemberByNin(canonical);
    if (taken && taken.id !== teamMember.id) {
      throw new CustomError("This NIN is already assigned to another CHW.", 409);
    }

    const manager = await prisma.user.findUnique({
      where: { id: managerUserId },
      select: { id: true },
    });
    if (!manager) {
      throw new CustomError("Manager user not found.", 401);
    }

    const personUuid = teamMember.personUuid;
    if (!personUuid) {
      throw new CustomError("This CHW has no OpenMRS person to update.", 400);
    }

    const ninType = process.env.NIN_ATTRIBUTE_TYPE_UUID;
    if (!ninType) {
      throw new CustomError("NIN attribute type UUID is not configured.", 500);
    }

    const existingPerson = await openmrsApiClient.get(`person/${personUuid}`, { v: "full" });
    assertOpenMrs(existingPerson, `Unable to fetch person ${personUuid}`);

    const oldAttributes = (existingPerson.attributes || []).filter(
      (attr) => attr.attributeType?.uuid === ninType && !attr.voided && attr.uuid
    );

    const voidReason = "NIN replaced";
    for (const attr of oldAttributes) {
      const voided = await openmrsApiClient.post(`person/${personUuid}/attribute/${attr.uuid}`, {
        voided: true,
        voidReason,
      });
      assertOpenMrs(voided, `Unable to void previous NIN attribute ${attr.uuid}`);
    }

    try {
      const created = await openmrsApiClient.post(`person/${personUuid}/attribute`, {
        attributeType: ninType,
        value: canonical,
      });
      assertOpenMrs(created, `Unable to save the new NIN for person ${personUuid}`);
    } catch (error) {
      for (const attr of oldAttributes) {
        await openmrsApiClient.post(`person/${personUuid}/attribute/${attr.uuid}`, { voided: false });
      }
      throw error;
    }

    try {
      const birthdate = ExtractDateFromNIN.extract(canonical);
      const birthdateUpdate = await openmrsApiClient.post(`person/${personUuid}`, { birthdate });
      assertOpenMrs(birthdateUpdate, `Unable to update birthdate from NIN for person ${personUuid}`);
    } catch (error) {
      console.warn(`⚠️ NIN saved but birthdate was not updated for person ${personUuid}:`, error.message);
    }

    await TeamMemberRepository.replaceTeamMemberNin({
      teamMember,
      canonicalNin: canonical,
      managerUserId,
      voidReason,
    });

    return TeamMemberService.getTeamMemberByUuid(openMrsUuid);
  }

  // Create a new team member in OpenMRS and in Postgres
  static async createTeamMember(newUser, payload, validatedContent, newPerson, teamRoleUuid = null) {
    let personId = newPerson.id;
    try {
      console.log(" > Creating team member in OpenMRS...");
      const identifierRole = teamRoleUuid
        ? { uuid: teamRoleUuid }
        : await TeamRoleRepository.getTeamRoleUuidByIdentifier(process.env.DEFAULT_ICCHW_TEAM_ROLE_IDENTIFIER);
      const teamMemberObject = {
        identifier: newUser.username + payload.message.body[0].hfrCode.replace("-", ""),
        locations: [
          {
            uuid: validatedContent.teamMemberLocation.uuid,
          },
        ],
        joinDate: new Date().toISOString().split("T")[0],
        team: {
          uuid: validatedContent.team.uuid,
        },
        teamRole: {
          uuid: identifierRole.uuid,
        },
        person: {
          uuid: newPerson.uuid,
        },
        isDataProvider: "false",
      };

      // Send the request to OpenMRS server using OpenMRS API Client
      const newTeamMember = await openmrsApiClient.post("team/teammember", teamMemberObject);

      if (!newTeamMember || !newTeamMember.uuid) {
        console.error("❌ OpenMRS failed to create team member. Full response:", newTeamMember);

        await mysqlClient.query("USE openmrs");
        console.log("Deleting person with ID:", newPerson.id);
        await mysqlClient.query("CALL delete_person(?)", [newPerson.id]);
        console.log(`✅ Successfully deleted person with ID: ${newPerson.id}`);

        throw new CustomError("❌ Failed to create team member in OpenMRS.", 500);
      }
      console.log(" > ...New Team Member Created in OpenMRS:");
      console.log(" SUB: Creating a local team member account in UCS.");

      // Fetch the newly created team member details
      const newTeamMemberDetails = await openmrsApiClient.get(`team/teammember/${newTeamMember.uuid}`, {
        v: "custom:(uuid,identifier,dateCreated,teamRole,person:(uuid,attributes:(uuid,display,value,attributeType:(uuid,display)),preferredName:(givenName,middleName,familyName)),team:(uuid,teamName,teamIdentifier,location:(uuid,name,description)))",
      });

      // Check if the CHW exists in team members by NIN
      const identifiedTeamMember = await TeamMemberRepository.getTeamMemberByIdentifier(newTeamMemberDetails.identifier);

      if (identifiedTeamMember) {
        throw new ApiError("Duplicate CHW ID found.", 409, 2);
      }

      let formattedMember = {};

      // Extract attributes for NIN, email, and phoneNumber
      let nin = null;
      let email = null;
      let phoneNumber = null;

      if (newTeamMemberDetails.person?.attributes?.length) {
        const contacts = extractPersonContactAttributes(newTeamMemberDetails.person.attributes);
        nin = contacts.nin;
        email = contacts.email;
        phoneNumber = contacts.phoneNumber;
      }

      // Format team member data
      formattedMember = {
        identifier: newTeamMemberDetails.identifier,
        firstName: newTeamMemberDetails.person?.preferredName?.givenName || "",
        middleName: newTeamMemberDetails.person?.preferredName?.middleName || null,
        lastName: newTeamMemberDetails.person?.preferredName?.familyName || "",
        personUuid: newTeamMemberDetails.person?.uuid,
        username: newUser.username,
        userUuid: newUser.uuid,
        openMrsUuid: newTeamMember.uuid,
        teamUuid: newTeamMemberDetails.team?.uuid || null,
        teamName: newTeamMemberDetails.team?.teamName || null,
        teamIdentifier: newTeamMemberDetails.team?.teamIdentifier || null,
        locationUuid: newTeamMemberDetails.team?.location?.uuid || null,
        locationName: newTeamMemberDetails.team?.location?.name || null,
        locationDescription: newTeamMemberDetails.team?.location?.description || null,
        roleUuid: newTeamMemberDetails.teamRole?.uuid || null,
        roleName: newTeamMemberDetails.teamRole?.name || null,
        NIN: displayNin(nin) || nin,
        email,
        phoneNumber,
        createdAt: new Date(newTeamMemberDetails.dateCreated),
      };

      // Save the returned object as a new team member in the database
      const savedTeamMember = await TeamMemberRepository.upsertTeamMember(formattedMember);
      console.log(" ...Team member created locally.");
      // console.log(`☑️ CHW account created successfuly. \n ${JSON.stringify(savedTeamMember)}`);
      console.log(`...CHW account created successfuly.`);

      return savedTeamMember;
    } catch (error) {
      await mysqlClient.query("USE openmrs");
      console.log("Deleting person with ID:", personId);
      await mysqlClient.query("CALL delete_person(?)", [personId]);
      console.log(` REVERT: Successfully deleted person with ID: ${personId}`);

      throw new CustomError("Failed to create team member: " + error.message, 500);
    }
  }

  static async updateTeamMember(uuid, updateData) {
    try {
      console.log("🔄 Updating team member in OpenMRS...");

      // Send update request to OpenMRS
      await openmrsApiClient.put(`${this.baseUrl}/${uuid}`, updateData);

      // Update locally
      const updatedTeamMember = await TeamMemberRepository.updateTeamMember(uuid, updateData);
      console.log("✅ Team member updated successfully.");
      return updatedTeamMember;
    } catch (error) {
      throw new CustomError("Failed to update team member.", 500);
    }
  }

  // Endpoint to manually delete a person
  static async deletePerson(personId) {
    try {
      await mysqlClient.query("USE openmrs");
      console.log(`🔄 Deleting person with ID: ${personId}...`);
      await mysqlClient.query("CALL delete_person(?)", [personId]);
      console.log(`☑️ Successfully deleted person with ID: ${personId}`);
    } catch (error) {
      throw new CustomError(`❌ Failed to delete person with ID: ${personId} ${error.message}`, 500);
    }
  }

  // Search for username availability
  static async isUsernameAvailable(username) {
    const isAvailable = await TeamMemberRepository.isUsernameAvailable(username);
    return isAvailable;
  }

  // Upload CSV file and process it
  static async processCsv(req) {
    const file = req.file;
    try {
      if (!file || !file.buffer) {
        throw new Error("No valid file buffer provided.");
      }

      const rows = await CsvProcessor.readCsvFromBuffer(file.buffer);
      console.log(`DATA >> Parsed ${rows.length} rows from CSV.`);

      const teams = await openmrsApiClient.get("team/team", {
        v: "custom:(uuid,teamName,teamIdentifier,display,location:(uuid,name,description))",
      });

      const accepted = [];
      const rejected = [];

      // 🧠 Cache to track teams per locationUuid
      const teamCache = {};

      for (const [index, row] of rows.entries()) {
        if (!row || typeof row !== "object") {
          console.warn(` > ⚠️ Skipping invalid row at index ${index}:`, row);
          continue;
        }

        // Check if the location is valid and exists in OpenMRS
        let locationResult = await mysqlClient.query("SELECT uuid FROM location WHERE name = ?", [row.ward.trim()]);
        const locationUuid = locationResult.length > 0 ? locationResult[0].uuid : null;

        // Check if the user exists in OpenMRS
        let userResult = await mysqlClient.query("SELECT uuid, person_id FROM users WHERE username = ?", [row.username.trim()]);

        // Create an empty person object
        let newPerson = {};
        let personUuid = null;
        let personId = null;
        if (userResult.length <= 0) {
          // DONE: Create this person and user in OpenMRS
          let payload = {};
          payload.message = {};
          payload.message.body = [];
          payload.message.body.push({
            firstName: row.first_name?.trim() || "",
            middleName: row.middle_name?.trim() || "",
            lastName: row.last_name?.trim() || "",
            sex: row.sex?.trim().toLowerCase() || "",
            birthDate: "1990-07-01", // Default date, iCCHW won't use this, their birthDate comes from NIN
            phoneNumber: null,
            email: null,
            NIN: null,
          });

          newPerson = await OpenmrsHelper.createOpenmrsPerson(payload);
          if (!newPerson || !newPerson.uuid) {
            rejected.push({
              ...row,
              rejectionReason: "Failed to create person in OpenMRS.",
              rowNumber: index + 2,
            });
            console.log(" > ❌ Failed to create person in OpenMRS.");
          }

          personUuid = newPerson.uuid;
          personId = await mysqlClient.query("SELECT person_id FROM person WHERE uuid = ?", [newPerson.uuid]).then((res) => res[0].person_id);

          userResult.push({
            personUuid: newPerson.uuid,
            personId: personId,
            username: row.username.trim(),
          });
        }

        // If user exists, fetch the person UUID
        if (userResult.length > 0 && userResult[0].person_id) {
          const personResult = await mysqlClient.query("SELECT person_id, uuid FROM person WHERE person_id = ?", [userResult[0].person_id]);

          // If person exists, use its UUID else use the new person UUID
          personUuid = personResult.length > 0 ? personResult[0].uuid : null;
          personId = personResult.length > 0 ? personResult[0].person_id : null;
        }

        let team = teamCache[locationUuid];

        if (!team) {
          // First check in OpenMRS existing teams
          team = teams.results.find((t) => t.location && t.location.uuid === locationUuid);

          // If not found, create and cache it
          if (!team) {
            console.warn(` > ⚠️ No team found for ward: ${row.ward.trim()}`);
            team = await openmrsApiClient.post("team/team", {
              teamName: row.ward_name.trim() + " Ward Team",
              teamIdentifier: row.ward_name.trim() + "WardTeam",
              location: { uuid: locationUuid },
            });
          }

          teamCache[locationUuid] = team;
        }

        const cleaned = {
          firstName: row.first_name?.trim() || "",
          middleName: row.middle_name?.trim() || "",
          lastName: row.last_name?.trim() || "",
          sex: row.gender?.trim().toUpperCase() || "",
          region: row.regional_name?.trim() || "",
          council: row.council_name?.trim() || "",
          ward: row.ward?.trim() || "",
          wardUuid: locationUuid,
          username: row.username?.trim() || "",
          userUuid: (userResult.length > 0 ? userResult[0].uuid : null) || null,
          personUuid: personUuid || null,
          password: row.password?.trim() || "",
          identifier: row.user_identifier?.trim() || "",
          intervention: row.intervention?.trim() || "",
          role: row.user_role?.trim() || "",
          teamName: team.teamName || null,
          teamUuid: team.uuid || null,
          teamIdentifier: team.teamIdentifier || null,
          originalRow: row,
          rowNumber: index + 2,
        };

        // Check if the CHW exists in team members by NIN
        const teamMemberExists = await mysqlClient.query("SELECT uuid, identifier FROM team_member WHERE identifier = ?", [row.user_identifier.trim()]);
        if (teamMemberExists.length > 0) {
          rejected.push({
            ...row,
            rejectionReason: "✔ Team Member is already registered.",
            rowNumber: index + 2,
          });
          console.warn(` > 🚨 Duplicate CHW ID found: ${row.user_identifier.trim()}, process aborted...`);
          await mysqlClient.query("USE openmrs");
          console.log(" > 🔄 Deleting person with ID:", personId);
          await mysqlClient.query("CALL delete_person(?)", [personId]);
          console.log(` > 🗑️ Successfully deleted person with ID: ${personId}`);
          continue;
        }

        console.log("Team member exists length:", teamMemberExists.length);

        const isValid =
          cleaned.firstName && cleaned.lastName && cleaned.sex && cleaned.council && cleaned.ward && cleaned.username && cleaned.password && cleaned.identifier && teamMemberExists.length === 0;

        if (isValid) {
          accepted.push(cleaned);
        } else {
          rejected.push({
            ...cleaned,
            rejectionReason: "Missing required fields",
          });
        }

        const teamRoleUuid = process.env.UCS_PROVIDER_ROLE_UUID;
        const teamMemberObject = {
          identifier: cleaned.identifier,
          locations: [
            {
              uuid: cleaned.wardUuid,
            },
          ],
          joinDate: new Date().toISOString().split("T")[0],
          team: {
            uuid: cleaned.teamUuid,
          },
          teamRole: {
            uuid: teamRoleUuid,
          },
          person: {
            uuid: cleaned.personUuid,
          },
          isDataProvider: "false",
        };

        // Send the request to OpenMRS server using OpenMRS API Client
        const newTeamMember = await openmrsApiClient.post("team/teammember", teamMemberObject);

        if (!newTeamMember.uuid) {
          // Delete the person if team member creation fails
          await mysqlClient.query("USE openmrs");
          console.log(" > 🔄 Deleting person with ID:", personId);
          await mysqlClient.query("CALL delete_person(?)", [personId]);
          console.log(` > 🗑️ Successfully deleted person with ID: ${personId}`);
          console.error("❌ Failed to create team member in OpenMRS.");
          rejected.push({
            ...row,
            rejectionReason: "Failed to create team member in OpenMRS.",
            rowNumber: index + 2,
          });
          // throw new CustomError("❌ Failed to create team member in OpenMRS.", 500);
          continue;
        }
        console.log(" > 🚧 New Team Member Created in OpenMRS: \n > 🔄 Creating the new member locally!");

        let formattedMember = {};

        // Format team member data
        formattedMember = {
          identifier: cleaned.identifier,
          firstName: cleaned.firstName || "",
          middleName: cleaned.middleName || null,
          lastName: cleaned.lastName || "",
          personUuid: cleaned.personUuid,
          username: cleaned.username,
          userUuid: cleaned.userUuid,
          openMrsUuid: newTeamMember.uuid,
          teamUuid: cleaned.teamUuid || null,
          teamName: cleaned.teamName || null,
          teamIdentifier: cleaned.teamIdentifier || null,
          locationUuid: cleaned.wardUuid || null,
          locationName: cleaned.ward || null,
          locationDescription: "ADDO ward in UCS" || null,
          roleUuid: teamRoleUuid || null,
          roleName: "UCS Provider" || null,
          NIN: null,
          email: null,
          phoneNumber: null,
          createdAt: new Date("2024-10-01T12:01:00Z"), // Placeholder date, adjust as needed
        };

        // Check if the CHW exists in team members by identifier
        const identifiedTeamMember = await TeamMemberRepository.getTeamMemberByIdentifier(cleaned.identifier);
        if (identifiedTeamMember) {
          rejected.push({
            ...row,
            rejectionReason: "Duplicate team member already exists",
            rowNumber: index + 2,
          });
          await mysqlClient.query("USE openmrs");
          console.log(" > 🔄 Deleting person with ID:", personId);
          await mysqlClient.query("CALL delete_person(?)", [personId]);
          console.log(` > 🗑️ Successfully deleted person with ID: ${personId}`);
          console.warn(` > 🚨 Duplicate CHW ID found: ${cleaned.identifier}, process aborted...`);
          continue;
        }

        // Save the returned object as a new team member in the database
        await TeamMemberRepository.upsertTeamMember(formattedMember);
        console.log(` > 🚧 Team member ${cleaned.firstName + " " + cleaned.lastName} CHW account created.`);

        await ApiLogger.log(req, { member: newTeamMember, identifier: cleaned.identifier });
        console.log(" > 📝 Process logged successfully.");
      }

      const result = {
        total: rows.length,
        acceptedCount: accepted.length,
        rejectedCount: rejected.length,
        accepted,
        rejected,
      };

      const primaryRecipient = req.user.email;
      const defaultRecipient = "kizomanizo@gmail.com";
      const recipients = [];

      if (primaryRecipient) {
        recipients.push(primaryRecipient);
      }
      recipients.push(defaultRecipient);

      // Send result object via email to both recipients
      await EmailService.sendEmail({
        to: recipients,
        subject: "UCS Accounts File Upload Completed",
        text: `Hongera, \n Faili lako ulilopakia kwenye mfumo wa UCS limepokelewa na kufanyiwa kazi kikamilifu. Matokeo ya upakiaji huo yameambatanishwa hapa chini.\n`,
        html: `<h1><strong>Hongera!</strong></h1>
          <p>Faili lako ulilopakia kwenye mfumo wa UCS limepokelewa na kufanyiwa kazi kikamilifu.</p>
          <p>Matokeo ya upakiaji huo yameambatanishwa hapa chini.</p>
          <hr>
          <h2>Matokeo ya Upakiaji</h2>
          <p>Jumla ya safu zilizopakiwa: <strong>${result.total}</strong></p>
          <p>Idadi ya safu zilizopokelewa: <strong>${result.acceptedCount}</strong></p>
          <p>Idadi ya safu zilizokataliwa: <strong>${result.rejectedCount}</strong></p>
          <h3>Safu Zilizopokelewa</h3>
          <br>
          ${result.accepted
            .map(
              (row) => `
          <p><strong>Row ${row.rowNumber}:</strong> ${row.firstName} ${row.lastName} (${row.username}) - ${row.ward}</p>
          `,
            )
            .join("")}
          <h3>Safu Zilizokataliwa</h3>
          <br>
          ${result.rejected
            .map(
              (row) => `
          <p><strong>Row ${row.rowNumber}:</strong> ${row.firstName} ${row.lastName} (${row.username}) - ${row.ward} - Rejection Reason: ${row.rejectionReason}</p>
          `,
            )
            .join("")}
          <hr>
          <h3>Result Object</h3>
          <pre>${JSON.stringify(result, null, 2)}</pre>
          <p>Kwa maelezo zaidi, tafadhali wasiliana na timu ya msaada wa UCS.</p>
          <p>Asante kwa kutumia UCS!</p>`,
      });

      console.log("✅ CSV file processed successfully.");
      return result;
    } catch (error) {
      throw new CustomError("Failed to process CSV file: " + error.message, 500);
    }
  }

  // Get team members by team UUID
  static async getTeamMembersByTeamUuid(teamUuid) {
    try {
      const teamMembers = await TeamMemberRepository.getTeamMembersByTeamUuid(teamUuid);
      if (!teamMembers || teamMembers.length === 0) {
        throw new CustomError("No team members found for this team.", 404);
      }
      return teamMembers;
    } catch (error) {
      throw new CustomError("Failed to fetch team members by team UUID: " + error.message, 500);
    }
  }

  /**
   * Scan all local openmrs_team_members and purge those whose OpenMRS
   * team-member UUID no longer exists (orphans after failed registration + delete_person).
   */
  static async purgeOrphanedLocalRecords({ onProgress } = {}) {
    const members = await TeamMemberRepository.getAllMembersForOrphanScan();
    const concurrency = Math.max(1, parseInt(process.env.P_LIMIT_CONCURRENCY || "10", 10) || 10);
    const limit = pLimit(concurrency);

    const stats = {
      scanned: 0,
      kept: 0,
      purged: 0,
      skipped: 0,
      errors: 0,
      purgedSamples: [],
      errorSamples: [],
    };

    const emit = (extra = {}) => {
      onProgress?.({
        phase: "purging",
        processed: stats.scanned,
        total: members.length,
        ...stats,
        ...extra,
      });
    };

    console.log(`🧹 Scanning ${members.length} local team member(s) for OpenMRS orphans (concurrency=${concurrency})...`);
    emit();

    await Promise.all(
      members.map((member) =>
        limit(async () => {
          try {
            stats.scanned += 1;
            const exists = await TeamMemberRepository.openMrsTeamMemberExists(member.openMrsUuid);
            if (exists) {
              stats.kept += 1;
              emit({
                current: {
                  openMrsUuid: member.openMrsUuid,
                  username: member.username,
                  name: [member.firstName, member.lastName].filter(Boolean).join(" ") || null,
                  action: "keep",
                },
              });
              return;
            }

            await TeamMemberRepository.purgeLocalChwRecords(member);
            stats.purged += 1;
            if (stats.purgedSamples.length < 50) {
              stats.purgedSamples.push({
                nin: member.NIN || null,
                openMrsUuid: member.openMrsUuid || null,
                username: member.username || null,
                name: [member.firstName, member.lastName].filter(Boolean).join(" ") || null,
              });
            }
            emit({
              current: {
                openMrsUuid: member.openMrsUuid,
                username: member.username,
                name: [member.firstName, member.lastName].filter(Boolean).join(" ") || null,
                action: "purge",
              },
            });
          } catch (error) {
            stats.errors += 1;
            if (stats.errorSamples.length < 20) {
              stats.errorSamples.push({
                nin: member.NIN || null,
                openMrsUuid: member.openMrsUuid || null,
                message: error.message,
              });
            }
            console.error(`❌ Orphan purge failed for NIN=${member.NIN}:`, error.message);
            emit({
              current: {
                openMrsUuid: member.openMrsUuid,
                username: member.username,
                action: "error",
                message: error.message,
              },
            });
          }
        })
      )
    );

    console.log(
      `✅ Orphan purge complete: scanned=${stats.scanned} kept=${stats.kept} purged=${stats.purged} errors=${stats.errors}`
    );
    return stats;
  }
}

export default TeamMemberService;
