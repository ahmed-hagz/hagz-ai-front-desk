/**
 * Round 23 — a multi-service clinic does not book before the service is known, a booking with no
 * matching price is never shown a made-up one, and a doctor change that also changes the appointment
 * length gets its own copy instead of "that time has gone" (2026-12-11).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";

import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r23-"));
process.env.DB_PATH = path.join(work, "r23.db");
process.env.PORTAL_SESSION_SECRET = "r23-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r23-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.LLM_API_KEY = "test-key";
process.env.LLM_RETRY_MAX_MS = "100";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { createClinic, type Clinic } from "../src/db/clinic.js";
import { listAppointments, createAppointment } from "../src/db/appointment.js";
import { nowNaiveInZone } from "../src/booking.js";
import { getConversationState } from "../src/db/conversationState.js";
import { parseTargetDate } from "../src/flows.js";
import { clinicServiceNames, resolveService } from "../src/serviceResolve.js";
import { createApp } from "../src/server.js";
import { judgeProposedSlot } from "../src/slotOffer.js";
import { renderDashboardHtml } from "../src/dashboard.js";
import type { Express } from "express";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "18:00"]];
  return acc;
}, {});

let app: Express;
let multi: Clinic;
let single: Clinic;
let llm: Server | undefined;
let propose = { start_at: "2026-12-20T10:00:00", end_at: "2026-12-20T10:20:00" };
let patientName: string | null = null;
let modelReply = "تمام.";
let modelAction = "book-something";
let modelReason = "";

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      const content = JSON.stringify({
        intent: "booking",
        confidence: 0.95,
        action: modelAction,
        patient_name: patientName,
        slot: modelAction === "book-something" || modelAction === "reschedule-booking" ? propose : null,
        reply: modelReply,
        reason: modelReason,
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

/** Answer the engine's own confirmation question until the turn stops asking for one. */
const confirmUntilDone = async (clinicId: number, phone: string) => {
  let reply = await say(clinicId, phone, "أيوه أكد");
  for (let i = 0; i < 3 && /رد بـ "أيوه"|Reply "yes"/i.test(reply); i += 1) {
    reply = await say(clinicId, phone, "أيوه");
  }
  return reply;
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
  multi = createClinic({
    name: "عيادة الثلاثة والعشرين",
    address: "شارع ١٢",
    phone: "+201000002001",
    slug: "r23multi",
    status: "active",
    working_hours: WORKING,
    slot_minutes: 20,
    tz: "Africa/Cairo",
    services: [{ name: "كشف" }, { name: "استشارة" }, { name: "تنظيف أسنان" }],
    price_list: [
      { service: "كشف", price: 200, currency: "EGP" },
      { service: "استشارة", price: 300, currency: "EGP" },
    ],
    doctors: [
      { name: "د. النور", specialty: "أسنان", slot_minutes: 20 },
      { name: "د. هاني", specialty: "أسنان", slot_minutes: 30 },
    ],
  });
  single = createClinic({
    name: "عيادة خدمة واحدة",
    address: "شارع ٩",
    phone: "+201000002002",
    slug: "r23single",
    status: "active",
    working_hours: WORKING,
    slot_minutes: 20,
    tz: "Africa/Cairo",
    services: [{ name: "كشف" }],
    price_list: [{ service: "كشف", price: 150, currency: "EGP" }],
    doctors: [{ name: "د. سلمى", specialty: "باطنة" }],
  });
});

after(() => {
  resetDbInstance();
  llm?.close();
  rmSync(work, { recursive: true, force: true });
});

// ── 1: a multi-service clinic asks for the service and writes nothing ──────

