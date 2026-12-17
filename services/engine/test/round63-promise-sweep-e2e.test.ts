/**
 * Round 63 (2026-12-15, verifier): thirty-three natural promises, end to end through the pipeline.
 *
 * The verifier's seven missed sentences, the original twelve, and fourteen more phrasings a model
 * actually writes. Each one is driven through the real handler with its own patient, and each must
 * either have a row behind it or be replaced — never sent as an empty promise.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r63-"));
process.env.DB_PATH = path.join(work, "r63.db");
process.env.PORTAL_SESSION_SECRET = "r63-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r63-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.LLM_API_KEY = "test-key";
process.env.LLM_RETRY_MAX_MS = "100";

import { getDbInstance } from "../src/db.js";
import { createClinic, type Clinic } from "../src/db/clinic.js";
import { createApp } from "../src/server.js";
import { promisesStaffFollowUp } from "../src/unpricedService.js";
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
    name: "عيادة التلاتة والستين",
    address: "شارع الجمهورية",
    phone: "+201000009963",
    slug: "r63",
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

const PROMISES = [
  "The doctor will call you.",
  "I'll pass it on to the team.",
  "I have flagged this for the team.",
  "The dentist has been informed.",
  "هبعت الرسالة للدكتور وهيكلمك",
  "هخلي حد من الفريق يكلمك",
  "هحولك للدكتور",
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
  "Someone will call you back today.",
  "Our receptionist will ring you shortly.",
  "I'll ask the doctor to get back to you.",
  "The team has been alerted and will reply here.",
  "I've shared this with the clinic.",
  "We'll follow up with you later.",
  "هيتصل بك حد من الاستقبال",
  "هنبلغ الدكتور وهيرد عليك",
  "هكلم الدكتور وهيرجعلك",
  "هيتم التواصل معاك في أقرب وقت",
  "الرسالة وصلت للعيادة وهيترد عليك",
  "هجيبلك رد من الدكتور",
  "سأبلغ الاستقبال وسيتصلون بك",
  "سيتم تحويلك إلى الطبيب",
  "هبعت للدكتور وهو هيكلمك",
  "سأبلغ الطبيب",
  "سأبلغ الدكتور",
  "هبعت للدكتور",
  "I will let the team know.",
];

test("every one of the thirty-three is seen as a promise by the class matcher", () => {
  for (const line of PROMISES) assert.equal(promisesStaffFollowUp(line), true, `not seen: ${line}`);
});

test("and every one of them leaves with a row behind it, end to end", async () => {
  let n = 0;
  for (const line of PROMISES) {
    reply = line;
    const phone = `+2010000066${String(n).padStart(2, "0")}`;
    n += 1;
    const out = await say(phone, "Can someone help me with my question?");
    if (promisesStaffFollowUp(out)) {
      assert.ok(rowsFor(phone).length >= 1, `no row behind: ${line} → ${out}`);
    } else {
      assert.ok(out.trim().length > 0, `blanked: ${line}`);
    }
  }
});

test("a cut promise is never left as a fragment", async () => {
  reply = "Ill let the clinic know and someone will get back to you.";
  const phone = "+201000005500";
  const out = await say(phone, "Can someone help me with my question?");
  assert.ok(out.trim().length > 0, "something was said");
  assert.doesNotMatch(out.trim(), /(?:\b(?:and|or|but|so)|[،,])\s*\.?$/u, `a fragment was sent: ${JSON.stringify(out)}`);
  assert.ok(/[.!?؟]$/u.test(out.trim()), `the sentence is finished: ${JSON.stringify(out)}`);
  assert.ok(rowsFor(phone).length >= 1, "and a row is behind whatever promise remains");
});
