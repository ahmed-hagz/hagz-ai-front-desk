/**
 * Cross-tenant isolation harness (T019, constitution IX) — one temp DB with two clinics,
 * A and B, seeded through the real engine db modules. The isolation suite asserts zero
 * leakage between the two: every tenant-scoped read of A must never return B's rows and
 * vice-versa, and a clinic_id-less query must fail closed (FR-004).
 *
 * Uses the engine's own db singleton, so schema.sql + applyMigrations both run against a
 * fresh volume (exactly the QSA / production path). Runs inside the Docker container
 * (better-sqlite3 native bindings, research.md R11) via `npm run test:cross-tenant`.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { getDbInstance, resetDbInstance } from "../../services/engine/src/db.js";
import {
  bootstrapClinic,
  createClinic,
  type Clinic,
} from "../../services/engine/src/db/clinic.js";
import {
  upsertCustomer,
  getCustomerByPhone,
  type Customer,
} from "../../services/engine/src/db/customer.js";
import {
  createAppointment,
  listAppointments,
  type Appointment,
} from "../../services/engine/src/db/appointment.js";
import {
  writeAudit,
  listAudit,
  type AuditLogEntry,
} from "../../services/engine/src/db/auditLog.js";

export interface TenantPair {
  db: ReturnType<typeof getDbInstance>;
  clinicA: Clinic;
  clinicB: Clinic;
  /** Upsert a customer into a specific clinic (the tenant-stamped path). */
  customer(clinicId: number, phone: string, name: string): Customer;
  /** Book a confirmed appointment into a specific clinic. */
  appointment(clinicId: number, phone: string, name: string, startAt: string): Appointment;
  /** Write an audit entry into a specific clinic. */
  audit(clinicId: number, phone: string, action: "booking"): AuditLogEntry;
  /** Scoped reads — must never see the other clinic's rows. */
  appointmentsOf(clinicId: number): Appointment[];
  auditOf(clinicId: number): AuditLogEntry[];
  customersOf: typeof listCustomersByClinic;
  /** Close the DB handle and remove the temp dir (call in after()). */
  cleanup(): void;
}

/** Direct scoped read used by the harness' `customersOf` — no engine helper exists yet. */
function listCustomersByClinic(clinicId: number): Customer[] {
  return getDbInstance()
    .prepare("SELECT * FROM customer WHERE clinic_id = ? ORDER BY created_at")
    .all(clinicId) as Customer[];
}

/**
 * Build a fresh multi-tenant DB with clinics A and B. Call `cleanup()` in the test's
 * `after()` hook so the native test runner does not hang on an open handle.
 */
export function setupTenantDb(): TenantPair {
  const work = mkdtempSync(path.join(tmpdir(), "afd-tenant-"));
  process.env.DB_PATH = path.join(work, "tenant.db");

  // Fresh volume: getDbInstance() runs applySchema (full schema.sql) + applyMigrations.
  const db = getDbInstance();
  bootstrapClinic(); // id 1 (back-compat row, kept for the single-clinic path)

  const clinicA = createClinic({
    name: "عيادة الأمل",
    address: "١ شارع النيل",
    phone: "+201233330001",
    working_hours: { sat: [["10:00", "14:00"]] },
    tz: "Africa/Cairo",
  });
  const clinicB = createClinic({
    name: "عيادة الرؤية",
    address: "٥ شارع الهرم",
    phone: "+201233330002",
    working_hours: { sun: [["17:00", "21:00"]] },
    tz: "Africa/Cairo",
  });

  return {
    db,
    clinicA,
    clinicB,
    customer: (clinicId, phone, name) => upsertCustomer({ phone, name }, clinicId),
    appointment: (clinicId, phone, name, startAt) =>
      createAppointment({
        clinic_id: clinicId,
        phone,
        name,
        start_at: startAt,
        end_at: new Date(new Date(startAt).getTime() + 20 * 60 * 1000).toISOString(),
        status: "confirmed",
        source: "whatsapp",
      }),
    audit: (clinicId, phone, action) =>
      writeAudit({
        clinic_id: clinicId,
        appointment_id: null,
        phone,
        action,
        event_source: "whatsapp",
        detail: { seeded: true },
      }),
    appointmentsOf: (clinicId) => listAppointments({ clinicId }),
    auditOf: (clinicId) => listAudit({ clinicId }),
    customersOf: listCustomersByClinic,
    cleanup: () => {
      resetDbInstance();
      rmSync(work, { recursive: true, force: true });
    },
  };
}