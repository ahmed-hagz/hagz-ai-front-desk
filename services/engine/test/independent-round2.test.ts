/**
 * Independent verification, round 2 (2026-12-10).
 *
 * Re-attack of the reschedule-draft fix. These cases drive the real engine HTTP surface with
 * a scripted model, so every assertion is about the engine's own decisions.
 *
 * Deliberate note on method: `conversation_state.context` is NOT rehydrated into a new
 * Conversation (only `human_takeover` is), so a test that seeds a draft with
 * upsertConversationState proves nothing. Every draft below is opened through real messages.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type AddressInfo } from "node:http";
import request from "supertest";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { getClinic, upsertClinic } from "../src/db/clinic.js";
import { createAppointment, listAppointments } from "../src/db/appointment.js";
import { createApp } from "../src/server.js";
import { todayInZone } from "@ai-front-desk/contracts";

function dayInCairo(offset: number): string {
  const d = new Date(`${todayInZone("Africa/Cairo")}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}
function addMin(naive: string, minutes: number): string {
  const [date, time] = naive.split("T");
  const [h, m] = time.split(":").map(Number);
  const total = h * 60 + m + minutes;
  return `${date}T${String(Math.floor(total / 60) % 24).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}:00`;
}

type Reply = Record<string, unknown>;
const say = (reply: string): Reply => ({
  intent: "query", confidence: 0.9, action: "reply", patient_name: null, doctor_name: null,
  reply, slot: null, reason: null,
});
const bookAt = (start: string): Reply => ({
  intent: "book", confidence: 0.95, action: "book-something", patient_name: null, doctor_name: null,
  reply: "حاضر", slot: { start_at: start, end_at: addMin(start, 20) }, reason: null,
});

let responder: (lastUser: string) => Reply = () => say("تحب تحجز إمتى؟");
let llmServer: ReturnType<typeof createServer>;
const work = mkdtempSync(path.join(tmpdir(), "afd-round2-"));
process.env.DB_PATH = path.join(work, "round2.db");
process.env.LLM_API_KEY = "stub-key";
process.env.INTERNAL_API_TOKEN = "test-internal-token";

function startStub(): Promise<void> {
  llmServer = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: any = {};
      try { body = JSON.parse(raw); } catch { /* stub */ }
      const msgs: any[] = Array.isArray(body?.messages) ? body.messages : [];
      const lastUser = [...msgs].reverse().find((m) => m?.role === "user")?.content ?? "";
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(responder(String(lastUser))) } }] }));
    });
  });
  return new Promise((r) => llmServer.listen(0, "127.0.0.1", () => r()));
}

const ALL_WEEK = Object.fromEntries(["sun", "mon", "tue", "wed", "thu", "fri", "sat"].map((d) => [d, [["09:00", "18:00"]]]));

before(async () => {
  await startStub();
  process.env.LLM_BASE_URL = `http://127.0.0.1:${(llmServer.address() as AddressInfo).port}`;
  upsertClinic({ name: "عيادة النيل", address: "شارع النيل", price_list: [{ service: "كشف", price: 200, currency: "EGP" }], working_hours: ALL_WEEK, slot_minutes: 20, doctors: [{ name: "طبيب العيادة", specialty: "عام" }], tz: "Africa/Cairo" });
});

after(() => {
  resetDbInstance();
  if (llmServer) llmServer.close();
  rmSync(work, { recursive: true, force: true });
});

const app = createApp();
const send = (phone: string, text: string) =>
  request(app).post("/internal/event").set("x-internal-token", "test-internal-token")
    .send({ type: "message.created", payload: { clinic_id: 1, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() } });

let seq = 5000;
const freshPhone = () => `0100005${seq++}`;
const DRAFT_PROMPT = /تحب تنقل موعدك لأنهي يوم|أنهي يوم تاني يناسبك|What date would you like to move/;
const MOVE_CONFIRM = /أحوّل موعدك|أحول موعدك|move your appointment/i;

function bookConfirmed(phone: string, start: string, name = "مريم علي") {
  const clinic = getClinic()!;
  return createAppointment({ clinic_id: clinic.id, phone, name, start_at: start, end_at: addMin(start, 20), status: "confirmed" });
}
const statusOf = (id: string) =>
  (getDbInstance().prepare("SELECT status, start_at FROM appointment WHERE id = ?").get(id) as { status: string; start_at: string });

