/**
 * T011 [US1] — booking slot conflict + concurrent-insert race (FR-003, FR-021)
 *
 * fail-first: imports modules not created yet (`../src/booking.js`,
 * `../src/db/appointment.js`, `../src/db/clinic.js`). Must FAIL until T016/T018/T021 land.
 *
 * Note (research.md R11): DB-backed, so it is exercised inside Docker/Linux VPS —
 * not on the operator's typecheck-only Windows box.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { getDbInstance, resetDbInstance, withImmediateTransaction } from "../src/db.js";
import { upsertClinic, getClinic } from "../src/db/clinic.js";
import {
  createAppointment,
  AppointmentConflictError,
  isSlotFree,
  listAppointments,
} from "../src/db/appointment.js";
import { buildDaySlots, listAvailableSlots, nowNaiveInZone, revalidateSlot } from "../src/booking.js";

// ── Isolated temp DB per run ─────────────────────────────────────────────────
const work = mkdtempSync(path.join(tmpdir(), "afd-booking-"));
process.env.DB_PATH = path.join(work, "test.db");

const DAY = "2036-08-09"; // a clinic-local calendar day
// 2036-08-09 is a SATURDAY (getUTCDay() === 6). The working-hours key MUST match the
// pinned date, so this fixture uses `sat` — the slot assertions below are unchanged.
const WORKING_HOURS = { sat: [["09:00", "12:00"]] }; // 3 h × 20 min = 9 slots

before(() => {
  upsertClinic({
    name: "عيادة الاختبار",
    address: "شارع النيل، المهندسين",
    working_hours: WORKING_HOURS,
    slot_minutes: 20,
    tz: "Africa/Cairo",
  });
});

after(() => {
  resetDbInstance(); // release the handle (AGENTS.md "DB Handles in Tests")
  rmSync(work, { recursive: true, force: true });
});

test("buildDaySlots generates zero-waste integer slots from working_hours × slot_minutes", () => {
  const slots = buildDaySlots(WORKING_HOURS, 20, DAY);
  assert.equal(slots.length, 9); // 09:00→12:00 at 20 min = 9 slots, no remainder
  assert.deepEqual(slots[0], { start_at: "2036-08-09T09:00:00", end_at: "2036-08-09T09:20:00" });
  assert.deepEqual(slots.at(-1), { start_at: "2036-08-09T11:40:00", end_at: "2036-08-09T12:00:00" });
});

test("listAvailableSlots offers every slot when the day is empty (FR-003)", () => {
  const slots = listAvailableSlots(DAY);
  assert.equal(slots.length, 9);
});

test("a slot with a pending/confirmed Appointment is NOT offered; others still are (FR-003)", () => {
  createAppointment({
    phone: "01000000001",
    name: "محمود",
    reason: "كشف",
    start_at: "2036-08-09T10:00:00",
    end_at: "2036-08-09T10:20:00",
    status: "confirmed",
  });

  const offered = listAvailableSlots(DAY);
  const times = offered.map((s) => s.start_at);
  assert.ok(!times.includes("2036-08-09T10:00:00"), "10:00 must be excluded");
  assert.equal(times.includes("2036-08-09T09:40:00"), true, "9:40 still offered");
  assert.equal(times.includes("2036-08-09T10:20:00"), true, "10:20 still offered");
  assert.equal(offered.length, 8);
});

test("revalidateSlot rejects LLM-proposed times that don't fit working_hours (FR-003)", () => {
  assert.equal(
    revalidateSlot({ start_at: "2036-08-09T10:00:00", end_at: "2036-08-09T10:20:00" }, getClinic()),
    false, // 10:00 is now taken by the confirmed row above
  );
  assert.equal(
    revalidateSlot({ start_at: "2036-08-09T13:00:00", end_at: "2036-08-09T13:20:00" }, getClinic()),
    false, // outside working_hours
  );
  assert.equal(
    revalidateSlot({ start_at: "2036-08-09T09:40:00", end_at: "2036-08-09T10:00:00" }, getClinic()),
    true, // free and within working_hours
  );
});

test("FR-021 race: two bookings for one free slot — exactly one wins", () => {
  // Deterministic unit stand-in for a real concurrent race: the conflict check +
  // insert must run inside one BEGIN IMMEDIATE transaction, so a second insert for
  // the same free slot is rejected even if its check ran "before" the first commit.
  const freeSlot = "2036-08-09T11:00:00"; // untouched so far

  assert.equal(isSlotFree(freeSlot, "2036-08-09T11:20:00"), true);

  const first = withImmediateTransaction(() =>
    createAppointment({
      phone: "01000000002",
      name: "سارة",
      start_at: freeSlot,
      end_at: "2036-08-09T11:20:00",
      status: "pending",
    }),
  );
  assert.equal(first.status, "pending");
  assert.equal(isSlotFree(freeSlot, "2036-08-09T11:20:00"), false);

  // Second attempt — must throw, never silently double-book (FR-021).
  assert.throws(
    () =>
      withImmediateTransaction(() =>
        createAppointment({
          phone: "01000000003",
          name: "ليلى",
          start_at: freeSlot,
          end_at: "2036-08-09T11:20:00",
          status: "pending",
        }),
      ),
    AppointmentConflictError,
  );

  // Only the winner exists.
  const rows = listAppointments({ from: freeSlot, to: "2036-08-09T11:20:00" });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].phone, "01000000002");
});

test("slots that already started are never offered or accepted", () => {
  const { nowNaiveInZone } = require_nowNaive();
  assert.match(nowNaiveInZone("Africa/Cairo"), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
  assert.equal(listAvailableSlots("2020-01-04").length, 0, "a past day has no slots");
  assert.equal(
    revalidateSlot({ start_at: "2020-01-04T10:00:00", end_at: "2020-01-04T10:20:00" }, getClinic()),
    false,
  );
});
function require_nowNaive() {
  return { nowNaiveInZone };
}
