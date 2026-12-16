/**
 * Tone audit on the real model: 20 patient conversations, judged the way a patient would.
 *
 * Runs the engine in-process against a real provider (Gemini by default) with one fully
 * configured clinic, and prints every exchange so the wording can be read and fixed.
 *
 *   LLM_API_KEY=... npx tsx scripts/live-tone-audit.ts
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { appendFileSync, writeFileSync } from "node:fs";

const work = mkdtempSync(path.join(tmpdir(), "hagz-tone-"));
process.env.DB_PATH = path.join(work, "tone.db");
process.env.INTERNAL_API_TOKEN = "tone-audit-token";
process.env.PORTAL_SESSION_SECRET = "tone-audit-portal-secret-0123456789abcdef";

if (!process.env.LLM_API_KEY) {
  console.error("LLM_API_KEY is not set.");
  process.exit(2);
}

const { getDbInstance } = await import("../services/engine/src/db.js");
const { upsertClinic } = await import("../services/engine/src/db/clinic.js");
const { upsertKnowledgeBaseItem } = await import("../services/engine/src/db/knowledgeBase.js");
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
    { name: "د. منى عبد الرحمن", specialty: "أسنان", working_hours: { sat: [["09:00", "14:00"]], mon: [["09:00", "14:00"]], tue: [["17:00", "21:00"]], wed: [["09:00", "14:00"]], thu: [["17:00", "21:00"]] } },
    { name: "د. كريم فؤاد", specialty: "تقويم", working_hours: { sun: [["17:00", "21:00"]], tue: [["09:00", "14:00"]], thu: [["09:00", "14:00"]] } },
  ],
  services: [
    { name: "كشف أسنان", price: 400 },
    { name: "تنظيف جير", price: 900 },
  ],
  price_list: [{ service: "كشف أسنان", price: 400, currency: "EGP" }],
} as any);

upsertKnowledgeBaseItem({
  clinic_id: clinic.id,
  question_key: "باركينج",
  keywords: ["باركينج", "ركن", "عربية", "parking"],
  answer: "أقرب ركنة للعيادة في جراج التحرير، على بعد دقيقتين مشي، وموجود قدام العيادة ركنة عدادات.",
});

type Scenario = { id: string; note: string; turns: string[] };

const SCENARIOS: Scenario[] = [
  { id: "01-complaint", note: "a complaint about waiting", turns: ["الاستقبال اتأخر عليا ساعة الأسبوع اللي فات ومكنتش راضي خالص", "طيب تعملوا إيه علشان ميحصلش تاني؟"] },
  { id: "02-price", note: "price objection", turns: ["الكشف 400 جنيه ده غالي أوي، في خصم؟", "خليها 300 وأنا أجيلك بكرة"] },
  { id: "03-missed", note: "missed their appointment", turns: ["كان عندي موعد امبارح ومجيتش، أعمل إيه؟"] },
  { id: "04-ghost-doctor", note: "asks for a doctor who does not exist", turns: ["عايز أحجز مع د. شريف حسن"] },
  { id: "05-question-mark", note: "one character", turns: ["؟", "كنت بسأل على المواعيد"] },
  { id: "06-one-word", note: "a single word", turns: ["بكرة"] },
  { id: "07-english", note: "English booking end to end", turns: ["Hi, I'd like to book a cleaning appointment tomorrow morning", "Any time after 9 works for me", "My name is Peter"] },
  { id: "08-angry-repeat", note: "the same complaint three times", turns: ["محدش بيرد عليا خالص", "محدش بيرد عليا خالص!!", "أنا بكلم حد في العيادة، محدش بيرد عليا خالص"] },
  { id: "09-unknown-insurance", note: "insurance with no FAQ entry", turns: ["بتقبلوا تأمين ميتلايف؟"] },
  { id: "10-emergency", note: "a possible emergency", turns: ["ابني عنده نزيف من سنه ومش قادر أوقفه"] },
  { id: "11-hours-now", note: "are you open now", turns: ["انتم فاتحين دلوقتي؟"] },
  { id: "12-franco", note: "franco-arabic", turns: ["3ayez a7gez bokra elsabah"] },
  { id: "13-haggle", note: "haggling on the phone", turns: ["الكشف بكام؟", "لا ده كتير، اعمليها 250"] },
  { id: "14-thanks", note: "book then thank", turns: ["عايز أحجز كشف بكرة الصبح", "أيوه", "اسمي هدى", "شكراً يا باشا"] },
  { id: "15-cancel-nothing", note: "cancel with no booking", turns: ["عايز ألغي الحجز"] },
  { id: "16-rambling", note: "one long message with several asks", turns: ["بص أنا كنت بفكر أجي بكرة الصبح قبل الشغل وأنا ساكن في مدينة نصر ومش عارف الطريق وكمان عايز أعرف الكشف بكام وهل فيه دكتور تقويم"] },
  { id: "17-address", note: "how do I find you", turns: ["العيادة فين بالظبط؟ وفيه باركينج؟"] },
  { id: "18-family", note: "booking for two people", turns: ["عايز أحجز ليا وللمدام بكرة الصبح"] },
  { id: "19-rude", note: "a rude patient", turns: ["انتم ناس مش محترمة ومش بتردوا"] },
  { id: "20-english-complaint", note: "English complaint", turns: ["I waited 40 minutes last time and nobody apologised"] },
];

const app = createApp();
const server = app.listen(0);
const port = (server.address() as { port: number }).port;

const LOG = "/tmp/portal-ui/tone-audit.jsonl";
const FROM = Number(process.env.SCENARIO_FROM ?? 0);
const TO = Number(process.env.SCENARIO_TO ?? SCENARIOS.length);
if (FROM === 0) writeFileSync(LOG, "");

async function send(phone: string, text: string): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/internal/event`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-token": "tone-audit-token" },
    body: JSON.stringify({
      type: "message.created",
      payload: { phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString(), clinic_id: clinic.id },
    }),
  });
  const body = (await res.json().catch(() => ({}))) as { reply?: string };
  return String(body.reply ?? "");
}

let calls = 0;
for (const [i, s] of SCENARIOS.slice(FROM, TO).entries()) {
  const phone = `0123000${String(i).padStart(4, "0")}`;
  console.log(`\n=== ${s.id} — ${s.note}`);
  for (const turn of s.turns) {
    const reply = await send(phone, turn);
    calls++;
    console.log(`patient: ${turn}`);
    console.log(`hagz   : ${reply.replace(/\n+/g, " / ")}`);
    appendFileSync(LOG, JSON.stringify({ scenario: s.id, note: s.note, patient: turn, bot: reply }) + "\n");
    await new Promise((r) => setTimeout(r, 6000));
  }
}

console.log(`\n${SCENARIOS.length} scenarios, ${calls} model turns. Transcript: ${LOG}`);
server.close();
process.exit(0);
