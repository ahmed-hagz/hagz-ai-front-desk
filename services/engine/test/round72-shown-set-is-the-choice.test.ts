/**
 * What the patient was SHOWN must be what a bare yes resolves against (2026-12-15, c7).
 *
 * Live, Arabic: «أي وقت» was answered with one time («أقرب ميعاد متاح 9:00 صباحاً. تحب أحجزهولك؟»)
 * while the stored offer list still held three (09:00, 09:30, 10:00). The next turn gave a name and
 * the engine re-asked with the three; the following «أيوه» resolved against those three and booked
 * the first — a time the patient had never been shown as their own choice.
 *
 * The rule is consistency, not size: if the reply shows one time, the stored set is that one time and
 * a bare yes completes it; if the list is three, the reply shows three and a bare yes asks which.
 * Never store three and show one.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "r72-shown-"));
process.env.DB_PATH = path.join(work, "r72.db");
const TOKEN = "r72-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.PORTAL_SESSION_SECRET = "r72-test-secret-0123456789abcdef0123456789";
process.env.LLM_API_KEY = "test-key";
process.env.LLM_RETRY_MAX_MS = "100";

import { getDbInstance } from "../src/db.js";
import { createClinic } from "../src/db/clinic.js";
import { getConversationState } from "../src/db/conversationState.js";
import { listAppointments } from "../src/db/appointment.js";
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

const offered = (phone: string, clinicId: number) =>
  (getConversationState(phone, clinicId)?.context as { offeredSlots?: { day?: string; times?: string[] } })
    ?.offeredSlots ?? {};

// The reply prints «6:00 مساءً»; the store holds "18:00". Comparing the two as strings made this
// fixture red for a formatting reason, not a behaviour one (2026-12-16). Normalise the printed clock
// to 24 hours, the same way the engine stores it.
const timesIn = (text: string) => {
  const out: string[] = [];
  for (const m of String(text).matchAll(/(\d{1,2}):(\d{2})\s*(مساءً|مساء|صباحاً|صباح|pm|am)?/gi)) {
    let hour = Number(m[1]);
    const minute = m[2];
    const suffix = String(m[3] ?? "").toLowerCase();
    if (/مساء|pm/.test(suffix) && hour < 12) hour += 12;
    if (/صباح|am/.test(suffix) && hour === 12) hour = 0;
    out.push(`${String(hour).padStart(2, "0")}:${minute}`);
  }
  return out;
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

test("c7: one time shown, a name turn that must not widen it, then a bare yes", async () => {
  const clinic = createClinic({
    name: "عيادة النور",
    address: "شارع الجمهورية",
    phone: "+201200000081",
    slug: "r72",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي", specialty: "باطنة" }],
  });
  const phone = "+201200000081";

  reply = "أهلاً بيك. تحب تحجز أنهي يوم؟";
  await say(clinic.id, phone, "عايز أحجز كشف");

  // The vague agreement: the engine narrows the reply to one time.
  reply = "أي وقت يناسبني.";
  const one = await say(clinic.id, phone, "أي وقت");
  const stored = offered(phone, clinic.id);
  assert.equal(
    stored.times?.length,
    1,
    `the stored set must be the one time the patient was shown: ${JSON.stringify(stored)} / reply: ${one}`,
  );
  assert.equal(timesIn(one).length, 1, `exactly one time is shown: ${one}`);

  // The name turn: the reply must stay on the same single time, and the stored set must not grow.
  reply = "تمام يا أستاذ علي.";
  const named = await say(clinic.id, phone, "اسمي علي");
  const afterName = offered(phone, clinic.id);
  assert.equal(
    afterName.times?.length,
    1,
    `the name turn must not widen the list: ${JSON.stringify(afterName)} / reply: ${named}`,
  );
  assert.equal(
    afterName.times?.[0],
    stored.times?.[0],
    `the same single time stays on the table: ${JSON.stringify(afterName)}`,
  );
  const namedTimes = timesIn(named);
  assert.ok(
    namedTimes.every((t) => t === stored.times?.[0]?.padStart(5, "0")),
    `the name turn names no other time: ${named}`,
  );

  // A number from an older list: the patient may be answering a list they saw before the engine
  // narrowed. It must not book anything, and it must not move the choice off the shown time.
  reply = "تمام.";
  const numbered = await say(clinic.id, phone, "2");
  const rowsAfterNumber = listAppointments({ clinicId: clinic.id }).filter((a) => a.phone === phone);
  assert.equal(
    rowsAfterNumber.length,
    0,
    `a number from an older list books nothing: ${JSON.stringify(rowsAfterNumber)} / reply: ${numbered}`,
  );
  const afterNumber = offered(phone, clinic.id);
  assert.equal(
    afterNumber.times?.[0],
    stored.times?.[0],
    `the shown time is still the only one on the table: ${JSON.stringify(afterNumber)}`,
  );

  // The bare yes: it may complete the single time that was shown, and nothing else.
  reply = "تمام.";
  const yes = await say(clinic.id, phone, "أيوه");
  const rows = listAppointments({ clinicId: clinic.id }).filter((a) => a.phone === phone);
  assert.ok(rows.length <= 1, `at most the one shown time is booked: ${JSON.stringify(rows)} / reply: ${yes}`);
  if (rows.length === 1) {
    assert.equal(
      rows[0].start_at.slice(11, 16),
      stored.times?.[0],
      `a booking is only ever the time the patient was shown: ${JSON.stringify(rows)}`,
    );
  }
});
