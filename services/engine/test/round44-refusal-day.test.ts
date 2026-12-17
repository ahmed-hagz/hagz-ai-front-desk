/**
 * A refusal must re-offer from the day the patient asked for (2026-12-13).
 *
 * The verifier's live runs: a patient was offered today's three slots, said «بكرة الساعة ٦ المغرب»,
 * and was answered «يوم الأحد 13 ديسمبر عندي ...» — today again. The day was lost in slotRefusal,
 * which only read the patient's day when the refusal reason was "wrong-day"; every other reason fell
 * back to the day of the first offer.
 *
 * This reproduces it independently of the clock fix: patient A takes tomorrow 09:30, so patient B's
 * «بكرة الساعة ٩:٣٠» is refused for a real reason (the slot is taken), and the re-offer must still
 * be tomorrow's times, not today's.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r44-"));
process.env.DB_PATH = path.join(work, "r44.db");
process.env.LLM_API_KEY = "test-key";
process.env.INTERNAL_API_TOKEN = "test-internal-token";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { upsertClinic, type Clinic } from "../src/db/clinic.js";
import { createAppointment } from "../src/db/appointment.js";
import { createApp } from "../src/server.js";
import { appointmentTime } from "../src/flows.js";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** The clinic's own clock: these tests ask what is offered for TODAY, which stops being answerable
 *  once today's last slot has started (a 23:00 run offered tomorrow, and the assertion on today's
 *  day word could not hold). */
const clinicClock = () =>
  new Date().toLocaleTimeString("en-GB", { timeZone: "Africa/Cairo", hour12: false }).slice(0, 5);
const todayIsOver = () => clinicClock() >= "23:00";
const lateSkip = () => (todayIsOver() ? "after today's last slot: the first offer is tomorrow's by design" : false);
// Open around the clock: this test asks what the engine offers for TODAY, so a clinic that closes in
// the evening made it pass in the afternoon and fail after 21:00 (2026-12-13, 23:00 run).
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["00:00", "23:59"]];
  return acc;
}, {});

let llm: Server | undefined;
let clinic: Clinic;
let app: ReturnType<typeof createApp>;

/** The model the verifier's engine saw: it proposes the slot the patient's own words name. */
function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += String(c)));
    req.on("end", () => {
      let last = "";
      try {
        const parsed = JSON.parse(body);
        last = String((parsed.messages ?? []).filter((m: any) => m.role === "user").at(-1)?.content ?? "");
      } catch {
        last = "";
      }
      const t = appointmentTime(last);
      const today = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });
      const day = new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
      const h24 = t ? (t.period === "pm" && t.hour < 12 ? t.hour + 12 : t.hour) : 0;
      const hh = String(h24).padStart(2, "0");
      const mm = String(t?.minute ?? 0).padStart(2, "0");
      const endMin = h24 * 60 + (t?.minute ?? 0) + 30;
      const eh = String(Math.floor(endMin / 60)).padStart(2, "0");
      const em = String(endMin % 60).padStart(2, "0");
      const slot = t ? { start_at: `${day}T${hh}:${mm}:00`, end_at: `${day}T${eh}:${em}:00` } : null;
      const content = JSON.stringify({
        intent: "booking",
        confidence: 0.9,
        action: slot ? "book-something" : "reply",
        patient_name: null,
        slot,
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
    name: "عيادة الرفض",
    address: "١٢ شارع الجمهورية",
    phone: "+20841234500",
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
const tomorrow = () =>
  new Date(Date.parse(`${today()}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
const dayNumber = (iso: string) => Number(iso.slice(8, 10));
const arabicDay = (iso: string) =>
  String(dayNumber(iso)).replace(/\d/g, (d) => "٠١٢٣٤٥٦٧٨٩"[Number(d)]);

test("a refusal after «بكرة» re-offers tomorrow, not today", { skip: lateSkip() }, async () => {
  // Patient A holds tomorrow 09:30, so patient B's request is refused for a real reason.
  createAppointment({
    clinic_id: clinic.id,
    phone: "20100060001",
    name: "منى",
    start_at: `${tomorrow()}T09:30:00`,
    end_at: `${tomorrow()}T10:00:00`,
    status: "confirmed",
    source: "whatsapp",
  } as any);

  const phone = "20100060002";
  const offer = await say(phone, "عايز أحجز");
  // The day is derived, not written down: a hard-coded «الأحد|13» made this test pass on 13 December
  // and fail on the 14th, which is a test reading the calendar rather than the engine (2026-12-14).
  assert.ok(
    offer.includes(arabicDay(today())) || offer.includes(String(dayNumber(today()))),
    `the first offer is today's: ${offer}`,
  );
  const out = await say(phone, "بكرة الساعة ٩:٣٠");
  assert.doesNotMatch(out, new RegExp(`${arabicDay(today())}|${dayNumber(today())}`), `the re-offer fell back to today: ${out}`);
  assert.ok(
    out.includes(String(dayNumber(tomorrow()))) || out.includes(arabicDay(tomorrow())) || /الاثنين/.test(out),
    `the re-offer does not name tomorrow: ${out}`,
  );
});

test("the same in English: a refusal after tomorrow re-offers tomorrow", { skip: lateSkip() }, async () => {
  createAppointment({
    clinic_id: clinic.id,
    phone: "20100060003",
    name: "Sara",
    start_at: `${tomorrow()}T11:30:00`,
    end_at: `${tomorrow()}T12:00:00`,
    status: "confirmed",
    source: "whatsapp",
  } as any);

  const phone = "20100060004";
  const offer = await say(phone, "I want to book");
  // Derived from today, not written down: «Sunday|13 December» was true on 13 December and false on
  // the 14th (2026-12-14). Time of day is not the point here; the day is.
  const todayEnglish = new Date(`${today()}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", timeZone: "UTC" });
  assert.ok(
    offer.includes(todayEnglish) || offer.includes(`${dayNumber(today())} December`),
    `the first offer is today's: ${offer}`,
  );
  const out = await say(phone, "tomorrow at 11.30");
  assert.ok(!out.includes(todayEnglish), `the re-offer fell back to today: ${out}`);
  assert.ok(
    out.includes(String(dayNumber(tomorrow()))) || /Monday/.test(out),
    `the re-offer does not name tomorrow: ${out}`,
  );
});
