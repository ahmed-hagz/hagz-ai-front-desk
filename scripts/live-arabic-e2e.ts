/**
 * End-to-end Arabic booking on the real model (2026-12-14).
 *
 * A patient walks in the way a real one does — greeting, request, a day, a time, a name — and the
 * script prints the transcript and then says whether an appointment row exists with the day, time
 * and name the patient gave. No WhatsApp, no stub: the engine and the provider only.
 *
 * Usage:
 *   LLM_API_KEY=... LLM_PROVIDER=groq LLM_MODEL=openai/gpt-oss-120b npx tsx scripts/live-arabic-e2e.ts
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { config } from "dotenv";

config();

const work = mkdtempSync(path.join(tmpdir(), "hagz-ar-e2e-"));
process.env.DB_PATH = path.join(work, "ar-e2e.db");
process.env.INTERNAL_API_TOKEN = process.env.INTERNAL_API_TOKEN || "ar-e2e-token";

const { getDbInstance } = await import("../services/engine/src/db.js");
const { createClinic } = await import("../services/engine/src/db/clinic.js");
const { listAppointments } = await import("../services/engine/src/db/appointment.js");
const { nowNaiveInZone } = await import("../services/engine/src/booking.js");
const { createApp } = await import("../services/engine/src/server.js");
const request = (await import("supertest")).default;

if (!process.env.LLM_API_KEY) {
  console.error("LLM_API_KEY is not set.");
  process.exit(2);
}

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "22:00"]];
  return acc;
}, {});

getDbInstance();
const app = createApp();
const clinic = createClinic({
  name: "عيادة النور",
  address: "شارع الجمهورية، الفيوم",
  phone: "+201000009900",
  slug: "ar-e2e",
  working_hours: WORKING,
  slot_minutes: 30,
  tz: "Africa/Cairo",
  doctors: [{ name: "د. سامي", specialty: "باطنة" }],
});

const tomorrow = () =>
  new Date(Date.parse(`${nowNaiveInZone("Africa/Cairo").slice(0, 10)}T00:00:00Z`) + 86_400_000)
    .toISOString()
    .slice(0, 10);

const phone = "+201000009900";
const transcript: Array<{ who: string; text: string }> = [];

async function say(text: string) {
  transcript.push({ who: "patient", text });
  const res = await request(app)
    .post("/internal/event")
    .set("x-internal-token", process.env.INTERNAL_API_TOKEN as string)
    .send({
      type: "message.created",
      payload: { clinic_id: clinic.id, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() },
    });
  const reply = String(res.body?.reply ?? "");
  transcript.push({ who: "clinic", text: reply });
  console.log(`\n👤 ${text}\n🏥 ${reply}`);
  return reply;
}

const MODEL = `${process.env.LLM_PROVIDER ?? "?"} / ${process.env.LLM_MODEL ?? "(default)"}`;
console.log(`model: ${MODEL}\nclinic: ${clinic.name}\ntomorrow: ${tomorrow()}`);

await say("السلام عليكم");
await say("عايز أحجز موعد");
await say("بكرة");
await say("الساعة 3 العصر");
await say("محمود عبد الرحمن");

const rows = listAppointments({ clinicId: clinic.id }).filter((a) => a.phone === phone);
console.log(`\n--- appointments for this patient: ${rows.length}`);
for (const r of rows) console.log(JSON.stringify({ name: r.name, start_at: r.start_at, status: r.status, doctor: r.doctor_name }));

const bookedTomorrow = rows.find((r) => r.start_at === `${tomorrow()}T15:00:00`);
const anyBooking = rows.length > 0;
console.log(
  JSON.stringify({
    model: MODEL,
    booked: anyBooking,
    booked_expected_slot: Boolean(bookedTomorrow),
    name_captured: rows[0]?.name ?? null,
    turns: transcript.filter((t) => t.who === "patient").length,
  }),
);
process.exit(0);
