/**
 * What the patient says when they cannot come, or will be late (2026-12-13 overnight hunt).
 *
 * «مش هقدر أجي» with the hamza, «مش جاي», "I can't make it" and "I'll be late" were none of them
 * recognised: the appointment stayed as it was, the clinic was never told, and the patient got a
 * booking question instead of an answer. A late warning is not a decline and must not be recorded as
 * one, and every one of these outcomes has to reach the front desk.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r38-"));
process.env.DB_PATH = path.join(work, "r38.db");
process.env.LLM_API_KEY = "test-key";
process.env.INTERNAL_API_TOKEN = "test-internal-token";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { upsertClinic, type Clinic } from "../src/db/clinic.js";
import { createAppointment } from "../src/db/appointment.js";
import { createRemindersForAppointment } from "../src/db/reminder.js";
import { listNotifications } from "../src/db/notification.js";
import { createApp } from "../src/server.js";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "21:00"]];
  return acc;
}, {});

let llm: Server | undefined;
let clinic: Clinic;
let reply: any = { intent: "other", confidence: 0.9, action: "reply", reply: "تحت أمرك.", slot: null };

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }));
    });
  });
  return new Promise((resolve) =>
    llm!.listen(0, "127.0.0.1", () => {
      const addr = llm!.address() as { port: number };
      process.env.LLM_BASE_URL = `http://127.0.0.1:${addr.port}`;
      process.env.LLM_PROVIDER = "custom";
      resolve();
    }),
  );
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
  return String((res.body as { reply?: string })?.reply ?? "");
}

const day = new Date(Date.now() + 24 * 3600_000).toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });

function seeded(phone: string, hour: string) {
  const appt = createAppointment({
    clinic_id: clinic.id,
    phone,
    name: "هدى",
    start_at: `${day}T${hour}:00`,
    end_at: `${day}T${hour}:20:00`,
    status: "confirmed",
    source: "whatsapp",
  } as any);
  createRemindersForAppointment(appt.id, appt.start_at, clinic, new Date(Date.now() - 60_000));
  getDbInstance().prepare("UPDATE reminder SET status = 'sent' WHERE appointment_id = ?").run(appt.id);
  return appt;
}

// A booking for tomorrow is a cancellation, not a no-show (2026-12-13): the patient is telling us
// in advance, the slot must come back, and the clinic must not be told they failed to turn up.
test("«مش هقدر أجي» before the appointment cancels it and frees the slot", async () => {
  const appt = seeded("20100030001", "09");
  const out = await say("20100030001", "مش هقدر أجي");
  assert.match(out, /ألغيت موعدك/);
  assert.doesNotMatch(out, /مجتش/);
  const row = getDbInstance().prepare("SELECT status, attendance_status FROM appointment WHERE id = ?").get(appt.id) as any;
  assert.equal(row.status, "cancelled");
  assert.ok(
    listNotifications(clinic.id, { limit: 50 }).some((n) => n.kind === "cancellation" && n.phone === "20100030001"),
    "the front desk was not told",
  );
});

test("a patient reporting a missed appointment still records a no-show", async () => {
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });
  const past = createAppointment({
    clinic_id: clinic.id,
    phone: "20100030009",
    name: "هدى",
    start_at: `${today}T00:10:00`,
    end_at: `${today}T00:30:00`,
    status: "confirmed",
    source: "whatsapp",
  } as any);
  await say("20100030009", "مش هقدر أجي");
  const row = getDbInstance().prepare("SELECT status, attendance_status FROM appointment WHERE id = ?").get(past.id) as any;
  assert.equal(row.attendance_status, "no_show", "an appointment that already passed is a no-show");
});

test("«مش جاي» keeps working", async () => {
  const appt = seeded("20100030002", "10");
  await say("20100030002", "مش جاي");
  const row = getDbInstance().prepare("SELECT status FROM appointment WHERE id = ?").get(appt.id) as any;
  assert.equal(row.status, "cancelled");
});

test('"I can\'t make it" is a decline in English too', async () => {
  const appt = seeded("20100030003", "11");
  const copy = await say("20100030003", "I can't make it");
  // "on tomorrow 4:00 PM" is not English (2026-12-13): a day takes "for ... at ...".
  assert.match(copy, /cancelled your appointment for /, `wrong English: ${copy}`);
  assert.doesNotMatch(copy, /appointment on /, `wrong preposition: ${copy}`);
  assert.match(copy, / at \d/, `the time is not introduced with "at": ${copy}`);
  const row = getDbInstance().prepare("SELECT status FROM appointment WHERE id = ?").get(appt.id) as any;
  assert.equal(row.status, "cancelled");
  assert.ok(listNotifications(clinic.id, { limit: 50 }).some((n) => n.kind === "cancellation" && n.phone === "20100030003"));
});

test("a late warning is not a decline, and the clinic is told", async () => {
  const appt = seeded("20100030004", "12");
  const out = await say("20100030004", "هتأخر عليكم شوية");
  assert.match(out, /بلغت الاستقبال/);
  const row = getDbInstance().prepare("SELECT attendance_status FROM appointment WHERE id = ?").get(appt.id) as any;
  assert.equal(row.attendance_status, "scheduled", "a late patient was recorded as not coming");
  assert.ok(
    listNotifications(clinic.id, { limit: 50 }).some((n) => n.kind === "late_notice" && n.phone === "20100030004"),
    "the front desk was not told about the late patient",
  );
});

test('"running late" in English is the same notice', async () => {
  const appt = seeded("20100030005", "13");
  await say("20100030005", "running late");
  const row = getDbInstance().prepare("SELECT attendance_status FROM appointment WHERE id = ?").get(appt.id) as any;
  assert.equal(row.attendance_status, "scheduled");
  assert.ok(listNotifications(clinic.id, { limit: 50 }).some((n) => n.kind === "late_notice" && n.phone === "20100030005"));
});

// A relative may have booked for them, so a decline on a number with no booking must still reach the
// clinic instead of the patient being told nothing happened (2026-12-13).
test("a decline on a number with no booking still reaches the clinic", async () => {
  const before = listNotifications(clinic.id, { limit: 200 }).length;
  const out = await say("20100030077", "مش هقدر أجي");
  const after = listNotifications(clinic.id, { limit: 200 });
  assert.ok(after.length > before, "the front desk was told nothing");
  assert.ok(
    after.some((n) => n.kind === "cancellation" && n.phone === "20100030077"),
    "no cancellation notice was written for a number with no booking",
  );
  assert.match(out, /بلغت العيادة/, `the patient was told nothing was passed on: ${out}`);
});
