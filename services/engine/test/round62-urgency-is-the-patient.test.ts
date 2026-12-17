/**
 * Round 62 (2026-12-15, verifier): urgency belongs to the patient's message, not the model's reply.
 *
 * «بتعالجوا حساسية الأسنان؟» wrote an urgent row about one run in eleven, with
 * {"reason":"urgent_symptom","signal":"reply"} — the model's answer happened to mention pain and an
 * emergency room, and the engine treated that as the patient being in pain. A question about a
 * service is not an emergency, whatever the answer says.
 *
 * The rule now: the urgent path reads the patient's own words only. This fixture pins both
 * directions and the guard cases, twenty times each.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r62-"));
process.env.DB_PATH = path.join(work, "r62.db");
process.env.PORTAL_SESSION_SECRET = "r62-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r62-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.LLM_API_KEY = "test-key";
process.env.LLM_RETRY_MAX_MS = "100";

import { getDbInstance } from "../src/db.js";
import { createClinic, type Clinic } from "../src/db/clinic.js";
import { createApp } from "../src/server.js";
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

const urgentRows = (phone: string) =>
  getDbInstance()
    .prepare("SELECT id, detail FROM notification WHERE clinic_id = ? AND phone = ? AND detail LIKE '%urgent_symptom%'")
    .all(clinic.id, phone.replace(/@.*$/, "")) as Array<{ id: number; detail: string }>;

before(async () => {
  await startLlmStub();
  getDbInstance();
  app = createApp();
  clinic = createClinic({
    name: "عيادة الاتنين والستين",
    address: "شارع الجمهورية",
    phone: "+201000009962",
    slug: "r62",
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

test("a question about a service never becomes urgent, however the model answers it — 20 runs", async () => {
  // The exact shape the verifier saw: the answer talks about pain and an emergency room.
  reply =
    "I'm sorry you're going through that. If the pain gets worse, please go to the nearest emergency room. " +
    "I've told the clinic team and they will reply here.";
  for (let i = 0; i < 20; i += 1) {
    const phone = `+2010000088${String(i).padStart(2, "0")}`;
    await say(phone, i % 2 ? "Do you treat sensitive teeth?" : "بتعالجوا حساسية الأسنان؟");
    assert.equal(urgentRows(phone).length, 0, `run ${i}: a service question wrote an urgent row`);
  }
});

test("the patient's own pain still raises an urgent row — 20 runs", async () => {
  reply = "ألف سلامة عليك، فريق العيادة هيتواصل معاك.";
  for (let i = 0; i < 20; i += 1) {
    const phone = `+2010000087${String(i).padStart(2, "0")}`;
    await say(phone, i % 2 ? "عندي ألم في الضرس" : "My tooth hurts badly");
    const rows = urgentRows(phone);
    assert.ok(rows.length >= 1, `run ${i}: real pain wrote no urgent row`);
    assert.match(String(rows[0].detail), /"signal":"message"/, "the signal is the patient's message");
  }
});

test("the guard cases stay guarded: somebody else's pain, and an injury last month — 20 runs", async () => {
  reply = "ألف سلامة عليه، لو الألم زاد روح أقرب مستشفى.";
  const guardedTexts = ["صاحبي عنده ألم في الضرس", "My friend has a toothache", "كسرت إيدي الشهر اللي فات", "I broke my arm last month"];
  for (let i = 0; i < 20; i += 1) {
    const phone = `+2010000086${String(i).padStart(2, "0")}`;
    await say(phone, guardedTexts[i % guardedTexts.length]);
    assert.equal(urgentRows(phone).length, 0, `run ${i}: a guarded case wrote an urgent row (${guardedTexts[i % guardedTexts.length]})`);
  }
});