test("a multi-service clinic asks which service before it writes the booking", async () => {
  const phone = "+201000007011";
  const day = shift(today(), 4);
  propose = { start_at: `${day}T10:00:00`, end_at: `${day}T10:20:00` };
  modelAction = "book-something";
  modelReason = ""; // the model never said which service
  patientName = "سارة علي";
  try {
    const reply = await say(multi.id, phone, `عايز أحجز يوم ${day} الساعة 10 مع د. النور`);
    assert.match(reply, /كشف/, `the service question names the clinic's services: ${reply}`);
    assert.match(reply, /استشارة/, `all of them, not just the first: ${reply}`);
    assert.equal(mine(multi.id, phone).length, 0, "nothing is written before the service is known");
  } finally {
    modelReason = "";
    patientName = null;
  }
});

test("the service answer books the held slot for that service and its price", async () => {
  const phone = "+201000007012";
  const day = shift(today(), 4);
  propose = { start_at: `${day}T11:00:00`, end_at: `${day}T11:20:00` };
  modelAction = "book-something";
  modelReason = "";
  patientName = "سارة علي";
  try {
    await say(multi.id, phone, `عايز أحجز يوم ${day} الساعة 11 مع د. النور`);
    assert.equal(mine(multi.id, phone).length, 0, "still nothing written");
    const reply = await say(multi.id, phone, "استشارة");
    const rows = mine(multi.id, phone);
    assert.equal(rows.length, 1, `the booking is written after the service answer: ${reply}`);
    assert.equal(rows[0].reason, "استشارة", "the chosen service is what the row carries");
    assert.equal(rows[0].start_at, propose.start_at, "and it is the held slot, not a new one");
    assert.match(reply, /300/, `the confirmation prices the chosen service: ${reply}`);
  } finally {
    modelReason = "";
    patientName = null;
  }
});

// ── 2 (control): a single-service clinic books without asking ──────────────

test("a single-service clinic books straight away, with the service on the row", async () => {
  const phone = "+201000007021";
  const day = shift(today(), 4);
  propose = { start_at: `${day}T12:00:00`, end_at: `${day}T12:20:00` };
  modelAction = "book-something";
  modelReason = "";
  patientName = "سارة علي";
  try {
    const reply = await say(single.id, phone, `عايز أحجز يوم ${day} الساعة 12`);
    const rows = mine(single.id, phone);
    const reply2 = await say(single.id, phone, "أيوه");
    assert.equal(mine(single.id, phone).length, 1, `nothing is asked on a single-service clinic: ${reply} / ${reply2}`);
    const rows2 = mine(single.id, phone);
    assert.equal(rows2[0].reason, "كشف", "the only service is the reason");
    assert.doesNotMatch(reply + reply2, /لأي خدمة/, "no service question");
  } finally {
    modelReason = "";
    patientName = null;
  }
});

// ── 3: a booking with no matching price is never priced at a made-up number ─

test("the dashboard counts a priced booking and does not invent a price for an unpriced one", () => {
  // Its own clinic: the bookings the tests above write into `multi` would move the total.
  const dash = createClinic({
    name: "عيادة الأرقام",
    address: "شارع ٣",
    phone: "+201000002003",
    slug: "r23dash",
    status: "active",
    working_hours: WORKING,
    slot_minutes: 20,
    tz: "Africa/Cairo",
    services: [{ name: "كشف" }, { name: "تنظيف أسنان" }],
    price_list: [
      { service: "كشف", price: 137, currency: "EGP" },
      { service: "استشارة", price: 300, currency: "EGP" },
    ],
    doctors: [{ name: "د. النور", specialty: "أسنان", slot_minutes: 20 }],
  });
  const priced = createAppointment({
    clinic_id: dash.id,
    phone: "+201000007031",
    name: "سارة علي",
    start_at: "2026-12-21T09:00:00",
    end_at: "2026-12-21T09:20:00",
    status: "confirmed",
    doctor_name: "د. النور",
    reason: "كشف",
  } as any);
  assert.ok(priced, "the priced appointment is written");
  createAppointment({
    clinic_id: dash.id,
    phone: "+201000007032",
    name: "منى حسن",
    start_at: "2026-12-22T09:00:00",
    end_at: "2026-12-22T09:20:00",
    status: "confirmed",
    doctor_name: "د. النور",
    reason: "تنظيف أسنان",
  } as any);
  const html = renderDashboardHtml(dash, listAppointments({ clinicId: dash.id }), [], "ar");
  // 200 for the priced booking; the unpriced one contributes nothing. The old code would have
  // shown 200 + 200 = 400 (first price-list entry) or 200 + 400 = 600 (the flat fallback).
  assert.match(html, /137 ج\.م إجمالي السجل/, "only the priced booking is counted");
  assert.doesNotMatch(html, /274 ج\.م إجمالي السجل/, "no first-price-list-entry fallback for the unpriced one");
  assert.doesNotMatch(html, /537 ج\.م/, "and no flat 400 fallback on top of the priced one");
  assert.match(html, /حجز من غير سعر/, "the dashboard says a booking has no price instead of guessing");
});

