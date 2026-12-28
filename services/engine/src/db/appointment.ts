/**
 * Appointment db module (T018, US1).
 *
 * Slot integrity (FR-003, FR-021): a booking is only allowed when no `pending`/`confirmed`
 * appointment overlaps its half-open [start_at, end_at) interval. The conflict check + insert
 * run inside a single `BEGIN IMMEDIATE` transaction so two concurrent bookings cannot both pass
 * the check before either commits (exactly-one-wins). `createAppointment` participates in the
 * caller's transaction when one is already open (`withImmediateTransaction`, booking.test.ts
 * FR-021) rather than nesting a second BEGIN.
 *
 * Status flow: `pending` → `confirmed` → `cancelled` (data-model.md state machine). A cancelled
 * slot is free again; a `pending`/`confirmed` one is held.
 */
import { engineNowMs } from "@ai-front-desk/contracts";
import { randomUUID } from "node:crypto";
import { getDbInstance, withImmediateTransaction } from "../db.js";
import { doctorKey } from "../doctors.js";
import { isLidId, toE164 } from "../phoneIds.js";
import { cleanPatientName } from "../patientName.js";
import { AppError } from "../errors.js";
import { ensureClinicId, type Clinic } from "./clinic.js";
import { cancelRemindersForAppointment, createRemindersForAppointment } from "./reminder.js";
import { logger } from "../logging.js";
import { writeAudit } from "./auditLog.js";
import { createNotification } from "./notification.js";

export type AppointmentStatus = "pending" | "confirmed" | "cancelled";
export type AttendanceStatus = "scheduled" | "arrived" | "in_consultation" | "completed" | "no_show";

export interface AppointmentInput {
  /** Optional stable id — generated when omitted (used by tests to reference a booking). */
  id?: string;
  /**
   * The tenant key (constitution IX). Omitted → the single-clinic back-compat default
   * exposes ensureClinicId() — new multi-tenant callers MUST pass the resolved clinic.
   */
  clinic_id?: number;
  customer_id?: string | null;
  phone: string;
  name: string;
  reason?: string;
  /** Phase 2: assigned doctor name (e.g. "د. أحمد الشناوي"). */
  doctor_name?: string;
  /**
   * The doctor's stable identity from the clinic's list (2026-12-11). The overlap check keys on
   * this, so renaming a doctor does not re-open the slots they already hold.
   */
  doctor_id?: string | null;
  /** Clinic-local slot bounds on the wall calendar (data-model.md). */
  start_at: string;
  end_at: string;
  status: AppointmentStatus;
  attendance_status?: AttendanceStatus;
  source?: string;
}

export interface Appointment {
  id: string;
  clinic_id: number;
  customer_id: string | null;
  phone: string;
  name: string;
  reason: string | null;
  doctor_name: string | null;
  doctor_id?: string | null;
  start_at: string;
  end_at: string;
  status: AppointmentStatus;
  attendance_status?: AttendanceStatus;
  checked_in_at?: string | null;
  consultation_started_at?: string | null;
  completed_at?: string | null;
  notes?: string | null;
  source: string;
  created_at: string;
  updated_at: string;
  acknowledged?: number;
  acknowledged_at?: string | null;
}

/** Raised when a booking would overlap a held (`pending`/`confirmed`) slot (FR-021). */
export class AppointmentConflictError extends AppError {
  constructor(message = "slot already taken") {
    super("BOOKING_CONFLICT", message);
    this.name = "AppointmentConflictError";
  }
}

/**
 * Number of held appointments overlapping the half-open [start_at, end_at).
 *
 * `doctorName` scopes the check to one doctor: two doctors in the same clinic can see
 * patients at the same time, so a clinic-wide check would block the second doctor's
 * calendar. A booking with no doctor on it (legacy rows) still blocks everyone, because
 * nobody can prove which doctor it belongs to.
 */
function countConflicts(
  clinicId: number,
  startAt: string,
  endAt: string,
  doctorName?: string | null,
  doctorId?: string | null,
): number {
  // Compare the doctor by identity, not by the string as typed (2026-12-11): "سارة" and
  // "د. سارة" are one doctor, and a title must not open a second calendar for them.
  // Identity, not the typed name (2026-12-11): a renamed doctor keeps their id, so their old
  // slots stay taken. Rows written before the column existed have no id and fall back to the name,
  // which is what kept them working at all.
  const doctorClause = doctorName
    ? "AND (doctor_name IS NULL OR doctor_id = ? OR (doctor_id IS NULL AND doctor_key(doctor_name) = ?))"
    : "";
  const params: unknown[] = [clinicId, endAt, startAt];
  if (doctorName) params.push(doctorId ?? null, doctorKey(doctorName));
  const row = getDbInstance()
    .prepare(
      `SELECT COUNT(*) AS n FROM appointment
       WHERE clinic_id = ? AND status IN ('pending', 'confirmed')
         AND start_at < ? AND end_at > ? ${doctorClause}`,
    )
    .get(...params) as { n: number };
  return row.n;
}

