/**
 * The clinic's own words beat the model's, and the day-ask stops throwing answers away (2026-12-13).
 *
 * 1. A recorded parking answer said «مفيش باركنج، بس فيه موقف جنب العيادة» and the model answered
 *    «أيوه، فيه باركنج مجاني تابع للعيادة». A row existing was enough for the guard to stand down, so
 *    the model overruled the clinic. Now a recorded answer replaces the reply, verbatim.
 * 3. A directions row whose ANSWER mentioned parking counted as a record about parking. Matching is
 *    on the row's question key and keywords only.
 * 4. The which-day question replaced a correct price answer and fired on a date the parser resolved.
 * 5. «الأسبوع اللي بعد الجاي» was missing from the matcher.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r49-"));
process.env.DB_PATH = path.join(work, "r49.db");
process.env.LLM_API_KEY = "test-key";
process.env.INTERNAL_API_TOKEN = "test-internal-token";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { upsertClinic, type Clinic } from "../src/db/clinic.js";
import { upsertKnowledgeBaseItem, listKnowledgeBase, deleteKnowledgeBaseItem } from "../src/db/knowledgeBase.js";
import { listNotifications } from "../src/db/notification.js";
import { createApp } from "../src/server.js";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "21:00"]];
  return acc;
}, {});

let llm: Server | undefined;
let clinic: Clinic;
let app: ReturnType<typeof createApp>;
let reply = "تمام.";

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ intent: "other", confidence: 0.9, action: "reply", reply, slot: null }) } }],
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

const PARKING_RECORD = "مفيش باركنج، بس فيه موقف جنب العيادة.";

before(async () => {
  await startLlmStub();
  getDbInstance();
  app = createApp();
  clinic = upsertClinic({
    name: "عيادة الجمهورية",
    address: "١٢ شارع الجمهورية",
    phone: "+20841234777",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي", specialty: "أسنان" }],
    services: [{ name: "كشف", price: 400 }],
    price_list: [{ service: "كشف", price: 400, currency: "EGP" }],
  } as any);
  upsertKnowledgeBaseItem({
    clinic_id: clinic.id,
    question_key: "parking",
    keywords: ["باركنج", "باركينج", "parking"],
    answer: PARKING_RECORD,
  } as any);
  // A directions row whose ANSWER happens to mention parking: it says nothing about parking.
  upsertKnowledgeBaseItem({
    clinic_id: clinic.id,
    question_key: "directions",
    keywords: ["العنوان", "فين العيادة", "directions", "address"],
    answer: "العيادة في ١٢ شارع الجمهورية، وفيه باركنج جنبها.",
  } as any);
});

after(() => {
  llm?.close();
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

async function say(phone: string, text: string): Promise<string> {
  const res = await request(app)
    .post("/internal/event")
    .set("x-internal-token", "test-internal-token")
    .send({
      type: "message.created",
      payload: { clinic_id: clinic.id, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() },
    });
  assert.equal(res.status, 200);
  return String((res.body as { reply?: string })?.reply ?? "");
}

const notes = () => listNotifications(clinic.id, { limit: 500 }).length;
let seq = 0;
const phone = () => `2010010200${String(++seq).padStart(2, "0")}`;

test("1: a recorded answer replaces the model's contradicting claim, verbatim", async () => {
  reply = "أيوه، فيه باركنج مجاني تابع للعيادة.";
  const out = await say(phone(), "في باركنج؟");
  assert.equal(out.trim(), PARKING_RECORD, `the clinic's own words did not win: ${out}`);
  assert.doesNotMatch(out, /مجاني تابع/, "the model overruled the record");
});

test("1: an English claim is replaced by the same recorded answer", async () => {
  reply = "Yes, we have free parking for patients.";
  const out = await say(phone(), "is there parking?");
  assert.equal(out.trim(), PARKING_RECORD, `a recorded answer did not replace the claim: ${out}`);
});

test("3: a row that merely mentions parking in its answer is not a record about parking", async () => {
  // Take the parking row away, leaving only the directions row whose ANSWER mentions parking.
  const parking = listKnowledgeBase(clinic.id).find((row) => row.question_key === "parking");
  assert.ok(parking, "the fixture lost its parking row");
  deleteKnowledgeBaseItem(parking!.id, clinic.id);
  try {
    reply = "أيوه، عندنا باركنج.";
    const before = notes();
    const out = await say(phone(), "في باركنج؟");
    assert.doesNotMatch(out, /عندنا باركنج/, `an incidental mention counted as a record: ${out}`);
    assert.ok(notes() > before, "the clinic was told nothing");
  } finally {
    upsertKnowledgeBaseItem({
      clinic_id: clinic.id,
      question_key: "parking",
      keywords: ["باركنج", "باركينج", "parking"],
      answer: PARKING_RECORD,
    } as any);
  }
});

test("4: a price question about next week keeps its price answer", async () => {
  reply = "الكشف 400 جنيه.";
  const out = await say(phone(), "الكشف بكام الأسبوع الجاي؟");
  assert.match(out, /\d+\s*جنيه/, `a correct price answer was replaced: ${out}`);
  assert.doesNotMatch(out, /أنهي يوم/, `the day question swallowed a price answer: ${out}`);
});

test("4: a day the parser resolved is never asked about", async () => {
  reply = "عندنا مواعيد 10:00 صباحاً و10:30 صباحاً.";
  const out = await say(phone(), "بعد أسبوعين");
  assert.doesNotMatch(out, /أنهي يوم/, `a resolved date was asked about: ${out}`);
  assert.match(out, /10:00/, `the reply was replaced for a resolved date: ${out}`);
});

test("5: «الأسبوع اللي بعد الجاي» asks which day", async () => {
  reply = "عندنا 10:00 صباحاً و10:30 صباحاً. تحب أنهي واحد؟";
  const out = await say(phone(), "الأسبوع اللي بعد الجاي");
  assert.match(out, /أنهي يوم/, `«الأسبوع اللي بعد الجاي» did not ask: ${out}`);
});
