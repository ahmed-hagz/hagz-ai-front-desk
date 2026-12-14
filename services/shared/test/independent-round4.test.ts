/**
 * Independent verifier, round 4 (2026-12-10). Not written by the author.
 *
 * Claim under test: "production refuses to boot without strong INTERNAL_API_TOKEN,
 * PORTAL_SESSION_SECRET, MEDIA_SIGNING_KEY, LLM_API_KEY; refuses WA_TEST_ALLOW_ONLY under
 * NODE_ENV=production".
 *
 * The gate compares NODE_ENV with the exact string "production". An operator who writes
 * `NODE_ENV=Production` (a plausible typo in a compose file, a systemd unit or a shell export)
 * is not in production as far as the gate is concerned: the process boots, the test allowlist
 * is only a warning, and every patient except one number is dropped. These tests pin the
 * behaviour that claim needs.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkRunSettings } from "../src/runSettings.js";

const strong = {
  INTERNAL_API_TOKEN: "0123456789abcdef0123456789abcdef",
  PORTAL_SESSION_SECRET: "0123456789abcdef0123456789abcdef",
  MEDIA_SIGNING_KEY: "0123456789abcdef0123456789abcdef",
  LLM_API_KEY: "gsk_a_real_looking_key",
};

for (const nodeEnv of ["Production", "PRODUCTION", "production\n", "prod"]) {
  test(`NODE_ENV=${JSON.stringify(nodeEnv)} is treated as production by the boot gate`, () => {
    const report = checkRunSettings({
      service: "engine",
      env: {
        ...strong,
        NODE_ENV: nodeEnv,
        PORTAL_SESSION_SECRET: "",
        MEDIA_SIGNING_KEY: "",
        LLM_API_KEY: "",
        WA_TEST_ALLOW_ONLY: "201000000001",
      },
    });
    assert.ok(
      report.errors.length > 0,
      `NODE_ENV=${JSON.stringify(nodeEnv)} booted with no portal secret, no media key, no model key and the test allowlist on: every patient except one number is dropped`,
    );
    assert.ok(
      report.errors.some((e) => e.key === "WA_TEST_ALLOW_ONLY"),
      `NODE_ENV=${JSON.stringify(nodeEnv)} must refuse the test allowlist the way NODE_ENV=production does`,
    );
  });
}

test("a trailing space in NODE_ENV does not change the verdict", () => {
  const env = { ...strong, NODE_ENV: " production ", PORTAL_SESSION_SECRET: "", WA_TEST_ALLOW_ONLY: "201000000001" };
  assert.ok(checkRunSettings({ service: "engine", env }).errors.length > 0);
});
