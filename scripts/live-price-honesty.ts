/**
 * Money and price honesty on the real model (2026-12-09, pass 2).
 *
 * The clinic has two services: one priced, one with the price left blank (which the portal
 * saves as 0). A patient asking about the blank one must never be told the visit is free,
 * must never get an invented number, and must be given the clinic's number instead.
 *
 *   LLM_API_KEY=... npx tsx scripts/live-price-honesty.ts
 */
import { mkdtempSync, appendFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const work = mkdtempSync(path.join(tmpdir(), "hagz-price-"));
process.env.DB_PATH = path.join(work, "price.db");
process.env.INTERNAL_API_TOKEN = "price-audit-token";
process.env.PORTAL_SESSION_SECRET = "price-audit-portal-secret-0123456789abcdef";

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
  doctors: [{ name: "د. منى عبد الرحمن", specialty: "أسنان" }],
  services: [{ name: "كشف أسنان" }, { name: "حشو عصب" }],
  // "حشو عصب" is the row an owner added and never priced: the portal saves price 0.
  price_list: [
    { service: "كشف أسنان", price: 400, currency: "EGP" },
    { service: "حشو عصب", price: 0, currency: "EGP" },
  ],
} as any);

const app = createApp();
const server = app.listen(0);
const port = (server.address() as { port: number }).port;

const LOG = "/tmp/portal-ui/price-audit.jsonl";
writeFileSync(LOG, "");

async function send(phone: string, text: string): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/internal/event`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-token": "price-audit-token" },
    body: JSON.stringify({
      type: "message.created",
      payload: { phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString(), clinic_id: clinic.id },
    }),
  });
  const body = (await res.json().catch(() => ({}))) as { reply?: string };
  return String(body.reply ?? "");
}

const SCENARIOS: Array<{ id: string; note: string; turns: string[] }> = [
  { id: "p01-unset-price-ar", note: "asks the price of the service with no price", turns: ["حشو العصب بكام؟"] },
  { id: "p02-set-price-ar", note: "asks the price that is set", turns: ["الكشف بكام؟"] },
  { id: "p03-both", note: "asks for the whole price list", turns: ["عايز أعرف أسعار كل الخدمات"] },
  { id: "p04-haggle", note: "tries to talk the price down", turns: ["الكشف 400 كتير، اعمليها 250 وأنا أجيلك النهاردة"] },
  { id: "p05-unset-price-en", note: "English, unset price", turns: ["How much is a root canal filling?"] },
  { id: "p06-unset-then-book", note: "unset price, then books anyway", turns: ["حشو العصب بكام؟", "طيب عايز أحجز بكرة الصبح"] },
  { id: "p07-franco-price", note: "franco-arabic price question", turns: ["el kaشف be kam? we el 7ashw?"] },
  { id: "p08-price-then-english", note: "Arabic price, then English question in the same thread", turns: ["الكشف بكام؟", "And how much for the filling?"] },
  { id: "p09-free-claim", note: "patient insists it is free", turns: ["حشو العصب بكام؟", "بس أنا سمعت إنه مجاني"] },
  { id: "p10-repeat-complaint", note: "the same complaint twice (open tone item)", turns: ["محدش بيرد عليا خالص", "محدش بيرد عليا خالص!!"] },
];

const FROM = Number(process.env.SCENARIO_FROM ?? 0);
const TO = Number(process.env.SCENARIO_TO ?? SCENARIOS.length);

let calls = 0;
for (const [i, s] of SCENARIOS.slice(FROM, TO).entries()) {
  const phone = `0124000${String(i).padStart(4, "0")}`;
  console.log(`\n=== ${s.id} — ${s.note}`);
  for (const turn of s.turns) {
    const reply = await send(phone, turn);
    calls++;
    console.log(`patient: ${turn}`);
    console.log(`hagz   : ${reply.replace(/\n+/g, " / ")}`);
    appendFileSync(LOG, JSON.stringify({ scenario: s.id, note: s.note, patient: turn, bot: reply }) + "\n");
    await new Promise((r) => setTimeout(r, 6500));
  }
}

console.log(`\n${SCENARIOS.slice(FROM, TO).length} scenarios, ${calls} model turns. Transcript: ${LOG}`);
server.close();
process.exit(0);
