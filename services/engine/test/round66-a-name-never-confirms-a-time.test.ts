/**
 * Round 66 (2026-12-15, final acceptance): a name alone never confirms a time.
 *
 * Live: a patient asked for 5:30, was told it was taken with alternatives, said "book it anyway",
 * then gave their name — and the engine booked 5:00 PM, the first alternative it had offered, a
 * time the patient never chose. A patient who asked for 5:30 sits in the clinic's day at 5:00.
 *
 * The rule: a booking is only written for a time the patient actually chose. If the last message
 * did not select one of the offered times — "book it anyway", "any time", a bare name — the engine
 * asks which one. It never picks the first.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r66-"));
process.env.DB_PATH = path.join(work, "r66.db");
process.env.PORTAL_SESSION_SECRET = "r66-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r66-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.LLM_API_KEY = "test-key";
process.env.LLM_RETRY_MAX_MS = "100";

import { getDbInstance } from "../src/db.js";
import { createClinic, type Clinic } from "../src/db/clinic.js";
import { createAppointment, listAppointments } from "../src/db/appointment.js";
import { nowNaiveInZone } from "../src/booking.js";
import { createApp } from "../src/server.js";
import { Conversation } from "../src/conversation.js";
import type { Express } from "express";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "22:00"]];
  return acc;
}, {});

let app: Express;
let llm: Server | undefined;

type ModelTurn = {
  action?: "reply" | "book-something";
  slot?: { start_at: string; end_at: string } | null;
  reply: string;
  patient_name?: string | null;
};
let script: Record<string, ModelTurn> = {};
/** The next turn that contains this text gets a 500, the way a real provider glitches. */
let failOnce: string | null = null;

