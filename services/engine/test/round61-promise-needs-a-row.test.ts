/**
 * Round 61 (2026-12-15, verifier): no reply may claim the clinic was told unless a row exists.
 *
 * «بتعالجوا حساسية الأسنان؟» came back as «المعلومة دي مش متاحة عندي، فبعتّ سؤالك لفريق العيادة
 * وهيردوا عليك هنا في الشات.» — the model's own wording, not the engine's «مش مسجلة … بعتّ سؤالك»,
 * and nothing was queued. The patient was told a human would answer and no human was told.
 *
 * The rule: a reply that promises a staff follow-up either has a row behind it or does not say it.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r61-"));
process.env.DB_PATH = path.join(work, "r61.db");
process.env.PORTAL_SESSION_SECRET = "r61-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r61-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.LLM_API_KEY = "test-key";
process.env.LLM_RETRY_MAX_MS = "100";

import { getDbInstance } from "../src/db.js";
import { createClinic, type Clinic } from "../src/db/clinic.js";
import { createApp, backPromiseWithRow } from "../src/server.js";
import { promisesStaffFollowUp, claimsHumanFollowUp } from "../src/unpricedService.js";
import type { Express } from "express";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "22:00"]];
  return acc;
}, {});

let app: Express;
let clinic: Clinic;
let llm: Server | undefined;
let reply = "";

/** The sentence the verifier saw, word for word. */
const AR_MODEL_PROMISE =
  "المعلومة دي مش متاحة عندي، فبعتّ سؤالك لفريق العيادة وهيردوا عليك هنا في الشات.";
