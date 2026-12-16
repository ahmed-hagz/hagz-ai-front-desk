/**
 * Round 31 (2026-12-11 live run, verbatim from his thread):
 *   in: بكره فاضي امتي   out: العيادة بكرة السبت شغالة من 9:00 صباحاً لغاية 10:00 بالليل...
 *   in: 6 المغرب          out: الموعد ده متاح، من فضلك ما اسمك الكريم لتأكيد الحجز؟
 *   in: اسمي ليه          out: معلش، مش هقدر أحجز 6:00 مساءً، الوقت ده مش من اللي عرضته عليك...
 * The engine affirmed 18:00 itself in a plain reply, then called the patient's own time
 * invented, because an affirmation made in prose was invisible to the invented-slot guard.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r31-"));
process.env.DB_PATH = path.join(work, "r31.db");
process.env.PORTAL_SESSION_SECRET = "r31-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r31-internal-token-0123456789abcdef";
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
let mode: "offer" | "affirm" | "book" = "offer";
let propose = { start_at: "", end_at: "" };

const tomorrow = () => new Date(Date.parse(`${nowNaiveInZone("Africa/Cairo").slice(0, 10)}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      const content =
        mode === "offer"
          ? JSON.stringify({ intent: "query", confidence: 0.95, action: "reply", patient_name: null, doctor_name: null, slot: null, reason: null, reply: "العيادة بكرة شغالة من 9:00 صباحاً لغاية 10:00 مساءً، تحب الفترة الصباحية ولا المسائية؟" })
          : mode === "affirm"
          ? JSON.stringify({ intent: "book", confidence: 0.95, action: "reply", patient_name: null, doctor_name: null, slot: null, reason: null, reply: "الموعد ده متاح، من فضلك ما اسمك الكريم لتأكيد الحجز؟" })
          : JSON.stringify({ intent: "book", confidence: 1, action: "book-something", patient_name: "محمود", doctor_name: null, slot: propose, reason: null, reply: "تمام." });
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
    .send({ type: "message.created", payload: { clinic_id: clinicId, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() } });
  assert.equal(res.status, 200, "the turn is served");
  return String(res.body?.reply ?? "");
};

before(async () => {
  await startLlmStub();
  getDbInstance();
  app = createApp();
  clinic = createClinic({
    name: "عيادة الواحد والثلاثين",
    address: "شارع الجمهورية",
    phone: "+201000009001",
    slug: "r31",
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

test("a time the engine itself affirmed in a plain reply is never called invented", async () => {
  const phone = "+201000009031";
  const day = tomorrow();
  propose = { start_at: `${day}T18:00:00`, end_at: `${day}T18:20:00` };

  mode = "offer";
  await say(clinic.id, phone, "بكره فاضي امتي");
  mode = "affirm";
  const affirmed = await say(clinic.id, phone, "6 المغرب");
  assert.match(affirmed, /متاح/, "the engine tells the patient the time is available");
  mode = "book";
  const reply = await say(clinic.id, phone, "اسمي محمود");
  assert.doesNotMatch(reply, /مش من اللي عرضته عليك/, `the engine must not deny its own affirmation: ${reply}`);
  assert.match(reply, /تأكيد|نأكد|أأكد|أثبت|السبت|مساءً/, `the turn moves the booking forward: ${reply}`);
});
