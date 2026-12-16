/**
 * Round 67 (2026-12-15, final acceptance): the reply is in the patient's language, and the clinic is
 * never told to have nobody who can help.
 *
 * Live: an English patient was answered «الساعة 5:30 PM محجوزة. Wednesday evening the first three
 * openings are 5:00 PM, 6:00 PM and 6:30 PM.» — two languages in one sentence. And a molar question
 * at a clinic with a dentist was answered «عذرًا، لا يوجد أخصائي في العيادة يتخصص في علاج الضرس.»
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r67-"));
process.env.DB_PATH = path.join(work, "r67.db");
process.env.PORTAL_SESSION_SECRET = "r67-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r67-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.LLM_API_KEY = "test-key";
process.env.LLM_RETRY_MAX_MS = "100";

import { getDbInstance } from "../src/db.js";
import { createClinic, type Clinic } from "../src/db/clinic.js";
import { createAppointment, listAppointments } from "../src/db/appointment.js";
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

type ModelTurn = {
  action?: "reply" | "book-something";
  slot?: { start_at: string; end_at: string } | null;
  reply: string;
  patient_name?: string | null;
};
let script: Record<string, ModelTurn> = {};

const tomorrow = () =>
  new Date(Date.parse(`${nowNaiveInZone("Africa/Cairo").slice(0, 10)}T00:00:00Z`) + 86_400_000)
    .toISOString()
    .slice(0, 10);

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let turn: ModelTurn = { reply: "تمام." };
      let bestEnd = -1;
      let bestLen = 0;
      for (const [patientText, candidate] of Object.entries(script)) {
        const seen = raw.lastIndexOf(patientText);
        if (seen < 0) continue;
        const end = seen + patientText.length;
        if (end > bestEnd || (end === bestEnd && patientText.length > bestLen)) {
          bestEnd = end;
          bestLen = patientText.length;
          turn = candidate;
        }
      }
      const content = JSON.stringify({
        intent: "book",
        confidence: 0.9,
        action: turn.action ?? "reply",
        patient_name: turn.patient_name ?? null,
        doctor_name: null,
        slot: turn.slot ?? null,
        reason: null,
        reply: turn.reply,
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

const say = async (clinic: Clinic, phone: string, text: string) => {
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

const newClinic = (slug: string, phone: string, doctors = [{ name: "د. سامي", specialty: "أسنان" }]) =>
  createClinic({
    name: `عيادة ${slug}`,
    address: "شارع الجمهورية",
    phone,
    slug,
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors,
  });

before(async () => {
  await startLlmStub();
  getDbInstance();
  app = createApp();
});

after(() => {
  llm?.close();
  rmSync(work, { recursive: true, force: true });
});

test("English patient, taken time: the whole reply is English", async () => {
  const clinic = newClinic("r67-en", "+201000009990");
  const phone = "+201000009090";
  const day = tomorrow();
  createAppointment({
    clinic_id: clinic.id,
    phone: "+201000009991",
    name: "Another Patient",
    doctor_name: "د. سامي",
    start_at: `${day}T17:30:00`,
    end_at: `${day}T18:00:00`,
    status: "confirmed",
  });

  script = {
    "I want to book tomorrow": { reply: "Which time suits you?" },
    "5:30 pm": { slot: { start_at: `${day}T17:30:00`, end_at: `${day}T18:00:00` }, reply: "5:30 PM is available." },
  };

  await say(clinic, phone, "I want to book tomorrow");
  const out = await say(clinic, phone, "5:30 pm");

  assert.doesNotMatch(out, /الساعة\s*[^.]*محجوزة/u, `no Arabic taken-clause in an English reply: ${out}`);
  assert.match(out, /taken|not available|booked/i, `the refusal is said in English: ${out}`);
  assert.equal(listAppointments({ clinicId: clinic.id }).filter((a) => a.phone === phone).length, 0);
});

test("Arabic patient, taken time: the refusal is Arabic, not English", async () => {
  const clinic = newClinic("r67-ar", "+201000009992");
  const phone = "+201000009092";
  const day = tomorrow();
  createAppointment({
    clinic_id: clinic.id,
    phone: "+201000009993",
    name: "مريض تاني",
    doctor_name: "د. سامي",
    start_at: `${day}T17:30:00`,
    end_at: `${day}T18:00:00`,
    status: "confirmed",
  });

  script = {
    "عايز أحجز بكرة": { reply: "تحب أنهي وقت؟" },
    "الساعة 5:30": { slot: { start_at: `${day}T17:30:00`, end_at: `${day}T18:00:00` }, reply: "تمام، 5:30 متاحة." },
  };

  await say(clinic, phone, "عايز أحجز بكرة");
  const out = await say(clinic, phone, "الساعة 5:30");

  assert.doesNotMatch(out, /is taken\./i, `no English taken-clause in an Arabic reply: ${out}`);
  assert.match(out, /محجوز|مش متاح|اتحجز/u, `the refusal is said in Arabic: ${out}`);
});

test("a molar question at a clinic with a dentist never says the clinic has no specialist", async () => {
  const clinic = newClinic("r67-tooth", "+201000009994");
  const phone = "+201000009094";

  script = {
    "عندكم حد يعالج الضرس؟": { reply: "عذرًا، لا يوجد أخصائي في العيادة يتخصص في علاج الضرس." },
  };

  const out = await say(clinic, phone, "عندكم حد يعالج الضرس؟");

  assert.doesNotMatch(out, /لا يوجد أخصائي|مفيش أخصائي|مافيش أخصائي/u, `the clinic is not said to have nobody: ${out}`);
  assert.match(out, /د\. سامي/u, `the reply names the doctor the clinic has: ${out}`);
  assert.match(out, /أسنان/u, `the reply states the specialty the clinic has: ${out}`);
});

test("the same in English", async () => {
  const clinic = newClinic("r67-tooth-en", "+201000009995");
  const phone = "+201000009095";

  script = {
    "Can anyone there treat a molar?": { reply: "Sorry, there is no specialist at the clinic who treats molars." },
  };

  const out = await say(clinic, phone, "Can anyone there treat a molar?");

  assert.doesNotMatch(out, /there is no specialist|no specialist at/i, `the clinic is not said to have nobody: ${out}`);
  assert.match(out, /د\. سامي/u, `the reply names the doctor the clinic has: ${out}`);
});
