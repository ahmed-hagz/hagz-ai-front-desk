/**
 * Round 18 — names that read as specialties, days that do not exist, a day that rolls a year
 * forward, a date in the wrong sentence, a cause that was not true, and a clinic with no doctors
 * (2026-12-11).
 *
 * Eleven of these fail on the round-17 tree. The twelfth ("no impossible date is ever written") is a
 * guard that passes on both trees and is kept as an invariant. The measurements that pair with these
 * are in the round 18 report: before/after per item, with a negative control.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";

import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r18-"));
process.env.DB_PATH = path.join(work, "r18.db");
process.env.PORTAL_SESSION_SECRET = "r18-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r18-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.LLM_API_KEY = "test-key";
process.env.LLM_RETRY_MAX_MS = "100";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { createClinic, updateClinic, type Clinic } from "../src/db/clinic.js";
import { listAppointments } from "../src/db/appointment.js";
import { parseTargetDate } from "../src/flows.js";
import { nowNaiveInZone } from "../src/booking.js";
import * as bookingModule from "../src/booking.js";

// Imported through the module object so this file still loads on the round-17 tree, where the
// export does not exist: each test then fails on its own assertion instead of the whole file
// failing to import, which is what a before/after measurement needs.
const slotGoneReason = (
  bookingModule as unknown as {
    slotGoneReason: (
      slot: { start_at: string; end_at: string },
      clinic: Clinic | null,
      doctorName?: string | null,
      opts?: { now?: Date },
    ) => string | null;
  }
).slotGoneReason;
import { dateLabel } from "../src/dateLabel.js";
import { missingSpecialtyMention, createApp } from "../src/server.js";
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

const mine = (clinicId: number, phone: string) =>
  listAppointments({ clinicId }).filter((a) => a.phone.includes(phone.slice(-4)));

/** A day that has already passed this year, as the patient would write it, plus both ISO forms. */
function pastDayThisYear(): { text: string; thisYear: string; nextYear: string } {
  const today = nowNaiveInZone("Africa/Cairo").slice(0, 10);
  const [ty, tm, td] = today.split("-").map(Number);
  let y = ty, m = tm, d = td - 5;
  if (d < 1) {
    m = tm - 1;
    d = 15;
    if (m < 1) {
      m = 1;
      d = Math.max(1, td - 1);
    }
  }
  const pad = (n: number) => String(n).padStart(2, "0");
  const thisYear = `${y}-${pad(m)}-${pad(d)}`;
  return {
    text: `${d} ${AR_MONTHS[m - 1]}`,
    thisYear,
    nextYear: `${y + 1}-${pad(m)}-${pad(d)}`,
  };
}

before(async () => {
  await startLlmStub();
  getDbInstance();
  app = createApp();
  clinic = createClinic({
    name: "عيادة الثمانية عشر",
    address: "شارع ٩",
    phone: "+201000001001",
    slug: "r18",
    status: "active",
    working_hours: WORKING,
    slot_minutes: 20,
    tz: "Africa/Cairo",
    doctors: [
      { name: "د. الشربيني", specialty: "أسنان" },
      { name: "د. هدى", specialty: "باطنة" },
    ],
  });
});

after(() => {
  resetDbInstance();
  llm?.close();
  rmSync(work, { recursive: true, force: true });
});

// ── item 1: a surname is a name ─────────────────────────────────────────────

test("a doctor on staff named الشربيني is booked, not answered as a specialty", async () => {
  const phone = "+201000002011";
  propose = { start_at: "2026-12-20T10:00:00", end_at: "2026-12-20T10:20:00" };
  const first = await say(clinic.id, phone, "عايز أحجز مع د. الشربيني");
  assert.doesNotMatch(
    first,
    /مفيش عندنا دكتور تخصص الشربيني/,
    `the clinic is not told it has no doctor for its own doctor: ${first}`,
  );
  // 2026-12-15: a bare yes to a list of times asks which one, so the patient names the time the
  // model proposes; the booking keeps the doctor the patient named. The rest is unchanged.
  const askedWhich = await say(clinic.id, phone, "أيوه");
  assert.match(askedWhich, /أنهي وقت|which time/i, `a bare yes to a list asks which time: ${askedWhich}`);
  const held = await say(clinic.id, phone, "الساعة 10:00 يوم 2026-12-20");
  assert.match(held, /اسم حضرتك|your name/i, `the named time is held and the name asked: ${held}`);
  const booked = await say(clinic.id, phone, "سارة علي");
  assert.match(booked, /تم حجز موعدك|booked/, `the booking is written: ${booked}`);
  const rows = mine(clinic.id, phone);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].doctor_name, "د. الشربيني", "with the doctor the patient named");
});

