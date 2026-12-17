/**
 * Does the patient's own message name a clock time? (2026-12-10)
 *
 * The invented-slot rule lets a time the patient states through, offered or not. It only works if
 * the engine recognises how patients actually say a time. Live Arabic uses a bare hour plus a part
 * of the day — «خليها 3 العصر» — which the colon-based extractor did not see, so the rule refused
 * the patient's own booking.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { namesClockTime } from "../src/flows.js";

test("a bare hour with a part of the day is a stated time", () => {
  for (const text of ["خليها 3 العصر", "خليها 9 الصبح", "8 بالليل", "الساعة 5 المغرب", "3 العصر", "10 pm"]) {
    assert.equal(namesClockTime(text), true, text);
  }
});

test("a colon time still counts", () => {
  for (const text of ["خليها 15:00", "9:30", "at 4:15 pm"]) {
    assert.equal(namesClockTime(text), true, text);
  }
});

test("numbers that are not a time do not count", () => {
  for (const text of ["الموعد ده تمام", "عندي 3 أطفال", "عايز أحجز بكرة", "الكشف بكام؟"]) {
    assert.equal(namesClockTime(text), false, text);
  }
});
