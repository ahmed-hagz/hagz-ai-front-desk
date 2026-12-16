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

const work = mkdtempSync(path.join(tmpdir(), "afd-r81-"));
process.env.DB_PATH = path.join(work, "r81.db");
process.env.LLM_API_KEY = "test-key";
process.env.INTERNAL_API_TOKEN = "r81-internal-token";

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
    .set("x-internal-token", "r81-internal-token")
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

test("Arabic: the price reaches the patient, and the booking that follows completes", async () => {
  const p = phone();
  reply = "الكشف 200 جنيه.";
  action = "reply";
  slot = null;
  const price = await say(p, "السعر كام؟");
  assert.match(price, /200/, `the price the clinic set reaches the patient: ${price}`);
  assert.doesNotMatch(price, /undefined|NaN/, `and never as a broken number: ${price}`);

  reply = "عندي 9:00 صباحاً، 9:30 صباحاً، 10:00 صباحاً بكرة. تحب أحجزهولك؟";
  action = "reply";
  slot = null;
  const offer = await say(p, "عايز أحجز بكرة");
  assert.match(offer, /\d{1,2}:\d{2}/, `after the price, a booking request still gets times: ${offer}`);

  reply = "الميعاد ده متاح. اسم حضرتك إيه؟";
  action = "book-something";
  slot = { start_at: `${TOMORROW}T09:00:00`, end_at: `${TOMORROW}T09:30:00` };
  await say(p, "الساعة 9 الصبح");

  reply = "تم حجز موعدك.";
  action = "reply";
  slot = null;
  const named = await say(p, "منى");
  const appt = getActiveAppointmentByPhone(p, clinic.id);
  assert.ok(appt, `the booking after a price question completes: ${named}`);
  assert.equal(appt!.start_at, `${TOMORROW}T09:00:00`, `at the time the patient chose: ${JSON.stringify(appt)}`);
});

test("English: the price reaches the patient, and the booking that follows completes", async () => {
  const p = phone();
  reply = "A check-up is 200 EGP.";
  action = "reply";
  slot = null;
  const price = await say(p, "How much is a check-up?");
  assert.match(price, /200/, `the price reaches the patient: ${price}`);

  reply = "I have 10:00 AM, 10:30 AM and 11:00 AM tomorrow. Which suits you?";
  action = "reply";
  slot = null;
  const offer = await say(p, "I want to book tomorrow");
  assert.match(offer, /\d{1,2}:\d{2}/, `after the price, a booking request still gets times: ${offer}`);

  reply = "That time is available. What name shall I put on it?";
  action = "book-something";
  slot = { start_at: `${TOMORROW}T10:00:00`, end_at: `${TOMORROW}T10:30:00` };
  await say(p, "10 AM");

  reply = "Your appointment is booked.";
  action = "reply";
  slot = null;
  const named = await say(p, "Mona");
  const appt = getActiveAppointmentByPhone(p, clinic.id);
  assert.ok(appt, `the booking after a price question completes: ${named}`);
  assert.equal(appt!.start_at, `${TOMORROW}T10:00:00`, `at the time the patient chose: ${JSON.stringify(appt)}`);
});

test("Arabic: a price question is answered even while times are on the table", async () => {
  const p = phone();
  reply = "عندي 11:00 صباحاً، 11:30 صباحاً، 12:00 مساءً بكرة.";
  action = "reply";
  slot = null;
  await say(p, "عايز أحجز بكرة");

  // The patient interrupts the ladder to ask what it costs. The price is a fact the clinic set, and
  // it has to reach them; answering with the same time question is the front desk ignoring a question.
  reply = "الكشف 200 جنيه.";
  const price = await say(p, "السعر كام؟");
  assert.match(price, /200/, `a price question is answered while times are on the table: ${price}`);

  reply = "الميعاد ده متاح. اسم حضرتك إيه؟";
  action = "book-something";
  slot = { start_at: `${TOMORROW}T11:00:00`, end_at: `${TOMORROW}T11:30:00` };
  await say(p, "الساعة 11 الصبح");
  reply = "تم حجز موعدك.";
  action = "reply";
  slot = null;
  const named = await say(p, "منى");
  const appt = getActiveAppointmentByPhone(p, clinic.id);
  assert.ok(appt, `the booking survives a price question mid-flow: ${named}`);
  assert.equal(appt!.start_at, `${TOMORROW}T11:00:00`, `at the time the patient chose: ${JSON.stringify(appt)}`);
});

test("English: a price question is answered even while times are on the table", async () => {
  const p = phone();
  reply = "I have 10:00 AM, 10:30 AM and 11:00 AM tomorrow.";
  action = "reply";
  slot = null;
  await say(p, "I want to book tomorrow");

  reply = "A check-up is 200 EGP.";
  const price = await say(p, "How much does it cost?");
  assert.match(price, /200/, `a price question is answered while times are on the table: ${price}`);
});
