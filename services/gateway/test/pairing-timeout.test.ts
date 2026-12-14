/**
 * Regression tests for the pairing-request timeout (2026-12-10).
 *
 * A WhatsApp client that never answers must not hold the pairing guard forever: the route
 * gives up on its own timeout, frees the guard, and the next request works.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { createGatewayApp } from "../src/index.js";

const PATH = "/internal/pairing-code";
const PHONE = "15550100101";
const SECRET = "test-internal-token";
const discard = async () => {};

const post = (app: ReturnType<typeof createGatewayApp>) =>
  request(app).post(PATH).set("x-internal-token", SECRET).send({ phone: PHONE });

test("T1 — a client that never answers times out, and the next request still works", async () => {
  process.env.INTERNAL_API_TOKEN = SECRET;
  let calls = 0;
  const app = createGatewayApp(
    () => "synthetic-qr",
    discard,
    {
      requestPairingCode: async () => {
        calls++;
        if (calls === 1) return new Promise<string>(() => {}); // never settles
        return "ABCD-1234";
      },
    },
    60, // test-sized timeout; production default is 25s
  );
  try {
    const first = await post(app);
    assert.equal(first.status, 504, `a hung client produced ${first.status}, not a timeout`);
    assert.equal(first.body.error, "pairing_code_timeout");
    const second = await post(app);
    assert.equal(second.status, 200, `the guard stayed stuck after the timeout: ${second.status}`);
    assert.equal(second.body.code, "ABCD-1234");
    assert.equal(calls, 2);
  } finally {
    delete process.env.INTERNAL_API_TOKEN;
  }
});

test("T2 — a late answer after the timeout is discarded and does not corrupt the next request", async () => {
  process.env.INTERNAL_API_TOKEN = SECRET;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let calls = 0;
  const app = createGatewayApp(
    () => "synthetic-qr",
    discard,
    {
      requestPairingCode: async () => {
        calls++;
        if (calls === 1) { await gate; return "WXYZ-9999"; }
        return "ABCD-1234";
      },
    },
    50,
  );
  try {
    const timedOut = await post(app);
    assert.equal(timedOut.status, 504);
    release(); // the abandoned promise resolves after the response was sent
    await new Promise((r) => setTimeout(r, 20));
    const next = await post(app);
    assert.equal(next.status, 200);
    assert.equal(next.body.code, "ABCD-1234", "a late answer was delivered as if it were the current one");
  } finally {
    delete process.env.INTERNAL_API_TOKEN;
  }
});

test("T3 — a client error is still a 502, not a timeout", async () => {
  process.env.INTERNAL_API_TOKEN = SECRET;
  const app = createGatewayApp(
    () => "synthetic-qr",
    discard,
    { requestPairingCode: async () => { throw new Error("socket closed"); } },
    60,
  );
  try {
    const res = await post(app);
    assert.equal(res.status, 502);
    assert.equal(res.body.error, "pairing_code_unavailable");
  } finally {
    delete process.env.INTERNAL_API_TOKEN;
  }
});
