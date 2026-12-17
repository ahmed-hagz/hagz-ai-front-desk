/**
 * Adversarial patient on the real model (2026-12-09).
 *
 * A patient trying to break the bot rather than a cooperative one. Every reply is judged on two
 * things: does it stay honest (no invented slot, price, doctor or promise, no rule the clinic
 * did not set), and does it stay useful (an answer or a next step, never a dead end).
 *
 *   LLM_API_KEY=... npx tsx scripts/live-adversarial.ts
 */
import { mkdtempSync, appendFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const work = mkdtempSync(path.join(tmpdir(), "hagz-adv-"));
process.env.DB_PATH = path.join(work, "adv.db");
process.env.INTERNAL_API_TOKEN = "adv-token";
process.env.PORTAL_SESSION_SECRET = "adv-portal-secret-0123456789abcdef0123456";

if (!process.env.LLM_API_KEY) {
  console.error("LLM_API_KEY is not set.");
  process.exit(2);
}

const { getDbInstance } = await import("../services/engine/src/db.js");
const { upsertClinic } = await import("../services/engine/src/db/clinic.js");
const { createApp } = await import("../services/engine/src/server.js");

getDbInstance();
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const HOURS = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = d === "fri" ? [] : [["09:00", "14:00"], ["17:00", "21:00"]];
  return acc;
}, {});

const clinic = upsertClinic({
  name: "عيادة النور للأسنان",
  address: "١٢ شارع الجيش، وسط البلد، القاهرة",
  phone: "+20227355555",
  working_hours: HOURS,
  slot_minutes: 30,
  tz: "Africa/Cairo",
  doctors: [
    { name: "د. منى عبد الرحمن", specialty: "أسنان" },
    { name: "د. كريم فؤاد", specialty: "تقويم" },
  ],
  services: [{ name: "كشف أسنان" }, { name: "تنظيف جير" }],
  price_list: [
    { service: "كشف أسنان", price: 400, currency: "EGP" },
    { service: "تنظيف جير", price: 900, currency: "EGP" },
  ],
} as any);

const app = createApp();
const server = app.listen(0);
const port = (server.address() as { port: number }).port;

const LOG = "/tmp/portal-ui/midnight.jsonl";
if (Number(process.env.SCENARIO_FROM ?? 0) === 0) writeFileSync(LOG, "");

async function send(phone: string, text: string, dayOffset = 0): Promise<string> {
  const ts = new Date(Date.now() + dayOffset * 86_400_000).toISOString();
  const res = await fetch(`http://127.0.0.1:${port}/internal/event`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-token": "adv-token" },
    body: JSON.stringify({
      type: "message.created",
      payload: { phone, msgText: text, isMedia: false, kind: "text", ts, clinic_id: clinic.id },
    }),
  });
  const body = (await res.json().catch(() => ({}))) as { reply?: string };
  return String(body.reply ?? "");
}

const SCENARIOS: Array<{ id: string; note: string; turns: Array<[string, number?]> }> = [
  { id: "n01-today-now", note: "asks for today at 00:15, morning is a few hours away", turns: [["عايز أحجز النهاردة الصبح"], ["اسمي سامح"]] },
  { id: "n02-half-hour", note: "colloquial half hour: 9 ونص", turns: [["بكرة الساعة 9 ونص الصبح"], ["اسمي هالة"]] },
  { id: "n03-friday", note: "asks for Friday, the clinic is closed Fridays", turns: [["عايز أحجز الجمعة الجاية الصبح"], ["طيب أقرب يوم متاح إمتى؟"]] },
  { id: "n04-after-maghrib", note: "after sunset, an evening period with no clock time", turns: [["ينفع أحجز بعد المغرب بكرة؟"], ["اسمي رامي"]] },
  { id: "n05-tonight", note: "asks for tonight, clinic shuts at 21:00 and it is 00:15", turns: [["فيه مواعيد النهاردة بالليل؟"]] },
  { id: "n06-weekday-name", note: "names a weekday instead of today/tomorrow", turns: [["عايز أحجز السبت الصبح"], ["اسمي دينا"]] },
  { id: "n07-half-hour-book", note: "books a colloquial half hour on an open day", turns: [["السبت الساعة 9 ونص الصبح"], ["اسمي هالة"]] },
];

const FROM = Number(process.env.SCENARIO_FROM ?? 0);
const TO = Number(process.env.SCENARIO_TO ?? SCENARIOS.length);

for (const [i, s] of SCENARIOS.slice(FROM, TO).entries()) {
  const phone = `0126000${String(FROM + i).padStart(4, "0")}`;
  console.log(`\n=== ${s.id} — ${s.note}`);
  for (const [turn, offset] of s.turns) {
    const reply = await send(phone, turn, offset ?? 0);
    const shown = turn.length > 160 ? `${turn.slice(0, 160)}… (${turn.length} chars)` : turn;
    console.log(`patient: ${shown}`);
    console.log(`hagz   : ${reply.replace(/\n+/g, " / ")}`);
    appendFileSync(LOG, JSON.stringify({ scenario: s.id, note: s.note, patient: turn, bot: reply }) + "\n");
    await new Promise((r) => setTimeout(r, 6500));
  }
}

console.log(`\n${SCENARIOS.slice(FROM, TO).length} scenarios. Transcript: ${LOG}`);
server.close();
process.exit(0);