test("Egyptian surnames read as names, and real specialties still read as specialties", () => {
  for (const surname of ["الشربيني", "منصوري", "البدري", "الجندي", "الشاذلي", "صبحي", "فهمي", "لطفي", "رمزي"]) {
    assert.equal(
      missingSpecialtyMention(clinic, `عايز دكتور ${surname}`),
      null,
      `${surname} is a name, not a specialty`,
    );
  }
  assert.equal(missingSpecialtyMention(clinic, "عايز دكتور عيون"), "عيون");
  assert.equal(missingSpecialtyMention(clinic, "عايز دكتور بيطري"), "بيطري");
});

// ── item 2: impossible days ─────────────────────────────────────────────────

test("a day that does not exist is not a booking day", () => {
  const now = new Date("2026-12-11T09:00:00+02:00");
  for (const text of ["31 فبراير", "30 فبراير", "29 فبراير 2027", "2026-02-30", "2027-02-31"]) {
    assert.equal(parseTargetDate(text, "Africa/Cairo", now), null, `${text} does not exist`);
  }
  assert.equal(parseTargetDate("29 فبراير 2028", "Africa/Cairo", now)?.date, "2028-02-29", "2028 is a leap year");
  assert.equal(parseTargetDate("28 فبراير", "Africa/Cairo", now)?.date, "2027-02-28", "a real day still parses");
});

test("no impossible date is ever written to the calendar", async () => {
  const phone = "+201000002012";
  propose = { start_at: "2027-03-03T10:00:00", end_at: "2027-03-03T10:20:00" };
  await say(clinic.id, phone, "عايز أحجز مع د. الشربيني يوم 31 فبراير");
  await say(clinic.id, phone, "أيوه");
  const rows = mine(clinic.id, phone);
  for (const row of rows) {
    const day = row.start_at.slice(0, 10);
    const back = new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10);
    assert.equal(back, day, `every written day is a real day: ${day}`);
  }
});

// ── item 3: a past day does not roll a year forward silently ────────────────

test("a day that already passed this year is asked about, never silently rolled", () => {
  const now = new Date("2026-12-11T09:00:00+02:00");
  const parsed = parseTargetDate("5 ديسمبر", "Africa/Cairo", now);
  assert.equal(parsed?.date, "2027-12-05");
  assert.equal(parsed?.rolledYear, true, "the engine knows it moved a year");
  assert.equal(parsed?.yearWritten, false, "and that the patient did not write the year");
  assert.equal(parseTargetDate("5 ديسمبر 2027", "Africa/Cairo", now)?.yearWritten, true, "a year the patient wrote is theirs");
});

test("a confirmation for another year prints the year", () => {
  assert.equal(dateLabel("2027-12-05T10:00:00", "ar", "2026-12-11T09:00:00"), "الأحد 5 ديسمبر 2027");
  assert.equal(dateLabel("2026-12-15T10:00:00", "ar", "2026-12-11T09:00:00"), "الثلاثاء 15 ديسمبر", "this year keeps the short label");
});

test("a past day is asked about end to end, and the booking it makes says the year", async () => {
  const phone = "+201000002013";
  const past = pastDayThisYear();
  propose = { start_at: `${past.nextYear}T10:00:00`, end_at: `${past.nextYear}T10:20:00` };
  const asked = await say(clinic.id, phone, `عايز أحجز مع د. الشربيني يوم ${past.text}`);
  assert.match(asked, /تقصد/, `the bot asks which day the patient means: ${asked}`);
  assert.match(asked, new RegExp(String(Number(past.nextYear.slice(0, 4)))), `and prints the year it means: ${asked}`);
  assert.equal(mine(clinic.id, phone).length, 0, "nothing is booked before the patient answers");

  let reply = await say(clinic.id, phone, "أيوه");
  for (let i = 0; i < 3 && !/تم حجز موعدك|booked/.test(reply); i++) {
    reply = await say(clinic.id, phone, i === 0 ? "أحمد حسن" : "أيوه");
  }
  assert.match(reply, /تم حجز موعدك|booked/, `the booking is written: ${reply}`);
  const rows = mine(clinic.id, phone);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].start_at.slice(0, 10), past.nextYear, "on the day the patient agreed to");
  assert.match(reply, new RegExp(String(Number(past.nextYear.slice(0, 4)))), `the confirmation prints the year: ${reply}`);
});

// ── item 4: a date in a non-booking sentence is a reference ────────────────

