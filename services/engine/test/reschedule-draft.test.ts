/**
 * Regression tests for the reschedule-draft fix (2026-12-10).
 *
 * Complements the independent verifier suite: bare "أجل" no longer opens the reschedule
 * branch, an open draft can be escaped or ignored, an unrelated request passes through it,
 * and a draft that is stale or out of turns is never continued.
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
import { createAppointment } from "../src/db/appointment.js";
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
const say = (reply: string) => ({
  intent: "query", confidence: 0.9, action: "reply", patient_name: null, doctor_name: null,
  reply, slot: null, reason: null,
});

let responder: (lastUser: string) => any = () => say("تحب تحجز إمتى؟");
let llmServer: ReturnType<typeof createServer>;
const work = mkdtempSync(path.join(tmpdir(), "afd-resched-"));
process.env.DB_PATH = path.join(work, "resched.db");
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

let phoneSeq = 7000;
const freshPhone = () => `0100007${phoneSeq++}`;
const DAY_PROMPT = /تحب تنقل موعدك لأنهي يوم|أنهي يوم تاني يناسبك|What date would you like to move/;
const SLOT_OFFER = /المتاح|the choices are/;
const MOVE_CONFIRM = /أحوّل موعدك|أحول موعدك|Move your appointment/;

function bookConfirmed(phone: string, start: string, name = "مريم علي") {
  const clinic = getClinic()!;
  return createAppointment({ clinic_id: clinic.id, phone, name, start_at: start, end_at: addMin(start, 20), status: "confirmed" });
}
function startOf(id: string): string {
  return (getDbInstance().prepare("SELECT start_at FROM appointment WHERE id = ?").get(id) as { start_at: string }).start_at;
}
function statusOf(id: string): string {
  return (getDbInstance().prepare("SELECT status FROM appointment WHERE id = ?").get(id) as { status: string }).status;
}

test("R1 — anti-regression guard: an unmistakable reschedule verb still opens the reschedule branch", async () => {
  const phone = freshPhone();
  bookConfirmed(phone, `${dayInCairo(2)}T11:00:00`);
  responder = () => say("تمام.");
  const r = await send(phone, "عايز أغير موعدي").expect(200);
  assert.match(String(r.body.reply), DAY_PROMPT, `reschedule no longer asks for a day: ${r.body.reply}`);
});

test("R2 — anti-regression guard: a reschedule that names a day and time still moves the appointment", async () => {
  const phone = freshPhone();
  const appt = bookConfirmed(phone, `${dayInCairo(2)}T13:00:00`);
  responder = () => say("تمام.");
  await send(phone, "عايز أغير موعدي").expect(200);
  const offer = await send(phone, `${dayInCairo(3)} الساعة 10 الصبح`).expect(200);
  const confirm = await send(phone, "أيوه").expect(200);
  const row = getDbInstance().prepare("SELECT start_at FROM appointment WHERE id = ?").get(appt.id) as { start_at: string };
  assert.equal(row.start_at, `${dayInCairo(3)}T10:00:00`,
    `appointment was not moved: offer=${offer.body.reply} confirm=${confirm.body.reply}`);
});

test("R3 — a refusal leaves the draft, keeps the appointment, and says so", async () => {
  const phone = freshPhone();
  const appt = bookConfirmed(phone, `${dayInCairo(2)}T11:20:00`);
  responder = () => say("تمام.");
  await send(phone, "عايز أغير موعدي").expect(200);
  const quit = await send(phone, "لأ خلاص مش عايز أغيره").expect(200);
  assert.doesNotMatch(String(quit.body.reply), DAY_PROMPT, `still trapped in the draft: ${quit.body.reply}`);
  assert.match(String(quit.body.reply), /موعدك زي ما هو/, `no confirmation that nothing changed: ${quit.body.reply}`);
  assert.equal(statusOf(appt.id), "confirmed");
});

test("R4 — an unrelated price question passes through an open draft", async () => {
  const phone = freshPhone();
  bookConfirmed(phone, `${dayInCairo(2)}T11:40:00`);
  responder = () => say("الكشف ٢٠٠ جنيه.");
  await send(phone, "عايز أغير موعدي").expect(200);
  const r = await send(phone, "خلاص سيبك، عايز أعرف سعر الكشف").expect(200);
  assert.doesNotMatch(String(r.body.reply), DAY_PROMPT, `draft hijacked a price question: ${r.body.reply}`);
  assert.match(String(r.body.reply), /200|٢٠٠/, `the price answer never reached the patient: ${r.body.reply}`);
});

test("R5 — a draft that has expired is not resumed, and a fresh one still works", async () => {
  const phone = freshPhone();
  const appt = bookConfirmed(phone, `${dayInCairo(2)}T12:00:00`);
  responder = () => say("تحت أمرك، تحب تحجز إمتى؟");
  await send(phone, "عايز أغير موعدي").expect(200);
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 121_000; // the patient came back two minutes later
    const stale = await send(phone, `${dayInCairo(3)} الساعة 10 الصبح`).expect(200);
    assert.doesNotMatch(String(stale.body.reply), MOVE_CONFIRM, `an expired draft resumed: ${stale.body.reply}`);
    assert.doesNotMatch(String(stale.body.reply), SLOT_OFFER, `an expired draft still offered reschedule slots: ${stale.body.reply}`);
  } finally {
    Date.now = realNow;
  }
  assert.equal(startOf(appt.id), `${dayInCairo(2)}T12:00:00`, "an expired draft moved the appointment");
  const fresh = await send(phone, "عايز أغير موعدي").expect(200);
  assert.match(String(fresh.body.reply), DAY_PROMPT, `a new draft could not be opened after the old one expired: ${fresh.body.reply}`);
});

test("R6 — a draft lasts two turns: a third date is no longer treated as the destination", async () => {
  const phone = freshPhone();
  bookConfirmed(phone, `${dayInCairo(2)}T12:20:00`);
  responder = () => say("تحت أمرك، تحب تحجز إمتى؟");
  const open = await send(phone, "عايز أغير موعدي").expect(200);
  assert.match(String(open.body.reply), DAY_PROMPT);
  const first = await send(phone, "بكرة").expect(200);
  assert.match(String(first.body.reply), SLOT_OFFER, `the first date did not continue the draft: ${first.body.reply}`);
  const second = await send(phone, "بعد بكرة").expect(200);
  assert.match(String(second.body.reply), SLOT_OFFER, `the second date did not continue the draft: ${second.body.reply}`);
  const third = await send(phone, "بعد ٣ أيام").expect(200);
  assert.doesNotMatch(String(third.body.reply), SLOT_OFFER, `a spent draft was still moving the appointment: ${third.body.reply}`);
  assert.doesNotMatch(String(third.body.reply), MOVE_CONFIRM, `a spent draft produced a move confirmation: ${third.body.reply}`);
});

test("R7 — a refusal that names a day moves the request to that day instead of dropping it", async () => {
  const phone = freshPhone();
  const appt = bookConfirmed(phone, `${dayInCairo(2)}T12:40:00`);
  responder = () => say("تمام.");
  await send(phone, "عايز أغير موعدي").expect(200);
  const r = await send(phone, "لأ خليها بكرة").expect(200);
  assert.doesNotMatch(String(r.body.reply), /موعدك زي ما هو|unchanged/, `a named destination was dropped: ${r.body.reply}`);
  assert.match(String(r.body.reply), SLOT_OFFER, `the bot did not offer tomorrow's slots: ${r.body.reply}`);
  assert.equal(startOf(appt.id), `${dayInCairo(2)}T12:40:00`, "an unconfirmed destination moved the appointment");
});

test("R8 — a cancel confirmation cannot cancel an appointment booked after it was asked", async () => {
  const phone = freshPhone();
  const first = bookConfirmed(phone, `${dayInCairo(2)}T13:20:00`);
  responder = () => say("تمام.");
  const asked = await send(phone, "عايز ألغي الموعد").expect(200);
  assert.match(String(asked.body.reply), /ألغي موعدك|confirm/i, `no cancel confirmation was asked: ${asked.body.reply}`);
  // The clinic cancels that appointment and books a new one for the same patient.
  getDbInstance().prepare("UPDATE appointment SET status = 'cancelled' WHERE id = ?").run(first.id);
  const second = bookConfirmed(phone, `${dayInCairo(2)}T15:00:00`);
  const yes = await send(phone, "أيوه").expect(200);
  assert.equal(statusOf(second.id), "confirmed", `a stale confirmation cancelled a newer appointment: ${yes.body.reply}`);
});
