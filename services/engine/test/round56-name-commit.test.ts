/**
 * Round 56 (2026-12-13 live run): the name step depended on the model's wording. Two of twelve live
 * runs the model answered a chosen time with only "الموعد ده متاح." — no question — so the patient's
 * name arrived with nothing asking for it, was stored, and the booking never happened; the patient
 * was then asked to say "yes" to a time they had already given.
 *
 * Two halves are pinned here: the engine holds a time it has just told the patient is available, and
 * a name given while a slot is held books without waiting for the model to ask for the name.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r56-"));
process.env.DB_PATH = path.join(work, "r56.db");
process.env.PORTAL_SESSION_SECRET = "r56-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r56-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.LLM_API_KEY = "test-key";
process.env.LLM_RETRY_MAX_MS = "100";

import { getDbInstance } from "../src/db.js";
import { createClinic, type Clinic } from "../src/db/clinic.js";
import { listAppointments } from "../src/db/appointment.js";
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
let clinic: Clinic;
let llm: Server | undefined;
let mode: "offer" | "affirm" = "offer";

const tomorrow = () =>
  new Date(Date.parse(`${nowNaiveInZone("Africa/Cairo").slice(0, 10)}T00:00:00Z`) + 86_400_000)
    .toISOString()
    .slice(0, 10);

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      const content =
        mode === "offer"
          ? JSON.stringify({
              intent: "query",
              confidence: 0.95,
              action: "reply",
              patient_name: null,
              doctor_name: null,
              slot: null,
              reason: null,
              reply: "العيادة بكرة شغالة من 9:00 صباحاً لغاية 10:00 مساءً، تحب الفترة الصباحية ولا المسائية؟",
            })
          : JSON.stringify({
              intent: "book",
              confidence: 0.95,
              action: "reply",
              patient_name: null,
              doctor_name: null,
              slot: null,
              reason: null,
              // No question at all: this is the wording that stranded the live patient.
              reply: "الموعد ده متاح.",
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
  clinic = createClinic({
    name: "عيادة الستة والخمسين",
    address: "شارع الجمهورية",
    phone: "+201000009056",
    slug: "r56",
    working_hours: WORKING,
    slot_minutes: 20,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي", specialty: "باطنة" }],
  });
});

after(() => {
  llm?.close();
  rmSync(work, { recursive: true, force: true });
});

test("a name given while the engine holds a slot books, even when the model asked nothing", async () => {
  const phone = "+201000009056";
  const day = tomorrow();

  mode = "offer";
  await say(clinic.id, phone, "بكره فاضي امتي");

  mode = "affirm";
  await say(clinic.id, phone, "خليها 6 المغرب");

  // The engine has just said 18:00 is available and asked nothing. The name is the answer.
  const held = (getConversationState(phone, clinic.id)?.context as { proposedSlot?: { start_at?: string } })?.proposedSlot;
  assert.equal(held?.start_at, `${day}T18:00:00`, `the engine holds the time it affirmed: ${JSON.stringify(held)}`);

  const named = await say(clinic.id, phone, "اسمي محمود");

  const appts = listAppointments({ clinicId: clinic.id }).filter((a) => a.phone === phone);
  assert.equal(appts.length, 1, `the name turn booked: ${JSON.stringify(appts)} / reply: ${named}`);
  assert.equal(appts[0].start_at, `${day}T18:00:00`);
  assert.equal(appts[0].name, "محمود");
  assert.equal(getConversationState(phone, clinic.id)?.state, "done");
  assert.doesNotMatch(named, /تأكيد|أأكد|نأكد/, `no extra confirmation was asked: ${named}`);
});