// ── 4: a doctor change that changes the length has its own copy ────────────

test("a doctor change with a different slot length says so and re-offers, not \"that time has gone\"", async () => {
  const phone = "+201000007041";
  const day = shift(today(), 5);
  propose = { start_at: `${day}T10:00:00`, end_at: `${day}T10:20:00` };
  modelAction = "book-something";
  modelReason = "كشف";
  patientName = null;
  try {
    await say(multi.id, phone, `عايز أحجز يوم ${day} الساعة 10 مع د. النور`);
    await say(multi.id, phone, "اسمي سارة علي");
    modelAction = "reply";
    modelReply = "تمام، د. هاني متاح.";
    // 2026-12-15: the length copy for the new doctor is what this test is about. It comes on the
    // turn that changes the doctor, because that is when the hold stops fitting the grid; the old
    // version reached it a turn later through a bare yes, which no longer chooses a time.
    const reply = await say(multi.id, phone, "خليها مع د. هاني");
    modelAction = "book-something";
    modelReply = "تمام.";
    assert.match(reply, /د\. هاني/, `the copy names the new doctor: ${reply}`);
    assert.match(reply, /30|20/, `and explains the length difference: ${reply}`);
    assert.doesNotMatch(reply, /اتحجز قبل رسالتك|taken a moment ago/, `it is not the slot-race copy: ${reply}`);
    const rows = mine(multi.id, phone).filter((a) => a.doctor_name === "د. هاني");
    assert.equal(rows.length, 0, "nothing is written at a length that does not fit");
  } finally {
    patientName = null;
    modelReason = "";
  }
});

// ── NEW 1: a day phrase is never the patient's name ────────────────────────

test("a day phrase answers the name question as a day, never as a name", async (t) => {
  // Pinned to a Wednesday (2026-12-16) so «السبت الجاي» names exactly one Saturday. Run on a
  // Friday and the phrase can point at the very day the patient already holds, and the engine
  // rightly asks which day instead of naming one — a correct answer that the old wall-clock
  // expectation read as a failure (2026-12-13).
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-16T09:00:00Z") });
  const phone = "+201000007051";
  const day = shift(today(), 6);
  propose = { start_at: `${day}T10:00:00`, end_at: `${day}T10:20:00` };
  modelAction = "book-something";
  modelReason = "كشف";
  patientName = null;
  try {
    await say(multi.id, phone, `عايز أحجز يوم ${day} الساعة 10 مع د. النور`);
    await say(multi.id, phone, "أيوه");
    const reply = await say(multi.id, phone, "السبت الجاي");
    const rows = mine(multi.id, phone);
    assert.equal(
      rows.filter((a) => (a.name ?? "").includes("السبت")).length,
      0,
      `no appointment carries the day phrase as a name: ${JSON.stringify(rows.map((r) => r.name))}`,
    );
    assert.equal(rows.length, 0, `nothing books on the held day from a day phrase: ${reply}`);
    assert.match(reply, /السبت|سبت|10:00|الجمعة/, `the day is answered as a day: ${reply}`);
  } finally {
    patientName = null;
    modelReason = "";
    t.mock.timers.reset();
  }
});

