/**
 * One patient, several id forms, and one clinic (2026-12-11, round 10).
 *
 * Three ways the same patient used to disappear: a hidden number (@lid) was excluded from the
 * staff inbox, a patient whose rows were keyed `@c.us` showed nothing on the patient page, and a
 * message that named no clinic was served by "the first clinic" when the install had more than
 * one. Each case drives the real HTTP surface.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r10-"));
process.env.DB_PATH = path.join(work, "r10.db");
process.env.INTERNAL_API_TOKEN = "r10-token-0123456789abcdef";
process.env.LLM_API_KEY = "stub";
process.env.NODE_ENV = "test";
process.env.GATEWAY_URL = "http://127.0.0.1:9"; // dead on purpose: no send side is exercised

import { getDbInstance } from "../src/db.js";
import { bootstrapClinic, createClinic, type Clinic } from "../src/db/clinic.js";
import { upsertCustomer } from "../src/db/customer.js";
import { createAppointment } from "../src/db/appointment.js";
import { createUser } from "../src/db/user.js";
import { signPortalToken } from "../src/portalAuth.js";
import { createApp } from "../src/server.js";

let app: ReturnType<typeof createApp>;
let clinicA: Clinic;
let clinicB: Clinic;
let tokenA: string;

const tokenFor = (clinic: Clinic, email: string): string => {
  const owner = createUser({ clinic_id: clinic.id, email, password: "secret12345", role: "owner" });
  return signPortalToken({ userId: owner.id, clinicId: clinic.id, email: owner.email, role: owner.role });
};

const event = (phone: string, text: string, clinicId?: number) =>
  request(app)
    .post("/internal/event")
    .set("x-internal-token", "r10-token-0123456789abcdef")
    .send({
      type: "message.created",
      payload: { ...(clinicId ? { clinic_id: clinicId } : {}), phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() },
    });

before(() => {
  getDbInstance();
  bootstrapClinic();
  clinicA = createClinic({
    name: "عيادة الهوية", address: "شارع ١", phone: "+201000007777", slug: "r10-a", status: "active",
    working_hours: { sat: [["09:00", "18:00"]] }, slot_minutes: 20, tz: "Africa/Cairo",
  } as never);
  tokenA = tokenFor(clinicA, "r10-a@clinic.test");
  app = createApp();
});

after(() => rmSync(work, { recursive: true, force: true }));

test("a hidden number (@lid) is visible to staff and resolves on the patient page", async () => {
  const lid = "998877665@lid";
  await event(lid, "السلام عليكم", clinicA.id);
  const inbox = await request(app).get("/api/portal/inbox").set("Authorization", `Bearer ${tokenA}`);
  assert.equal(inbox.status, 200);
  const row = (inbox.body.conversations as Array<Record<string, unknown>>).find((c) => c.raw_jid === lid);
  assert.ok(row, "the @lid conversation is missing from the inbox");
  assert.equal(row!.hidden_number, true, "the inbox did not mark the number as hidden");
  assert.equal(row!.phone, lid, "the inbox lost the id a reply has to be addressed to");

  const page = await request(app)
    .get(`/api/portal/patients/${encodeURIComponent(lid)}`)
    .set("Authorization", `Bearer ${tokenA}`);
  assert.equal(page.status, 200);
  assert.equal(page.body.patient.hidden_number, true);
  assert.equal(page.body.conversation.state, "welcome", "the @lid conversation did not resolve");
});

test("a patient whose rows are keyed @c.us resolves from the bare number", async () => {
  const jid = "201234567891@c.us";
  upsertCustomer({ phone: jid, name: "منى سعيد", language: "ar" }, clinicA.id);
  createAppointment({
    clinic_id: clinicA.id, phone: jid, name: "منى سعيد", doctor_name: null,
    start_at: "2036-08-15T09:00:00", end_at: "2036-08-15T09:20:00", status: "confirmed", source: "whatsapp",
  });
  await event(jid, "السلام عليكم", clinicA.id);

  const page = await request(app)
    .get("/api/portal/patients/201234567891")
    .set("Authorization", `Bearer ${tokenA}`);
  assert.equal(page.status, 200);
  assert.equal(page.body.patient.name, "منى سعيد", "the patient page lost a @c.us-keyed name");
  assert.equal((page.body.appointments as unknown[]).length, 1, "the patient page lost a @c.us-keyed booking");
  assert.equal(page.body.conversation.state, "welcome", "the patient page lost a @c.us-keyed conversation");

  const inbox = await request(app).get("/api/portal/inbox").set("Authorization", `Bearer ${tokenA}`);
  const row = (inbox.body.conversations as Array<Record<string, unknown>>).find((c) => c.raw_jid === jid);
  assert.ok(row, "the @c.us conversation is missing from the inbox");
  assert.equal(row!.name, "منى سعيد", "the inbox showed a patient it has a record for as unregistered");
});

test("a message that names no clinic is refused once the install has more than one", async () => {
  const single = await event("201234567892@c.us", "السلام عليكم", clinicA.id);
  assert.equal(single.status, 200, "a message with an explicit clinic must still be served");

  clinicB = createClinic({
    name: "عيادة تانية", address: "شارع ٢", phone: "+201000008888", slug: "r10-b", status: "active",
    working_hours: { sat: [["09:00", "18:00"]] }, slot_minutes: 20, tz: "Africa/Cairo",
  } as never);
  const nameless = await event("201234567893@c.us", "السلام عليكم");
  assert.equal(nameless.status, 400, "a clinic-less message was served although two clinics exist");
  assert.equal(nameless.body.error, "clinic_id required");

  // The clinic that is named is still served, and lands on its own row.
  const named = await event("201234567894@c.us", "السلام عليكم", clinicB.id);
  assert.equal(named.status, 200);
  const rows = getDbInstance()
    .prepare("SELECT clinic_id FROM conversation_state WHERE phone_key(customer_id) = ?")
    .all("201234567894") as Array<{ clinic_id: number }>;
  assert.deepEqual(rows.map((r) => r.clinic_id), [clinicB.id], "the message did not land on the clinic it named");
});
