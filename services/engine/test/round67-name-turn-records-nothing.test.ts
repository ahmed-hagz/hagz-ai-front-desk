/**
 * Round 67 (2026-12-15): the live escape, as a deterministic test.
 *
 * The live sequence: a patient asked for Wednesday 5:30 PM, was told 5:30 was taken and given
 * 5:00 / 6:00 / 6:30, said "yes book it anyway", and then gave only a name. The engine wrote a
 * booking at 18:00 — a time the patient never chose — because the name turn recorded whatever slot
 * the model handed it, labelled it "named", and the commit then read that record honestly.
 *
 * The required property, pinned here without a real model:
 *   1. recordChoice takes the patient's message for the turn and refuses anything it does not name.
 *      No message, no record.
 *   2. A name turn records nothing. It completes an existing recorded choice or it asks which time.
 *   3. The source is never set from anything but a positive match against the patient's words.
 *   4. A caller with a slot and no patient message is untrusted input, not a choice.
 *
 * On 53fa2cec the name turn writes 18:00 and books it, so the "nothing was booked" assertion fails.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r67-"));
process.env.DB_PATH = path.join(work, "r67.db");
process.env.PORTAL_SESSION_SECRET = "r67-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r67-internal-token-0123456789abcdef";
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
let clinic: Clinic;
let llm: Server | undefined;
/** The model's answer for the next turn: a slot it invents, and the words it says. */
let reply = "";
let slot: { start_at: string; end_at: string } | null = null;
let patientName: string | null = null;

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
        action: slot ? "book-something" : "reply",
        patient_name: patientName,
        doctor_name: null,
        slot,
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

const mine = (phone: string) => listAppointments({ clinicId: clinic.id }).filter((a) => a.phone === phone);

before(async () => {
  await startLlmStub();
  getDbInstance();
  app = createApp();
  clinic = createClinic({
    name: "عيادة السبعة والستين",
    address: "شارع الجمهورية",
    phone: "+201000009067",
    slug: "r67",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. النور", specialty: "باطنة" }],
  });
});

after(() => {
  llm?.close();
  rmSync(work, { recursive: true, force: true });
});

test("a bare yes to a list of times asks which one, and a name after it records nothing", async () => {
  const phone = "+201000009067";
  const day = tomorrow();

  // Turn 1: the patient asks for a day. The model prints the day's openings.
  reply = "بكرة عندي 9:00 و9:30 و10:00. أنهي وقت يناسبك؟";
  slot = null;
  await say(clinic.id, phone, "عايز أحجز بكرة");

  // Turn 2: the patient asks for 5:30 and is told it is taken, with three alternatives printed.
  reply = "5:30 اتحجز خلاص. عندي 5:00 أو 6:00 أو 6:30، أنهي وقت تحب؟";
  slot = null;
  await say(clinic.id, phone, "خلاص 5:30");

  // Turn 3: a bare yes to a list is a question back, never the first time on it.
  reply = "أنهي وقت من التلاتة تحب: 5:00 ولا 6:00 ولا 6:30؟ واسمك إيه؟";
  slot = null;
  const yes = await say(clinic.id, phone, "أيوه احجزها");
  assert.equal(mine(phone).length, 0, `a bare yes to a list books nothing: ${JSON.stringify(mine(phone))} / reply: ${yes}`);
  assert.match(yes, /أنهي|وقت|الساعة/, `the reply asks which time: ${yes}`);

  // Turn 4: the live shape — the patient gives only a name, and the model hands the engine a slot.
  // The name turn must record nothing: no message names 18:00, so nothing may be written at it.
  // The model hands the engine a time the patient never named in any message: 6:00 PM, one of the
  // alternatives the bot printed. On the live run this is the slot that became a booking.
  reply = "تمام، أحجزلك 6:00.";
  slot = { start_at: `${day}T18:00:00`, end_at: `${day}T18:30:00` };
  const named = await say(clinic.id, phone, "أحمد حسن");
  slot = null;
  patientName = null;

  assert.equal(
    mine(phone).length,
    0,
    `a name with no time in the patient's message writes nothing: ${JSON.stringify(mine(phone))} / reply: ${named}`,
  );
  const record = (getConversationState(phone, clinic.id)?.context as { chosenSlot?: { start_at?: string } })
    ?.chosenSlot;
  assert.equal(
    record?.start_at ?? null,
    null,
    `and the record stays empty: the model's slot is not a choice: ${JSON.stringify(record)}`,
  );
  assert.match(named, /أنهي|وقت|الساعة/, `the patient is asked which time: ${named}`);

  // Turn 5: the patient names a time of their own. That is a choice, and it is the time written.
  reply = "تمام، 9:30 مساءً. اسم حضرتك إيه؟";
  slot = null;
  const picked = await say(clinic.id, phone, "خليها 9:30 بالليل");
  const appts = mine(phone);
  assert.equal(appts.length, 1, `the time the patient named is booked: ${JSON.stringify(appts)} / reply: ${picked}`);
  assert.equal(appts[0].start_at, `${day}T21:30:00`, "at the time they named, on the day they were choosing from");
});

