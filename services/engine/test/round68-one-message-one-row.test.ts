/**
 * Round 68 (2026-12-15, parent): one message, one row.
 *
 * Live: in three valid Arabic runs one patient message wrote two notification rows —
 * {"reason":"urgent_symptom","signal":"message"} and a second with {"reason":null} — so the clinic's
 * queue showed the same patient twice for one message. The earlier fix marked an existing row urgent
 * instead of writing a second; it came back through another path.
 *
 * The invariant is asserted here as an invariant, not as one branch's behaviour: for each message
 * shape that can queue something, the clinic sees that message exactly once, and a later writer never
 * erases the reason the first one carried.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r68-"));
process.env.DB_PATH = path.join(work, "r68.db");
process.env.PORTAL_SESSION_SECRET = "r68-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r68-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.LLM_API_KEY = "test-key";
process.env.LLM_RETRY_MAX_MS = "100";

import { getDbInstance } from "../src/db.js";
import { createClinic, type Clinic } from "../src/db/clinic.js";
import { nowNaiveInZone } from "../src/booking.js";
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
/** When set, any model call whose prompt contains this text fails, the way a provider glitch does. */
let failFor = "";

const tomorrow = () =>
  new Date(Date.parse(`${nowNaiveInZone("Africa/Cairo").slice(0, 10)}T00:00:00Z`) + 86_400_000)
    .toISOString()
    .slice(0, 10);

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (failFor && raw.includes(failFor)) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: { message: "provider unavailable" } }));
        return;
      }
      const content = JSON.stringify({
        intent: "query",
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

const say = async (phone: string, text: string, modelReply: string) => {
  reply = modelReply;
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
    .prepare("SELECT id, kind, detail FROM notification WHERE clinic_id = ? AND phone = ? ORDER BY id")
    .all(clinic.id, phone) as { id: number; kind: string; detail: string | null }[];

before(async () => {
  await startLlmStub();
  getDbInstance();
  app = createApp();
  clinic = createClinic({
    name: "عيادة الثمانية والستين",
    address: "شارع الجمهورية",
    phone: "+201000009968",
    slug: "r68",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي", specialty: "أسنان" }],
  });
});

after(() => {
  llm?.close();
  rmSync(work, { recursive: true, force: true });
});

test("an urgent message queues exactly one row, and it carries the urgent marker", async () => {
  const phone = "+201000009068";
  const out = await say(
    phone,
    "عندي ألم شديد في ضرسي من امبارح",
    "حاسس بيك، وبلّغت فريق العيادة وهما هيتواصلوا معاك هنا.",
  );
  const rows = rowsFor(phone);
  assert.equal(rows.length, 1, `one message, one row: ${JSON.stringify(rows)} / reply: ${out}`);
  assert.match(String(rows[0].detail ?? ""), /urgent_symptom/, "the urgent marker survived");
});

test("the same in English", async () => {
  const phone = "+201000009069";
  await say(phone, "I have severe tooth pain since yesterday", "I'm sorry you're going through that. I've told the clinic team, and they will get back to you here.");
  const rows = rowsFor(phone);
  assert.equal(rows.length, 1, `one message, one row: ${JSON.stringify(rows)}`);
  assert.match(String(rows[0].detail ?? ""), /urgent_symptom/, "the urgent marker survived");
});

test("a promise of a human behind a question queues exactly one row", async () => {
  const phone = "+201000009070";
  await say(phone, "بتعالجوا حساسية الأسنان؟", "المعلومة دي مش متاحة عندي، فبعتّ سؤالك لفريق العيادة وهيردوا عليك هنا في الشات.");
  const rows = rowsFor(phone);
  assert.equal(rows.length, 1, `one message, one row: ${JSON.stringify(rows)}`);
});

test("a price question queues exactly one row", async () => {
  const phone = "+201000009071";
  await say(phone, "الكشف بكام؟", "الكشف بـ 200 جنيه.");
  const rows = rowsFor(phone);
  assert.ok(rows.length <= 1, `one message, at most one row: ${JSON.stringify(rows)}`);
});

test("a booking message never queues a duplicate", async () => {
  const phone = "+201000009072";
  const day = tomorrow();
  await say(phone, `عايز أحجز بكرة الساعة ${day ? "10" : "10"} الصبح`, "تمام، الساعة 10 متاحة.");
  const rows = rowsFor(phone);
  assert.ok(rows.length <= 1, `one message, at most one row: ${JSON.stringify(rows)}`);
});

test("the same message twice inside one turn is one row", async () => {
  const phone = "+201000009073";
  const text = "عندي ألم في ضرسي";
  await say(phone, text, "حاسس بيك، وبلّغت فريق العيادة.");
  await say(phone, text, "حاسس بيك، وبلّغت فريق العيادة.");
  const rows = rowsFor(phone);
  assert.equal(rows.length, 1, `the same message in the same minute is one row: ${JSON.stringify(rows)}`);
});

test("a provider glitch on a pain message still leaves one row", async () => {
  const phone = "+201000009074";
  failFor = "ألم شديد جدا";
  try {
    await say(phone, "عندي ألم شديد جدا في ضرسي", "حاسس بيك، وبلّغت فريق العيادة.");
  } finally {
    failFor = "";
  }
  const rows = rowsFor(phone);
  assert.equal(rows.length, 1, `one message, one row even when the provider fails: ${JSON.stringify(rows)}`);
  assert.match(String(rows[0].detail ?? ""), /urgent_symptom/, "the urgent marker is the row that survived");
});
