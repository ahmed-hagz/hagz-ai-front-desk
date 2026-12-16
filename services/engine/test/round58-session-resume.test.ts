/**
 * Session drop and reconnect (2026-12-13).
 *
 * A patient who states a time, loses their connection, and comes back an hour later must land on
 * the time they stated — not on a greeting, and not on a second appointment. The stored conversation
 * used to be resumed only inside a 30-minute idle window, so a booking held at 3 PM was gone by the
 * time the patient came back to give their name, and the same patient could book again later.
 *
 * What these pin:
 *   - a hold that is still in the future and still free resumes after the window (Arabic + English);
 *   - a hold that has gone stale is not resumed, so a name writes nothing;
 *   - a patient who already has a booking never gets a second one from a resumed hold.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r58-"));
process.env.DB_PATH = path.join(work, "r58.db");
process.env.PORTAL_SESSION_SECRET = "r58-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r58-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.LLM_API_KEY = "test-key";
process.env.LLM_RETRY_MAX_MS = "100";

import { getDbInstance } from "../src/db.js";
import { createClinic, type Clinic } from "../src/db/clinic.js";
import { listAppointments } from "../src/db/appointment.js";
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
let reply = "";

const tomorrow = () =>
  new Date(Date.parse(`${nowNaiveInZone("Africa/Cairo").slice(0, 10)}T00:00:00Z`) + 86_400_000)
    .toISOString()
    .slice(0, 10);

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      const content = JSON.stringify({
        intent: "book",
        confidence: 0.95,
        action: "reply",
        patient_name: null,
        doctor_name: null,
        slot: null,
        reason: null,
        reply,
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

/** Move the stored conversation's last interaction into the past, as a real gap would. */
function ageConversation(clinicId: number, phone: string, minutes: number): void {
  getDbInstance()
    .prepare(
      `UPDATE conversation_state SET last_interaction_at = ?
        WHERE clinic_id = ? AND customer_id IN (SELECT id FROM customer WHERE phone = ?)`,
    )
    .run(new Date(Date.now() - minutes * 60_000).toISOString(), clinicId, phone);
}

before(async () => {
  await startLlmStub();
  getDbInstance();
  app = createApp();
});

after(() => {
  llm?.close();
  rmSync(work, { recursive: true, force: true });
});

test("Arabic: a held time survives an hour-long gap and the name books it", async () => {
  const clinic = createClinic({
    name: "عيادة الثامنة والخمسين",
    address: "شارع الجمهورية",
    phone: "+201000009058",
    slug: "r58a",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي", specialty: "باطنة" }],
  });
  const phone = "+201000009058";
  reply = "تمام، بكرة الساعة 3 متاح. من فضلك ما اسمك؟";
  await say(clinic.id, phone, "عايز أحجز بكرة الساعة 3 العصر");
  const held = (getConversationState(phone, clinic.id)?.context as { proposedSlot?: { start_at?: string } })?.proposedSlot;
  assert.equal(held?.start_at, `${tomorrow()}T15:00:00`, `3 PM is held: ${JSON.stringify(held)}`);

  ageConversation(clinic.id, phone, 60);
  const named = await say(clinic.id, phone, "محمود");
  const rows = listAppointments({ clinicId: clinic.id }).filter((a) => a.phone === phone);
  assert.equal(rows.length, 1, `the resumed hold books once: ${JSON.stringify(rows)} / ${named}`);
  assert.equal(rows[0].start_at, `${tomorrow()}T15:00:00`, "at the time the patient stated");
  assert.equal(rows[0].name, "محمود");
});

