import crypto from "crypto";
import bcrypt from "bcryptjs";
import UserRepository from "./user-repository.js";
import CustomError from "../../utils/custom-error.js";
import prisma from "../../config/prisma.js";
import ApiLogger from "../../utils/api-logger.js";
import openmrsApiClient from "../../utils/openmrs-api-client.js";
import EmailService, { isExampleDomain } from "../../utils/email-service.js";
import GenerateActivationSlug from "../../utils/generate-activation-slug.js";
import OpenMRSPersonHelper from "../openmrs/helpers/openmrs-person-helper.js";
import OpenMRSUserHelper from "../openmrs/helpers/openmrs-user-helper.js";
import TeamMemberService from "../openmrs/team-member/openmrs-team-member-service.js";
import TeamMemberRepository from "../openmrs/team-member/openmrs-team-member-repository.js";
import OpenMRSLocationRepository from "../openmrs/location/openmrs-location-repository.js";
import OpenMRSLocationService from "../openmrs/location/openmrs-location-service.js";
import { getCouncilUserUuids, getCouncilMembersPaginated } from "./council-members-repository.js";
import TeamRepository from "../openmrs/team/openmrs-team-repository.js";
import TeamRoleRepository from "../openmrs/team-role/openmrs-team-role-repository.js";
import TeamService from "../openmrs/team/openmrs-team-service.js";
import PayloadContent from "../gateway/helpers/payload-content.js";
import resendActivationCron from "../../utils/resend-activation-cron.js";
import { isExternallyManagedOpenMrsRole } from "../../utils/openmrs-managed-roles.js";

const backendUrl = process.env.BACKEND_URL || "https://ucs.moh.go.tz";
const COUNCIL_CODE_SEGMENTS = 5;
const ACTIVATION_VALIDITY_MS = 1000 * 60 * 60 * 24 * 10;
/** Legacy migration placeholder — not a real inbox; exclude from resend batches. */
const PLACEHOLDER_ACTIVATION_EMAILS = ["unknown@example.com"];

class UserService {
  static actionableActivationEmailWhere() {
    return {
      email: {
        not: null,
        notIn: ["", ...PLACEHOLDER_ACTIVATION_EMAILS],
      },
    };
  }

  /** One row per CHW (`userUuid`), not per historical slug. */
  static async countDistinctActivationUsers(where) {
    const groups = await prisma.accountActivation.groupBy({
      by: ["userUuid"],
      where,
    });
    return groups.length;
  }

  static async sumResendCountsForUsers(userUuids, scopeWhere = {}) {
    if (!userUuids?.length) return new Map();
    const groups = await prisma.accountActivation.groupBy({
      by: ["userUuid"],
      where: {
        slugType: "ACTIVATION",
        userUuid: { in: userUuids },
        ...scopeWhere,
      },
      _sum: { resendCount: true },
    });
    return new Map(groups.map((g) => [g.userUuid, Number(g._sum.resendCount) || 0]));
  }

  /**
   * First send, that slug's expiry, and the latest send for each CHW.
   * Ordered by createdAt so the first row is the original email.
   */
  static async activationTimelinesForUsers(userUuids) {
    if (!userUuids?.length) return new Map();
    const slugs = await prisma.accountActivation.findMany({
      where: { slugType: "ACTIVATION", userUuid: { in: userUuids } },
      select: { userUuid: true, createdAt: true, expiryDate: true, usedAt: true, isUsed: true },
      orderBy: { createdAt: "asc" },
    });
    const byUser = new Map();
    for (const slug of slugs) {
      const prev = byUser.get(slug.userUuid);
      if (!prev) {
        byUser.set(slug.userUuid, {
          firstSentAt: slug.createdAt,
          firstExpiredAt: slug.expiryDate,
          lastSentAt: slug.createdAt,
          activatedAt: slug.isUsed ? slug.usedAt : null,
        });
        continue;
      }
      prev.lastSentAt = slug.createdAt;
      if (slug.isUsed && slug.usedAt) prev.activatedAt = slug.usedAt;
    }
    return byUser;
  }

  static dedupeActivationsByUser(rows) {
    const seen = new Set();
    const out = [];
    for (const row of rows) {
      const key = row.userUuid;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(row);
    }
    return out;
  }

  static pickOneActivationPerUserForBatch(rows) {
    const byUser = new Map();
    for (const row of rows) {
      const key = row.userUuid;
      if (!key) continue;
      const prev = byUser.get(key);
      if (!prev || row.createdAt < prev.createdAt) {
        byUser.set(key, row);
      }
    }
    return [...byUser.values()];
  }
  /**
   * Build a Prisma where-clause fragment that scopes activations to a council.
   * Combines:
   *  1) OpenMRS user UUIDs for team members under the council subtree (any pin level)
   *  2) AccountActivation.locationCode prefixes for that council (covers recoveries
   *     whose activation row has the HRHIS code even if MySQL name matching is odd)
   */
  static async buildCouncilActivationFilter({ region, district, council } = {}) {
    if (!council || typeof council !== "string" || !council.trim()) {
      return {};
    }

    const councilName = council.trim();
    const orClauses = [];

    const userUuids = await getCouncilUserUuids(councilName);
    if (userUuids.length > 0) {
      orClauses.push({ userUuid: { in: userUuids } });
    }

    const prefixes = await UserService.resolveCouncilLocationPrefixes(region, district, councilName);
    if (prefixes.length > 0) {
      orClauses.push({
        OR: prefixes.map((prefix) => ({
          locationCode: { startsWith: prefix, mode: "insensitive" },
        })),
      });
    }

    if (orClauses.length === 0) {
      console.warn(
        `⚠️ No council activation matches for '${councilName}' ` +
          `(MySQL users=0, location prefixes=0). Stats/resends will be empty.`
      );
      return { userUuid: "__NO_MATCH__" };
    }

    return orClauses.length === 1 ? orClauses[0] : { OR: orClauses };
  }

  static async resolveCouncilLocationPrefixes(region, district, council) {
    try {
      const hierarchyRows = await prisma.openMRSLocationHierarchyView.findMany({
        where: {
          type: { equals: "Council", mode: "insensitive" },
          council: { equals: council.trim(), mode: "insensitive" },
          ...(region?.trim() && { region: { equals: region.trim(), mode: "insensitive" } }),
          ...(district?.trim() && { district: { equals: district.trim(), mode: "insensitive" } }),
        },
        select: { uuid: true },
      });
      const uuids = [...new Set(hierarchyRows.map((r) => r.uuid).filter(Boolean))];

      let codes = [];
      if (uuids.length > 0) {
        const councilLocations = await prisma.openMRSLocation.findMany({
          where: { uuid: { in: uuids }, locationCode: { not: null } },
          select: { locationCode: true },
        });
        codes.push(...councilLocations.map((l) => l.locationCode));
      }

      const underCouncil = await OpenMRSLocationRepository.getLocationCodesByCouncil(
        region,
        district,
        council
      );
      codes.push(...underCouncil);

      let prefixes = UserService.deriveCouncilPrefixes(codes);
      if (prefixes.length === 0 && uuids.length > 0) {
        const mysqlCodes = await OpenMRSLocationService.getCodesUnderLocationUuidsFromMysql(uuids);
        prefixes = UserService.deriveCouncilPrefixes(mysqlCodes);
      }
      return prefixes;
    } catch (error) {
      console.warn(`⚠️ Failed to resolve council location prefixes for '${council}':`, error.message);
      return [];
    }
  }