/** True when no held appointment overlaps the slot — used by the slot calculator (FR-003). */
export function isSlotFree(
  startAt: string,
  endAt: string,
  clinicId = ensureClinicId(),
  doctorName?: string | null,
  doctorId?: string | null,
): boolean {
  // The id as well as the name: a doctor renamed after they already hold bookings keeps those
  // slots closed, because the row carries their id (2026-12-11).
  return countConflicts(clinicId, startAt, endAt, doctorName, doctorId) === 0;
}

/**
 * Insert a booking unless the slot conflicts (FR-021). Wraps check + insert in `BEGIN IMMEDIATE`
 * when the caller has not already opened a transaction.
 */
export function createAppointment(input: AppointmentInput): Appointment {
  const perform = (): Appointment => {
    const clinicId = input.clinic_id ?? ensureClinicId();
    if (countConflicts(clinicId, input.start_at, input.end_at, input.doctor_name, input.doctor_id) > 0) {
      throw new AppointmentConflictError(
        `slot ${input.start_at}–${input.end_at} overlaps an existing booking`,
      );
    }
    // Every path that stores a booking cleans the name here (2026-12-11): the model reads free
    // text, so the name can arrive 300 characters long or made of control characters. The length
    // is capped and an empty name is refused, which is what the caller must fix.
    const name = cleanPatientName(input.name);
    if (!name) throw new AppError("INVALID_INPUT", "a patient name is required");
    const now = new Date().toISOString();
    const row: Appointment = {
      id: input.id ?? randomUUID(),
      clinic_id: clinicId,
      customer_id: input.customer_id ?? null,
      phone: input.phone,
      name,
      reason: input.reason ?? null,
      doctor_name: input.doctor_name ?? null,
      doctor_id: input.doctor_id ?? null,
      start_at: input.start_at,
      end_at: input.end_at,
      status: input.status,
      source: input.source ?? "whatsapp",
      created_at: now,
      updated_at: now,
    };
    getDbInstance()
      .prepare(
        `INSERT INTO appointment
           (id, clinic_id, customer_id, phone, name, reason, doctor_name, doctor_id, start_at, end_at, status, source, created_at, updated_at)
         VALUES
           (@id, @clinic_id, @customer_id, @phone, @name, @reason, @doctor_name, @doctor_id, @start_at, @end_at, @status, @source, @created_at, @updated_at)`,
      )
      .run(row);
    return row;
  };

  // Join the caller's transaction if one is open (FR-021 test wraps in withImmediateTransaction);
  // otherwise own one so check + insert are atomic.
  if (getDbInstance().inTransaction) return perform();
  return withImmediateTransaction(perform);
}

/**
 * Appointments scoped by tenant (constitution IX). `clinicId` MUST be passed by every
 * multi-tenant caller — a listing that omits it returns ALL clinics' rows (the guard
 * footprint): the cross-tenant suite asserts the scoped path never does.
 */
