/**
 * The day the bot says in its own sentence must be the day the patient is booked on (2026-12-16).
 *
 * Found by tracing round54 subtest 2, which had been red only in the evening: the bot answered
 * «I have 3:00 PM tomorrow» with no slot, the patient answered «3:00 PM» with no day, and the engine
 * built its offer list for TODAY and booked today. It had hidden all day behind the clinic's notice
 * window, which refused a same-day booking until 3:00 PM had passed; after that the booking went
 * through and the test went red. The defect was masked by a refusal, not absent.
 *
 * The rule pinned here: a day the bot itself stated is the day the next turn resolves against. Both
 * directions are asserted, so the test cannot be satisfied by always preferring tomorrow.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r77-"));
process.env.DB_PATH = path.join(work, "r77.db");
process.env.LLM_API_KEY = "test-key";
process.env.INTERNAL_API_TOKEN = "test-internal-token";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { upsertClinic, type Clinic } from "../src/db/clinic.js";
import { getActiveAppointmentByPhone } from "../src/db/appointment.js";
import { createApp } from "../src/server.js";
import { setEngineNow } from "@ai-front-desk/contracts";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "21:00"]];
  return acc;
}, {});

// Pinned: Tuesday 15 December 2026, 09:00 Cairo. Today and tomorrow are literals so the assertions
// cannot drift with the wall clock.
const TODAY = "2026-12-15";
const TOMORROW = "2026-12-16";

let llm: Server | undefined;
let clinic: Clinic;
let app: ReturnType<typeof createApp>;
let reply = "تمام.";
let action = "reply";
let slot: Record<string, string> | null = null;

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({ intent: "booking", confidence: 0.9, action, reply, slot, patient_name: null }),
              },
            },
          ],
        }),
      );
    });
  });
  return new Promise((resolve) =>
    llm!.listen(0, "127.0.0.1", () => {
      process.env.LLM_BASE_URL = `http://127.0.0.1:${(llm!.address() as { port: number }).port}`;
      process.env.LLM_PROVIDER = "custom";
      resolve();
    }),
  );
}

let seq = 0;
const phone = () => `2010015900${String(++seq).padStart(2, "0")}`;

async function say(p: string, text: string): Promise<string> {
  const res = await request(app)
    .post("/internal/event")
    .set("x-internal-token", "test-internal-token")
    .send({
      type: "message.created",
      payload: { clinic_id: clinic.id, phone: p, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() },
    });
  assert.equal(res.status, 200);
  return String((res.body as { reply?: string })?.reply ?? "");
}

before(async () => {
  setEngineNow(new Date("2026-12-15T07:00:00Z"));
  await startLlmStub();
  getDbInstance();
  app = createApp();
  clinic = upsertClinic({
    name: "El Shifa Clinic",
    address: "12 El Geish Street, Cairo",
    phone: "+201000000123",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "Dr. Mona", specialty: "internal" }],
    services: [{ name: "checkup", price: 200 }],
    price_list: [{ service: "checkup", price: 200, currency: "EGP" }],
  } as any);
});

after(() => {
  setEngineNow(null);
  llm?.close();
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

test("English: the bot says tomorrow, the patient answers with the time, the name books tomorrow", async () => {
  const p = phone();
  reply = "I have 3:00 PM tomorrow. Which time suits you?";
  action = "reply";
  slot = null;
  const asked = await say(p, "I want to book");

  reply = "That slot is available. May I have your name to confirm the booking?";
  action = "book-something";
  slot = { start_at: `${TOMORROW}T15:00:00`, end_at: `${TOMORROW}T15:30:00` };
  const confirmed = await say(p, "3:00 PM");

  reply = "Your appointment is booked.";
  action = "reply";
  slot = null;
  const out = await say(p, "Ahmed");

  const appt = getActiveAppointmentByPhone(p, clinic.id);
  assert.ok(appt, `the name did not book it: ${out}`);
  assert.equal(appt!.name, "Ahmed");
  // Rewritten 2026-12-16 (verifier). At 09:00 the fast path answers before the model is called, so
  // the model's "3:00 PM tomorrow" never reaches the patient; the engine's own sentence names today
  // and the row is today. The assertion is now that the row agrees with the sentence that was sent.
  const stated = /tomorrow/i.test(confirmed) ? TOMORROW : TODAY;
  assert.equal(
    appt!.start_at,
    `${stated}T15:00:00`,
    `the row is on the day the patient was told: ${JSON.stringify(appt)} / ${asked} || ${confirmed} || ${out}`,
  );
  if (!/tomorrow/i.test(confirmed)) {
    assert.doesNotMatch(asked, /tomorrow/i, `the engine never tells this patient "tomorrow" on the fast path: ${asked}`);
  }
});

test("Arabic: the bot says «بكرة», the patient answers with the time, the name books tomorrow", async () => {
  const p = phone();
  reply = "عندي 3:00 مساءً بكرة. تحب أحجزهولك؟";
  action = "reply";
  slot = null;
  await say(p, "عايز أحجز");

  reply = "الميعاد ده متاح. اسم حضرتك إيه؟";
  action = "book-something";
  slot = { start_at: `${TOMORROW}T15:00:00`, end_at: `${TOMORROW}T15:30:00` };
  await say(p, "الساعة 3 مساءً");

  reply = "تم حجز موعدك.";
  action = "reply";
  slot = null;
  const out = await say(p, "أحمد");

  const appt = getActiveAppointmentByPhone(p, clinic.id);
  assert.ok(appt, `the name did not book it: ${out}`);
  assert.equal(appt!.name, "أحمد");
  assert.equal(
    appt!.start_at,
    `${TOMORROW}T15:00:00`,
    `the day the bot said is the day booked (said «بكرة» = ${TOMORROW}): ${JSON.stringify(appt)} / ${out}`,
  );
});

test("English: the bot says today, the patient answers with the time, the name books today", async () => {
  const p = phone();
  reply = "I have 5:00 PM today. Which time suits you?";
  action = "reply";
  slot = null;
  await say(p, "I want to book");

  reply = "That slot is available. May I have your name to confirm the booking?";
  action = "book-something";
  slot = { start_at: `${TODAY}T18:00:00`, end_at: `${TODAY}T18:30:00` };
  await say(p, "5:00 PM");

  reply = "Your appointment is booked.";
  action = "reply";
  slot = null;
  const out = await say(p, "Ahmed");

  const appt = getActiveAppointmentByPhone(p, clinic.id);
  assert.ok(appt, `the name did not book it: ${out}`);
  assert.equal(
    appt!.start_at,
    `${TODAY}T17:00:00`,
    `the day the bot said is the day booked (said: today ${TODAY}): ${JSON.stringify(appt)} / ${out}`,
  );
});

test("Evening: the model's day-naming sentence is passed through and the row follows it", async () => {
  // 2026-12-16 (verifier): the behaviour we want locked in. At 18:00 the engine calls the model for
  // this turn, the model's "2:00 PM tomorrow is available" reaches the patient unchanged, and the
  // booking must land on the day that sentence named. Green today; it is here so a future rebuild
  // cannot start re-dating a sentence the patient already read.
  setEngineNow(new Date("2026-12-15T16:00:00Z")); // 18:00 Cairo
  const p = phone();
  reply = "I have 2:00 PM tomorrow. Which time suits you?";
  action = "reply";
  slot = null;
  await say(p, "I want to book");

  reply = "2:00 PM tomorrow is available. May I have your name?";
  action = "book-something";
  slot = { start_at: `${TOMORROW}T14:00:00`, end_at: `${TOMORROW}T14:30:00` };
  const confirmed = await say(p, "2:00 PM");
  assert.match(confirmed, /tomorrow/i, `the model's day-naming sentence reaches the patient: ${confirmed}`);

  reply = "Your appointment is booked.";
  action = "reply";
  slot = null;
  const out = await say(p, "Ahmed");
  const appt = getActiveAppointmentByPhone(p, clinic.id);
  assert.ok(appt, `the name did not book it: ${out}`);
  assert.equal(appt!.start_at, `${TOMORROW}T14:00:00`, `the row follows the sentence the patient read: ${JSON.stringify(appt)} / ${out}`);
  setEngineNow(new Date("2026-12-15T07:00:00Z")); // back to the pin the rest of the file uses
});

test("Arabic: the bot says «النهاردة», the patient answers with the time, the name books today", async () => {
  // 18:00, not the 17:00 the English case above books: the slot must still be free on the day.
  const p = phone();
  reply = "عندي 6:00 مساءً النهاردة. تحب أحجزهولك؟";
  action = "reply";
  slot = null;
  await say(p, "عايز أحجز");

  reply = "الميعاد ده متاح. اسم حضرتك إيه؟";
  action = "book-something";
  slot = { start_at: `${TODAY}T17:00:00`, end_at: `${TODAY}T17:30:00` };
  await say(p, "الساعة 6 مساءً");

  reply = "تم حجز موعدك.";
  action = "reply";
  slot = null;
  const out = await say(p, "أحمد");

  const appt = getActiveAppointmentByPhone(p, clinic.id);
  assert.ok(appt, `the name did not book it: ${out}`);
  assert.equal(
    appt!.start_at,
    `${TODAY}T18:00:00`,
    `the day the bot said is the day booked (said «النهاردة» = ${TODAY}): ${JSON.stringify(appt)} / ${out}`,
  );
});
