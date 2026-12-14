/**
 * The engine's guarded surfaces (2026-12-09).
 *
 *  - /internal/* needs the shared secret: the gateway and scheduler now send it, and a caller
 *    without it must be refused (this is what "no clinic mapped" used to mean in production).
 *  - /qr and /qr.json expose the WhatsApp pairing QR. Whoever scans it receives that clinic's
 *    patient messages, so it needs a signed-in session like any other tenant read.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { bootstrapClinic } from "../src/db/clinic.js";
import { createUser } from "../src/db/user.js";
import { signPortalToken } from "../src/portalAuth.js";
import { createApp } from "../src/server.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-authqr-"));
process.env.DB_PATH = path.join(work, "authqr.db");
process.env.PORTAL_SESSION_SECRET = "authqr-secret-0123456789abcdef0123456789";
process.env.INTERNAL_API_TOKEN = "engine-internal-secret";
process.env.GATEWAY_URL = "http://127.0.0.1:9"; // nothing listens: a proxied call fails fast

let app: ReturnType<typeof createApp>;
let token: string;
let clinicId = 1;
let receptionistId = 2;

before(() => {
  getDbInstance();
  const clinic = bootstrapClinic();
  clinicId = clinic.id;
  receptionistId = createUser({
    clinic_id: clinic.id,
    email: "qr-reception@clinic.test",
    password: "reception-secret",
    role: "receptionist",
  }).id;
  const owner = createUser({
    clinic_id: clinic.id,
    email: "qr-owner@clinic.test",
    password: "secret123",
    role: "owner",
  });
  token = signPortalToken({
    userId: owner.id,
    clinicId: clinic.id,
    email: owner.email,
    role: owner.role,
  });
  app = createApp();
});

after(() => {
  delete process.env.INTERNAL_API_TOKEN;
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

test("the internal clinic resolver refuses a caller without the shared secret", async () => {
  const anonymous = await request(app).get("/internal/clinic/PNID-1");
  assert.equal(anonymous.status, 401, "an unauthenticated caller read tenant routing data");

  const withSecret = await request(app)
    .get("/internal/clinic/PNID-1")
    .set("x-internal-token", "engine-internal-secret");
  assert.notEqual(withSecret.status, 401, "the gateway's own call was refused");
  assert.equal(withSecret.status, 404, "unknown phone_number_id is a 404, not a leak");
});

test("the pairing QR needs an owner session", async () => {
  // Security review H2: any session was enough to read the pairing payload. It is owner work.
  const anonymous = await request(app).get("/qr.json");
  assert.equal(anonymous.status, 401, "anyone could fetch the WhatsApp pairing QR");

  const page = await request(app).get("/qr");
  assert.equal(page.status, 302, "the pairing page answered an anonymous caller");

  const receptionist = signPortalToken({
    userId: receptionistId,
    clinicId,
    email: "qr-reception@clinic.test",
    role: "receptionist" as any,
  });
  const asReception = await request(app)
    .get("/qr.json")
    .set("Cookie", `portal_token=${receptionist}`);
  assert.equal(asReception.status, 403, "a receptionist read the pairing payload");

  const asOwner = await request(app)
    .get("/qr.json")
    .set("Cookie", `portal_token=${token}`);
  assert.notEqual(asOwner.status, 403, "the clinic owner was locked out of the QR");
});

test("a portal token in the query string is ignored", async () => {
  const viaQuery = await request(app).get(`/api/portal/overview?token=${encodeURIComponent(token)}`);
  assert.equal(viaQuery.status, 401, "a token in the URL was accepted as a session");

  const viaHeader = await request(app)
    .get("/api/portal/overview")
    .set("Authorization", `Bearer ${token}`);
  assert.equal(viaHeader.status, 200, "the header session stopped working");

  const viaCookie = await request(app)
    .get("/api/portal/overview")
    .set("Cookie", `portal_token=${token}`);
  assert.equal(viaCookie.status, 200, "the cookie session stopped working");
});

test("both channel status paths answer from the same handler", async () => {
  const legacy = await request(app)
    .get("/api/channels/status")
    .set("Authorization", `Bearer ${token}`);
  const portal = await request(app)
    .get("/api/portal/channels/status")
    .set("Authorization", `Bearer ${token}`);
  assert.equal(legacy.status, 200);
  assert.equal(portal.status, 200);
  assert.deepEqual(
    Object.keys(legacy.body).sort(),
    Object.keys(portal.body).sort(),
    "the two paths return different shapes",
  );
});

test("a portal session is not an operator credential", async () => {
  const res = await request(app)
    .get("/internal/clinic/PNID-1")
    .set("x-internal-token", token);
  assert.equal(res.status, 401, "a clinic session was accepted as the operator token");
});
