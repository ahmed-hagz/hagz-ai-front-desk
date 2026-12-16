/**
 * Patient isolation (T024, US1, FR-002) — the same physical person at clinic A and
 * clinic B is TWO separate records. The `(clinic_id, phone)` unique index is the
 * per-clinic profile boundary; lookups are scoped so A can never read B's patient.
 *
 * Runs inside the Docker container (better-sqlite3, research.md R11).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";

import { setupTenantDb } from "../../../tests/cross-tenant/harness.js";
import {
  upsertCustomer,
  getCustomerByPhone,
  getCustomerById,
} from "../src/db/customer.js";

const pair = setupTenantDb();
after(() => pair.cleanup());

test("the same person at A and B is two separate records (FR-002)", () => {
  const sharedPhone = "+201100000000";

  const atA = upsertCustomer({ phone: sharedPhone, name: "مريض أ" }, pair.clinicA.id);
  const atB = upsertCustomer({ phone: sharedPhone, name: "مريض ب" }, pair.clinicB.id);

  assert.notEqual(atA.id, atB.id, "distinct rows, not one shared record");
  assert.equal(atA.clinic_id, pair.clinicA.id, "A's record belongs to A");
  assert.equal(atB.clinic_id, pair.clinicB.id, "B's record belongs to B");

  // Scoped lookups never cross the boundary.
  const lookupA = getCustomerByPhone(sharedPhone, pair.clinicA.id);
  const lookupB = getCustomerByPhone(sharedPhone, pair.clinicB.id);
  assert.equal(lookupA!.id, atA.id, "A's lookup resolves A's record");
  assert.equal(lookupB!.id, atB.id, "B's lookup resolves B's record");
  assert.notEqual(lookupA!.id, lookupB!.id, "no cross-tenant collision");

  // Each record carries its own gathered name — no data bleed.
  assert.equal(getCustomerById(atA.id)!.name, "مريض أ");
  assert.equal(getCustomerById(atB.id)!.name, "مريض ب");
});

test("upserting again in A updates A's record only (per-clinic profile, FR-002)", () => {
  const sharedPhone = "+201100000001";

  const atA = upsertCustomer({ phone: sharedPhone, name: "قبل" }, pair.clinicA.id);
  const atB = upsertCustomer({ phone: sharedPhone, name: "قبل" }, pair.clinicB.id);

  // A patient updates their name with A — only A's row changes.
  const updatedA = upsertCustomer({ phone: sharedPhone, name: "بعد" }, pair.clinicA.id);
  assert.equal(updatedA.id, atA.id, "same A row, upserted in place");
  assert.equal(updatedA.name, "بعد", "A's name updated");
  assert.equal(getCustomerById(atB.id)!.name, "قبل", "B's row is untouched");
});