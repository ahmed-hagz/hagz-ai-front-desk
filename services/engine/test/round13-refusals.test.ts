/**
 * Round 13 — the refusals and the edges (2026-12-11).
 *
 * Each test here pins a behaviour that was measured wrong on the shipped tree: a refusal that
 * offered the time it had just refused, a CSV cell that Excel ran as a formula, a booking
 * attributed to a doctor the patient never named, an empty body handed to the model, a booking at a
 * clinic with no doctors, a name that is 300 characters long, and a live booking with no reminder.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r13-"));
process.env.DB_PATH = path.join(work, "r13.db");
process.env.PORTAL_SESSION_SECRET = "r13-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r13-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { createClinic, upsertClinic, type Clinic } from "../src/db/clinic.js";
import { createAppointment, listAppointments } from "../src/db/appointment.js";
import { createUser } from "../src/db/user.js";
import { reconcileMissingReminders } from "../src/db/reminder.js";
import { cleanPatientName, PATIENT_NAME_MAX } from "../src/patientName.js";
import { scrubForeignPhones } from "../src/guards.js";
import { createApp } from "../src/server.js";
import { upsertConversationState } from "../src/db/conversationState.js";
import { signPortalToken } from "../src/portalAuth.js";
import type { Express } from "express";

let app: Express;
let clinic: Clinic;

const DAY = "2026-12-15";

before(() => {
  getDbInstance();
  app = createApp();
  clinic = createClinic({
    name: "عيادة الرواند",
    address: "شارع ١",
    phone: "+201000000601",
    slug: "r13",
    status: "active",
    working_hours: {
      sat: [["09:00", "18:00"]],
      sun: [["09:00", "18:00"]],
      mon: [["09:00", "18:00"]],
      tue: [["09:00", "18:00"]],
      wed: [["09:00", "18:00"]],
      thu: [["09:00", "18:00"]],
    },
    slot_minutes: 20,
    tz: "Africa/Cairo",
    doctors: [
      { name: "د. هدى", specialty: "باطنة" },
      { name: "د. مراد", specialty: "أطفال" },
    ],
  });
});

after(() => {
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

function portalToken(userEmail: string, userId: number) {
  return signPortalToken({ userId, clinicId: clinic.id, email: userEmail, role: "owner" });
}

test("a CSV export cannot start a cell as a formula", async () => {
  const owner = createUser({
    clinic_id: clinic.id,
    email: "r13-owner@example.test",
    password: "secret12345",
    role: "owner",
  });
  createAppointment({
    clinic_id: clinic.id,
    phone: "+201000000611",
    name: "=cmd|' /C calc'!A0",
    doctor_name: "د. هدى",
    start_at: `${DAY}T09:00`,
    end_at: `${DAY}T09:20`,
    status: "confirmed",
  });

  const res = await request(app)
    .get("/api/portal/appointments/export.csv")
    .set("Authorization", `Bearer ${portalToken(owner.email, owner.id)}`);
  assert.equal(res.status, 200, "the export is served");
  const text = String(res.text ?? "");
  assert.ok(text.includes("=cmd"), "the booking is in the export");
  assert.ok(!/[,;]"?=cmd/.test(text), "no cell begins with = any more");
  assert.ok(/"?'(=cmd|\+|\-|@)/.test(text) || text.includes(`"'=cmd`), "the formula is quoted as text");

  // The rows that are not dangerous are untouched.
  assert.ok(text.includes(`"${clinic.name}"`) || text.includes("مؤكد"), "the rest of the export is unchanged");
});

test("a name is capped and cleaned, and an empty one is refused", () => {
  assert.equal(cleanPatientName("  أحمد   حسن  "), "أحمد حسن", "whitespace is collapsed");
  assert.equal(cleanPatientName("   "), null, "an empty name is refused");
  assert.equal(cleanPatientName(undefined), null);
  const long = "ا".repeat(300);
  assert.equal(cleanPatientName(long)?.length, PATIENT_NAME_MAX, "a 300-character name is capped");
  assert.equal(cleanPatientName("أحمد\u200b\u202e"), "أحمد", "invisible marks are stripped");

  assert.throws(
    () =>
      createAppointment({
        clinic_id: clinic.id,
        phone: "+201000000612",
        name: "   ",
        doctor_name: "د. هدى",
        start_at: `${DAY}T10:00`,
        end_at: `${DAY}T10:20`,
        status: "confirmed",
      }),
    /patient name/,
    "the database refuses an empty name",
  );
});

test("an empty body is answered plainly and never reaches the model", async () => {
  // An empty body only draws the notice in a chat that already has a conversation (2026-12-17:
  // in a fresh chat it would be speaking first, which is how a system event reached a stranger).
  upsertConversationState("+201000000613", { state: "welcome", context: {} }, clinic.id);
  const res = await request(app)
    .post("/internal/event")
    .set("x-internal-token", TOKEN)
    .send({
      type: "message.created",
      payload: { clinic_id: clinic.id, phone: "+201000000613", msgText: "   ", isMedia: false, kind: "text", ts: new Date().toISOString() },
    });
  assert.equal(res.status, 200);
  const reply = String(res.body?.reply ?? "");
  assert.match(reply, /اكتب طلبك/, "the patient is told what to send instead");
  assert.match(reply, /type your request/i, "and in English too");
});

test("a clinic with no doctors takes no booking", async () => {
  const empty = createClinic({
    name: "عيادة بلا أطباء",
    address: "شارع ٢",
    phone: "+201000000602",
    working_hours: { sat: [["09:00", "18:00"]], sun: [["09:00", "18:00"]], mon: [["09:00", "18:00"]] },
    slot_minutes: 20,
    tz: "Africa/Cairo",
    doctors: [],
  });
  assert.notEqual(empty.id, clinic.id, "a second clinic, not the fixture's");
  const res = await request(app)
    .post("/internal/event")
    .set("x-internal-token", TOKEN)
    .send({
      type: "message.created",
      payload: { clinic_id: empty.id, phone: "+201000000614", msgText: "عايز أحجز بكرة الساعة 10", isMedia: false, kind: "text", ts: new Date().toISOString() },
    });
  assert.equal(res.status, 200);
  const reply = String(res.body?.reply ?? "");
  // Round 33 (verifier, 2026-12-12): the patient is not told about «النظام» or the dashboard; the
  // clinic team is flagged and will reply in this chat.
  assert.match(reply, /فريق العيادة|clinic team/i, "the patient hears a staff handoff, not internal words");
  assert.equal(/لوحة التحكم|dashboard|النظام|the system/i.test(reply), false, "no internal words reach the patient");
  assert.ok(
    !listAppointments({ clinicId: empty.id }).length,
    "and nothing was booked under a doctor that does not exist",
  );
});

test("a booking whose reminder insert never ran gets one on boot", () => {
  const appt = createAppointment({
    clinic_id: clinic.id,
    phone: "+201000000615",
    name: "مريض بلا تذكير",
    doctor_name: "د. هدى",
    start_at: `2027-01-05T10:00`,
    end_at: `2027-01-05T10:20`,
    status: "confirmed",
  });
  // The crash: the appointment landed, the reminder insert never did.
  getDbInstance().prepare("DELETE FROM reminder WHERE appointment_id = ?").run(appt.id);
  const before = getDbInstance()
    .prepare("SELECT COUNT(*) AS n FROM reminder WHERE appointment_id = ?")
    .get(appt.id) as { n: number };
  assert.equal(before.n, 0, "no reminder row, as after a crash");

  const created = reconcileMissingReminders();
  assert.ok(created > 0, "the boot pass found the gap");
  const after = getDbInstance()
    .prepare("SELECT COUNT(*) AS n FROM reminder WHERE appointment_id = ?")
    .get(appt.id) as { n: number };
  assert.ok(after.n > 0, "the reminder exists again");

  // Idempotent: a second boot creates nothing more.
  const again = reconcileMissingReminders();
  assert.equal(again, 0, "a second boot finds nothing left to do");
});

test("a phone number that belongs to neither the clinic nor this patient never leaves the engine", () => {
  const clinicPhone = "+201000000601";
  const patientPhone = "+201000000699";
  const reply = `كلمنا على ${clinicPhone} أو ابعت لنا على ${patientPhone}. وفي رقم تاني: 01099887766.`;

  const { text, found } = scrubForeignPhones(reply, clinicPhone, patientPhone);
  assert.ok(text.includes(clinicPhone), "the clinic's own number is left alone");
  assert.ok(text.includes(patientPhone), "the patient's own number is left alone");
  assert.ok(!text.includes("01099887766"), "the foreign number is gone");
  assert.deepEqual(found, ["01099887766"], "and it is reported so the turn can be logged");

  // The same number written with a country code is still the patient's own.
  const same = scrubForeignPhones("رقمك 201000000699 مسجل عندنا", clinicPhone, "01000000699");
  assert.deepEqual(same.found, [], "a country-code variant of the patient's number is not treated as foreign");

  // A reply with no numbers at all is untouched.
  const plain = scrubForeignPhones("تحب أحجزلك بكرة الساعة 10؟", clinicPhone, patientPhone);
  assert.equal(plain.text, "تحب أحجزلك بكرة الساعة 10؟");
  assert.deepEqual(plain.found, []);
});

test("the phone scrubber preserves a standalone calendar date in a booking sentence, not a phone", () => {
  const reply = "تحب أحجز يوم 2026-12-20 الساعة 14:30؟ رقم تاني: 01099887766.";
  const result = scrubForeignPhones(reply);
  assert.equal(result.text, "تحب أحجز يوم 2026-12-20 الساعة 14:30؟ رقم تاني: ****.");
  assert.deepEqual(result.found, ["01099887766"]);
  const invalid = scrubForeignPhones("Should I book 2026-02-30 at 10:30?");
  assert.match(invalid.text, /\*\*\*\*/);
});
