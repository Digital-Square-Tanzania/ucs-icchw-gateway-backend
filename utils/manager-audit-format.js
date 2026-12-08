/** More specific paths must come before patterns that contain a wildcard segment. */
const ACTION_RULES = [
  ["POST", /^\/api\/v1\/auth\/login$/, "Sign in"],
  ["POST", /^\/api\/v1\/auth\/logout$/, "Sign out"],
  ["POST", /^\/api\/v1\/auth\/logout-all$/, "Sign out everywhere"],
  ["GET", /^\/api\/v1\/auth\/me$/, "View profile"],
  ["PUT", /^\/api\/v1\/user\/me\/profile$/, "Update own profile"],
  ["PUT", /^\/api\/v1\/user\/me\/password$/, "Change own password"],
  ["POST", /^\/api\/v1\/user\/me\/deactivate$/, "Deactivate own account"],
  ["GET", /^\/api\/v1\/user\/me\/email-available$/, "Check own email"],
  ["GET", /^\/api\/v1\/user\/admin\/email-available$/, "Check manager email"],
  ["GET", /^\/api\/v1\/user\/roles$/, "List manager roles"],
  ["PUT", /^\/api\/v1\/user\/admin\/manager\/[^/]+$/, "Update manager account"],
  ["POST", /^\/api\/v1\/user\/admin\/manager\/[^/]+\/password-reset$/, "Send password reset"],
  ["POST", /^\/api\/v1\/user\/admin\/manager\/[^/]+\/deactivate$/, "Deactivate manager"],
  ["GET", /^\/api\/v1\/user\/admin\/email-control$/, "View email settings"],
  ["PUT", /^\/api\/v1\/user\/admin\/email-control$/, "Update email settings"],
  ["POST", /^\/api\/v1\/user\/admin\/email-control\/test$/, "Send test email"],
  ["GET", /^\/api\/v1\/user\/admin\/activation-email-stats$/, "View activation stats"],
  ["GET", /^\/api\/v1\/user\/admin\/activation-list$/, "List activations"],
  ["POST", /^\/api\/v1\/user\/admin\/activation-resend\/expired$/, "Resend expired activations"],
  ["POST", /^\/api\/v1\/user\/admin\/activation-resend\/open$/, "Resend open activations"],
  ["POST", /^\/api\/v1\/user\/admin\/activation-resend\/[^/]+$/, "Resend activation email"],
  ["POST", /^\/api\/v1\/user\/admin\/activation-schedule$/, "Update activation schedule"],
  ["POST", /^\/api\/v1\/user\/admin\/resend-activations$/, "Run activation resend"],
  ["POST", /^\/api\/v1\/user\/chw$/, "Create CHW account"],
  ["GET", /^\/api\/v1\/user$/, "List users"],
  ["POST", /^\/api\/v1\/user$/, "Create manager user"],
  ["PUT", /^\/api\/v1\/user\/[^/]+$/, "Update user"],
  ["DELETE", /^\/api\/v1\/user\/[^/]+$/, "Delete user"],
  ["GET", /^\/api\/v1\/user\/[^/]+$/, "View user"],
  ["GET", /^\/api\/v1\/dashboard\/stats$/, "View dashboard"],
  ["GET", /^\/api\/v1\/dashboard\/hrhis-register-timeseries$/, "View HRHIS chart"],
  ["POST", /^\/api\/v1\/dashboard\/sync$/, "Sync dashboard"],
  ["GET", /^\/api\/v1\/openmrs\/teammember\/sync$/, "Sync OpenMRS users"],
  ["POST", /^\/api\/v1\/openmrs\/teammember\/purge-orphans$/, "Purge orphaned OpenMRS records"],
  ["POST", /^\/api\/v1\/openmrs\/teammember\/sync-local$/, "Sync local OpenMRS users"],
  ["POST", /^\/api\/v1\/openmrs\/teammember\/upload$/, "Upload OpenMRS users"],
  ["GET", /^\/api\/v1\/openmrs\/teammember\/username\/search$/, "Check OpenMRS username"],
  ["POST", /^\/api\/v1\/openmrs\/teammember\/[^/]+\/nin$/, "Update OpenMRS NIN"],
  ["PUT", /^\/api\/v1\/openmrs\/teammember\/[^/]+$/, "Update OpenMRS user"],
  ["GET", /^\/api\/v1\/openmrs\/teammember\/[^/]+$/, "View OpenMRS user"],
  ["DELETE", /^\/api\/v1\/openmrs\/teammember\/person\/[^/]+$/, "Delete OpenMRS person"],
  ["GET", /^\/api\/v1\/openmrs\/teammember$/, "List OpenMRS users"],
  ["POST", /^\/api\/v1\/openmrs\/teammember$/, "Create OpenMRS user"],
  ["GET", /^\/api\/v1\/openmrs\/location\/sync$/, "Sync locations"],
  ["POST", /^\/api\/v1\/openmrs\/location\/hierarchy\/refresh$/, "Refresh location hierarchy"],
  ["GET", /^\/api\/v1\/dhis2\/user\/sync$/, "Sync DHIS2 users"],
  ["GET", /^\/api\/v1\/dhis2\/user$/, "List DHIS2 users"],
  ["POST", /^\/api\/v1\/dhis2\/user$/, "Create DHIS2 user"],
  ["DELETE", /^\/api\/v1\/dhis2\/user\/[^/]+$/, "Delete DHIS2 user"],
  ["GET", /^\/api\/v1\/dhis2\/org-unit\/sync$/, "Sync DHIS2 org units"],
  ["GET", /^\/api\/v1\/dhis2\/role\/sync$/, "Sync DHIS2 roles"],
  ["PUT", /^\/api\/v1\/rbac\/roles\/[^/]+\/permissions$/, "Update role permissions"],
  ["PUT", /^\/api\/v1\/rbac\/roles\/[^/]+\/menus$/, "Update role menus"],
  ["POST", /^\/api\/v1\/rbac\/permissions$/, "Create permission"],
  ["POST", /^\/api\/v1\/rbac\/menus$/, "Create menu"],
  ["GET", /^\/api\/v1\/rbac\/roles$/, "List roles"],
  ["POST", /^\/api\/v1\/gateway\/admin\/hrhis-duplicate-resolve$/, "Resolve HRHIS duplicates"],
  ["POST", /^\/api\/v1\/gateway\/admin\/hrhis-location-failures\/recover$/, "Recover HRHIS locations"],
  ["GET", /^\/api\/v1\/gateway\/admin\/hrhis-council-analytics$/, "View HRHIS analytics"],
  ["GET", /^\/api\/v1\/gateway\/admin\/ffars-eligibility-timeseries$/, "View FFARS analytics"],
];

