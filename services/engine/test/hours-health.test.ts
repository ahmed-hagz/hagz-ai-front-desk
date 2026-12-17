/**
 * A broken hours window written straight into the database is named at boot (2026-12-10).
 *
 * The portal endpoint refuses a closing time at or before the opening time, but a seed, a
 * migration or a support fix writes the row directly. `usableIntervals` drops such a window
 * without a word, so the day simply has no slots — that is how the Ramadan overnight shift
 * (20:00→01:00) went live as a silent empty evening. The boot check must name the clinic and
 * the day, and must stay quiet about hours that are fine.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { createClinic } from "../src/db/clinic.js";
import { checkClinicHoursAtBoot, findBrokenHours } from "../src/hoursHealth.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-hours-health-"));
process.env.DB_PATH = path.join(work, "hours.db");

before(() => {
  getDbInstance();
});

after(() => {
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

test("a clinic seeded with an overnight window is named at boot, day and all", () => {
  // Written the way a seed/migration would: straight to the row, no portal validation.
  createClinic({
    name: "عيادة السهرة",
    address: "شارع ١٢",
    phone: "+201000009999",
    slug: "overnight-clinic",
    working_hours: {
      sat: [["10:00", "16:00"], ["20:00", "01:00"]],
      sun: [["20:00", "01:00"]],
    },
  } as any);

  const found = findBrokenHours([
    {
      id: 1,
      name: "عيادة السهرة",
      working_hours: { sat: [["10:00", "16:00"], ["20:00", "01:00"]] },
    } as any,
  ]);
  assert.equal(found.length, 1);
  assert.equal(found[0].day, "sat");
  assert.deepEqual(found[0].window, ["20:00", "01:00"]);
  assert.equal(found[0].reason, "closes-before-opens");

  const warnings: Array<{ obj: Record<string, unknown>; msg: string }> = [];
  const broken = checkClinicHoursAtBoot((obj, msg) => warnings.push({ obj, msg }));

  // The seeded clinic has two bad windows (sat and sun), so two warnings, both naming it.
  assert.equal(broken.length, 2);
  assert.equal(warnings.length, 2);
  const days = warnings.map((w) => w.obj.day).sort();
  assert.deepEqual(days, ["sat", "sun"]);
  for (const w of warnings) {
    assert.equal(w.obj.clinic, "عيادة السهرة");
    assert.match(w.msg, /عيادة السهرة/);
    assert.match(w.msg, /produces no slots/);
  }
  assert.ok(warnings.some((w) => w.msg.includes("sat")));
});

test("normal hours and a same-time zero-length window are told apart", () => {
  // Also seeded straight into the row, so the boot pass (which reads the DB) sees it.
  createClinic({
    name: "عيادة الصبح",
    address: "شارع ٣",
    phone: "+201000008888",
    slug: "morning-clinic",
    working_hours: { sun: [["09:00", "14:00"], ["17:00", "21:00"]], mon: [["09:00", "09:00"]], tue: [["09:00", "14:00"]] },
  } as any);

  const clinic = {
    id: 2,
    name: "عيادة الصبح",
    working_hours: {
      sun: [["09:00", "14:00"], ["17:00", "21:00"]],
      mon: [["09:00", "09:00"]],
      tue: [["09:00", "14:00"]],
    },
  } as any;

  const found = findBrokenHours([clinic]);
  // Only the zero-length Monday window is broken; the normal ones must not be flagged.
  assert.equal(found.length, 1);
  assert.equal(found[0].day, "mon");
  assert.equal(found[0].reason, "closes-before-opens");

  const warnings: string[] = [];
  checkClinicHoursAtBoot((_obj, msg) => warnings.push(msg));
  // The seeded overnight clinic from the previous test is still in this DB, plus this one.
  assert.ok(warnings.some((m) => m.includes("عيادة الصبح") && m.includes("mon")));
  assert.ok(!warnings.some((m) => m.includes("عيادة الصبح") && m.includes("sun")));
  assert.ok(!warnings.some((m) => m.includes("عيادة الصبح") && m.includes("tue")));
});

test("a doctor's own broken override is named, both shapes, and a healthy one is not", () => {
  // A doctor's hours are intersected with the clinic's, so a broken override silently drops
  // that doctor's evening while the clinic's own hours look perfectly fine.
  createClinic({
    name: "عيادة الأطباء",
    address: "شارع ٩",
    phone: "+201000006666",
    slug: "doctors-clinic",
    working_hours: { sat: [["10:00", "16:00"]], sun: [["10:00", "16:00"]] },
    doctors: [
      // Portal shape: one pair of times for every open day, and it closes before it opens.
      { name: "د. سهر", specialty: "أسنان", working_hours: [["18:00", "02:00"]] },
      // Map shape: a specific day, healthy.
      { name: "د. نهار", specialty: "أسنان", working_hours: { sat: [["10:00", "14:00"]] } },
    ],
  } as any);

  const warnings: Array<{ obj: Record<string, unknown>; msg: string }> = [];
  checkClinicHoursAtBoot((obj, msg) => warnings.push({ obj, msg }));

  const doctorWarnings = warnings.filter((w) => w.obj.doctor === "د. سهر");
  assert.equal(doctorWarnings.length, 1, "one warning for the doctor's single bad window");
  assert.equal(doctorWarnings[0].obj.clinic, "عيادة الأطباء");
  assert.equal(doctorWarnings[0].obj.day, null, "an all-days override has no single day");
  assert.deepEqual(doctorWarnings[0].obj.window, ["18:00", "02:00"]);
  assert.match(doctorWarnings[0].msg, /doctor د\. سهر/);
  assert.match(doctorWarnings[0].msg, /every open day/);

  assert.ok(
    !warnings.some((w) => w.obj.doctor === "د. نهار"),
    "a doctor whose hours are fine is not flagged",
  );
  assert.ok(
    !warnings.some((w) => w.obj.clinic === "عيادة الأطباء" && !w.obj.doctor),
    "the clinic's own healthy hours are not flagged either",
  );
});
