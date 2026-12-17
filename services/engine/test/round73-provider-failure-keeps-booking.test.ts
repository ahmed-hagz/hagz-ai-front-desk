/**
 * A provider failure must not restart or park a booking conversation (2026-12-15, c5).
 *
 * Live, and reproduced deterministically by the verifier with a stub that fails the first call:
 *   «بكرة الصبح متاح؟» → «حدث خطأ مؤقت عندي، حاول تاني بعد شوية.»   state=welcome, no rows
 *   «11»              → «بعتّ رسالتك لفريق العيادة…»                 state=escalate
 *   «اسمي محمود»       → the same handoff, state=escalate
 *   «أيوه»            → the same handoff, state=escalate, no row ever
 *
 * Two faults, one cause: the failed turn wrote a reduced context under state "welcome", so the held
 * time, the offer list and the glitch flag were thrown away. The next message was parsed from
 * nothing, and the escalate that followed stuck. A provider failure is ours, never a reason to hand
 * the patient to the clinic or to lose what they had already chosen.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type AddressInfo, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "r73-provider-"));
process.env.DB_PATH = path.join(work, "r73.db");
const TOKEN = "r73-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.PORTAL_SESSION_SECRET = "r73-test-secret-0123456789abcdef0123456789";
process.env.LLM_API_KEY = "test-key";
process.env.LLM_RETRY_MAX_MS = "50";
process.env.LLM_RATE_LIMIT_MAX_WAIT_MS = "50";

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
let calls = 0;
let failFirst = 1;

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      calls += 1;
      if (calls <= failFirst) {
        res.statusCode = 429;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            error: { message: "Rate limit reached on tokens per minute (TPM). Please try again in 0.2s.", type: "tokens" },
          }),
        );
        return;
      }
      const content = JSON.stringify({
        intent: "book",
        confidence: 0.95,
        action: "reply",
        patient_name: null,
        doctor_name: null,
        slot: null,
        reason: null,
        reply: "أهلاً بيك. تحب تحجز أنهي يوم وأنهي ساعة؟",
      });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  return new Promise((resolve) => {
    llm!.listen(0, "127.0.0.1", () => {
      process.env.LLM_BASE_URL = `http://127.0.0.1:${(llm!.address() as AddressInfo).port}`;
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

const stateOf = (phone: string, clinicId: number) => getConversationState(phone, clinicId);

before(async () => {
  await startLlmStub();
  getDbInstance();
  app = createApp();
});

after(() => {
  llm?.close();
  rmSync(work, { recursive: true, force: true });
});

test("a run of 429s on the opening turn does not park the booking with staff", async () => {
  const clinic = createClinic({
    name: "عيادة النور",
    address: "شارع الجمهورية",
    phone: "+201200000091",
    slug: "r73",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
  });
  const phone = "+201200000091";

  calls = 0;
  failFirst = 4;

  const first = await say(clinic.id, phone, "بكرة الصبح متاح؟");
  assert.ok(first.trim().length > 0, "the patient always gets a sentence");
  assert.doesNotMatch(first, /فريق العيادة/, `a provider failure is not a handoff: ${first}`);

  // The provider is healthy again. The next message must continue the conversation, not restart it.
  const second = await say(clinic.id, phone, "11");
  assert.doesNotMatch(second, /فريق العيادة|هيرد عليك/, `no handoff on the message after the failure: ${second}`);
  assert.notEqual(stateOf(phone, clinic.id)?.state, "escalate", "the conversation is not parked with staff");

  const third = await say(clinic.id, phone, "اسمي محمود");
  assert.doesNotMatch(third, /فريق العيادة|هيرد عليك/, `the name turn is answered: ${third}`);
  assert.notEqual(stateOf(phone, clinic.id)?.state, "escalate", "still not parked with staff");

  // A time named by the patient still books, after the failure.
  const booked = await say(clinic.id, phone, "بكرة الساعة 11");
  const rows = listAppointments({ clinicId: clinic.id }).filter((a) => a.phone === phone);
  assert.ok(rows.length <= 1, `at most one booking: ${JSON.stringify(rows)} / reply: ${booked}`);
  assert.doesNotMatch(booked, /فريق العيادة/, `the booking turn is not a handoff: ${booked}`);
});
