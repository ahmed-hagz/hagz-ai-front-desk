/**
 * AuditLog db module (T020, US1) — immutable record of every real-world action (constitution II,
 * FR-007). `detail` is stored as JSON TEXT but returned parsed, so callers never touch raw
 * strings. Audit rows are **retained** — no code path deletes them (FR-016); a customer erasure
 * only sets `customer.erased_at`, and the audit's denormalized `phone` column survives so the
 * clinic keeps its record. The free-text conversation body is never stored here (FR-007/FR-016).
 */
import { randomUUID } from "node:crypto";
import { getDbInstance } from "../db.js";
import { ensureClinicId } from "./clinic.js";

export type AuditAction =
  | "booking"
  | "confirm"
  | "cancel"
  | "modify"
  | "escalate"
  | "erasure"
  | "no_show"
  | "attendance_update"
  | "call_next_patient"
  // Queue mode (2026-12-21): staff called the next turn in a clinic that runs on numbers.
  | "queue_call_next"
  // A patient warning that they are late is neither a decline nor an arrival, and the front desk
  // needs to see it on the appointment's own history (2026-12-13).
  | "late_notice";
// "system" is the engine acting with nobody in the loop — the overdue no-show sweep (2026-12-13).
export type AuditSource = "whatsapp" | "admin" | "scheduler" | "system";

export interface AuditLogInput {
  /** Optional stable id — generated when omitted. */
  id?: string;
  /**
   * The tenant key (constitution IX). Omitted → the single-clinic back-compat default
   * exposes ensureClinicId() — new multi-tenant callers MUST pass the resolved clinic.
   */
  clinic_id?: number;
  appointment_id?: string | null;
  /** Survives erasure — the clinic's retained link (FR-016). */
  phone?: string | null;
  action: AuditAction;
  event_source: AuditSource;
  /** Structured changed-fields detail; must NOT carry a conversation body. */
  detail: Record<string, unknown>;
}

export interface AuditLogEntry {
  id: string;
  clinic_id: number;
  appointment_id: string | null;
  phone: string | null;
  action: AuditAction;
  event_source: AuditSource;
  detail: Record<string, unknown>;
  at: string;
}

export interface ListAuditOptions {
  /**
   * The tenant key (constitution IX). MUST be passed by every multi-tenant caller — a
   * listing that omits it returns ALL clinics' rows (the guard footprint).
   */
  clinicId?: number;
  phone?: string;
  appointment_id?: string;
  action?: AuditAction;
}

export function writeAudit(input: AuditLogInput): AuditLogEntry {
  const db = getDbInstance();
  const now = new Date().toISOString();
  const row = {
    id: input.id ?? randomUUID(),
    clinic_id: input.clinic_id ?? ensureClinicId(),
    appointment_id: input.appointment_id ?? null,
    phone: input.phone ?? null,
    action: input.action,
    event_source: input.event_source,
    detail: JSON.stringify(input.detail),
    at: now,
  };
  db.prepare(
    `INSERT INTO audit_log (id, clinic_id, appointment_id, phone, action, event_source, detail, at)
     VALUES (@id, @clinic_id, @appointment_id, @phone, @action, @event_source, @detail, @at)`,
  ).run(row);
  return { ...row, detail: input.detail };
}

export function listAudit(opts: ListAuditOptions = {}): AuditLogEntry[] {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (opts.clinicId !== undefined) {
    clauses.push("clinic_id = ?");
    params.push(opts.clinicId);
  }
  if (opts.phone !== undefined) {
    clauses.push("phone = ?");
    params.push(opts.phone);
  }
  if (opts.appointment_id !== undefined) {
    clauses.push("appointment_id = ?");
    params.push(opts.appointment_id);
  }
  if (opts.action !== undefined) {
    clauses.push("action = ?");
    params.push(opts.action);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = getDbInstance()
    .prepare(`SELECT * FROM audit_log ${where} ORDER BY at`)
    .all(...params) as Array<Omit<AuditLogEntry, "detail"> & { detail: string }>;
  return rows.map((r) => ({ ...r, detail: JSON.parse(r.detail) as Record<string, unknown> }));
}