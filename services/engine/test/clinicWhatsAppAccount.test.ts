/**
 * ClinicWhatsAppAccount tests (T014, constitution IX FR-003/FR-010) — the SOLE inbound
 * resolver.
 *
 * A WABA / Meta Phone Number ID or the receiving `to_number` maps to exactly one clinic;
 * the patient's `from_number` must NEVER select a clinic. `phone_number_id` and
 * `to_number` are unique platform-wide, so a number can never serve two clinics
 * (duplicate link → NumberConflictError → 409 at the API layer).
 *
 * Runs inside the Docker container (better-sqlite3 native bindings, research.md R11).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { resetDbInstance } from "../src/db.js";
import { bootstrapClinic, createClinic } from "../src/db/clinic.js";
import {
  linkWhatsAppAccount,
  listWhatsAppAccounts,
  unlinkWhatsAppAccount,
  resolveClinicByToNumber,
  resolveClinicByPhoneNumberId,
  NumberConflictError,
} from "../src/db/clinicWhatsAppAccount.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-waba-"));
process.env.DB_PATH = path.join(work, "test.db");

after(() => {
  resetDbInstance(); // release the handle (AGENTS.md "DB Handles in Tests")
  rmSync(work, { recursive: true, force: true });
});

// Each test seeds its own A/B pair, but they share one temp DB — so every seed must use
// UNIQUE numbers, otherwise the 2nd seed's link hits NumberConflictError (which is exactly
// what FR-010 is supposed to throw for genuine duplicates, not for repeated seeding).
let seedVariant = 0;
function seedTwoClinics() {
  seedVariant += 1;
  const tag = seedVariant;
  bootstrapClinic(); // id 1 (back-compat row)
  const a = createClinic({
    name: "عيادة الأمل",
    address: "١ شارع النيل",
    phone: "+201233330001",
    working_hours: { sat: [["10:00", "14:00"]] },
    tz: "Africa/Cairo",
  });
  const b = createClinic({
    name: "عيادة الرؤية",
    address: "٥ شارع الهرم",
    phone: "+201233330002",
    working_hours: { sun: [["17:00", "21:00"]] },
    tz: "Africa/Cairo",
  });
  const acctA = linkWhatsAppAccount({
    clinic_id: a.id,
    waba_account_id: `waba-a-${tag}`,
    phone_number_id: `pnid-a-${tag}`,
    to_number: `+1555${1000 + tag}`,
  });
  const acctB = linkWhatsAppAccount({
    clinic_id: b.id,
    waba_account_id: `waba-b-${tag}`,
    phone_number_id: `pnid-b-${tag}`,
    to_number: `+15552${1000 + tag}`,
  });
  return { a, b, acctA, acctB };
}

test("a linked number resolves to exactly its own clinic (A/B isolation, FR-003)", () => {
  const { a, b, acctA, acctB } = seedTwoClinics();

  const byToA = resolveClinicByToNumber(acctA.to_number);
  assert.equal(byToA!.id, a.id, "to_number A → clinic A");
  const byToB = resolveClinicByToNumber(acctB.to_number);
  assert.equal(byToB!.id, b.id, "to_number B → clinic B");

  const byPnidA = resolveClinicByPhoneNumberId(acctA.phone_number_id);
  assert.equal(byPnidA!.id, a.id, "phone_number_id A → clinic A");
  const byPnidB = resolveClinicByPhoneNumberId(acctB.phone_number_id);
  assert.equal(byPnidB!.id, b.id, "phone_number_id B → clinic B");

  // Unknown / unrelated numbers resolve to null — never a wrong clinic.
  assert.equal(resolveClinicByToNumber("+15559999999"), null);
  assert.equal(resolveClinicByPhoneNumberId("pnid-unknown"), null);
});

test("from_number is never consulted — only the receiving number (FR-003)", () => {
  const { a, acctA } = seedTwoClinics();
  // A patient's from_number (or any number not linked to a clinic) must never resolve —
  // there is literally no resolver keyed on it. Only to_number / phone_number_id select.
  assert.equal(resolveClinicByToNumber("+15559998877"), null, "an unknown from_number never resolves");
  assert.equal(resolveClinicByPhoneNumberId("pnid-from-patient"), null, "no pnid for a patient number");
  // The receiving number still resolves to its clinic.
  assert.equal(resolveClinicByToNumber(acctA.to_number)!.id, a.id, "to_number still resolves");
});

test("linking a number already mapped to any clinic throws NumberConflictError (FR-010)", () => {
  const { acctA, acctB } = seedTwoClinics();

  assert.throws(
    () =>
      linkWhatsAppAccount({
        clinic_id: 1,
        phone_number_id: acctA.phone_number_id,
        to_number: "+15559990000",
      }),
    NumberConflictError,
    "phone_number_id already linked → conflict",
  );

  assert.throws(
    () =>
      linkWhatsAppAccount({
        clinic_id: 1,
        phone_number_id: "pnid-new",
        to_number: acctB.to_number,
      }),
    NumberConflictError,
    "to_number already linked → conflict",
  );
});

test("listWhatsAppAccounts is scoped per clinic and unlink revokes the number (soft)", () => {
  const { a, b, acctA } = seedTwoClinics();

  const aList = listWhatsAppAccounts(a.id);
  assert.equal(aList.length, 1, "clinic A sees only its own link");
  assert.equal(aList[0].id, acctA.id);

  const bList = listWhatsAppAccounts(b.id);
  assert.equal(bList.length, 1, "clinic B sees only its own link");
  assert.notEqual(bList[0].to_number, aList[0].to_number, "no cross-clinic leak");

  // Soft revoke: row stays (audit trail), but no longer resolves.
  assert.equal(unlinkWhatsAppAccount(acctA.id), true, "unlink reports a change");
  assert.equal(resolveClinicByToNumber(aList[0].to_number), null, "revoked number no longer resolves");
  const after = listWhatsAppAccounts(a.id);
  assert.equal(after[0].status, "revoked", "row retained with revoked status");
});

test("a fresh re-link of a revoked number is allowed", () => {
  const { a, acctA } = seedTwoClinics();
  assert.equal(unlinkWhatsAppAccount(acctA.id), true, "unlink revoked the account");

  const relinked = linkWhatsAppAccount({
    clinic_id: a.id,
    waba_account_id: acctA.waba_account_id,
    phone_number_id: acctA.phone_number_id,
    to_number: acctA.to_number,
  });
  assert.equal(relinked.status, "active", "re-link did not throw — released number is reusable");
  assert.equal(relinked.id, acctA.id, "same row re-activated (no ghost duplicate row)");
  assert.equal(
    resolveClinicByPhoneNumberId(acctA.phone_number_id)!.id,
    a.id,
    "re-linked number resolves again",
  );
});
