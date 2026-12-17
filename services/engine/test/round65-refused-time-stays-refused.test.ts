/**
 * Round 65 (2026-12-15, parent): a time the engine refused is not bookable on the next turn.
 *
 * Seen while probing round 64: the engine answered «معلش، مش هقدر أحجز 6:00 مساءً، الوقت ده مش متاح.
 * يوم الأربعاء عندي 9:00 صباحاً…» and then booked 18:00 on the next turn anyway, when the patient
 * gave a name. The refusal held the very time it refused, because the hold is taken from a reply
 * that contains the word «متاح» — and «مش متاح» contains it.
 *
 * The rule pinned here: a refused time is never held, never booked, and the patient is never told
 * two different things about the same time.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r65-"));
process.env.DB_PATH = path.join(work, "r65.db");
process.env.PORTAL_SESSION_SECRET = "r65-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r65-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.LLM_API_KEY = "test-key";
process.env.LLM_RETRY_MAX_MS = "100";

import { getDbInstance } from "../src/db.js";
import { createClinic, type Clinic } from "../src/db/clinic.js";
import { listAppointments } from "../src/db/appointment.js";
import { getConversationState, upsertConversationState } from "../src/db/conversationState.js";
import { nowNaiveInZone } from "../src/booking.js";
import { createApp } from "../src/server.js";
import { setEngineNow } from "@ai-front-desk/contracts";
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

const tomorrow = () =>
  new Date(Date.parse(`${nowNaiveInZone("Africa/Cairo").slice(0, 10)}T00:00:00Z`) + 86_400_000)
    .toISOString()
    .slice(0, 10);

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let turn: ModelTurn = { reply: "تمام." };
      // The patient's latest message decides the answer: latest end position wins, and on a tie the
      // longer key does (so "6 pm tomorrow" is not shadowed by "tomorrow").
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

const newClinic = (slug: string, phone: string) =>
  createClinic({
    name: `عيادة ${slug}`,
    address: "شارع الجمهورية",
    phone,
    slug,
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي", specialty: "باطنة" }],
  });

before(async () => {
  // Pin the clock (2026-12-16, same shape as round54). This fixture computes tomorrow() from the
  // engine's notion of now and then drives day-relative messages («بكرة»), so it used to pass or
  // fail depending on when it ran. A fixed Tuesday morning makes the fixture's tomorrow and the
  // engine's tomorrow the same day (Wednesday 16 December 2026).
  setEngineNow(new Date("2026-12-15T07:00:00Z"));
  await startLlmStub();
  getDbInstance();
  app = createApp();
});

after(() => {
  setEngineNow(null);
  llm?.close();
  rmSync(work, { recursive: true, force: true });
});

test("a named time the clinic can serve is held on the grid, and the model's odd length never reaches a row", async () => {
  const clinic = newClinic("r65-ar", "+201000009975");
  const phone = "+201000009075";
  const day = tomorrow();

  script = {
    "عايز أحجز كشف": { reply: "أهلاً بيك. تحب تحجز أنهي يوم؟" },
    "بكرة": { reply: "بكرة متاح." },
    // The live shape: the patient names a time the engine did not offer, the model proposes it, and
    // the engine refuses it out loud — «مش هقدر أحجز 6:00 مساءً».
    // A slot whose length is off the clinic's grid: the engine refuses it out loud, and the live
    // probe showed it being written on the next turn anyway.
    "الساعة 6 مساءً": {
      slot: { start_at: `${day}T18:00:00`, end_at: `${day}T18:00:30` },
      reply: "تمام، الساعة 6:00 مساءً متاحة.",
    },
    // The name turn, with the model claiming a booking the way it does live.
    "أنا أحمد": { reply: "تم حجز موعدك يا أستاذ/أستاذة." },
  };

  // The script above carries turns for «عايز أحجز كشف» and «بكرة» that this test never used to send,
  // so the engine saw a clock time with no day and no history and correctly held today while the
  // assertion below expects the day the patient names. Send the two turns the script already has
  // (2026-12-16, found while tracing the carried day: the fixture was wrong about its own input).
  await say(clinic, phone, "عايز أحجز كشف");
  await say(clinic, phone, "بكرة");
  const refused = await say(clinic, phone, "الساعة 6 مساءً");

  // REWRITTEN 2026-12-15 (parent's ruling, on the verifier's independent probe). This test used to
  // assert that the engine REFUSES this turn: it was written against a build that answered
  // «مش هقدر أحجز 6:00 مساءً» for a slot whose length came from the model (18:00 to 18:00:30, off the
  // clinic's 30-minute grid). The engine no longer refuses a clock the clinic can serve: it takes the
  // hour from the patient's own words, takes the length from the grid, and tells the patient the time
  // is available. So the assertions now pin the consistency form of the same rule — what the patient
  // was told, what was held and what is written all agree — instead of a refusal that does not happen.
  // The genuine-refusal case is the third subtest below, and round71 covers it end to end.
  assert.doesNotMatch(refused, /تم حجز|حجزت لك/, `the turn does not claim a booking before the name: ${refused}`);
  assert.match(refused, /متاحة/, `the patient is told the time is available: ${refused}`);
  assert.equal(rowsFor(clinic, phone).length, 0, `nothing is written before the name: ${refused}`);
  const held = (getConversationState(phone, clinic.id)?.context as { proposedSlot?: { start_at?: string; end_at?: string } })
    ?.proposedSlot;
  assert.equal(held?.start_at, `${day}T18:00:00`, `the patient's clock is held: ${JSON.stringify(held)}`);
  assert.equal(
    held?.end_at,
    `${day}T18:30:00`,
    `the grid decides the length, never the model's 18:00:30: ${JSON.stringify(held)}`,
  );

  // The patient answers the name question: the refused time must not be written now either.
  const named = await say(clinic, phone, "أنا أحمد");
  const rows = rowsFor(clinic, phone);
  assert.equal(rows.length, 1, `exactly one booking exists: ${JSON.stringify(rows)} / reply: ${named}`);
  assert.equal(rows[0].start_at, `${day}T18:00:00`, `booked at the time the patient was told: ${JSON.stringify(rows)}`);
  assert.equal(
    rows[0].end_at,
    `${day}T18:30:00`,
    `and the model's off-grid 18:00:30 never reached a row: ${JSON.stringify(rows)}`,
  );
});

test("the same in English (rewritten with the Arabic case above, 2026-12-15)", async () => {
  const clinic = newClinic("r65-en", "+201000009976");
  const phone = "+201000009076";
  const day = tomorrow();

  script = {
    "I want to book a check-up": { reply: "Sure — which day suits you?" },
    "tomorrow": { reply: "Tomorrow works." },
    "6 pm tomorrow": {
      slot: { start_at: `${day}T18:00:00`, end_at: `${day}T18:00:30` },
      reply: "6:00 PM tomorrow is available.",
    },
    "My name is Sam": { reply: "Thanks." },
  };

  await say(clinic, phone, "I want to book a check-up");
  await say(clinic, phone, "tomorrow");
  const refused = await say(clinic, phone, "6 pm tomorrow");

  assert.doesNotMatch(refused, /is booked|booked with/i, `the turn does not claim a booking before the name: ${refused}`);
  assert.match(refused, /available/i, `the patient is told the time is available: ${refused}`);
  assert.equal(rowsFor(clinic, phone).length, 0, `nothing is written before the name: ${refused}`);

  const named = await say(clinic, phone, "My name is Sam");
  const rows = rowsFor(clinic, phone);
  assert.equal(rows.length, 1, `exactly one booking exists: ${JSON.stringify(rows)} / reply: ${named}`);
  assert.equal(rows[0].start_at, `${day}T18:00:00`, `booked at the time the patient was told: ${JSON.stringify(rows)}`);
  assert.equal(
    rows[0].end_at,
    `${day}T18:30:00`,
    `and the model's off-grid 18:00:30 never reached a row: ${JSON.stringify(rows)}`,
  );
});

test("a held time the engine already refused is never written, whoever asks for it", async () => {
  const clinic = newClinic("r65-guard", "+201000009977");
  const phone = "+201000009077";
  const day = tomorrow();

  // The state a refused-but-held time leaves behind: the slot is held, the name is owed, and the
  // time is on the refused list. Without the guard this turn writes 18:00 and the patient is told
  // they are booked for a time the clinic already said was not available.
  upsertConversationState(
    phone,
    {
      state: "collecting_details" as never,
      context: {
        name: "أحمد",
        language: "ar",
        proposedSlot: { start_at: `${day}T18:00:00`, end_at: `${day}T18:30:00` },
        awaitingNameForSlot: true,
        refusedAt: [`${day}T18:00:00`],
      },
    },
    clinic.id,
  );

  script = { "أيوه": { reply: "تم حجز موعدك يا أستاذ/أستاذة." } };
  const out = await say(clinic, phone, "أيوه");

  const rows = rowsFor(clinic, phone);
  assert.equal(rows.length, 0, `a refused time was written: ${JSON.stringify(rows)} / reply: ${out}`);
  assert.doesNotMatch(out, /تم حجز/, `no booking is claimed for a refused time: ${out}`);
  assert.match(out, /مش متاح/, `the patient is told the time is not available: ${out}`);
});

test("a patient clock that is not on the grid is not silently rounded", async () => {
  const clinic = newClinic("r65-offgrid", "+201000009978");
  const phone = "+201000009078";
  const day = tomorrow();

  // 2026-12-15 (parent): the patient's words decide the hour and the grid decides the length, but a
  // clock that does not exist on the grid (18:15 against a 30-minute grid) must be told which slot is
  // being taken, never silently rounded to one of them.
  script = {
    "عايز أحجز كشف": { reply: "أهلاً بيك. تحب تحجز أنهي يوم؟" },
    "بكرة": { reply: "بكرة متاح." },
    "الساعة 6:15 مساءً": {
      slot: { start_at: `${day}T18:15:00`, end_at: `${day}T18:45:00` },
      reply: "تمام، الساعة 6:15 مساءً متاحة.",
    },
    "أنا أحمد": { reply: "تم." },
  };

  await say(clinic, phone, "عايز أحجز كشف");
  await say(clinic, phone, "بكرة");
  const replyText = await say(clinic, phone, "الساعة 6:15 مساءً");

  assert.equal(
    rowsFor(clinic, phone).length,
    0,
    `an off-grid clock writes nothing on the turn it is named: ${JSON.stringify(rowsFor(clinic, phone))}`,
  );
  const held = (getConversationState(phone, clinic.id)?.context as { proposedSlot?: { start_at?: string } })
    ?.proposedSlot;
  assert.notEqual(held?.start_at, `${day}T18:15:00`, `an off-grid clock is never held as itself: ${JSON.stringify(held)}`);
  assert.match(
    replyText,
    /18:00|18:30|6:00|6:30/,
    `the reply names the grid slot being taken instead of rounding silently: ${replyText}`,
  );
});
