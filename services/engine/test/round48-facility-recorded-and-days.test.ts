/**
 * The facility guard stops an invented answer, not a recorded one (2026-12-13, independent pass).
 *
 * Three defects the first version introduced:
 *  A. A recorded knowledge-base answer (wifi) was replaced with «المعلومة دي مش مسجلة عندي».
 *  B. Messages that were not questions («عايز أحجز للأطفال», «عايز أحجز وأدفع كاش») were handed off
 *     instead of booked.
 *  C. answersFromRecord counted "AM"/"PM" as a recorded fact and «صباحاً»/«مساءً» as not, so the same
 *     request took opposite paths by language.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r48-"));
process.env.DB_PATH = path.join(work, "r48.db");
process.env.LLM_API_KEY = "test-key";
process.env.INTERNAL_API_TOKEN = "test-internal-token";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { upsertClinic, type Clinic } from "../src/db/clinic.js";
import { upsertKnowledgeBaseItem } from "../src/db/knowledgeBase.js";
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

before(async () => {
  await startLlmStub();
  getDbInstance();
  app = createApp();
  clinic = upsertClinic({
    name: "عيادة الجمهورية",
    address: "١٢ شارع الجمهورية",
    phone: "+20841234111",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي", specialty: "أسنان" }],
    services: [{ name: "كشف", price: 400 }],
    price_list: [{ service: "كشف", price: 400, currency: "EGP" }],
  } as any);
  // The clinic HAS recorded the wifi answer, in both languages' keywords.
  upsertKnowledgeBaseItem({
    clinic_id: clinic.id,
    question_key: "wifi",
    keywords: ["واي فاي", "وايفاي", "wifi", "wi-fi", "انترنت"],
    answer: "أيوه، فيه واي فاي مجاني في الاستراحة.",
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
const phone = () => `2010009200${String(++seq).padStart(2, "0")}`;

test("A recorded wifi answer is sent, not replaced with a handoff", async () => {
  reply = "أيوه، فيه واي فاي مجاني في الاستراحة.";
  const before = notes();
  const out = await say(phone(), "في واي فاي؟");
  assert.match(out, /واي فاي مجاني/, `the recorded answer was thrown away: ${out}`);
  assert.equal(notes(), before, "a recorded answer still wrote a handoff notification");
});

test("the same recorded answer in English is sent too", async () => {
  reply = "Yes, there is free wifi in the waiting area.";
  const before = notes();
  const out = await say(phone(), "is there wifi?");
  // The clinic recorded the answer in Arabic, so its own words are what goes out, verbatim.
  assert.match(out, /واي فاي مجاني/, `the recorded answer was thrown away: ${out}`);
  assert.doesNotMatch(out, /waiting area/, "the model's English text was sent over the record");
  assert.equal(notes(), before, "a recorded answer still wrote a handoff notification");
});

test("a facility question with nothing recorded still hands off", async () => {
  reply = "Yes, there is parking.";
  const before = notes();
  const out = await say(phone(), "في باركنج؟");
  assert.ok(notes() > before, "nothing reached the clinic");
  assert.doesNotMatch(out, /Yes, there is parking/, `the guess went out: ${out}`);
});

test("B: booking for a child is a booking, not a facility question", async () => {
  reply = "تمام، عندنا مواعيد بكرة 10:00 صباحاً و10:30 صباحاً. تحب أنهي واحد؟";
  const before = notes();
  const out = await say(phone(), "عايز أحجز للأطفال");
  assert.doesNotMatch(out, /مش مسجلة عندي|فريق العيادة/, `a booking for a child was handed off: ${out}`);
  assert.equal(notes(), before, "a booking request wrote a handoff notification");
});

test("B: mentioning cash while booking is a booking, not a facility question", async () => {
  reply = "تمام، عندنا مواعيد بكرة 10:00 صباحاً و10:30 صباحاً. تحب أنهي واحد؟";
  const before = notes();
  const out = await say(phone(), "عايز أحجز وأدفع كاش");
  assert.doesNotMatch(out, /مش مسجلة عندي|فريق العيادة/, `a cash booking was handed off: ${out}`);
  assert.equal(notes(), before, "a booking request wrote a handoff notification");
});

test("C: the same child question takes the same path in both languages", async () => {
  // No doctor named and no clinic record about children: both languages must hand off.
  reply = "Sure, 10:00 AM works.";
  const enBefore = notes();
  await say(phone(), "can I bring my child?");
  const enHandedOff = notes() > enBefore;

  reply = "تمام، 10:00 صباحاً مناسب.";
  const arBefore = notes();
  await say(phone(), "ممكن أجيب طفلي؟");
  const arHandedOff = notes() > arBefore;

  assert.equal(arHandedOff, enHandedOff, "the same question took opposite paths by language");
});

test("C: a facility subject with nothing recorded hands off", async () => {
  // «في صيدلية جنبكم؟» with a reply that answers it out of thin air.
  reply = "أيوه، فيه صيدلية جنب العيادة.";
  const before = notes();
  const out = await say(phone(), "في صيدلية جنبكم؟");
  assert.ok(notes() > before, "an unrecorded pharmacy answer was not gated");
  assert.doesNotMatch(out, /صيدلية جنب العيادة/, `the unrecorded answer went out: ${out}`);
});

test("D: the natural day expressions ask which day", async () => {
  const phrases = ["نهاية الأسبوع", "آخر الشهر", "الويك إند", "بعد كام يوم", "الشهر اللي جاي"];
  for (const phrase of phrases) {
    reply = "عندنا 10:00 صباحاً و10:30 صباحاً. تحب أنهي واحد؟";
    const out = await say(phone(), phrase);
    assert.match(out, /أنهي يوم/, `${phrase} did not ask which day: ${out}`);
  }
  for (const phrase of ["this weekend", "in a couple of weeks", "in a few days"]) {
    reply = "We have 10:00 AM and 10:30 AM. Which one suits you?";
    const out = await say(phone(), phrase);
    assert.match(out, /Which day/i, `${phrase} did not ask which day: ${out}`);
  }
});

// «الأسبوع الجاي» is a real day now (2026-12-15, parent), so these two use a phrase that names no
// single day: the day-question rule is what they test, not the week parser.
test("D: a conversational answer that names no day asks instead of offering today", async () => {
  reply = "عندنا مواعيد 9:00 صباحاً و10:00 صباحاً.";
  const out = await say(phone(), "آخر الأسبوع");
  assert.match(out, /أنهي يوم/, `a day-less answer went out: ${out}`);
});

test("D: a reply that names the day is left alone", async () => {
  reply = "أقرب مواعيد متاحة بكرة 10:00 صباحاً و10:30 صباحاً.";
  const out = await say(phone(), "آخر الأسبوع");
  assert.match(out, /بكرة/, `a reply that named the day was overwritten: ${out}`);
});
