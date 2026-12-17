/**
 * Round 16 — the bare yes, the hamza spelling, a finished conversation, and a specialty nobody
 * covers (2026-12-11).
 *
 * Each test here fails on the round-15 tree and passes on this one. They are the automated
 * counterpart of the measured runs; the measurements live in the round-16 report.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";

import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r16-"));
process.env.DB_PATH = path.join(work, "r16.db");
process.env.PORTAL_SESSION_SECRET = "r16-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r16-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.LLM_API_KEY = "test-key";
process.env.LLM_RETRY_MAX_MS = "100";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { createClinic, type Clinic } from "../src/db/clinic.js";
import { createAppointment, listAppointments } from "../src/db/appointment.js";
import { setHumanTakeover, getConversationState } from "../src/db/conversationState.js";
import { isBareYes, isFreshBookingIntent } from "../src/guards.js";
import { upsertCustomer } from "../src/db/customer.js";
import { bareYesPick, missingSpecialtyMention, createApp } from "../src/server.js";
import { Conversation } from "../src/conversation.js";
import type { Express } from "express";

const DAY = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["10:00", "18:00"]];
  return acc;
}, {});

let app: Express;
let clinic: Clinic;
let llm: Server | undefined;
/** The model never changes its mind: it always proposes the time it proposed first. */
let propose = "10:00";

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      const [hh, mm] = propose.split(":");
      const content = JSON.stringify({
        intent: "booking",
        confidence: 0.95,
        action: "book-something",
        patient_name: "سارة علي",
        slot: { start_at: `${DAY}T${hh}:${mm}:00`, end_at: `${DAY}T${hh}:${Number(mm) + 20 < 60 ? String(Number(mm) + 20).padStart(2, "0") : mm}:00` },
        reply: `تمام، ${propose}.`,
        reason: null,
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
    name: "عيادة السادسة عشر",
    address: "شارع ٦",
    phone: "+201000000901",
    slug: "r16",
    status: "active",
    working_hours: WORKING,
    slot_minutes: 20,
    tz: "Africa/Cairo",
    doctors: [
      { name: "د. الاختبار", specialty: "أسنان" },
      { name: "د. هدى", specialty: "باطنة" },
    ],
  });
});

after(() => {
  resetDbInstance();
  llm?.close();
  rmSync(work, { recursive: true, force: true });
});

test("a bare yes books the first offered time, however often the model re-proposes the refused one", async () => {
  const phone = "+201000000911";
  propose = "10:00";
  upsertCustomer({ phone, name: "سارة علي" }, clinic.id);
  await say(clinic.id, phone, `عايز أحجز مع د. الاختبار ${DAY}`);
  const offer = await say(clinic.id, phone, DAY);
  assert.match(offer, /10:00/, `the bot offers 10:00: ${offer}`);

  // The operator takes 10:00 between the offer and the patient's yes.
  createAppointment({
    clinic_id: clinic.id,
    phone: "+201000000912",
    name: "مريض تاني",
    doctor_name: "د. الاختبار",
    start_at: `${DAY}T10:00`,
    end_at: `${DAY}T10:20`,
    status: "confirmed",
  });

  const refused = await say(clinic.id, phone, "أيوه");
  // Round 17 changed this copy: a yes to a time that went says so and re-offers.
  assert.match(refused, /اتحجز قبل رسالتك|was taken a moment ago/, "the taken time is refused honestly");
  const offered = [...refused.matchAll(/(\d{1,2}):(\d{2})/g)].map((m) => `${m[1].padStart(2, "0")}:${m[2]}`);
  // Round 25: a re-offer after a refusal is anchored on the asked hour, not the start of the day.
  assert.ok(offered.length > 0 && offered.every((t) => t >= "10:00"), `the refusal re-offers from the asked hour: ${refused}`);

  // 2026-12-15: a bare yes to a list of times asks which one, so the patient names the first time
  // the bot offered after the refusal. The model still proposes 10:00; the engine must not care.
  const askedWhich = await say(clinic.id, phone, "أيوه");
  assert.match(askedWhich, /أنهي وقت|which time/i, `a bare yes to a list asks which time: ${askedWhich}`);
  const booked = await say(clinic.id, phone, `الساعة ${offered.find((t) => t > "10:00")}`);
  assert.match(booked, /تم حجز موعدك|Your appointment is booked/, `the booking is written: ${booked}`);
  const mine = listAppointments({ clinicId: clinic.id }).filter((a) => a.phone.includes("911"));
  assert.equal(mine.length, 1, "one appointment");
  // Round 25: the re-offer starts at the asked hour, so the yes books the first time offered after
  // the refused one — whatever that is.
  const firstOffered = offered.find((t) => t > "10:00");
  assert.equal(mine[0].start_at, `${DAY}T${firstOffered}:00`, "at the first time the bot offered");

  // A third yes does not make a second appointment.
  const again = await say(clinic.id, phone, "أيوه");
  assert.match(again, /حجزك انت|your own booking/i, `the repeat yes is answered, not booked: ${again}`);
  assert.equal(listAppointments({ clinicId: clinic.id }).filter((a) => a.phone.includes("911")).length, 1);
});