test("a name completes a recorded choice, and the record is the patient's own words", async () => {
  const phone = "+201000009068";
  const day = tomorrow();

  // The patient names the time in their own message: that is the record.
  reply = "تمام، عندي 7:00 مساءً. اسم حضرتك إيه؟";
  slot = null;
  await say(clinic.id, phone, "عايز أحجز بكرة الساعة 7 مساءً");

  const record = (getConversationState(phone, clinic.id)?.context as { chosenSlot?: { start_at?: string; source?: string } })
    ?.chosenSlot;
  assert.equal(record?.start_at, `${day}T19:00:00`, `the named time is recorded: ${JSON.stringify(record)}`);
  assert.equal(record?.source, "named", "and it is labelled from the patient's words");

  // The name turn completes it, and the model's slot agrees with the record.
  reply = "تمام.";
  slot = { start_at: `${day}T19:00:00`, end_at: `${day}T19:30:00` };
  await say(clinic.id, phone, "منى إبراهيم");
  slot = null;

  const appts = mine(phone);
  assert.equal(appts.length, 1, `the recorded choice is written: ${JSON.stringify(appts)}`);
  assert.equal(appts[0].start_at, `${day}T19:00:00`);
  assert.equal(appts[0].name, "منى إبراهيم");
});

test("the offer list a patient is choosing from keeps its day for the conversation", async () => {
  const phone = "+201000009069";
  const day = tomorrow();

  // Turn 1: the patient asks for tomorrow, and the model prints tomorrow's openings.
  reply = "بكرة عندي 9:00 و9:30 و10:00. أنهي وقت يناسبك؟";
  slot = null;
  await say(clinic.id, phone, "عايز أحجز بكرة");
  const offered = (getConversationState(phone, clinic.id)?.context as { offeredSlots?: { day?: string } })
    ?.offeredSlots;
  assert.equal(offered?.day, day, `the offer list is on the day the patient asked for: ${JSON.stringify(offered)}`);

  // Turn 2: a message that names no day, and a model reply that prints more times. The list the
  // patient is choosing from must not move to another day: on the live run it jumped from the day
  // the patient asked for to today between turns, so list-reading guards disagreed with each other.
  reply = "عندي 1:00 و1:30 و2:00 متاح كمان.";
  slot = null;
  await say(clinic.id, phone, "طب إيه المتاح تاني؟");
  const after = (getConversationState(phone, clinic.id)?.context as { offeredSlots?: { day?: string } })
    ?.offeredSlots;
  assert.equal(
    after?.day,
    day,
    `the offer list keeps the day the patient saw: ${JSON.stringify(after)}`,
  );
});
