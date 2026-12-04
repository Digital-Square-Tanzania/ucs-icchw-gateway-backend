import prisma from "../../../config/prisma.js";
import CustomError from "../../../utils/custom-error.js";
import openmrsApiClient from "../../../utils/openmrs-api-client.js";
import { buildUsernameAndNameSearchWhere } from "../../../utils/user-search.js";
import { formatNin, ninDigits, ninLookupVariants } from "../../../utils/nin-format.js";

class TeamMemberRepository {
  /**
   * Get team members
   * @param {number} page - Page number
   * @param {number} pageSize - Number of items per page
   * @param {string|null} search - Optional username/name search
   * @returns {Promise<Object>} - Team members and total count
   */
  static async getTeamMembers(page = 1, pageSize = 10, search = null, roleName = null) {
    const searchWhere = buildUsernameAndNameSearchWhere(search);
    const roleWhere =
      roleName && String(roleName).trim()
        ? { roleName: { equals: String(roleName).trim(), mode: "insensitive" } }
        : null;
    const where =
      searchWhere && roleWhere
        ? { AND: [searchWhere, roleWhere] }
        : searchWhere || roleWhere || undefined;
    const openmrsTeamMembersCount = await prisma.openMRSTeamMember.count({ where });
    const skip = (page - 1) * pageSize;
    const teamMembers = await prisma.openMRSTeamMember.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: skip,
      take: pageSize,
      select: {
        openMrsUuid: true,
        username: true,
        firstName: true,
        middleName: true,
        lastName: true,
        roleName: true,
        teamName: true,
        locationName: true,
        createdAt: true,
      },
    });

    // Rename openMrsUuid to uuid in the response
    const formattedTeamMembers = teamMembers.map((member) => ({
      uuid: member.openMrsUuid,
      username: member.username,
      firstName: member.firstName,
      middleName: member.middleName,
      lastName: member.lastName,
      roleName: member.roleName,
      teamName: member.teamName,
      locationName: member.locationName,
      createdAt: member.createdAt,
    }));

    return { users: formattedTeamMembers, total: openmrsTeamMembersCount };
  }

  /**
   * Upsert team members
   * @param {Array} teamMembers - Array of team members
   * @returns {Promise<Array>} - Upserted team members
   */
  static async upsertTeamMembers(teamMembers) {
    const upsertPromises = teamMembers.map((member) =>
      prisma.openMRSTeamMember.upsert({
        where: { identifier: member.identifier },
        update: {
          firstName: member.firstName,
          middleName: member.middleName,
          lastName: member.lastName,
          username: member.username,
          personUuid: member.personUuid,
          userUuid: member.userUuid,
          username: member.username,
          teamUuid: member.teamUuid,
          teamName: member.teamName,
          teamIdentifier: member.teamIdentifier,
          locationUuid: member.locationUuid,
          locationName: member.locationName,
          locationDescription: member.locationDescription,
          NIN: member.NIN ?? member.nin,
          email: member.email,
          phoneNumber: member.phoneNumber,
          openMrsUuid: member.openMrsUuid,
          updatedAt: new Date(),
        },
        create: member, // Create if not exists
      })
    );

    return Promise.all(upsertPromises);
  }

  /**
   * Upsert team member
   * @param {Object} teamMember - Team member object
   * @returns {Promise<Object>} - Upserted team member object
   */
  static async upsertTeamMember(teamMember) {
    return prisma.openMRSTeamMember.upsert({
      where: { openMrsUuid: teamMember.openMrsUuid },
      update: {
        firstName: teamMember.firstName,
        middleName: teamMember.middleName,
        lastName: teamMember.lastName,
        personUuid: teamMember.personUuid,
        username: teamMember.username,
        userUuid: teamMember.userUuid,
        teamUuid: teamMember.teamUuid,
        teamName: teamMember.teamName,
        teamIdentifier: teamMember.teamIdentifier,
        locationUuid: teamMember.locationUuid,
        locationName: teamMember.locationName,
        locationDescription: teamMember.locationDescription,
        NIN: teamMember.NIN ?? teamMember.nin,
        email: teamMember.email,
        phoneNumber: teamMember.phoneNumber,
        updatedAt: new Date(),
      },
      create: teamMember, // Create if not exists
    });
  }

  /**
   * Get team member by UUID
   * @param {string} uuid - Team member UUID
   * @returns {Promise<Object>} - Team member object
   */
  static async findByUuid(uuid) {
    return prisma.openMRSTeamMember.findUnique({
      where: { openMrsUuid: uuid },
    });
  }

  /**
   * Get team member by username
   * @param {string} username - Team member username
   * @returns {Promise<Object>} - Team member object
   */
  static async createTeamMember(teamMemberData) {
    return prisma.openMRSTeamMember.create({
      data: teamMemberData,
    });
  }

  /**
   * Update team member by UUID
   * @param {string} uuid - Team member UUID
   * @param {Object} updateData - Data to update
   * @returns {Promise<Object>} - Updated team member object
   */
  static async updateTeamMember(uuid, updateData) {
    return prisma.openMRSTeamMember.update({
      where: { openMrsUuid: uuid },
      data: updateData,
    });
  }

  /**
   * Get team members by location HFR code
   * @param {string} hfrCode - Location HFR code
   * @returns {Promise<Array>} - Array of team members
   */
  static async getTeamMembersByLocationHfrCode(hfrCode) {
    try {
      // Step 1: Find location UUID by hfrCode
      const location = await prisma.openMRSLocation.findFirst({
        where: {
          hfrCode: {
            equals: hfrCode,
          },
        },
        select: {
          uuid: true,
          name: true,
          type: true,
        },
      });

      if (!location) {
        throw new CustomError("Location with provided HFR code not found.", 404);
      }

      const teamMembers = await prisma.openMRSTeamMember.findMany({
        where: {
          locationUuid: location.uuid,
          NIN: {
            not: null,
            notIn: [""], // exclude empty string as well
          },
        },
        select: {
          username: true,
          NIN: true,
        },
      });

      // Step 3: Format response
      if (teamMembers.length === 0) {
        throw new CustomError("Team members not found.", 404);
      }

      const formatted = teamMembers.map((m) => ({
        NationalIdentificationNumber: m.NIN ?? "N/A",
        OpenmrsProviderId: m.username,
      }));

      // Step 4: Return response
      return formatted;
    } catch (error) {
      throw new CustomError(error.message, error.statusCode);
    }
  }

  /**
   * Upsert person attributes
   * @param {Array} attributes - Array of person attributes
   * @returns {Promise<Array>} - Upserted person attributes
   */
  static async upsertPersonAttributes(attributes) {
    const upsertPromises = attributes.map((attribute) =>
      prisma.openMRSPersonAttribute.upsert({
        where: {
          personUuid_attributeName: {
            personUuid: attribute.personUuid,
            attributeName: attribute.attributeName,
          },
        },
        update: {
          attributeTypeUuid: attribute.attributeTypeUuid,
          attributeValue: attribute.attributeValue,
        },
        create: {
          personUuid: attribute.personUuid,
          attributeTypeUuid: attribute.attributeTypeUuid,
          attributeName: attribute.attributeName,
          attributeValue: attribute.attributeValue,
        },
      })
    );

    return Promise.all(upsertPromises);
  }

  /**
   * Find a CHW by NIN. Dashed and undashed forms of the same 20 digits match.
   * @param {string} nin
   */
  static async getTeamMemberByNin(nin) {
    const variants = ninLookupVariants(nin);
    if (variants.length) {
      const matches = await prisma.openMRSTeamMember.findMany({
        where: { NIN: { in: variants } },
      });
      if (matches.length) {
        const canonical = formatNin(nin);
        return matches.find((member) => member.NIN === canonical) || matches[0];
      }
    }

    const digits = ninDigits(nin);
    if (digits.length !== 20) return null;

    const rows = await prisma.$queryRaw`
      SELECT id FROM openmrs_team_members
      WHERE regexp_replace(COALESCE(nin, ''), '[^0-9]', '', 'g') = ${digits}
      LIMIT 1
    `;
    const id = rows?.[0]?.id;
    if (!id) return null;
    return prisma.openMRSTeamMember.findUnique({ where: { id } });
  }

  static async listNinHistory(teamMemberId) {
    if (!teamMemberId) return [];
    return prisma.teamMemberNinHistory.findMany({
      where: { teamMemberId },
      orderBy: [{ voided: "asc" }, { retiredAt: "desc" }, { createdAt: "desc" }],
      include: {
        updatedBy: { select: { email: true, firstName: true, lastName: true } },
      },
    });
  }

  /**
   * Persist the dashed NIN when the stored value is the same 20 digits without dashes.
   * Also retargets activation rows, the local person-attribute cache, and username counters.
   */
  static async alignNinFormatting(teamMember, canonicalNin) {
    if (!teamMember?.id || !canonicalNin) return;
    const variants = ninLookupVariants(canonicalNin).filter((value) => value !== canonicalNin);
    if (!variants.length) return;

    await prisma.$transaction(async (tx) => {
      if (teamMember.NIN && teamMember.NIN !== canonicalNin && ninDigits(teamMember.NIN) === ninDigits(canonicalNin)) {
        await tx.openMRSTeamMember.update({
          where: { id: teamMember.id },
          data: { NIN: canonicalNin },
        });
      }

      if (teamMember.userUuid) {
        await tx.accountActivation.updateMany({
          where: { userUuid: teamMember.userUuid, nin: { in: variants } },
          data: { nin: canonicalNin },
        });
      }

      if (teamMember.personUuid) {
        await tx.openMRSPersonAttribute.updateMany({
          where: { personUuid: teamMember.personUuid, attributeValue: { in: variants } },
          data: { attributeValue: canonicalNin },
        });
      }

      const counters = await tx.openMRSUsernameCounter.findMany({
        where: { NIN: { in: [...variants, canonicalNin] } },
      });
      const stray = counters.filter((row) => row.NIN !== canonicalNin);
      if (!stray.length) return;

      const maxCounter = counters.reduce((max, row) => Math.max(max, Number(row.counter) || 0), 0);
      await tx.openMRSUsernameCounter.deleteMany({
        where: { NIN: { in: stray.map((row) => row.NIN) } },
      });
      await tx.openMRSUsernameCounter.upsert({
        where: { NIN: canonicalNin },
        update: { counter: maxCounter, updatedAt: new Date() },
        create: { NIN: canonicalNin, counter: maxCounter || 1 },
      });
    });
  }

  /**
   * Point the CHW at a new NIN and retire the previous value.
   * @param {Object} params
   * @param {Object} params.teamMember
   * @param {string} params.canonicalNin
   * @param {string} params.managerUserId
   * @param {string} params.voidReason
   */
  static async replaceTeamMemberNin({ teamMember, canonicalNin, managerUserId, voidReason }) {
    const previous = teamMember.NIN?.trim() || null;
    const previousVariants = previous ? ninLookupVariants(previous) : [];
    const now = new Date();

    return prisma.$transaction(async (tx) => {
      await tx.openMRSTeamMember.update({
        where: { id: teamMember.id },
        data: { NIN: canonicalNin, updatedAt: now },
      });

      if (teamMember.userUuid) {
        await tx.accountActivation.updateMany({
          where: { userUuid: teamMember.userUuid },
          data: { nin: canonicalNin },
        });
      }

      if (teamMember.personUuid) {
        const ninType = process.env.NIN_ATTRIBUTE_TYPE_UUID;
        await tx.openMRSPersonAttribute.updateMany({
          where: {
            personUuid: teamMember.personUuid,
            OR: [
              { attributeName: { in: ["NIN", "nin"] } },
              ...(ninType ? [{ attributeTypeUuid: ninType }] : []),
            ],
          },
          data: { attributeValue: canonicalNin },
        });
      }

      const counterKeys = [...new Set([...previousVariants, ...ninLookupVariants(canonicalNin)])];
      if (counterKeys.length) {
        const counters = await tx.openMRSUsernameCounter.findMany({
          where: { NIN: { in: counterKeys } },
        });
        if (counters.length) {
          const maxCounter = counters.reduce((max, row) => Math.max(max, Number(row.counter) || 0), 0);
          await tx.openMRSUsernameCounter.deleteMany({
            where: { NIN: { in: counterKeys.filter((value) => value !== canonicalNin) } },
          });
          await tx.openMRSUsernameCounter.upsert({
            where: { NIN: canonicalNin },
            update: { counter: maxCounter, updatedAt: now },
            create: { NIN: canonicalNin, counter: maxCounter || 1 },
          });
        }
      }

      const digitsChanged = previous && ninDigits(previous) !== ninDigits(canonicalNin);
      if (digitsChanged) {
        const activeRows = await tx.teamMemberNinHistory.findMany({
          where: { teamMemberId: teamMember.id, voided: false },
        });
        const alreadyTracked = activeRows.some((row) => ninDigits(row.nin) === ninDigits(previous));

        if (activeRows.length) {
          await tx.teamMemberNinHistory.updateMany({
            where: { teamMemberId: teamMember.id, voided: false },
            data: {
              voided: true,
              voidReason,
              replacedByNin: canonicalNin,
              updatedByUserId: managerUserId,
              retiredAt: now,
            },
          });
        }

        if (!alreadyTracked) {
          await tx.teamMemberNinHistory.create({
            data: {
              teamMemberId: teamMember.id,
              nin: formatNin(previous) || previous,
              voided: true,
              voidReason,
              replacedByNin: canonicalNin,
              updatedByUserId: managerUserId,
              retiredAt: now,
            },
          });
        }
      }

      await tx.teamMemberNinHistory.create({
        data: {
          teamMemberId: teamMember.id,
          nin: canonicalNin,
          voided: false,
          updatedByUserId: managerUserId,
        },
      });

      return tx.openMRSTeamMember.findUnique({ where: { id: teamMember.id } });
    });
  }

  /**
   * Remove a locally persisted CHW and related Postgres rows so registration can
   * be retried after OpenMRS was rolled back (e.g. delete_person) but UCS was not.
   * @param {Object} member - openmrs_team_members row
   */
  static async purgeLocalChwRecords(member) {
    if (!member?.id) {
      return;
    }

    await prisma.$transaction(async (tx) => {
      // Drop FK from member → account_activations before deleting activations.
      await tx.openMRSTeamMember.update({
        where: { id: member.id },
        data: { accountActivationId: null },
      });

      if (member.userUuid) {
        await tx.accountActivation.deleteMany({ where: { userUuid: member.userUuid } });
      }
      if (member.NIN) {
        await tx.accountActivation.deleteMany({ where: { nin: member.NIN } });
        await tx.openMRSUsernameCounter.deleteMany({ where: { NIN: member.NIN } });
      }
      if (member.personUuid) {
        await tx.openMRSPersonAttribute.deleteMany({ where: { personUuid: member.personUuid } });
      }

      await tx.openMRSTeamMember.delete({ where: { id: member.id } });
    });

    console.log(
      `🧹 Purged local CHW records for NIN=${member.NIN || "n/a"} id=${member.id} openMrsUuid=${member.openMrsUuid || "n/a"}`
    );
  }

  /**
   * Lightweight rows used when scanning for OpenMRS orphans.
   */
  static async getAllMembersForOrphanScan() {
    return prisma.openMRSTeamMember.findMany({
      select: {
        id: true,
        NIN: true,
        openMrsUuid: true,
        userUuid: true,
        personUuid: true,
        username: true,
        firstName: true,
        lastName: true,
      },
      orderBy: { createdAt: "asc" },
    });
  }

  /**
   * True when the OpenMRS team member UUID still resolves.
   */
  static async openMrsTeamMemberExists(openMrsUuid) {
    if (!openMrsUuid) return false;

    const response = await openmrsApiClient.get(`team/teammember/${openMrsUuid}`, {
      v: "custom:(uuid)",
    });

    if (!response || response.isAxiosError || response.response) {
      return false;
    }

    return Boolean(response.uuid);
  }

  /**
   * Get username counter by NIN
   * @param {string} nin - Team member NIN
   * @returns {Promise<Object>} - Username counter object
   */
  static async getUsernameCounterByNin(nin) {
    const variants = ninLookupVariants(nin);
    if (!variants.length) return null;

    const rows = await prisma.openMRSUsernameCounter.findMany({
      where: { NIN: { in: variants } },
      select: { counter: true, NIN: true },
    });
    if (!rows.length) return null;

    const canonical = formatNin(nin);
    const preferred = rows.find((row) => row.NIN === canonical) || rows[0];
    return { counter: preferred.counter };
  }

  /**
   * Update username counter stats
   * @param {string} nin - Team member NIN
   * @param {number} counter - Counter value
   * @returns {Promise<Object>} - Updated or created username counter object
   */
  static async updateUsernameCounterStats(nin, counter) {
    const canonical = formatNin(nin) || nin;
    const variants = ninLookupVariants(nin);
    const existing = variants.length
      ? await prisma.openMRSUsernameCounter.findMany({ where: { NIN: { in: variants } } })
      : [];
    const keeper = existing.find((row) => row.NIN === canonical) || existing[0];
    const value = parseInt(counter, 10);

    if (!keeper) {
      return prisma.openMRSUsernameCounter.create({
        data: { NIN: canonical, counter: 1 },
      });
    }

    if (keeper.NIN !== canonical) {
      const clash = existing.find((row) => row.NIN === canonical);
      if (clash) {
        await prisma.openMRSUsernameCounter.delete({ where: { NIN: keeper.NIN } });
        return prisma.openMRSUsernameCounter.update({
          where: { NIN: canonical },
          data: { counter: value, updatedAt: new Date() },
        });
      }
      return prisma.openMRSUsernameCounter.update({
        where: { NIN: keeper.NIN },
        data: { NIN: canonical, counter: value, updatedAt: new Date() },
      });
    }

    return prisma.openMRSUsernameCounter.update({
      where: { NIN: canonical },
      data: { counter: value, updatedAt: new Date() },
    });
  }

  /**
   * Get location HFR code by locationUuid
   * @param {string} locationUuid - Location UUID
   * @returns {Promise<string|null>} - Location HFR code or null if not found
   */
  static async getLocationHfrCodeByUuid(locationUuid) {
    const location = await prisma.openMRSLocation.findUnique({
      where: { uuid: locationUuid },
      select: { hfrCode: true },
    });

    return location ? location.hfrCode : null;
  }

  static async getTeamMemberByIdentifier(identifier) {
    return prisma.openMRSTeamMember.findFirst({
      where: { identifier },
    });
  }

  /**
   * Check if username is available
   * @param {string} username - Username to check
   * @returns {Promise<boolean>} - True if available, false otherwise
   */
  static async isUsernameAvailable(username) {
    const openmrssUser = await openmrsApiClient.get(`user?username=${username}`);
    if (openmrssUser.results.length > 0) {
      return false;
    } else {
      return true;
    }
  }

  // Get team members by team UUID
  static async getTeamMembersByTeamUuid(teamUuid) {
    return prisma.openMRSTeamMember.findMany({
      where: { teamUuid },
      select: {
        openMrsUuid: true,
        username: true,
        firstName: true,
        middleName: true,
        lastName: true,
        roleName: true,
        teamName: true,
        locationName: true,
        createdAt: true,
      },
    });
  }
}

export default TeamMemberRepository;
