import prisma from "../config/prisma.js";
import { describeAction, redactLogLine, requestPath, shouldSkipAudit, summarizeResult } from "../utils/manager-audit-format.js";

function clientIp(req) {
  const forwarded = req.headers?.["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim().slice(0, 64);
  }
  return String(req.ip || req.socket?.remoteAddress || "").slice(0, 64) || null;
}

function actorFromToken(user) {
  if (!user?.id || user.role === "EXTERNAL_SYSTEM") return null;
  const name = [user.firstName, user.middleName, user.lastName].filter(Boolean).join(" ").trim();
  return {
    userId: String(user.id),
    email: String(user.email || "").trim().slice(0, 320),
    name: name || null,
    role: user.role ? String(user.role).slice(0, 80) : null,
  };
}

async function fillActorName(actor) {
  if (!actor?.userId || actor.name) return actor;
  const user = await prisma.user.findUnique({
    where: { id: actor.userId },
    select: {
      email: true,
      firstName: true,
      middleName: true,
      lastName: true,
      role: { select: { name: true } },
    },
  });
  if (!user) return actor;
  const name = [user.firstName, user.middleName, user.lastName].filter(Boolean).join(" ").trim();
  return {
    ...actor,
    email: actor.email || user.email,
    name: name || null,
    role: actor.role || user.role?.name || null,
  };
}

async function actorFromLogin(req) {
  const email = typeof req.body?.email === "string" ? req.body.email.trim().slice(0, 320) : "";
  if (!email) return null;
  const user = await prisma.user.findFirst({
    where: { email: { equals: email, mode: "insensitive" }, isDeleted: false },
    select: {
      id: true,
      email: true,
      firstName: true,
      middleName: true,
      lastName: true,
      role: { select: { name: true } },
    },
  });
  if (!user) return { userId: null, email, name: null, role: null };
  const name = [user.firstName, user.middleName, user.lastName].filter(Boolean).join(" ").trim();
  return { userId: user.id, email: user.email, name: name || null, role: user.role?.name || null };
}

async function record(req, res, payload, durationMs) {
  const path = requestPath(req);
  if (shouldSkipAudit(req.method, path)) return;

  let actor = await fillActorName(actorFromToken(req.user));
  if (!actor && req.method === "POST" && path === "/api/v1/auth/login") {
    actor = await actorFromLogin(req);
  }
  if (!actor?.email) return;

  const statusCode = Number(res.statusCode) || 500;
  await prisma.managerAuditEvent.create({
    data: {
      userId: actor.userId,
      email: actor.email,
      name: actor.name,
      role: actor.role,
      method: String(req.method || "GET").toUpperCase().slice(0, 12),
      path: path.slice(0, 400),
      action: describeAction(req.method, path),
      statusCode,
      result: redactLogLine(summarizeResult(statusCode, payload)),
      ip: clientIp(req),
      durationMs: Number.isFinite(durationMs) ? Math.max(0, Math.round(durationMs)) : null,
    },
  });
}

export function managerAuditMiddleware(req, res, next) {
  const started = Date.now();
  let payload;
  const originalJson = res.json.bind(res);
  res.json = (body) => {
    payload = body;
    return originalJson(body);
  };

  res.on("finish", () => {
    record(req, res, payload, Date.now() - started).catch((error) => {
      console.error("manager audit:", error?.message || error);
    });
  });

  next();
}
