/**
 * Round 17 — the day a bare yes books, the day a patient states, and the smaller edges around them
 * (2026-12-11).
 *
 * The blocker: the bot asked "أحجزلك الأحد 20 ديسمبر الساعة 10:00؟", the patient said yes, and the
 * engine wrote 13 December — the day of the last list it had recorded, not the day it was asking
 * about. Every test here fails on the round-16 tree.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";

import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r17-"));
process.env.DB_PATH = path.join(work, "r17.db");
process.env.PORTAL_SESSION_SECRET = "r17-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r17-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.LLM_API_KEY = "test-key";
process.env.LLM_RETRY_MAX_MS = "100";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { createClinic, type Clinic } from "../src/db/clinic.js";
import { upsertCustomer } from "../src/db/customer.js";
import { createAppointment, listAppointments } from "../src/db/appointment.js";
import { setHumanTakeover, getConversationState } from "../src/db/conversationState.js";
import { parseTargetDate, sanitizeOfferedTimes } from "../src/flows.js";
import { isFreshBookingIntent } from "../src/guards.js";
import { bareYesChoice, missingSpecialtyMention, createApp } from "../src/server.js";
import { setEngineNow } from "@ai-front-desk/contracts";
import type { Express } from "express";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "18:00"]];
  return acc;
}, {});

let app: Express;
let clinic: Clinic;
let llm: Server | undefined;
let propose = { start_at: "2026-12-20T10:00:00", end_at: "2026-12-20T10:20:00" };
/** What the model claims the patient is called; null when it does not know. */
let patientName: string | null = "سارة علي";

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      const content = JSON.stringify({
        intent: "booking",
        confidence: 0.95,
        action: "book-something",
        patient_name: patientName,
        slot: propose,
        reply: "تمام.",
        reason: null,
      });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  return new Promise((resolve) => {
    llm!.listen(0, "127.0.0.1", () => {
      process.env.LLM_BASE_URL = `http://127.0.0.1:${(llm!.address() as { port: number }).port}`;
      resolve();
    });
  });
}

const say = async (clinicId: number, phone: string, text: string) => {
  const res = await request(app)
    .post("/internal/event")
    .set("x-internal-token", TOKEN)
    .send({
      type: "message.created",
      payload: { clinic_id: clinicId, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() },
    });
  assert.equal(res.status, 200, "the turn is served");
  return String(res.body?.reply ?? "");
};

before(async () => {
  // Pinned (2026-12-16): same-day fixture whose hours run out in the evening, so it went red or green
  // with the wall clock. A fixed morning makes "today" a day with a full grid.
  setEngineNow(new Date("2026-12-15T07:00:00Z"));
  await startLlmStub();
  getDbInstance();
  app = createApp();
  clinic = createClinic({
    name: "عيادة السابعة عشر",
    address: "شارع ٧",
    phone: "+201000001001",
    slug: "r17",
    status: "active",
    working_hours: WORKING,
    slot_minutes: 20,
    tz: "Africa/Cairo",
    doctors: [
      { name: "د. الاختبار", specialty: "أسنان" },
      { name: "د. هدى", specialty: "باطنة" },
    ],
  });
});

after(() => {
  setEngineNow(null);
  resetDbInstance();
  llm?.close();
  rmSync(work, { recursive: true, force: true });
});

