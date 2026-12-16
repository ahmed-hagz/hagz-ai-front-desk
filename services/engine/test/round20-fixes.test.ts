/**
 * Round 20 — a refused name that still booked, a name the model wrote verbatim, a re-ask that
 * repeated itself, and a past date that swallowed a future one (2026-12-11).
 *
 * The first is the worst of them: «تمام الدين» failed the name validator, the flow fell through to
 * the model, and the held slot was written with the name «مريض».
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";

import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r20-"));
process.env.DB_PATH = path.join(work, "r20.db");
process.env.PORTAL_SESSION_SECRET = "r20-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r20-internal-token-0123456789abcdef";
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
    name: "عيادة العشرين",
    address: "شارع ١٢",
    phone: "+201000001001",
    slug: "r20",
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


// ── F1: a name the validator refuses must never book ───────────────────────

test("a yes word inside a real name is not a yes", () => {
  for (const name of ["تمام الدين", "حاضر محمد", "نور ماشي", "أحمد تمام"]) {
    assert.equal(isValidPatientName(name), true, `«${name}» is a name`);
  }
  for (const yes of ["تمام", "أيوه", "ايوه", "أيوة", "ماشي", "طيب", "حاضر"]) {
    assert.equal(isValidPatientName(yes), false, `«${yes}» alone is a yes`);
  }
});

test("a name that contains a yes word books as itself, not as «مريض»", async () => {
  const phone = "+201000004011";
  propose = { start_at: `${shift(today(), 3)}T11:00:00`, end_at: `${shift(today(), 3)}T11:20:00` };
  await say(clinic.id, phone, `عايز أحجز يوم ${shift(today(), 3)} مع د. النور`);
  await say(clinic.id, phone, "أيوه");
  const named = await say(clinic.id, phone, "تمام الدين");
  const rows = mine(clinic.id, phone);
  assert.equal(rows.length, 1, `the booking is written: ${named}`);
  assert.equal(rows[0].name, "تمام الدين", "the name on the row is the one the patient gave");
  assert.notEqual(rows[0].name, "مريض", "and never the placeholder");
});

test("a name the validator refuses re-asks and never falls through to a booking", async () => {
  const phone = "+201000004012";
  propose = { start_at: `${shift(today(), 3)}T12:00:00`, end_at: `${shift(today(), 3)}T12:20:00` };
  await say(clinic.id, phone, `عايز أحجز يوم ${shift(today(), 3)} مع د. النور`);
  await say(clinic.id, phone, "أيوه");
  const refused = await say(clinic.id, phone, "!!!");
  assert.match(refused, /اسم|الاسم/, `the name is asked again: ${refused}`);
  assert.equal(mine(clinic.id, phone).length, 0, "nothing is booked by a refused name");
  const named = await say(clinic.id, phone, "سارة علي");
  const rows = mine(clinic.id, phone);
  assert.equal(rows.length, 1, `a real name completes the booking: ${named}`);
  assert.equal(rows[0].name, "سارة علي");
});

// ── F2: a name the model extracted is validated too ───────────────────────

test("a yes word the model returns as the patient name is not written", async () => {
  const phone = "+201000004013";
  propose = { start_at: `${shift(today(), 3)}T13:00:00`, end_at: `${shift(today(), 3)}T13:20:00` };
  patientName = "تمام";
  try {
    await say(clinic.id, phone, `عايز أحجز يوم ${shift(today(), 3)} مع د. النور`);
    const yes = await say(clinic.id, phone, "أيوه");
    assert.equal(mine(clinic.id, phone).length, 0, `nothing is booked with a yes as the name: ${yes}`);
    const named = await say(clinic.id, phone, "خالد");
    const rows = mine(clinic.id, phone);
    assert.equal(rows.length, 1, `a real name completes it: ${named}`);
    assert.equal(rows[0].name, "خالد");
  } finally {
    patientName = null;
  }
});

test("a real name the model extracted is still used", async () => {
  const phone = "+201000004014";
  propose = { start_at: `${shift(today(), 3)}T14:00:00`, end_at: `${shift(today(), 3)}T14:20:00` };
  patientName = "منى إبراهيم";
  try {
    // The patient's own message now carries the time (2026-12-15). A slot only the model proposed
    // is not a choice: a booking needs a time the patient named, or one time the bot printed that
    // the patient affirmed. This test is about the model's extracted name being used, so the time
    // comes from the patient and the name still comes from the model.
    const first = await say(clinic.id, phone, `عايز أحجز يوم ${shift(today(), 3)} الساعة 2 مع د. النور`);
    assert.doesNotMatch(first, /اسم حضرتك|محتاج بس الاسم/, `the model's name is not asked for again: ${first}`);
    const rows = mine(clinic.id, phone);
    assert.equal(rows.length, 1, `the booking carries it: ${first}`);
    assert.equal(rows[0].name, "منى إبراهيم");
  } finally {
    patientName = null;
  }
});

// ── F3: the re-ask varies and tells the truth about the slot ───────────────

test("the held-slot re-ask does not repeat itself and does not claim a booking", async () => {
  const phone = "+201000004015";
  propose = { start_at: `${shift(today(), 3)}T15:00:00`, end_at: `${shift(today(), 3)}T15:20:00` };
  await say(clinic.id, phone, `عايز أحجز يوم ${shift(today(), 3)} مع د. النور`);
  const first = await say(clinic.id, phone, "أيوه");
  const second = await say(clinic.id, phone, "أيوه");
  const third = await say(clinic.id, phone, "أيوه");
  assert.notEqual(second, first, `the second ask is in other words: ${second}`);
  assert.notEqual(third, second, `and so is the third: ${third}`);
  assert.doesNotMatch(first, /تم حجز موعدك|booked/i, `nothing claims a booking: ${first}`);
  for (const r of [second, third]) {
    assert.doesNotMatch(r, /تم حجز|booked/i, `nothing claims a booking: ${r}`);
    assert.match(r, /مؤقت|مستني|held/, `the slot is described as held, not booked: ${r}`);
  }
  assert.equal(mine(clinic.id, phone).length, 0, "and nothing is booked");
});

// ── F4: a past date does not swallow a future booking day ──────────────────

test("a past ISO date elsewhere in the sentence keeps the future booking day", () => {
  const now = new Date("2026-12-11T09:00:00+02:00");
  const parsed = parseTargetDate("آخر زيارة 2025-12-20 وعايز أحجز يوم 22/12", "Africa/Cairo", now);
  assert.equal(parsed?.date, "2026-12-22", "the future day is the booking day");
  assert.equal(parseTargetDate("آخر زيارة 2025-12-20", "Africa/Cairo", now), null, "and a past date alone is not");
});

test("the future day next to a past one is the day the engine holds", async () => {
  const base = today();
  const past = `${Number(base.slice(0, 4)) - 1}-12-20`;
  const future = shift(base, 11);
  if (future.slice(0, 4) !== base.slice(0, 4)) return; // year boundary
  const phone = "+201000004016";
  const dayOf = Number(future.slice(8, 10));
  const monthOf = Number(future.slice(5, 7));
  // The model proposes the day that has gone; the sentence also names a day that can be booked.
  propose = { start_at: `${past}T10:00:00`, end_at: `${past}T10:20:00` };
  const reply = await say(
    clinic.id,
    phone,
    `آخر زيارة ${past} وعايز أحجز يوم ${dayOf}/${monthOf} مع د. النور`,
  );
  assert.match(reply, new RegExp(`${dayOf}`), `the bookable day is the one answered about: ${reply}`);
  assert.doesNotMatch(reply, new RegExp(past.slice(0, 4)), `the stale year is not the booking day: ${reply}`);
  assert.equal(mine(clinic.id, phone).length, 0, "and nothing is booked on the day that has gone");
});
