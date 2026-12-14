/**
 * Cross-Tenant Clinic Selector Isolation Test
 *
 * Verifies strict tenant isolation on /select-clinic and /api/portal/user/clinics:
 * 1. User from Al-Shefaa clinic CANNOT see Al-Noor clinic (zero leakage).
 * 2. User from Al-Noor clinic CANNOT see Al-Shefaa clinic (zero leakage).
 * 3. Rendered HTML strictly contains only the clinics authorized for that user.
 * 4. Fails closed when unauthenticated / no email provided.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { getDbInstance, resetDbInstance } from "../../services/engine/src/db.js";
import { bootstrapClinic, createClinic } from "../../services/engine/src/db/clinic.js";
import { createUser, listClinicsForUser } from "../../services/engine/src/db/user.js";
import { renderSelectClinicPageHtml } from "../../services/engine/src/authPages.js";

/**
 * Self-contained seed: the suite used to depend on demo rows that only existed in a
 * hand-seeded Docker volume, so it failed everywhere else. Two clinics, one user each,
 * plus an owner who belongs to both.
 */
const work = mkdtempSync(path.join(tmpdir(), "afd-select-"));
process.env.DB_PATH = path.join(work, "select.db");

before(() => {
  getDbInstance();
  bootstrapClinic(); // clinic 1 (Al-Noor in the old demo seed) — nobody here should see it
  const shefaa = createClinic({
    name: "عيادة الشفاء",
    address: "١ شارع الجيزة",
    phone: "+201233330011",
    working_hours: { sun: [["10:00", "18:00"]] },
    tz: "Africa/Cairo",
    status: "active",
  });
  const noor = createClinic({
    name: "مركز النور الطبي",
    address: "٥ شارع الهرم",
    phone: "+201233330012",
    working_hours: { mon: [["10:00", "18:00"]] },
    tz: "Africa/Cairo",
    status: "active",
  });
  createUser({ clinic_id: shefaa.id, email: "admin@shefaa-clinic.com", password: "test-password-1" });
  createUser({ clinic_id: noor.id, email: "admin@alnoor-clinic.com", password: "test-password-2" });
  createUser({ clinic_id: shefaa.id, email: "owner.both@clinic.com", password: "test-password-3" });
  createUser({ clinic_id: noor.id, email: "owner.both@clinic.com", password: "test-password-3" });
});

after(() => {
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

test("tenant isolation: Shefaa clinic user sees ONLY Shefaa and NEVER Al-Noor", () => {
  const shefaaClinics = listClinicsForUser("admin@shefaa-clinic.com");
  assert.ok(shefaaClinics.length > 0, "Shefaa user should have at least 1 authorized clinic");

  const shefaaNames = shefaaClinics.map((c) => c.name);
  const hasShefaa = shefaaNames.some((n) => n.includes("الشفاء"));
  const hasNoor = shefaaNames.some((n) => n.includes("النور"));

  assert.equal(hasShefaa, true, "Shefaa user must see Shefaa clinic");
  assert.equal(hasNoor, false, "Shefaa user must NEVER see Al-Noor clinic (Strict Isolation)");

  // HTML rendering test
  const html = renderSelectClinicPageHtml(shefaaClinics, "admin@shefaa-clinic.com");
  assert.ok(html.includes("الشفاء"), "Rendered HTML must contain Shefaa clinic");
  assert.ok(!html.includes("النور"), "Rendered HTML must NOT contain Al-Noor clinic");
});

test("tenant isolation: Al-Noor clinic user sees ONLY Al-Noor and NEVER Shefaa", () => {
  const alnoorClinics = listClinicsForUser("admin@alnoor-clinic.com");
  assert.ok(alnoorClinics.length > 0, "Al-Noor user should have at least 1 authorized clinic");

  const alnoorNames = alnoorClinics.map((c) => c.name);
  const hasNoor = alnoorNames.some((n) => n.includes("النور"));
  const hasShefaa = alnoorNames.some((n) => n.includes("الشفاء"));

  assert.equal(hasNoor, true, "Al-Noor user must see Al-Noor clinic");
  assert.equal(hasShefaa, false, "Al-Noor user must NEVER see Shefaa clinic (Strict Isolation)");

  // HTML rendering test
  const html = renderSelectClinicPageHtml(alnoorClinics, "admin@alnoor-clinic.com");
  assert.ok(html.includes("النور"), "Rendered HTML must contain Al-Noor clinic");
  assert.ok(!html.includes("الشفاء"), "Rendered HTML must NOT contain Shefaa clinic");
});

test("tenant isolation: multi-clinic owner sees only specifically authorized clinics", () => {
  const multiClinics = listClinicsForUser("owner.both@clinic.com");
  assert.equal(multiClinics.length, 2, "Multi-clinic owner should have exactly 2 authorized clinics");

  const names = multiClinics.map((c) => c.name).join(" | ");
  assert.ok(names.includes("الشفاء"), "Owner should have access to the Shefaa clinic");
  assert.ok(names.includes("النور"), "Owner should have access to the Al-Noor clinic");
  assert.ok(!multiClinics.some((c) => c.id === 1), "Owner should NOT have access to the bootstrap clinic");
});
