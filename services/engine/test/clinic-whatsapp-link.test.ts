/**
 * Linking a WhatsApp business number to a clinic (2026-12-09).
 *
 * Cloud API inbound routing resolves a clinic from `phone_number_id` and nothing else, and
 * INTEGRATION.md used to say to do the link by calling a TypeScript function. An operator cannot.
 * POST /api/clinics/:id/whatsapp-account is the operator path, and the resolver must see the row.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { bootstrapClinic, createClinic, type Clinic } from "../src/db/clinic.js";
import { createUser } from "../src/db/user.js";
import { signPortalToken } from "../src/portalAuth.js";
import { createApp } from "../src/server.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-walink-"));
process.env.DB_PATH = path.join(work, "walink.db");
process.env.PORTAL_SESSION_SECRET = "walink-secret-0123456789abcdef0123456789ab";
process.env.INTERNAL_API_TOKEN = "walink-operator-token";

const OPERATOR = { "x-internal-token": "walink-operator-token" };

let app: ReturnType<typeof createApp>;
let clinicA: Clinic;
let clinicB: Clinic;
let staffToken: string;

before(() => {
  getDbInstance();
  bootstrapClinic();
  clinicA = createClinic({
    name: "عيادة الأرقام",
    address: "شارع ١",
    phone: "+201000009001",
    slug: "walink-a",
    status: "active",
    working_hours: { sat: [["09:00", "12:00"]] },
    tz: "Africa/Cairo",
  });
  clinicB = createClinic({
    name: "عيادة تانية للأرقام",
    address: "شارع ٢",
    phone: "+201000009002",
    slug: "walink-b",
    status: "active",
    working_hours: { sat: [["09:00", "12:00"]] },
    tz: "Africa/Cairo",
  });
  const owner = createUser({
    clinic_id: clinicA.id,
    email: "walink-owner@clinic.test",
    password: "secret123",
    role: "owner",
  });
  staffToken = signPortalToken({
    userId: owner.id,
    clinicId: clinicA.id,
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

test("an operator links a number and the inbound resolver finds the clinic", async () => {
  const link = await request(app)
    .post(`/api/clinics/${clinicA.id}/whatsapp-account`)
    .set(OPERATOR)
    .send({ phone_number_id: "PNID-LINK-1", to_number: "+201000009001", waba_account_id: "WABA-1" });
  assert.equal(link.status, 200, JSON.stringify(link.body));

  const resolved = await request(app)
    .get("/internal/clinic/PNID-LINK-1")
    .set(OPERATOR);
  assert.equal(resolved.status, 200);
  assert.equal(resolved.body.clinicId, clinicA.id, "inbound routing resolved the wrong clinic");

  const listed = await request(app)
    .get(`/api/clinics/${clinicA.id}/whatsapp-account`)
    .set(OPERATOR);
  assert.equal(listed.status, 200);
  assert.equal(listed.body.accounts.length, 1);
  assert.equal(listed.body.accounts[0].phone_number_id, "PNID-LINK-1");
});

test("the same number cannot be linked to a second clinic", async () => {
  const again = await request(app)
    .post(`/api/clinics/${clinicB.id}/whatsapp-account`)
    .set(OPERATOR)
    .send({ phone_number_id: "PNID-LINK-1", to_number: "+201000009001" });
  assert.equal(again.status, 409, "one WhatsApp number was linked to two clinics");
});

test("a clinic user cannot link numbers, and neither can an anonymous caller", async () => {
  const asStaff = await request(app)
    .post(`/api/clinics/${clinicA.id}/whatsapp-account`)
    .set("Authorization", `Bearer ${staffToken}`)
    .send({ phone_number_id: "PNID-LINK-2", to_number: "+201000009003" });
  assert.equal(asStaff.status, 403, "a clinic session was accepted as the operator");

  const anonymous = await request(app)
    .post(`/api/clinics/${clinicA.id}/whatsapp-account`)
    .send({ phone_number_id: "PNID-LINK-3", to_number: "+201000009004" });
  assert.equal(anonymous.status, 401, "an anonymous caller reached the link route");
});

test("a missing field is refused instead of linking half a number", async () => {
  const res = await request(app)
    .post(`/api/clinics/${clinicA.id}/whatsapp-account`)
    .set(OPERATOR)
    .send({ phone_number_id: "PNID-LINK-4" });
  assert.equal(res.status, 400);
});
