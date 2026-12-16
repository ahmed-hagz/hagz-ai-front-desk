/**
 * Round 22 — the openings block speaking over the model, a name that carries a day word, a title on
 * something that is not a name, and a time change left to the model (2026-12-11).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";

import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r22-"));
process.env.DB_PATH = path.join(work, "r22.db");
process.env.PORTAL_SESSION_SECRET = "r22-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r22-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.LLM_API_KEY = "test-key";
process.env.LLM_RETRY_MAX_MS = "100";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { createClinic, updateClinic, type Clinic } from "../src/db/clinic.js";
import { listAppointments } from "../src/db/appointment.js";
import { parseTargetDate, pastIsoYearDay } from "../src/flows.js";
import { slotGoneReason, nowNaiveInZone } from "../src/booking.js";
import { isValidPatientName } from "../src/nameValidator.js";
import { createApp } from "../src/server.js";
import type { Express } from "express";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "18:00"]];
  return acc;
}, {});
const AR_MONTHS = ["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"];

let app: Express;
let clinic: Clinic;
let llm: Server | undefined;
let propose = { start_at: "2026-12-20T10:00:00", end_at: "2026-12-20T10:20:00" };
let patientName: string | null = null;
let modelReply = "تمام.";
let modelAction = "book-something";

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      const content = JSON.stringify({
        intent: "booking",
        confidence: 0.95,
        action: modelAction,
        patient_name: patientName,
        slot: modelAction === "book-something" ? propose : null,
        reply: modelReply,
        reason: "كشف",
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

const mine = (clinicId: number, phone: string) =>
  listAppointments({ clinicId }).filter((a) => a.phone.includes(phone.slice(-4)));

const today = () => nowNaiveInZone("Africa/Cairo").slice(0, 10);
const shift = (iso: string, days: number) =>
  new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

before(async () => {
  await startLlmStub();
  getDbInstance();
  app = createApp();
  clinic = createClinic({
    name: "عيادة الاتنين والعشرين",
    address: "شارع ١٢",
    phone: "+201000001001",
    slug: "r22",
    status: "active",
    working_hours: WORKING,
    slot_minutes: 20,
    tz: "Africa/Cairo",
    doctors: [
      { name: "د. النور", specialty: "أسنان" },
      { name: "د. هدى", specialty: "باطنة" },
    ],
  });
});

after(() => {
  resetDbInstance();
  llm?.close();
  rmSync(work, { recursive: true, force: true });
});




// ── F-1: the openings must not answer a question about something else ──────

test("a service question is not replaced by the day's openings", async () => {
  const phone = "+201000006011";
  const day = shift(today(), 4);
  propose = { start_at: `${day}T10:00:00`, end_at: `${day}T10:20:00` };
  modelAction = "reply";
  modelReply = "تحب كشف ولا استشارة؟";
  try {
    const reply = await say(clinic.id, phone, `عايز أحجز يوم ${day} مع د. النور`);
    assert.match(reply, /كشف|استشارة|service/, `the service question reaches the patient: ${reply}`);
    assert.doesNotMatch(reply, /9:00|9:20|9:40/, `and the openings do not replace it: ${reply}`);
    assert.equal(mine(clinic.id, phone).length, 0, "nothing is booked before the service is chosen");
  } finally {
    modelAction = "book-something";
    modelReply = "تمام.";
  }
});

test("a plain acknowledgment still gets the day's openings", async () => {
  const phone = "+201000006012";
  const day = shift(today(), 4);
  modelAction = "reply";
  modelReply = "تمام";
  try {
    const reply = await say(clinic.id, phone, `عايز أحجز يوم ${day} مع د. النور`);
    assert.match(reply, new RegExp(String(Number(day.slice(8, 10)))), `the day is answered: ${reply}`);
    assert.match(reply, /\d{1,2}:\d{2}/, `with real times: ${reply}`);
  } finally {
    modelAction = "book-something";
    modelReply = "تمام.";
  }
});

// ── F-2: a name that carries a day word ───────────────────────────────────

test("a name with a weekday in it is the name, not a day request", async () => {
  const phone = "+201000006013";
  const held = shift(today(), 3);
  propose = { start_at: `${held}T11:00:00`, end_at: `${held}T11:20:00` };
  await say(clinic.id, phone, `عايز أحجز يوم ${held} مع د. النور`);
  await say(clinic.id, phone, "أيوه");
  const named = await say(clinic.id, phone, "سارة الجمعة");
  const rows = mine(clinic.id, phone);
  assert.equal(rows.length, 1, `the booking is written: ${named}`);
  assert.equal(rows[0].name, "سارة الجمعة", "with the name the patient gave");
  // Control: a bare weekday is still a day request, not a name.
  const phone2 = "+201000006014";
  propose = { start_at: `${held}T12:00:00`, end_at: `${held}T12:20:00` };
  await say(clinic.id, phone2, `عايز أحجز يوم ${held} مع د. النور`);
  await say(clinic.id, phone2, "أيوه");
  const dayOnly = await say(clinic.id, phone2, "الجمعة");
  assert.equal(mine(clinic.id, phone2).length, 0, `a weekday alone does not book the held slot: ${dayOnly}`);
});

// ── F-3: a title on something that is not a name ──────────────────────────

test("a title on a non-name is answered with the name question, not a doctor list", async () => {
  const phone = "+201000006015";
  const held = shift(today(), 3);
  propose = { start_at: `${held}T13:00:00`, end_at: `${held}T13:20:00` };
  await say(clinic.id, phone, `عايز أحجز يوم ${held} مع د. النور`);
  await say(clinic.id, phone, "أيوه");
  const reply = await say(clinic.id, phone, "د. بكرة");
  assert.match(reply, /اسم|الاسم/, `the name is asked again: ${reply}`);
  assert.doesNotMatch(reply, /المتاحين|تحب تحجز مع مين|مفيش عندنا طبيب/, `no doctor list: ${reply}`);
  assert.equal(mine(clinic.id, phone).length, 0, "nothing is booked");
});

// ── F-4: a time change while the slot is held ─────────────────────────────

test("a stated time while the slot is held is handled by the engine", async () => {
  const phone = "+201000006016";
  const held = shift(today(), 3);
  propose = { start_at: `${held}T11:00:00`, end_at: `${held}T11:20:00` };
  await say(clinic.id, phone, `عايز أحجز يوم ${held} مع د. النور`);
  await say(clinic.id, phone, "أيوه");
  const moved = await say(clinic.id, phone, "خليها 12:00");
  assert.match(moved, /12:00/, `the new time is named: ${moved}`);
  assert.match(moved, /اسم|الاسم/, `and the name is still asked: ${moved}`);
  assert.equal(mine(clinic.id, phone).length, 0, "nothing is booked yet");
  const booked = await say(clinic.id, phone, "سارة علي");
  const rows = mine(clinic.id, phone);
  assert.equal(rows.length, 1, `the booking completes: ${booked}`);
  assert.match(String(rows[0].start_at), /T12:00/, "at the time the patient asked for");
  // The day as well as the time (2026-12-13): a /T12:00/ match passes for a booking on the wrong day,
  // which is exactly how a wrong-day booking sat green all afternoon.
  assert.equal(String(rows[0].start_at).slice(0, 10), held, "on the day the patient named");
});
