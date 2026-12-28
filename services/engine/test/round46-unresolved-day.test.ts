/**
 * A day the parser cannot resolve is asked about, never replaced by the first offer's day
 * (2026-12-13).
 *
 * «الأسبوع الجاي», «آخر الأسبوع», «بعد شهر», "next week" and "end of the week" return no date from
 * parseTargetDate, so the refusal fell back to offeredSlots.day — today — and the patient who asked
 * about next week was shown today's slots. Asking which day is the honest answer.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r46-"));
process.env.DB_PATH = path.join(work, "r46.db");
process.env.LLM_API_KEY = "test-key";
process.env.INTERNAL_API_TOKEN = "test-internal-token";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { upsertClinic, type Clinic } from "../src/db/clinic.js";
import { createAppointment } from "../src/db/appointment.js";
import { getConversationState } from "../src/db/conversationState.js";
import { createApp } from "../src/server.js";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "21:00"]];
  return acc;
}, {});

let llm: Server | undefined;
let clinic: Clinic;
let app: ReturnType<typeof createApp>;

/** A model that always proposes a slot on today, as a confused booking turn would. */
function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      const today = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });
      const content = JSON.stringify({
        intent: "booking",
        confidence: 0.9,
        action: "book-something",
        patient_name: null,
        slot: { start_at: `${today}T12:00:00`, end_at: `${today}T12:30:00` },
        reply: "تمام.",
        reason: "كشف",
      });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  return new Promise((resolve) =>
    llm!.listen(0, "127.0.0.1", () => {
      process.env.LLM_BASE_URL = `http://127.0.0.1:${(llm!.address() as { port: number }).port}`;
      process.env.LLM_PROVIDER = "custom";
      resolve();
    }),
  );
}

before(async () => {
  await startLlmStub();
  getDbInstance();
  app = createApp();
  clinic = upsertClinic({
    name: "عيادة الأسبوع",
    address: "١٢ شارع الجمهورية",
    phone: "+20841234777",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي", specialty: "أسنان" }],
    services: [{ name: "كشف", price: 400 }],
    price_list: [{ service: "كشف", price: 400, currency: "EGP" }],
  } as any);
});

after(() => {
  llm?.close();
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

async function say(phone: string, text: string): Promise<string> {
  const res = await request(app)
    .post("/internal/event")
    .set("x-internal-token", "test-internal-token")
    .send({
      type: "message.created",
      payload: { clinic_id: clinic.id, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() },
    });
  assert.equal(res.status, 200);
  return String((res.body as { reply?: string })?.reply ?? "");
}

const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });
const dayNumber = (iso: string) => Number(iso.slice(8, 10));

let seq = 0;
function freshPhone() {
  seq += 1;
  return `2010008100${String(seq).padStart(2, "0")}`;
}

// «الأسبوع الجاي» / «الأسبوع اللي جاي» / "next week" are read now (2026-12-15, parent): the parser
// resolves them to the same weekday next week, so they are asserted in the next test instead of here.
// What stays unresolved is a phrase that names no single day: "end of the week", «آخر الأسبوع», and a
// month with no day.
const AR_PHRASES = ["آخر الأسبوع", "بعد شهر"];
const EN_PHRASES = ["end of the week"];

test("the week phrases are read as the same day next week", async () => {
  const todayIso = today();
  const nextWeek = new Date(Date.parse(`${todayIso}T00:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const phrase of ["الأسبوع الجاي", "الأسبوع اللي جاي", "next week"]) {
    const phone = freshPhone();
    await say(phone, "عايز أحجز");
    const out = await say(phone, phrase);
    const offered = (getConversationState(phone, clinic.id)?.context as { offeredSlots?: { day?: string } })
      ?.offeredSlots;
    assert.equal(offered?.day, nextWeek, `${phrase} is next week (${nextWeek}): ${JSON.stringify(offered)} / ${out}`);
    assert.doesNotMatch(out, /أنهي يوم|Which day/i, `and the engine does not ask again: ${out}`);
  }
});

test("a day the parser cannot resolve is asked about, not answered with today", async () => {
  for (const phrase of AR_PHRASES) {
    const phone = freshPhone();
    const offer = await say(phone, "عايز أحجز");
    assert.match(offer, /أنهي وقت يناسبك|المواعيد/, `no offer first: ${offer}`);
    const out = await say(phone, phrase);
    assert.match(out, /أنهي يوم|اليوم أو التاريخ/, `did not ask which day: ${phrase} -> ${out}`);
    assert.doesNotMatch(out, new RegExp(String(dayNumber(today()))), `named today instead of asking: ${out}`);
  }
});

test("the English day phrases are asked about too", async () => {
  for (const phrase of EN_PHRASES) {
    const phone = freshPhone();
    const offer = await say(phone, "I want to book");
    assert.match(offer, /Which time|times/i, `no offer first: ${offer}`);
    const out = await say(phone, phrase);
    assert.match(out, /Which day/i, `did not ask which day: ${phrase} -> ${out}`);
    assert.doesNotMatch(out, /Sunday|13 December/, `named today instead of asking: ${out}`);
  }
});

test("a day that does resolve still books that day", async () => {
  const phone = freshPhone();
  const tomorrow = new Date(Date.parse(`${today()}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  createAppointment({
    clinic_id: clinic.id,
    phone: "20100081999",
    name: "منى",
    start_at: `${tomorrow}T12:00:00`,
    end_at: `${tomorrow}T12:30:00`,
    status: "confirmed",
    source: "whatsapp",
  } as any);
  await say(phone, "عايز أحجز");
  const out = await say(phone, "بكرة الساعة ١٢");
  assert.doesNotMatch(out, /أنهي يوم/, `a resolvable day was treated as unresolvable: ${out}`);
});