const tomorrow = () =>
  new Date(Date.parse(`${nowNaiveInZone("Africa/Cairo").slice(0, 10)}T00:00:00Z`) + 86_400_000)
    .toISOString()
    .slice(0, 10);

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (failOnce && raw.includes(failOnce)) {
        failOnce = null;
        res.statusCode = 500;
        res.end(JSON.stringify({ error: { message: "provider glitch" } }));
        return;
      }
      let turn: ModelTurn = { reply: "تمام." };
      let bestEnd = -1;
      let bestLen = 0;
      for (const [patientText, candidate] of Object.entries(script)) {
        const seen = raw.lastIndexOf(patientText);
        if (seen < 0) continue;
        const end = seen + patientText.length;
        if (end > bestEnd || (end === bestEnd && patientText.length > bestLen)) {
          bestEnd = end;
          bestLen = patientText.length;
          turn = candidate;
        }
      }
      const content = JSON.stringify({
        intent: "book",
        confidence: 0.9,
        action: turn.action ?? "reply",
        patient_name: turn.patient_name ?? null,
        doctor_name: null,
        slot: turn.slot ?? null,
        reason: null,
        reply: turn.reply,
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

const say = async (clinic: Clinic, phone: string, text: string) => {
  const res = await request(app)
    .post("/internal/event")
    .set("x-internal-token", TOKEN)
    .send({
      type: "message.created",
      payload: { clinic_id: clinic.id, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() },
    });
  assert.equal(res.status, 200, "the turn is served");
  return String(res.body?.reply ?? "");
};

const rowsFor = (clinic: Clinic, phone: string) =>
  listAppointments({ clinicId: clinic.id }).filter((a) => a.phone === phone);

const newClinic = (slug: string, phone: string, doctors = [{ name: "د. سامي", specialty: "باطنة" }]) =>
  createClinic({
    name: `عيادة ${slug}`,
    address: "شارع الجمهورية",
    phone,
    slug,
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors,
  });

before(async () => {
  await startLlmStub();
  getDbInstance();
  app = createApp();
});

after(() => {
  llm?.close();
  rmSync(work, { recursive: true, force: true });
});

test("Arabic: 5:30 taken, 'book it anyway', then a name — nothing is booked at 5:00", async () => {
  const clinic = newClinic("r66-ar", "+201000009985");
  const phone = "+201000009085";
  const day = tomorrow();
  // 5:30 is genuinely taken by another patient.
  createAppointment({
    clinic_id: clinic.id,
    phone: "+201000009999",
    name: "مريض تاني",
    doctor_name: "د. سامي",
    start_at: `${day}T17:30:00`,
    end_at: `${day}T18:00:00`,
    status: "confirmed",
  });

  // The live sequence: the model does what a real model did — on "book it anyway" and on the name it
  // proposes the FIRST alternative the engine offered, a time the patient never chose.
  script = {
    "عايز أحجز بكرة": { reply: "تحب أنهي وقت؟" },
    "الساعة 5:30": {
      slot: { start_at: `${day}T17:30:00`, end_at: `${day}T18:00:00` },
      reply: "تمام، الساعة 5:30 متاحة.",
    },
    "احجزها برضو": { slot: { start_at: `${day}T09:00:00`, end_at: `${day}T09:30:00` }, reply: "تمام، الساعة 9:00 متاحة." },
    "اسمي أحمد": { slot: { start_at: `${day}T09:00:00`, end_at: `${day}T09:30:00` }, reply: "تمام." },
    "الساعة 9:30": { slot: { start_at: `${day}T09:30:00`, end_at: `${day}T10:00:00` }, reply: "تمام، الساعة 9:30 متاحة." },
  };

  await say(clinic, phone, "عايز أحجز بكرة");
  const taken = await say(clinic, phone, "الساعة 5:30");
  assert.match(taken, /5:30|٥:٣٠/, `the refusal names the time asked for: ${taken}`);

  await say(clinic, phone, "احجزها برضو");
  const named = await say(clinic, phone, "اسمي أحمد");

  const rows = rowsFor(clinic, phone);
  assert.equal(rows.length, 0, `a time the patient never chose was booked: ${JSON.stringify(rows)} / reply: ${named}`);
  assert.doesNotMatch(named, /تم حجز/, `nothing is claimed as booked: ${named}`);
  assert.match(named, /أنهي وقت/, `the patient is asked which time: ${named}`);

  // The patient now chooses 9:30 themselves, and that is what is written.
  const booked = await say(clinic, phone, "الساعة 9:30");
  assert.match(booked, /تم حجز موعدك/, `the time the patient named is booked: ${booked}`);
  const after = rowsFor(clinic, phone);
  assert.equal(after.length, 1, `one appointment: ${JSON.stringify(after)}`);
  assert.equal(after[0].start_at, `${day}T09:30:00`, "at 9:30, the time the patient named");
});

test("English: same sequence, same rule", async () => {
  const clinic = newClinic("r66-en", "+201000009986");
  const phone = "+201000009086";
  const day = tomorrow();
  createAppointment({
    clinic_id: clinic.id,
    phone: "+201000009998",
    name: "Another Patient",
    doctor_name: "د. سامي",
    start_at: `${day}T17:30:00`,
    end_at: `${day}T18:00:00`,
    status: "confirmed",
  });

  script = {
    "I want to book tomorrow": { reply: "Which time suits you?" },
    "5:30": { slot: { start_at: `${day}T17:30:00`, end_at: `${day}T18:00:00` }, reply: "5:30 is available." },
    // The live shape: the model picks the first alternative the bot printed (6:00 PM is one of the
    // three the refusal offered), which is a time the patient never named.
    // The live model-up shape: the model writes the confirming sentence itself.
    "book it anyway": {
      action: "book-something",
      slot: { start_at: `${day}T18:00:00`, end_at: `${day}T18:30:00` },
      reply: "Would you like Wednesday at 6:00 PM, 6:30 PM, or 7:00 PM?",
    },
    // The live model-up shape: on the name turn the model comes back, picks the first alternative
    // itself and says it is booking it.
    "my name is Sam": {
      action: "book-something",
      slot: { start_at: `${day}T18:00:00`, end_at: `${day}T18:30:00` },
      reply: "Sure, I can book you for Wednesday at 6:00 PM.",
    },
    "9:30 am tomorrow": { slot: { start_at: `${day}T09:30:00`, end_at: `${day}T10:00:00` }, reply: "9:30 AM is available." },
  };

  await say(clinic, phone, "I want to book tomorrow");
  await say(clinic, phone, "5:30");
  await say(clinic, phone, "book it anyway");
  const named = await say(clinic, phone, "my name is Sam");

  const rows = rowsFor(clinic, phone);
  assert.equal(rows.length, 0, `a time the patient never chose was booked: ${JSON.stringify(rows)} / reply: ${named}`);
  assert.doesNotMatch(named, /is booked|تم حجز/i, `nothing is claimed as booked: ${named}`);
  // The engine asks which time — either its own question or the re-offer after refusing the model's
  // invented time; both are the same answer to the patient.
  assert.match(named, /which (?:time|one|suits)/i, `the patient is asked which time: ${named}`);

  // The patient answers with a time of their own choosing — one of the alternatives they were shown,
  // named by them — and that is what is written. (The Arabic test above answers 9:30; here the engine
  // offered this day's evening times, so the patient names one of those.)
  const booked = await say(clinic, phone, "9:30 am tomorrow");
  assert.match(booked, /is booked/i, `the time the patient named is booked: ${booked}`);
  const after = rowsFor(clinic, phone);
  assert.equal(after.length, 1, `one appointment: ${JSON.stringify(after)}`);
  assert.equal(after[0].start_at, `${day}T09:30:00`, "at 9:30, the time the patient named");
});

test("English: the patient names 9:30 on a turn the model fails — 9:30 is what is written", async () => {
  // The shape that failed live: the "book it anyway" turn hit a provider error, the engine answered
  // with its retry line, and the name that followed was written into the first alternative. A glitch
  // is not a choice, and a hold recovered from one is not a choice either (2026-12-15).
  const clinic = newClinic("r66-glitch", "+201000009987");
  const phone = "+201000009087";
  const day = tomorrow();
  createAppointment({
    clinic_id: clinic.id,
    phone: "+201000009997",
    name: "Another Patient",
    doctor_name: "د. سامي",
    start_at: `${day}T17:30:00`,
    end_at: `${day}T18:00:00`,
    status: "confirmed",
  });

  script = {
    "I want to book tomorrow": { reply: "Which time suits you?" },
    "5:30": { slot: { start_at: `${day}T17:30:00`, end_at: `${day}T18:00:00` }, reply: "5:30 is available." },
    "book it anyway": { slot: { start_at: `${day}T09:00:00`, end_at: `${day}T09:30:00` }, reply: "9:00 AM works." },
    "Ahmed Hassan": {
      slot: { start_at: `${day}T09:00:00`, end_at: `${day}T09:30:00` },
      reply: "Your appointment is booked for tomorrow at 9:00 AM.",
    },
  };

  await say(clinic, phone, "I want to book tomorrow");
  await say(clinic, phone, "5:30");

  // The verifier's exact sequence: the patient's choice turn is the one that glitches.
  failOnce = "9:30 AM works";
  const glitched = await say(clinic, phone, "9:30 AM works");
  assert.doesNotMatch(glitched, /is booked|تم حجز/i, `a glitch claims nothing: ${glitched}`);

  const named = await say(clinic, phone, "Ahmed Hassan");
  const rows = rowsFor(clinic, phone);
  assert.equal(rows.length, 1, `the time the patient named is booked: ${JSON.stringify(rows)} / reply: ${named}`);
  assert.equal(rows[0].start_at, `${day}T09:30:00`, "at 9:30, the time the patient typed on the failed turn");
});

test("English: a failed turn where the patient names nothing holds nothing", async () => {
  const clinic = newClinic("r66-glitch2", "+201000009988");
  const phone = "+201000009088";
  const day = tomorrow();
  createAppointment({
    clinic_id: clinic.id,
    phone: "+201000009996",
    name: "Another Patient",
    doctor_name: "د. سامي",
    start_at: `${day}T17:30:00`,
    end_at: `${day}T18:00:00`,
    status: "confirmed",
  });

  script = {
    "I want to book tomorrow": { reply: "Which time suits you?" },
    "5:30": { slot: { start_at: `${day}T17:30:00`, end_at: `${day}T18:00:00` }, reply: "5:30 is available." },
    "book it anyway": { slot: { start_at: `${day}T09:00:00`, end_at: `${day}T09:30:00` }, reply: "9:00 AM works." },
    "my name is Sam": { slot: { start_at: `${day}T09:00:00`, end_at: `${day}T09:30:00` }, reply: "9:00 AM is available." },
  };

  await say(clinic, phone, "I want to book tomorrow");
  await say(clinic, phone, "5:30");

  // A failed turn that names no time must hold nothing: the alternatives the bot printed are never a
  // source of a held time, so the name that follows cannot complete one (2026-12-15).
  failOnce = "book it anyway";
  await say(clinic, phone, "book it anyway");

  const named = await say(clinic, phone, "my name is Sam");
  const rows = rowsFor(clinic, phone);
  assert.equal(rows.length, 0, `a failed turn with no time named became a booking: ${JSON.stringify(rows)} / reply: ${named}`);
  assert.doesNotMatch(named, /is booked|تم حجز/i, `nothing is claimed as booked: ${named}`);
});

test("the machine itself: a list on the table and a name turn never write a time", async () => {
  // The live model-up shape, at the state machine: the bot printed three times, the model picks one
  // of them on the yes turn and again on the name turn. Neither turn is the patient's choice.
  const commits: Array<{ start_at?: string }> = [];
  const turn = { n: 0 };
  const slot = { start_at: "2026-12-16T18:00:00", end_at: "2026-12-16T18:30:00" };
  const conv = new Conversation({
    llm: async () => {
      turn.n += 1;
      return {
        intent: "book",
        confidence: 0.95,
        action: "book-something",
        slot,
        // The model claims the booking on the name turn, the way it did live.
        reply: turn.n === 1 ? "6:00 PM works." : "Your appointment has been booked for Wednesday at 6:00 PM.",
        // The model knows the name from the yes turn, so the engine asks the confirm question; the
        // patient then answers with the name, not with a yes.
        patient_name: "Ahmed",
        doctor_name: null,
        reason: null,
      } as never;
    },
    validateSlot: () => true,
    patientNamedTime: (m: string) => /\d{1,2}[:.]\d{2}/.test(m),
    patientAccepted: (m: string) => /^(?:yes|yeah|ok|okay|أيوه|تمام)\b/i.test(m.trim()),
    commit: (ctx) => {
      commits.push({ start_at: ctx.proposedSlot?.start_at });
    },
  });
  conv.msgs.push({
    role: "assistant",
    content: "Sorry, 5:30 PM was taken a moment ago. The nearest open times are 6:00 PM, 6:30 PM and 7:00 PM. Which one suits you?",
  });
  conv.setState("choosing_slot");

  await conv.handle("yes book it anyway");
  await conv.handle("Ahmed Hassan");
  assert.equal(
    commits.length,
    0,
    `a time nobody chose was written: ${JSON.stringify(commits)}`,
  );
});