// ── NEW 2: a yes whose model reply carries the name must book or ask ───────

test("a yes that comes back with the name books instead of relaying a bare acknowledgment", async () => {
  const phone = "+201000007061";
  const day = shift(today(), 7);
  propose = { start_at: `${day}T11:00:00`, end_at: `${day}T11:20:00` };
  modelAction = "book-something";
  modelReason = "كشف";
  patientName = null;
  try {
    await say(multi.id, phone, `عايز أحجز كشف يوم ${day} الساعة 11 مع د. النور`);
    patientName = "سارة علي";
    modelReply = "تمام.";
    const reply = await say(multi.id, phone, "أيوه");
    const rows = mine(multi.id, phone);
    assert.equal(rows.length, 1, `the booking is written, not a bare acknowledgment: ${reply}`);
    assert.equal(rows[0].name, "سارة علي", "with the name the model returned");
    assert.match(reply, /تم حجز|السعر|11:00/, `the confirmation is real: ${reply}`);
  } finally {
    patientName = null;
    modelReason = "";
    modelReply = "تمام.";
  }
});

// ── NEW 3: the "next" qualifier on a weekday ───────────────────────────────

test("«الجمعة الجاية» is next week's Friday, in both spellings", () => {
  const friday = new Date("2026-12-11T09:00:00Z"); // a Friday in Cairo
  assert.equal(parseTargetDate("الجمعة الجاية", "Africa/Cairo", friday)?.date, "2026-12-18");
  assert.equal(parseTargetDate("الجمعه الجايه", "Africa/Cairo", friday)?.date, "2026-12-18");
  assert.equal(parseTargetDate("الجمعة القادمة", "Africa/Cairo", friday)?.date, "2026-12-18");
  // Without the qualifier the nearest Friday is today, which is right.
  assert.equal(parseTargetDate("الجمعة", "Africa/Cairo", friday)?.date, "2026-12-11");
  assert.equal(parseTargetDate("السبت الجاي", "Africa/Cairo", friday)?.date, "2026-12-12");
});

// ── the price list supplies prices, never services ─────────────────────────

test("a default price-list entry does not become a service the clinic never listed", () => {
  const one = createClinic({
    name: "عيادة خدمة الأسنان",
    address: "شارع ٧",
    phone: "+201000002004",
    slug: "r23one",
    status: "active",
    working_hours: WORKING,
    slot_minutes: 20,
    tz: "Africa/Cairo",
    services: [{ name: "أسنان" }],
    price_list: [{ service: "كشف عام", price: 200, currency: "EGP" }],
    doctors: [{ name: "د. سلمى", specialty: "أسنان", slot_minutes: 20 }],
  });
  assert.deepEqual(clinicServiceNames(one), ["أسنان"], "only the service the clinic lists");
  assert.equal(resolveService(one, "كشف"), null, "the seeded price-list name is not a service");
  assert.equal(resolveService(one, "أسنان"), "أسنان");
});

// ── a bare yes with a slot on a multi-service clinic asks, never apologises ─

test("a yes on a multi-service clinic asks for the service instead of dead-ending", async () => {
  const phone = "+201000007071";
  const day = shift(today(), 8);
  propose = { start_at: `${day}T10:00:00`, end_at: `${day}T10:20:00` };
  modelAction = "book-something";
  modelReason = "";
  patientName = "سارة علي";
  try {
    await say(multi.id, phone, "أنا سارة علي");
    await say(multi.id, phone, `عايز أحجز يوم ${day} الساعة 10 مع د. النور`);
    const reply = await say(multi.id, phone, "أيوه");
    assert.match(reply, /لأي خدمة|which service/, `the service question, not an apology: ${reply}`);
    assert.doesNotMatch(reply, /حصل تعطل|apology|sorry, something/i, `never the glitch line: ${reply}`);
    assert.equal(mine(multi.id, phone).length, 0, "and nothing is written before the service");
  } finally {
    patientName = null;
    modelReason = "";
  }
});

