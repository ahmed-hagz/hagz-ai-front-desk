/**
 * Load / concurrency harness — no WhatsApp, no real LLM.
 *
 * A local OpenAI-compatible stub answers instantly, so what is measured is the engine itself:
 *   A. many patients at once, each booking a different slot;
 *   B. many patients at once, all confirming the SAME slot (race);
 *   C. a burst where a share of model calls fail with 429 (provider down / free-tier limit).
 *
 * Usage: npx tsx scripts/load-test.ts
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

const work = mkdtempSync(path.join(tmpdir(), "hagz-load-"));
process.env.DB_PATH = path.join(work, "load.db");
process.env.INTERNAL_API_TOKEN = "load-test-token";
process.env.LLM_API_KEY = "stub-key";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WINDOW = [["09:00", "18:00"]];

let failNext = false;

function startStub() {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (failNext) {
        res.statusCode = 429;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ error: { message: "rate limited, try again in 0.1s" } }));
        return;
      }
      const body = raw ? JSON.parse(raw) : {};
      const userText = [...(body.messages ?? [])].reverse().find((m: any) => m.role === "user")?.content ?? "";
      // The marker is S<hhmm> so PII redaction (which scrubs digit runs) cannot eat it.
      const m = /S(\d{2})(\d{2})/.exec(userText);
      const tomorrow = new Date(Date.now() + 24 * 3600 * 1000).toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });
      const slot = m ? `${tomorrow}T${m[1]}:${m[2]}:00` : null;
      const end = slot
        ? new Date(new Date(`${slot}Z`).getTime() + 20 * 60_000).toISOString().slice(0, 19)
        : null;
      const reply = slot
        ? {
            intent: "book",
            confidence: 1,
            action: "book-something",
            patient_name: "محمود",
            doctor_name: "د. منى عبد الرحمن",
            reply: "تم حجز موعدك.",
            slot: { start_at: slot, end_at: end },
            reason: null,
          }
        : {
            intent: "greeting",
            confidence: 0.99,
            action: "reply",
            patient_name: null,
            doctor_name: null,
            reply: "أهلاً بحضرتك في العيادة.",
            slot: null,
            reason: null,
          };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }));
    });
  });
  return new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

async function main() {
  const port = await startStub();
  process.env.LLM_BASE_URL = `http://127.0.0.1:${port}`;

  const { upsertClinic } = await import("../services/engine/src/db/clinic.js");
  const { listAppointments } = await import("../services/engine/src/db/appointment.js");
  const { getDbInstance } = await import("../services/engine/src/db.js");
  const { createApp } = await import("../services/engine/src/server.js");

  upsertClinic({
    name: "عيادة تجريبية",
    name_en: "Demo Clinic",
    address: "شارع تجريبي 1",
    address_en: "1 Test Street, Cairo",
    phone: "+201000000000",
    working_hours: DAYS.reduce((acc: Record<string, string[][]>, d) => ((acc[d] = WINDOW), acc), {}),
    slot_minutes: 20,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. منى عبد الرحمن", specialty: "أسنان" }],
    services: [{ name: "كشف أسنان" }],
    price_list: [{ service: "كشف أسنان", price: 300, currency: "EGP" }],
  } as any);

  const app = createApp();
  const server = app.listen(0);
  const httpPort = (server.address() as AddressInfo).port;

  const tomorrow = new Date(Date.now() + 24 * 3600 * 1000).toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });
  const slotAt = (minutesFrom9: number) => {
    const h = 9 + Math.floor(minutesFrom9 / 60);
    const m = minutesFrom9 % 60;
    return `${tomorrow}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00`;
  };

  const send = async (phone: string, text: string) => {
    const started = Date.now();
    const res = await fetch(`http://127.0.0.1:${httpPort}/internal/event`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-token": "load-test-token" },
      body: JSON.stringify({
        type: "message.created",
        payload: { phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() },
      }),
    });
    const body: any = await res.json().catch(() => ({}));
    return { status: res.status, reply: body?.reply ?? "", ms: Date.now() - started };
  };

  const report = (label: string, results: Array<{ status: number; reply: string; ms: number }>) => {
    const ms = results.map((r) => r.ms).sort((a, b) => a - b);
    const p = (q: number) => ms[Math.min(ms.length - 1, Math.floor(ms.length * q))] ?? 0;
    const bad = results.filter((r) => r.status !== 200);
    console.log(
      `${label}: n=${results.length} http200=${results.length - bad.length} p50=${p(0.5)}ms p95=${p(0.95)}ms max=${ms[ms.length - 1]}ms`,
    );
    if (bad.length) console.log(`  non-200: ${bad.map((b) => b.status).join(",")}`);
    return bad.length;
  };

  // ── A. 20 patients, 20 different slots, all at once ──────────────────────
  const a = await Promise.all(
    Array.from({ length: 20 }, (_, i) => send(`0111000${String(i).padStart(4, "0")}`, `أنا محمود عايز أحجز S${slotAt(i * 20).slice(11, 16).replace(":", "")}`)),
  );
  const failA = report("A different slots, 20 concurrent", a);
  console.log(`  sample reply A: ${JSON.stringify(a[0].reply).slice(0, 160)}`);
  const apptsA = listAppointments({}).length;
  console.log(`  appointments after A: ${apptsA} (expected 20)`);

  // ── B. 10 patients, the SAME slot, all at once ───────────────────────────
  const same = slotAt(20 * 20); // 15:40, a slot no A booking used
  const b = await Promise.all(
    Array.from({ length: 10 }, (_, i) => send(`0122000${String(i).padStart(4, "0")}`, `أنا محمود عايز أحجز S${same.slice(11, 16).replace(":", "")}`)),
  );
  const failB = report("B same slot, 10 concurrent", b);
  const apptsB = listAppointments({}).filter((x: any) => x.start_at === same);
  console.log(`  bookings on the contested slot: ${apptsB.length} (expected 1)`);
  console.log(`  losers answered cleanly: ${b.filter((r) => /مش متاح خلاص/.test(r.reply)).length} (expected 9)`);
  console.log(`  sample loser reply: ${JSON.stringify(b.find((r) => /مش متاح خلاص/.test(r.reply))?.reply ?? b[0].reply).slice(0, 120)}`);

  // ── C. 40 turns where a third of the model calls fail with 429 ───────────
  const cResults: Array<{ status: number; reply: string; ms: number }> = [];
  for (let i = 0; i < 40; i++) {
    failNext = i % 3 === 0;
    cResults.push(await send(`0133000${String(i).padStart(4, "0")}`, "السلام عليكم"));
  }
  failNext = false;
  const failC = report("C 13 of 40 turns hit 429", cResults);
  const retryReplies = cResults.filter((r) => /حصلت مشكلة لحظية/.test(r.reply)).length;
  const takeoverRows = (
    getDbInstance().prepare("SELECT COUNT(*) AS n FROM conversation_state WHERE human_takeover = 1").get() as { n: number }
  ).n;
  console.log(`  patients told to retry: ${retryReplies} (expected 14)`);
  console.log(`  chats parked in human takeover by a technical failure: ${takeoverRows} (expected 0)`);

  console.log(
    `\nVERDICT: ${failA + failB + failC === 0 ? "no request failed" : "some requests failed"}; same-slot bookings=${apptsB.length}; takeover leaks=${takeoverRows}`,
  );

  server.close();
  rmSync(work, { recursive: true, force: true });
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