test("a bare yes books the day the bot asked about, not the day of the last list", async () => {
  const phone = "+201000001011";
  propose = { start_at: "2026-12-21T10:00:00", end_at: "2026-12-21T10:20:00" };
  upsertCustomer({ phone, name: "سارة علي" }, clinic.id);
  await say(clinic.id, phone, "عايز أحجز مع د. الاختبار 2026-12-12");
  await say(clinic.id, phone, "عايز أحجز مع د. الاختبار 2026-12-21");
  const offer = await say(clinic.id, phone, "2026-12-21");
  assert.match(offer, /21 ديسمبر|21 December/, `the bot asks about 21 December: ${offer}`);

  // 2026-12-15: a bare yes to a list asks which time, so the patient names the one they want.
  const askedWhich = await say(clinic.id, phone, "أيوه");
  assert.match(askedWhich, /أنهي وقت|which time/i, `a bare yes to a list asks which time: ${askedWhich}`);
  const booked = await say(clinic.id, phone, "الساعة 9:00");
  assert.match(booked, /تم حجز موعدك|booked/, `the booking is written: ${booked}`);
  const mine = listAppointments({ clinicId: clinic.id }).filter((a) => a.phone.includes("1011"));
  assert.equal(mine.length, 1);
  assert.equal(mine[0].start_at, "2026-12-21T09:00:00", "the specific slot the bot asked about");
});

test("bareYesChoice takes the confirmed slot, and the offered list only when nothing is being confirmed", () => {
  const confirmed = bareYesChoice(
    "confirming",
    { start_at: "2026-12-24T10:00:00", end_at: "2026-12-24T10:20:00" },
    { day: "2026-12-13", times: ["10:00"] },
    clinic,
    "د. الاختبار",
    "أيوه",
  );
  assert.equal(confirmed?.source, "confirmation");
  assert.equal(confirmed?.slot.start_at, "2026-12-24T10:00:00", "the confirmed day wins over the recorded list");

  // 2026-12-15: a bare yes no longer takes the first of a list — that is the defect that booked
  // 5:00 for a patient who asked for 5:30. A list is a question; one offered time is a choice.
  const fromList = bareYesChoice("choosing_slot", undefined, { day: "2026-12-24", times: ["09:00", "09:20"] }, clinic, "د. الاختبار", "أيوه");
  assert.equal(fromList, null, "a list of times is a question, not a choice");
  const single = bareYesChoice("choosing_slot", undefined, { day: "2026-12-24", times: ["09:00"] }, clinic, "د. الاختبار", "أيوه");
  assert.equal(single?.source, "offered");
  assert.equal(single?.slot.start_at, "2026-12-24T09:00:00", "one offered time is the choice");

  assert.equal(bareYesChoice("choosing_slot", undefined, { day: "2026-12-24", times: ["09:00"] }, clinic, "د. الاختبار", "مش عارف"), null);
});

test("a stated day of the month beats a weekday name", () => {
  const now = new Date("2026-12-11T09:00:00+02:00");
  assert.equal(parseTargetDate("الأحد 20 ديسمبر الساعة 10", "Africa/Cairo", now)?.date, "2026-12-20");
  assert.equal(parseTargetDate("عايز الأحد 20 ديسمبر", "Africa/Cairo", now)?.date, "2026-12-20");
  assert.equal(parseTargetDate("20/12", "Africa/Cairo", now)?.date, "2026-12-20");
  assert.equal(parseTargetDate("ديسمبر 20", "Africa/Cairo", now)?.date, "2026-12-20");
  assert.equal(parseTargetDate("الأحد", "Africa/Cairo", now)?.date, "2026-12-13", "a weekday alone still means the coming one");
  assert.equal(parseTargetDate("10:00", "Africa/Cairo", now), null, "a time is not a date");
});

test("a stated day is honoured end to end, and the yes books that day", async () => {
  const phone = "+201000001012";
  propose = { start_at: "2026-12-13T09:00:00", end_at: "2026-12-13T09:20:00" };
  await say(clinic.id, phone, "عايز أحجز مع د. الاختبار");
  const stated = await say(clinic.id, phone, "لأ أنا عايز الأحد 20 ديسمبر الساعة 10");
  assert.match(stated, /20 ديسمبر|20 December/, `the reply is about the day the patient named: ${stated}`);
  // 2026-12-15: a bare yes to a list asks which time; the patient names one and that day is booked.
  const askedWhich = await say(clinic.id, phone, "أيوه");
  assert.match(askedWhich, /أنهي وقت|which time/i, `a bare yes to a list asks which time: ${askedWhich}`);
  const booked = await say(clinic.id, phone, "الساعة 9:00");
  assert.match(booked, /تم حجز موعدك|booked/, `the booking is written: ${booked}`);
  const mine = listAppointments({ clinicId: clinic.id }).filter((a) => a.phone.includes("1012"));
  assert.equal(mine.length, 1);
  assert.equal(mine[0].start_at, "2026-12-20T09:00:00", "the day the patient asked for");
});

