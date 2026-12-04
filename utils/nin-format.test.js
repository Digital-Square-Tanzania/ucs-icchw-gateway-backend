import assert from "node:assert/strict";
import test from "node:test";
import {
  displayNin,
  formatNin,
  ninGroupKey,
  ninLookupVariants,
  ninsMatch,
  normalizeHrhisPayloadNins,
} from "./nin-format.js";

const DASHED = "20030925-59506-00001-16";
const PLAIN = "20030925595060000116";

test("formatNin inserts dashes into a 20-digit NIN", () => {
  assert.equal(formatNin(PLAIN), DASHED);
  assert.equal(formatNin(`  ${PLAIN}  `), DASHED);
  assert.equal(formatNin(DASHED), DASHED);
});

test("formatNin rejects values that are not 20 digits", () => {
  assert.equal(formatNin("123"), null);
  assert.equal(formatNin(""), null);
});

test("lookup treats dashed and plain NINs as the same person", () => {
  assert.equal(ninsMatch(DASHED, PLAIN), true);
  assert.equal(ninGroupKey(DASHED), ninGroupKey(PLAIN));
  assert.deepEqual(ninLookupVariants(PLAIN).sort(), [DASHED, PLAIN].sort());
  assert.equal(displayNin(PLAIN), DASHED);
});

test("normalizeHrhisPayloadNins rewrites object and array bodies", () => {
  const single = { message: { body: { NIN: PLAIN } } };
  normalizeHrhisPayloadNins(single);
  assert.equal(single.message.body.NIN, DASHED);

  const list = { message: { body: [{ NIN: PLAIN }, { NIN: "not-a-nin" }] } };
  normalizeHrhisPayloadNins(list);
  assert.equal(list.message.body[0].NIN, DASHED);
  assert.equal(list.message.body[1].NIN, "not-a-nin");
});
