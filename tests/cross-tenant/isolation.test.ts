/**
 * Cross-tenant isolation suite (T020, constitution IX) — Definition of Done for the
 * multi-tenant move: **zero leakage between clinic A and clinic B**, plus the fail-closed
 * guard (FR-004) and the DB-level FK guarantee. Every read of a tenant table is scoped by
 * `clinic_id`; a query that forgets it is a cross-tenant leak and must be rejected.
 *
 * Runs inside the Docker container (better-sqlite3 native bindings, research.md R11) via
 * `npm run test:cross-tenant` at the repo root.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";

import { setupTenantDb } from "./harness.js";
import {
  requiresClinicId,
  assertTenantBackedRow,
  TenantGuardError,
} from "../../services/shared/src/db/guard.js";
import { getCustomerByPhone, upsertCustomer } from "../../services/engine/src/db/customer.js";

const pair = setupTenantDb();

after(() => pair.cleanup());

test("guard fails closed on a clinic_id-less tenant query (FR-004)", () => {
  assert.throws(
    () => requiresClinicId("SELECT * FROM customer WHERE phone = ?"),
    TenantGuardError,
    "customer SELECT without clinic_id is rejected",
  );
  assert.throws(
    () => requiresClinicId("SELECT * FROM appointment WHERE status = 'confirmed'"),
    TenantGuardError,
    "appointment SELECT without clinic_id is rejected",
  );
  assert.throws(
    () => requiresClinicId("DELETE FROM audit_log WHERE at < ?"),
    TenantGuardError,
    "cross-tenant DELETE is rejected",
  );

  // A scoped variant passes — this is the shape every repository must produce.
  assert.doesNotThrow(() => requiresClinicId("SELECT * FROM customer WHERE clinic_id = ?"));
});

test("assertTenantBackedRow rejects an unstamped write and accepts a stamped one", () => {
  assert.throws(
    () => assertTenantBackedRow("customer", { phone: "+201000000000" }),
    TenantGuardError,
  );
  assert.doesNotThrow(() => assertTenantBackedRow("appointment", { clinic_id: pair.clinicA.id }));
});

test("zero leakage: the same phone in two clinics resolves only inside each clinic", () => {
  const sharedPhone = "+201000000000";
  // Same phone, same name, two different clinics — legal, because uniqueness is
  // (clinic_id, phone) in the schema.
  const cA = pair.customer(pair.clinicA.id, sharedPhone, "مريض أ");
  const cB = pair.customer(pair.clinicB.id, sharedPhone, "مريض ب");

  assert.equal(cA.clinic_id, pair.clinicA.id, "A's customer belongs to A");
  assert.equal(cB.clinic_id, pair.clinicB.id, "B's customer belongs to B");

  const lookedUpA = getCustomerByPhone(sharedPhone, pair.clinicA.id);
  const lookedUpB = getCustomerByPhone(sharedPhone, pair.clinicB.id);
  assert.equal(lookedUpA!.id, cA.id, "A's lookup returns A's row");
  assert.equal(lookedUpB!.id, cB.id, "B's lookup returns B's row");
  assert.notEqual(lookedUpA!.id, lookedUpB!.id, "no collision between tenants");

  // Omitting the default resolves against the bootstrap clinic — never a surprise tenant.
  const defaultScope = getCustomerByPhone(sharedPhone);
  assert.equal(defaultScope, null, "clinic-1 has no such customer — no cross-tenant read");
});

test("zero leakage: appointments are visible only to their own clinic", () => {
  pair.appointment(pair.clinicA.id, "+201111111111", "أ", "2026-08-15T09:00:00.000Z");
  pair.appointment(pair.clinicA.id, "+201111111112", "ب", "2026-08-16T09:00:00.000Z");
  pair.appointment(pair.clinicB.id, "+202222222222", "ج", "2026-08-15T09:00:00.000Z");

  const aSlots = pair.appointmentsOf(pair.clinicA.id);
  const bSlots = pair.appointmentsOf(pair.clinicB.id);

  assert.equal(aSlots.length, 2, "clinic A sees exactly its 2 bookings");
  assert.equal(bSlots.length, 1, "clinic B sees exactly its 1 booking");
  assert.ok(
    aSlots.every((s) => s.clinic_id === pair.clinicA.id),
    "every A booking is A-owned",
  );
  assert.ok(
    bSlots.every((s) => s.clinic_id === pair.clinicB.id),
    "every B booking is B-owned",
  );
  const aPhones = aSlots.map((s) => s.phone).sort();
  assert.deepEqual(aPhones, ["+201111111111", "+201111111112"], "no B phone leaks into A");
});

test("zero leakage: audit trail stays scoped per clinic", () => {
  pair.audit(pair.clinicA.id, "+201111111111", "booking");
  pair.audit(pair.clinicB.id, "+202222222222", "booking");

  const aTrail = pair.auditOf(pair.clinicA.id);
  const bTrail = pair.auditOf(pair.clinicB.id);

  assert.equal(aTrail.length, 1, "clinic A sees only its own audit rows");
  assert.equal(aTrail[0].phone, "+201111111111", "A's trail carries A's phone");
  assert.equal(bTrail[0].phone, "+202222222222", "B's trail carries B's phone");
});

test("the DB hard-guarantee: a row stamped with a nonexistent clinic_id is rejected by FK", () => {
  assert.throws(
    () => upsertCustomer({ phone: "+201333333333" }, 99999),
    /FOREIGN KEY|constraint/i,
    "FK ON rejects a customer whose clinic_id does not exist",
  );
});