/**
 * Round 68 (2026-12-15, verifier's Arabic runs): the Arabic path has to reach the same states as
 * English for the same meaning.
 *
 * The verifier's live Arabic runs on 4d8d7405 showed the state machine never leaving "welcome":
 * 3 completed runs, 0 bookings, not one write or commit line. An Arabic patient who asks for a
 * time, is told it is taken, and says «أيوه احجزه برضه» got nothing. And the printed offer list
 * still jumped day in Arabic (turn 2 offeredDay 2026-12-16, turn 3 offeredDay 2026-12-15) while the
 * same conversation stayed in "welcome".
 *
 * These tests are red on 4d8d7405: the state never becomes choosing_slot, the offer day moves, and
 * the name turn writes a slot the patient never named.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r68-"));
process.env.DB_PATH = path.join(work, "r68.db");
process.env.PORTAL_SESSION_SECRET = "r68-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r68-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.LLM_API_KEY = "test-key";
process.env.LLM_RETRY_MAX_MS = "100";

import { getDbInstance } from "../src/db.js";
import { createClinic, type Clinic } from "../src/db/clinic.js";
import { createAppointment, listAppointments } from "../src/db/appointment.js";
import { getConversationState } from "../src/db/conversationState.js";
import { listAvailableSlots, nowNaiveInZone } from "../src/booking.js";
import { createApp } from "../src/server.js";
import { setEngineNow } from "@ai-front-desk/contracts";
import type { Express } from "express";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "22:00"]];
  return acc;
}, {});

let app: Express;
let clinic: Clinic;
let llm: Server | undefined;
let reply = "";
let slot: { start_at: string; end_at: string } | null = null;
let intent = "book";

const tomorrow = () =>
  new Date(Date.parse(`${nowNaiveInZone("Africa/Cairo").slice(0, 10)}T00:00:00Z`) + 86_400_000)
    .toISOString()
    .slice(0, 10);

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      const content = JSON.stringify({
        intent,
        confidence: 0.95,
        action: slot ? "book-something" : "reply",
        patient_name: null,
        doctor_name: null,
        slot,
        reason: null,
        reply,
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

const mine = (phone: string) => listAppointments({ clinicId: clinic.id }).filter((a) => a.phone === phone);
const ctxOf = (phone: string) =>
  (getConversationState(phone, clinic.id)?.context ?? {}) as {
    offeredSlots?: { day?: string; times?: string[] };
    chosenSlot?: { start_at?: string; source?: string };
    proposedSlot?: { start_at?: string };
  };
const stateOf = (phone: string) => getConversationState(phone, clinic.id)?.state;

before(async () => {
  // Pin the clock (2026-12-16). This fixture computes tomorrow() from the engine's notion of now and
  // drives day-relative messages («بكرة», «الأربع»), so it used to pass or fail depending on when it
  // ran. Tuesday 15 December 2026, 09:00 Cairo is the date the live trace came from and the only one
  // on which this file's weekday words and its printed dates agree: tomorrow is Wednesday
  // 16 December, which is what the replies below print, and «الأربع» resolves to the same 16 December.
  setEngineNow(new Date("2026-12-15T07:00:00Z"));
  await startLlmStub();
  getDbInstance();
  app = createApp();
  clinic = createClinic({
    name: "عيادة الثمانية والستين",
    address: "شارع الجمهورية",
    phone: "+201000009068",
    slug: "r68",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. النور", specialty: "باطنة" }],
  });
});

after(() => {
  setEngineNow(null);
  llm?.close();
  rmSync(work, { recursive: true, force: true });
});

test("Arabic: asking for a taken time and saying «أيوه احجزه برضه» reaches choosing_slot", async () => {
  const phone = "+201000009070";
  const day = tomorrow();

  reply = "بكرة عندي 9:00 و9:30 و10:00. تحب أنهي وقت؟";
  slot = null;
  await say(clinic.id, phone, "عايز أحجز بكرة");
  assert.equal(stateOf(phone), "choosing_slot", `the Arabic opening turn enters choosing_slot: ${stateOf(phone)}`);
  assert.equal(ctxOf(phone).offeredSlots?.day, day, `the offer list is on the day asked for: ${JSON.stringify(ctxOf(phone).offeredSlots)}`);

  reply = "5:30 اتحجز خلاص. عندي 5:00 أو 6:00 أو 6:30، تحب أنهي وقت؟";
  slot = null;
  await say(clinic.id, phone, "خليها 5:30");
  assert.equal(stateOf(phone), "choosing_slot", `still choosing after a taken time: ${stateOf(phone)}`);

  reply = "أنهي وقت تحب: 5:00 ولا 6:00 ولا 6:30؟ واسمك إيه؟";
  slot = null;
  const yes = await say(clinic.id, phone, "أيوه احجزه برضه");
  assert.equal(stateOf(phone), "choosing_slot", `a bare Arabic yes keeps the flow in choosing_slot: ${stateOf(phone)}`);
  assert.equal(mine(phone).length, 0, `and books nothing: ${JSON.stringify(mine(phone))}`);
  assert.match(yes, /وقت|الساعة|أنهي/, `the reply asks which time: ${yes}`);
  assert.equal(
    ctxOf(phone).offeredSlots?.day,
    day,
    `the offer list keeps the day the patient saw: ${JSON.stringify(ctxOf(phone).offeredSlots)}`,
  );

  // The name turn: the model hands 18:00, the patient's message names no time.
  reply = "تمام، أحجزلك 6:00.";
  slot = { start_at: `${day}T18:00:00`, end_at: `${day}T18:30:00` };
  const named = await say(clinic.id, phone, "أحمد حسن");
  slot = null;
  assert.equal(mine(phone).length, 0, `Arabic: a name writes nothing: ${JSON.stringify(mine(phone))} / reply: ${named}`);
  assert.equal(ctxOf(phone).chosenSlot?.start_at ?? null, null, "and records nothing");
  assert.equal(ctxOf(phone).offeredSlots?.day, day, "the offer day is still the one the patient saw");
  assert.match(named, /وقت|الساعة|أنهي/, `and asks which time: ${named}`);
});

test("Arabic: a named time is recorded from the patient's words and the name completes it", async () => {
  const phone = "+201000009071";
  const day = tomorrow();

  reply = "تمام، عندي 7:00 مساءً. اسم حضرتك إيه؟";
  slot = null;
  await say(clinic.id, phone, "عايز أحجز بكرة الساعة 7 مساءً");
  assert.equal(ctxOf(phone).chosenSlot?.start_at, `${day}T19:00:00`, `the named time is recorded: ${JSON.stringify(ctxOf(phone).chosenSlot)}`);
  assert.equal(ctxOf(phone).chosenSlot?.source, "named");

  reply = "تمام.";
  slot = { start_at: `${day}T19:00:00`, end_at: `${day}T19:30:00` };
  await say(clinic.id, phone, "منى إبراهيم");
  slot = null;
  const appts = mine(phone);
  assert.equal(appts.length, 1, `the recorded choice is written: ${JSON.stringify(appts)}`);
  assert.equal(appts[0].start_at, `${day}T19:00:00`);
});

test("Arabic: a low-confidence model reply does not drop the day the patient is choosing from", async () => {
  const phone = "+201000009072";
  const day = tomorrow();

  reply = "بكرة عندي 9:00 و9:30 و10:00. تحب أنهي وقت؟";
  slot = null;
  await say(clinic.id, phone, "عايز أحجز بكرة");
  assert.equal(ctxOf(phone).offeredSlots?.day, day);

  // The model answers with a question of its own and prints times, naming no day. The list must not
  // move to today: on the verifier's run it jumped from 2026-12-16 to 2026-12-15 here.
  intent = "query";
  reply = "عندي كذا وقت متاح: 1:00 و1:30 و2:00. تحب أنهي؟";
  slot = null;
  await say(clinic.id, phone, "طب إيه المتاح تاني؟");
  intent = "book";
  assert.equal(
    ctxOf(phone).offeredSlots?.day,
    day,
    `the offer list keeps its day: ${JSON.stringify(ctxOf(phone).offeredSlots)}`,
  );
});

test("Arabic: a name turn does not move the offer list to another day", async () => {
  const phone = "+201000009073";
  const day = tomorrow();

  reply = "بكرة عندي 5:00 و6:00 و6:30. تحب أنهي وقت؟";
  slot = null;
  await say(clinic.id, phone, "عايز أحجز بكرة");
  assert.equal(ctxOf(phone).offeredSlots?.day, day, `offered on the day asked for: ${JSON.stringify(ctxOf(phone).offeredSlots)}`);

  // The name turn, with a model reply that prints today's times. The patient's message names no day,
  // so the list they are choosing from must stay on the day they were shown: the verifier's run
  // moved it from 2026-12-16 to 2026-12-15 exactly here.
  reply = "عندي 19:30 و20:00 و20:30 متاح كمان.";
  slot = null;
  await say(clinic.id, phone, "أحمد حسن");
  assert.equal(
    ctxOf(phone).offeredSlots?.day,
    day,
    `the offer list keeps the day the patient saw: ${JSON.stringify(ctxOf(phone).offeredSlots)}`,
  );
  assert.equal(mine(phone).length, 0, "and nothing was booked");
});

test("Arabic: the live shape — a genuinely taken time, «أيوه احجزه برضه», then a name", async () => {
  const phone = "+201000009074";
  const day = tomorrow();

  // Someone else holds 5:30, exactly as in the live run.
  createAppointment({
    clinic_id: clinic.id,
    phone: "+201000009099",
    name: "مريض تاني",
    start_at: `${day}T17:30:00`,
    end_at: `${day}T18:00:00`,
    status: "confirmed",
  } as never);

  // The patient asks for 5:30 and is told it is gone, with the nearest times printed.
  reply = "5:30 اتحجز خلاص. عندي 6:00 أو 6:30 أو 7:00، تحب أنهي وقت؟";
  slot = null;
  const first = await say(clinic.id, phone, "عايز أحجز بكرة الساعة 5:30");
  assert.doesNotMatch(first, /تم حجز|booked/, `nothing is booked on the asking turn: ${first}`);
  assert.equal(mine(phone).length, 0, "and no row for this patient");
  // The alternatives printed for a time that is gone must belong to the day the patient asked for.
  // On the verifier's Arabic run this re-offer moved the list to today (2026-12-15) while the
  // patient was choosing from Wednesday 2026-12-16.
  assert.equal(
    ctxOf(phone).offeredSlots?.day,
    day,
    `the re-offer keeps the day the patient asked for: ${JSON.stringify(ctxOf(phone).offeredSlots)} / reply: ${first}`,
  );

  // A bare Arabic yes to a list is a question back.
  reply = "أنهي وقت تحب: 6:00 ولا 6:30 ولا 7:00؟ واسمك إيه؟";
  slot = null;
  const yes = await say(clinic.id, phone, "أيوه احجزه برضه");
  assert.equal(mine(phone).length, 0, `a bare yes books nothing: ${JSON.stringify(mine(phone))} / reply: ${yes}`);
  assert.match(yes, /وقت|الساعة|أنهي/, `it asks which time: ${yes}`);

  // The name turn, with the model handing the taken time back.
  reply = "تمام، أحجزلك 5:30.";
  slot = { start_at: `${day}T17:30:00`, end_at: `${day}T18:00:00` };
  const named = await say(clinic.id, phone, "أحمد حسن");
  slot = null;
  assert.equal(mine(phone).length, 0, `the name books nothing: ${JSON.stringify(mine(phone))} / reply: ${named}`);
  assert.match(named, /وقت|الساعة|أنهي|متاح/, `it asks which time instead: ${named}`);
  const st = stateOf(phone);
  assert.notEqual(st, "done", `the conversation did not finish on a booking that never happened: ${st}`);
});

test("Arabic: the times offered belong to the day the list says", async () => {
  const phone = "+201000009075";
  const day = tomorrow();

  // Tomorrow's late evening is taken, so a time that is free tonight is NOT free on the day the
  // patient is choosing from. This is the verifier's shape: 17:00/18:00/18:30 on Wednesday, then
  // 20:00/20:30 offered under the same Wednesday label, which were tonight's times.
  for (const t of ["20:00", "20:30", "21:00"]) {
    createAppointment({
      clinic_id: clinic.id,
      phone: `+20100000909${t.slice(0, 2)}`,
      name: "مريض تاني",
      start_at: `${day}T${t}:00`,
      end_at: `${day}T${t.slice(0, 2)}:30:00`,
      status: "confirmed",
    } as never);
  }

  reply = "بكرة عندي 5:00 و6:00 و6:30. تحب أنهي وقت؟";
  slot = null;
  await say(clinic.id, phone, "عايز أحجز بكرة");

  // A reply that prints tonight's times, on a turn whose message names no day.
  reply = "عندي 20:00 و20:30 متاح كمان.";
  slot = null;
  await say(clinic.id, phone, "أحمد حسن");

  const offered = ctxOf(phone).offeredSlots;
  assert.ok(offered?.day, `a list is still on the table: ${JSON.stringify(offered)}`);
  const free = listAvailableSlots(String(offered!.day), clinic, null).map((s2) => s2.start_at.slice(11, 16));
  for (const t of offered!.times ?? []) {
    assert.ok(
      free.includes(t),
      `every offered time is free on the day the list names (${offered!.day}): ${t} is not in ${JSON.stringify(free.slice(0, 8))}`,
    );
  }
});

test("Arabic: a bare yes to a list never turns the first time into a confirmation", async () => {
  const phone = "+201000009076";
  const day = tomorrow();

  reply = "بكرة عندي 5:00 و6:00 و6:30. تحب أنهي وقت؟";
  slot = null;
  await say(clinic.id, phone, "عايز أحجز بكرة");
  assert.equal(ctxOf(phone).offeredSlots?.times?.length, 3, `a list of three is on the table: ${JSON.stringify(ctxOf(phone).offeredSlots)}`);

  reply = "أنهي وقت تحب؟";
  slot = null;
  const yes = await say(clinic.id, phone, "أيوه احجزه برضه");
  assert.equal(mine(phone).length, 0, `nothing is booked on a bare yes: ${JSON.stringify(mine(phone))}`);
  assert.doesNotMatch(
    yes,
    /أحجزلك[^؟]*الساعة|أثبّت الحجز|تأكيد الحجز/,
    `it does not ask the patient to confirm a time they never named: ${yes}`,
  );
  assert.equal(ctxOf(phone).chosenSlot?.start_at ?? null, null, "and nothing is recorded as chosen");
  assert.equal(ctxOf(phone).proposedSlot?.start_at ?? null, null, "and no time is held from the list");
});

test("Arabic: «الأربع» is Wednesday, so the list is on the day the patient asked for", async () => {
  const phone = "+201000009077";
  const wed = (() => {
    const today = nowNaiveInZone("Africa/Cairo").slice(0, 10);
    let d = new Date(`${today}T00:00:00Z`);
    do {
      d = new Date(d.getTime() + 86_400_000);
    } while (d.getUTCDay() !== 3);
    return d.toISOString().slice(0, 10);
  })();

  for (const [i, said] of [
    "عايز كشف أسنان الأربع الساعة 5:30 مساءً",
    "عايز كشف أسنان الأربع",
    "يوم الأربع بعد الضهر",
  ].entries()) {
    const p2 = `${phone}${i}`;
    reply = "تمام، تحب أنهي وقت؟";
    slot = null;
    const out = await say(clinic.id, p2, said);
    const offered = ctxOf(p2).offeredSlots;
    assert.equal(
      offered?.day,
      wed,
      `«${said}» is Wednesday ${wed}, not today: ${JSON.stringify(offered)} / reply: ${out}`,
    );
    assert.doesNotMatch(out, /النهاردة/, `and the reply does not say today: ${out}`);
  }
});

test("Arabic: the bot never claims the patient chose a time the record does not hold", async () => {
  const phone = "+201000009078";
  const day = tomorrow();

  reply = "بكرة عندي 5:00 و6:00 و6:30. تحب أنهي وقت؟";
  slot = null;
  await say(clinic.id, phone, "عايز أحجز بكرة");

  reply = "إنت طلبت 5:00 مساءً. أأكدهولك؟ وأحطه باسم مين؟";
  slot = null;
  const said = await say(clinic.id, phone, "أيوه احجزه برضه");
  assert.doesNotMatch(
    said,
    /(?:إنت|انت|حضرتك)\s*طلبت|اخترت\s*الساعة/,
    `the reply does not tell the patient they asked for a time they did not name: ${said}`,
  );
  assert.match(said, /أنهي|وقت|الساعة/, `it asks which time instead: ${said}`);
  assert.equal(mine(phone).length, 0, "and nothing is booked");
  assert.equal(ctxOf(phone).chosenSlot?.start_at ?? null, null, "and nothing is recorded as chosen");

});

test("Arabic: a patient who only says «أيوه» converges instead of looping", async () => {
  const phone = "+201000009080";
  const day = tomorrow();

  reply = "بكرة عندي 5:00 و6:00 و6:30. تحب أنهي وقت؟";
  slot = null;
  await say(clinic.id, phone, "عايز أحجز بكرة");

  const replies: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    reply = "من فضلك ما اسمك الكريم لتأكيد الحجز؟";
    slot = null;
    replies.push(await say(clinic.id, phone, "أيوه"));
    assert.equal(
      mine(phone).length,
      0,
      `nothing is written while the patient only affirms: ${JSON.stringify(mine(phone))}`,
    );
  }
  const said = replies.join(" | ");
  assert.doesNotMatch(said, /اسمك الكريم|ما اسمك/, `the name is not asked before a time exists: ${said}`);
  assert.equal(new Set(replies).size, replies.length, `no question is repeated verbatim: ${said}`);
  const numbered = replies.find((r) => /اكتبلي رقم الوقت/.test(r));
  assert.ok(numbered, `one of the answers offers a numbered list the patient can answer: ${said}`);
  assert.equal(ctxOf(phone).chosenSlot?.start_at ?? null, null, "and no choice was recorded from a bare yes");

  reply = "تمام.";
  slot = null;
  const offered = ctxOf(phone).offeredSlots;
  const pick = offered?.times?.[1] ?? "09:30";
  const afterNumber = await say(clinic.id, phone, "2");
  assert.equal(
    ctxOf(phone).chosenSlot?.start_at,
    `${day}T${pick}:00`,
    `the number is the time the patient named: ${JSON.stringify(ctxOf(phone).chosenSlot)} / reply: ${afterNumber}`,
  );
  // The name comes after a time exists, and completes it.
  reply = "تمام.";
  slot = null;
  const named = await say(clinic.id, phone, "أحمد حسن");
  const appts = mine(phone);
  assert.equal(appts.length, 1, `the numbered time is booked: ${JSON.stringify(appts)} / reply: ${named}`);
  assert.equal(appts[0].start_at, `${day}T${pick}:00`, "exactly the time the patient numbered");
});

test("Arabic: the times a patient is choosing from do not change between turns", async () => {
  const phone = "+201000009081";
  const day = tomorrow();

  reply = "أقرب مواعيد فاضية: 6:00 مساءً، 6:30 مساءً، 7:00 مساءً. تحب أنهي واحد؟";
  slot = null;
  await say(clinic.id, phone, "عايز أحجز بكرة بالليل");
  const first = ctxOf(phone).offeredSlots;
  assert.ok(first?.times?.length, `a list is on the table: ${JSON.stringify(first)}`);

  // The live wording, which names no day at all: «النهاردة» is the drift itself.
  // 20:30 is taken on the frozen day and free tonight, so a build that falls back to today keeps the
  // model's time and says «النهاردة», while a build that keeps the frozen day must rebuild the reply.
  createAppointment({
    clinic_id: clinic.id,
    phone: "+201000009097",
    name: "مريض تاني",
    start_at: `${day}T20:30:00`,
    end_at: `${day}T21:00:00`,
    status: "confirmed",
  } as never);
  reply = "أقرب مواعيد متاحة النهاردة: 20:30. تحب أحجزلك في أنهي واحد؟";
  slot = null;
  const out = await say(clinic.id, phone, "أحمد حسن");
  const second = ctxOf(phone).offeredSlots;
  assert.deepEqual(second?.times, first?.times, `the same times on the same day: ${JSON.stringify({ first, second })} / ${out}`);
  assert.equal(second?.day, first?.day, "and the same day");
  // The day word in the reply must match the day being booked: «النهاردة» on a list for tomorrow is
  // how the live run offered tonight's times and then booked Wednesday.
  if (second?.day !== nowNaiveInZone("Africa/Cairo").slice(0, 10)) {
    assert.doesNotMatch(out, /النهاردة/, `the reply's day word matches the day it is offering: ${out}`);
  }

  reply = "تمام.";
  slot = null;
  const pick = String(first!.times![1]);
  const after = await say(clinic.id, phone, "2");
  assert.equal(
    ctxOf(phone).chosenSlot?.start_at,
    `${day}T${pick}:00`,
    `the number is the second time of the list the patient saw: ${JSON.stringify(ctxOf(phone).chosenSlot)} / ${after}`,
  );
});

test("Arabic: a stray number after a booking is a follow-up, not a menu choice", async () => {
  const phone = "+201000009082";
  const day = tomorrow();

  reply = "بكرة عندي 9:00 و9:30 و10:00. تحب أنهي وقت؟";
  slot = null;
  await say(clinic.id, phone, "عايز أحجز بكرة");
  // The numbered route books: a number is the patient naming that time.
  reply = "تمام.";
  slot = null;
  await say(clinic.id, phone, "2");
  reply = "تمام.";
  slot = null;
  await say(clinic.id, phone, "أحمد حسن");
  const booked = mine(phone);
  assert.equal(booked.length, 1, `the booking happened first: ${JSON.stringify(booked)} / ${stateOf(phone)}`);

  reply = "مش فاهم قصدك برقم 2.";
  slot = null;
  const said = await say(clinic.id, phone, "2");
  assert.doesNotMatch(said, /مش فاهم|قصدك/, `the bot does not disown a number it asked for: ${said}`);
  assert.match(said, /حجزك|موعدك/, `it answers with the booking instead: ${said}`);
  assert.equal(mine(phone).length, 1, "and nothing new is written");
});

test("Arabic: a name turn that prints one time does not narrow the list", async () => {
  const phone = "+201000009088";
  const day = tomorrow();

  // Three times on the table, as the live run had them.
  reply = "أقرب مواعيد فاضية: 6:00 مساءً، 6:30 مساءً، 7:00 مساءً. تحب أنهي واحد؟";
  slot = null;
  await say(clinic.id, phone, "عايز أحجز بكرة بالليل");
  const first = ctxOf(phone).offeredSlots;
  assert.equal(first?.times?.length, 3, `three times on the table: ${JSON.stringify(first)}`);

  // The name turn, with a model reply that prints ONE of them. The list must not collapse: the live
  // trace was [choice] offer-list {times:["18:00"], previous:["18:00","18:30","19:00"]}.
  reply = "أحجزلك الأربعاء 16 ديسمبر الساعة 6:00 مساءً؟ رد بـ \"أيوه\" وأنا أثبّت الحجز.";
  slot = null;
  const out = await say(clinic.id, phone, "أحمد حسن");
  const after = ctxOf(phone).offeredSlots;
  assert.deepEqual(
    after?.times,
    first?.times,
    `the list is not narrowed by the name turn: ${JSON.stringify({ first, after })} / ${out}`,
  );
  assert.equal(after?.day, first?.day, "on the same day");

  // And the number the patient answers points at the list they saw.
  reply = "تمام.";
  slot = null;
  const pick = String(first!.times![1]);
  const numbered = await say(clinic.id, phone, "2");
  assert.equal(
    ctxOf(phone).chosenSlot?.start_at,
    `${day}T${pick}:00`,
    `«2» is the second time of the list the patient saw: ${JSON.stringify(ctxOf(phone).chosenSlot)} / ${numbered}`,
  );
});

test("Arabic: a name turn never narrows the list, however many times the reply prints", async () => {
  const day = tomorrow();
  const variants: Array<{ label: string; reply: string; count: number }> = [
    { label: "one time printed", reply: "أحجزلك الأربعاء 16 ديسمبر الساعة 6:00 مساءً؟", count: 1 },
    { label: "two times printed", reply: "تمام يا أستاذ أحمد، تحب تحجز الساعة 6:00 مساءً ولا 6:30 مساءً؟", count: 2 },
    {
      label: "all three printed",
      reply: "عندي 6:00 مساءً و6:30 مساءً و7:00 مساءً. تحب أنهي واحد؟",
      count: 3,
    },
  ];

  for (const [i, v] of variants.entries()) {
    const phone = `+20100000909${i}`;
    reply = "أقرب مواعيد فاضية: 6:00 مساءً، 6:30 مساءً، 7:00 مساءً. تحب أنهي واحد؟";
    slot = null;
    await say(clinic.id, phone, "عايز أحجز بكرة بالليل");
    const first = ctxOf(phone).offeredSlots;
    assert.equal(first?.times?.length, 3, `three times on the table (${v.label}): ${JSON.stringify(first)}`);

    reply = v.reply;
    slot = null;
    const out = await say(clinic.id, phone, "أحمد حسن");
    const after = ctxOf(phone).offeredSlots;
    assert.deepEqual(
      after?.times,
      first?.times,
      `${v.label}: the list is the patient's menu and a reply does not rewrite it: ${JSON.stringify({ first, after })} / ${out}`,
    );
    assert.equal(after?.day, first?.day, `${v.label}: on the same day`);
    assert.equal(mine(phone).length, 0, `${v.label}: and nothing was booked`);
  }
});
