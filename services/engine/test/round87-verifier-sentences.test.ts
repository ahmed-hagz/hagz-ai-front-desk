/**
 * The verifier's sentences, and phrasings nobody wrote a test for (2026-12-16).
 *
 * The pass that answers two questions in one message only recognised the sentence shapes its own
 * tests used. These are the verifier's four sentences, verbatim, plus three phrasings invented here
 * that appear in no other test, so a routing that is fixture-shaped fails here rather than in the
 * clinic.
 */
/**
 * Two questions in one message (2026-12-16, speech item 3).
 *
 * A patient writes one sentence with two questions in it and gets one answer back: the other
 * question disappears. The red below holds the two-part reading — both facts reach the patient in
 * one reply — which is what a receptionist does. The shape is still open with the parent; if the
 * decision is one fact plus an explicit "I'll come back to the other", this file changes with it.
 */
/**
 * A coverage question, asked in words that do not contain "insurance" (2026-12-16, speech item 2).
 *
 * Coverage is a money claim about the clinic. The data model holds no coverage: no insurer, no
 * policy, no member number, on the clinic, a service, a doctor or a patient. What a clinic can have
 * is one free-text answer in its knowledge base. So there are exactly two truthful behaviours:
 * return the answer the clinic typed, or say the information is not on file and hand the question
 * to the clinic team. Never answer from the model, and never quietly turn the question into a
 * booking offer — which is what the turn does today when the sentence avoids the word "insurance".
 *
 * The last two cases are the guard against a wide net: a price or service question must keep its
 * own answer and must not be handed off as a coverage question.
 */
/**
 * A patient who asks the price and then wants to book (2026-12-16, speech item 1).
 *
 * The clinic owner's first complaint would be this one: the patient asks what a visit costs, hears
 * the price, and then says «عايز أحجز». Two things must hold: the price the clinic set reaches the
 * patient, and the booking that follows still completes end to end.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r87-"));
process.env.DB_PATH = path.join(work, "r87.db");
process.env.LLM_API_KEY = "test-key";
process.env.INTERNAL_API_TOKEN = "r87-internal-token";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { upsertClinic, type Clinic } from "../src/db/clinic.js";
import { getActiveAppointmentByPhone } from "../src/db/appointment.js";
import { upsertKnowledgeBaseItem } from "../src/db/knowledgeBase.js";
import { createApp } from "../src/server.js";
import { setEngineNow } from "@ai-front-desk/contracts";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "21:00"]];
  return acc;
}, {});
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
            { message: { content: JSON.stringify({ intent: "booking", confidence: 0.9, action, reply, slot, patient_name: null }) } },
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
const phone = () => `2010016100${String(++seq).padStart(2, "0")}`;

async function say(p: string, text: string): Promise<string> {
  const res = await request(app)
    .post("/internal/event")
    .set("x-internal-token", "r87-internal-token")
    .send({ type: "message.created", payload: { clinic_id: clinic.id, phone: p, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() } });
  assert.equal(res.status, 200);
  return String((res.body as { reply?: string }).reply ?? "");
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

test("Arabic: a price and an address asked together are both answered", async () => {
  const p = phone();
  reply = "تمام.";
  action = "reply";
  slot = null;
  const said = await say(p, "السعر كام والعنوان فين؟");
  assert.match(said, /200/, `the price reaches the patient: ${said}`);
  assert.match(said, /El Geish|العنوان/i, `the address reaches the patient too: ${said}`);
});

test("English: a price and an address asked together are both answered", async () => {
  const p = phone();
  reply = "تمام.";
  action = "reply";
  slot = null;
  const said = await say(p, "How much is a check-up and where are you?");
  assert.match(said, /200/, `the price reaches the patient: ${said}`);
  assert.match(said, /El Geish|address/i, `the address reaches the patient too: ${said}`);
});

const both = (said: string, parts: RegExp[], label: string) => {
  for (const part of parts) assert.match(said, part, `${label}: ${said}`);
};

test("verifier: «بكام الكشف وفين العنوان؟» answers the price and the address", async () => {
  const p = phone();
  reply = "تمام.";
  action = "reply";
  slot = null;
  const said = await say(p, "بكام الكشف وفين العنوان؟");
  both(said, [/200/, /El Geish/], "price and address");
});

test("verifier: «الكشف بكام؟ والعيادة بتفتح امتى؟» answers the price and the hours", async () => {
  const p = phone();
  reply = "تمام.";
  action = "reply";
  slot = null;
  const said = await say(p, "الكشف بكام؟ والعيادة بتفتح امتى؟");
  both(said, [/200/, /9:00/], "price and hours");
});

test("verifier: \"How much is a check-up and where are you?\" answers both", async () => {
  const p = phone();
  reply = "تمام.";
  action = "reply";
  slot = null;
  const said = await say(p, "How much is a check-up and where are you?");
  both(said, [/200/, /El Geish/], "price and address");
});

test("verifier: \"What are your hours and do you take insurance?\" answers both", async () => {
  const p = phone();
  reply = "تمام.";
  action = "reply";
  slot = null;
  const said = await say(p, "What are your hours and do you take insurance?");
  both(said, [/9:00/, /not on file|clinic team|insurance/i], "hours and coverage");
});

test("fresh: «ممكن أعرف سعر الكشف وكمان عنوان العيادة؟» answers both", async () => {
  const p = phone();
  reply = "تمام.";
  action = "reply";
  slot = null;
  const said = await say(p, "ممكن أعرف سعر الكشف وكمان عنوان العيادة؟");
  both(said, [/200/, /El Geish/], "price and address");
});

test("fresh: \"How much do you charge and what's the address?\" answers both", async () => {
  const p = phone();
  reply = "تمام.";
  action = "reply";
  slot = null;
  const said = await say(p, "How much do you charge and what's the address?");
  both(said, [/200/, /El Geish/], "price and address");
});

test("fresh: «بكام الاستشارة؟ وفاتحين لحد الساعة كام؟» answers both", async () => {
  const p = phone();
  reply = "تمام.";
  action = "reply";
  slot = null;
  const said = await say(p, "بكام الاستشارة؟ وفاتحين لحد الساعة كام؟");
  both(said, [/200/, /9:00/], "price and hours");
});

test("the English doctors question is answered", async () => {
  const p = phone();
  reply = "تمام.";
  action = "reply";
  slot = null;
  const said = await say(p, "Which doctors do you have?");
  assert.match(said, /Mona|doctors/i, `the doctors are named: ${said}`);
  assert.doesNotMatch(said, /Would you like me to book|تحب أحجزلك/i, `not a booking pivot: ${said}`);
});