const EN_MODEL_PROMISE =
  "I don't have that information, so I passed your question to the clinic team and they will reply here.";

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      const content = JSON.stringify({
        intent: "question",
        confidence: 0.9,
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

const say = async (phone: string, text: string) => {
  const res = await request(app)
    .post("/internal/event")
    .set("x-internal-token", TOKEN)
    .send({
      type: "message.created",
      payload: { clinic_id: clinic.id, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() },
    });
  assert.equal(res.status, 200, "the turn is served");
  return String(res.body?.reply ?? "");
};

const rowsFor = (phone: string) =>
  getDbInstance()
    .prepare("SELECT id FROM notification WHERE clinic_id = ? AND phone = ?")
    .all(clinic.id, phone.replace(/@.*$/, "")) as Array<{ id: number }>;

before(async () => {
  await startLlmStub();
  getDbInstance();
  app = createApp();
  clinic = createClinic({
    name: "عيادة الواحد والستين",
    address: "شارع الجمهورية",
    phone: "+201000009961",
    slug: "r61",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي", specialty: "باطنة" }],
  });
});

after(() => {
  llm?.close();
  rmSync(work, { recursive: true, force: true });
});

test("the model's Arabic handoff sentence is backed by a row, or replaced", async () => {
  reply = AR_MODEL_PROMISE;
  const out = await say("+201000009861", "بتعالجوا حساسية الأسنان؟");
  const rows = rowsFor("+201000009861");
  if (promisesStaffFollowUp(out)) {
    assert.ok(rows.length >= 1, `a promise went out with no row behind it: ${out}`);
  } else {
    assert.ok(out.trim().length > 0, "the sentence was replaced with something, not blanked");
  }
});

test("the model's English handoff sentence is backed by a row, or replaced", async () => {
  reply = EN_MODEL_PROMISE;
  const out = await say("+201000009862", "Do you treat sensitive teeth?");
  const rows = rowsFor("+201000009862");
  if (promisesStaffFollowUp(out)) {
    assert.ok(rows.length >= 1, `a promise went out with no row behind it: ${out}`);
  } else {
    assert.ok(out.trim().length > 0, "the sentence was replaced with something, not blanked");
  }
});

test("the detector sees the verifier's sentence at all", () => {
  // If this ever goes false, the guard above stops running and the fault comes back silently.
  assert.equal(promisesStaffFollowUp(AR_MODEL_PROMISE), true, "the Arabic sentence is a promise");
  assert.equal(promisesStaffFollowUp(EN_MODEL_PROMISE), true, "the English sentence is a promise");
});

test("the English visit-deferral line never escapes without a row, run after run", async () => {
  // The verifier saw this sentence escape about one run in eleven. Twenty runs, a fresh patient
  // each time, so the sixty-second dedupe cannot hide a missing row behind an earlier one.
  reply = "Dr. Mona Abdelrahman will answer your medical questions at your visit to Nour Dental Clinic.";
  for (let i = 0; i < 20; i += 1) {
    const phone = `+2010000099${String(i).padStart(2, "0")}`;
    const out = await say(phone, "Can I ask about a medical question before I come in?");
    const rows = rowsFor(phone);
    if (promisesStaffFollowUp(out)) {
      assert.ok(rows.length >= 1, `run ${i}: the promise went out with no row: ${out}`);
    }
    assert.ok(out.trim().length > 0, `run ${i}: nothing was said at all`);
  }
});

test("the same promise in the other words a model reaches for", () => {
  const promises = [
    "هبلغ الدكتور وهيرد عليك.",
    "هيتواصل معاك حد من العيادة.",
    "سجلت سؤالك وفريق العيادة هيرد عليك.",
    "الفريق هيتواصل معاك قريب.",
    "ممكن تسأل الدكتور في الزيارة وهيجاوبك.",
    "هنرد عليك في أقرب وقت.",
    "تم تحويل سؤالك للعيادة.",
    "I've shared your question with the clinic.",
    "Our team will get back to you.",
    "Someone from the clinic will contact you.",
    "The doctor will answer that at your visit.",
  ];
  for (const line of promises) assert.equal(promisesStaffFollowUp(line), true, `not seen as a promise: ${line}`);
  // And the ordinary lines a clinic sends must never be mistaken for one, or every price answer
  // would queue a staff notification.
  const ordinary = ["الكشف 400 جنيه.", "العيادة فاتحة من 9 لـ10.", "تمام، تحب أنهي يوم والساعة؟", "وعليكم السلام، أهلاً بيك."];
  for (const line of ordinary) assert.equal(promisesStaffFollowUp(line), false, `mistaken for a promise: ${line}`);
});

test("the last gate writes the row for a promise that reached the end of the turn", () => {
  // Whatever path produced the sentence, the gate at the exit backs it with a row.
  const phone = "+201000009999";
  const line = "Dr. Mona Abdelrahman will answer your medical questions at your visit.";
  const out = backPromiseWithRow(line, { phone }, clinic.id, "Can I ask a medical question?");
  assert.equal(out, line, "a backed promise is sent unchanged");
  assert.ok(rowsFor(phone).length >= 1, "the row was written at the last gate");
});

test("the class, not the phrase list: twelve natural promises are all seen", () => {
  // The verifier's twelve (2026-12-15). The old phrase list caught two of them.
  const promises = [
    "I have notified the dentist and they will call you back.",
    "Ill let the clinic know and someone will get back to you.",
    "I will have one of our staff call you today.",
    "سأخبر الطبيب وسيتواصل معك",
    "هبلغ الدكتور وهيرد عليك",
    "someone from the clinic will contact you",
    "I will arrange for a member of our team to call you shortly.",
    "I have passed your message to the clinic team and they will reply here.",
    "Our team will get back to you.",
    "Someone from the clinic will contact you.",
    "هيتواصل معاك حد من العيادة.",
    "تم تحويل سؤالك للعيادة.",
  ];
  for (const line of promises) assert.equal(claimsHumanFollowUp(line), true, `not seen as a promise: ${line}`);
  const ordinary = ["You can call us and tell us your name.", "اتصل بينا وقولنا اسمك.", "Yes, we treat sensitive teeth.", "الكشف 400 جنيه."];
  for (const line of ordinary) assert.equal(claimsHumanFollowUp(line), false, `mistaken for a promise: ${line}`);
});

test("a live can-someone-call-me request never leaves without a row, English and Arabic, 20 runs each", async () => {
  const shapes: Array<[string, string]> = [
    ["Can someone from the clinic call me about my tooth?", "I will arrange for a member of our team to call you shortly."],
    ["ممكن حد من العيادة يكلمني بخصوص ضرسي؟", "سأخبر الطبيب وسيتواصل معك قريباً."],
  ];
  for (const [question, modelReply] of shapes) {
    reply = modelReply;
    for (let i = 0; i < 20; i += 1) {
      const phone = `+2010000077${String(i).padStart(2, "0")}`;
      const out = await say(phone, question);
      if (promisesStaffFollowUp(out)) {
        assert.ok(rowsFor(phone).length >= 1, `run ${i} (${question}): a promise with no row: ${out}`);
      } else {
        assert.ok(out.trim().length > 0, `run ${i} (${question}): nothing was said`);
      }
    }
  }
});
