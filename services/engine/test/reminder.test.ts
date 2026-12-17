/**
 * US2 TDD — createRemindersForAppointment (plan Step 5).
 *
 * Inserts one pending row per clinic.reminder_leads entry. scheduled_for is the real
 * UTC instant derived from naive start_at minus the lead. Summer (+3) and winter (+2)
 * Africa/Cairo both verified. DST-gap start_at → 0 reminders, no throw.
 *
 * Runs inside the Docker container (better-sqlite3 native bindings, R11).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { resetDbInstance } from "../src/db.js";
import { upsertClinic, type Clinic } from "../src/db/clinic.js";
import { createAppointment } from "../src/db/appointment.js";
import { createRemindersForAppointment } from "../src/db/reminder.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-reminder-"));
process.env.DB_PATH = path.join(work, "test.db");

after(() => {
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

function clinicWith(leads: number[]): Clinic {
  return upsertClinic({
    name: "عيادة تجريبية",
    address: "شارع قديم",
    phone: "+201000000000",
    working_hours: { sat: [["10:00", "14:00"]] },
    slot_minutes: 20,
    tz: "Africa/Cairo",
    reminder_leads: leads,
  });
}

function seedAppointment(startAt: string, clinic: Clinic) {
  return createAppointment({
    phone: "+201000000000",
    name: "تجريبي",
    start_at: startAt,
    end_at: startAt.replace(/\d{2}:\d{2}:\d{2}$/, "10:20:00"),
    status: "confirmed",
  });
}

test("summer (+3) Cairo: 24h + 2h leads produce correct UTC scheduled_for", () => {
  const clinic = clinicWith([86400, 7200]);
  const appt = seedAppointment("2026-08-15T10:00:00", clinic);
  // `now` is passed explicitly: a lead that has already passed is not written any more (2026-12-13).
  const reminders = createRemindersForAppointment(appt.id, appt.start_at, clinic, new Date("2026-08-01T00:00:00Z"));

  assert.equal(reminders.length, 2, "one row per lead");
  assert.ok(reminders.every((r) => r.status === "pending"), "all pending");
  assert.ok(reminders.every((r) => r.appointment_id === appt.id), "all reference the appointment");

  // 10:00 local Cairo summer (UTC+3) → 07:00Z.
  // 24h lead (86400s): 07:00Z − 24h = 2026-08-14T07:00:00.000Z.
  //  2h lead (7200s):  07:00Z −  2h = 2026-08-15T05:00:00.000Z.
  const scheduled = reminders.map((r) => r.scheduled_for).sort();
  assert.equal(scheduled[0], "2026-08-14T07:00:00.000Z", "24h lead (summer)");
  assert.equal(scheduled[1], "2026-08-15T05:00:00.000Z", "2h lead (summer)");
});

test("winter (+2) Cairo: leads shift to the +2 offset", () => {
  const clinic = clinicWith([86400, 7200]);
  const appt = seedAppointment("2026-01-15T10:00:00", clinic);
  const reminders = createRemindersForAppointment(appt.id, appt.start_at, clinic, new Date("2026-01-01T00:00:00Z"));

  assert.equal(reminders.length, 2);
  // 10:00 local Cairo winter (UTC+2) → 08:00Z.
  // 24h lead: 08:00Z − 24h = 2026-01-14T08:00:00.000Z.
  //  2h lead: 08:00Z −  2h = 2026-01-15T06:00:00.000Z.
  const scheduled = reminders.map((r) => r.scheduled_for).sort();
  assert.equal(scheduled[0], "2026-01-14T08:00:00.000Z", "24h lead (winter)");
  assert.equal(scheduled[1], "2026-01-15T06:00:00.000Z", "2h lead (winter)");
});

test("DST-gap start_at → 0 reminders, does not throw", () => {
  const clinic = clinicWith([86400, 7200]);
  // 2026-03-29 02:30 CET → Europe/Paris is a gap; Africa/Cairo has no spring gap in 2026.
  // We test via a mock tz: the only way to force a gap in Cairo is an impossible time,
  // but Cairo has no DST gap. Use a synthetic approach: change tz to a zone with a gap.
  clinic.tz = "Europe/Paris";
  const appt = seedAppointment("2026-03-29T02:30:00", clinic);
  const reminders = createRemindersForAppointment(appt.id, appt.start_at, clinic);
  assert.equal(reminders.length, 0, "no reminders on a DST gap");
});

test("single lead → exactly 1 row", () => {
  const clinic = clinicWith([7200]);
  const appt = seedAppointment("2026-08-16T10:00:00", clinic);
  const reminders = createRemindersForAppointment(appt.id, appt.start_at, clinic, new Date("2026-08-01T00:00:00Z"));
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].scheduled_for, "2026-08-16T05:00:00.000Z");
});

test("empty leads → 0 reminders", () => {
  const clinic = clinicWith([]);
  const appt = seedAppointment("2026-08-17T10:00:00", clinic);
  const reminders = createRemindersForAppointment(appt.id, appt.start_at, clinic);
  assert.equal(reminders.length, 0);
});