  static deriveCouncilPrefixes(codes) {
    const prefixes = new Set();
    for (const raw of codes || []) {
      const code = String(raw || "").trim();
      if (!code) continue;
      const segments = code.split(".").filter(Boolean);
      if (segments.length >= COUNCIL_CODE_SEGMENTS) {
        prefixes.add(segments.slice(0, COUNCIL_CODE_SEGMENTS).join("."));
      } else if (segments.length > 0) {
        prefixes.add(code);
      }
    }
    return [...prefixes];
  }
  static normalizeEmail(value) {
    return String(value || "").trim().toLowerCase();
  }

  static async findLoginEmailOwner(email, excludeId = null) {
    const normalized = UserService.normalizeEmail(email);
    if (!normalized) return null;
    return prisma.user.findFirst({
      where: {
        email: { equals: normalized, mode: "insensitive" },
        isDeleted: false,
        ...(excludeId ? { NOT: { id: excludeId } } : {}),
      },
      select: { id: true, email: true },
    });
  }

  static async assertLoginEmailAvailable(email, excludeId = null) {
    const owner = await UserService.findLoginEmailOwner(email, excludeId);
    if (owner) {
      throw new CustomError("This email is already used for a manager login.", 409);
    }
  }

  static async emailAvailability(email, excludeId = null) {
    const normalized = UserService.normalizeEmail(email);
    if (!normalized || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
      return { available: false, reason: "invalid", email: normalized };
    }
    const owner = await UserService.findLoginEmailOwner(normalized, excludeId);
    return { available: !owner, email: normalized };
  }

  static async createUser(userData) {
    const role = await prisma.role.findUnique({ where: { id: userData.roleId } });
    if (!role) {
      throw new CustomError("Invalid role.", 400);
    }

    const trimOrNull = (v) => {
      const s = typeof v === "string" ? v.trim() : "";
      return s || null;
    };

    if (role.name === "COUNCIL_COORDINATOR") {
      const assignedRegion = trimOrNull(userData.assignedRegion);
      const assignedDistrict = trimOrNull(userData.assignedDistrict);
      const assignedCouncil = trimOrNull(userData.assignedCouncil);
      if (!assignedRegion || !assignedDistrict || !assignedCouncil) {
        throw new CustomError("Region, district, and council are required for council coordinators.", 400);
      }
      userData.assignedRegion = assignedRegion;
      userData.assignedDistrict = assignedDistrict;
      userData.assignedCouncil = assignedCouncil;
    } else {
      userData.assignedRegion = null;
      userData.assignedDistrict = null;
      userData.assignedCouncil = null;
    }

    userData.email = UserService.normalizeEmail(userData.email);
    if (!userData.email) {
      throw new CustomError("Email is required.", 400);
    }
    await UserService.assertLoginEmailAvailable(userData.email);
    userData.phoneNumber = trimOrNull(userData.phoneNumber);

    if (userData.phoneNumber) {
      const existingPhone = await prisma.user.findFirst({
        where: { phoneNumber: userData.phoneNumber, isDeleted: false },
        select: { email: true, firstName: true, lastName: true },
      });
      if (existingPhone) {
        throw new CustomError(
          `This phone number is already used by ${existingPhone.firstName} ${existingPhone.lastName} (${existingPhone.email}). Use another number or leave phone blank.`,
          409,
        );
      }
    }

    const hashedPassword = await bcrypt.hash(userData.password, 10);
    userData.password = hashedPassword;

    let newUser;
    try {
      newUser = await UserRepository.createUser(userData);
    } catch (err) {
      if (err?.code === "P2002") {
        const target = Array.isArray(err.meta?.target) ? err.meta.target.join(", ") : "";
        const field = /phone/i.test(target) ? "phone number" : /email/i.test(target) ? "email" : "field";
        throw new CustomError(`A user with this ${field} already exists.`, 409);
      }
      throw err;
    }
    const { password, ...safeUserData } = newUser;
    return safeUserData;
  }

  static formatManagerUsersForClient(usersData) {
    if (!usersData?.users?.length) return usersData;
    return {
      ...usersData,
      users: usersData.users.map((row) => {
        const roleObj = row.role && typeof row.role === "object" ? row.role : null;
        return {
          ...row,
          roleId: roleObj?.id ?? null,
          roleName: roleObj?.name ?? (typeof row.role === "string" ? row.role : null),
          role: roleObj?.name ?? (typeof row.role === "string" ? row.role : null),
        };
      }),
    };
  }

  // 🔹 Pass pagination params
  static async getAllUsers(page, limit, search = null) {
    const usersData = await UserRepository.getAllUsers(page, limit, search);
    return UserService.formatManagerUsersForClient(usersData);
  }

  static async getManagerRoles() {
    return UserRepository.getAllRoles();
  }

  static async getUserById(userId) {
    const user = await UserRepository.getUserById(userId);
    if (!user) throw new Error("User not found.");
    const { password, ...safeUserData } = user;
    return safeUserData;
  }

  static async updateUser(userId, userData) {
    if (userData.password) {
      const hashedPassword = await bcrypt.hash(userData.password, 10);
      userData.password = hashedPassword;
    }
    const updatedUser = await UserRepository.updateUser(userId, userData);
    const { password, ...safeUserData } = updatedUser;
    return safeUserData;
  }

  static managerAccountSelect() {
    return {
      id: true,
      firstName: true,
      middleName: true,
      lastName: true,
      email: true,
      phoneNumber: true,
      status: true,
      joinDate: true,
      lastLogin: true,
      assignedRegion: true,
      assignedDistrict: true,
      assignedCouncil: true,
      role: { select: { id: true, name: true, description: true } },
    };
  }

  static async getManagerAccount(userId) {
    const user = await prisma.user.findFirst({
      where: { id: userId, isDeleted: false },
      select: UserService.managerAccountSelect(),
    });
    if (!user) throw new CustomError("User not found.", 404);
    return user;
  }

  static async updateOwnProfile(userId, input) {
    const current = await prisma.user.findFirst({
      where: { id: userId, isDeleted: false },
      select: { id: true, phoneNumber: true },
    });
    if (!current) throw new CustomError("User not found.", 404);
    const trimOrNull = (value) => {
      const text = typeof value === "string" ? value.trim() : "";
      return text || null;
    };
    const email = UserService.normalizeEmail(input.email);
    if (!email) throw new CustomError("Email is required.", 400);
    await UserService.assertLoginEmailAvailable(email, userId);
    const phoneNumber = trimOrNull(input.phoneNumber);
    if (phoneNumber && phoneNumber !== current.phoneNumber) {
      const phoneOwner = await prisma.user.findFirst({
        where: { phoneNumber, isDeleted: false, NOT: { id: userId } },
        select: { id: true },
      });
      if (phoneOwner) throw new CustomError("Another manager already uses this phone number.", 409);
    }
    const updated = await prisma.user.update({
      where: { id: userId },
      data: {
        firstName: String(input.firstName || "").trim(),
        middleName: trimOrNull(input.middleName),
        lastName: String(input.lastName || "").trim(),
        email,
        phoneNumber,
      },
      select: {
        id: true,
        firstName: true,
        middleName: true,
        lastName: true,
        email: true,
        phoneNumber: true,
        role: { select: { name: true } },
      },
    });
    return { ...updated, role: updated.role?.name || null };
  }

