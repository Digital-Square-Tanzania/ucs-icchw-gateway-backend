/**
 * Tanzanian NIN: YYYYMMDD-XXXXX-XXXXX-XX (20 digits).
 * HRHIS sometimes omits the dashes.
 */

const DASHED_NIN = /^\d{8}-\d{5}-\d{5}-\d{2}$/;

export function ninDigits(nin) {
  return String(nin ?? "").replace(/\D/g, "");
}

/**
 * @returns {string|null} dashed NIN, or null when the value is not 20 digits
 */
export function formatNin(nin) {
  const raw = String(nin ?? "").trim();
  if (!raw) return null;
  if (DASHED_NIN.test(raw)) return raw;
  const digits = ninDigits(raw);
  if (digits.length !== 20) return null;
  return `${digits.slice(0, 8)}-${digits.slice(8, 13)}-${digits.slice(13, 18)}-${digits.slice(18, 20)}`;
}

/** Dashed form when possible, otherwise the trimmed original. */
export function displayNin(nin) {
  return formatNin(nin) || String(nin ?? "").trim() || null;
}

/**
 * Identity key for comparisons. 20-digit NINs collapse to digits so
 * dashed and undashed values match.
 */
export function ninGroupKey(nin) {
  const digits = ninDigits(nin);
  if (digits.length === 20) return digits;
  return String(nin ?? "").trim();
}

export function ninsMatch(left, right) {
  const a = ninDigits(left);
  const b = ninDigits(right);
  return a.length === 20 && a === b;
}

/** Exact strings worth querying: raw, dashed, and digits-only. */
export function ninLookupVariants(nin) {
  const raw = String(nin ?? "").trim();
  const formatted = formatNin(raw);
  const digits = ninDigits(raw);
  const variants = new Set();
  if (raw) variants.add(raw);
  if (formatted) variants.add(formatted);
  if (digits) variants.add(digits);
  return [...variants];
}

/**
 * Rewrite NIN fields on an HRHIS message body in place.
 * Invalid values are left untouched so Joi can reject them.
 */
export function normalizeHrhisPayloadNins(payload) {
  const body = payload?.message?.body;
  if (!body) return;
  const items = Array.isArray(body) ? body : [body];
  for (const item of items) {
    if (!item || typeof item !== "object" || item.NIN == null || item.NIN === "") continue;
    const formatted = formatNin(item.NIN);
    if (formatted) item.NIN = formatted;
  }
}
