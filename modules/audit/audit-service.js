import prisma from "../../config/prisma.js";
import { KNOWN_ACTIONS } from "../../utils/manager-audit-format.js";

const PAGE_SIZES = new Set([25, 50, 100]);
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];
const ROLES = ["UCS_DEVELOPER", "MOH_ADMIN", "MOH_USER", "COUNCIL_COORDINATOR", "FACILITY_PROVIDER"];

function clean(value) {
  const text = String(value || "").trim();
  return text ? text.slice(0, 200) : "";
}

function parseDay(value, end) {
  const text = clean(value);
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    return new Date(end ? `${text}T23:59:59.999Z` : `${text}T00:00:00.000Z`);
  }
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

function buildWhere(query) {
  const where = {};
  const email = clean(query.email);
  const role = clean(query.role);
  const action = clean(query.action);
  const method = clean(query.method).toUpperCase();
  const outcome = clean(query.outcome);
  const q = clean(query.q);
  const from = parseDay(query.from, false);
  const to = parseDay(query.to, true);

  if (email) where.email = { equals: email, mode: "insensitive" };
  if (role) where.role = role;
  if (action) where.action = action;
  if (METHODS.includes(method)) where.method = method;
  else if (query.reads === "hide") where.method = { not: "GET" };

  if (outcome === "success") where.statusCode = { gte: 200, lt: 400 };
  else if (outcome === "failure") where.statusCode = { gte: 400 };

  if (from || to) {
    where.createdAt = {};
    if (from) where.createdAt.gte = from;
    if (to) where.createdAt.lte = to;
  }

  if (q) {
    where.OR = [
      { email: { contains: q, mode: "insensitive" } },
      { name: { contains: q, mode: "insensitive" } },
      { action: { contains: q, mode: "insensitive" } },
      { result: { contains: q, mode: "insensitive" } },
      { path: { contains: q, mode: "insensitive" } },
      { role: { contains: q, mode: "insensitive" } },
    ];
  }

  return where;
}

function serialize(row) {
  return {
    id: row.id,
    userId: row.userId,
    email: row.email,
    name: row.name,
    role: row.role,
    method: row.method,
    path: row.path,
    action: row.action,
    statusCode: row.statusCode,
    result: row.result,
    ip: row.ip,
    durationMs: row.durationMs,
    createdAt: row.createdAt,
  };
}

class AuditService {
  static async listActivity(query) {
    const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
    const requestedSize = Number.parseInt(query.pageSize, 10) || 25;
    const pageSize = PAGE_SIZES.has(requestedSize) ? requestedSize : 25;
    const where = buildWhere(query);

    const [total, items, failures, people] = await Promise.all([
      prisma.managerAuditEvent.count({ where }),
      prisma.managerAuditEvent.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      prisma.managerAuditEvent.count({ where: { AND: [where, { statusCode: { gte: 400 } }] } }),
      prisma.managerAuditEvent.groupBy({ by: ["email"], where, orderBy: { email: "asc" } }),
    ]);

    return {
      items: items.map(serialize),
      total,
      page,
      pageSize,
      summary: {
        total,
        failures,
        people: people.length,
      },
    };
  }

  static async filters() {
    const [actions, emails] = await Promise.all([
      prisma.managerAuditEvent.groupBy({
        by: ["action"],
        _count: { action: true },
        orderBy: { _count: { action: "desc" } },
        take: 100,
      }),
      prisma.managerAuditEvent.findMany({
        distinct: ["email"],
        select: { email: true, name: true, role: true },
        orderBy: { email: "asc" },
        take: 300,
      }),
    ]);

    const actionNames = [...new Set([...KNOWN_ACTIONS, ...actions.map((row) => row.action)])].sort((a, b) => a.localeCompare(b));
    return {
      roles: ROLES,
      methods: METHODS,
      actions: actionNames,
      people: emails,
    };
  }
}

export default AuditService;
