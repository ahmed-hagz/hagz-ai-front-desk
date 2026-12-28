/**
 * End to end: a model that prints the wrong day must not reach the patient with it (2026-12-15, E).
 *
 * The unit test pins the rewrite; this one pins the turn. The stub model answers a booking for
 * tomorrow with «متاح اليوم», the way the live model did for a 16 December slot, and what the patient
 * receives must not say today.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "r75-dayword-"));
process.env.DB_PATH = path.join(work, "r75.db");
const TOKEN = "r75-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.PORTAL_SESSION_SECRET = "r75-test-secret-0123456789abcdef0123456789";
process.env.LLM_API_KEY = "test-key";
process.env.LLM_RETRY_MAX_MS = "50";

import { getDbInstance } from "../src/db.js";
import { createClinic } from "../src/db/clinic.js";
import { nowNaiveInZone } from "../src/booking.js";
import { createApp } from "../src/server.js";
import type { Express } from "express";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "21:00"]];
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

before(async () => {
  await startLlmStub();
  getDbInstance();
  app = createApp();
});

after(() => {
  llm?.close();
  rmSync(work, { recursive: true, force: true });
});

test("a reply that says «اليوم» about tomorrow's slot reaches the patient as «بكرة»", async () => {
  const clinic = createClinic({
    name: "عيادة النور",
    address: "شارع الجمهورية",
    phone: "+201200000111",
    slug: "r75",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي", specialty: "باطنة" }],
  });
  const phone = "+201200000111";
  const day = tomorrow();

  reply = "أهلاً بيك. تحب تحجز أنهي يوم؟";
  await say(clinic.id, phone, "عايز أحجز كشف");

  // The live shape: the patient names tomorrow 10 AM, the model answers about «اليوم».
  reply = "موعد الساعة 10:00 صباحاً متاح اليوم بكل سرور. تحب أحجزهولك؟";
  const sent = await say(clinic.id, phone, `بكرة الساعة 10 صباحاً، ${day} متاح؟`);

  assert.equal(
    /اليوم|النهاردة|النهارده/.test(sent),
    false,
    `the patient must not be told today for a tomorrow slot: ${sent}`,
  );
  assert.match(sent, /بكرة/, `the day the slot is on is said instead: ${sent}`);
});