test("a date with a year far in the past is a reference, not an intention", () => {
  const now = new Date("2026-12-11T09:00:00+02:00");
  assert.equal(parseTargetDate("مولود 20/12/1990", "Africa/Cairo", now), null);
  assert.equal(parseTargetDate("مولود 20/12/1990 وعايز أحجز", "Africa/Cairo", now), null);
  assert.equal(parseTargetDate("عايز أحجز يوم 20/12", "Africa/Cairo", now)?.date, "2026-12-20", "a booking sentence still books");
  assert.equal(parseTargetDate("500 جنيه", "Africa/Cairo", now), null);
  assert.equal(parseTargetDate("20 دقيقة", "Africa/Cairo", now), null);
  assert.equal(parseTargetDate("01000000001", "Africa/Cairo", now), null);
});

test("a birth date does not become the booking day", async () => {
  // A Sunday-closed clinic: if the birth date were read as the booking day, the answer would name
  // the Sunday in it.
  const closedClinic = createClinic({
    name: "عيادة الأحد المقفول",
    address: "شارع ١٠",
    phone: "+201000001002",
    slug: "r18-closed",
    status: "active",
    working_hours: { ...WORKING, sun: [] },
    slot_minutes: 20,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. هدى", specialty: "باطنة" }],
  });
  const phone = "+201000002014";
  propose = { start_at: "2026-12-22T10:00:00", end_at: "2026-12-22T10:20:00" };
  const reply = await say(closedClinic.id, phone, "مولود 20/12/1990 وعايز أحجز مع د. هدى");
  assert.doesNotMatch(reply, /20 ديسمبر/, `the birth date is not the booking day: ${reply}`);
  // The Sunday the birth date points at is shut: reading it as the booking day shows up as the
  // closed-day answer about a day the patient never asked for.
  assert.doesNotMatch(reply, /مغلقة|closed/, `and the clinic's Sunday is not the topic: ${reply}`);
});

// ── item 5: the re-offer copy names what actually happened ─────────────────

test("a slot that left the schedule is not reported as taken", () => {
  const slot = { start_at: "2026-12-24T09:00:00", end_at: "2026-12-24T09:20:00" };
  assert.equal(slotGoneReason(slot, clinic, "د. هدى", { now: new Date("2026-12-11T09:00:00+02:00") }), null);
  // The slot length changed after the slot was offered: the time is no longer in the schedule.
  const longer = updateClinic(clinic.id, { slot_minutes: 45 })!;
  assert.equal(
    slotGoneReason(slot, longer, "د. هدى", { now: new Date("2026-12-11T09:00:00+02:00") }),
    "changed",
    "a schedule change is not a race",
  );
  updateClinic(clinic.id, { slot_minutes: 20 });
  // A day that has already passed.
  assert.equal(
    slotGoneReason(slot, clinic, "د. هدى", { now: new Date("2026-12-25T09:00:00+02:00") }),
    "past",
  );
});

test("a schedule change mid-confirmation says so, and a real race still says taken", async () => {
  const phone = "+201000002015";
  // The patient asks for this day. The engine saves its real opening times before the edit.
  const offer = await say(clinic.id, phone, "عايز أحجز مع د. هدى 2026-12-24");
  assert.match(offer, /9:00/, `the engine offers its own times: ${offer}`);

  updateClinic(clinic.id, { working_hours: { ...WORKING, thu: [["09:05", "18:00"]] } });
  // 24 December 2026 is a Thursday: moving the start to 09:05 removes the offered 09:00.
  // 2026-12-15: the yes over a list asks which time, so the patient names the 9:00 the engine
  // offered — the very time the schedule change removed.
  const askedWhich = await say(clinic.id, phone, "أيوة");
  assert.match(askedWhich, /أنهي وقت|which time/i, `a bare yes to a list asks which time: ${askedWhich}`);
  const moved = await say(clinic.id, phone, "الساعة 9:00");
  assert.match(moved, /المواعيد اتغيرت|times changed/, `the copy names the schedule change: ${moved}`);
  assert.doesNotMatch(moved, /اتحجز قبل رسالتك بلحظة/, `and does not blame another patient: ${moved}`);
  updateClinic(clinic.id, { working_hours: WORKING });
});

// ── item 6: a clinic with no doctors answers both ways the same ────────────

test("a clinic with no doctors answers a doctor request with the same sentence as a booking request", async () => {
  const emptyClinic = createClinic({
    name: "عيادة بدون أطباء",
    address: "شارع ١١",
    phone: "+201000001003",
    slug: "r18-empty",
    status: "active",
    working_hours: WORKING,
    slot_minutes: 20,
    tz: "Africa/Cairo",
    doctors: [],
  });
  const doctorRequest = await say(emptyClinic.id, "+201000002016", "عايز دكتور عيون");
  const bookingRequest = await say(emptyClinic.id, "+201000002017", "عايز أحجز موعد");
  assert.match(doctorRequest, /فريق العيادة|clinic team/, `the clinic hands it to its team: ${doctorRequest}`);
  assert.equal(doctorRequest, bookingRequest, "the same sentence for both");
});
