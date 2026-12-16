/**
 * T-fix [US1] — clinic bootstrap: a fresh DB must boot with a real clinic so booking
 * works from the first message, never the "جاري التجهيز" fallback (product gap, 2026-08-09).
 *
 * Before this fix a fresh volume had no clinic row (ensureClinicId only runs on FK writes),
 * so getClinic() returned null and every message hit the clinic-not-set fallback. The
 * bootstrap seeds a real clinic on first boot and must never clobber an operator-configured
 * one.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { resetDbInstance } from "../src/db.js";
import {
  bootstrapClinic,
  getClinic,
  upsertClinic,
  createClinic,
  getClinicById,
  getClinicBySlug,
  setClinicStatus,
  updateClinic,
  ClinicSlugConflictError,
  type ClinicInput,
} from "../src/db/clinic.js";

// ── Isolated temp DB per run ─────────────────────────────────────────────────
const work = mkdtempSync(path.join(tmpdir(), "afd-clinic-"));
process.env.DB_PATH = path.join(work, "test.db");

after(() => {
  resetDbInstance(); // release the handle (AGENTS.md "DB Handles in Tests")
  rmSync(work, { recursive: true, force: true });
});

test("bootstrapClinic seeds a real clinic on an empty DB and is idempotent", () => {
  assert.equal(getClinic(), null, "precondition: fresh DB has no clinic row");

  const clinic = bootstrapClinic();
  assert.equal(clinic.name, "عيادة النور للتخصصات الطبية", "default name is real");
  assert.ok(clinic.slot_minutes > 0, "slot duration is set");
  assert.ok(Object.keys(clinic.working_hours).length > 0, "working hours are set");
  assert.equal(clinic.tz, "Africa/Cairo");
  assert.ok(clinic.phone, "a contact phone is set");

  // The realistic profile ships services/doctors/prices (plan Step 3).
  assert.ok(clinic.services.length > 0, "seeded profile lists services");
  assert.ok(clinic.doctors.length > 0, "seeded profile lists doctors");
  assert.ok(clinic.price_list.length > 0, "seeded profile lists prices");
  assert.ok(
    clinic.price_list.every((p) => typeof p.price === "number" && p.price > 0),
    "every price has a positive number",
  );

  // second call is a no-op (idempotent — same single row, unchanged name)
  const again = bootstrapClinic();
  assert.equal(again.id, clinic.id, "always the single clinic row");
  assert.equal(again.name, "عيادة النور للتخصصات الطبية", "does not re-seed a different clinic");
});

test("services/doctors/price_list survive a JSON round-trip through upsertClinic", () => {
  const clinic = upsertClinic({
    name: "عيادة شبرا",
    address: "شارع الحرية",
    phone: "+201111111111",
    working_hours: { sat: [["10:00", "14:00"]] },
    slot_minutes: 30,
    tz: "Africa/Cairo",
    services: [{ name: "كشف", description: "فحص عام" }],
    doctors: [{ name: "د. سامي", specialty: "باطنة" }],
    price_list: [{ service: "كشف", price: 300, currency: "EGP" }],
  });

  assert.deepEqual(clinic.services, [{ name: "كشف", description: "فحص عام" }]);
  // Every doctor now carries a stable id (2026-12-11) so an appointment can point at the person
  // rather than the spelling of their name. The stored fields still round-trip unchanged.
  const [{ id: doctorId, ...doctorFields }] = (clinic.doctors ?? []) as Array<Record<string, unknown>>;
  assert.equal(typeof doctorId, "string", "each doctor gets an id");
  assert.ok(String(doctorId).length > 0, "the doctor id is not empty");
  assert.deepEqual([doctorFields], [{ name: "د. سامي", specialty: "باطنة" }]);
  assert.deepEqual(clinic.price_list, [{ service: "كشف", price: 300, currency: "EGP" }]);
});

test("upsertClinic defaults new JSON columns to [] when omitted", () => {
  const clinic = upsertClinic({
    name: "عيادة المرج",
    address: "شارع النصر",
    phone: "+201222222222",
    working_hours: { sat: [["10:00", "14:00"]] },
    tz: "Africa/Cairo",
  });

  assert.deepEqual(clinic.services, [], "services defaults to []");
  assert.deepEqual(clinic.doctors, [], "doctors defaults to []");
  assert.deepEqual(clinic.price_list, [], "price_list defaults to []");
});

test("bootstrapClinic never overwrites an operator-configured clinic", () => {
  bootstrapClinic(); // ensure a row exists
  upsertClinic({
    name: "عيادة شبرا",
    address: "شارع الحرية",
    phone: "+201111111111",
    working_hours: { sat: [["10:00", "14:00"]] },
    slot_minutes: 30,
    tz: "Africa/Cairo",
  });

  const clinic = bootstrapClinic(); // must NOT revert to the default
  assert.equal(clinic.name, "عيادة شبرا");
  assert.equal(clinic.slot_minutes, 30);
  assert.equal(clinic.tz, "Africa/Cairo");
});

// ── Multi-tenant CRUD (T013, constitution IX FR-001) ──────────────────────────
// id (INTEGER PK) stays the internal clinic_id; slug is the unique public identity.
// Equal names are allowed (different slugs); an explicit duplicate slug is a conflict.

function clinicA(): ClinicInput {
  return {
    name: "عيادة الأمل",
    address: "١ شارع النيل",
    phone: "+201233330001",
    working_hours: { sat: [["10:00", "14:00"]] },
    tz: "Africa/Cairo",
  };
}

function clinicB(): ClinicInput {
  return {
    name: "عيادة الرؤية",
    address: "٥ شارع الهرم",
    phone: "+201233330002",
    working_hours: { sun: [["17:00", "21:00"]] },
    tz: "Africa/Cairo",
  };
}

test("createClinic creates distinct tenants with distinct ids and slugs, defaulting to pending", () => {
  const a = createClinic(clinicA());
  const b = createClinic(clinicB());

  assert.notEqual(a.id, b.id, "distinct internal ids");
  assert.ok(a.id > 1, "new clinic id is beyond the bootstrap row (id 1)");
  assert.equal(a.slug, "عيادة-الأمل", "slug derived from the Arabic name");
  assert.equal(b.slug, "عيادة-الرؤية", "distinct public slug");
  assert.equal(a.status, "pending", "new clinics default to pending (FR-011)");
  assert.equal(b.status, "pending");

  // The single-clinic back-compat row (id 1) is untouched.
  assert.equal(getClinic()!.id, 1, "getClinic() still resolves the bootstrap row");
});

test("getClinicById and getClinicBySlug round-trip a created tenant", () => {
  const a = createClinic(clinicA());

  const byId = getClinicById(a.id);
  assert.ok(byId, "resolved by internal id");
  assert.equal(byId!.name, "عيادة الأمل");

  const bySlug = getClinicBySlug(a.slug);
  assert.ok(bySlug, "resolved by public slug");
  assert.equal(bySlug!.id, a.id, "same tenant by either key");

  assert.equal(getClinicById(99999), null, "unknown id → null");
  assert.equal(getClinicBySlug("لا-يوجد"), null, "unknown slug → null");
});

test("equal public names get distinct slugs via auto-dedupe (FR-001)", () => {
  // Fresh isolated DB: the earlier tests in this file share one temp DB and already
  // created "عيادة الأمل" twice, which shifts the suffix on the shared file. The dedupe
  // algorithm is the unit under test — a clean volume pins the exact -2.
  const slugWork = mkdtempSync(path.join(tmpdir(), "afd-slug-"));
  const slugPath = path.join(slugWork, "slug.db");
  const prevDbPath = process.env.DB_PATH;

  try {
    process.env.DB_PATH = slugPath;
    resetDbInstance();
    const a = createClinic(clinicA());
    const b = createClinic(clinicA()); // same name → same base slug

    assert.equal(a.slug, "عيادة-الأمل", "first clinic keeps the base slug");
    assert.notEqual(a.id, b.id, "two tenants may share a name");
    assert.notEqual(a.slug, b.slug, "but never a slug");
    assert.equal(b.slug, "عيادة-الأمل-2", "second tenant gets the -2 suffix");
  } finally {
    process.env.DB_PATH = prevDbPath;
    resetDbInstance();
    rmSync(slugWork, { recursive: true, force: true });
  }
});

test("an explicit duplicate slug throws ClinicSlugConflictError", () => {
  createClinic({ ...clinicA(), slug: "al-amal" });
  assert.throws(
    () => createClinic({ ...clinicB(), slug: "al-amal" }),
    ClinicSlugConflictError,
    "explicit slug collision surfaces as a typed conflict (FR-001 → 409)",
  );
});

test("setClinicStatus transitions lifecycle and does not touch other tenants", () => {
  const a = createClinic(clinicA());
  const b = createClinic(clinicB());

  const suspended = setClinicStatus(a.id, "suspended");
  assert.equal(suspended!.status, "suspended", "A is suspended");
  assert.equal(getClinicById(a.id)!.status, "suspended", "suspension persisted");
  assert.equal(getClinicById(b.id)!.status, "pending", "B untouched");

  const reactivated = setClinicStatus(a.id, "active");
  assert.equal(reactivated!.status, "active", "reactivated");
  assert.equal(getClinicById(a.id)!.status, "active");
});

test("updateClinic does a partial scalar update (slug/plan) while keeping JSON columns", () => {
  const a = createClinic(clinicA());
  updateClinic(a.id, { plan: "pro", slug: "al-amal-pro" });

  const updated = getClinicById(a.id)!;
  assert.equal(updated.plan, "pro", "plan updated");
  assert.equal(updated.slug, "al-amal-pro", "slug updated");
  assert.deepEqual(updated.services, [], "JSON columns untouched");
  assert.equal(updated.tz, "Africa/Cairo", "other scalars untouched");
});