// ── escapes ───────────────────────────────────────────────────────────────────
test("D1 — 'لأ خلاص مش عايز أغيره' leaves the draft and keeps the appointment", async () => {
  const phone = freshPhone();
  const appt = bookConfirmed(phone, `${dayInCairo(2)}T11:00:00`);
  responder = () => say("تمام.");
  const ask = await send(phone, "عايز أغير موعدي").expect(200);
  assert.match(String(ask.body.reply), DRAFT_PROMPT);
  const quit = await send(phone, "لأ خلاص مش عايز أغيره").expect(200);
  assert.doesNotMatch(String(quit.body.reply), DRAFT_PROMPT, `still trapped: ${quit.body.reply}`);
  assert.match(String(quit.body.reply), /موعدك زي ما هو|unchanged/);
  assert.equal(statusOf(appt.id).start_at, `${dayInCairo(2)}T11:00:00`);
});

test("D2 — 'خلاص سيبك' alone also leaves the draft", async () => {
  const phone = freshPhone();
  const appt = bookConfirmed(phone, `${dayInCairo(2)}T11:20:00`);
  responder = () => say("تحت أمرك.");
  await send(phone, "عايز أغير موعدي").expect(200);
  const quit = await send(phone, "خلاص سيبك").expect(200);
  assert.doesNotMatch(String(quit.body.reply), DRAFT_PROMPT, `still trapped: ${quit.body.reply}`);
  assert.equal(statusOf(appt.id).status, "confirmed");
});

test("D3 — a price question passes through an open draft and the appointment survives", async () => {
  const phone = freshPhone();
  const appt = bookConfirmed(phone, `${dayInCairo(2)}T11:40:00`);
  responder = (last) => (/سعر|كشف|price/.test(last) ? say("الكشف ٢٠٠ جنيه.") : say("تمام."));
  await send(phone, "عايز أغير موعدي").expect(200);
  const r = await send(phone, "خلاص سيبك، عايز أعرف سعر الكشف").expect(200);
  assert.doesNotMatch(String(r.body.reply), DRAFT_PROMPT, `draft hijacked the price question: ${r.body.reply}`);
  assert.match(String(r.body.reply), /200|٢٠٠/, `price answer never reached the patient: ${r.body.reply}`);
  assert.equal(statusOf(appt.id).status, "confirmed");
});

// ── expiry ────────────────────────────────────────────────────────────────────
test("D4 — a draft older than 120 seconds does not resume", async () => {
  const phone = freshPhone();
  const appt = bookConfirmed(phone, `${dayInCairo(2)}T12:00:00`);
  responder = () => say("تحت أمرك، تحب تحجز إمتى؟");
  await send(phone, "عايز أغير موعدي").expect(200);
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 121_000; // the patient came back two minutes later
    const r = await send(phone, `${dayInCairo(3)} الساعة 10 الصبح`).expect(200);
    assert.doesNotMatch(String(r.body.reply), MOVE_CONFIRM,
      `an expired draft still produced a move confirmation: ${r.body.reply}`);
  } finally {
    Date.now = realNow;
  }
  assert.equal(statusOf(appt.id).start_at, `${dayInCairo(2)}T12:00:00`, "an expired draft moved the appointment");
});

test("D5 — a draft opened against one appointment cannot move its replacement", async () => {
  const phone = freshPhone();
  const first = bookConfirmed(phone, `${dayInCairo(2)}T12:20:00`);
  responder = () => say("تحت أمرك.");
  await send(phone, "عايز أغير موعدي").expect(200);
  // The clinic cancels that appointment and books another one for the same patient.
  getDbInstance().prepare("UPDATE appointment SET status = 'cancelled' WHERE id = ?").run(first.id);
  const second = bookConfirmed(phone, `${dayInCairo(2)}T14:00:00`);
  const r = await send(phone, `${dayInCairo(3)} الساعة 10 الصبح`).expect(200);
  assert.doesNotMatch(String(r.body.reply), MOVE_CONFIRM, `a stale draft resumed on a new appointment: ${r.body.reply}`);
  assert.equal(statusOf(second.id).start_at, `${dayInCairo(2)}T14:00:00`);
});

