import assert from "node:assert/strict";
import test from "node:test";
import { describeAction, redactLogLine, summarizeResult } from "./manager-audit-format.js";

test("describeAction prefers specific manager routes", () => {
  assert.equal(describeAction("POST", "/api/v1/user/admin/manager/abc/password-reset"), "Send password reset");
  assert.equal(describeAction("PUT", "/api/v1/user/admin/manager/abc"), "Update manager account");
  assert.equal(describeAction("GET", "/api/v1/openmrs/teammember"), "List OpenMRS users");
  assert.equal(describeAction("POST", "/api/v1/auth/login"), "Sign in");
});

test("summarizeResult reads both response shapes and ignores tokens", () => {
  assert.equal(summarizeResult(200, { message: "Authentication successful", data: { accessToken: "secret" } }), "Authentication successful");
  assert.equal(summarizeResult(404, { success: false, payload: { message: "User not found" } }), "User not found");
  assert.equal(summarizeResult(500, null), "Failed");
});

test("redactLogLine hides bearer tokens and passwords", () => {
  const line = 'Authorization: Bearer abc.def-ghi password=hunter2 {"password":"secret","accessToken":"tok"}';
  const redacted = redactLogLine(line);
  assert.equal(redacted.includes("hunter2"), false);
  assert.equal(redacted.includes("secret"), false);
  assert.equal(redacted.includes("abc.def-ghi"), false);
  assert.match(redacted, /Bearer \[redacted\]/);
});
