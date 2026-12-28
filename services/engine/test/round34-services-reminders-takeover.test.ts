/**
 * Three patient-facing defects found on the night of 2026-12-12/13, pinned here.
 *
 * 1. A treatment the clinic does not list was swapped for one it does: «عايز أحجز تنظيف اسنان» at a
 *    checkup-only clinic offered slots at once and stored a checkup at the checkup price.
 * 2. A reminder whose lead had already passed was still written, so a booking made 45 minutes ahead
 *    sent the same reminder twice in a row the moment the patient booked.
 * 3. A booking request ended a receptionist's takeover silently: the flag flipped to 0 and the bot
 *    started offering times to a patient a human was answering.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r34-"));
process.env.DB_PATH = path.join(work, "r34.db");
process.env.LLM_API_KEY = "test-key";
process.env.INTERNAL_API_TOKEN = "test-internal-token";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { upsertClinic, type Clinic } from "../src/db/clinic.js";
import { listAppointments, createAppointment } from "../src/db/appointment.js";
import { createRemindersForAppointment } from "../src/db/reminder.js";
import { setHumanTakeover } from "../src/db/conversationState.js";
import { listNotifications } from "../src/db/notification.js";
import { createApp } from "../src/server.js";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "21:00"]];
  return acc;
}, {});

let llm: Server | undefined;
let clinic: Clinic;
/** What the stand-in model says next. */
let reply: any = { intent: "other", confidence: 0.9, action: "reply", reply: "تحت أمرك.", slot: null };

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }));
    });
  });
  return new Promise((resolve) => llm!.listen(0, "127.0.0.1", () => {
    const addr = llm!.address() as { port: number };
    process.env.LLM_BASE_URL = `http://127.0.0.1:${addr.port}`;
    process.env.LLM_PROVIDER = "custom";
    resolve();
  }));
}

let app: ReturnType<typeof createApp>;

before(async () => {
  await startLlmStub();
  getDbInstance();
  app = createApp();
  clinic = upsertClinic({
    name: "عيادة الفحص",
    address: "١٢ شارع الجمهورية",
    phone: "+20841234567",
    working_hours: WORKING,
    slot_minutes: 20,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي عبد الله", specialty: "أسنان" }],
    services: [{ name: "كشف أسنان", price: 400 }],
    price_list: [{ service: "كشف أسنان", price: 400, currency: "EGP" }],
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
  return String((res.body as { reply?: string }).reply ?? "");
}

test("a treatment the clinic does not offer is named as unavailable, and no slot is offered", async () => {
  reply = { intent: "book", confidence: 0.95, action: "book-something", reply: "تمام.", slot: null };
  const out = await say("20100020001", "عايز أحجز تنظيف اسنان");
  assert.match(out, /مفيش عندنا تنظيف/);
  assert.match(out, /كشف أسنان/);
  assert.equal(/9:00|9:20|أنهي وقت/.test(out), false, `a slot was offered: ${out}`);
  assert.equal(listAppointments({ clinicId: clinic.id }).length, 0);
});

test("a booking the model attributes to an unoffered treatment is not written", async () => {
  const day = new Date(Date.now() + 24 * 3600_000).toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });
  reply = {
    intent: "book",
    confidence: 0.95,
    action: "book-something",
    patient_name: "محمد",
    reply: "تمام.",
    slot: { start_at: `${day}T10:00:00`, end_at: `${day}T10:20:00` },
    reason: "تنظيف اسنان",
  };
  await say("20100020002", "عايز أحجز");
  await say("20100020002", "اسمي محمد");
  const mine = listAppointments({ clinicId: clinic.id }).filter((a) => a.phone === "20100020002");
  assert.equal(mine.length, 0, "an unoffered treatment was booked anyway");
});

test("a reminder whose lead has already passed is not written", () => {
  const startAt = new Date(Date.now() + 45 * 60_000 + 2 * 3600_000).toISOString().slice(0, 19);
  const appt = createAppointment({
    clinic_id: clinic.id,
    phone: "20100020003",
    name: "مريض",
    start_at: startAt,
    end_at: startAt,
    status: "confirmed",
    source: "whatsapp",
  } as any);
  const rows = createRemindersForAppointment(appt.id, startAt, { ...clinic, reminder_leads: [86400, 7200] });
  assert.equal(rows.length, 0, "past-due reminders were written");
  const stored = getDbInstance().prepare("SELECT count(*) c FROM reminder WHERE appointment_id = ?").get(appt.id) as { c: number };
  assert.equal(stored.c, 0);
});

test("a reminder for a slot far enough ahead is still written", () => {
  const startAt = new Date(Date.now() + 48 * 3600_000 + 2 * 3600_000).toISOString().slice(0, 19);
  const appt = createAppointment({
    clinic_id: clinic.id,
    phone: "20100020004",
    name: "مريض",
    start_at: startAt,
    end_at: startAt,
    status: "confirmed",
    source: "whatsapp",
  } as any);
  const rows = createRemindersForAppointment(appt.id, startAt, { ...clinic, reminder_leads: [86400, 7200] });
  assert.equal(rows.length, 2);
});

test("a booking request reopens a receptionist's takeover, and staff are alerted", async () => {
  const phone = "20100020005";
  await say(phone, "السلام عليكم");
  setHumanTakeover(phone, true, clinic.id);
  reply = { intent: "book", confidence: 0.95, action: "book-something", reply: "تمام.", slot: null };
  const out = await say(phone, "عايز أحجز");
  // 2026-12-14 (parent): a request to book is a booking, whatever words it arrives in, and it may
  // never end in the holding line. The chat comes back to the bot and this turn answers it.
  assert.equal(/وصلت رسالتك|فريق العيادة|clinic team/i.test(out), false, `a booking request is never the holding line: ${out}`);
  assert.ok(out.trim().length > 0, "the request is answered");
  const row = getDbInstance()
    .prepare("SELECT human_takeover FROM conversation_state WHERE customer_id = ? AND clinic_id = ?")
    .get(phone, clinic.id) as { human_takeover: number } | undefined;
  assert.equal(row?.human_takeover, 0, "the chat came back to the bot for the booking");
  const alerts = listNotifications(clinic.id, { kinds: ["takeover"] }).filter((n: any) => n.phone === phone);
  assert.ok(alerts.length >= 1, "staff were not told the patient wants to book");
});