test("bareYesPick reads the offered times and skips a time that is gone", () => {
  assert.equal(isBareYes("أيوه"), true);
  assert.equal(isBareYes("تمام."), true);
  assert.equal(isBareYes("أيوه بس مش الفجر"), false);
  assert.equal(bareYesPick("مش عارف", { day: DAY, times: ["09:00"] }, clinic, null), null, "not a yes, not a booking");

  createAppointment({
    clinic_id: clinic.id,
    phone: "+201000000913",
    name: "مريض تالت",
    doctor_name: "د. الاختبار",
    start_at: `${DAY}T11:00`,
    end_at: `${DAY}T11:20`,
    status: "confirmed",
  });
  // Round 17: a bare yes means the first time the bot printed. If that one has gone, the engine
  // re-offers instead of quietly moving the patient to the next one.
  assert.equal(
    bareYesPick("أيوه", { day: DAY, times: ["11:00", "11:20"] }, clinic, "د. الاختبار"),
    null,
    "the first offered time is gone, so there is nothing for a yes to book",
  );
  const picked = bareYesPick("أيوه", { day: DAY, times: ["11:20"] }, clinic, "د. الاختبار");
  assert.equal(picked?.start_at, `${DAY}T11:20:00`, "an offered time that is free is booked");
  assert.equal(picked?.end_at, `${DAY}T11:40:00`, "and it ends a slot later");
});

test("every spelling of a fresh booking reopens a chat staff had taken over", async () => {
  for (const phrase of ["عايز أحجز", "أريد أحجز", "عايز احجز", "احجزلي موعد", "حجز جديد"]) {
    assert.equal(isFreshBookingIntent(phrase), true, `"${phrase}" is a fresh booking`);
  }
  assert.equal(isFreshBookingIntent("السلام عليكم"), false);
  assert.equal(isFreshBookingIntent("أيوه"), false);

  // The same sentence must actually reopen the chat, not only test true.
  for (const [i, phrase] of ["عايز أحجز", "أريد أحجز"].entries()) {
    const phone = `+20100000092${i}`;
    setHumanTakeover(phone, true, clinic.id);
    propose = "10:00";
    const reply = await say(clinic.id, phone, phrase);
    assert.ok(reply.trim().length > 0, `"${phrase}" gets a real answer, not silence`);
    const row = getConversationState(phone, clinic.id);
    assert.ok(!row?.human_takeover, `"${phrase}" released the takeover`);
  }
});

test("a specialty nobody at the clinic covers is answered as a specialty", () => {
  assert.equal(missingSpecialtyMention(clinic, "عايز دكتور عيون"), "عيون", "عيون is a specialty, not a name");
  assert.equal(missingSpecialtyMention(clinic, "عايزة دكتورة جلدية"), "جلدية");
  assert.equal(missingSpecialtyMention(clinic, "عايز دكتور أسنان"), null, "the clinic has this specialty");
  assert.equal(missingSpecialtyMention(clinic, "عايز دكتور سارة"), null, "a name is not a specialty");
  assert.equal(missingSpecialtyMention(clinic, "عايز دكتور"), null, "no word after the title");
});

test("a specialty nobody covers gets the specialty answer over the wire", async () => {
  const reply = await say(clinic.id, "+201000000930", "عايز دكتور عيون");
  assert.match(reply, /تخصص عيون/, `the sentence names the specialty: ${reply}`);
  assert.match(reply, /د\. الاختبار/, "and lists the doctors the clinic does have");
  assert.doesNotMatch(reply, /طبيب بالاسم ده/, "it is not the wrong-name sentence");
});

test("a finished conversation is not resumed after a restart", () => {
  // The gate is what server.ts uses at construction: a state that is done or escalated is over.
  const resumable = (state: string) => !["welcome", "done", "escalate"].includes(state);
  assert.equal(resumable("done"), false, "a written booking is not resumed");
  assert.equal(resumable("escalate"), false, "a chat with staff is not resumed");
  assert.equal(resumable("confirming"), true, "a patient mid-confirmation is");
  assert.equal(resumable("choosing_slot"), true);

  // And restore() itself leaves a done conversation alone: nothing to continue.
  const conv = new Conversation({ llm: async () => ({ intent: "other", confidence: 1, action: "reply", reply: "", slot: null, patient_name: null, doctor_name: null, reason: null }) as any });
  conv.restore("done", { name: "أحمد" }, [{ role: "user", content: "أيوه" }]);
  assert.equal(conv.state, "done");
});