export function listAppointments(opts: { clinicId?: number; from?: string; to?: string } = {}): Appointment[] {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (opts.clinicId !== undefined) {
    clauses.push("clinic_id = ?");
    params.push(opts.clinicId);
  }
  if (opts.from !== undefined) {
    clauses.push("start_at >= ?");
    params.push(opts.from);
  }
  if (opts.to !== undefined) {
    clauses.push("start_at <= ?");
    params.push(opts.to);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  return getDbInstance()
    .prepare(`SELECT * FROM appointment ${where} ORDER BY start_at`)
    .all(...params) as Appointment[];
}

/**
 * Get active (pending or confirmed) appointment for a customer phone.
 * If currentTimeLocal is provided, it prioritizes the closest UPCOMING appointment
 * and ignores past/completed appointments.
 */
export function getActiveAppointmentByPhone(
  phone: string,
  clinicId = ensureClinicId(),
  currentTimeLocal?: string,
): Appointment | null {
  const db = getDbInstance();

  // The match is exact, on one key (2026-12-18). It used to be `phone = ? OR phone LIKE
  // '%<last nine digits>%'`, so a stranger whose number shared its last nine digits was handed
  // another patient's booking - their time, their doctor, their appointment id. Both sides are
  // normalised to E.164 and compared as equals; a number that cannot be normalised (a `@lid`
  // contact, a bare short number) matches nothing, because asking the patient is recoverable and
  // discussing someone else's appointment with them is not.
  const key = isLidId(phone) ? String(phone).trim().toLowerCase() : toE164(phone);
  if (!key) return null;
  const keyed = isLidId(phone) ? `LOWER(phone) = ?` : `e164(phone) = ?`;

  // Exclude completed or cancelled or no_show appointments
  const baseWhere = `
    WHERE clinic_id = ?
      AND ${keyed}
      AND status IN ('pending', 'confirmed')
      AND (attendance_status IS NULL OR attendance_status NOT IN ('completed', 'cancelled', 'no_show'))
  `;
  const params: any[] = [clinicId, key];

  // 1. If currentTimeLocal is provided, look for future/current appointment first (closest next)
  if (currentTimeLocal) {
    const upcoming = db
      .prepare(`SELECT * FROM appointment ${baseWhere} AND start_at >= ? ORDER BY start_at ASC LIMIT 1`)
      .get(...params, currentTimeLocal) as Appointment | undefined;
    if (upcoming) return upcoming;
  }

  // 2. Otherwise return latest appointment (most recent)
  const row = db
    .prepare(`SELECT * FROM appointment ${baseWhere} ORDER BY start_at DESC LIMIT 1`)
    .get(...params) as Appointment | undefined;
  return row ?? null;
}

/**
 * Update clinical attendance status for an appointment.
 */
export function updateAppointmentAttendance(
  id: string,
  attendanceStatus: AttendanceStatus,
  notes?: string,
  clinicId?: number,
): Appointment | null {
  const db = getDbInstance();
  // clinicId is passed by the portal routes: without it any authenticated clinic could mark
  // attendance on another clinic's appointment by guessing its id (live tenant rotation).
  const appointment = (
    clinicId === undefined
      ? db.prepare(`SELECT * FROM appointment WHERE id = ?`).get(id)
      : db.prepare(`SELECT * FROM appointment WHERE id = ? AND clinic_id = ?`).get(id, clinicId)
  ) as Appointment | undefined;
  if (!appointment) return null;

  const now = new Date().toISOString();
  let query = "UPDATE appointment SET attendance_status = ?, updated_at = ?";
  const params: any[] = [attendanceStatus, now];

  if (attendanceStatus === "arrived") {
    query += ", checked_in_at = COALESCE(checked_in_at, ?), acknowledged = 1, status = 'confirmed'";
    params.push(now);
  } else if (attendanceStatus === "in_consultation") {
    query += ", consultation_started_at = COALESCE(consultation_started_at, ?), status = 'confirmed'";
    params.push(now);
  } else if (attendanceStatus === "completed") {
    query += ", completed_at = COALESCE(completed_at, ?), status = 'confirmed'";
    params.push(now);
  } else if (attendanceStatus === "no_show") {
    query += ", status = 'confirmed'";
  } else if (attendanceStatus === "scheduled") {
    query += ", status = 'confirmed'";
  }

  if (notes !== undefined) {
    query += ", notes = ?";
    params.push(notes);
  }

  query += clinicId === undefined ? " WHERE id = ?" : " WHERE id = ? AND clinic_id = ?";
  params.push(id);
  if (clinicId !== undefined) params.push(clinicId);

  db.prepare(query).run(...params);
  return db.prepare(`SELECT * FROM appointment WHERE id = ?`).get(id) as Appointment;
}


/** Clinic-local wall clock for `at`, the same shape start_at/end_at are stored in. */
function naiveNowInClinic(tz: string, at: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz || "Africa/Cairo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  const hour = get("hour") === "24" ? "00" : get("hour");
  return `${get("year")}-${get("month")}-${get("day")}T${hour}:${get("minute")}:${get("second")}`;
}

function minutesBetween(from: string, to: string): number {
  const a = Date.parse(`${from.slice(0, 19)}Z`);
  const b = Date.parse(`${to.slice(0, 19)}Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.round((b - a) / 60_000);
}

/**
 * Appointments nobody attended to (2026-12-13).
 *
 * The only writer of a no-show used to be the patient's own message, so a patient who never turned
 * up and never messaged left the appointment confirmed and the clinic's day list still showed them
 * coming. This sweep is lazy on purpose: no timer, no scheduler, no new process. It is called at
 * the top of an inbound message and on the clinic's appointments read, and it is idempotent — the
 * `attendance_status = 'scheduled'` guard in the UPDATE means a second run marks nothing twice.
 *
 * A patient 10 minutes late is late, not a ghost: the grace window is the appointment's own length
 * with a 30-minute floor. A new booking starts at attendance_status 'scheduled' (db.ts default), and
 * only `confirmed` + 'scheduled' rows are touched, so a cancelled booking, a
 * booking the clinic already marked attended, and a booking still inside its window are all left
 * alone. The clinic is notified and the audit records the mark, so a patient who turns up late can
 * be put back to attended by the clinic's own button with both rows on the record.
 */
export function sweepOverdueAppointments(clinicId: number, now: Date = new Date(engineNowMs())): Appointment[] {
  const db = getDbInstance();
  const clinic = db.prepare(`SELECT tz FROM clinic WHERE id = ?`).get(clinicId) as { tz?: string } | undefined;
  const nowLocal = naiveNowInClinic(clinic?.tz || "Africa/Cairo", now);
  const rows = db
    .prepare(
      `SELECT * FROM appointment
        WHERE clinic_id = ? AND status = 'confirmed'
          AND (attendance_status IS NULL OR attendance_status = 'scheduled') AND end_at IS NOT NULL`,
    )
    .all(clinicId) as Appointment[];

  const marked: Appointment[] = [];
  for (const row of rows) {
    const length = minutesBetween(row.start_at, row.end_at);
    const grace = Math.max(30, Number.isFinite(length) ? length : 0);
    const cutoff = new Date(Date.parse(`${nowLocal.slice(0, 19)}Z`) - grace * 60_000).toISOString().slice(0, 19);
    if (row.end_at.slice(0, 19) > cutoff) continue;

    const update = db
      .prepare(
        `UPDATE appointment SET attendance_status = 'no_show', status = 'confirmed', updated_at = ?
          WHERE id = ? AND clinic_id = ? AND status = 'confirmed'
            AND (attendance_status IS NULL OR attendance_status = 'scheduled')`,
      )
      .run(new Date().toISOString(), row.id, clinicId);
    if (Number(update.changes) !== 1) continue;

    writeAudit({
      clinic_id: clinicId,
      appointment_id: row.id,
      phone: row.phone,
      action: "no_show",
      event_source: "system",
      detail: {
        attendance: "no_show",
        reason: "no_show_sweep",
        start_at: row.start_at,
        end_at: row.end_at,
        grace_minutes: grace,
        marked_at_local: nowLocal,
      },
    });
    createNotification({
      clinic_id: clinicId,
      kind: "no_show_notice",
      phone: row.phone,
      patient_name: row.name ?? null,
      message: null,
      bot_reply: null,
      detail: { reason: "no_show_sweep", appointment_id: row.id, start_at: row.start_at, attendance: "no_show" },
    });
    marked.push({ ...row, attendance_status: "no_show", updated_at: new Date().toISOString() });
  }
  return marked;
}

/**
 * Cancel an active appointment by ID.
 */
export function cancelAppointmentById(id: string): Appointment | null {
  const db = getDbInstance();
  const appointment = db.prepare(`SELECT * FROM appointment WHERE id = ?`).get(id) as Appointment | undefined;
  if (!appointment) return null;
  const now = new Date().toISOString();
  db.prepare(`UPDATE appointment SET status = 'cancelled', updated_at = ? WHERE id = ?`).run(now, id);
  cancelRemindersForAppointment(id, appointment.clinic_id);
  return { ...appointment, status: "cancelled", updated_at: now };
}

/**
 * Reschedule an appointment to a new slot.
 */
export function rescheduleAppointmentById(
  id: string,
  newStartAt: string,
  newEndAt: string,
  clinic: Clinic,
): Appointment {
  const perform = (): Appointment => {
    const db = getDbInstance();
    const appointment = db.prepare(`SELECT * FROM appointment WHERE id = ?`).get(id) as Appointment | undefined;
    if (!appointment) {
      throw new AppError("NOT_FOUND", `appointment ${id} not found`);
    }
    // Check conflict excluding current appointment
    const doctor = appointment.doctor_name ?? null;
    const doctorClause = doctor
      ? "AND (doctor_name IS NULL OR doctor_id = ? OR (doctor_id IS NULL AND doctor_key(doctor_name) = ?))"
      : "";
    const conflictParams: unknown[] = [appointment.clinic_id, id, newEndAt, newStartAt];
    if (doctor) conflictParams.push(appointment.doctor_id ?? null, doctorKey(doctor));
    const conflict = db
      .prepare(
        `SELECT COUNT(*) AS n FROM appointment
         WHERE clinic_id = ? AND id != ? AND status IN ('pending', 'confirmed')
           AND start_at < ? AND end_at > ? ${doctorClause}`,
      )
      .get(...conflictParams) as { n: number };
    if (conflict.n > 0) {
      throw new AppointmentConflictError(`slot ${newStartAt}–${newEndAt} overlaps an existing booking`);
    }
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE appointment SET start_at = ?, end_at = ?, status = 'confirmed', updated_at = ? WHERE id = ?`,
    ).run(newStartAt, newEndAt, now, id);

    cancelRemindersForAppointment(id, appointment.clinic_id);
    try {
      createRemindersForAppointment(id, newStartAt, clinic);
    } catch (e) {
      logger.error({ e, id }, "reschedule: failed to recreate reminders");
    }

    return { ...appointment, start_at: newStartAt, end_at: newEndAt, status: "confirmed", updated_at: now };
  };

  if (getDbInstance().inTransaction) return perform();
  return withImmediateTransaction(perform);
}