test("a full stated day is named, and the nearest day is offered explicitly", () => {
  const now = new Date("2026-12-11T09:00:00+02:00");
  // 2026-12-14 is a Monday: make it the only full day by asking about a day the clinic closes.
  const closed = createClinic({
    name: "عيادة الإثنين المقفول",
    address: "شارع ٨",
    phone: "+201000001003",
    slug: "r17-closed",
    status: "active",
    working_hours: { ...WORKING, mon: [] },
    slot_minutes: 20,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. الاختبار", specialty: "أسنان" }],
  });
  const out = sanitizeOfferedTimes(
    "أقرب مواعيد متاحة: 9:20 صباحاً",
    closed,
    null,
    "الأثنين 14 ديسمبر",
    "ar",
    now,
  );
  assert.ok(out, "the offer is rebuilt");
  assert.match(String(out), /14 ديسمبر/, `the day the patient asked for is named: ${out}`);
  assert.match(String(out), /مفيش مواعيد فاضية/, "and it says that day has nothing free");
  assert.match(String(out), /أقرب مواعيد/, "before offering the nearest one");
});

test("a complaint that starts with من الأول does not reopen a chat staff took over", async () => {
  assert.equal(isFreshBookingIntent("من الأول قلتلكم مش راضي"), false);
  assert.equal(isFreshBookingIntent("من الأول عايز أحجز"), true, "with a booking word after it, it still counts");
  assert.equal(isFreshBookingIntent("أريد أحجز"), true);
  assert.equal(isFreshBookingIntent("عايز أحجز"), true);

  const phone = "+201000001013";
  await say(clinic.id, phone, "السلام عليكم");
  setHumanTakeover(phone, true, clinic.id);
  await say(clinic.id, phone, "من الأول قلتلكم مش راضي");
  assert.equal(getConversationState(phone, clinic.id)?.human_takeover, true, "the chat stays with staff");
});

test("a specialty question is answered as a specialty, and so is one outside the list", async () => {
  assert.equal(missingSpecialtyMention(clinic, "فيه دكتور عيون بكرة؟"), "عيون", "a question about a specialty");
  assert.equal(missingSpecialtyMention(clinic, "عايز دكتور بيطري"), "بيطري", "a specialty by its shape");

  const question = await say(clinic.id, "+201000001014", "فيه دكتور عيون بكرة؟");
  assert.match(question, /تخصص عيون/, `the question gets the specialty answer: ${question}`);
  assert.doesNotMatch(question, /طبيب بالاسم ده/, "not the wrong-name sentence");

  const outside = await say(clinic.id, "+201000001015", "عايز دكتور بيطري");
  assert.match(outside, /تخصص بيطري/, `a specialty outside the list is still a specialty: ${outside}`);
});

test("a one-doctor clinic asks about that doctor, not which doctor", async () => {
  const solo = createClinic({
    name: "عيادة طبيب واحد ١٧",
    address: "شارع ٩",
    phone: "+201000001004",
    slug: "r17-solo",
    status: "active",
    working_hours: WORKING,
    slot_minutes: 20,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. الاختبار", specialty: "أسنان" }],
  });
  const res = await request(app)
    .post("/internal/event")
    .set("x-internal-token", TOKEN)
    .send({
      type: "message.created",
      payload: { clinic_id: solo.id, phone: "+201000001016", msgText: "عايز دكتور عيون", isMedia: false, kind: "text", ts: new Date().toISOString() },
    });
  const reply = String(res.body?.reply ?? "");
  assert.match(reply, /تخصص عيون/, `the specialty is named: ${reply}`);
  assert.match(reply, /تحب أحجزلك معاه/, `the closing line is about that one doctor: ${reply}`);
  assert.doesNotMatch(reply, /تحب تحجز مع مين/, "not a choice that does not exist");
});