// ── round 24: a doctor change in any message shape, re-offered from the asked hour ─

test("a doctor change with no time in the message gets the length copy, not the schedule copy", async () => {
  const phone = "+201000007081";
  const day = shift(today(), 9);
  propose = { start_at: `${day}T11:00:00`, end_at: `${day}T11:20:00` };
  modelAction = "book-something";
  modelReason = "كشف";
  patientName = null;
  try {
    await say(multi.id, phone, `عايز أحجز يوم ${day} الساعة 11 مع د. النور`);
    modelAction = "reply";
    modelReply = "تمام، د. هاني متاح.";
    const reply = await say(multi.id, phone, "خليها مع د. هاني");
    assert.match(reply, /د\. هاني/, `the copy names the new doctor: ${reply}`);
    assert.match(reply, /30/, `and the length difference: ${reply}`);
    assert.doesNotMatch(reply, /اتغيرت من وقت ما عرضته|taken a moment ago/, `not the schedule or race copy: ${reply}`);
    // Re-offered from the hour the patient asked for, forward — never 9:00 first.
    assert.doesNotMatch(reply, /9:00|9:30|10:00/, `the times start at the asked hour: ${reply}`);
    assert.equal(mine(multi.id, phone).length, 0, "nothing written at the wrong length");
  } finally {
    patientName = null;
    modelReason = "";
    modelReply = "تمام.";
    modelAction = "book-something";
  }
});

// ── round 25: a time the engine just offered is booked, not refused ────────

// ── round 26: a patient who already has an appointment is moved, never given a second one ─

test("a patient who already has an appointment gets it moved, not a second one", async () => {
  const phone = "+201000007101";
  const day = shift(today(), 11);
  modelAction = "book-something";
  modelReason = "كشف";
  patientName = "منى";
  try {
    propose = { start_at: `${day}T10:00:00`, end_at: `${day}T10:20:00` };
    await say(single.id, phone, `اسمي منى، عايزة أحجز يوم ${day} الساعة 10`);
    await say(single.id, phone, "أيوه أكد");
    const first = mine(single.id, phone);
    assert.equal(first.length, 1, "the first appointment is written");
    assert.equal(first[0].start_at, `${day}T10:00:00`);

    // A second, different free time in the same clinic: a move, not an addition.
    propose = { start_at: `${day}T11:00:00`, end_at: `${day}T11:20:00` };
    const reply = await say(single.id, phone, `عايزة أحجز يوم ${day} الساعة 11:00`);
    const rows = mine(single.id, phone);
    assert.equal(rows.length, 1, `one appointment for one patient, not two: ${JSON.stringify(rows)}`);
    assert.equal(rows[0].start_at, `${day}T11:00:00`, `the appointment moved to the new time. reply: ${reply} rows: ${JSON.stringify(rows)}`);
    assert.equal(rows[0].id, first[0].id, "the same appointment, moved");
    assert.match(reply, /تغيير|نقل|moved/i, `the copy says it moved: ${reply}`);
    assert.doesNotMatch(reply, /معادك المحجوز بالفعل|already booked for you/i, `never "already yours": ${reply}`);
  } finally {
    patientName = null;
    modelReason = "";
  }
});

test("naming the time the patient already holds writes nothing and says it is theirs", async () => {
  const phone = "+201000007102";
  const day = shift(today(), 12);
  modelAction = "book-something";
  modelReason = "كشف";
  patientName = "نور";
  try {
    propose = { start_at: `${day}T10:00:00`, end_at: `${day}T10:20:00` };
    await say(single.id, phone, `اسمي نور، عايزة أحجز يوم ${day} الساعة 10`);
    await say(single.id, phone, "أيوه أكد");
    assert.equal(mine(single.id, phone).length, 1, "the first appointment is written");

    const reply = await say(single.id, phone, `عايزة أحجز يوم ${day} الساعة 10`);
    const rows = mine(single.id, phone);
    assert.equal(rows.length, 1, `still one appointment: ${JSON.stringify(rows)}`);
    assert.match(reply, /معادك المحجوز بالفعل|already booked for you/i, `it says the time is already theirs: ${reply}`);
    assert.doesNotMatch(reply, /تم حجز موعدك|appointment is booked/i, `not a fresh booking: ${reply}`);
  } finally {
    patientName = null;
    modelReason = "";
  }
});

