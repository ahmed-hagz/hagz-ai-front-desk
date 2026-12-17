/**
 * Round 15 — the refusal loop, a specialty read as a name, the one-doctor clinic, and an empty
 * message (2026-12-11).
 *
 * The refusal loop is measured the way a patient lives it: three turns against the real app, an
 * operator booking the offered time between them, and the patient accepting one of the times the
 * bot itself printed. A unit test of slotRefusal would not have caught it.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";

import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r15-"));
process.env.DB_PATH = path.join(work, "r15.db");
process.env.PORTAL_SESSION_SECRET = "r15-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r15-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.LLM_API_KEY = "test-key";
process.env.LLM_RETRY_MAX_MS = "100";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { createClinic, updateClinic, type Clinic } from "../src/db/clinic.js";
import { createAppointment, listAppointments } from "../src/db/appointment.js";
import { upsertCustomer } from "../src/db/customer.js";
import { listAvailableSlots } from "../src/booking.js";
import {
  createApp,
  doctorMentionTail,
  namesConfiguredSpecialty,
  onlyDoctorMismatch,
  unknownDoctorMention,
} from "../src/server.js";
import type { Express } from "express";
import { upsertConversationState } from "../src/db/conversationState.js";

// Two days ahead, never today (2026-12-15): with a fixed "today" this file passed all night and
// failed at four in the afternoon, because the 10:00 slot it offers had already gone.
const DAY = new Date(Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`) + 2 * 86_400_000)
  .toISOString()
  .slice(0, 10);
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "18:00"]];
  return acc;
}, {});

let app: Express;
let clinic: Clinic;
let llm: Server | undefined;
let llmPort = 0;
/**
 * What the model proposes on the next call. "fixed" proposes 10:00 (the time it offered), "free"
 * proposes the first slot still free that day — what a model picking the first of the three times
 * the bot just printed would do, and what the measured loop looked like.
 */
let propose: "fixed" | "free" = "fixed";

/**
 * The model as a patient would meet it: it echoes the time the patient just named, and otherwise
 * proposes the clinic's first free slot of the day (10:00 once 9:00, 9:20 and 9:40 are offered).
 */
function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let hour = 10;
      let minute = 0;
      if (propose === "free") {
        const first = listAvailableSlots(DAY, clinic)[0];
        if (first) {
          hour = Number(first.start_at.slice(11, 13));
          minute = Number(first.start_at.slice(14, 16));
        }
      } else {
        try {
          const parsed = JSON.parse(body);
          const last = [...(parsed.messages ?? [])].reverse().find((m: any) => m.role === "user");
          const text = String(last?.content ?? "");
          const m = /(\d{1,2}):(\d{2})/.exec(text) ?? /(?:^|\D)(\d{1,2})(?:\D|$)/.exec(text);
          if (m) {
            hour = Number(m[1]);
            minute = Number(m[2] ?? 0);
          }
        } catch {
          /* keep the default */
        }
      }
      const hh = String(hour).padStart(2, "0");
      const mm = String(minute).padStart(2, "0");
      const endMinutes = hour * 60 + minute + 20;
      const end = `${String(Math.floor(endMinutes / 60)).padStart(2, "0")}:${String(endMinutes % 60).padStart(2, "0")}`;
      const content = JSON.stringify({
        intent: "booking",
        confidence: 0.95,
        action: "book-something",
        patient_name: "سارة علي",
        slot: { start_at: `${DAY}T${hh}:${mm}:00`, end_at: `${DAY}T${end}:00` },
        reply: `تمام، ${hh}:${mm}.`,
        reason: null,
      });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  return new Promise((resolve) => {
    llm!.listen(0, "127.0.0.1", () => {
      llmPort = (llm!.address() as { port: number }).port;
      process.env.LLM_BASE_URL = `http://127.0.0.1:${llmPort}`;
      resolve();
    });
  });
}

