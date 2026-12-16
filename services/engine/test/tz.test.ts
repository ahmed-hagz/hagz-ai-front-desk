/**
 * US2 tz helper — naive clinic-local wall-clock → real UTC instant (plan Step 2).
 *
 * Pure Intl, no better-sqlite3 → runs on the Windows dev box. Covers the Africa/Cairo
 * summer (+3) and winter (+2) cases the MVP actually books in, plus the generic
 * fold→earlier and gap→TzResolutionError behaviors on Europe/Paris.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { naiveToUtc, TzResolutionError, todayInZone } from "@ai-front-desk/contracts";

test("Cairo summer: 10:00 local is UTC+3 (07:00Z)", () => {
  // 2026-08-15 is inside Egypt DST (UTC+3).
  assert.equal(naiveToUtc("2026-08-15T10:00:00", "Africa/Cairo"), "2026-08-15T07:00:00.000Z");
});

test("Cairo winter: 10:00 local is UTC+2 (08:00Z)", () => {
  // 2026-01-15 is outside Egypt DST (UTC+2).
  assert.equal(naiveToUtc("2026-01-15T10:00:00", "Africa/Cairo"), "2026-01-15T08:00:00.000Z");
});

test("UTC zone is a pass-through", () => {
  assert.equal(naiveToUtc("2026-08-15T10:00:00", "UTC"), "2026-08-15T10:00:00.000Z");
});

test("accepts the 16-char (no seconds) form", () => {
  assert.equal(naiveToUtc("2026-08-15T10:00", "Africa/Cairo"), "2026-08-15T07:00:00.000Z");
});

test("fall fold resolves deterministically to the EARLIER instant", () => {
  // Europe/Paris 2026-10-25: 03:00 CEST → 02:00 CET, so 01:30 wall-clock exists twice.
  // Earlier = 01:30 CEST = 23:30Z the previous day.
  assert.equal(naiveToUtc("2026-10-25T01:30:00", "Europe/Paris"), "2026-10-24T23:30:00.000Z");
});

test("spring gap throws TzResolutionError", () => {
  // Europe/Paris 2026-03-29: 02:00 CET → 03:00 CEST — 02:30 never exists.
  assert.throws(() => naiveToUtc("2026-03-29T02:30:00", "Europe/Paris"), TzResolutionError);
});

test("garbage input throws TypeError", () => {
  assert.throws(() => naiveToUtc("not-a-time", "Africa/Cairo"), TypeError);
});

test("todayInZone returns the clinic-local calendar day", () => {
  // 2026-08-11T21:30Z is 2026-08-12 00:30 in Africa/Cairo summer (UTC+3) — the calendar
  // day the slot grid is built from must be the CLINIC-local day, not the UTC day.
  const atMs = Date.parse("2026-08-11T21:30:00Z");
  assert.equal(todayInZone("Africa/Cairo", atMs), "2026-08-12");
  assert.equal(todayInZone("UTC", atMs), "2026-08-11");
});
