/**
 * Round 21 — a bare year that ate the booking day, a day change swallowed by the name question, a
 * title read as a doctor request, and a past day rolled a year away (2026-12-11).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";

import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r21-"));
process.env.DB_PATH = path.join(work, "r21.db");
process.env.PORTAL_SESSION_SECRET = "r21-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r21-internal-token-0123456789abcdef";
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
    name: "عيادة الواحد والعشرين",
    address: "شارع ١٢",
    phone: "+201000001001",
    slug: "r21",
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



// ── F-A: a bare year is not the booking year ───────────────────────────────

test("a birth year in the same sentence does not become the booking year", () => {
  const now = new Date("2026-12-11T09:00:00+02:00");
  for (const text of [
    "عايز أحجز يوم 20/12 ومولود 1996",
    "مولود 1996 وعايز أحجز يوم 20/12",
    "عايز أحجز يوم 20/12 ومولود ١٩٩٦",
    "عايز أحجز يوم 20 ديسمبر ومولود 2020",
  ]) {
    assert.equal(parseTargetDate(text, "Africa/Cairo", now)?.date, "2026-12-20", `«${text}» books 20 December`);
  }
  // Control: a year attached to the date is still the year the patient wrote.
  assert.equal(parseTargetDate("29 فبراير 2028", "Africa/Cairo", now)?.date, "2028-02-29");
  assert.equal(parseTargetDate("عايز أحجز يوم 20/12/1996", "Africa/Cairo", now), null, "an attached past year is a reference");
});

test("a birth year in the message still leaves the booking day end to end", async () => {
  const phone = "+201000005011";
  const day = shift(today(), 9);
  const dmy = `${Number(day.slice(8, 10))}/${Number(day.slice(5, 7))}`;
  propose = { start_at: `${day}T10:00:00`, end_at: `${day}T10:20:00` };
  const reply = await say(clinic.id, phone, `عايز أحجز يوم ${dmy} ومولود 1996 مع د. النور`);
  assert.doesNotMatch(reply, /1996/, `the birth year is not the booking day: ${reply}`);
  // 2026-12-15: a bare yes to a list asks which time; the patient names one, then the name completes
  // the booking on the day they asked for. The day assertion below is unchanged.
  const askedWhich = await say(clinic.id, phone, "أيوه");
  assert.match(askedWhich, /أنهي وقت|which time/i, `a bare yes to a list asks which time: ${askedWhich}`);
  await say(clinic.id, phone, "الساعة 10:00");
  const named = await say(clinic.id, phone, "سارة علي");
  const rows = mine(clinic.id, phone);
  assert.equal(rows.length, 1, `the booking is written: ${named}`);
  assert.equal(String(rows[0].start_at).slice(0, 10), day, "on the day the patient named, not in 1996");
});

// ── F-B: a day change while the name is owed is handled ────────────────────

test("a request for another day is not swallowed by the name question", async () => {
  const phone = "+201000005012";
  const held = shift(today(), 3);
  const other = shift(today(), 6);
  propose = { start_at: `${held}T11:00:00`, end_at: `${held}T11:20:00` };
  await say(clinic.id, phone, `عايز أحجز يوم ${held} مع د. النور`);
  const ask = await say(clinic.id, phone, "أيوه");
  assert.match(ask, /اسم|الاسم/, `the name is asked first: ${ask}`);
  const change = await say(clinic.id, phone, `لا، عايز يوم ${other}`);
  assert.equal(mine(clinic.id, phone).length, 0, `the held slot is not booked: ${change}`);
  assert.ok(
    new RegExp(String(Number(other.slice(8, 10)))).test(change) || /فاضية|مش متاح/.test(change),
    `the answer is about the new day: ${change}`,
  );
  // Control: a bare yes is still answered with the name question, not treated as a day change.
  const phone2 = "+201000005013";
  propose = { start_at: `${held}T12:00:00`, end_at: `${held}T12:20:00` };
  await say(clinic.id, phone2, `عايز أحجز يوم ${held} مع د. النور`);
  await say(clinic.id, phone2, "أيوه");
  const again = await say(clinic.id, phone2, "أيوه");
  assert.match(again, /اسم|الاسم/, `a yes is still a name question: ${again}`);
  assert.equal(mine(clinic.id, phone2).length, 0, "and nothing is booked");
});

// ── F-C: a title in front of the name ─────────────────────────────────────

test("a name with a title is a name, not a doctor request", async () => {
  assert.equal(isValidPatientName("د. أحمد"), true);
  assert.equal(isValidPatientName("الدكتور أحمد"), true);
  const phone = "+201000005014";
  propose = { start_at: `${shift(today(), 3)}T13:00:00`, end_at: `${shift(today(), 3)}T13:20:00` };
  await say(clinic.id, phone, `عايز أحجز يوم ${shift(today(), 3)} مع د. النور`);
  await say(clinic.id, phone, "أيوه");
  const named = await say(clinic.id, phone, "د. أحمد");
  assert.doesNotMatch(named, /المتاحين|تحب تحجز مع مين|مفيش عندنا طبيب|doctor list/, `no doctor list: ${named}`);
  const rows = mine(clinic.id, phone);
  assert.equal(rows.length, 1, `the booking is written: ${named}`);
  assert.match(String(rows[0].name), /أحمد/, `the name on the row carries the name: ${rows[0].name}`);
});

// ── F-D: a past day is not rolled a year away by a booking word ────────────

test("a fresh booking word does not roll a past day a year forward", () => {
  const now = new Date("2026-12-11T09:00:00+02:00");
  assert.equal(parseTargetDate("حجزت يوم 5/12 وعايز أحجز", "Africa/Cairo", now), null);
  assert.equal(parseTargetDate("حجزت قبل كده يوم 5/12", "Africa/Cairo", now), null);
  // Control: a day that can still be booked in the same sentence is kept.
  assert.equal(parseTargetDate("حجزت معاكم قبل كده وعايز أحجز تاني يوم 20/12", "Africa/Cairo", now)?.date, "2026-12-20");
  assert.equal(parseTargetDate("حجزت 5/12 و 6/12 وعايز أحجز 25/12", "Africa/Cairo", now)?.date, "2026-12-25");
});

// ── the hyphen in a name ───────────────────────────────────────────────────

test("a hyphen inside a name is allowed, a digit is not", () => {
  assert.equal(isValidPatientName("عبد-الرحمن"), true);
  assert.equal(isValidPatientName("عبد الرحمن"), true);
  assert.equal(isValidPatientName("أحمد 2"), false);
  assert.equal(isValidPatientName("-أحمد"), false);
});
