/**
 * A patient reads a date, not a machine date (2026-12-10).
 *
 * Every confirmation used to print the raw calendar date: «أحجزلك 9:00 صباحاً يوم 2026-12-10»,
 * «تم إلغاء موعدك (2026-08-08 الساعة 9:00 صباحاً)». Ahmed's call: «الجمعة 28 أغسطس الساعة 9:00
 * صباحاً», Western digits to match the times, English mirrored. One helper, five call sites.
 */
import { test } from "node:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
import assert from "node:assert/strict";

import { dateLabel } from "../src/dateLabel.js";
import { Conversation } from "../src/conversation.js";
import { ensureConfirmationDetails } from "../src/confirmation.js";
import { closedDayReply, sanitizeOfferedTimes } from "../src/flows.js";
import { type LlmReply, renderProposedSlotContext, renderOfferedSlotsContext } from "../src/llm.js";

const ISO = /\d{4}-\d{2}-\d{2}/;

test("dateLabel: day name, Western digits, Arabic and English months", () => {
  assert.equal(dateLabel("2026-08-08T09:00:00"), "السبت 8 أغسطس");
  assert.equal(dateLabel("2026-08-08T09:00:00", "en"), "Saturday 8 August");
  assert.equal(dateLabel("2026-12-10T09:00:00"), "الخميس 10 ديسمبر");
  assert.equal(dateLabel("2026-01-01T00:00:00", "en"), "Thursday 1 January");
});

test("dateLabel: today and tomorrow when the caller passes the clinic clock", () => {
  const now = "2026-08-08T18:00:00";
  assert.equal(dateLabel("2026-08-08T09:00:00", "ar", now), "اليوم");
  assert.equal(dateLabel("2026-08-09T09:00:00", "ar", now), "بكرة");
  assert.equal(dateLabel("2026-08-10T09:00:00", "ar", now), "الاثنين 10 أغسطس");
  assert.equal(dateLabel("2026-08-08T09:00:00", "en", now), "today");
  assert.equal(dateLabel("2026-08-09T09:00:00", "en", now), "tomorrow");
});

test("dateLabel: something unreadable is handed back, never invented", () => {
  assert.equal(dateLabel("not-a-date"), "not-a-date");
  assert.equal(dateLabel(""), "");
});

test("the confirm-slot question shows a readable date, not an ISO one", async () => {
  const slot = { start_at: "2026-08-08T09:00:00", end_at: "2026-08-08T09:20:00" };
  const c = new Conversation({
    llm: async (messages: { role: string; content: string }[]) => {
      const last = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
      return {
        intent: "book",
        confidence: 0.95,
        action: "book-something",
        reply: "تمام",
        slot,
        reason: null,
        ...(last.includes("سامح") ? { patient_name: "سامح" } : {}),
      } as LlmReply;
    },
    patientNamedTime: () => false,
  });
  await c.handle("عايز أحجز بكرة الصبح");
  const out = await c.handle("اسمي سامح");
  assert.match(out.reply, /السبت 8 أغسطس/);
  assert.match(out.reply, /الساعة 9:00 صباحاً/);
  assert.ok(!ISO.test(out.reply), `raw ISO date in the confirm question: ${out.reply}`);
});

test("the booking-details block appended to a thin reply carries a readable date", () => {
  const appt = {
    start_at: "2026-08-08T09:00:00",
    doctor_name: "د. منى عبد الرحمن",
    price: 400,
    service: "كشف أسنان",
  } as any;
  const clinic = { name: "عيادة", address: "شارع ١٢", address_en: "12 Street", price_list: [] } as any;
  const out = ensureConfirmationDetails("تم الحجز", appt, clinic, "ar");
  assert.ok(!ISO.test(out), `raw ISO date in the booking details: ${out}`);
  assert.match(out, /السبت 8 أغسطس/);
});

test("a closed-day answer carries readable dates only", () => {
  const clinic = {
    name: "عيادة",
    address: "شارع ١٢",
    tz: "Africa/Cairo",
    slot_minutes: 20,
    working_hours: { sat: [["09:00", "14:00"]] },
    doctors: [],
  } as any;
  // Friday is not worked, so the answer names the next open day.
  const out = closedDayReply(clinic, "2026-08-07", null, "ar", { now: new Date("2026-08-06T00:00:00Z") });
  assert.ok(out, "a closed day produces an answer");
  assert.ok(!ISO.test(out as string), `raw ISO date in the closed-day answer: ${out}`);
});