const VERB = {
  GET: "View",
  POST: "Submit",
  PUT: "Update",
  PATCH: "Update",
  DELETE: "Delete",
};

export const KNOWN_ACTIONS = [...new Set(ACTION_RULES.map((rule) => rule[2]))].sort((a, b) => a.localeCompare(b));

export function requestPath(req) {
  const raw = req?.originalUrl || req?.url || req?.path || "";
  return String(raw).split("?")[0].replace(/\/+$/, "") || "/";
}

export function describeAction(method, path) {
  const clean = String(path || "").split("?")[0].replace(/\/+$/, "") || "/";
  const verb = String(method || "GET").toUpperCase();
  for (const [ruleMethod, pattern, label] of ACTION_RULES) {
    if (ruleMethod === verb && pattern.test(clean)) return label;
  }
  const tail = clean.replace(/^\/api\/v1\//, "").replaceAll("/", " ").trim();
  return `${VERB[verb] || verb} ${tail || "request"}`.slice(0, 160);
}

export function summarizeResult(statusCode, body) {
  let message = "";
  if (body && typeof body === "object") {
    message = body.message || body.payload?.message || "";
  } else if (typeof body === "string") {
    message = body.slice(0, 240);
  }
  const fallback = Number(statusCode) < 400 ? "Completed" : "Failed";
  return String(message || fallback).replace(/\s+/g, " ").trim().slice(0, 500);
}

export function redactLogLine(line) {
  return String(line || "")
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/g, "Bearer [redacted]")
    .replace(/("(?:password|accessToken|refreshToken|token)"\s*:\s*")[^"]*/gi, "$1[redacted]")
    .replace(/((?:password|accessToken|refreshToken)=)[^\s&]*/gi, "$1[redacted]");
}

export function shouldSkipAudit(method, path) {
  const verb = String(method || "").toUpperCase();
  const clean = String(path || "").split("?")[0];
  if (verb === "OPTIONS" || verb === "HEAD") return true;
  if (clean === "/" || clean === "/health") return true;
  if (clean.startsWith("/api/v1/audit")) return true;
  if (clean === "/api/v1/auth/refresh-token") return true;
  return false;
}
