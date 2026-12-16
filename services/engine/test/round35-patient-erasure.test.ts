/**
 * Erasing a patient's data on request (2026-12-13).
 *
 * There was no way to delete a patient's conversation or messages: the only DELETE route in the
 * engine was for knowledge-base entries, `markCustomerErased` existed and nothing called it, and the
 * message bodies sat in message_log until the 90-day purge. The route below is owner-only, needs an
 * explicit confirm, and keeps the appointment record because that is the clinic's own booking
 * record rather than chat content.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-erase-"));
process.env.DB_PATH = path.join(work, "erase.db");
process.env.PORTAL_SESSION_SECRET = "erase-test-secret-0123456789abcdef012345";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { upsertClinic } from "../src/db/clinic.js";
import { createAppointment, listAppointments } from "../src/db/appointment.js";
import { upsertCustomer } from "../src/db/customer.js";
import { upsertConversationState } from "../src/db/conversationState.js";
import { createUser } from "../src/db/user.js";
import { signPortalToken } from "../src/portalAuth.js";
import { createApp } from "../src/server.js";

const PHONE = "20100031001";
let app: ReturnType<typeof createApp>;
let ownerToken: string;
let receptionistToken: string;

before(() => {
  getDbInstance();
  app = createApp();
  const clinic = upsertClinic({
    name: "عيادة المسح",
    address: "شارع ١",
    phone: "+20841112222",
    working_hours: { sat: [["09:00", "18:00"]] },
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي", specialty: "أسنان" }],
    services: [{ name: "كشف", price: 300 }],
  } as any);
  createUser({ clinic_id: clinic.id, email: "owner@erase.test", password: "owner-password-123", role: "owner" });
  createUser({ clinic_id: clinic.id, email: "reception@erase.test", password: "reception-password-123", role: "receptionist" });
  ownerToken = signPortalToken({ userId: 1, email: "owner@erase.test", clinicId: clinic.id, role: "owner" } as any);
  receptionistToken = signPortalToken({ userId: 2, email: "reception@erase.test", clinicId: clinic.id, role: "receptionist" } as any);

  upsertCustomer({ phone: PHONE, name: "منى حسن" } as any, clinic.id);
  upsertConversationState(PHONE, { state: "done", context: { history: [{ role: "user", content: "اسمي منى حسن" }] } }, clinic.id);
  const db = getDbInstance();
  db.prepare("INSERT INTO message_log (clinic_id, phone, direction, body, at) VALUES (?,?,?,?,?)").run(clinic.id, PHONE, "in", "اسمي منى حسن", new Date().toISOString());
  db.prepare("INSERT INTO message_log (clinic_id, phone, direction, body, at) VALUES (?,?,?,?,?)").run(clinic.id, PHONE, "out", "تمام", new Date().toISOString());
  createAppointment({
    clinic_id: clinic.id,
    phone: PHONE,
    name: "منى حسن",
    start_at: "2026-12-20T10:00:00",
    end_at: "2026-12-20T10:20:00",
    status: "cancelled",
    source: "whatsapp",
  } as any);
});

after(() => {
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

const counts = () => {
  const db = getDbInstance();
  return {
    messages: (db.prepare("SELECT count(*) c FROM message_log WHERE phone = ?").get(PHONE) as any).c,
    conversations: (db.prepare("SELECT count(*) c FROM conversation_state WHERE customer_id = ?").get(PHONE) as any).c,
    customerName: (db.prepare("SELECT name FROM customer WHERE phone = ?").get(PHONE) as any)?.name ?? null,
    erasedAt: (db.prepare("SELECT erased_at FROM customer WHERE phone = ?").get(PHONE) as any)?.erased_at ?? null,
    appointments: listAppointments({ clinicId: 1 }).filter((a) => a.phone === PHONE).length,
  };
};

test("a receptionist cannot erase a patient", async () => {
  const res = await request(app)
    .post(`/api/portal/patients/${PHONE}/erase`)
    .set("Cookie", `portal_token=${receptionistToken}`)
    .send({ confirm: true });
  assert.equal(res.status, 403);
  assert.equal(counts().messages, 2, "messages were deleted by a receptionist");
});

test("erasing without an explicit confirm is refused", async () => {
  const res = await request(app)
    .post(`/api/portal/patients/${PHONE}/erase`)
    .set("Cookie", `portal_token=${ownerToken}`)
    .send({});
  assert.equal(res.status, 400);
  assert.equal(counts().messages, 2);
});

test("the owner erases the chat, the messages and the name, and keeps the booking record", async () => {
  const res = await request(app)
    .post(`/api/portal/patients/${PHONE}/erase`)
    .set("Cookie", `portal_token=${ownerToken}`)
    .send({ confirm: true });
  assert.equal(res.status, 200);
  assert.equal(res.body.messages_deleted, 2);
  const after = counts();
  assert.equal(after.messages, 0, "message bodies survived the erasure");
  assert.equal(after.conversations, 0, "conversation state survived");
  assert.equal(after.customerName, null, "the patient's name survived");
  assert.ok(after.erasedAt, "the customer row was not marked erased");
  assert.equal(after.appointments, 1, "the clinic's booking record was deleted");
});
