/**
 * T047 [Phase 8] — engine /health liveness probe (research.md R10).
 *
 * The compose healthcheck and the quickstart smoke both curl `:3020/health`; the engine
 * answers `{ status: "ok" }` and nothing else. This keeps the smoke contract pinned.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { createApp } from "../src/server.js";

test("GET /health → 200 { status: 'ok' } (quickstart smoke)", async () => {
  const res = await request(createApp()).get("/health");
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { status: "ok" });
});
test("the QR library answers with an empty script, not a 502, when no gateway is running", async () => {
  // Every portal page loads /qrcode.min.js. With the gateway down (the documented local shape)
  // a 502 put a console error on every screen; the QR panel already handles a missing library.
  const res = await request(createApp()).get("/qrcode.min.js");
  assert.equal(res.status, 200);
  assert.match(String(res.headers["content-type"]), /javascript/);
  assert.equal(res.text ?? "", "");
});
