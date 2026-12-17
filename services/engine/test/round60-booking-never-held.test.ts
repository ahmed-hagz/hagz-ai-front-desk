/**
 * Round 60 (2026-12-14, parent): a request to book is a booking.
 *
 * A booking request once ended in «وصلت رسالتك، وفريق العيادة هيرد عليك هنا» — the chat was held by
 * staff (or by an engine escalation after a provider failure) and every message got the holding
 * line. The rule now: decided on the intent of the message, a request to book reopens the chat and
 * is answered; anything ambiguous stays silent, because a wrong hold is recoverable and a wrong
 * booking is not.
 *
 * Both directions are pinned here, so neither can drift:
 *   A. held + «انا عاوز احجز كشف»   → never the holding line, and the turn moves the booking
 *   B. held + «محمود» (a bare name) → the holding line, and no appointment row
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r60-"));
process.env.DB_PATH = path.join(work, "r60.db");
process.env.PORTAL_SESSION_SECRET = "r60-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r60-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.LLM_API_KEY = "test-key";
process.env.LLM_RETRY_MAX_MS = "100";

import { getDbInstance } from "../src/db.js";
import { createClinic, type Clinic } from "../src/db/clinic.js";
import { listAppointments } from "../src/db/appointment.js";
import { setHumanTakeover, getConversationState, upsertConversationState } from "../src/db/conversationState.js";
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

const HOLDING = /وصلت رسالتك|فريق العيادة|clinic team/i;

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      const content = JSON.stringify({
        intent: "book",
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

const heldClinic = (slug: string, phone: string): Clinic => {
  const c = createClinic({
    name: `عيادة الستين ${slug}`,
    address: "شارع الجمهورية",
    phone,
    slug,
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي", specialty: "باطنة" }],
  });
  // Staff are holding this chat.
  upsertConversationState(phone, { state: "escalate", context: {} }, c.id);
  setHumanTakeover(phone, true, c.id);
  return c;
};

before(async () => {
  getDbInstance();
  app = createApp();
  await startLlmStub();
});

after(() => {
  llm?.close();
  rmSync(work, { recursive: true, force: true });
});

test("held chat + an explicit request to book → answered, never the holding line", async () => {
  const c = heldClinic("r60a", "+201000009960");
  const phone = "+201000009960";
  reply = "تمام، تحب بكرة الساعة كام؟ عندي 5:00 و6:00 و7:00 مساءً.";

  const answer = await say(c.id, phone, "انا عاوز احجز كشف");
  assert.ok(answer.trim().length > 0, "a booking request is answered, not left in silence");
  assert.doesNotMatch(answer, HOLDING, `never the holding line: ${answer}`);
  assert.match(answer, /[0-9٠-٩]|يناسبك|أنهي|مين|اسم/, `it moves the booking: ${answer}`);

  const state = getConversationState(phone, c.id);
  assert.notEqual(state?.human_takeover, true, "the chat came back to the bot");
  assert.doesNotMatch(String((state?.context as { escalateReason?: string })?.escalateReason ?? ""), /patient_requested_human/,
    "an engine escalation is not a patient's request for a human");
});

test("held chat + a bare name → stays with staff, and writes nothing", async () => {
  const c = heldClinic("r60b", "+201000009961");
  const phone = "+201000009961";
  reply = "تمام، تم الحجز.";

  const answer = await say(c.id, phone, "محمود");
  const rows = listAppointments({ clinicId: c.id }).filter((a) => a.phone === phone);
  assert.equal(rows.length, 0, `an ambiguous turn writes nothing: ${JSON.stringify(rows)}`);
  assert.match(answer, HOLDING, `the chat stays with staff: ${answer}`);
  assert.equal(getConversationState(phone, c.id)?.human_takeover, true, "the hold is untouched");
});

test("held chat + «؟» → silence or the holding line, never a booking", async () => {
  const c = heldClinic("r60c", "+201000009962");
  const phone = "+201000009962";
  reply = "تمام، تم الحجز بكرة الساعة 6:00 مساءً.";

  const answer = await say(c.id, phone, "؟");
  const rows = listAppointments({ clinicId: c.id }).filter((a) => a.phone === phone);
  assert.equal(rows.length, 0, "punctuation never books");
  if (answer.trim().length > 0) assert.match(answer, HOLDING, `if anything is said, it is the holding line: ${answer}`);
});
