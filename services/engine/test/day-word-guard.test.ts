/**
 * The model's own sentence may not state the wrong day (2026-12-15, E).
 *
 * Live: «موعد الساعة 10:00 صباحاً متاح اليوم بكل سرور» was sent for a slot on 16 December. The
 * engine already guards its own lines against «النهاردة» for another day; this is the same rule for
 * the model's prose, and it is checked against the record rather than trusted.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { fixRelativeDayWords } from "../src/promiseGuard.js";

const TODAY = "2026-12-15";
const TOMORROW = "2026-12-16";
const LATER = "2026-12-18";

test("a sentence that says «اليوم» about tomorrow's slot is corrected", () => {
  const out = fixRelativeDayWords(
    "موعد الساعة 10:00 صباحاً متاح اليوم بكل سرور.",
    TOMORROW,
    TODAY,
    "ar",
    "الجمعة 18 ديسمبر",
  );
  assert.equal(/اليوم|النهاردة|النهارده/.test(out), false, `no wrong day word is left: ${out}`);
  assert.match(out, /بكرة/, `it says the day the slot is on: ${out}`);
});

test("a sentence that says «بكرة» about today's slot is corrected", () => {
  const out = fixRelativeDayWords("تحب أحجزلك بكرة الساعة 6؟", TODAY, TODAY, "ar", "الثلاثاء 15 ديسمبر");
  assert.equal(/بكرة|بكره/.test(out), false, `no wrong day word is left: ${out}`);
  assert.match(out, /النهاردة/, `it says today: ${out}`);
});

test("a slot further out replaces the word with the date", () => {
  const out = fixRelativeDayWords("تمام، بكرة الساعة 10:00 صباحاً.", LATER, TODAY, "ar", "الجمعة 18 ديسمبر");
  assert.equal(/بكرة/.test(out), false, `the relative word is gone: ${out}`);
  assert.match(out, /الجمعة 18 ديسمبر/, `the real date is said: ${out}`);
});

test("a sentence that already has the right day is left alone", () => {
  const said = "موعد الساعة 10:00 صباحاً متاح بكرة بكل سرور.";
  assert.equal(fixRelativeDayWords(said, TOMORROW, TODAY, "ar", "الجمعة 18 ديسمبر"), said);
});

test("the same in English", () => {
  const out = fixRelativeDayWords("10:00 AM today is available.", TOMORROW, TODAY, "en", "Friday 18 December");
  assert.equal(/today/i.test(out), false, `no wrong day word is left: ${out}`);
  assert.match(out, /tomorrow/i, `it says the day the slot is on: ${out}`);
});
