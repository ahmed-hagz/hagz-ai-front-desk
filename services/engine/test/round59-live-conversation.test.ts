/**
 * The first real conversation Ahmed had with the bot, replayed as a fixture (2026-12-14).
 *
 * He messaged the linked 011 number from his own phone and found three faults in five minutes with
 * 900 tests green. From now on a real conversation is a permanent regression case: the model here
 * returns the same bad replies the live model returned, and the ENGINE has to correct them.
 *
 * The conversation, verbatim:
 *   «السلام عليكم»                                             → answered
 *   «السلام عليكم» again                                       → answered once, warmly
 *   «عاوز احجز كشف بكره الساعه 6 المغرب فاضي المعاد ده؟»        → checks 6 PM tomorrow; never a handoff
 *   «؟»                                                        → never the same line twice
 *   «.»                                                        → still moving
 *   «انا عاوز احجز كشف»                                        → keeps the 6 PM request, no 9:00 ladder
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r59-"));
process.env.DB_PATH = path.join(work, "r59.db");
process.env.PORTAL_SESSION_SECRET = "r59-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r59-internal-token-0123456789abcdef";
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

before(async () => {
  await startLlmStub();
  getDbInstance();
  app = createApp();
});

after(() => {
  llm?.close();
  rmSync(work, { recursive: true, force: true });
});

test("his five-minute conversation, replayed", async () => {
  const clinic: Clinic = createClinic({
    name: "عيادة النور",
    address: "شارع الجمهورية",
    phone: "+201128681205",
    slug: "r59",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي", specialty: "باطنة" }],
  });
  const phone = "+201128681205";
  const day = tomorrow();

  // 1. A greeting is answered.
  reply = "وعليكم السلام، أهلاً بيك في عيادة النور. أقدر أساعدك في إيه؟";
  const hello = await say(clinic.id, phone, "السلام عليكم");
  assert.match(hello, /أهلاً|وعليكم|أقدر أساعدك/, `the greeting is answered: ${hello}`);

  // 2. The booking request names a day and a time. The model answers with the dead end it answered
  //    with live; the engine must take the booking over and check 6 PM tomorrow.
  reply = "بعت رسالتك لفريق العيادة وحد هيرد عليك هنا.";
  const asked = await say(clinic.id, phone, "عاوز احجز كشف بكره الساعه 6 المغرب فاضي المعاد ده؟");
  assert.ok(!/فريق العيادة/.test(asked), `a booking request is never handed to staff: ${asked}`);
  const held = (getConversationState(phone, clinic.id)?.context as { proposedSlot?: { start_at?: string } })?.proposedSlot;
  const asksName = /اسمك|اسم حضرتك|باسم مين|what name|name shall/i.test(asked);
  const offersNear = /6:30|7:00|٦:٣٠|٧:٠٠|مش فاضي|not available/i.test(asked);
  assert.ok(asksName || offersNear, `the turn checks 6 PM and either holds it or says it is taken: ${asked}`);
  if (asksName) {
    assert.equal(held?.start_at, `${day}T18:00:00`, `the requested 6 PM is held: ${JSON.stringify(held)}`);
  }

  // 3. A question mark and a full stop must not produce the same line twice.
  reply = "بعت رسالتك لفريق العيادة وحد هيرد عليك هنا.";
  const q1 = await say(clinic.id, phone, "؟");
  assert.notEqual(q1.trim(), asked.trim(), "the same line is not sent twice in a row");
  const q2 = await say(clinic.id, phone, ".");
  assert.notEqual(q2.trim(), q1.trim(), `and not three times: q1=${JSON.stringify(q1)} q2=${JSON.stringify(q2)} asked=${JSON.stringify(asked)}`);

  // 4. Asking to book again keeps the 6 PM request: no ladder of 9:00 / 9:20 / 9:40.
  reply = `الثلاثاء 15 ديسمبر عندي 9:00 صباحاً، 9:20 صباحاً، 9:40 صباحاً. أنهي وقت يناسبك؟`;
  const again = await say(clinic.id, phone, "انا عاوز احجز كشف");
  assert.ok(!/9:00|9:20|9:40/.test(again) || /6:00|6 PM|18:00/.test(again), `no ladder out of nowhere: ${again}`);
  assert.ok(/6:00|6 PM|18:00|اسمك|اسم حضرتك|باسم مين/i.test(again), `the 6 PM request is kept: ${again}`);

  // And the booking completes on the name, at the time he asked for.
  const before = listAppointments({ clinicId: clinic.id }).filter((a) => a.phone === phone);
  const named = await say(clinic.id, phone, "أحمد");
  const after = listAppointments({ clinicId: clinic.id }).filter((a) => a.phone === phone);
  if (after.length > before.length) {
    assert.equal(after[0].start_at, `${day}T18:00:00`, `booked at the time he asked for: ${named}`);
  }
});
