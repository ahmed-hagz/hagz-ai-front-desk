/**
 * T013 [US1] — audit log: `booking` row on confirm, no conversation body (FR-007, FR-016)
 *
 * Contract-first (fail-first): imports `../src/db/auditLog.js` (created at T020).
 * DB-backed -> runs in Docker/Linux VPS (research.md R11), not on the local box.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { writeAudit, listAudit } from "../src/db/auditLog.js";
import { upsertClinic } from "../src/db/clinic.js";
import { createAppointment } from "../src/db/appointment.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-audit-"));
process.env.DB_PATH = path.join(work, "test.db");

before(() => {
  getDbInstance(); // create schema
  // FK fixtures (schema runs with foreign_keys = ON): the audit rows below reference a real
  // clinic and real appointments (`appt-1`/`appt-2`) by id, so those rows must exist first.
  upsertClinic({
    name: "عيادة الاختبار",
    address: "شارع النيل",
    working_hours: {},
    slot_minutes: 20,
    tz: "Africa/Cairo",
  });
  createAppointment({
    id: "appt-1",
    phone: "01012345678",
    name: "محمود",
    start_at: "2026-08-08T10:00:00",
    end_at: "2026-08-08T10:20:00",
    status: "confirmed",
  });
  createAppointment({
    id: "appt-2",
    phone: "01099999999",
    name: "سارة",
    start_at: "2026-08-08T11:00:00",
    end_at: "2026-08-08T11:20:00",
    status: "confirmed",
  });
});

after(() => {
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

test("a `booking` audit row is written on confirm, with structured detail and NO conversation body", () => {
  const entry = writeAudit({
    appointment_id: "appt-1",
    phone: "01012345678",
    action: "booking",
    event_source: "whatsapp",
    detail: { slot: { start_at: "2026-08-08T10:00:00", end_at: "2026-08-08T10:20:00" }, status: "confirmed" },
  });

  assert.ok(entry.id, "audit row gets an id");
  assert.ok(entry.at, "audit row is timestamped");
  assert.equal(entry.action, "booking");
  assert.equal(entry.event_source, "whatsapp");

  // FR-007/FR-016: the audit holds structure, never the customer's free-text.
  const detail = entry.detail as Record<string, unknown>;
  assert.deepEqual(detail.slot, { start_at: "2026-08-08T10:00:00", end_at: "2026-08-08T10:20:00" });
  for (const forbidden of ["body", "text", "message", "content"]) {
    assert.equal(forbidden in detail, false, `detail must not carry a ${forbidden} conversation body`);
  }

  const rows = listAudit({ phone: "01012345678" });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, "booking");
});

test("audit rows survive a customer erasure — kept for the clinic's records (FR-016)", () => {
  writeAudit({ appointment_id: "appt-2", phone: "01099999999", action: "booking", event_source: "whatsapp", detail: { status: "confirmed" } });
  writeAudit({ appointment_id: null, phone: "01099999999", action: "erasure", event_source: "admin", detail: { reason: "طلب العميل" } });

  // After the erasure flow, the audit history for that phone is still readable.
  const history = listAudit({ phone: "01099999999" });
  assert.equal(history.length, 2);
  assert.deepEqual(history.map((r) => r.action).sort(), ["booking", "erasure"]);
});