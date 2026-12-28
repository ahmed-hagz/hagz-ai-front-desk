/**
 * Round 19 — a name that is a yes, a cause that was not true, and the dates that were still read
 * from the wrong sentence (2026-12-11).
 *
 * The medium one is a name on the clinic's record: the engine's own question «اسم حضرتك إيه؟» was
 * answered with the «أيوه» its previous sentence asked for, and "أيوه" was written as the patient's
 * name on the appointment and on the customer row.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";

import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r19-"));
process.env.DB_PATH = path.join(work, "r19.db");
process.env.PORTAL_SESSION_SECRET = "r19-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r19-internal-token-0123456789abcdef";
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
    name: "عيادة التسعة عشر",
    address: "شارع ١٢",
    phone: "+201000001001",
    slug: "r19",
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

// ── finding 1: a bare yes is not a name ─────────────────────────────────────

test("every way of writing yes is refused as a patient name", () => {
  for (const yes of ["أيوه", "أيوة", "ايوه", "أيوا", "ايوا", "تمام", "ماشي", "أوك", "اوك", "طيب", "حاضر"]) {
    assert.equal(isValidPatientName(yes), false, `«${yes}» is a yes, not a name`);
  }
  assert.equal(isValidPatientName("أحمد حسن"), true);
  assert.equal(isValidPatientName("هدى النور"), true);
});

test("the answer to the name question is never the name, and the question is asked in other words", async () => {
  const phone = "+201000003011";
  propose = { start_at: `${shift(today(), 3)}T10:00:00`, end_at: `${shift(today(), 3)}T10:20:00` };
  let reply = await say(clinic.id, phone, "عايز أحجز مع د. النور");
  // 2026-12-15: a bare yes to a list of times asks which one, so the patient names a time before the
  // name question can arrive. Everything after this point is unchanged.
  if (/أنهي وقت|which time/i.test(reply)) reply = await say(clinic.id, phone, "الساعة 10:00");
  for (let i = 0; i < 5 && !/اسم حضرتك|what should I write/.test(reply); i++) {
    reply = await say(clinic.id, phone, "أيوه");
  }
  assert.match(reply, /اسم حضرتك|what should I write/, `the bot asked for the name: ${reply}`);

  const answeredWithYes = await say(clinic.id, phone, "أيوه");
  assert.equal(mine(clinic.id, phone).length, 0, "nothing is booked on a yes given to the name question");
  assert.notEqual(answeredWithYes, reply, "the same question is not repeated word for word");
  assert.match(answeredWithYes, /الاسم|name/, `it asks for the name again: ${answeredWithYes}`);

  const booked = await say(clinic.id, phone, "أحمد حسن");
  assert.match(booked, /تم حجز موعدك|booked/, `the booking is written once the name arrives: ${booked}`);
  const rows = mine(clinic.id, phone);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, "أحمد حسن", "the patient's name, not a yes");
});

// ── finding 2: the cause when the clinic stops taking a slot that is ahead ──

test("a slot the clinic no longer accepts is not reported as past", () => {
  const now = new Date("2026-12-11T09:00:00+02:00");
  const slot = { start_at: "2026-12-11T16:00:00", end_at: "2026-12-11T16:20:00" };
  assert.equal(slotGoneReason(slot, clinic, "د. النور", { now }), null);
  const longerNotice = updateClinic(clinic.id, { min_lead_minutes: 1440 })!;
  assert.equal(slotGoneReason(slot, longerNotice, "د. النور", { now }), "notice", "a raised notice period is not the past");
  updateClinic(clinic.id, { min_lead_minutes: 0 });
  const shortHorizon = updateClinic(clinic.id, { booking_horizon_days: 1 })!;
  assert.equal(
    slotGoneReason({ start_at: "2026-12-16T10:00:00", end_at: "2026-12-16T10:20:00" }, shortHorizon, "د. النور", { now }),
    "horizon",
    "a cut horizon is not the past",
  );
  updateClinic(clinic.id, { booking_horizon_days: 0 });
  assert.equal(
    slotGoneReason({ start_at: "2026-12-09T10:00:00", end_at: "2026-12-09T10:20:00" }, clinic, "د. النور", { now }),
    "past",
    "a day behind us is the past",
  );
});

test("a raised notice period says so, and a real race still says taken", async () => {
  const phone = "+201000003012";
  // Deterministic at any hour: the slot sits on the next day this clinic is open, and the
  // notice period is raised past the real gap, so the reason is "notice" whether the suite
  // runs at 09:00 or at 23:00. Building the slot from today() at 16:00 made this test fail
  // deterministically after 16:00 Cairo (2026-12-11).
  const dayKeys = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  let day = today();
  for (let i = 1; i <= 7; i++) {
    const d = new Date(`${today()}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + i);
    const iso = d.toISOString().slice(0, 10);
    const shifts = (clinic.working_hours as Record<string, unknown>)[dayKeys[new Date(`${iso}T12:00:00Z`).getUTCDay()]];
    if (Array.isArray(shifts) && shifts.length > 0) {
      day = iso;
      break;
    }
  }
  // +02:00 is Cairo's winter offset; the 120-minute margin covers the summer offset too.
  const gapMinutes = Math.ceil((new Date(`${day}T16:00:00+02:00`).getTime() - Date.now()) / 60_000);
  propose = { start_at: `${day}T16:00:00`, end_at: `${day}T16:20:00` };
  await say(clinic.id, phone, "عايز أحجز مع د. النور");
  updateClinic(clinic.id, { min_lead_minutes: gapMinutes + 120 });
  // 2026-12-15: a bare yes to a list asks which time, so the patient names the time the model
  // proposed — 4 PM on the day this test picked. The copy under test is unchanged.
  const reply = await say(clinic.id, phone, `الساعة 4:00 مساءً يوم ${day}`);
  updateClinic(clinic.id, { min_lead_minutes: 0 });
  assert.match(reply, /إشعار|notice/, `the copy names the notice period: ${reply}`);
  assert.doesNotMatch(reply, /عدّى خلاص|already passed/, `and does not call a future slot past: ${reply}`);
});

// ── finding 3: a past-tense sentence is a reference ────────────────────────

test("a sentence about the past does not name the booking day, and a fresh intent still does", () => {
  const now = new Date("2026-12-11T09:00:00+02:00");
  assert.equal(parseTargetDate("حجزت قبل كده يوم 20/12", "Africa/Cairo", now), null);
  assert.equal(parseTargetDate("عايز أحجز يوم 2025-12-20", "Africa/Cairo", now), null, "a past ISO year is a reference");
  assert.equal(
    parseTargetDate("حجزت معاكم قبل كده وعايز أحجز تاني يوم 20/12", "Africa/Cairo", now)?.date,
    "2026-12-20",
    "a fresh booking word keeps the day",
  );
});

test("a past-tense sentence is not answered with a day at all", async () => {
  // The clinic is shut on Sunday and 20 December is a Sunday: a day read out of the sentence shows
  // up as the closed-day answer naming it.
  const closed = createClinic({
    name: "عيادة الأحد المقفول ٢",
    address: "شارع ١٣",
    phone: "+201000001002",
    slug: "r19-closed",
    status: "active",
    working_hours: { ...WORKING, sun: [] },
    slot_minutes: 20,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. النور", specialty: "أسنان" }],
  });
  propose = { start_at: "2026-12-22T10:00:00", end_at: "2026-12-22T10:20:00" };
  const reply = await say(closed.id, "+201000003013", "حجزت قبل كده مع د. النور يوم 20/12");
  assert.doesNotMatch(reply, /مغلقة|closed/, `the past booking is not a day to book: ${reply}`);
});

test("a date written with a year that has gone is named back to the patient", async () => {
  const now = new Date("2026-12-11T09:00:00+02:00");
  assert.equal(pastIsoYearDay("عايز أحجز يوم 2025-12-20", "Africa/Cairo", now), "2025-12-20");
  assert.equal(pastIsoYearDay("عايز أحجز يوم 2026-12-20", "Africa/Cairo", now), null, "this year is not stale");
  assert.equal(pastIsoYearDay("عايز أحجز يوم 2026-02-30", "Africa/Cairo", now), null, "and not a date at all");
  const phone = "+201000003016";
  propose = { start_at: `${today()}T10:00:00`, end_at: `${today()}T10:20:00` };
  const reply = await say(clinic.id, phone, "عايز أحجز يوم 2025-12-20 مع د. النور");
  assert.match(reply, /2025|عدّى/, `the stale date is answered, not dropped: ${reply}`);
  assert.equal(mine(clinic.id, phone).length, 0, "and nothing is booked on a day that has gone");
});

// ── finding 4: a past ISO day in this year is asked about ──────────────────

test("a past ISO day in the current year is rolled with a question, not passed through", () => {
  const now = new Date("2026-12-11T09:00:00+02:00");
  const parsed = parseTargetDate("عايز أحجز يوم 2026-12-05", "Africa/Cairo", now);
  assert.equal(parsed?.date, "2027-12-05");
  assert.equal(parsed?.rolledYear, true, "the engine knows it moved a year");
  assert.equal(parsed?.yearWritten, false, "and asks, because the patient wrote this year");
  assert.equal(parseTargetDate("عايز أحجز يوم 2026-12-20", "Africa/Cairo", now)?.date, "2026-12-20", "a future ISO day is kept");
});

test("a past ISO day gets the roll question end to end", async () => {
  const y = Number(today().slice(0, 4));
  const pastIso = `${y}-12-05` < today() ? `${y}-12-05` : `${y - 1}-12-05`;
  const phone = "+201000003014";
  propose = { start_at: `${y + 1}-12-05T10:00:00`, end_at: `${y + 1}-12-05T10:20:00` };
  const asked = await say(clinic.id, phone, `عايز أحجز يوم ${pastIso} مع د. النور`);
  assert.match(asked, /تقصد/, `the bot asks which day is meant: ${asked}`);
  assert.equal(mine(clinic.id, phone).length, 0, "nothing is booked before the patient answers");
});

// ── finding 5: two days named, the nearest one wins ────────────────────────

test("when two days are named the nearest one is the booking day", () => {
  const now = new Date("2026-12-11T09:00:00+02:00");
  const parsed = parseTargetDate("عايز أحجز يوم 5 ديسمبر أو 20 ديسمبر", "Africa/Cairo", now);
  assert.equal(parsed?.date, "2026-12-20", "the day nine days out, not the one a year away");
  assert.equal(parsed?.candidates?.length, 2, "both days are kept for the caller");
  assert.equal(parseTargetDate("عايز أحجز يوم 20 ديسمبر", "Africa/Cairo", now)?.date, "2026-12-20");
});

test("two days named end to end offer the nearer one", async () => {
  const base = today();
  const past = shift(base, -6);
  const future = shift(base, 9);
  const dayOf = (iso: string) => Number(iso.slice(8, 10));
  const monthOf = (iso: string) => AR_MONTHS[Number(iso.slice(5, 7)) - 1];
  if (past.slice(0, 4) !== base.slice(0, 4) || future.slice(0, 4) !== base.slice(0, 4)) return; // year boundary
  const phone = "+201000003015";
  // The model proposes the year-away day the patient also named; the engine has to answer about the
  // nearer one instead of following it.
  const yearAway = `${Number(past.slice(0, 4)) + 1}-${past.slice(5)}`;
  propose = { start_at: `${yearAway}T10:00:00`, end_at: `${yearAway}T10:20:00` };
  const reply = await say(clinic.id, phone, `عايز أحجز يوم ${dayOf(past)} ${monthOf(past)} أو ${dayOf(future)} ${monthOf(future)} مع د. النور`);
  assert.match(reply, new RegExp(`${dayOf(future)} ${monthOf(future)}`), `the nearer day is the one offered: ${reply}`);
  assert.doesNotMatch(reply, new RegExp(String(Number(base.slice(0, 4)) + 1)), `and not a day a year away: ${reply}`);
});