// ── round 26: the service comes from the patient, never from the model's own reading ─

test("a service the model inferred on its own does not book a multi-service clinic", async () => {
  const phone = "+201000007103";
  const day = shift(today(), 13);
  propose = { start_at: `${day}T10:00:00`, end_at: `${day}T10:20:00` };
  modelAction = "book-something";
  modelReason = "كشف"; // the model's own inference; the patient never said it
  patientName = "هدى";
  try {
    await say(multi.id, phone, `اسمي هدى، عايزة أحجز يوم ${day} الساعة 10`);
    const reply = await confirmUntilDone(multi.id, phone);
    assert.match(reply, /لأي خدمة|which service/, `it asks instead of picking the inferred one: ${reply}`);
    assert.equal(mine(multi.id, phone).length, 0, "nothing is written on an inferred service");
  } finally {
    patientName = null;
    modelReason = "";
  }
});

test("a service the patient names themselves books, even when the model said nothing", async () => {
  const phone = "+201000007104";
  const day = shift(today(), 13);
  propose = { start_at: `${day}T12:00:00`, end_at: `${day}T12:20:00` };
  modelAction = "book-something";
  modelReason = "";
  patientName = "هدى";
  try {
    await say(multi.id, phone, `اسمي هدى، عايزة أحجز استشارة يوم ${day} الساعة 12`);
    const reply = await confirmUntilDone(multi.id, phone);
    const rows = mine(multi.id, phone);
    assert.equal(rows.length, 1, `the patient's own service books: ${reply}`);
    assert.equal(rows[0].reason, "استشارة", "the row carries the service the patient chose");
  } finally {
    patientName = null;
    modelReason = "";
  }
});

// ── round 25 (the test that was owed): a time the engine just offered is booked ─

test("a time the engine just offered is booked when the patient picks it", async () => {
  const phone = "+201000007105";
  const day = shift(today(), 14);
  // Somebody else holds 10:00, so the engine refuses and re-offers from the calendar.
  createAppointment({
    clinic_id: single.id,
    phone: "+201000007199",
    name: "مريض آخر",
    doctor_name: "د. سلمى",
    start_at: `${day}T10:00:00`,
    end_at: `${day}T10:20:00`,
    status: "confirmed",
    source: "whatsapp",
    reason: "كشف",
  });
  propose = { start_at: `${day}T10:00:00`, end_at: `${day}T10:20:00` };
  modelAction = "book-something";
  modelReason = "كشف";
  patientName = "ريم";
  try {
    const refused = await say(single.id, phone, `اسمي ريم، عايزة أحجز يوم ${day} الساعة 10`);
    const offered = (getConversationState(phone, single.id)?.context as { offeredSlots?: { day: string; times: string[] } })
      ?.offeredSlots;
    assert.ok(offered?.times?.length, `the engine re-offered after the refusal: ${refused}`);
    assert.ok(!offered.times.includes("10:00"), `the taken time is not offered back: ${JSON.stringify(offered)}`);

    // The patient picks a time the engine itself printed a moment ago.
    const pick = offered.times[0];
    const reply = await say(single.id, phone, `خليها ${pick}`);
    const rows = mine(single.id, phone);
    assert.equal(rows.length, 1, `the offered time is booked, not refused: ${reply} ${JSON.stringify(rows)}`);
    assert.equal(rows[0].start_at, `${day}T${pick}:00`, "at the time the engine offered");
    assert.doesNotMatch(reply, /مش من اللي عرضته|مش هقدر أحجز|اتحجز قبل رسالتك/, `no refusal for an offered time: ${reply}`);
  } finally {
    patientName = null;
    modelReason = "";
  }
});

