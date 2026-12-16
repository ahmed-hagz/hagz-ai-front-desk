/**
 * Run settings vs test settings (2026-12-10).
 *
 * These rules decide whether a service may boot at all. Each case is pure: the environment
 * is passed in, so the real process environment is never touched.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { assertRunSettings, checkRunSettings, RunSettingsError } from "../src/runSettings.js";

const GOOD_TOKEN = "8f2c1d4e6a9b0c3d5e7f8123456789ab";
const GOOD_SECRET = "b7d1f0a2c3e49586a7b8c9d0e1f2345678901234abcd";
const GOOD_MEDIA = "c1d2e3f405162738495a6b7c8d9e0f112233445566778899";
const GOOD_LLM = "sk-live-0000000000000000000000000000";

function base(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    NODE_ENV: "production",
    INTERNAL_API_TOKEN: GOOD_TOKEN,
    PORTAL_SESSION_SECRET: GOOD_SECRET,
    MEDIA_SIGNING_KEY: GOOD_MEDIA,
    LLM_API_KEY: GOOD_LLM,
    GATEWAY_URL: "http://gateway:3010",
    // A gateway must say which clinic its WhatsApp session serves (2026-12-11); this is the
    // "complete environment" fixture, so it carries one.
    GATEWAY_CLINIC_ID: "1",
    ...overrides,
  };
}

test("a complete production environment for each service is clean", () => {
  for (const service of ["engine", "gateway", "scheduler"] as const) {
    const report = checkRunSettings({ service, env: base() });
    assert.deepEqual(report.errors, [], `${service} reported errors on a complete environment`);
    assert.deepEqual(report.warnings, [], `${service} warned on a complete environment`);
    assert.equal(report.testMode, false);
  }
});

test("a missing internal token refuses to boot for every service", () => {
  for (const service of ["engine", "gateway", "scheduler"] as const) {
    const report = checkRunSettings({ service, env: base({ INTERNAL_API_TOKEN: "" }) });
    assert.equal(report.errors.length, 1, `${service} accepted an empty token`);
    assert.equal(report.errors[0].key, "INTERNAL_API_TOKEN");
    assert.throws(() => assertRunSettings({ service, env: base({ INTERNAL_API_TOKEN: "" }) }), RunSettingsError);
  }
});

test("a short, placeholder or repeated token is refused", () => {
  for (const bad of ["short", "test-internal-token", "changeme", "aaaaaaaaaaaaaaaaaaaa", "xxxxxxxxxxxxxxxx"]) {
    const report = checkRunSettings({ service: "engine", env: base({ INTERNAL_API_TOKEN: bad }) });
    assert.equal(report.errors.length, 1, `the token "${bad}" was accepted`);
  }
});

test("the test allowlist in production refuses to boot", () => {
  const env = base({ WA_TEST_ALLOW_ONLY: "201001234567" });
  const report = checkRunSettings({ service: "gateway", env });
  assert.equal(report.errors.length, 1);
  assert.equal(report.errors[0].key, "WA_TEST_ALLOW_ONLY");
  assert.throws(() => assertRunSettings({ service: "gateway", env }), RunSettingsError);
});

test("the test allowlist outside production boots with a loud warning and masks the number", () => {
  const env = base({ NODE_ENV: "development", WA_TEST_ALLOW_ONLY: "201001234567" });
  const report = checkRunSettings({ service: "gateway", env });
  assert.deepEqual(report.errors, []);
  assert.equal(report.testMode, true);
  assert.equal(report.warnings.length, 1);
  assert.match(report.warnings[0].problem, /TEST MODE/);
  assert.ok(!report.warnings[0].problem.includes("201001234567"), "the allowlisted number was printed in full");
});

test("a verified LID without an allowlist is reported as inert", () => {
  const report = checkRunSettings({ service: "gateway", env: base({ WA_TEST_VERIFIED_LID: "999000111" }) });
  assert.deepEqual(report.errors, []);
  assert.equal(report.warnings[0].key, "WA_TEST_VERIFIED_LID");
});

test("production requires the portal session secret and the media key", () => {
  for (const key of ["PORTAL_SESSION_SECRET", "MEDIA_SIGNING_KEY"]) {
    const report = checkRunSettings({ service: "engine", env: base({ [key]: "" }) });
    assert.equal(report.errors.length, 1, `${key} was not required in production`);
    assert.equal(report.errors[0].key, key);
  }
});

test("a development boot warns about the portal secret instead of refusing", () => {
  const report = checkRunSettings({ service: "engine", env: base({ NODE_ENV: "development", PORTAL_SESSION_SECRET: "" }) });
  assert.deepEqual(report.errors, []);
  assert.equal(report.warnings[0].key, "PORTAL_SESSION_SECRET");
});

test("a production engine without a model key refuses to boot", () => {
  const report = checkRunSettings({ service: "engine", env: base({ LLM_API_KEY: "" }) });
  assert.equal(report.errors[0].key, "LLM_API_KEY");
});

test("a scheduler with no gateway warns that no reminder will be sent", () => {
  const report = checkRunSettings({ service: "scheduler", env: base({ GATEWAY_URL: "" }) });
  assert.deepEqual(report.errors, []);
  assert.equal(report.warnings[0].key, "GATEWAY_URL");
  assert.match(report.warnings[0].problem, /no patient gets a reminder/);
});

test("the cloud transport demands its three credentials", () => {
  const report = checkRunSettings({ service: "gateway", env: base({ WHATSAPP_TRANSPORT: "cloud" }) });
  const keys = report.errors.map((e) => e.key).sort();
  assert.deepEqual(keys, ["META_ACCESS_TOKEN", "META_PHONE_NUMBER_ID", "META_WEBHOOK_VERIFY_TOKEN"]);
});

test("the gateway refuses to boot without GATEWAY_CLINIC_ID, and the message names it", () => {
  for (const bad of [undefined, "", "0", "-2", "abc", "1.5"]) {
    const report = checkRunSettings({ service: "gateway", env: base({ GATEWAY_CLINIC_ID: bad }) });
    const issue = report.errors.find((e) => e.key === "GATEWAY_CLINIC_ID");
    assert.ok(issue, `gateway accepted GATEWAY_CLINIC_ID=${String(bad)}`);
    assert.match(issue!.problem, /GATEWAY_CLINIC_ID|clinic id/, "the problem text names the variable");
    assert.throws(() => assertRunSettings({ service: "gateway", env: base({ GATEWAY_CLINIC_ID: bad }) }), RunSettingsError);
  }
  // One engine serves every clinic, so it does not need the variable.
  assert.deepEqual(
    checkRunSettings({ service: "engine", env: base({ GATEWAY_CLINIC_ID: undefined }) }).errors,
    [],
    "the engine must not require GATEWAY_CLINIC_ID",
  );
});
