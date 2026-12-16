import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { resolveSessionDir } from "../src/sessionPolicy.js";
import { isBlockedLiveRecipient, phoneToChatId } from "../src/index.js";

test("a manual handset check cannot open the clinic profile or run without a test account", () => {
  const clinic = path.resolve("./data/wa-session");
  assert.deepEqual(resolveSessionDir({}), { sessionDir: clinic, manualTest: false });
  assert.throws(() => resolveSessionDir({ WA_TEST_ALLOW_ONLY: "201000000001" }), /WA_TEST_SENDER_ACCOUNT/);
  assert.throws(() => resolveSessionDir({ WA_TEST_ALLOW_ONLY: "201000000001", WA_TEST_SENDER_ACCOUNT: "201555000111" }), /WA_TEST_SESSION_DIR/);
  assert.throws(() => resolveSessionDir({ WA_TEST_ALLOW_ONLY: "201000000001", WA_TEST_SENDER_ACCOUNT: "not-a-number", WA_TEST_SESSION_DIR: "/tmp/wa-test" }), /WA_TEST_SENDER_ACCOUNT/);
  for (const dir of [clinic, path.join(clinic, "test"), path.dirname(clinic)]) {
    assert.throws(() => resolveSessionDir({ WA_TEST_ALLOW_ONLY: "201000000001", WA_TEST_SENDER_ACCOUNT: "201555000111", WA_TEST_SESSION_DIR: dir }), /clinic session directory/);
  }
  const ok = resolveSessionDir({ WA_TEST_ALLOW_ONLY: "201000000001", WA_TEST_SENDER_ACCOUNT: "201555000111", WA_TEST_SESSION_DIR: "/tmp/wa-test-profile" });
  assert.equal(ok.manualTest, true);
  assert.equal(ok.expectedTestAccount, "201555000111");
  assert.equal(ok.sessionDir, path.resolve("/tmp/wa-test-profile"));
});

test("a LID recorded as a fixture number is blocked at the live gate", () => {
  const lid = "98765432109876@lid";
  assert.equal(isBlockedLiveRecipient(lid), false);
  phoneToChatId.set("201000009002", lid);
  assert.equal(isBlockedLiveRecipient(lid), true);
  assert.equal(isBlockedLiveRecipient("+20 10 0000 9002"), true);
  assert.equal(isBlockedLiveRecipient("12025550142@lid"), false);
});
