/**
 * Round 64 (2026-12-15, verifier): a booking without a name is not a booking.
 *
 * Live: a four-turn Arabic sequence booked the slot on the time turn without ever asking for a
 * name, stored the patient as «مريض», and told them «تم حجز موعدك يا أستاذ/أستاذة». The clinic's
 * list then showed a patient called «مريض».
 *
 * Two halves are pinned here:
 *   1. A commit with no name writes nothing. The slot is held and the patient is asked for it.
 *   2. The name that arrives next completes the booking under the real name — the ask is not a
 *      dead end.
 * Plus: the same in English, and a returning patient booking under their saved name without
 * being asked again.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r64-"));
process.env.DB_PATH = path.join(work, "r64.db");
process.env.PORTAL_SESSION_SECRET = "r64-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r64-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.LLM_API_KEY = "test-key";
process.env.LLM_RETRY_MAX_MS = "100";

import { getDbInstance } from "../src/db.js";
import { createClinic, type Clinic } from "../src/db/clinic.js";
import { listAppointments } from "../src/db/appointment.js";
import { upsertCustomer } from "../src/db/customer.js";
import { getConversationState } from "../src/db/conversationState.js";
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

/** One model answer per turn, in order. Each case gets its own clinic so the ladders never collide. */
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
      // Keyed by the patient's own words: the engine may call the model more than once a turn.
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

test("Arabic: a booking with no name writes nothing, is asked for the name, and books under it", async () => {
  const clinic = newClinic("r64-ar", "+201000009964");
  const phone = "+201000009064";
  const day = tomorrow();

  script = {
    "عايز أحجز كشف": { reply: "أهلاً بيك. تحب تحجز أنهي يوم؟" },
    // The live turn: the model decides to book and says so, and no name was ever given.
    "بكرة الساعة 10 الصبح": {
      action: "book-something",
      slot: { start_at: `${day}T10:00:00`, end_at: `${day}T10:30:00` },
      reply: "تم حجز موعدك يا أستاذ/أستاذة.",
    },
    "أنا أحمد": { reply: "تمام." },
  };
  await say(clinic, phone, "عايز أحجز كشف");
  const timeTurn = await say(clinic, phone, "بكرة الساعة 10 الصبح");

  assert.equal(rowsFor(clinic, phone).length, 0, `nothing was written without a name: ${timeTurn}`);
  assert.doesNotMatch(timeTurn, /تم حجز/, `the patient is not told it is booked: ${timeTurn}`);
  assert.match(timeTurn, /اسم/, `the patient is asked for the name: ${timeTurn}`);
  // The slot is held, so the name can complete it.
  const held = (getConversationState(phone, clinic.id)?.context as { proposedSlot?: { start_at?: string } })
    ?.proposedSlot;
  assert.equal(held?.start_at, `${day}T10:00:00`, `the slot is held for the name: ${JSON.stringify(held)}`);

  const named = await say(clinic, phone, "أنا أحمد");
  const rows = rowsFor(clinic, phone);
  assert.equal(rows.length, 1, `the name turn booked: ${named}`);
  assert.equal(rows[0].name, "أحمد", `the real name is on the row: ${JSON.stringify(rows[0])}`);
  assert.equal(rows[0].start_at, `${day}T10:00:00`, "the held time is the one booked");
});

test("English: same rule, same recovery", async () => {
  const clinic = newClinic("r64-en", "+201000009965");
  const phone = "+201000009065";
  const day = tomorrow();

  script = {
    "I want to book a check-up": { reply: "Sure — which day suits you?" },
    "tomorrow at 11 am": {
      action: "book-something",
      slot: { start_at: `${day}T11:00:00`, end_at: `${day}T11:30:00` },
      reply: "Your appointment is booked.",
    },
    "My name is Sam": { reply: "Thanks." },
  };
  await say(clinic, phone, "I want to book a check-up");
  const timeTurn = await say(clinic, phone, "tomorrow at 11 am");

  assert.equal(rowsFor(clinic, phone).length, 0, `nothing was written without a name: ${timeTurn}`);
  assert.doesNotMatch(timeTurn, /is booked|booked with/i, `the patient is not told it is booked: ${timeTurn}`);
  assert.match(timeTurn, /name/i, `the patient is asked for the name: ${timeTurn}`);

  const named = await say(clinic, phone, "My name is Sam");
  const rows = rowsFor(clinic, phone);
  assert.equal(rows.length, 1, `the name turn booked: ${named}`);
  assert.equal(rows[0].name, "Sam", `the real name is on the row: ${JSON.stringify(rows[0])}`);
  assert.equal(rows[0].start_at, `${day}T11:00:00`, "the held time is the one booked");
});

test("a returning patient books under the saved name without being asked", async () => {
  const clinic = newClinic("r64-ret", "+201000009966");
  const phone = "+201000009066";
  const day = tomorrow();
  upsertCustomer({ phone, name: "منى إبراهيم", language: "ar" }, clinic.id);

  script = {
    "عايز أحجز كشف بكرة الساعة 12": {
      action: "book-something",
      slot: { start_at: `${day}T12:00:00`, end_at: `${day}T12:30:00` },
      reply: "تم حجز موعدك.",
    },
  };
  const out = await say(clinic, phone, "عايز أحجز كشف بكرة الساعة 12");

  const rows = rowsFor(clinic, phone);
  assert.equal(rows.length, 1, `the returning patient booked without a name turn: ${out}`);
  assert.equal(rows[0].name, "منى إبراهيم", `the saved name is on the row: ${JSON.stringify(rows[0])}`);
  assert.doesNotMatch(out, /اسم/, `no name question for a patient we know: ${out}`);
});

test("no row anywhere in this file carries the placeholder name", () => {
  // The guarantee the whole file exists for: the clinic's list never shows «مريض» or "Patient".
  const db = getDbInstance();
  const rows = db.prepare("SELECT name FROM appointment").all() as { name: string | null }[];
  for (const r of rows) {
    assert.doesNotMatch(String(r.name ?? ""), /^(?:مريض|Patient)$/u, "a placeholder-name booking exists");
  }
});
