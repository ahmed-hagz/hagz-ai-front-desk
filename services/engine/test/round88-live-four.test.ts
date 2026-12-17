/**
 * The four things a patient hit in one live WhatsApp conversation (2026-12-17).
 *
 * The screenshots show a patient asking the address three times and never getting it, asking who
 * the doctor is and being asked for a time instead, receiving the same opening-hours sentence twice
 * back to back, and being pushed to «تحب أنهي وقت» while still asking a question. The clinic data in
 * the screenshots is test data; the behaviour is what is under test here.
 *
 * Each case is one turn of that same conversation, in order, on one phone, because the bugs are
 * about what the engine carries between turns.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r88-"));
process.env.DB_PATH = path.join(work, "r88.db");
process.env.LLM_API_KEY = "test-key";
process.env.INTERNAL_API_TOKEN = "r88-internal-token";

import { getDbInstance } from "../src/db.js";
import { upsertClinic, type Clinic } from "../src/db/clinic.js";
import { createApp } from "../src/server.js";
import { setEngineNow } from "@ai-front-desk/contracts";

const ADDRESS = "عنوان اختبار داخلي — القاهرة";
const DOCTOR = "دكتور اختبار";

let llm: Server | undefined;
let clinic: Clinic;
let app: ReturnType<typeof createApp>;

before(async () => {
  setEngineNow(new Date("2026-12-17T18:20:00Z")); // Thursday 17 December, 20:20 Cairo
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ intent: "booking", confidence: 0.9, action: "reply", reply: "تمام.", slot: null, patient_name: null }) } }] }));
    });
  });
  await new Promise<void>((resolve) =>
    llm!.listen(0, "127.0.0.1", () => {
      process.env.LLM_BASE_URL = `http://127.0.0.1:${(llm!.address() as { port: number }).port}`;
      process.env.LLM_PROVIDER = "custom";
      resolve();
    }),
  );
  getDbInstance();
  app = createApp();
  // The clinic as the screenshots show it: open Saturday to Thursday, closed Friday.
  const hours: Record<string, string[][]> = { fri: [] };
  for (const day of ["sat", "sun", "mon", "tue", "wed", "thu"]) hours[day] = [["12:00", "20:00"]];
  clinic = upsertClinic({
    name: "عيادة اختبار",
    address: ADDRESS,
    phone: "+201000000123",
    working_hours: hours,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: DOCTOR, specialty: "كشف عام" }],
    services: [{ name: "كشف عام", price: 200 }],
    price_list: [{ service: "كشف عام", price: 200, currency: "EGP" }],
  } as never) as Clinic;
});

after(() => {
  llm?.close();
  rmSync(work, { recursive: true, force: true });
});

const phone = "201001590001";
async function say(text: string): Promise<string> {
  const res = await request(app)
    .post("/internal/event")
    .set("x-internal-token", "r88-internal-token")
    .send({ type: "message.created", payload: { clinic_id: clinic.id, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() } });
  assert.equal(res.status, 200);
  return String((res.body as { reply?: string }).reply ?? "");
}

/** Each case gets its own phone, so one case cannot lean on another's state. */
let seq = 0;
const freshPhone = () => `20100159${String(2000 + ++seq)}`;

async function sayAs(p: string, text: string): Promise<string> {
  const res = await request(app)
    .post("/internal/event")
    .set("x-internal-token", "r88-internal-token")
    .send({ type: "message.created", payload: { clinic_id: clinic.id, phone: p, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() } });
  assert.equal(res.status, 200);
  return String((res.body as { reply?: string }).reply ?? "");
}

/** The first three turns of the live conversation, so the turn under test starts mid-thread. */
async function openThread(p: string): Promise<void> {
  await sayAs(p, "السلام عليكم");
  await sayAs(p, "عاوز استفسر عن العياده عشان احجز كشف");
  await sayAs(p, "بكره الساعه سته فاضي؟");
}

test("1. the address is answered, even mid-booking", async () => {
  const p = freshPhone();
  await openThread(p);
  const first = await sayAs(p, "العنوان فين بالظبط");
  assert.match(first, /عنوان اختبار داخلي/, `the address question was answered with: ${first}`);
  const second = await sayAs(p, "@العنوان");
  assert.match(second, /عنوان اختبار داخلي/, `«@العنوان» was answered with: ${second}`);
});

test("2. the doctor is named, and the name asked again is answered", async () => {
  const p = freshPhone();
  await openThread(p);
  const doctorTurn = await sayAs(p, "مين الدكتور اللي موجود؟");
  assert.match(doctorTurn, new RegExp(DOCTOR), `the doctor question was answered with: ${doctorTurn}`);
  const nameTurn = await sayAs(p, "اقصد اسمه ايه");
  assert.match(nameTurn, new RegExp(DOCTOR), `the name follow-up was answered with: ${nameTurn}`);
});

test("3. the opening-hours sentence goes out once, not twice", async () => {
  const p = freshPhone();
  await openThread(p);
  const hoursTurn = await sayAs(p, "السبت فاتحين؟");
  const printed = (hoursTurn.match(/العيادة فاتحة السبت/g) ?? []).length;
  assert.equal(printed, 1, `the hours sentence went out ${printed} times: ${hoursTurn}`);
});

test("4. a question is not answered with the time menu", async () => {
  const p = freshPhone();
  await openThread(p);
  for (const question of ["مين الدكتور اللي موجود؟", "اقصد اسمه ايه", "السبت فاتحين؟", "العنوان فين بالظبط"]) {
    const answer = await sayAs(p, question);
    assert.doesNotMatch(answer, /تحب أنهي وقت/, `«${question}» got the time menu instead of an answer: ${answer}`);
  }
});

test("5. a fresh thread: the doctor question is the opening turn and the name follows", async () => {
  const p = freshPhone();
  const opening = await sayAs(p, "مين الدكتور اللي موجود؟");
  assert.match(opening, new RegExp(DOCTOR), `the opening doctor question was answered with: ${opening}`);
  const followUp = await sayAs(p, "اقصد اسمه ايه");
  assert.match(followUp, new RegExp(DOCTOR), `the name follow-up on a fresh thread was answered with: ${followUp}`);
});

test("6. a pronoun with no referent is asked about, never guessed and never turned into a booking", async () => {
  const p = freshPhone();
  const addressTurn = await sayAs(p, "العنوان فين بالظبط؟");
  assert.match(addressTurn, /عنوان اختبار داخلي/, `the address question was answered with: ${addressTurn}`);
  const followUp = await sayAs(p, "اقصد اسمه ايه");
  assert.match(followUp, /تقصد|اسم الدكتور/, `the pronoun follow-up was answered with: ${followUp}`);
  assert.doesNotMatch(followUp, /تحب أحجزلك|تحب أنهي وقت/, `the pronoun follow-up was turned into a booking offer: ${followUp}`);
  assert.doesNotMatch(followUp, new RegExp(DOCTOR), `the pronoun follow-up invented a referent: ${followUp}`);
});
