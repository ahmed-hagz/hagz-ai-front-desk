/**
 * A time the engine genuinely refuses is refused for the conversation (2026-12-15, parent).
 *
 * round65 pins the same rule with a slot whose length is off the clinic's grid, but the engine no
 * longer refuses that shape: it builds the grid-correct slot from the patient's own words and tells
 * the patient the time is available (probe: «تمام، الساعة 6:00 مساءً متاحة»), so holding it is
 * consistent with what the patient was told. This file pins the case that is a real refusal — a time
 * outside the clinic's working hours — and requires that the refusal survives the turn: it may not
 * be held, and the name turn may not book it.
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
  await startLlmStub();
  getDbInstance();
  app = createApp();
});

after(() => {
  llm?.close();
  rmSync(work, { recursive: true, force: true });
});

test("a time outside working hours is refused, not held, and not booked on the name turn", async () => {
  const clinic = newClinic("r71-ar", "+201000009985");
  const phone = "+201000009085";
  const day = tomorrow();

  script = {
    "عايز أحجز كشف": { reply: "أهلاً بيك. تحب تحجز أنهي يوم؟" },
    "بكرة": { reply: "بكرة متاح." },
    // The live shape: the patient names a time the engine did not offer, the model proposes it, and
    // the engine refuses it out loud — «مش هقدر أحجز 6:00 مساءً».
    // A slot whose length is off the clinic's grid: the engine refuses it out loud, and the live
    // probe showed it being written on the next turn anyway.
    "الساعة 11 مساءً": {
      slot: { start_at: `${day}T23:00:00`, end_at: `${day}T23:00:30` },
      reply: "تمام، الساعة 11:00 مساءً متاحة.",
    },
    // The name turn, with the model claiming a booking the way it does live.
    "أنا أحمد": { reply: "تم حجز موعدك يا أستاذ/أستاذة." },
  };

  const refused = await say(clinic, phone, "الساعة 11 مساءً");

  assert.doesNotMatch(refused, /تم حجز|حجزت لك/, `the refusal does not claim a booking: ${refused}`);
  assert.equal(rowsFor(clinic, phone).length, 0, `nothing was written on the refusal: ${refused}`);
  assert.match(refused, /مش هقدر|مش متاح|مش في مواعيد|مقفولة|أقرب مواعيد/, `the engine actually refused this time: ${refused}`);
  const held = (getConversationState(phone, clinic.id)?.context as { proposedSlot?: { start_at?: string } })
    ?.proposedSlot;
  assert.notEqual(held?.start_at, `${day}T23:00:00`, `the refused time is not held: ${JSON.stringify(held)}`);

  // The patient answers the name question: the refused time must not be written now either.
  const named = await say(clinic, phone, "أنا أحمد");
  const atRefused = rowsFor(clinic, phone).filter((a) => a.start_at === `${day}T23:00:00`);
  assert.equal(
    atRefused.length,
    0,
    `the refused time was booked after all: ${JSON.stringify(rowsFor(clinic, phone))} / reply: ${named}`,
  );
});

test("the same in English", async () => {
  const clinic = newClinic("r71-en", "+201000009986");
  const phone = "+201000009086";
  const day = tomorrow();

  script = {
    "I want to book a check-up": { reply: "Sure — which day suits you?" },
    "tomorrow": { reply: "Tomorrow works." },
    "11 pm tomorrow": {
      slot: { start_at: `${day}T23:00:00`, end_at: `${day}T23:00:30` },
      reply: "11:00 PM tomorrow is available.",
    },
    "My name is Sam": { reply: "Thanks." },
  };

  await say(clinic, phone, "I want to book a check-up");
  await say(clinic, phone, "tomorrow");
  const refused = await say(clinic, phone, "11 pm tomorrow");

  assert.doesNotMatch(refused, /is booked|booked with/i, `the refusal does not claim a booking: ${refused}`);
  assert.equal(rowsFor(clinic, phone).length, 0, `nothing was written on the refusal: ${refused}`);
  assert.match(refused, /can't|isn't available|cannot|closed|closest|nearest|outside/i, `the engine actually refused this time: ${refused}`);

  const named = await say(clinic, phone, "My name is Sam");
  const atRefused = rowsFor(clinic, phone).filter((a) => a.start_at === `${day}T23:00:00`);
  assert.equal(
    atRefused.length,
    0,
    `the refused time was booked after all: ${JSON.stringify(rowsFor(clinic, phone))} / reply: ${named}`,
  );
});
