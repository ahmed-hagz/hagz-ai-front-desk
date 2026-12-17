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

const work = mkdtempSync(path.join(tmpdir(), "afd-r82-"));
process.env.DB_PATH = path.join(work, "r82.db");
process.env.LLM_API_KEY = "test-key";
process.env.INTERNAL_API_TOKEN = "r82-internal-token";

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
    .set("x-internal-token", "r82-internal-token")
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

const NOT_ON_FILE = /مش مسجلة|فريق العيادة|not on file|clinic team/i;
const BOOKING_PIVOT = /تحب أحجزلك|Would you like me to book|أحجزلك موعد|shall I book/i;
const RECORDED = "بنقبل تأمين ميديكير على الكشف.";

const coverageAsked = [
  ["ar paraphrase", "بتغطوا العلاج ولا لأ؟"],
  ["ar company card", "انا معايا كارنيه شركة، بتقبلوه؟"],
  ["ar direct", "بتقبلوا تأمين؟"],
  ["en paraphrase", "Is the treatment covered by my plan?"],
  ["en company card", "I have a company card, do you accept it?"],
  ["en direct", "Do you take insurance?"],
] as const;

for (const [label, message] of coverageAsked) {
  test(`a coverage question reaches the clinic team, not a booking offer: ${label}`, async () => {
    const p = phone();
    reply = "تمام.";
    action = "reply";
    slot = null;
    const said = await say(p, message);
    assert.doesNotMatch(said, BOOKING_PIVOT, `the turn does not pivot to a booking: ${said}`);
    assert.match(said, NOT_ON_FILE, `an unrecorded coverage question is handed to the clinic team: ${said}`);
  });
}

test("a recorded coverage answer is returned, in the words the clinic typed", async () => {
  upsertKnowledgeBaseItem({ clinic_id: clinic.id, question_key: "insurance", keywords: ["تأمين", "insurance", "تغطية"], answer: RECORDED });
  const p = phone();
  reply = "تمام.";
  action = "reply";
  slot = null;
  const direct = await say(p, "بتقبلوا تأمين؟");
  assert.match(direct, /ميديكير/, `the clinic's own answer is returned: ${direct}`);
});

test("a price question keeps its price and is not handed off as coverage", async () => {
  const p = phone();
  reply = "تمام.";
  action = "reply";
  slot = null;
  const ar = await say(p, "بكام الكشف؟");
  assert.match(ar, /200/, `the price is still answered: ${ar}`);
  assert.doesNotMatch(ar, NOT_ON_FILE, `a price question is not a coverage handoff: ${ar}`);
  const en = await say(p, "How much is a check-up?");
  assert.match(en, /200/, `the price is still answered in English: ${en}`);
  assert.doesNotMatch(en, NOT_ON_FILE, `a price question is not a coverage handoff: ${en}`);
});