test("the offered-times note names the day, not its ISO date", () => {
  // Live, 2026-12-10: a patient asking about a closed Friday received
  // «أقرب مواعيد متاحة يوم 2026-12-12: 9:00 صباحاً...». The guard test did not catch it because
  // the date reached the message through a variable, not a slice inside the template.
  const clinic = {
    name: "عيادة",
    address: "شارع ١٢",
    tz: "Africa/Cairo",
    slot_minutes: 30,
    working_hours: {
      sun: [["09:00", "14:00"]],
      mon: [["09:00", "14:00"]],
      tue: [["09:00", "14:00"]],
      wed: [["09:00", "14:00"]],
      thu: [["09:00", "14:00"]],
      fri: [],
      sat: [["09:00", "14:00"]],
    },
    doctors: [],
  } as any;
  const now = new Date("2026-12-10T06:00:00Z"); // Thursday morning in Cairo
  const out = sanitizeOfferedTimes(
    "تحب أحجزلك 9:15 صباحاً؟",
    clinic,
    null,
    "الجمعة الصبح عندكم؟",
    "ar",
    now,
  );
  assert.ok(out, "the note is produced for a closed day");
  assert.ok(!ISO.test(out as string), `raw ISO date in the offered-times note: ${out}`);
  assert.match(out as string, /يوم السبت 12 ديسمبر/);
});

test("the prompt names the day already on the table, in both languages", () => {
  // Live, 2026-12-10: after Saturday 12 December was offered, the patient said "أيوه" and the bot
  // answered «أول ميعاد متاح اليوم 9:00 صباحاً» — "today" about a slot two days out.
  const slot = { start_at: "2026-12-12T09:00:00", end_at: "2026-12-12T09:30:00" };
  const ar = renderProposedSlotContext(slot, "ar");
  assert.match(ar, /السبت 12 ديسمبر/);
  assert.match(ar, /الساعة 9:00 صباحاً/);
  assert.match(ar, /ممنوع تقول «اليوم»/);
  assert.ok(!ISO.test(ar), "no raw date in the prompt context");

  const en = renderProposedSlotContext(slot, "en");
  assert.match(en, /Saturday 12 December/);
  assert.match(en, /"today" may only be used if that day really is today/);

  assert.equal(renderProposedSlotContext(null, "ar"), "", "nothing on the table, nothing added");
});

test("both languages tell the model to name the day in a confirmation question", () => {
  const src = readFileSync(path.resolve(here, "../src/llm.ts"), "utf8");
  assert.match(src, /واذكر اليوم بالاسم مع الساعة دايماً/, "Arabic rule 5 requires the day");
  assert.match(src, /Always name the day with the time/, "English rule 5 requires the day");
});

test("the engine records the day and times it offered, and the prompt states them", () => {
  // Live, 2026-12-10: the offer named Saturday 12 December at 9:00, 9:30 and 10:00; the model's next
  // turn proposed «12:30 مساءً اليوم». The engine now keeps what it offered.
  const clinic = {
    name: "عيادة",
    address: "شارع ١٢",
    tz: "Africa/Cairo",
    slot_minutes: 30,
    working_hours: {
      sun: [["09:00", "14:00"]],
      mon: [["09:00", "14:00"]],
      tue: [["09:00", "14:00"]],
      wed: [["09:00", "14:00"]],
      thu: [["09:00", "14:00"]],
      fri: [],
      sat: [["09:00", "14:00"]],
    },
    doctors: [],
  } as any;
  const now = new Date("2026-12-10T06:00:00Z"); // Thursday morning in Cairo
  const seen: Array<{ day: string; times: string[] }> = [];
  const out = sanitizeOfferedTimes(
    "تحب أحجزلك 9:15 صباحاً؟",
    clinic,
    null,
    "عايز أحجز السبت الصبح",
    "ar",
    now,
    "",
    (info) => seen.push(info),
  );
  assert.ok(out, "the note is produced");
  assert.equal(seen.length, 1, "the offer is reported once");
  assert.equal(seen[0].day, "2026-12-12", "the day the engine offered");
  assert.deepEqual(seen[0].times, ["09:00", "09:30", "10:00"], "the exact times offered");

  const ar = renderOfferedSlotsContext(seen[0], "ar");
  assert.match(ar, /السبت 12 ديسمبر/);
  assert.match(ar, /9:00 صباحاً/);
  assert.match(ar, /ممنوع تقترح ميعاد تاني/);
  assert.ok(!ISO.test(ar), `raw date in the offered-times prompt: ${ar}`);

  const en = renderOfferedSlotsContext(seen[0], "en");
  assert.match(en, /Saturday 12 December/);
  assert.match(en, /Do not propose a different time unless the patient asks for one/);

  assert.equal(renderOfferedSlotsContext(null, "ar"), "", "nothing offered, nothing added");
  assert.equal(renderOfferedSlotsContext({ day: "2026-12-12", times: [] }, "ar"), "");
});