test("a bare yes with no name is finished by the name, without a second yes", async () => {
  const phone = "+201000001017";
  propose = { start_at: "2026-12-21T11:00:00", end_at: "2026-12-21T11:20:00" };
  patientName = null;
  await say(clinic.id, phone, "عايز أحجز مع د. الاختبار");
  // 2026-12-15: a bare yes to a list of times asks which one, so the patient names a time from that
  // list first; the name question comes next and finishes it, which is what this test is about.
  const offeredDay = (getConversationState(phone, clinic.id)?.context as { offeredSlots?: { day?: string } })
    ?.offeredSlots?.day;
  const askedWhich = await say(clinic.id, phone, "أيوه");
  assert.match(askedWhich, /أنهي وقت|which time/i, `a bare yes to a list asks which time: ${askedWhich}`);
  const askedName = await say(clinic.id, phone, "الساعة 9:00");
  assert.match(askedName, /اسم حضرتك|your name/i, `the name is asked for: ${askedName}`);
  assert.equal(listAppointments({ clinicId: clinic.id }).filter((a) => a.phone.includes("1017")).length, 0, "nothing written yet");

  const done = await say(clinic.id, phone, "أحمد حسن");
  assert.match(done, /تم حجز موعدك|booked/, `the name completes the booking: ${done}`);
  const mine = listAppointments({ clinicId: clinic.id }).filter((a) => a.phone.includes("1017"));
  assert.equal(mine.length, 1);
  // The time the patient named, on the day the engine offered it: a bare yes no longer reaches into
  // the model's proposal (2026-12-15). The day is asserted in full, so a right time on the wrong day
  // cannot pass.
  assert.equal(mine[0].start_at, `${offeredDay}T09:00:00`, `the time the patient named, on the day offered: ${mine[0].start_at}`);
  assert.equal(mine[0].name, "أحمد حسن");
  patientName = "سارة علي";
});

test("a first offered time taken between the refusal and the yes is re-offered, not swapped", async () => {
  const phone = "+201000001018";
  propose = { start_at: "2026-12-23T10:00:00", end_at: "2026-12-23T10:20:00" };
  createAppointment({
    clinic_id: clinic.id,
    phone: "+201000001019",
    name: "مريض تاني",
    doctor_name: "د. الاختبار",
    start_at: "2026-12-23T10:00",
    end_at: "2026-12-23T10:20",
    status: "confirmed",
  });
  const refusal = await say(clinic.id, phone, "عايز أحجز مع د. الاختبار 2026-12-23");
  assert.match(refusal, /09:00|9:00/, `the refusal offers 9:00: ${refusal}`);

  // The operator takes the first time the refusal printed, before the patient answers.
  createAppointment({
    clinic_id: clinic.id,
    phone: "+201000001020",
    name: "مريض تالت",
    doctor_name: "د. الاختبار",
    start_at: "2026-12-23T09:00",
    end_at: "2026-12-23T09:20",
    status: "confirmed",
  });

  // 2026-12-15: the yes over a list asks which time; the patient names the first time the bot
  // offered, and that is the one that went in the meantime. Nothing is swapped for the next one.
  const askedWhich = await say(clinic.id, phone, "أيوه");
  assert.match(askedWhich, /أنهي وقت|which time/i, `a bare yes to a list asks which time: ${askedWhich}`);
  const answer = await say(clinic.id, phone, "الساعة 9:00");
  assert.match(answer, /اتحجز قبل رسالتك|was taken a moment ago/, `the yes says the time went: ${answer}`);
  assert.equal(
    listAppointments({ clinicId: clinic.id }).filter((a) => a.phone.includes("1018")).length,
    0,
    "nothing was booked on the patient's behalf",
  );
});
