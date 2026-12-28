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
export function writeAudit(input) {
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
    db.prepare(`INSERT INTO audit_log (id, clinic_id, appointment_id, phone, action, event_source, detail, at)
     VALUES (@id, @clinic_id, @appointment_id, @phone, @action, @event_source, @detail, @at)`).run(row);
    return { ...row, detail: input.detail };
}
export function listAudit(opts = {}) {
    const clauses = [];
    const params = [];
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
        .all(...params);
    return rows.map((r) => ({ ...r, detail: JSON.parse(r.detail) }));
}
