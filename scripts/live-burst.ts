/**
 * Busy-morning burst on the real model (2026-12-09).
 *
 * The question this answers: can one clinic survive a burst — three patients typing at once,
 * sustained — or does a turn degrade into the apology message?
 *
 * It runs the real engine in-process against the real provider, three patients concurrently, each
 * following a booking conversation (price, slots, pick a time, give a name, confirm), and measures
 * what actually came back: replies, apology messages, provider 429s, and latency.
 *
 *   LLM_API_KEY=... BURST_MINUTES=2 npx tsx scripts/live-burst.ts
 *
 * Runs are additive: each one appends a line to /tmp/burst/summary.jsonl so several short runs can
 * stand in for one long one, which is all the 120s command window allows.
 */
import { mkdtempSync, appendFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const work = mkdtempSync(path.join(tmpdir(), "hagz-burst-"));
process.env.DB_PATH = process.env.BURST_DB ?? path.join(work, "burst.db");
process.env.INTERNAL_API_TOKEN = "burst-token";
process.env.PORTAL_SESSION_SECRET = "burst-portal-secret-0123456789abcdef";

if (!process.env.LLM_API_KEY) {
  console.error("LLM_API_KEY is not set.");
  process.exit(2);
}

const MINUTES = Number(process.env.BURST_MINUTES ?? 2);
const PATIENTS = Number(process.env.BURST_PATIENTS ?? 3);
const THINK_MS = Number(process.env.BURST_THINK_MS ?? 12000);

// Count what the provider actually answered, before anything else touches fetch.
const realFetch = globalThis.fetch;
let llmRequests = 0;
let llm429 = 0;
let llm5xx = 0;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(typeof input === "string" ? input : (input?.url ?? ""));
  if (url.includes("api.groq.com")) {
    llmRequests += 1;
    const res = await realFetch(input, init);
    if (res.status === 429) llm429 += 1;
    if (res.status >= 500) llm5xx += 1;
    return res;
  }
  return realFetch(input, init);
}) as typeof fetch;

const { getDbInstance } = await import("../services/engine/src/db.js");
const { upsertClinic } = await import("../services/engine/src/db/clinic.js");
const { createApp } = await import("../services/engine/src/server.js");

getDbInstance();
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const HOURS = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = d === "fri" ? [] : [["09:00", "21:00"]];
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
    { name: "د. كريم فؤاد", specialty: "أسنان" },
  ],
  services: [{ name: "كشف أسنان" }, { name: "تنظيف جير" }],
  price_list: [
    { service: "كشف أسنان", price: 400, currency: "EGP" },
    { service: "تنظيف جير", price: 700, currency: "EGP" },
  ],
} as any);

const app = createApp();
const server = app.listen(0);
const port = (server.address() as { port: number }).port;

const APOLOGY = /تعطل لحظي|معلش|حصلت مشكلة|try again|technical/i;
const SCRIPT = [
  "السلام عليكم",
  "عايز أعرف سعر الكشف",
  "طيب بكرة الصبح عندكم مواعيد؟",
  "تمام عايز أحجز بكرة الصبح",
  "اسمي محمد",
  "ينفع تأكدلي الحجز؟",
  "شكراً",
];

interface Turn {
  at: number;
  patient: number;
  text: string;
  reply: string;
  ms: number;
  apology: boolean;
}
const turns: Turn[] = [];

async function send(phone: string, text: string): Promise<string> {
  const res = await realFetch(`http://127.0.0.1:${port}/internal/event`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-token": "burst-token" },
    body: JSON.stringify({
      type: "message.created",
      payload: {
        phone,
        msgText: text,
        isMedia: false,
        kind: "text",
        ts: new Date().toISOString(),
        clinic_id: clinic.id,
      },
    }),
  });
  const body = (await res.json().catch(() => ({}))) as { reply?: string };
  return String(body.reply ?? "");
}

const deadline = Date.now() + MINUTES * 60_000;

