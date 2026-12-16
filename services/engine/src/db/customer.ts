/**
 * Customer db module (T017, US1) — phone is the stable lookup identity, unique per clinic
 * (FR-010). `erased_at` marks right-to-erasure (FR-018): the row is NOT deleted — `Appointment`
 * and `AuditLog` keep the denormalized phone for the clinic's records — but a set `erased_at`
 * makes the record inert to the booking flow. A customer returning after erasure is revived
 * (erased_at cleared) by the next `upsertCustomer`.
 */
import { randomUUID } from "node:crypto";
import { getDbInstance } from "../db.js";
import { phoneIdForms } from "../phoneIds.js";
import { ensureClinicId } from "./clinic.js";

export interface Customer {
  id: string;
  clinic_id: number;
  phone: string;
  name: string | null;
  language: string;
  created_at: string;
  last_activity_at: string;
  erased_at: string | null;
}

export interface CustomerUpsert {
  phone: string;
  name?: string | null;
  language?: string;
}

export function getCustomerById(id: string): Customer | null {
  const row = getDbInstance().prepare("SELECT * FROM customer WHERE id = ?").get(id) as
    | Customer
    | undefined;
  return row ?? null;
}

export function getCustomerByPhone(phone: string, clinicId = ensureClinicId()): Customer | null {
  return getCustomerAnyForm(phone, clinicId);
}

/**
 * The patient's record, whichever id form it was written under (2026-12-11).
 *
 * The gateway writes bare digits on the Cloud API transport and `@c.us` on whatsapp-web.js, and a
 * hidden number arrives as `@lid`. An exact-match read returned null for the other form, so the
 * patient page showed no name, no bookings and no conversation for a patient the clinic had been
 * talking to all day.
 */
export function getCustomerAnyForm(phone: string, clinicId = ensureClinicId()): Customer | null {
  const ids = phoneIdForms(phone);
  if (ids.length === 0) return null;
  const placeholders = ids.map(() => "?").join(", ");
  const row = getDbInstance()
    .prepare(
      `SELECT * FROM customer WHERE clinic_id = ? AND phone IN (${placeholders})
       ORDER BY CASE WHEN phone = ? THEN 0 ELSE 1 END
       LIMIT 1`,
    )
    .get(clinicId, ...ids, phone) as Customer | undefined;
  return row ?? null;
}

/**
 * Create or update the customer for a phone (unique per clinic). Bumps `last_activity_at`;
 * revives an erased record. Returns the current row.
 */
export function upsertCustomer(input: CustomerUpsert, clinicId = ensureClinicId()): Customer {
  const db = getDbInstance();
  const now = new Date().toISOString();

  const existing = getCustomerByPhone(input.phone, clinicId);
  if (existing) {
    db.prepare(
      "UPDATE customer SET name = COALESCE(?, name), language = COALESCE(?, language), last_activity_at = ? WHERE id = ?"
    ).run(input.name ?? null, input.language ?? null, now, existing.id);
    if (existing.erased_at) {
      db.prepare("UPDATE customer SET erased_at = NULL WHERE id = ?").run(existing.id);
    }
    return getCustomerById(existing.id)!;
  }

  const row: Customer = {
    id: randomUUID(),
    clinic_id: clinicId,
    phone: input.phone,
    name: input.name ?? null,
    language: input.language ?? "ar",
    created_at: now,
    last_activity_at: now,
    erased_at: null,
  };
  db.prepare(
    `INSERT INTO customer (id, clinic_id, phone, name, language, created_at, last_activity_at, erased_at)
     VALUES (@id, @clinic_id, @phone, @name, @language, @created_at, @last_activity_at, @erased_at)`,
  ).run(row);
  return row;
}

/** Refresh `last_activity_at` without changing any other field. */
export function touchCustomer(id: string): void {
  getDbInstance()
    .prepare("UPDATE customer SET last_activity_at = ? WHERE id = ?")
    .run(new Date().toISOString(), id);
}

/**
 * Right-to-erasure (FR-018): keep the row and its audit trail, mark it erased. Returns true if a
 * live record was actually marked (false when none / already erased).
 */
export function markCustomerErased(phone: string, clinicId = ensureClinicId()): boolean {
  const info = getDbInstance()
    .prepare("UPDATE customer SET erased_at = ? WHERE clinic_id = ? AND phone = ? AND erased_at IS NULL")
    .run(new Date().toISOString(), clinicId, phone);
  return info.changes > 0;
}