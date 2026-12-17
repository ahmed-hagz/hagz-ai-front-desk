/**
 * Deterministic flows: date parsing, closed-day answers, yes/no detection.
 * These are the pieces that keep a small model from ignoring a holiday or cancelling
 * without a confirmation.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { bootstrapClinic, createClinic, type Clinic } from "../src/db/clinic.js";
import {
  asksCancelConfirmation,
  asksRescheduleConfirmation,
  closedDayReply,
  isAffirmative,
  isCancelIntent,
  isNegative,
  mentionsClosed,
  namedWeekday,
  parseTargetDate,
  sanitizeOfferedTimes,
} from "../src/flows.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-flows-"));
process.env.DB_PATH = path.join(work, "flows.db");

const TZ = "Africa/Cairo";
// A date that is definitely in the future for the parser's "next weekday" logic.
const HOLIDAY = "2036-08-12"; // Tuesday

let clinic: Clinic;

before(() => {
  getDbInstance();
  bootstrapClinic();
  clinic = createClinic({
    name: "عيادة الاختبار",
    address: "شارع ١",
    phone: "+201000000001",
    slug: "flows-clinic",
    status: "active",
    working_hours: { sat: [["09:00", "12:00"]], sun: [["09:00", "12:00"]], mon: [["09:00", "12:00"]] },
    slot_minutes: 20,
    tz: TZ,
    holidays: [{ date: HOLIDAY, reason: "إجازة رسمية" }],
    doctors: [{ name: "د. منى", days_off: ["sun"] }],
  });
});

after(() => {
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

test("yes/no detection covers Egyptian and English short answers", () => {
  for (const yes of ["أيوه", "ايوه", "تمام", "أكيد", "yes", "ok", "الغيه", "حوله"]) {
    assert.equal(isAffirmative(yes), true, yes);
  }
  for (const no of ["لأ", "لا", "مش عايز", "no", "never mind"]) {
    assert.equal(isNegative(no), true, no);
  }
  assert.equal(isAffirmative("عايز أحجز بكرة الصبح"), false);
});

test("cancel and reschedule intents are recognised", () => {
  assert.equal(isCancelIntent("عايز ألغي الحجز"), true);
  assert.equal(isCancelIntent("I want to cancel my appointment"), true);
  assert.equal(isCancelIntent("عايز أحجز"), false);
  assert.equal(asksCancelConfirmation("تحب ألغي موعدك يوم 9 ديسمبر الساعة 9:40؟"), true);
  assert.equal(asksRescheduleConfirmation("أحوّل موعدك من 9 لـ 10؟ قول \"أيوه\" وأنا أظبطه."), true);
});

test("target dates: ISO wins, then relative words, then weekdays", () => {
  assert.equal(parseTargetDate("عايز أحجز يوم 2036-08-12 الصبح", TZ)?.date, HOLIDAY);
  // Pinned: with the real clock this test straddled midnight between the two reads and, worse,
  // proved nothing about a fixed moment (2026-12-10 clock pass).
  const NOW = new Date("2036-08-09T06:00:00Z"); // Saturday 08:00 in Cairo
  const today = NOW.toLocaleDateString("en-CA", { timeZone: TZ });
  const tomorrow = new Date(NOW.getTime() + 86_400_000).toLocaleDateString("en-CA", { timeZone: TZ });
  assert.equal(parseTargetDate("بكرة الصبح", TZ, NOW)?.date, tomorrow);
  assert.equal(parseTargetDate("النهاردة", TZ, NOW)?.date, today);
  assert.equal(parseTargetDate("مفيش تاريخ هنا", TZ), null);
  assert.equal(namedWeekday("ينفع الأربعاء؟"), 3);
  assert.equal(namedWeekday("بكرة"), null);
});

test("a holiday date gets a closed answer with the next real opening", () => {
  const reply = closedDayReply(clinic, HOLIDAY, null, "ar", {
    now: new Date(`${HOLIDAY}T00:00:00Z`),
  });
  assert.ok(reply, "reply expected");
  assert.match(reply!, /مغلقة/);
  assert.match(reply!, /إجازة/);
  assert.ok(!reply!.includes(HOLIDAY), "does not offer the holiday itself");
});

test("a doctor's day off is attributed to the doctor, not the clinic", () => {
  const sunday = "2036-08-10";
  const reply = closedDayReply(clinic, sunday, "د. منى", "ar", {
    now: new Date(`${sunday}T00:00:00Z`),
  });
  assert.ok(reply);
  assert.match(reply!, /د\. منى/);
  assert.match(reply!, /إجازة/);
});

test("invented slot times are replaced by the clinic's real openings", () => {
  const now = new Date("2036-08-09T06:00:00Z");
  const reply = "بكرة الصبح عندنا مواعيد متاحة في: 8:00 صباحاً، 8:30 صباحاً، و9:15 صباحاً. تحب أحجزلك؟";
  const cleaned = sanitizeOfferedTimes(reply, clinic, null, "بكرة الصبح", "ar", now);
  assert.ok(cleaned, "reply should be rewritten");
  assert.ok(!/8:00|8:30|9:15/.test(cleaned!), "invented times removed");
  assert.ok(/9:00|9:20|9:40/.test(cleaned!), "real grid times offered");
});

test("a reply whose times are all real slots is left alone", () => {
  const now = new Date("2036-08-09T06:00:00Z");
  const reply = "بكرة الصبح متاح 9:00 صباحاً، 9:20 صباحاً، أو 9:40 صباحاً. تحب أحجزلك؟";
  assert.equal(sanitizeOfferedTimes(reply, clinic, null, "بكرة الصبح", "ar", now), null);
});

test("an offer worded with 'openings' is still checked against the real grid", () => {
  // Live, adversarial a10: "Thursday evening the first openings are 1:00 PM, 1:30 PM and 5:00 PM".
  // The old gate only looked for "available", so this offer skipped the slot check entirely.
  const now = new Date("2036-08-09T06:00:00Z");
  const reply = "Tomorrow morning the first openings are 8:00 AM and 8:30 AM. Which suits you?";
  const cleaned = sanitizeOfferedTimes(reply, clinic, null, "بكرة الصبح", "en", now);
  assert.ok(cleaned, "reply should be rewritten");
  assert.ok(!/8:00|8:30/.test(cleaned!), "invented times removed");
  assert.ok(/9:00/.test(cleaned!), "real grid times offered instead");
});

test("working-hours statements are never treated as offers", () => {
  const reply = "ساعات العمل من 9:00 صباحاً لـ 12:00 مساءً، تحب تحجز؟";
  assert.equal(sanitizeOfferedTimes(reply, clinic, null, "المواعيد", "ar"), null);
});

test("an open day returns null and mentionsClosed spots existing wording", () => {
  const saturday = "2036-08-09";
  assert.equal(closedDayReply(clinic, saturday, null, "ar"), null);
  assert.equal(mentionsClosed("العيادة مغلقة يوم الجمعة"), true);
  assert.equal(mentionsClosed("المواعيد المتاحة بكرة"), false);
});

test("a day named two turns earlier still governs the rebuilt offer", () => {
  // Live transcript: "لا خليها بكرة بعد الضهر" then "اسمي هدى". The reply offered today's times
  // because the name turn carried no date and the rebuild fell back to today.
  const now = new Date("2036-08-08T22:00:00Z"); // 01:00 Saturday in Cairo
  const reply = "تمام يا أستاذة هدى، متاح 8:00 صباحاً، تحب أحجزلك؟";
  const cleaned = sanitizeOfferedTimes(reply, clinic, null, "اسمي هدى", "ar", now, "لا خليها بكرة بعد الضهر");
  assert.ok(cleaned, "invented 8:00 must be replaced");
  assert.ok(!/النهاردة/.test(cleaned!), "must not fall back to today");
  // The day is named the way a patient reads it (2026-12-10): «الأحد 10 أغسطس», not «2036-08-10».
  assert.ok(!/\d{4}-\d{2}-\d{2}/.test(cleaned!), `raw ISO date in the rebuilt offer: ${cleaned}`);
  assert.ok(/الأحد 10 أغسطس/.test(cleaned!), "the day the patient asked for (tomorrow) is offered");
});

test("an evening request is answered with evening slots, not the afternoon", () => {
  // Live transcript: "Actually can you do Thursday evening instead?" answered with
  // "1:00 PM, 1:30 PM and 5:00 PM" - real slots, none of them evening.
  const eveningClinic = createClinic({
    name: "عيادة فترتين",
    address: "شارع ٢",
    phone: "+201000000002",
    slug: "flows-evening",
    status: "active",
    working_hours: {
      sat: [["09:00", "14:00"], ["17:00", "21:00"]],
      sun: [["09:00", "14:00"], ["17:00", "21:00"]],
      mon: [["09:00", "14:00"], ["17:00", "21:00"]],
      tue: [["09:00", "14:00"], ["17:00", "21:00"]],
      wed: [["09:00", "14:00"], ["17:00", "21:00"]],
      thu: [["09:00", "14:00"], ["17:00", "21:00"]],
      fri: [],
    },
    slot_minutes: 30,
    tz: TZ,
  });
  const now = new Date("2036-08-09T05:00:00Z"); // 08:00 Saturday in Cairo
  const reply = "بكرة بالليل متاح 1:00 مساءً، 1:30 مساءً، أو 5:00 مساءً. تحب أحجزلك؟";
  const out = sanitizeOfferedTimes(reply, eveningClinic, null, "بكرة بالليل", "ar", now);
  assert.ok(out, "an afternoon offer for an evening request must be rebuilt");
  assert.ok(!/1:00 مساءً|1:30 مساءً/.test(out!), "afternoon times still offered for an evening request");
  assert.ok(/5:00 مساءً/.test(out!), "the evening slot is missing from the rebuilt offer");

  // A reply that already starts in the evening is left alone.
  const good = "بكرة بالليل متاح 5:00 مساءً، 5:30 مساءً، أو 6:00 مساءً. تحب أحجزلك؟";
  assert.equal(sanitizeOfferedTimes(good, eveningClinic, null, "بكرة بالليل", "ar", now), null);
});

test("a relative day count is understood: بعد ٣ أيام / after 3 days (2026-12-09 quality finding)", () => {
  // A patient said «بعد ٣ أيام» and got tomorrow's slots back, because only "بكرة" and
  // "بعد بكرة" were parsed. The day the patient named has to be the day we answer about.
  const now = new Date("2026-12-09T09:00:00Z"); // Wednesday
  assert.equal(parseTargetDate("بعد ٣ أيام", TZ, now)?.date, "2026-12-12");
  assert.equal(parseTargetDate("بعد 3 أيام", TZ, now)?.date, "2026-12-12");
  assert.equal(parseTargetDate("تعالى بعد 5 يوم", TZ, now)?.date, "2026-12-14");
  assert.equal(parseTargetDate("بعد يومين", TZ, now)?.date, "2026-12-11");
  assert.equal(parseTargetDate("in 3 days", TZ, now)?.date, "2026-12-12");
  // The phrases that already worked must keep working.
  assert.equal(parseTargetDate("بكرة", TZ, now)?.date, "2026-12-10");
  assert.equal(parseTargetDate("بعد بكرة", TZ, now)?.date, "2026-12-11");
});

test("a relative week is understood: بعد أسبوع / in a week", () => {
  const now = new Date("2026-12-09T09:00:00Z");
  assert.equal(parseTargetDate("بعد أسبوع", TZ, now)?.date, "2026-12-16");
  assert.equal(parseTargetDate("بعد أسبوعين", TZ, now)?.date, "2026-12-23");
  assert.equal(parseTargetDate("in a week", TZ, now)?.date, "2026-12-16");
});