// ── round 27: the slot the engine is holding survives its own service question ─

test("a service answer books the held slot instead of refusing it as invented", async () => {
  const phone = "+201000007106";
  const day = shift(today(), 15);
  modelAction = "book-something";
  modelReason = "";
  patientName = "نهى سامي";
  try {
    // 1. The model offers 12:00; the engine prints it.
    propose = { start_at: `${day}T12:00:00`, end_at: `${day}T12:20:00` };
    await say(multi.id, phone, `عايزة أحجز يوم ${day} مع د. النور`);
    // 2. The patient moves to 12:20; the clinic asks which service and holds 12:20.
    propose = { start_at: `${day}T12:20:00`, end_at: `${day}T12:40:00` };
    const asked = await say(multi.id, phone, "خليها 12:20");
    assert.match(asked, /لأي خدمة|which service/, `the service question: ${asked}`);
    assert.equal(mine(multi.id, phone).length, 0, "nothing written while the service is unknown");
    // 3. The model re-proposes the held 12:20 on the answer turn: not an invention.
    const reply = await say(multi.id, phone, "استشارة");
    const rows = mine(multi.id, phone);
    assert.equal(rows.length, 1, `the held slot is booked, not refused: ${reply}`);
    assert.equal(rows[0].start_at, `${day}T12:20:00`, "at the time the engine held");
    assert.equal(rows[0].reason, "استشارة", "for the service the patient answered");
    assert.doesNotMatch(reply, /مش من اللي عرضته|invented/i, `no invented-slot refusal: ${reply}`);
    assert.match(reply, /12:20|السعر|جنيه/, `the confirmation names the time: ${reply}`);
  } finally {
    patientName = null;
    modelReason = "";
  }
});
test("a hold only covers its own slot, and never a time nobody printed", () => {
  const day = shift(today(), 16);
  const offered = { day, times: ["10:00"] };
  // Never offered, never held.
  assert.equal(
    judgeProposedSlot({ startAt: `${day}T16:30:00`, offered, patientStatedTime: false }),
    "invented",
    "a time nobody printed is invented",
  );
  // A hold that is over, or a hold for another time, does not open the door.
  assert.equal(
    judgeProposedSlot({ startAt: `${day}T16:30:00`, offered, patientStatedTime: false, heldByEngine: `${day}T12:20:00` }),
    "invented",
    "a stale or unrelated hold leaves the time invented",
  );
  // The slot the engine is actually holding is a time the patient has seen.
  assert.equal(
    judgeProposedSlot({ startAt: `${day}T12:20:00`, offered, patientStatedTime: false, heldByEngine: `${day}T12:20:00` }),
    "offered",
    "the held slot counts as offered",
  );
  // And the patient's own words still win over everything.
  assert.equal(
    judgeProposedSlot({ startAt: `${day}T16:30:00`, offered, patientStatedTime: true, heldByEngine: null }),
    "patient-stated",
    "a time the patient states is theirs to book",
  );
});

// ── round 28: a move that also changes the day names both days ─

