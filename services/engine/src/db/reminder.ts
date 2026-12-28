/**
 * Engine reminder module (US2, plan Step 5).
 *
 * On a confirmed booking, insert one pending `reminder` row per clinic.reminder_leads
 * entry. `scheduled_for` is the real UTC instant derived from the appointment's naive
 * `start_at` (clinic-local wall-clock) minus the lead duration via the DST-safe tz
 * helper. Reminder insertion failure never rolls back the confirmed booking — the
 * booking always stands.
 *
 * The actual dispatch is the scheduler's job (services/scheduler).
 */
import { randomUUID } from "node:crypto";
import { getDbInstance } from "../db.js";
import { engineNowMs, naiveToUtc, TzResolutionError } from "@ai-front-desk/contracts";
import { logger } from "../logging.js";
import { listClinics, type Clinic } from "./clinic.js";
import { nowNaiveInZone } from "../booking.js";

export interface Reminder {
  id: string;
  /** The tenant key (constitution IX) — derived from the clinic that owns the appointment. */
  clinic_id: number;
  appointment_id: string;
  scheduled_for: string; // UTC ISO-8601
  status: "pending" | "sent" | "acknowledged" | "superseded";
  sent_at: string | null;
  run_after: string | null;
}

/**
 * Create pending reminders for a confirmed appointment — one row per
 * `clinic.reminder_leads` entry. `startAt` is the naive clinic-local wall-clock
 * string (Appointment.start_at, "YYYY-MM-DDTHH:MM:SS").
 *
 * On TzResolutionError (spring-forward gap), that lead is skipped with a log;
 * the booking still stands. Never throws.
 */
export function createRemindersForAppointment(
  appointmentId: string,
  startAt: string,
  clinic: Clinic,
  // The engine clock, not the wall clock: the rest of the engine runs on it (and the tests pin it),
  // so a lead that has passed is judged against the same "now" the booking was made on.
  now: Date = new Date(engineNowMs()),
): Reminder[] {
  const db = getDbInstance();
  const insert = db.prepare(
    `INSERT INTO reminder (id, clinic_id, appointment_id, scheduled_for, status, sent_at, run_after)
     VALUES (@id, @clinic_id, @appointment_id, @scheduled_for, 'pending', NULL, NULL)`,
  );
  const rows: Reminder[] = [];
  for (const leadSec of clinic.reminder_leads) {
    let scheduledFor: string;
    try {
      const startUtcMs = new Date(naiveToUtc(startAt, clinic.tz)).getTime();
      scheduledFor = new Date(startUtcMs - leadSec * 1000).toISOString();
    } catch (err) {
      if (err instanceof TzResolutionError) {
        logger.warn(
          { appointmentId, startAt, leadSec, tz: clinic.tz },
          "reminder: skipped — DST gap resolving start_at",
        );
      } else {
        logger.error({ err, appointmentId, leadSec }, "reminder: unexpected tz error, skipping");
      }
      continue;
    }
    // A lead that has already passed is not a reminder (2026-12-13). A booking made 45 minutes
    // before the slot wrote both rows overdue, and the patient received the same reminder twice in
    // a row the moment they booked; a booking made five hours ahead got one immediately.
    if (new Date(scheduledFor).getTime() <= now.getTime()) continue;
    const row: Reminder = {
      id: randomUUID(),
      clinic_id: clinic.id,
      appointment_id: appointmentId,
      scheduled_for: scheduledFor,
      status: "pending",
      sent_at: null,
      run_after: null,
    };
    insert.run(row);
    rows.push(row);
  }
  return rows;
}

/**
 * Cancel all pending reminders for an appointment (e.g. on cancellation or rescheduling).
 */
export function cancelRemindersForAppointment(appointmentId: string, clinicId?: number): void {
  const db = getDbInstance();
  const clinicFilter = clinicId === undefined ? "" : " AND clinic_id = ?";
  db.prepare(
    `UPDATE reminder SET status = 'superseded' WHERE appointment_id = ? AND status = 'pending'${clinicFilter}`,
  ).run(appointmentId, ...(clinicId === undefined ? [] : [clinicId]));
}

/**
 * Give every live future appointment the reminders it should already have (2026-12-11).
 *
 * A crash between the appointment insert and the reminder insert left the booking standing with no
 * reminder row, and nothing ever looked for it: the patient simply never got the reminder. The
 * insert path is still best-effort (a reminder failure must never roll back a booking), so the
 * reconciliation lives here, on boot, where it is idempotent and cheap.
 */
export function reconcileMissingReminders(now: Date = new Date()): number {
  const db = getDbInstance();
  let created = 0;
  for (const clinic of listClinics()) {
    const nowNaive = nowNaiveInZone(clinic.tz || "Africa/Cairo", now);
    const rows = db
      .prepare(
        `SELECT a.id, a.start_at FROM appointment a
         WHERE a.clinic_id = ? AND a.status IN ('pending','confirmed') AND a.start_at > ?
           AND NOT EXISTS (SELECT 1 FROM reminder r WHERE r.appointment_id = a.id AND r.status = 'pending')`,
      )
      .all(clinic.id, nowNaive) as Array<{ id: string; start_at: string }>;
    for (const row of rows) {
      created += createRemindersForAppointment(row.id, row.start_at, clinic).length;
    }
  }
  return created;
}
