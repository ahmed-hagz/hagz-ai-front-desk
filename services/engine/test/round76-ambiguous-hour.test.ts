/**
 * An hour with no am/pm is ambiguous, not absent (2026-12-15, parent).
 *
 * Live, English: «Can I book tomorrow at 5?» - the model correctly said «Tomorrow at 5:00 PM is
 * available. May I have your name?» and the patient got «For Wednesday 16 December I have 9:00 AM,
 * 9:30 AM, 10:00 AM. Which one suits you?» So the engine neither took the 5 nor asked which 5: it read
 * the bare hour as 05:00 and replaced it with an unrelated list. The Arabic «الساعة 5» is the same
 * message. The rule: ask which half of the day, and hold or book nothing from it.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "r76-hour-"));
process.env.DB_PATH = path.join(work, "r76.db");
const TOKEN = "r76-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.PORTAL_SESSION_SECRET = "r76-test-secret-0123456789abcdef0123456789";
process.env.LLM_API_KEY = "test-key";
process.env.LLM_RETRY_MAX_MS = "50";

import { getDbInstance } from "../src/db.js";
import { createClinic } from "../src/db/clinic.js";
import { getConversationState } from "../src/db/conversationState.js";
import { listAppointments } from "../src/db/appointment.js";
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

const state = (phone: string, clinicId: number) =>
  (getConversationState(phone, clinicId)?.context ?? {}) as {
    proposedSlot?: { start_at?: string };
    chosenSlot?: { start_at?: string };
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

const newClinic = (slug: string, phone: string) =>
  createClinic({
    name: `عيادة ${slug}`,
    address: "شارع الجمهورية",
    phone,
    slug,
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي", specialty: "باطنة" }],
  });

test("English: «tomorrow at 5» takes the only reading the clinic can serve", async () => {
  // 09:00-21:00: 05:00 is not open, 17:00 is. So the hour is not ambiguous - it is 5 PM, and the
  // patient's hour must be honoured instead of being replaced by the morning's first three.
  const clinic = newClinic("r76en", "+201200000121");
  const phone = "+201200000121";

  reply = "Tomorrow at 5:00 PM is available. May I have your name?";
  const sent = await say(clinic.id, phone, "Can I book tomorrow at 5?");

  assert.match(sent, /5:00|17:00|5 PM/i, `the patient's hour is kept: ${sent}`);
  assert.equal(/9:00|9:30|10:00/.test(sent), false, `no unrelated list: ${sent}`);
  assert.equal(listAppointments({ clinicId: clinic.id }).length, 0, "nothing is booked without their yes");
});

test("Arabic: «الساعة 5» takes the only reading the clinic can serve", async () => {
  const clinic = newClinic("r76ar", "+201200000122");
  const phone = "+201200000122";

  reply = "بكرة الساعة 5:00 متاحة. تحب أحجزلك؟";
  const sent = await say(clinic.id, phone, "عايز أحجز بكرة الساعة 5");

  assert.match(sent, /5:00|17:00|5 مساءً/, `the patient's hour is kept: ${sent}`);
  assert.equal(/9:00|9:30|10:00/.test(sent), false, `no unrelated list: ${sent}`);
  assert.equal(listAppointments({ clinicId: clinic.id }).length, 0, "nothing is booked without their yes");
});

test("when both readings are bookable, the hour is asked back", async () => {
  // A clinic open 05:00-21:00 can serve both 05:00 and 17:00, so «at 5» is genuinely ambiguous.
  const clinic = createClinic({
    name: "عيادة الفجر",
    address: "شارع الجمهورية",
    phone: "+201200000123",
    slug: "r76both",
    working_hours: DAYS.reduce<Record<string, string[][]>>((acc, d) => {
      acc[d] = [["05:00", "21:00"]];
      return acc;
    }, {}),
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي", specialty: "باطنة" }],
  });
  const phone = "+201200000123";

  reply = "5:00 PM tomorrow is available. May I have your name?";
  const sent = await say(clinic.id, phone, "Can I book tomorrow at 5?");

  assert.match(sent, /morning|afternoon|AM|PM/i, `the reply asks which half of the day: ${sent}`);
  assert.equal(state(phone, clinic.id).proposedSlot?.start_at, undefined, "nothing is held");
  assert.equal(listAppointments({ clinicId: clinic.id }).length, 0, "nothing is booked");
});