test("English: a held time survives the gap and the name books it", async () => {
  const clinic = createClinic({
    name: "Clinic fifty eight b",
    address: "Gomhoreya St",
    phone: "+201000009059",
    slug: "r58b",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "Dr Sami", specialty: "internal" }],
  });
  const phone = "+201000009059";
  const day = tomorrow();
  reply = "I have 9:00 AM, 9:30 AM and 10:00 AM tomorrow. Which time suits you?";
  await say(clinic.id, phone, "I want to book tomorrow");
  reply = `Monday ${day} at 4:00 PM is available. What name shall I put on the appointment?`;
  await say(clinic.id, phone, "4 pm");
  const held = (getConversationState(phone, clinic.id)?.context as { proposedSlot?: { start_at?: string } })?.proposedSlot;
  assert.equal(held?.start_at, `${day}T16:00:00`, `4 PM is held: ${JSON.stringify(held)}`);

  ageConversation(clinic.id, phone, 75);
  const named = await say(clinic.id, phone, "Mona");
  const rows = listAppointments({ clinicId: clinic.id }).filter((a) => a.phone === phone);
  assert.equal(rows.length, 1, `the resumed hold books once: ${JSON.stringify(rows)} / ${named}`);
  assert.equal(rows[0].start_at, `${tomorrow()}T16:00:00`, "at the time the patient stated");
});

test("a stale hold never books a time someone else has taken", async () => {
  const clinic = createClinic({
    name: "Clinic fifty eight c",
    address: "Gomhoreya St",
    phone: "+201000009060",
    slug: "r58c",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "Dr Sami", specialty: "internal" }],
  });
  const patient = "+201000009060";
  const other = "+201000009062";
  const day = tomorrow();
  reply = "I have 9:00 AM, 9:30 AM and 10:00 AM tomorrow. Which time suits you?";
  await say(clinic.id, patient, "I want to book tomorrow");
  reply = `Monday ${day} at 5:00 PM is available. What name shall I put on the appointment?`;
  await say(clinic.id, patient, "5 pm");

  // Long gap, and another patient takes the very time this patient was holding.
  ageConversation(clinic.id, patient, 13 * 60);
  reply = "I have 9:00 AM, 9:30 AM and 10:00 AM tomorrow. Which time suits you?";
  await say(clinic.id, other, "I want to book tomorrow");
  reply = `Monday ${day} at 5:00 PM is available. What name shall I put on the appointment?`;
  await say(clinic.id, other, "5 pm");
  await say(clinic.id, other, "Sara");
  const taken = listAppointments({ clinicId: clinic.id }).filter((a) => a.phone === other);
  assert.equal(taken.length, 1, "the other patient has the time");

  // The stale patient gives their name: it must not be written into a slot that is gone, and must
  // not be quietly moved to another time either.
  const named = await say(clinic.id, patient, "Mona");
  const rows = listAppointments({ clinicId: clinic.id }).filter((a) => a.phone === patient);
  assert.equal(rows.length, 0, `a stale hold never writes a taken time: ${JSON.stringify(rows)} / ${named}`);
  const stillOne = listAppointments({ clinicId: clinic.id }).filter((a) => a.phone === other);
  assert.equal(stillOne.length, 1, "and the other patient's appointment is untouched");
});

test("a patient who already has a booking does not get a second one on reconnect", async () => {
  const clinic = createClinic({
    name: "Clinic fifty eight d",
    address: "Gomhoreya St",
    phone: "+201000009061",
    slug: "r58d",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "Dr Sami", specialty: "internal" }],
  });
  const phone = "+201000009061";
  const day = tomorrow();
  reply = "I have 9:00 AM, 9:30 AM and 10:00 AM tomorrow. Which time suits you?";
  await say(clinic.id, phone, "I want to book tomorrow");
  reply = `Monday ${day} at 6:00 PM is available. What name shall I put on the appointment?`;
  await say(clinic.id, phone, "6 pm");
  await say(clinic.id, phone, "Mona");
  const first = listAppointments({ clinicId: clinic.id }).filter((a) => a.phone === phone);
  assert.equal(first.length, 1, "the first booking is written");

  ageConversation(clinic.id, phone, 45);
  await say(clinic.id, phone, "Mona");
  const after = listAppointments({ clinicId: clinic.id }).filter((a) => a.phone === phone);
  assert.equal(after.length, 1, `still one appointment after the reconnect: ${JSON.stringify(after)}`);
});