async function patient(n: number): Promise<void> {
  const phone = `0125555${String(n).padStart(4, "0")}`;
  let i = 0;
  while (Date.now() < deadline) {
    const text = SCRIPT[i % SCRIPT.length];
    i += 1;
    const started = Date.now();
    let reply = "";
    try {
      reply = await send(phone, text);
    } catch (err) {
      reply = `__error__ ${(err as Error).message}`;
    }
    turns.push({
      at: Date.now(),
      patient: n,
      text,
      reply,
      ms: Date.now() - started,
      apology: APOLOGY.test(reply),
    });
    // A patient waits between messages; jitter so the three do not march in lockstep.
    const wait = THINK_MS * (0.7 + Math.random() * 0.6);
    await new Promise((r) => setTimeout(r, Math.min(wait, Math.max(0, deadline - Date.now()))));
  }
}

let reported = false;
function report(): void {
  if (reported) return;
  reported = true;
  const latencies = turns.map((t) => t.ms).sort((a, b) => a - b);
  const pct = (p: number) =>
    latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))] ?? 0;
  const apologies = turns.filter((t) => t.apology);
  const errors = turns.filter((t) => t.reply.startsWith("__error__"));
  const empty = turns.filter((t) => !t.reply.trim());
  const summary = {
    at: new Date().toISOString(),
    minutes: MINUTES,
    patients: PATIENTS,
    turns: turns.length,
    answered: turns.length - apologies.length - errors.length - empty.length,
    apologies: apologies.length,
    errors: errors.length,
    empty: empty.length,
    llmRequests,
    llm429,
    llm5xx,
    requestsPerTurn: turns.length ? Number((llmRequests / turns.length).toFixed(2)) : 0,
    p50ms: pct(50),
    p95ms: pct(95),
    maxMs: latencies[latencies.length - 1] ?? 0,
  };
  mkdirSync("/tmp/burst", { recursive: true });
  appendFileSync("/tmp/burst/summary.jsonl", JSON.stringify(summary) + "\n");
  console.log("SUMMARY " + JSON.stringify(summary));
  for (const t of apologies.slice(0, 5)) {
    console.log(`apology: patient ${t.patient}: "${t.text}" -> "${t.reply.slice(0, 90)}"`);
  }
}

// A run can be cut short by the command window while a rate-limit wait is in flight; report what
// happened rather than losing the measurement.
process.on("SIGTERM", () => { report(); process.exit(0); });
process.on("SIGINT", () => { report(); process.exit(0); });

await Promise.all(Array.from({ length: PATIENTS }, (_, i) => patient(i + 1)));
server.close();
report();

const latencies = turns.map((t) => t.ms).sort((a, b) => a - b);
const pct = (p: number) => latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))] ?? 0;
const apologies = turns.filter((t) => t.apology);
const errors = turns.filter((t) => t.reply.startsWith("__error__"));
const empty = turns.filter((t) => !t.reply.trim());

const summary = {
  at: new Date().toISOString(),
  minutes: MINUTES,
  patients: PATIENTS,
  turns: turns.length,
  answered: turns.length - apologies.length - errors.length - empty.length,
  apologies: apologies.length,
  errors: errors.length,
  empty: empty.length,
  llmRequests,
  llm429,
  llm5xx,
  requestsPerTurn: turns.length ? Number((llmRequests / turns.length).toFixed(2)) : 0,
  p50ms: pct(50),
  p95ms: pct(95),
  maxMs: latencies[latencies.length - 1] ?? 0,
};

mkdirSync("/tmp/burst", { recursive: true });
appendFileSync("/tmp/burst/summary.jsonl", JSON.stringify(summary) + "\n");

console.log(JSON.stringify(summary, null, 2));
if (apologies.length) {
  console.log("\napology turns:");
  for (const t of apologies.slice(0, 5)) console.log(`  patient ${t.patient}: "${t.text}" -> "${t.reply.slice(0, 90)}"`);
}
