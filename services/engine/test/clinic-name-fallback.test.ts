import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { resetDbInstance } from "../src/db.js";
import {
  createClinic,
  getClinicById,
  updateClinic,
  type Clinic,
} from "../src/db/clinic.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-clinic-name-"));
process.env.DB_PATH = path.join(work, "test.db");

after(() => {
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

function getDisplayName(clinic: Clinic, isAr: boolean): string {
  return isAr ? clinic.name : (clinic.name_en || clinic.name);
}

test("clinic display name uses name_en when present in English mode", () => {
  const clinic = createClinic({
    name: "عيادة الشفاء التخصصية",
    name_en: "Al-Shifa Specialized Clinic",
    phone: "+201000000001",
    address: "القاهرة",
    working_hours: { sat: [["10:00", "14:00"]] },
    tz: "Africa/Cairo",
  });

  assert.equal(clinic.name, "عيادة الشفاء التخصصية");
  assert.equal(clinic.name_en, "Al-Shifa Specialized Clinic");

  const fetched = getClinicById(clinic.id);
  assert.ok(fetched);
  assert.equal(fetched.name_en, "Al-Shifa Specialized Clinic");

  assert.equal(getDisplayName(fetched, true), "عيادة الشفاء التخصصية");
  assert.equal(getDisplayName(fetched, false), "Al-Shifa Specialized Clinic");
});

test("clinic display name falls back to name when name_en is empty or null in English mode", () => {
  const clinic = createClinic({
    name: "عيادة الأمل",
    phone: "+201000000002",
    address: "الجيزة",
    working_hours: { sat: [["10:00", "14:00"]] },
    tz: "Africa/Cairo",
  });

  assert.equal(clinic.name, "عيادة الأمل");
  assert.equal(clinic.name_en, null);

  const fetched = getClinicById(clinic.id);
  assert.ok(fetched);
  assert.equal(fetched.name_en, null);

  // In Arabic, returns name
  assert.equal(getDisplayName(fetched, true), "عيادة الأمل");
  // In English, fallback to name because name_en is absent
  assert.equal(getDisplayName(fetched, false), "عيادة الأمل");
});

test("updateClinic updates name_en successfully", () => {
  const clinic = createClinic({
    name: "عيادة السلام",
    phone: "+201000000003",
    address: "الإسكندرية",
    working_hours: { sat: [["10:00", "14:00"]] },
    tz: "Africa/Cairo",
  });

  assert.equal(clinic.name_en, null);

  updateClinic(clinic.id, { name_en: "Al-Salam Clinic" });

  const updated = getClinicById(clinic.id);
  assert.ok(updated);
  assert.equal(updated.name_en, "Al-Salam Clinic");
  assert.equal(getDisplayName(updated, false), "Al-Salam Clinic");
});
