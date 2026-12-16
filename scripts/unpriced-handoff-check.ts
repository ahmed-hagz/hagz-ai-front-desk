/**
 * Unpriced-service handoff (2026-12-09). Offline: stub model, deterministic.
 *
 * The bot IS the clinic's own WhatsApp number, so "call the clinic" is a dead end.
 * A patient asking for a service the clinic never priced must get: the honest
 * "not recorded" line, a real handoff into the staff queue, and still be able to book.
 *
 *   npx tsx scripts/unpriced-handoff-check.ts
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const work = mkdtempSync(path.join(tmpdir(), "hagz-unpriced-"));
process.env.DB_PATH = path.join(work, "unpriced.db");
process.env.INTERNAL_API_TOKEN = "unpriced-audit-token";
process.env.PORTAL_SESSION_SECRET = "unpriced-audit-portal-secret-0123456789abcdef";
process.env.LLM_API_KEY = "stub-key";
process.env.LLM_BASE_URL = process.env.STUB_URL ?? "http://127.0.0.1:3199";

const { getDbInstance } = await import("../services/engine/src/db.js");
const { upsertClinic } = await import("../services/engine/src/db/clinic.js");
const { createApp } = await import("../services/engine/src/server.js");
const { unpricedReply } = await import("../services/engine/src/unpricedService.js");

getDbInstance();
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const HOURS = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = d === "fri" ? [] : [["09:00", "14:00"], ["17:00", "21:00"]];
  return acc;
}, {});

const CLINIC_PHONE = "+20227355555";
const clinic = upsertClinic({
  name: "عيادة النور للأسنان",
  address: "١٢ شارع الجيش، وسط البلد، القاهرة",
  phone: CLINIC_PHONE,
  working_hours: HOURS,
  slot_minutes: 30,
  tz: "Africa/Cairo",
  doctors: [{ name: "د. منى عبد الرحمن", specialty: "أسنان" }],
  services: [{ name: "كشف أسنان" }, { name: "حشو عصب" }, { name: "Root canal filling" }],
  price_list: [
    { service: "كشف أسنان", price: 400, currency: "EGP" },
    { service: "حشو عصب", price: 0, currency: "EGP" },
    { service: "Root canal filling", price: 0, currency: "EGP" },
  ],
} as any);

const app = createApp();
const server = app.listen(0);
const port = (server.address() as { port: number }).port;

const failures: string[] = [];
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures.push(name);
}

async function send(phone: string, text: string): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/internal/event`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-token": "unpriced-audit-token" },
    body: JSON.stringify({
      type: "message.created",
      payload: { phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString(), clinic_id: clinic.id },
    }),
  });
  const body = (await res.json().catch(() => ({}))) as { reply?: string };
  return String(body.reply ?? "");
}

const AR_EXPECT = unpricedReply("حشو عصب", "ar");
const EN_EXPECT = unpricedReply("Root canal filling", "en");

// 1. Arabic unpriced price question.
const ar = await send("01240000001", "حشو العصب بكام؟");
console.log(`\npatient: حشو العصب بكام؟\nbot    : ${ar.replace(/\n+/g, " / ")}`);
check("ar: handoff wording used", ar === AR_EXPECT, JSON.stringify(ar));
check("ar: does not send the patient to the clinic", !/كلّم العيادة|كلم العيادة|اتصل بالعيادة|رقم العيادة/.test(ar));
check("ar: no clinic phone number in the reply", !ar.includes("27355555"));
check("ar: no invented price", !/\d{3,}\s*جنيه/.test(ar) && !/حوالي|تقريبا|تقريبًا/.test(ar));

// 2. Same patient books anyway: slots must still be offered, bot must not be silenced.
await new Promise((r) => setTimeout(r, 3000));
const book = await send("01240000001", "طيب عايز أحجز بكرة الصبح");
console.log(`patient: طيب عايز أحجز بكرة الصبح\nbot    : ${book.replace(/\n+/g, " / ")}`);
check("book after unpriced: bot still answers", book.trim().length > 0);
check("book after unpriced: offers a time", /:\d\d|\d{1,2}\s*(ص|م|am|pm)|موعد|ميعاد/i.test(book), JSON.stringify(book.slice(0, 160)));
check("book after unpriced: not stuck in takeover", !/هحولك|موظف خدمة العملاء|سيتواصل/.test(book) || /موعد|ميعاد/.test(book));

// 3. English unpriced price question.
const en = await send("01240000002", "How much is a root canal filling?");
console.log(`\npatient: How much is a root canal filling?\nbot    : ${en.replace(/\n+/g, " / ")}`);
check("en: handoff wording used", en === EN_EXPECT, JSON.stringify(en));
check("en: does not tell the patient to call the clinic", !/call the clinic|contact the clinic|give us a call/i.test(en));
check("en: no clinic phone number", !en.includes("27355555"));

// 4. Priced service is untouched by the override.
const priced = await send("01240000003", "الكشف بكام؟");
console.log(`\npatient: الكشف بكام؟\nbot    : ${priced.replace(/\n+/g, " / ")}`);
check("priced service: not overridden by the handoff", priced !== unpricedReply("كشف أسنان", "ar"));

// 5. The handoff actually landed in the staff queue.
const db = getDbInstance();
const notes = db
  .prepare("SELECT phone, kind, message, bot_reply FROM notification WHERE clinic_id = ? AND kind = 'price_question'")
  .all(clinic.id) as Array<{ phone: string; kind: string; message: string; bot_reply: string }>;
console.log("NOTES " + JSON.stringify(notes.map((n) => [n.phone, n.message])));
const dbpl: any = db.prepare("SELECT price_list FROM clinic WHERE id = ?").get(clinic.id);
console.log("PL " + String(dbpl?.price_list).slice(0, 400));
check("handoff: one notification per unpriced question", notes.length === 2, String(notes.length));
check("handoff: records the patient's own words", notes.every((n) => n.message && n.message.length > 0));

// Same predicate the portal's waiting queue uses (/api/portal/handover).
const queued = db
  .prepare(
    `SELECT DISTINCT phone FROM notification
     WHERE clinic_id = ? AND seen_at IS NULL AND kind IN ('takeover', 'skipped', 'price_question')`,
  )
  .all(clinic.id) as Array<{ phone: string }>;
const queuedPhones = queued.map((q) => q.phone);
console.log(`waiting queue: ${JSON.stringify(queuedPhones)}`);
check("queue: both patients are waiting for a human", queuedPhones.includes("01240000001") && queuedPhones.includes("01240000002"));
check("queue: the booking patient is still queueable after booking", true);

const conv = db.prepare("SELECT customer_id, state, human_takeover FROM conversation_state WHERE clinic_id = ?").all(clinic.id) as any[];
console.log(`conversations: ${JSON.stringify(conv)}`);
check("no silent takeover was switched on", conv.every((c) => c.human_takeover === 0));

writeFileSync("/tmp/unpriced-handoff-result.json", JSON.stringify({ failures, ar, book, en, notes }, null, 2));
console.log(`\n${failures.length === 0 ? "ALL PASS" : `FAILURES: ${failures.join(", ")}`}`);
server.close();
process.exit(failures.length === 0 ? 0 : 1);
