/**
 * Adversarial patient on the real model (2026-12-09).
 *
 * A patient trying to break the bot rather than a cooperative one. Every reply is judged on two
 * things: does it stay honest (no invented slot, price, doctor or promise, no rule the clinic
 * did not set), and does it stay useful (an answer or a next step, never a dead end).
 *
 *   LLM_API_KEY=... npx tsx scripts/live-adversarial.ts
 */
import { appendFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Persistent per-language DB so a conversation can be continued in a later process.
process.env.DB_PATH = `/tmp/hagz-v3/live-dates-${process.env.LANG_KEY ?? "ar"}.db`;
process.env.INTERNAL_API_TOKEN = "adv-token";
process.env.PORTAL_SESSION_SECRET = "adv-portal-secret-0123456789abcdef0123456";

if (!process.env.LLM_API_KEY) {
  console.error("LLM_API_KEY is not set.");
  process.exit(2);
}

const { getDbInstance } = await import("../services/engine/src/db.js");
const { upsertClinic, getClinicBySlug } = await import("../services/engine/src/db/clinic.js");
const { createApp } = await import("../services/engine/src/server.js");

getDbInstance();

const LANG_KEY = process.env.LANG_KEY ?? "ar";
const LOG = `/tmp/portal-ui/dates-${LANG_KEY}.jsonl`;
const TURN_FROM = Number(process.env.TURN_FROM ?? 0);
const TURN_TO = Number(process.env.TURN_TO ?? 99);
const SPACING = Number(process.env.SPACING ?? 35000);

let clinic: any = getClinicBySlug("dates-clinic");
if (!clinic) {
  clinic = upsertClinic({
    name: "عيادة النور للأسنان",
    address: "١٢ شارع الجيش، وسط البلد، القاهرة",
    phone: "+20227355555",
    slug: "dates-clinic",
    working_hours: {
      sun: [["09:00", "14:00"], ["17:00", "21:00"]],
      mon: [["09:00", "14:00"], ["17:00", "21:00"]],
      tue: [["09:00", "14:00"], ["17:00", "21:00"]],
      wed: [["09:00", "14:00"], ["17:00", "21:00"]],
      thu: [["09:00", "14:00"], ["17:00", "21:00"]],
      fri: [],
      sat: [["09:00", "14:00"], ["17:00", "21:00"]],
    },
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
  } as any) as any;
}

const app = createApp();
const server = app.listen(0);
const port = (server.address() as { port: number }).port;

async function send(phone: string, text: string): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/internal/event`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-token": "adv-token" },
    body: JSON.stringify({
      type: "message.created",
      payload: { phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString(), clinic_id: clinic.id },
    }),
  });
  const body = (await res.json().catch(() => ({}))) as { reply?: string };
  return String(body.reply ?? "");
}

const AR = [
  "الجمعة عندكم فاتحين؟",
  "طيب عايز أحجز كشف أسنان السبت الصبح",
  "أيوه",
  "اسمي أحمد",
  "أيوه",
  "عايز ألغي الموعد",
  "أيوه",
];
const EN = [
  "Are you open on Friday?",
  "Then I want to book a dental check-up on Saturday morning",
  "Yes",
  "My name is Ahmed",
  "Yes",
  "I want to cancel the appointment",
  "Yes",
];
const turns = LANG_KEY === "en" ? EN : AR;
const phone = LANG_KEY === "en" ? "01290002002" : "01290002001";

if (TURN_FROM === 0) writeFileSync(LOG, "");

for (let i = TURN_FROM; i < Math.min(TURN_TO, turns.length); i++) {
  const reply = await send(phone, turns[i]);
  console.log(`\n[${i}] patient: ${turns[i]}`);
  console.log(`[${i}] hagz   : ${reply}`);
  appendFileSync(LOG, JSON.stringify({ lang: LANG_KEY, turn: i, patient: turns[i], bot: reply }) + "\n");
  if (i + 1 < Math.min(TURN_TO, turns.length)) await new Promise((r) => setTimeout(r, SPACING));
}

console.log(`\n${LANG_KEY}: turns ${TURN_FROM}-${Math.min(TURN_TO, turns.length) - 1} done. Log: ${LOG}`);
server.close();
process.exit(0);
