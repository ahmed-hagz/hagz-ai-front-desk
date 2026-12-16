/**
 * A superseded reminder is not a reminder (2026-12-13 overnight hunt).
 *
 * A reschedule marks the old reminders superseded and writes new ones, and that second write is
 * best-effort so a reminder failure never rolls back a booking. When it fails, the appointment is
 * left with superseded rows only, and the boot reconciliation meant to repair exactly that case
 * asked whether the appointment had any reminder row at all — a superseded row answered yes. The
 * patient got no reminder, ever.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { resetDbInstance } from "../src/db.js";
import { upsertClinic, type Clinic } from "../src/db/clinic.js";
import { createAppointment } from "../src/db/appointment.js";
import {
  createRemindersForAppointment,
  cancelRemindersForAppointment,
  reconcileMissingReminders,
} from "../src/db/reminder.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-reconcile-"));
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

test("reconciliation re-arms an appointment whose reminders were superseded and never rewritten", () => {
  const clinic = clinicWith([86400, 7200]);
  const appt = createAppointment({
    phone: "+201000000000",
    name: "تجريبي",
    start_at: "2027-03-10T10:00:00",
    end_at: "2027-03-10T10:20:00",
    status: "confirmed",
  } as any);
  createRemindersForAppointment(appt.id, appt.start_at, clinic, new Date("2027-03-01T00:00:00Z"));
  // The reschedule's second write is the one that failed: the old rows are superseded, no new row.
  cancelRemindersForAppointment(appt.id);

  const created = reconcileMissingReminders(new Date("2027-03-01T00:00:00Z"));

  assert.ok(created >= 2, `the reconciliation writes the missing reminders (created ${created})`);
  const live = reconcileMissingReminders(new Date("2027-03-01T00:00:00Z"));
  assert.equal(live, 0, "and it is idempotent: a second pass writes nothing");
});
