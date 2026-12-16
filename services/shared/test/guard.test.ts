/**
 * Tenant guard tests (T010, constitution IX FR-004) — the fail-closed data-layer
 * backstop. Pure module (no DB), so this suite runs on any box — including this
 * Windows worktree — unlike the better-sqlite3 suites (R11).
 *
 * Two behaviors under test:
 * - `requiresClinicId(sql)` throws when a tenant table is referenced without a
 *   `clinic_id` token, and is a no-op for scoped or non-tenant SQL.
 * - `assertTenantBackedRow(table, row)` throws on missing/null/empty clinic_id and
 *   passes on a usable one.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { requiresClinicId, assertTenantBackedRow, TenantGuardError } from "../src/db/guard.js";

test("requiresClinicId throws when a tenant table has no clinic_id condition", () => {
  assert.throws(
    () => requiresClinicId("SELECT * FROM customer WHERE phone = ?"),
    TenantGuardError,
    "customer without clinic_id is a cross-tenant leak",
  );
  assert.throws(
    () => requiresClinicId("DELETE FROM appointment WHERE status = 'cancelled'"),
    TenantGuardError,
    "DELETE without clinic_id is a cross-tenant wipe",
  );
  assert.throws(
    () => requiresClinicId("SELECT * FROM reminder r JOIN appointment a ON a.id = r.appointment_id"),
    TenantGuardError,
    "join touching a tenant table still needs clinic_id",
  );
});

test("requiresClinicId accepts SQL that carries clinic_id", () => {
  // The token may appear as a predicate, a column list, or a parameter — any is fine.
  assert.doesNotThrow(() =>
    requiresClinicId("SELECT * FROM customer WHERE clinic_id = ? AND phone = ?"),
  );
  assert.doesNotThrow(() =>
    requiresClinicId("SELECT clinic_id, count(*) FROM appointment GROUP BY clinic_id"),
  );
  assert.doesNotThrow(() =>
    requiresClinicId(
      "SELECT r.* FROM reminder r JOIN appointment a ON a.id = r.appointment_id WHERE r.clinic_id = ?",
    ),
  );
});

test("requiresClinicId is case-insensitive for both the table and the token", () => {
  assert.throws(
    () => requiresClinicId("select * from Customer where phone = ?"),
    TenantGuardError,
  );
  assert.doesNotThrow(() => requiresClinicId("SELECT * FROM CUSTOMER WHERE CLINIC_ID = 3"));
});

test("requiresClinicId is a no-op for non-tenant SQL", () => {
  // The clinic root itself, migrations, and health checks are exempt.
  assert.doesNotThrow(() => requiresClinicId("SELECT * FROM clinic WHERE slug = ?"));
  assert.doesNotThrow(() => requiresClinicId("PRAGMA table_info(reminder)"));
  assert.doesNotThrow(() => requiresClinicId("SELECT 1"));
});

test("assertTenantBackedRow rejects rows without a usable clinic_id", () => {
  for (const bad of [
    {},
    { clinic_id: undefined },
    { clinic_id: null },
    { clinic_id: "" },
    { phone: "+201000000000" },
  ] as Record<string, unknown>[]) {
    assert.throws(
      () => assertTenantBackedRow("customer", bad),
      TenantGuardError,
      `row ${JSON.stringify(bad)} must be rejected`,
    );
  }
});

test("assertTenantBackedRow accepts a row stamped with clinic_id", () => {
  assert.doesNotThrow(() => assertTenantBackedRow("customer", { clinic_id: 1, phone: "+2010" }));
  assert.doesNotThrow(() => assertTenantBackedRow("appointment", { clinic_id: 7, id: "x" }));
});

test("assertTenantBackedRow validates any tenant table name", () => {
  // All 13 tenant tables must be guarded, not just customer/appointment.
  const tables = [
    "appointment",
    "audit_log",
    "conversation_state",
    "customer",
    "knowledge_base",
    "message",
    "media_file",
    "reminder",
    "subscription",
    "user",
    "vector_embedding",
    "job",
    "clinic_whatsapp_account",
  ];
  for (const t of tables) {
    assert.throws(
      () => assertTenantBackedRow(t as never, { name: "x" }),
      TenantGuardError,
      `${t} row without clinic_id is rejected`,
    );
    assert.doesNotThrow(() =>
      assertTenantBackedRow(t as never, { clinic_id: 1, name: "x" }),
    );
  }
});