  static async changeOwnPassword(userId, currentPassword, newPassword, confirmPassword) {
    if (!currentPassword) throw new CustomError("Current password is required.", 400);
    if (newPassword !== confirmPassword) throw new CustomError("The two passwords do not match.", 400);
    const strong = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[!@#$%^&*]).{8,}$/.test(newPassword || "");
    if (!strong) {
      throw new CustomError("Use at least 8 characters with uppercase, lowercase, a number, and one of !@#$%^&*.", 400);
    }
    const user = await prisma.user.findFirst({
      where: { id: userId, isDeleted: false },
      select: { password: true },
    });
    if (!user) throw new CustomError("User not found.", 404);
    const matches = await bcrypt.compare(currentPassword, user.password);
    if (!matches) throw new CustomError("Current password is incorrect.", 400);
    const hashed = await bcrypt.hash(newPassword, 10);
    await prisma.user.update({ where: { id: userId }, data: { password: hashed } });
    return { changed: true };
  }

  static async updateManagerAccount(userId, input, actor) {
    const current = await UserService.getManagerAccount(userId);
    const trimOrNull = (value) => {
      const text = typeof value === "string" ? value.trim() : "";
      return text || null;
    };
    const role = await prisma.role.findUnique({ where: { id: Number(input.roleId) } });
    if (!role) throw new CustomError("Invalid role.", 400);

    const email = UserService.normalizeEmail(input.email);
    if (!email) throw new CustomError("Email is required.", 400);
    await UserService.assertLoginEmailAvailable(email, userId);

    const phoneNumber = trimOrNull(input.phoneNumber);
    if (phoneNumber) {
      const phoneOwner = await prisma.user.findFirst({
        where: { phoneNumber, isDeleted: false, NOT: { id: userId } },
        select: { id: true },
      });
      if (phoneOwner) throw new CustomError("Another manager already uses this phone number.", 409);
    }

    let assignedRegion = null;
    let assignedDistrict = null;
    let assignedCouncil = null;
    if (role.name === "COUNCIL_COORDINATOR") {
      assignedRegion = trimOrNull(input.assignedRegion);
      assignedDistrict = trimOrNull(input.assignedDistrict);
      assignedCouncil = trimOrNull(input.assignedCouncil);
      if (!assignedRegion || !assignedDistrict || !assignedCouncil) {
        throw new CustomError("Region, district, and council are required for a council coordinator.", 400);
      }
    }

    const next = {
      firstName: String(input.firstName || "").trim(),
      middleName: trimOrNull(input.middleName),
      lastName: String(input.lastName || "").trim(),
      email,
      phoneNumber,
      roleId: role.id,
      assignedRegion,
      assignedDistrict,
      assignedCouncil,
    };

    const before = {
      firstName: current.firstName,
      middleName: current.middleName,
      lastName: current.lastName,
      email: current.email,
      phoneNumber: current.phoneNumber,
      role: current.role?.name || "",
      assignedRegion: current.assignedRegion,
      assignedDistrict: current.assignedDistrict,
      assignedCouncil: current.assignedCouncil,
    };
    const after = { ...next, role: role.name };
    const labels = {
      firstName: "First name",
      middleName: "Middle name",
      lastName: "Last name",
      email: "Email",
      phoneNumber: "Phone",
      role: "Role",
      assignedRegion: "Region",
      assignedDistrict: "District",
      assignedCouncil: "Council",
    };
    const changes = Object.keys(labels)
      .filter((key) => String(before[key] || "") !== String(after[key] || ""))
      .map((key) => ({
        label: labels[key],
        from: before[key] || "—",
        to: after[key] || "—",
      }));

    if (!changes.length) {
      return { user: current, changes: [], notified: false };
    }

    const updated = await prisma.user.update({
      where: { id: userId },
      data: next,
      select: UserService.managerAccountSelect(),
    });

    const recipients = [...new Set([current.email, updated.email].filter(Boolean))];
    const actorLabel = actor?.email || actor?.name || "an administrator";
    const rows = changes
      .map(
        (change) =>
          `<tr><td style="padding:6px 10px;border:1px solid #e5e7eb;">${change.label}</td><td style="padding:6px 10px;border:1px solid #e5e7eb;">${change.from}</td><td style="padding:6px 10px;border:1px solid #e5e7eb;">${change.to}</td></tr>`,
      )
      .join("");
    const text = [
      `Your UCS manager account was updated by ${actorLabel}.`,
      ...changes.map((change) => `${change.label}: ${change.from} → ${change.to}`),
      "If you did not expect this change, contact your administrator.",
    ].join("\n");
    let simulated = false;
    let invalidDomain = false;
    let delivered = 0;
    for (const to of recipients) {
      const info = await EmailService.sendEmail({
        to,
        subject: "Your UCS manager account was updated",
        text,
        html: `<p>Your UCS manager account was updated by <strong>${actorLabel}</strong>.</p>
          <table style="border-collapse:collapse;font-size:14px;"><thead><tr><th style="padding:6px 10px;border:1px solid #e5e7eb;text-align:left;">Field</th><th style="padding:6px 10px;border:1px solid #e5e7eb;text-align:left;">Previous</th><th style="padding:6px 10px;border:1px solid #e5e7eb;text-align:left;">Now</th></tr></thead><tbody>${rows}</tbody></table>
          <p>If you did not expect this change, contact your administrator.</p>`,
      });
      if (info?.invalidDomain) invalidDomain = true;
      else if (info?.simulated) simulated = true;
      else delivered += 1;
    }

    return { user: updated, changes, notified: delivered > 0, simulated, invalidDomain };
  }

  static async requestManagerPasswordReset(userId, actor) {
    const user = await UserService.getManagerAccount(userId);
    if (isExampleDomain(user.email)) {
      throw new CustomError("The email domain is not valid, so the password reset was not sent.", 400);
    }
    const now = new Date();
    await prisma.managerPasswordReset.updateMany({
      where: { userId, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    });
    const slug = crypto.randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + 1000 * 60 * 60 * 24);
    await prisma.managerPasswordReset.create({
      data: { userId, slug, expiresAt },
    });
    const resetUrl = `${backendUrl}/api/v1/user/manager/reset/${slug}`;
    const actorLabel = actor?.email || actor?.name || "an administrator";
    const info = await EmailService.sendEmail({
      to: user.email,
      subject: "Reset your UCS manager password",
      text: `${actorLabel} requested a password reset for your UCS manager account. Create a new password within 24 hours: ${resetUrl}`,
      html: `<p><strong>${actorLabel}</strong> requested a password reset for your UCS manager account.</p>
        <p><a href="${resetUrl}">Create a new password</a>. This link expires in 24 hours and can be used once.</p>
        <p>If you did not expect this, contact your administrator. Your current password stays active until you finish the reset.</p>`,
    });
    return { email: user.email, expiresAt, simulated: Boolean(info?.simulated) };
  }

  static async renderManagerReset(slug) {
    const reset = await prisma.managerPasswordReset.findUnique({
      where: { slug },
      include: { user: { select: { email: true, isDeleted: true } } },
    });
    if (!reset || reset.user?.isDeleted) {
      return { alert: true, login: false, message: "This reset link is not valid." };
    }
    if (reset.usedAt) {
      return { alert: true, login: false, message: "This reset link has already been used." };
    }
    if (reset.expiresAt.getTime() < Date.now()) {
      return { alert: true, login: false, message: "This reset link has expired. Ask an administrator to send a new one." };
    }
    return { alert: false, login: true, slug, email: reset.user.email, message: "" };
  }

  static async completeManagerReset(slug, password, confirmPassword) {
    const page = await UserService.renderManagerReset(slug);
    if (!page.login) return page;
    if (password !== confirmPassword) {
      return { ...page, alert: true, message: "The two passwords do not match." };
    }
    const strong = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[!@#$%^&*]).{8,}$/.test(password || "");
    if (!strong) {
      return {
        ...page,
        alert: true,
        message: "Use at least 8 characters with uppercase, lowercase, a number, and one of !@#$%^&*.",
      };
    }
    const reset = await prisma.managerPasswordReset.findUnique({ where: { slug } });
    const hashed = await bcrypt.hash(password, 10);
    await prisma.$transaction([
      prisma.user.update({ where: { id: reset.userId }, data: { password: hashed } }),
      prisma.managerPasswordReset.update({ where: { slug }, data: { usedAt: new Date() } }),
    ]);
    if (isExampleDomain(page.email)) {
      return {
        alert: true,
        login: false,
        message: "Your password was saved. The email domain is not valid, so no confirmation was sent.",
      };
    }
    const info = await EmailService.sendEmail({
      to: page.email,
      subject: "Your UCS manager password was changed",
      text: "Your UCS manager password was just changed. If you did not do this, contact an administrator immediately.",
      html: "<p>Your UCS manager password was just changed.</p><p>If you did not do this, contact an administrator immediately.</p>",
    });
    return {
      alert: false,
      login: false,
      message: info?.simulated
        ? "Your password was saved. Email delivery is off, so the confirmation was not sent."
        : "Your password was saved. A confirmation was sent to your email. You can close this page and sign in.",
    };
  }

  /**
   * Delete a user by ID
   * @param {string} userId - The ID of the user to delete
   * @returns {Promise<void>} - A promise that resolves when the user is deleted
   * @throws {Error} - Throws an error if the user is not found or if there is an issue with deletion
   * @description This method deletes a user by their ID. It first checks if the user exists, and if so, it deletes the user from the database.
   */
  static async deactivateUser(userId) {
    const user = await prisma.user.findFirst({
      where: { id: userId, isDeleted: false },
      select: { id: true, email: true },
    });
    if (!user) {
      throw new CustomError("User not found.", 404);
    }

    const deletedAt = new Date();
    await prisma.$transaction([
      prisma.user.update({
        where: { id: userId },
        data: {
          isDeleted: true,
          deletedAt,
          status: "INACTIVE",
        },
      }),
      prisma.userToken.deleteMany({ where: { userId } }),
      prisma.managerPasswordReset.deleteMany({ where: { userId, usedAt: null } }),
    ]);

    return { id: user.id, email: user.email, isDeleted: true, deletedAt };
  }

  static async deleteUser(userId) {
    return UserService.deactivateUser(userId);
  }

  /**
   * Activate new CHW account route
   * @param {Request} req
   * @param {Response} res
   * @param {NextFunction} next
   */
  static async renderActivationPage(req, res, next) {
    try {
      const slug = req.params.slug;
      const activation = await prisma.accountActivation.findUnique({
        where: {
          slug,
        },
      });
      const member = await prisma.openMRSTeamMember.findUnique({
        where: { userUuid: activation.userUuid },
      });

      if (!member) return { alert: true, message: "Kiungo ulichotumia sio sahihi.", slug, login: false };

      if (!activation) return { alert: true, message: "Kiungo ulichotumia sio sahihi.", slug, login: false };
      if (activation.isUsed) return { alert: true, message: "Akaunti hii tayari inatumika.", slug, login: false };
      if (Date.now() > activation.expiryDate) return { alert: true, message: "Muda wa kuwasha akaunti umepitiliza.", slug, login: false, resend: true, username: member.username };
      console.log("🔄 Valid activation link received, rendering activation page for slug: ", slug);
      await ApiLogger.log(req, activation);
      return { alert: false, alertMessage: "Ingiza password mpya ya UCS.", slug, login: true, username: member.username, resend: false };
    } catch (error) {
      await ApiLogger.log(req, { statusCode: error.statusCode || 500, body: error.message });
      throw new CustomError(error.message, error.status || 500);
    }
  }

  /**
   * Handle new Activation route
   * @param {Request} req
   * @param {Response} res
   * @param {NextFunction} next
   */
  static async activateChwAccount(slug, password, confirmPassword) {
    try {
      const activation = await prisma.accountActivation.findUnique({
        where: {
          slug,
        },
      });

      if (!activation.userUuid) return { alert: true, message: "Kiungo ulichotumia sio sahihi.", slug, login: false };

      if (activation.isUsed || Date.now() > new Date(activation.expiryDate)) {
        return { alert: true, message: "Muda wa kuwasha akaunti umepitiliza.", slug, login: false };
      }

      const member = await prisma.openMRSTeamMember.findUnique({
        where: { userUuid: activation.userUuid },
      });

      if (!member) return { alert: true, message: "Kiungo ulichotumia sio sahihi.", slug, login: false };
      if (password !== confirmPassword) {
        return { alert: true, message: "Password ulizoingiza hazifanani.", slug, login: true, username: member.username };
      }

      // Update OpenMRS password
      const openmrsUser = await openmrsApiClient.postReturningRawResponse(`password/${activation.userUuid}`, {
        newPassword: password,
      });
      console.log("🔄 OpenMRS user updated successfully: ", openmrsUser.statusCode);
      if (openmrsUser.status !== 200) {
        return { alert: true, message: "Kuna tatizo!. Tafadhali jaribu tena baadaye.", slug, login: false };
      }
      // Save activation status
      const newActivation = await prisma.accountActivation.update({
        where: { slug },
        data: {
          isUsed: true,
          usedAt: new Date(),
        },
      });

      // Log the activation
      await ApiLogger.log({ newActivation, openmrsUser });
      console.log("🔄 Activation successful for slug: ", slug);

      // Respond to the user frontend on success
      return { alert: false, message: "Akaunti ya WAJA/UCS imeundwa. Sasa unaweza kutumia akaunti hiyo kwenye kishkwambi ulichopewa.", login: false };
    } catch (error) {
      await ApiLogger.log({ statusCode: error.statusCode || 500, body: error.message });
      throw new CustomError(error.message, error.status || 500);
    }
  }

  static buildPendingActivationEmail(member, slug) {
    const activationUrl = `${backendUrl}/api/v1/user/chw/activate/${slug}`;
    const username = member.username || "";
    return {
      to: member.email,
      subject: "Kufungua Akaunti ya UCS/WAJA",
      text: `Hongera, umeandikishwa katika mfumo wa UCS. Tafadhali fuata linki hii kuweza kufungua akaunti yako ili uweze kutumia kishkwambi(Tablet) cha kazi: ${activationUrl}. Upatapo kishkwambi chako, tumia namba yako ya simu kama jina la mtumiaji (${username}).`,
      html: `<h1><strong>Hongera!</strong></h1> <p>Umeandikishwa katika mfumo wa UCS. Tafadhali fuata linki hii kuweza kuhuisha akaunti yako ili uweze kutumia kishkwambi(Tablet) chako.</p>
             <p><a href="${activationUrl}" style="color:#2596be; text-decoration:underline; font-size:1.1rem;">Fungua Akaunti</a></p>
             <p>Upatapo kishkwambi chako, tumia namba yako ya simu kama jina la mtumiaji: <strong>(${username})</strong>.</p><br>`,
    };
  }

  /**
   * Keep one pending ACTIVATION row in sync with OpenMRS/local credentials, drop stale open slugs, resend mail.
   * Used when HRHIS updates email/phone/username before the CHW has activated.
   */
  static async refreshPendingActivationAfterCredentialChange(member, { req } = {}) {
    const userUuid = member?.userUuid;
    const email = member?.email?.trim();
    if (!userUuid || !email) {
      return { sent: false, reason: "missing_user_or_email" };
    }

    const keep = await prisma.accountActivation.findFirst({
      where: { userUuid, slugType: "ACTIVATION", isUsed: false },
      orderBy: { createdAt: "desc" },
    });
    if (!keep) {
      return { sent: false, reason: "no_open_activation" };
    }

    const fullName =
      [member.firstName, member.lastName].filter(Boolean).join(" ").trim() || keep.fullName || null;
    const expiryDate = new Date(Date.now() + ACTIVATION_VALIDITY_MS);

    const updated = await prisma.accountActivation.update({
      where: { id: keep.id },
      data: {
        email,
        phoneNumber: member.phoneNumber?.trim() || keep.phoneNumber,
        nin: member.NIN || keep.nin,
        fullName,
        expiryDate,
        facility: member.locationName || keep.facility,
        isResent: true,
        resendCount: { increment: 1 },
      },
    });

    let invalidatedCount = 0;
    await prisma.$transaction(async (tx) => {
      const stale = await tx.accountActivation.findMany({
        where: {
          userUuid,
          slugType: "ACTIVATION",
          isUsed: false,
          id: { not: keep.id },
        },
        select: { id: true },
      });
      const staleIds = stale.map((row) => row.id);
      invalidatedCount = staleIds.length;
      if (staleIds.length > 0) {
        await tx.openMRSTeamMember.updateMany({
          where: { accountActivationId: { in: staleIds } },
          data: { accountActivationId: null },
        });
        await tx.accountActivation.deleteMany({
          where: { id: { in: staleIds } },
        });
      }
      await tx.openMRSTeamMember.updateMany({
        where: { userUuid },
        data: { accountActivationId: keep.id },
      });
    });

    try {
      await EmailService.sendEmail(UserService.buildPendingActivationEmail(member, updated.slug));
    } catch (emailError) {
      console.error(
        `⚠️ Pending activation refreshed for ${userUuid} but email to ${email} failed:`,
        emailError.message
      );
      if (req) {
        await ApiLogger.log(req, {
          statusCode: 500,
          body: {
            action: "REFRESH_PENDING_ACTIVATION",
            slug: updated.slug,
            email,
            invalidatedCount,
            emailError: emailError.message,
          },
        });
      }
      return { sent: false, reason: "email_failed", slug: updated.slug, invalidatedCount };
    }

    console.log(
      `✅ Refreshed pending activation for ${userUuid} (slug ${updated.slug}, invalidated ${invalidatedCount} stale slug(s)).`
    );
    if (req) {
      await ApiLogger.log(req, {
        statusCode: 200,
        body: {
          action: "REFRESH_PENDING_ACTIVATION",
          slug: updated.slug,
          email,
          invalidatedCount,
        },
      });
    }
    return { sent: true, slug: updated.slug, activationId: keep.id, invalidatedCount };
  }

  /**
   * Handle email resend route
   * @param {Request} req
   * @param {Response} res
   * @param {NextFunction} next
   */
  static async handleResendEmail(req, res, next) {
    try {
      const slug = req.params.slug;
      console.log("🔄 Resending activation email for slug: ", slug);
      const activation = await prisma.accountActivation.findUnique({
        where: {
          slug,
        },
      });

      if (!activation) return { alert: true, message: "Kiungo ulichotumia sio sahihi.", slug, login: false };

      const member = await prisma.openMRSTeamMember.findUnique({
        where: { userUuid: activation.userUuid },
      });

      if (!member) return { alert: true, message: "Kiungo ulichotumia sio sahihi.", slug, login: false };

      if (activation.isUsed) return { alert: true, message: "Akaunti hii tayari inatumika.", slug, login: false };

      if (req.params.emailChange) {
        const refreshed = await UserService.refreshPendingActivationAfterCredentialChange(member, { req });
        if (refreshed.sent) {
          return {
            alert: false,
            message: "Umetumiwa email mpya ya kuunda akaunti ya UCS.",
            slug: refreshed.slug,
            login: false,
          };
        }
      }

      if (Date.now() < activation.expiryDate) {
        return { alert: true, message: "Linki uliyotumiwa awali ipo sawa, itumie.", slug, login: true, resend: false };
      }
      const openSlugs = await prisma.accountActivation.findMany({
        where: {
          userUuid: activation.userUuid,
          slugType: "ACTIVATION",
          isUsed: false,
          expiryDate: {
            gte: new Date(),
          },
        },
      });

      console.log("🔄 Open slugs for user: ", openSlugs);
      console.log("Request is Email Change: ", req.params.emailChange);
      if (openSlugs.length > 0 && !req.params.emailChange) return { alert: true, message: "Tumia linki mpya uliyotumiwa kwenye email.", slug, login: false, resend: false };
      console.log("🔄 Valid email resend request received, resending the email for slug: ", slug);

      let payload = {};
      payload.email = member.email || activation.email;
      payload.nin = member.NIN || activation.nin;
      payload.firstName = member.firstName;
      payload.lastName = member.lastName;
      payload.phoneNumber = member.phoneNumber || activation.phoneNumber;
      payload.locationCode = activation.locationCode;

      // Generate an activation slug and record
      const newSlug = await GenerateActivationSlug.generate(activation.userUuid, payload, member, "ACTIVATION", 64);

      await EmailService.sendEmail(UserService.buildPendingActivationEmail(member, newSlug));

      await prisma.accountActivation.update({
        where: { id: activation.id },
        data: { isResent: true, resendCount: { increment: 1 } },
      });

      await ApiLogger.log(req, { statusCode: 200, body: { slug: newSlug, email: member.email, slugType: "Reactivation" } });
      console.log("🔄 Activation email resent successfully for slug: ", newSlug);
      return { alert: false, message: "Umetumiwa email mpya ya kuunda akaunti ya UCS.", slug: newSlug, login: false };
    } catch (error) {
      await ApiLogger.log(req, { statusCode: error.statusCode || 500, body: error.message });
      throw new CustomError(error.message, error.status || 500);
    }
  }

  /**
   * Handle forgotten password
   * @param {Request} req - The request object containing the username
   * @param {Response} res - The response object
   * @param {NextFunction} next - The next middleware function
   * @returns {Promise<string>} - A message indicating the result of the operation
   * @throws {CustomError} - Throws a CustomError if there is an issue with the request
   * @description This method handles the forgotten password request for a user.
   */
  static async handleForgotPassword(req, res, next) {
    try {
      const { username } = req.params;
      if (!username) throw new CustomError("Username is required", 400);

      // The mobile app sometimes sends the OpenMRS team_member.identifier
      // (username plus facility HFR code) instead of users.username.
      let matchedBy = "username";
      let member = await prisma.openMRSTeamMember.findFirst({
        where: { username },
      });
      if (!member) {
        member = await prisma.openMRSTeamMember.findUnique({
          where: { identifier: username },
        });
        if (member) matchedBy = "identifier";
      }
      if (!member) throw new CustomError("User not found", 404);

      // Check if the user has an active activation slug
      const activationStatus = await prisma.accountActivation.findFirst({
        where: {
          userUuid: member.userUuid,
          slugType: "ACTIVATION",
          isUsed: false,
          expiryDate: {
            gte: new Date(),
          },
        },
      });
      if (activationStatus) {
        throw new CustomError("You have an active activation request. Please activate your account first.", 400);
      }
      // Check if the user has an active password reset slug
      const passwordResetStatus = await prisma.accountActivation.findFirst({
        where: {
          userUuid: member.userUuid,
          slugType: "RESET",
          isUsed: false,
          expiryDate: {
            gte: new Date(),
          },
        },
      });
      if (passwordResetStatus) {
        throw new CustomError("You have an active password reset request. Please check your email.", 400);
      }

      // Generate new reset token for the member
      const resetPayload = {
        message: {
          body: [
            {
              email: member.email,
              NIN: member.NIN,
              firstName: member.firstName,
              lastName: member.lastName,
              phoneNumber: member.phoneNumber,
              locationCode: member.locationCode ?? null,
            },
          ],
        },
      };
      const resetToken = await GenerateActivationSlug.generate(member.userUuid, resetPayload, member, "RESET", 32);
      const resetUrl = `${backendUrl}/api/v1/user/chw/reset/${resetToken}`;

      // Send email to the member with the reset link
      await EmailService.sendEmail({
        to: member.email,
        subject: "Kubadili nenosiri la UCS/WAJA",
        text: `Kuweka nenosiri jipya la UCS/WAJA, tafadhali fuata linki hii: ${resetUrl}`,
        html: `<h1><strong>Badili Nenosiri</strong></h1> <p>Ili kubadilisha nenosiri unalotumia kweye UCS/WAJA tafadhali fuata linki hii:</p>
               <p><a href="${resetUrl}" style="color:#2596be; text-decoration:underline; font-size:1.1rem;">Badili Nenosiri</a></p>`,
      });

      // Log the password reset request
      await ApiLogger.log(req, { statusCode: 200, body: { slug: resetToken, email: member.email, matchedBy } });
      console.log("🔄 Activation email resent successfully for slug: ", resetToken);

      return "Password reset email sent successfully";
    } catch (error) {
      // Log the error
      console.error("Error in handleForgotPassword: ", error.message);
      await ApiLogger.log(req, { statusCode: error.statusCode || 500, body: error.message });
      throw new CustomError(error.message, error.status || 500);
    }
  }

  /**
   * Create a new CHW account
   * @param {Request} req - The request object containing the CHW data
   * @param {Response} res - The response object
   * @param {NextFunction} next - The next middleware function
   * @returns {Promise<TeamMember>} - The created CHW account
   * @throws {CustomError} - Throws a CustomError if there is an issue with the request
   * @description This method handles the creation of a new CHW account.
   */
  static async createChwAccount(req, _res, _next) {
    console.log("🔄 Registering CHW from the frontend...");
    let newPerson = null;
    try {
      // Get the payload from the request body
      const payload = req.body;

      const role = await TeamRoleRepository.getTeamRoleByUUID(payload.selectedRole);
      if (!role) {
        throw new CustomError("Unknown OpenMRS team role.", 400);
      }
      if (isExternallyManagedOpenMrsRole(role)) {
        throw new CustomError(
          "iCCHW and Peer Educator accounts are not created here. iCCHW is registered from HRHIS, and Peer Educators from the peers app.",
          400
        );
      }

      // Check if the CHW exists in team members by NIN
      const teamMember = await TeamMemberRepository.getTeamMemberByNin(payload.NIN);

      if (teamMember) {
        throw new CustomError("Duplicate CHW ID found.", 409);
      }

      // Check if the location exists
      const location = await OpenMRSLocationRepository.getLocationByHfrCode(payload.hfrCode);
      if (!location) {
        throw new CustomError("Invalid hfrCode.", 404);
      }

      // GET teamMemberLocation by location Code attribute
      const teamMemberLocation = await OpenMRSLocationRepository.getLocationByCode(payload.locationCode);
      if (!teamMemberLocation) {
        throw new CustomError("Invalid locationCode.", 404);
      }

      // Check if a team exists without location
      let team = await TeamRepository.getTeamByLocationUuid(location.uuid);

      if (!team) {
        // Create a new team and asign it to the team  object
        const newTeam = await TeamService.createTeam(location);
        team = newTeam;
      }

      // Create a new person in OpenMRS if team member does not exist by NIN
      const newPerson = await OpenMRSPersonHelper.createPersonWithAttributes(payload);

      // Create a new OpenMRS user
      const newUser = await OpenMRSUserHelper.create(payload, newPerson.uuid);

      if (!newUser || !newUser.uuid) {
        await openmrsApiClient.delete(`person/${newPerson.uuid}`);
        throw new CustomError("Failed to create OpenMRS user. Probable duplicate username", 500);
      }

      let newPayload = {};
      newPayload.message = {};
      newPayload.message.body = [];
      newPayload.message.body.push({
        uuid: newUser.uuid,
        username: newUser.username,
        password: payload.password,
        email: payload.email,
        phoneNumber: payload.phoneNumber,
        locationCode: payload.locationCode,
        hfrCode: payload.hfrCode,
        nin: payload.NIN,
        userUuid: newUser.uuid,
      });

      let validatedContent = {};
      validatedContent.teamMemberLocation = teamMemberLocation;
      validatedContent.team = team;

      // Create a new team member in OpenMRS and in local Repo
      const newTeamMember = await TeamMemberService.createTeamMember(
        newUser,
        newPayload,
        validatedContent,
        newPerson,
        role.uuid
      );
      console.log("✅ CHW registered successfuly.");

      // Generate an activation slug and record
      const slug = await GenerateActivationSlug.generate(newUser.uuid, newPayload, newTeamMember, "ACTIVATION", 32);
      const backendUrl = process.env.BACKEND_URL || "https://ucs.moh.go.tz";
      const activationUrl = `${backendUrl}/api/v1/user/chw/activate/${slug}`;

      // Send email to the CHW with their login credentials
      try {
        await EmailService.sendEmail({
          to: newTeamMember.email,
          subject: "Kufungua Akaunti ya UCS/WAJA",
          text: `Hongera, umeandikishwa katika mfumo wa UCS. Tafadhali fuata linki hii kuweza kufungua akaunti yako ili uweze kutumia kishkwambi(Tablet) cha kazi: ${activationUrl}. Upatapo kishkwambi chako, tumia namba yako ya simu kama jina la mtumiaji (${newTeamMember.username}).`,
          html: `<h1><strong>Hongera!</strong></h1> <p>Umeandikishwa katika mfumo wa UCS. Tafadhali fuata linki hii kuweza kuhuisha akaunti yako ili uweze kutumia kishkwambi(Tablet) chako.</p>
             <p><a href="${activationUrl}" style="color:#2596be; text-decoration:underline; font-size:1.1rem;">Fungua Akaunti</a></p>
             <p>Upatapo kishkwambi chako, tumia namba yako ya simu kama jina la mtumiaji: <strong>(${newTeamMember.username})</strong>.</p><br>`,
        });
        console.log("✅ Email sent successfully to CHW");
      } catch (emailError) {
        console.error("❌ Failed to send email to CHW:", emailError.message);

        // Delete the created person and user when email sending fails
        if (newPerson && newPerson.uuid) {
          try {
            // Use OpenMRS API to delete the person
            await openmrsApiClient.delete(`person/${newPerson.uuid}`);
            console.log(`🗑️  Successfully deleted person with UUID: ${newPerson.uuid} due to email failure`);
          } catch (deleteError) {
            console.error(`❌ Failed to delete person with UUID: ${newPerson.uuid}`, deleteError);
          }
        }

        // Throw the email error to be caught by the outer catch block
        throw new CustomError(`Failed to send activation email: ${emailError.message}`, 500);
      }
      // <hr><small>Majaribio: tumia password hii kwenye UAT: <span style="color:tomato">${newTeamMember.password}</span></small>`,

      // Log the entire brouhaha
      await ApiLogger.log(req, { member: newTeamMember, slug });
      return newTeamMember;
    } catch (error) {
      await ApiLogger.log(req, { statusCode: error.statusCode || 500, body: error.message });
      console.error("❌ Error while registering CHW from HRHIS:", error.message);

      // Rethrow with CustomError for the controller to catch
      throw new CustomError(error.message, error.statusCode || 400);
    }
  }

  /**
   * Get activation email metrics for CHW accounts.
   * Mirrors (and extends) stats from ucs-peers email settings.
   * @param {Object} [opts] - Optional filter by council
   * @param {string} [opts.region] - Region name (with district and council)
   * @param {string} [opts.district] - District name (with council)
   * @param {string} [opts.council] - Council name; when set, stats are scoped to that council only
   */
  static async getActivationEmailStats(opts = {}) {
    const now = new Date();
    const { region, district, council } = opts;

    const councilFilter = council
      ? await UserService.buildCouncilActivationFilter({ region, district, council })
      : {};

    const baseWhere = { slugType: "ACTIVATION", ...councilFilter };

    const [unsentExpired, activated, expiredResent, openNotUsed, total, resentCount] = await Promise.all([
      UserService.countDistinctActivationUsers({
        ...baseWhere,
        isUsed: false,
        isResent: false,
        expiryDate: { lt: now },
      }),
      UserService.countDistinctActivationUsers({
        ...baseWhere,
        isUsed: true,
      }),
      UserService.countDistinctActivationUsers({
        ...baseWhere,
        isUsed: false,
        isResent: true,
        expiryDate: { lt: now },
      }),
      UserService.countDistinctActivationUsers({
        ...baseWhere,
        isUsed: false,
        expiryDate: { gte: now },
      }),
      prisma.accountActivation.count({
        where: baseWhere,
      }),
      UserService.countDistinctActivationUsers({
        ...baseWhere,
        isResent: true,
      }),
    ]);

    return {
      unsentExpired,
      activated,
      expiredResent,
      openNotUsed,
      total,
      resentCount,
    };
  }

  /**
   * Resend activation emails for expired, never-resent activations (single batch).
   * When locationFilter.council is set, only activations for that council are included.
   * Returns a summary object { total, success, failed }.
   */
  static async resendExpiredActivationsBatch(limit = 100, locationFilter = null) {
    const now = new Date();
    const batchSize = Number(limit) > 0 ? Number(limit) : 100;

    let councilFilter = {};
    if (locationFilter?.council) {
      councilFilter = await UserService.buildCouncilActivationFilter(locationFilter);
      if (councilFilter.userUuid === "__NO_MATCH__") {
        return { total: 0, success: 0, failed: 0 };
      }
    }

    const rawExpired = await prisma.accountActivation.findMany({
      where: {
        slugType: "ACTIVATION",
        isUsed: false,
        isResent: false,
        expiryDate: { lt: now },
        ...UserService.actionableActivationEmailWhere(),
        ...councilFilter,
      },
      take: batchSize * 5,
      orderBy: {
        createdAt: "asc",
      },
    });
    const toResend = UserService.pickOneActivationPerUserForBatch(rawExpired).slice(0, batchSize);

    console.log(
      `🔄 Manual expired-activation resend batch: found ${toResend.length} account(s) to process (${rawExpired.length} slug row(s) scanned, limit=${batchSize})`
    );

    let success = 0;
    let failed = 0;

    for (const activation of toResend) {
      try {
        await resendActivationCron.resendActivationEmail(activation);
        success++;
      } catch (err) {
        failed++;
        console.error("❌ Error resending expired activation in batch:", err?.message || err);
      }
    }

    return {
      total: toResend.length,
      success,
      failed,
    };
  }

  /**
   * Resend activation emails for open (non-expired), not-used activations.
   * When locationFilter.council is set, only activations for that council are included.
   */
  static async resendOpenActivationsBatch(limit = 100, locationFilter = null) {
    const now = new Date();
    const batchSize = Number(limit) > 0 ? Number(limit) : 100;

    let councilFilter = {};
    if (locationFilter?.council) {
      councilFilter = await UserService.buildCouncilActivationFilter(locationFilter);
      if (councilFilter.userUuid === "__NO_MATCH__") {
        return { total: 0, success: 0, failed: 0 };
      }
    }

    const rawOpen = await prisma.accountActivation.findMany({
      where: {
        slugType: "ACTIVATION",
        isUsed: false,
        expiryDate: { gte: now },
        ...UserService.actionableActivationEmailWhere(),
        ...councilFilter,
      },
      take: batchSize * 5,
      orderBy: {
        createdAt: "asc",
      },
    });
    const toResend = UserService.pickOneActivationPerUserForBatch(rawOpen).slice(0, batchSize);

    console.log(
      `🔄 Manual open-activation resend batch: found ${toResend.length} account(s) to process (${rawOpen.length} slug row(s) scanned, limit=${batchSize})`
    );

    let success = 0;
    let failed = 0;

    for (const activation of toResend) {
      try {
        await resendActivationCron.resendActivationEmail(activation);
        success++;
      } catch (err) {
        failed++;
        console.error("❌ Error resending open activation in batch:", err?.message || err);
      }
    }

    return {
      total: toResend.length,
      success,
      failed,
    };
  }

  /**
   * Get paginated council members from MySQL (for "View all members" dialog).
   * @param {string} council - Council name
   * @param {number} page - 1-based page
   * @param {number} limit - Page size
   */
  static async getActivationCouncilMembers(council, page = 1, limit = 20) {
    return getCouncilMembersPaginated(council, page, limit);
  }

  /**
   * Build a day-level activation matrix (GitHub-style) for the last N days.
   * Counts ACTIVATION slugs created per day.
   */
  /**
   * Paginated activation rows for admin/coordinator UI by category.
   * @param {'open' | 'expired' | 'expired_resent' | 'activated' | 'all'} category
   */
  static async listActivationsByCategory(category, locationFilter = {}, page = 1, limit = 25) {
    const now = new Date();
    const pageNum = Math.max(1, Number(page) || 1);
    const take = Math.min(100, Math.max(1, Number(limit) || 25));
    const skip = (pageNum - 1) * take;

    let councilFilter = {};
    if (locationFilter?.council) {
      councilFilter = await UserService.buildCouncilActivationFilter(locationFilter);
      if (councilFilter.userUuid === "__NO_MATCH__") {
        return { rows: [], total: 0, page: pageNum, limit: take };
      }
    }

    const baseWhere = { slugType: "ACTIVATION", ...councilFilter };
    let categoryWhere = {};
    switch (category) {
      case "open":
        categoryWhere = { isUsed: false, expiryDate: { gte: now } };
        break;
      case "expired":
        categoryWhere = { isUsed: false, isResent: false, expiryDate: { lt: now } };
        break;
      case "expired_resent":
        categoryWhere = { isUsed: false, isResent: true, expiryDate: { lt: now } };
        break;
      case "activated":
        categoryWhere = { isUsed: true };
        break;
      default:
        categoryWhere = {};
    }

    const where = { ...baseWhere, ...categoryWhere };

    const select = {
      id: true,
      userUuid: true,
      slug: true,
      email: true,
      fullName: true,
      phoneNumber: true,
      locationCode: true,
      isUsed: true,
      isResent: true,
      resendCount: true,
      expiryDate: true,
      usedAt: true,
      createdAt: true,
    };

    const candidates = await prisma.accountActivation.findMany({
      where,
      orderBy: { createdAt: "desc" },
      select,
      take: 5000,
    });

    const deduped = UserService.dedupeActivationsByUser(candidates);
    const total = deduped.length;
    const pageRows = deduped.slice(skip, skip + take);
    const userUuids = pageRows.map((r) => r.userUuid);
    const [resendByUser, timelines] = await Promise.all([
      UserService.sumResendCountsForUsers(userUuids, councilFilter),
      UserService.activationTimelinesForUsers(userUuids),
    ]);
    const rows = pageRows.map((row) => {
      const summed = resendByUser.get(row.userUuid) ?? row.resendCount ?? 0;
      const timeline = timelines.get(row.userUuid);
      return {
        ...row,
        // A flagged slug was resent even when the counter was never written.
        resendCount: row.isResent && summed < 1 ? 1 : summed,
        firstSentAt: timeline?.firstSentAt ?? row.createdAt,
        lastSentAt: timeline?.lastSentAt ?? row.createdAt,
        firstExpiredAt: timeline?.firstExpiredAt ?? row.expiryDate,
        activatedAt: row.usedAt ?? timeline?.activatedAt ?? null,
      };
    });

    return { rows, total, page: pageNum, limit: take };
  }

  static async activationInCouncilScope(activationId, locationFilter) {
    if (!locationFilter?.council) return true;
    const councilFilter = await UserService.buildCouncilActivationFilter(locationFilter);
    if (councilFilter.userUuid === "__NO_MATCH__") return false;
    const count = await prisma.accountActivation.count({
      where: { id: Number(activationId), ...councilFilter },
    });
    return count > 0;
  }

  static async resendSingleActivation(activationId, { confirmOpen = false } = {}) {
    const activation = await prisma.accountActivation.findUnique({ where: { id: Number(activationId) } });
    if (!activation) throw new CustomError("Activation not found.", 404);
    if (activation.isUsed) throw new CustomError("Account is already activated.", 400);
    if (!activation.email) throw new CustomError("Activation has no email address.", 400);
    const emailLower = activation.email.trim().toLowerCase();
    if (PLACEHOLDER_ACTIVATION_EMAILS.includes(emailLower)) {
      throw new CustomError("Activation has no valid email on file. Update the CHW email in HRHIS/OpenMRS first.", 400);
    }

    const now = new Date();
    const open = activation.expiryDate >= now;

    if (open) {
      if (!confirmOpen) throw new CustomError("Confirm resend for an open (still valid) activation slug.", 400);
      const config = await prisma.activationResendConfig.findFirst({ where: { id: 1 } });
      const maxOpen = config?.maxOpenResendsPerSlug ?? 3;
      if (activation.resendCount >= maxOpen) {
        throw new CustomError(`Open slug resend limit (${maxOpen}) reached for this account.`, 429);
      }
    } else if (activation.isResent) {
      throw new CustomError("Expired activation was already resent once.", 400);
    }

    await resendActivationCron.resendActivationEmail(activation);
    return { success: true, activationId: activation.id };
  }

  static async getActivationMatrix(days = 90) {
    const windowDays = Number(days) > 0 ? Number(days) : 90;

    // Use raw SQL to aggregate by day on created_at
    const rows = await prisma.$queryRaw`
      SELECT
        date_trunc('day', "createdAt")::date AS date,
        COUNT(*)::int AS count
      FROM "account_activations"
      WHERE "slugType" = 'ACTIVATION'
        AND "createdAt" >= (CURRENT_DATE - ${windowDays}::int)
      GROUP BY date
      ORDER BY date ASC
    `;

    // Normalize to a simple { date: 'YYYY-MM-DD', count } array
    return rows.map((r) => ({
      date: r.date instanceof Date ? r.date.toISOString().slice(0, 10) : String(r.date),
      count: Number(r.count) || 0,
    }));
  }
}

export default UserService;
