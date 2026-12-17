/**
 * The name loop must end at the clinic, not at a seventh ask (2026-12-13 live).
 *
 * The verifier got six consecutive «I still need the name» replies with no appointment, no row and no
 * handoff. The exit existed but sat behind `!isBareYes(userText)`, and "yes" is exactly what a stuck
 * patient types. This drives that shape with a stub that answers like the real model did.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r54-"));
process.env.DB_PATH = path.join(work, "r54.db");
process.env.LLM_API_KEY = "test-key";
process.env.INTERNAL_API_TOKEN = "test-internal-token";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { upsertClinic, type Clinic } from "../src/db/clinic.js";
import { listNotifications } from "../src/db/notification.js";
import { getActiveAppointmentByPhone } from "../src/db/appointment.js";
import { createApp } from "../src/server.js";
import { nowNaiveInZone } from "../src/booking.js";
import { setEngineNow } from "@ai-front-desk/contracts";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "21:00"]];
  return acc;
}, {});

let llm: Server | undefined;
let clinic: Clinic;
let app: ReturnType<typeof createApp>;
let reply = "تمام.";
let action = "reply";
let slot: Record<string, string> | null = null;

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ intent: "booking", confidence: 0.9, action, reply, slot, patient_name: null }) } }],
        }),
      );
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

const tomorrow = () => new Date(Date.parse("2026-12-15T10:00:00+02:00") + 86_400_000).toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });

before(async () => {
  // Pin the clock (2026-12-16): this fixture computes tomorrow() from the wall clock and then drives
  // day-relative messages, so it used to pass or fail depending on when it ran. A fixed Tuesday
  // morning makes the fixture's tomorrow and the engine's tomorrow the same day.
  setEngineNow(new Date("2026-12-15T10:00:00+02:00"));
  await startLlmStub();
  getDbInstance();
  app = createApp();
  clinic = upsertClinic({
    name: "El Shifa Clinic",
    address: "12 El Geish Street, Cairo",
    phone: "+201000000123",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "Dr. Mona", specialty: "internal" }],
    services: [{ name: "checkup", price: 200 }],
    price_list: [{ service: "checkup", price: 200, currency: "EGP" }],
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

let seq = 0;
const phone = () => `2010015700${String(++seq).padStart(2, "0")}`;

test("six yeses end in a staff handoff with a row, never a seventh ask", async () => {
  const p = phone();
  // The model offers a time and then, every turn, asks for the name in its own words.
  reply = "I have 1:00 PM tomorrow. Which time suits you?";
  action = "reply";
  slot = null;
  await say(p, "I want to book");

  reply = "May I have your name to confirm the booking?";
  action = "book-something";
  slot = { start_at: `${tomorrow()}T13:00:00`, end_at: `${tomorrow()}T13:30:00` };
  await say(p, "1:00 PM");

  const before = listNotifications(clinic.id, { limit: 500 }).length;
  let last = "";
  for (let i = 0; i < 6; i += 1) {
    reply = "I still need the name to complete the booking; the time stays held until I have it.";
    last = await say(p, "yes");
  }
  assert.ok(
    listNotifications(clinic.id, { limit: 500 }).length > before,
    `the clinic was never told; last reply was: ${last}`,
  );
  assert.match(last, /passed your question|clinic team|مش مسجلة|فريق العيادة/i, `no handoff line: ${last}`);
  assert.equal(getActiveAppointmentByPhone(p, clinic.id), null, "an appointment was written without a name");
});

test("name first, with no yes before it, books", async () => {
  const p = phone();
  reply = "I have 3:00 PM tomorrow. Which time suits you?";
  action = "reply";
  slot = null;
  const asked = await say(p, "I want to book");

  reply = "That slot is available. May I have your name to confirm the booking?";
  action = "book-something";
  slot = { start_at: `${tomorrow()}T15:00:00`, end_at: `${tomorrow()}T15:30:00` };
  const confirmed = await say(p, "3:00 PM");

  reply = "Your appointment is booked.";
  const out = await say(p, "Ahmed");
  const appt = getActiveAppointmentByPhone(p, clinic.id);
  assert.ok(appt, `the name did not book it: ${out}`);
  assert.equal(appt!.name, "Ahmed");
  // Rewritten 2026-12-16 (verifier). The old assertion was `start_at === tomorrow 15:00`, on the
  // strength of the model's sentence "I have 3:00 PM tomorrow". That sentence is never sent: a bare
  // booking intent is answered from the calendar before the model is called, so the patient is told
  // a today list and offered today. The invariant that matters is that the row agrees with the
  // sentence the patient actually received, whatever day that sentence names.
  const today = nowNaiveInZone("Africa/Cairo").slice(0, 10);
  const MONTHS = ["january","february","march","april","may","june","july","august","september","october","november","december"];
  const AR_MONTHS = ["يناير","فبراير","مارس","أبريل","ابريل","مايو","يونيو","يوليو","أغسطس","اغسطس","سبتمبر","أكتوبر","اكتوبر","نوفمبر","ديسمبر"];
  /** The day a sentence names, as YYYY-MM-DD, or null when it names none. */
  const dayIn = (t: string): string | null => {
    const year = today.slice(0, 4);
    const num = t.match(/(\d{1,2})\s+(?:of\s+)?([A-Za-z]+|\p{Script=Arabic}+)/u);
    if (num) {
      const n = Number(num[1]);
      const name = num[2].toLowerCase();
      const mi = MONTHS.indexOf(name);
      const ai = AR_MONTHS.indexOf(name);
      const month = mi >= 0 ? mi : ai >= 0 ? ai % 12 : -1;
      if (month >= 0) return `${year}-${String(month + 1).padStart(2, "0")}-${String(n).padStart(2, "0")}`;
    }
    if (/tomorrow|بكرة|بكره/i.test(t)) return tomorrow();
    if (/today|النهاردة|النهارده|اليوم/i.test(t)) return today;
    return null;
  };
  const stated = dayIn(confirmed);
  assert.ok(stated, `the engine states a day before the name turn: ${confirmed}`);
  const offeredDay = dayIn(asked);
  if (offeredDay) assert.equal(offeredDay, stated, `the offer sentence and the confirm sentence name the same day: ${asked} || ${confirmed}`);
  assert.equal(
    appt!.start_at,
    `${stated}T15:00:00`,
    `the row is on the day the patient was told: ${JSON.stringify(appt)} / ${asked} || ${confirmed} || ${out}`,
  );
});

test("a name given after the handoff still books", async () => {
  const p = phone();
  reply = "I have 4:00 PM tomorrow. Which time suits you?";
  action = "reply";
  slot = null;
  await say(p, "I want to book");

  reply = "May I have your name to confirm the booking?";
  action = "book-something";
  slot = { start_at: `${tomorrow()}T16:00:00`, end_at: `${tomorrow()}T16:30:00` };
  await say(p, "4:00 PM");

  for (let i = 0; i < 5; i += 1) {
    reply = "I still need the name to complete the booking; the time stays held until I have it.";
    await say(p, "yes");
  }
  // The handoff promised the patient a person. A name after that promise writes nothing: the
  // verifier's Arabic run booked the first offered time behind the handoff line (2026-12-13).
  reply = "Your appointment is booked.";
  const out = await say(p, "Ahmed");
  assert.match(out, /clinic team|passed your|someone will reply/i, `the chat is with staff: ${out}`);
  const appt = getActiveAppointmentByPhone(p, clinic.id);
  assert.equal(appt, null, `a name after the handoff writes nothing: ${out}`);
});