// ── a refusal that still names a day ──────────────────────────────────────────
test("D6 — 'لأ خليها بكرة' takes tomorrow as the destination", async () => {
  // WIDENED 2026-12-10 by the reviewer. The original assertion required the draft prompt
  // ("which day?"). The fix answers with tomorrow's own slots and asks which time, which is
  // what finding 1 asked for ("ask for a time or offer tomorrow's times") - re-asking the day
  // the patient just named would be the worse answer. The contract this now pins:
  //   1. the destination is not thrown away with a bare "nothing changed";
  //   2. what comes back is about tomorrow, the day the patient named;
  //   3. it moves the request forward - a time is offered or the move is confirmed;
  //   4. nothing moves before a yes.
  const phone = freshPhone();
  const appt = bookConfirmed(phone, `${dayInCairo(2)}T12:40:00`);
  responder = () => say("تمام.");
  await send(phone, "عايز أغير موعدي").expect(200);
  const r = await send(phone, "لأ خليها بكرة").expect(200);
  const reply = String(r.body.reply);
  assert.doesNotMatch(reply.trim(), /^تمام، موعدك زي ما هو\.?$/, `the destination was dropped: ${reply}`);
  const AR_DAYS = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];
  const tomorrowName = AR_DAYS[new Date(`${dayInCairo(1)}T00:00:00Z`).getUTCDay()];
  assert.ok(reply.includes(tomorrowName) || /بكرة/.test(reply),
    `the reply is not about tomorrow (${tomorrowName}): ${reply}`);
  assert.ok(/\d{1,2}:\d{2}/.test(reply) || MOVE_CONFIRM.test(reply),
    `no time was offered for tomorrow: ${reply}`);
  assert.ok(/أنهي ميعاد|which time|أحوّل موعدك|ألغي موعدك/.test(reply), `the bot did not ask for a time: ${reply}`);
  assert.equal(statusOf(appt.id).start_at, `${dayInCairo(2)}T12:40:00`, "an unconfirmed destination moved the appointment");
});

// ── controls: the fix must not break the real flows ───────────────────────────
test("D7 — 'أأجل موعدي لبكرة' still opens the deterministic confirmation", async () => {
  const phone = freshPhone();
  const appt = bookConfirmed(phone, `${dayInCairo(1)}T10:20:00`);
  responder = () => say("تمام.");
  const r = await send(phone, "عايز أأجل موعدي لبكرة الساعة 10 الصبح").expect(200);
  assert.match(String(r.body.reply), /ألغي موعدك|أحوّل موعدك/, `no confirmation prompt: ${r.body.reply}`);
  assert.equal(statusOf(appt.id).start_at, `${dayInCairo(1)}T10:20:00`, "the appointment moved before a yes");
});

test("D8 — the full reschedule still moves the appointment on 'أيوه'", async () => {
  const phone = freshPhone();
  const appt = bookConfirmed(phone, `${dayInCairo(1)}T10:40:00`);
  responder = () => say("تمام.");
  await send(phone, "عايز أأجل موعدي لبعد بكرة الساعة 10 الصبح").expect(200);
  const yes = await send(phone, "أيوه").expect(200);
  assert.match(String(yes.body.reply), /تم تحويل موعدك|has been moved/);
  assert.equal(statusOf(appt.id).start_at, `${dayInCairo(2)}T10:00:00`);
  assert.equal(listAppointments({}).filter((a) => a.phone === phone && a.status === "confirmed").length, 1);
});

test("D9 — 'أجل' mid-booking books (round-1 regression, re-checked after the fix)", async () => {
  const phone = freshPhone();
  responder = () => bookAt(`${dayInCairo(1)}T10:40:00`);
  await send(phone, "عايز أحجز بكرة الساعة 10:40 الصبح").expect(200);
  await send(phone, "اسمي سلمى").expect(200);
  const r = await send(phone, "أجل").expect(200);
  const rows = listAppointments({}).filter((a) => a.phone === phone && a.status === "confirmed");
  assert.equal(rows.length, 1, `confirming with "أجل" still does not book; bot said: ${r.body.reply}`);
});

test("D10 — a bare 'أجل' from a patient with a booking is not a reschedule request", async () => {
  const phone = freshPhone();
  bookConfirmed(phone, `${dayInCairo(2)}T13:20:00`);
  responder = () => say("تمام، تحت أمرك.");
  const r = await send(phone, "أجل").expect(200);
  assert.doesNotMatch(String(r.body.reply), DRAFT_PROMPT, `"أجل" opened the reschedule branch: ${r.body.reply}`);
});