const say = async (phone: string, text: string) => {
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

before(async () => {
  await startLlmStub();
  getDbInstance();
  app = createApp();
  clinic = createClinic({
    name: "عيادة الخامسة عشر",
    address: "شارع ٣",
    phone: "+201000000701",
    slug: "r15",
    status: "active",
    working_hours: WORKING,
    slot_minutes: 20,
    tz: "Africa/Cairo",
    doctors: [
      { name: "د. هدى", specialty: "باطنة" },
      { name: "د. مراد", specialty: "أسنان" },
    ],
  });
});

after(() => {
  resetDbInstance();
  llm?.close();
  rmSync(work, { recursive: true, force: true });
});

test("a refused time is recorded as offered, so accepting it books instead of looping", async () => {
  const phone = "+201000000711";
  const weekday = DAYS[new Date(`${DAY}T00:00:00Z`).getUTCDay()];
  updateClinic(clinic.id, { working_hours: { ...WORKING, [weekday]: [["10:00", "18:00"]] } });
  upsertCustomer({ phone, name: "سارة علي" }, clinic.id);
  await say(phone, `عايز أحجز مع د. هدى ${DAY}`);
  const first = await say(phone, DAY);
  assert.match(first, /10:00/, `the bot offers 10:00 first: ${first}`);

  // The operator takes 10:00 between the offer and the patient's yes.
  createAppointment({
    clinic_id: clinic.id,
    phone: "+201000000712",
    name: "مريض تاني",
    doctor_name: "د. هدى",
    start_at: `${DAY}T10:00`,
    end_at: `${DAY}T10:20`,
    status: "confirmed",
  });

  const refused = await say(phone, "أيوه");
  // The copy changed in round 17: a yes to a time that went now says so and re-offers, instead of
  // the generic "not available" line the model's refusal used to produce.
  assert.match(refused, /اتحجز قبل رسالتك|was taken a moment ago/, "the time is refused honestly");
  const offered = [...refused.matchAll(/(\d{1,2}):(\d{2})/g)]
    .map((m) => `${m[1].padStart(2, "0")}:${m[2]}`)
    .filter((t) => t !== "10:00");
  assert.ok(offered.length > 0, `the refusal offers other times: ${refused}`);

  // 2026-12-15: a bare yes to a list of times asks which one, so the patient names the first time
  // the bot printed. The model then proposes that time, and the engine has to recognise it as one it
  // offered. Everything else in this test is unchanged.
  propose = "free";
  const askedWhich = await say(phone, "أيوه");
  assert.match(askedWhich, /أنهي وقت|which time/i, `a bare yes to a list asks which time: ${askedWhich}`);
  const booked = await say(phone, `الساعة ${offered[0]}`);
  assert.doesNotMatch(
    booked,
    /مش من اللي عرضته عليك|wasn't one of the times/,
    `the offered time is not called invented: ${booked}`,
  );
  const mine = listAppointments({ clinicId: clinic.id }).filter((a) => a.phone.replace(/^\+/, "").endsWith("711"));
  assert.equal(mine.length, 1, `the appointment exists: ${booked}`);
  assert.equal(mine[0].start_at, `${DAY}T${offered[0]}:00`, "at the first time the bot offered");
  updateClinic(clinic.id, { working_hours: WORKING });
  propose = "fixed";
});

test("a specialty after 'دكتور' is not read as a doctor's name", () => {
  assert.equal(doctorMentionTail("عايز دكتور"), null, "no name after the title");
  assert.equal(doctorMentionTail("عايز دكتور "), null);
  assert.equal(doctorMentionTail("عايز دكتور أسنان")?.split(/\s+/)[0], "أسنان");
  assert.equal(doctorMentionTail("عايزة دكتورة سارة"), "سارة");

  assert.equal(namesConfiguredSpecialty(clinic, "أسنان"), true, "أسنان is a specialty the clinic lists");
  assert.equal(namesConfiguredSpecialty(clinic, "باطنة"), true);
  assert.equal(namesConfiguredSpecialty(clinic, "سارة"), false, "سارة is a name");

  assert.equal(unknownDoctorMention(clinic, "عايز دكتور أسنان"), null, "a specialty is not an unknown name");
  assert.equal(unknownDoctorMention(clinic, "عايز دكتور"), null, "a bare request is not an unknown name");
  assert.equal(unknownDoctorMention(clinic, "عايز دكتور سارة"), "عايز دكتور سارة", "a real unknown name still is");
});

test("a one-doctor clinic says who it has instead of booking silently", async () => {
  const solo = createClinic({
    name: "عيادة طبيب واحد",
    address: "شارع ٤",
    phone: "+201000000702",
    working_hours: WORKING,
    slot_minutes: 20,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. الاختبار", specialty: "أسنان" }],
  });
  assert.equal(onlyDoctorMismatch(solo, "عايزة دكتورة سارة"), "د. الاختبار", "the mismatch names the only doctor");
  assert.equal(onlyDoctorMismatch(solo, "عايز دكتور أسنان"), null, "a specialty is not a mismatch");

  const res = await request(app)
    .post("/internal/event")
    .set("x-internal-token", TOKEN)
    .send({
      type: "message.created",
      payload: { clinic_id: solo.id, phone: "+201000000713", msgText: "عايزة دكتورة سارة", isMedia: false, kind: "text", ts: new Date().toISOString() },
    });
  assert.equal(res.status, 200);
  const reply = String(res.body?.reply ?? "");
  assert.match(reply, /د\. الاختبار/, "the patient is told which doctor the clinic has");
  assert.match(reply, /مفيش عندنا دكتور بالاسم ده/, "the named doctor is explicitly unavailable");
  assert.match(reply, /تحب تحجز؟/, "and the alternative is a question, not a booking");
  assert.equal(listAppointments({ clinicId: solo.id }).length, 0, "nothing was booked before the patient agreed");
});

test("a message of zero-width characters only is answered as empty, not sent to the model", async () => {
  // The notice is for a chat that already exists; in a fresh chat an empty body must stay silent
  // (2026-12-17: speaking first is how a system event reached a stranger).
  upsertConversationState("+201000000714", { state: "welcome", context: {} }, clinic.id);
  const reply = await say("+201000000714", "\u200b\u200c\u200d\u2060\ufeff");
  assert.match(reply, /رسالة فاضية|arrived empty/, "the patient is told the message was empty");
  assert.doesNotMatch(reply, /تمام،/, "no booking turn ran");
  assert.equal(
    listAppointments({ clinicId: clinic.id }).filter((a) => a.phone.includes("714")).length,
    0,
    "nothing was booked",
  );
});
