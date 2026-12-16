/**
 * Ramadan-style hours that run past midnight (2026-12-10).
 *
 * Egyptian clinics keep 10:00-16:00 and 20:00-01:00 in Ramadan. This prints what the engine can
 * actually book for such a clinic, so the answer is evidence rather than an assumption.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DB_PATH = path.join(mkdtempSync(path.join(tmpdir(), "ovn-")), "db.sqlite");
const { getDbInstance } = await import("../services/engine/src/db.js");
const { createClinic, bootstrapClinic } = await import("../services/engine/src/db/clinic.js");
const { listAvailableSlots, dayPlan } = await import("../services/engine/src/booking.js");

getDbInstance();
bootstrapClinic();
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const ramadan = DAYS.reduce<Record<string, string[][]>>((a, d) => {
  a[d] = [["10:00", "16:00"], ["20:00", "01:00"]];
  return a;
}, {});
const c = createClinic({
  name: "عيادة رمضان",
  address: "شارع ١",
  phone: "+201000000009",
  slug: "ramadan",
  status: "active",
  working_hours: ramadan,
  slot_minutes: 20,
  tz: "Africa/Cairo",
  doctors: [{ name: "د. منى" }],
} as any);
const now = new Date("2036-08-09T06:00:00Z");
const plan = dayPlan(c, "2036-08-09");
const slots = listAvailableSlots("2036-08-09", c, null, { now });
console.log("closed:", plan.closed, "| hours:", JSON.stringify((plan as any).hours ?? null));
console.log("slots:", slots.length, "| first:", slots[0]?.start_at, "| last:", slots[slots.length - 1]?.start_at);
console.log("evening (>=20:00):", slots.filter((s) => parseInt(s.start_at.slice(11, 13), 10) >= 20).length);
console.log("after midnight:", slots.filter((s) => s.start_at.slice(0, 10) !== "2036-08-09").length);
process.exit(0);
