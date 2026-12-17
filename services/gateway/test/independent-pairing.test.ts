/**
 * Independent verification — gateway pairing code and test allowlist (2026-12-10).
 *
 * Focus: concurrent pairing requests, a hanging client, a malformed code from the library,
 * the cloud transport, and the exact-match rules of the test allowlist.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { allowsTestSender, createGatewayApp } from "../src/index.js";

const PATH = "/internal/pairing-code";
const PHONE = "15550100101";
const SECRET = "test-internal-token";
const discard = async () => {};

test("P1 — two pairing requests at once produce exactly one code and one 429", async () => {
  process.env.INTERNAL_API_TOKEN = SECRET;
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const app = createGatewayApp(() => "synthetic-qr", discard, {
    requestPairingCode: async () => {
      calls++;
      await gate;
      return "ABCD-1234";
    },
  });
  const post = () => request(app).post(PATH).set("x-internal-token", SECRET).send({ phone: PHONE });
  try {
    // Start both immediately: a supertest Test only fires when it is awaited.
    const first = post().then((r) => r);
    const second = post().then((r) => r);
    // Second request must be refused while the first is still waiting on WhatsApp.
    const secondRes = await second;
    assert.equal(secondRes.status, 429, `second concurrent pairing request got ${secondRes.status}`);
    release();
    const firstRes = await first;
    assert.equal(firstRes.status, 200);
    assert.equal(calls, 1, `requestPairingCode was called ${calls} times`);
  } finally {
    delete process.env.INTERNAL_API_TOKEN;
  }
});

test("P2 — a client that never answers blocks pairing for everyone (no timeout)", async () => {
  process.env.INTERNAL_API_TOKEN = SECRET;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const app = createGatewayApp(() => "synthetic-qr", discard, {
    requestPairingCode: async () => { await gate; return "ABCD-1234"; },
  });
  const post = () => request(app).post(PATH).set("x-internal-token", SECRET).send({ phone: PHONE });
  try {
    const hung = post().then((r) => r); // starts and waits on a client that never answers
    await new Promise((r) => setTimeout(r, 50));
    const later = await post();
    assert.equal(later.status, 429,
      "a hung pairing request blocks every later one; the route has no timeout of its own");
    release();
    await hung;
  } finally {
    delete process.env.INTERNAL_API_TOKEN;
  }
});

test("P3 — a malformed code from the library is refused and not echoed", async () => {
  process.env.INTERNAL_API_TOKEN = SECRET;
  const app = createGatewayApp(() => "synthetic-qr", discard, {
    requestPairingCode: async () => ({ code: "nope" }) as unknown as string,
  });
  try {
    const res = await request(app).post(PATH).set("x-internal-token", SECRET).send({ phone: PHONE });
    assert.equal(res.status, 502);
    assert.doesNotMatch(JSON.stringify(res.body), /nope/);
  } finally {
    delete process.env.INTERNAL_API_TOKEN;
  }
});

test("P4 — pairing is refused on the cloud transport and for a local number", async () => {
  process.env.INTERNAL_API_TOKEN = SECRET;
  process.env.WHATSAPP_TRANSPORT = "cloud";
  let called = 0;
  const app = createGatewayApp(() => "synthetic-qr", discard, {
    requestPairingCode: async () => { called++; return "ABCD-1234"; },
  });
  try {
    await request(app).post(PATH).set("x-internal-token", SECRET).send({ phone: PHONE }).expect(409);
    delete process.env.WHATSAPP_TRANSPORT;
    await request(app).post(PATH).set("x-internal-token", SECRET).send({ phone: "01000000077" }).expect(400);
    await request(app).post(PATH).set("x-internal-token", SECRET).send({ phone: "201000000077" }).expect(200);
    assert.equal(called, 1, "the local-number refusal must not reach WhatsApp");
  } finally {
    delete process.env.WHATSAPP_TRANSPORT;
    delete process.env.INTERNAL_API_TOKEN;
  }
});

test("P5 — the allowlist accepts only exact identifiers for the one test number", () => {
  assert.equal(allowsTestSender(`${PHONE}@c.us`, PHONE), true);
  assert.equal(allowsTestSender(`${PHONE}@s.whatsapp.net`, PHONE), true);
  for (const from of [
    `+${PHONE}@c.us`, `${PHONE}@c.us\n`, ` ${PHONE}@c.us`, `${PHONE}0@c.us`,
    `${PHONE}@broadcast`, `${PHONE}@lid`, `${PHONE}@g.us`, `0${PHONE}@c.us`,
  ]) {
    assert.equal(allowsTestSender(from, PHONE), false, `${JSON.stringify(from)} was allowed`);
  }
  assert.equal(allowsTestSender(`${PHONE}@c.us`, " " + PHONE), false, "a padded allowlist value was accepted");
  assert.equal(allowsTestSender(`${PHONE}@c.us`, PHONE, `${PHONE}@lid`), true,
    "the @c.us form must still work when a LID is also configured");
});
