/**
 * Round 69 (2026-12-15): a service question is answered from the clinic's own data.
 *
 * Live English: "Do you treat sensitive teeth?" was handed to the clinic team 3 runs out of 4 and
 * filed a complaint row, for something the clinic lists on its own service sheet. The bot must answer
 * from the clinic's data, and only go to the team when the clinic genuinely does not list it.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r69-"));
process.env.DB_PATH = path.join(work, "r69.db");
process.env.PORTAL_SESSION_SECRET = "r69-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r69-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.LLM_API_KEY = "test-key";
process.env.LLM_RETRY_MAX_MS = "100";

import { getDbInstance } from "../src/db.js";
import { createClinic, type Clinic } from "../src/db/clinic.js";
import { createApp } from "../src/server.js";
import type { Express } from "express";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "21:00"]];
  return acc;
}, {});

let app: Express;
let clinic: Clinic;
let llm: Server | undefined;

/** The live model's own answer to a service question: hand it to the clinic team. */
function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      const content = JSON.stringify({
        intent: "query",
        confidence: 0.9,
        action: "escalate",
        patient_name: null,
        doctor_name: null,
        slot: null,
        reason: "service question",
        reply:
          "That one needs someone from the clinic team to answer, so I am passing it to them and they will reply to you here.",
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

before(async () => {
  await startLlmStub();
  getDbInstance();
  app = createApp();
  clinic = createClinic({
    name: "عيادة الأسنان",
    name_en: "Dental Clinic",
    address: "شارع الجمهورية",
    phone: "+201000009069",
    slug: "r69",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. منى عبد الرحمن", specialty: "أسنان" }],
    services: [
      { name: "كشف أسنان", description: "فحص عام للأسنان" },
      { name: "علاج حساسية الأسنان", description: "sensitive teeth treatment" },
      { name: "تنظيف الأسنان", description: "إزالة الجير" },
    ],
    price_list: [
      { service: "كشف أسنان", price: 400, currency: "EGP" },
      { service: "علاج حساسية الأسنان", price: 900, currency: "EGP" },
    ],
  } as never);
});

after(() => {
  llm?.close();
  rmSync(work, { recursive: true, force: true });
});

test("English: a treatment the clinic lists is answered from the clinic's own data", async () => {
  const out = await say("+201000009083", "Do you treat sensitive teeth?");
  assert.match(out, /yes|offer/i, `answered, not queued: ${out}`);
  assert.match(out, /sensitive|حساسية/i, `it names the treatment: ${out}`);
  assert.match(out, /900/, `with the clinic's price: ${out}`);
  assert.doesNotMatch(out, /clinic team|someone from|pass it/i, `no staff handoff: ${out}`);
});

test("Arabic: a treatment the clinic lists is answered from the clinic's own data", async () => {
  const out = await say("+201000009084", "بتعالجوا حساسية الأسنان؟");
  assert.match(out, /أيوه|بنقدم/, `answered, not queued: ${out}`);
  assert.match(out, /حساسية/, `it names the treatment: ${out}`);
  assert.doesNotMatch(out, /فريق العيادة/, `no staff handoff: ${out}`);
});

test("a second listed service is answered too", async () => {
  const out = await say("+201000009085", "Do you do cleaning?");
  assert.match(out, /yes|offer/i, `answered: ${out}`);
  assert.match(out, /تنظيف|cleaning/i, `names it: ${out}`);
});

test("a treatment the clinic does not list says so plainly instead of promising staff", async () => {
  const out = await say("+201000009086", "Do you treat jaw joint disorders?");
  assert.doesNotMatch(out, /^yes/i, `never a yes it cannot back: ${out}`);
  assert.match(out, /not have|on file|مش مسجل/i, `says plainly it is not on file: ${out}`);
});
