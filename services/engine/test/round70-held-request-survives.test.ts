/**
 * A request the patient named is theirs: a re-ask to book does not release it (2026-12-15, parent).
 *
 * Live, «انا عاوز احجز كشف» after naming 6 PM tomorrow resolved the day to today, made the held
 * 18:00 invisible, cleared the choice and offered tonight's last slot instead. The rule is not
 * "how many times did the reply print the time": a held request that the patient named may not be
 * cleared by a re-ask, a re-offer, or anything the model prints, and the reply must not offer
 * invented times over it. Both languages are pinned here.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "r70-held-"));
process.env.DB_PATH = path.join(work, "r70.db");
const TOKEN = "r70-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.PORTAL_SESSION_SECRET = "r70-test-secret-0123456789abcdef0123456789";
process.env.LLM_API_KEY = "test-key";
process.env.LLM_RETRY_MAX_MS = "100";

import { getDbInstance } from "../src/db.js";
import { createClinic } from "../src/db/clinic.js";
import { getConversationState } from "../src/db/conversationState.js";
import { nowNaiveInZone } from "../src/booking.js";
import { createApp } from "../src/server.js";
import type { Express } from "express";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "22:00"]];
  return acc;
}, {});

let app: Express;
let llm: Server | undefined;
let reply = "";

const tomorrow = () =>
  new Date(Date.parse(`${nowNaiveInZone("Africa/Cairo").slice(0, 10)}T00:00:00Z`) + 86_400_000)
    .toISOString()
    .slice(0, 10);

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      const content = JSON.stringify({
        intent: "book",
        confidence: 0.95,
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

const say = async (clinicId: number, phone: string, text: string) => {
  const res = await request(app)
    .post("/internal/event")
    .set("x-internal-token", TOKEN)
    .send({
      type: "message.created",
      payload: { clinic_id: clinicId, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() },
    });
  assert.equal(res.status, 200, "the turn is served");
  return String(res.body?.reply ?? "");
};

const held = (phone: string, clinicId: number) =>
  (getConversationState(phone, clinicId)?.context as { proposedSlot?: { start_at?: string }; chosenSlot?: { start_at?: string } }) ?? {};

before(async () => {
  await startLlmStub();
  getDbInstance();
  app = createApp();
});

after(() => {
  llm?.close();
  rmSync(work, { recursive: true, force: true });
});

test("Arabic: a re-ask to book keeps the 6 PM the patient named", async () => {
  const clinic = createClinic({
    name: "عيادة النور",
    address: "شارع الجمهورية",
    phone: "+201200000071",
    slug: "r70ar",
    doctors: [{ name: "د. سامي", specialty: "باطنة" }],
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
  });
  const phone = "+201200000071";
  const day = tomorrow();

  reply = "وعليكم السلام، أهلاً بيك في عيادة النور. أقدر أساعدك في إيه؟";
  await say(clinic.id, phone, "السلام عليكم");

  // The patient names the day and the time. The model answers with the dead end it answered live.
  reply = "بعت رسالتك لفريق العيادة وحد هيرد عليك هنا.";
  const asked = await say(clinic.id, phone, "عاوز احجز كشف بكره الساعه 6 المغرب فاضي المعاد ده؟");
  assert.ok(!/فريق العيادة/.test(asked), `a booking request is never handed to staff: ${asked}`);
  assert.equal(held(phone, clinic.id).proposedSlot?.start_at, `${day}T18:00:00`, "the 6 PM is held");

  // The model now prints a ladder of invented morning times, and the patient re-asks to book.
  reply = "عندي 9:00 صباحاً و9:20 صباحاً و9:40 صباحاً. أنهي وقت يناسبك؟";
  const again = await say(clinic.id, phone, "انا عاوز احجز كشف");
  assert.equal(
    held(phone, clinic.id).proposedSlot?.start_at,
    `${day}T18:00:00`,
    `the held 6 PM survives the re-ask: ${JSON.stringify(held(phone, clinic.id))}`,
  );
  assert.ok(/6:00|٦:٠٠|18:00|اسمك|اسم حضرتك|باسم مين/i.test(again), `the reply is about the held 6 PM: ${again}`);
  assert.equal(/9:00|9:20|9:40/.test(again), false, `no invented morning ladder over it: ${again}`);
});

test("English: a re-ask to book keeps the 6 PM the patient named", async () => {
  const clinic = createClinic({
    name: "Nour Clinic",
    address: "Gomhoreya Street",
    phone: "+201200000072",
    slug: "r70en",
    doctors: [{ name: "Dr. Sami", specialty: "internal medicine" }],
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
  });
  const phone = "+201200000072";
  const day = tomorrow();

  reply = "Hello, welcome to Nour Clinic. How can I help?";
  await say(clinic.id, phone, "Hello");

  reply = "I have passed your message to the clinic team and someone will get back to you here.";
  const asked = await say(clinic.id, phone, "I want to book an appointment tomorrow at 6 PM, is that free?");
  assert.ok(!/clinic team/.test(asked), `a booking request is never handed to staff: ${asked}`);
  assert.equal(held(phone, clinic.id).proposedSlot?.start_at, `${day}T18:00:00`, "the 6 PM is held");

  reply = "I have 9:00 AM, 9:20 AM and 9:40 AM. Which time suits you?";
  const again = await say(clinic.id, phone, "I want to book an appointment");
  assert.equal(
    held(phone, clinic.id).proposedSlot?.start_at,
    `${day}T18:00:00`,
    `the held 6 PM survives the re-ask: ${JSON.stringify(held(phone, clinic.id))}`,
  );
  assert.ok(/6:00|6 PM|18:00|name/i.test(again), `the reply is about the held 6 PM: ${again}`);
  assert.equal(/9:00|9:20|9:40/.test(again), false, `no invented morning ladder over it: ${again}`);
});
