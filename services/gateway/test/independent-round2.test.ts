/**
 * Independent verification, round 2 — pairing timeout and test-mode drop diagnostics.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import request from "supertest";
import { createGatewayApp } from "../src/index.js";

const PATH = "/internal/pairing-code";
const PHONE = "15550100101";
const SECRET = "test-internal-token";
const discard = async () => {};
const post = (app: ReturnType<typeof createGatewayApp>) =>
  request(app).post(PATH).set("x-internal-token", SECRET).send({ phone: PHONE });

test("P25 — the production default gives up after 25 seconds and frees the guard", async () => {
  process.env.INTERNAL_API_TOKEN = SECRET;
  let calls = 0;
  // No timeout argument: this is the shipped default, not a test-sized one.
  const app = createGatewayApp(() => "synthetic-qr", discard, {
    requestPairingCode: async () => {
      calls++;
      if (calls === 1) return new Promise<string>(() => { /* never answers */ });
      return "ABCD-1234";
    },
  });
  try {
    const started = Date.now();
    const first = await post(app);
    const waited = Date.now() - started;
    assert.equal(first.status, 504, `a hung client produced ${first.status}`);
    assert.equal(first.body.error, "pairing_code_timeout");
    assert.ok(waited >= 24_000 && waited < 32_000, `the default timeout waited ${waited}ms, not about 25s`);
    const second = await post(app);
    assert.equal(second.status, 200, `the guard stayed stuck after the timeout: ${second.status}`);
    assert.equal(second.body.code, "ABCD-1234");
  } finally {
    delete process.env.INTERNAL_API_TOKEN;
  }
});

test("P26 — an answer that arrives after the timeout is never handed to the caller", async () => {
  process.env.INTERNAL_API_TOKEN = SECRET;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let calls = 0;
  const app = createGatewayApp(() => "synthetic-qr", discard, {
    requestPairingCode: async () => {
      calls++;
      if (calls === 1) { await gate; return "WXYZ-9999"; }
      return "ABCD-1234";
    },
  }, 50);
  try {
    const timedOut = await post(app);
    assert.equal(timedOut.status, 504);
    release();
    await new Promise((r) => setTimeout(r, 25));
    const next = await post(app);
    assert.equal(next.status, 200);
    assert.equal(next.body.code, "ABCD-1234", "the late answer was served as the current code");
  } finally {
    delete process.env.INTERNAL_API_TOKEN;
  }
});

test("P27 — the test-mode drop paths log a reason and never the sender", () => {
  const src = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  const dropped = src.match(/console\.warn\("\[gateway\] test inbound dropped:[^"]*"\)/g) ?? [];
  assert.equal(dropped.length, 2, `expected two drop log lines, found ${dropped.length}`);
  assert.ok(/sender_not_allowlisted/.test(dropped.join()), "the allowlist drop has no reason");
  assert.ok(/missing_or_pre_ready_timestamp/.test(dropped.join()), "the pre-ready drop has no reason");
  // No interpolation at all: a template literal here could print the sender's JID.
  assert.ok(!/test inbound dropped:.*\$\{/.test(src), "a drop log interpolates a value");
});
