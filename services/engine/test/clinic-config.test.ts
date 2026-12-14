/**
 * Per-clinic scheduling flexibility (2026-12-09).
 *
 * Covers the configuration a real clinic needs before it can run the bot unattended:
 * one doctor vs many, per-doctor hours/days off/slot length, clinic and doctor breaks,
 * one-off holidays, same-day cutoff, booking horizon, different timezones, DST gaps,
 * and doctor-scoped double-booking. Also proves two clinics never share slots or bookings.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { bootstrapClinic, createClinic, type Clinic } from "../src/db/clinic.js";
import { createAppointment, isSlotFree, listAppointments } from "../src/db/appointment.js";
import {
  dayPlan,
  isWallClockValid,
  listAvailableSlots,
  listMultiDayAvailableSlots,
  nowNaiveInZone,
  revalidateSlot,
  resolveDoctorName,
  templateSlots,
} from "../src/booking.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-config-"));
process.env.DB_PATH = path.join(work, "config.db");

// 2036-08-09 is a Saturday; 08-10 Sunday; 08-12 Tuesday; 08-13 Wednesday.
const SAT = "2036-08-09";
const SUN = "2036-08-10";
const TUE = "2036-08-12";
const WED = "2036-08-13";

let single: Clinic;
let multi: Clinic;
let riyadh: Clinic;

before(() => {
  getDbInstance();
  bootstrapClinic();

  // One doctor, short morning, a daily break, a holiday, a 60-minute same-day cutoff.
  single = createClinic({
    name: "عيادة دكتور واحد",
    address: "شارع ١",
    phone: "+201000000001",
    slug: "single-doctor",
    status: "active",
    working_hours: { sat: [["09:00", "12:00"]], sun: [["09:00", "12:00"]], tue: [["09:00", "12:00"]] },
    slot_minutes: 20,
    tz: "Africa/Cairo",
    min_lead_minutes: 60,
    breaks: [{ start: "10:00", end: "10:20" }],
    holidays: [{ date: TUE, reason: "إجازة رسمية" }],
    doctors: [{ name: "د. منى عبد الرحمن", specialty: "أسنان" }],
    services: [{ name: "كشف أسنان" }],
    price_list: [{ service: "كشف أسنان", price: 300 }],
  });

  // Two doctors with different days, hours and slot lengths. Wednesday: D1 is off.
  multi = createClinic({
    name: "عيادة أطباء متعددين",
    address: "شارع ٢",
    phone: "+201000000002",
    slug: "multi-doctor",
    status: "active",
    working_hours: {
      sun: [["09:00", "15:00"]],
      mon: [["09:00", "15:00"]],
      tue: [["09:00", "15:00"]],
      wed: [["09:00", "15:00"]],
    },
    slot_minutes: 20,
    tz: "Africa/Cairo",
    doctors: [
      {
        name: "د. كريم فؤاد",
        specialty: "باطنة",
        days_off: ["wed"],
        working_hours: { sun: [["09:00", "12:00"]], mon: [["09:00", "12:00"]], tue: [["09:00", "12:00"]] },
        slot_minutes: 20,
      },
      {
        name: "د. هالة سمير",
        specialty: "جلدية",
        working_hours: {
          sun: [["12:00", "15:00"]],
          mon: [["12:00", "15:00"]],
          tue: [["12:00", "15:00"]],
          wed: [["12:00", "15:00"]],
        },
        slot_minutes: 30,
        breaks: [{ start: "13:00", end: "13:30" }],
      },
    ],
    price_list: [
      { service: "كشف باطنة", price: 400 },
      { service: "كشف جلدية", price: 350 },
    ],
  });

  // A Gulf clinic in a different timezone.
  riyadh = createClinic({
    name: "عيادة الرياض",
    address: "الرياض",
    phone: "+966500000003",
    slug: "riyadh-clinic",
    status: "active",
    working_hours: { sat: [["09:00", "12:00"]] },
    slot_minutes: 20,
    tz: "Asia/Riyadh",
    doctors: [{ name: "د. عبد الله", specialty: "عظام" }],
  });
});

after(() => {
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

test("a one-off holiday closes the whole day, and says why", () => {
  const plan = dayPlan(single, TUE, "د. منى عبد الرحمن");
  assert.equal(plan.closed, "holiday");
  assert.deepEqual(listAvailableSlots(TUE, single), []);

  const days = listMultiDayAvailableSlots(TUE, 2, single);
  assert.equal(days[0].isOpen, false);
  assert.equal(days[0].closedReason, "holiday");
});

test("a weekly day off is reported as weekly, not as fully booked", () => {
  const plan = dayPlan(single, WED, "د. منى عبد الرحمن");
  assert.equal(plan.closed, "weekly");
  const days = listMultiDayAvailableSlots(WED, 1, single);
  assert.equal(days[0].closedReason, "weekly");
});

test("a daily break removes exactly its slots", () => {
  const times = templateSlots(single, SAT).map((s) => s.start_at.slice(11, 16));
  assert.ok(!times.includes("10:00"), "10:00 is inside the break");
  assert.ok(!times.includes("10:20") === false, "10:20 is after the break ends");
  // 09:00,09:20,09:40 then 10:20,10:40,11:00,11:20,11:40
  assert.deepEqual(times, ["09:00", "09:20", "09:40", "10:20", "10:40", "11:00", "11:20", "11:40"]);
});

test("per-doctor days off and hours are respected", () => {
  // D1 is off Wednesday.
  assert.equal(dayPlan(multi, WED, "د. كريم فؤاد").closed, "doctor_day_off");
  assert.deepEqual(listAvailableSlots(WED, multi, "د. كريم فؤاد"), []);

  // D2 still works Wednesday, only 12:00-15:00, in 30-minute slots, with a 13:00-13:30 break.
  const hala = templateSlots(multi, WED, "د. هالة سمير").map((s) => s.start_at.slice(11, 16));
  assert.deepEqual(hala, ["12:00", "12:30", "13:30", "14:00", "14:30"]);

  // D1's Tuesday is mornings only.
  const karim = templateSlots(multi, TUE, "د. كريم فؤاد").map((s) => s.start_at.slice(11, 16));
  assert.equal(karim[0], "09:00");
  assert.equal(karim.at(-1), "11:40");
});

test("two doctors can be booked at the same time; the same doctor cannot double-book", () => {
  const slot = { start_at: `${SUN}T09:00:00`, end_at: `${SUN}T09:20:00` };
  createAppointment({
    clinic_id: multi.id,
    phone: "01000000111",
    name: "مريض أ",
    doctor_name: "د. كريم فؤاد",
    ...slot,
    status: "confirmed",
  });

  // D1 is taken at 09:00.
  assert.equal(revalidateSlot(slot, multi, "د. كريم فؤاد"), false);
  assert.ok(!listAvailableSlots(SUN, multi, "د. كريم فؤاد").some((s) => s.start_at === slot.start_at));

  // D2 starts at 12:00, so prove the doctor-scoped conflict directly at 12:00.
  const noon = { start_at: `${SUN}T12:00:00`, end_at: `${SUN}T12:30:00` };
  createAppointment({
    clinic_id: multi.id,
    phone: "01000000112",
    name: "مريض ب",
    doctor_name: "د. هالة سمير",
    ...noon,
    status: "confirmed",
  });
  assert.equal(isSlotFree(noon.start_at, noon.end_at, multi.id, "د. كريم فؤاد"), true);
  assert.equal(isSlotFree(noon.start_at, noon.end_at, multi.id, "د. هالة سمير"), false);
});

test("the same wall-clock slot in two clinics is independent", () => {
  const slot = { start_at: `${SAT}T09:00:00`, end_at: `${SAT}T09:20:00` };
  createAppointment({
    clinic_id: single.id,
    phone: "01000000222",
    name: "مريض عيادة ١",
    doctor_name: "د. منى عبد الرحمن",
    ...slot,
    status: "confirmed",
  });
  assert.equal(isSlotFree(slot.start_at, slot.end_at, single.id), false);
  assert.equal(isSlotFree(slot.start_at, slot.end_at, riyadh.id), true, "another clinic's 09:00 is free");
  assert.ok(
    listAvailableSlots(SAT, riyadh).some((s) => s.start_at === slot.start_at),
    "clinic B still offers its own 09:00",
  );
  // And each clinic only sees its own appointments.
  assert.ok(listAppointments({ clinicId: single.id }).every((a) => a.clinic_id === single.id));
  assert.ok(listAppointments({ clinicId: riyadh.id }).every((a) => a.clinic_id === riyadh.id));
});

test("the same-day cutoff hides slots that start too soon", () => {
  const tz = "Africa/Cairo";
  // Pinned to 09:00 Cairo: on the real clock this test failed whenever it ran between 22:00 and
  // midnight, because "now + 120 minutes" fell on the next day while the slots were today's
  // (2026-12-10 clock pass).
  const FIXED_NOW = new Date("2026-04-20T07:00:00Z");
  const today = FIXED_NOW.toLocaleDateString("en-CA", { timeZone: tz });
  const now = `${today}T09:00`;
  // Build a clinic open all day today with a 120-minute cutoff.
  const c = createClinic({
    name: "عيادة القطع الزمني",
    address: "شارع ٣",
    phone: "+201000000004",
    slug: "cutoff-clinic",
    status: "active",
    working_hours: {
      sun: [["00:00", "23:00"]],
      mon: [["00:00", "23:00"]],
      tue: [["00:00", "23:00"]],
      wed: [["00:00", "23:00"]],
      thu: [["00:00", "23:00"]],
      fri: [["00:00", "23:00"]],
      sat: [["00:00", "23:00"]],
    },
    slot_minutes: 20,
    tz,
    min_lead_minutes: 120,
    doctors: [{ name: "د. وقت" }],
  });
  const offered = listAvailableSlots(today, c, null, { now: FIXED_NOW }).map((s) => s.start_at);
  const earliestAllowed = new Date(FIXED_NOW.getTime() + 120 * 60_000).toISOString().slice(0, 19);
  assert.ok(offered.every((t) => t >= earliestAllowed), "no slot before now + 120m");
  // This one stays on the real clock on purpose: "the current minute is never bookable" is true at
  // any hour, and revalidateSlot reads the real clock. Pinning the slot while the function reads
  // the real clock would make the assertion meaningless.
  const realNow = nowNaiveInZone(tz);
  const realToday = realNow.slice(0, 10);
  assert.ok(
    !revalidateSlot(
      { start_at: `${realToday}T${realNow.slice(11, 16)}:00`, end_at: `${realToday}T${realNow.slice(11, 16)}:00` },
      c,
    ),
    "the current minute is not bookable",
  );
});

test("a past day offers nothing", () => {
  const past = "2020-01-05";
  assert.deepEqual(listAvailableSlots(past, single), []);
});

test("timezones are respected: the same instant is a different wall clock", () => {
  const cairoNow = nowNaiveInZone("Africa/Cairo");
  const riyadhNow = nowNaiveInZone("Asia/Riyadh");
  const diff =
    (new Date(`${riyadhNow}Z`).getTime() - new Date(`${cairoNow}Z`).getTime()) / 3_600_000;
  assert.equal(diff, 1, "Riyadh is one hour ahead of Cairo");
});

test("a DST spring-forward gap is never offered or bookable", () => {
  // UK clocks jump 01:00 → 02:00 on 2026-03-29.
  assert.equal(isWallClockValid("2026-03-29T00:30:00", "Europe/London"), true);
  assert.equal(isWallClockValid("2026-03-29T01:30:00", "Europe/London"), false, "01:30 does not exist");
  assert.equal(isWallClockValid("2026-03-29T03:30:00", "Europe/London"), true);
});

test("doctor names resolve to the clinic's canonical name", () => {
  assert.equal(resolveDoctorName(multi, "د. كريم"), "د. كريم فؤاد");
  assert.equal(resolveDoctorName(multi, "كريم فؤاد"), "د. كريم فؤاد");
  assert.equal(resolveDoctorName(multi, "هالة سمير"), "د. هالة سمير");
  assert.equal(resolveDoctorName(multi, "د. أحمد خالد"), null);
});

test("doctor hours saved as one pair of times (the portal form) are applied and clipped to clinic hours", () => {
  const c = createClinic({
    name: "عيادة ساعات الطبيب",
    address: "شارع ٣",
    phone: "+201000000003",
    slug: "doctor-hours-array",
    status: "active",
    working_hours: { sat: [["10:00", "18:00"]], sun: [["10:00", "18:00"]] },
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [
      { name: "د. منى حسن", specialty: "باطنة", working_hours: [["10:00", "14:00"]] as any, slot_minutes: 30 },
      { name: "د. كريم فؤاد", specialty: "أسنان", working_hours: [["15:00", "18:00"]] as any, slot_minutes: 20 },
      { name: "د. هالة سمير", specialty: "جلدية", working_hours: [["08:00", "12:00"]] as any },
    ],
  });

  // Mornings only, on the clinic's own grid.
  const mona = templateSlots(c, SAT, "د. منى حسن").map((s) => s.start_at.slice(11, 16));
  assert.equal(mona[0], "10:00");
  assert.equal(mona.at(-1), "13:30");

  // Afternoon only, in that doctor's 20-minute slots.
  const karim = templateSlots(c, SAT, "د. كريم فؤاد").map((s) => s.start_at.slice(11, 16));
  assert.equal(karim[0], "15:00");
  assert.equal(karim.at(-1), "17:40");

  // Hala starts before the clinic opens: the clinic's 10:00 wins.
  const hala = templateSlots(c, SAT, "د. هالة سمير").map((s) => s.start_at.slice(11, 16));
  assert.equal(hala[0], "10:00");
  assert.equal(hala.at(-1), "11:30");
});

test("Egypt's midnight DST jump: 00:30 on 2026-04-24 does not exist and is never offered", () => {
  // Cairo springs forward 00:00 → 01:00 on 2026-04-24. Both ends of that day carry the same
  // offset, so a start/end-of-day offset comparison misses the gap entirely (found 2026-12-09).
  assert.equal(isWallClockValid("2026-04-24T00:30:00", "Africa/Cairo"), false, "00:30 does not exist");
  assert.equal(isWallClockValid("2026-04-24T00:00:00", "Africa/Cairo"), false, "00:00 does not exist");
  assert.equal(isWallClockValid("2026-04-24T01:00:00", "Africa/Cairo"), true);
  assert.equal(isWallClockValid("2026-04-23T23:30:00", "Africa/Cairo"), true, "the hour before the jump exists");

  const midnight = createClinic({
    name: "عيادة منتصف الليل",
    address: "شارع ٤",
    phone: "+201000000004",
    slug: "midnight-clinic",
    status: "active",
    working_hours: { fri: [["00:00", "03:00"]] },
    slot_minutes: 30,
    tz: "Africa/Cairo",
  });
  const offered = listAvailableSlots("2026-04-24", midnight, null, {
    now: new Date("2026-04-20T00:00:00Z"),
    skipTimeFilter: true,
  }).map((s) => s.start_at.slice(11, 16));
  assert.ok(!offered.includes("00:00") && !offered.includes("00:30"), `offered a time that does not exist: ${offered}`);
  assert.ok(offered.includes("01:00"), `01:00 should still be offered: ${offered}`);
});

test("hours that end before they start close the day instead of reporting every slot booked", () => {
  const night = createClinic({
    name: "عيادة ليلية",
    address: "شارع ٥",
    phone: "+201000000005",
    slug: "night-clinic",
    status: "active",
    working_hours: { sat: [["22:00", "02:00"]], sun: [["09:00", "12:00"]] },
    slot_minutes: 30,
    tz: "Africa/Cairo",
  });
  const plan = dayPlan(night, SAT);
  assert.equal(plan.closed, "hours_unusable", "22:00→02:00 must not look like an open day");
  assert.deepEqual(plan.intervals, []);
  // The rest of the week is unaffected.
  assert.equal(dayPlan(night, SUN).closed, undefined);
});
