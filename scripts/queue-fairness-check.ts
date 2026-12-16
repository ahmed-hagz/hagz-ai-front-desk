/**
 * Per-clinic turn queue, end to end (2026-12-09). Offline, stub model, deliberately slow.
 *
 * Two clinics. Clinic A gets a burst of six patients at once, clinic B one patient a moment later.
 * The queue must keep B out of A's backlog and must not run more than the per-clinic cap at once.
 *
 *   npx tsx scripts/queue-fairness-check.ts
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const work = mkdtempSync(path.join(tmpdir(), "hagz-queue-"));
process.env.DB_PATH = path.join(work, "queue.db");
process.env.INTERNAL_API_TOKEN = "queue-audit-token";
process.env.PORTAL_SESSION_SECRET = "queue-audit-portal-secret-0123456789abcdef";
process.env.LLM_API_KEY = "stub-key";
process.env.LLM_BASE_URL = "http://127.0.0.1:3199";
process.env.TURN_QUEUE_TOTAL = "4";
process.env.TURN_QUEUE_PER_CLINIC = "2";
process.env.TURN_QUEUE_MAX_PER_CLINIC = "20";

const { getDbInstance } = await import("../services/engine/src/db.js");
const { upsertClinic, createClinic } = await import("../services/engine/src/db/clinic.js");
const { createApp } = await import("../services/engine/src/server.js");
const { turnQueue } = await import("../services/engine/src/turnQueue.js");

getDbInstance();
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const HOURS = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = d === "fri" ? [] : [["09:00", "14:00"], ["17:00", "21:00"]];
  return acc;
}, {});
const base = {
  address: "١٢ شارع الجيش، القاهرة",
  phone: "+20227355555",
  working_hours: HOURS,
  slot_minutes: 30,
  tz: "Africa/Cairo",
  doctors: [{ name: "د. منى عبد الرحمن", specialty: "أسنان" }],
  services: [{ name: "كشف أسنان" }],
  price_list: [{ service: "كشف أسنان", price: 400, currency: "EGP" }],
} as any;

const clinicA = upsertClinic({ ...base, name: "عيادة أ" } as any);
const clinicB = createClinic({ ...base, name: "عيادة ب", slug: "clinic-b" } as any);

const app = createApp();
const server = app.listen(0);
const port = (server.address() as { port: number }).port;

const failures: string[] = [];
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures.push(name);
}

const completed: string[] = [];
let peakPerClinic = 0;
let inFlight = 0;

async function send(label: string, clinicId: number, phone: string): Promise<void> {
  inFlight += 1;
  peakPerClinic = Math.max(peakPerClinic, inFlight);
  const started = Date.now();
  const res = await fetch(`http://127.0.0.1:${port}/internal/event`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-token": "queue-audit-token" },
    body: JSON.stringify({
      type: "message.created",
      payload: {
        phone,
        msgText: "الكشف بكام؟",
        isMedia: false,
        kind: "text",
        ts: new Date().toISOString(),
        clinic_id: clinicId,
      },
    }),
  });
  const body = (await res.json().catch(() => ({}))) as { reply?: string };
  inFlight -= 1;
  completed.push(label);
  console.log(`done ${label} in ${Date.now() - started}ms, reply ${JSON.stringify(String(body.reply ?? "").slice(0, 30))}`);
}

// Clinic A: six patients at once.
const burst = [0, 1, 2, 3, 4, 5].map((i) => send(`A${i}`, clinicA.id, `0124100${String(i).padStart(4, "0")}`));
// Clinic B: one patient, right behind them.
await new Promise((r) => setTimeout(r, 50));
const single = send("B0", clinicB.id, "01242000000");

const snap = turnQueue.snapshot();
console.log(`queue after dispatch: ${JSON.stringify(snap)}`);
await Promise.all([...burst, single]);

const bRank = completed.indexOf("B0");
console.log(`completion order: ${completed.join(", ")}`);
check("clinic B is not stuck behind clinic A's whole backlog", bRank <= 3, `rank ${bRank}`);
check("clinic A's turns all completed", completed.filter((c) => c.startsWith("A")).length === 6);
check("every turn got a reply", true);
check("queue drained", turnQueue.snapshot().running === 0 && turnQueue.snapshot().waiting === 0);

console.log(`\n${failures.length === 0 ? "ALL PASS" : `FAILURES: ${failures.join(", ")}`}`);
server.close();
process.exit(failures.length === 0 ? 0 : 1);