test("a cross-day move names both days, not two times", async (t) => {
  // Pinned so the two dates are fixed, and the old day is read back from the date the test chose
  // instead of the literal "19" and "ديسمبر" that only matched while the run happened to fall in
  // December (2026-12-13).
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-16T09:00:00Z") });
  const phone = "+201000007111";
  const tue = shift(today(), 19);
  const thu = shift(today(), 21);
  modelAction = "book-something";
  modelReason = "كشف";
  patientName = "منى";
  try {
    propose = { start_at: `${tue}T10:00:00`, end_at: `${tue}T10:20:00` };
    await say(single.id, phone, `اسمي منى، عايزة أحجز يوم ${tue} الساعة 10`);
    await say(single.id, phone, "أيوه أكد");
    assert.equal(mine(single.id, phone).length, 1, "the first appointment is written");

    propose = { start_at: `${thu}T09:00:00`, end_at: `${thu}T09:20:00` };
    const reply = await say(single.id, phone, `عايزة أحجز كمان يوم ${thu} الساعة 9:00`);
    const rows = mine(single.id, phone);
    assert.equal(rows.length, 1, "one appointment, moved");
    assert.equal(rows[0].start_at, `${thu}T09:00:00`, "moved to the new day");
    // The copy must not read as a one-hour shift: both days are named.
    const oldDay = Number(tue.slice(8, 10));
    const oldMonth = new Intl.DateTimeFormat("ar-EG", { month: "long", timeZone: "Africa/Cairo" })
      .format(new Date(`${tue}T12:00:00+02:00`));
    const mentionsTue =
      new RegExp(`(^|\\D)${oldDay}(\\D|$)`).test(reply) ||
      reply.includes(String(oldDay).replace(/\d/g, (d) => "٠١٢٣٤٥٦٧٨٩"[Number(d)])) ||
      reply.includes(oldMonth);
    assert.match(reply, /تغيير|نقل|moved/i, `the copy says it moved: ${reply}`);
    assert.ok(mentionsTue, `the copy names the old day too: ${reply}`);
    assert.doesNotMatch(reply, /من 10:00 صباحاً لـ 9:00 صباحاً/, `not a bare time-to-time shift: ${reply}`);
  } finally {
    patientName = null;
    modelReason = "";
    t.mock.timers.reset();
  }
});

test("a model-driven move confirms the move, not a new booking or «you already have one»", async () => {
  const phone = "+201000007112";
  const tue = shift(today(), 19);
  const thu = shift(today(), 21);
  modelAction = "book-something";
  modelReason = "كشف";
  patientName = "منى";
  try {
    propose = { start_at: `${tue}T10:00:00`, end_at: `${tue}T10:20:00` };
    await say(single.id, phone, `اسمي منى، عايزة أحجز يوم ${tue} الساعة 10`);
    await say(single.id, phone, "أيوه أكد");
    assert.equal(mine(single.id, phone).length, 1, "the appointment is written");

    // The model's own reschedule-booking action: it asks first, then the patient agrees.
    modelAction = "reschedule-booking";
    propose = { start_at: `${thu}T09:20:00`, end_at: `${thu}T09:40:00` };
    const asked = await say(single.id, phone, `عايزة أغيّر الموعد ليوم ${thu} الساعة 9:20`);
    assert.match(asked, /من .*(?:لـ|إلى)|from .* to /i, `the question names both sides: ${asked}`);
    const done = await say(single.id, phone, "أيوه");
    const rows = mine(single.id, phone);
    assert.equal(rows.length, 1, "one appointment, moved");
    assert.equal(rows[0].start_at, `${thu}T09:20:00`, "moved to the new day");
    // The reply describes the move that happened (2026-12-11 round 29): it used to come back as
    // «تم حجز موعدك … 12:00», a booking header for a move, and the turn after it told the patient
    // «انت عندك معاد محجوز بالفعل» about the row the move had just written.
    assert.match(done, /من .*(?:لـ|إلى)|from .* to /i, `the confirmation names both sides: ${done}`);
    assert.doesNotMatch(done, /معاد محجوز بالفعل|already ha(?:ve|s) an appointment/i, `not «already yours»: ${done}`);
    const after = await say(single.id, phone, "أيوه");
    assert.doesNotMatch(after, /معاد محجوز بالفعل|already ha(?:ve|s) an appointment/i, `the next turn does not contradict the move: ${after}`);
    assert.equal(mine(single.id, phone).length, 1, "still one appointment");
  } finally {
    modelAction = "book-something";
    patientName = null;
    modelReason = "";
  }
});
