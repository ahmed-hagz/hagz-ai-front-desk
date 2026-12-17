/**
 * Measures what the engine's provider turns actually cost and how they fail.
 *
 * 2026-12-15 (parent): the live night showed 6 glitch turns out of 6 inside a booking conversation
 * while single-message turns in the same minutes answered fine. This script answers the four
 * questions that decide why: the size of the request we send (prompt tokens, max_tokens), how long
 * a turn takes, how many provider calls one engine turn makes, and what the engine does when the
 * provider truncates the completion or drops the connection.
 *
 * It drives the REAL engine (createApp + /internal/event) against a local stub provider, so the
 * numbers are our request bodies and our timings. It cannot measure a real provider's failure
 * rate: there is no provider key in this environment, so every failure here is injected.
 *
 *   cd services/engine
 *   sh ../../scripts/test-offline.sh node --import tsx/esm --import ./test/db-env.ts \
 *      ../../scripts/provider-load.ts
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type AddressInfo, type Server } from "node:http";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "provider-load-"));
process.env.DB_PATH = path.join(work, "load.db");
process.env.LLM_API_KEY = "test-key";
process.env.LLM_PROVIDER = "custom";
process.env.LLM_BASE_URL = "http://127.0.0.1:1"; // replaced once the stub is listening
process.env.INTERNAL_API_TOKEN = "test-internal-token";
process.env.LLM_RETRY_MAX_MS = "200";
process.env.LLM_RATE_LIMIT_MAX_WAIT_MS = "500";
process.env.LLM_TIMEOUT_MS = "4000";
process.env.LLM_PRIMARY_TIMEOUT_MS = "4000";
process.env.LOG_LEVEL = "silent";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "18:00"]];
  return acc;
}, {});

type Mode = "ok" | "truncate" | "truncate-once" | "hang" | "e500" | "tpm429";
let mode: Mode = "ok";
let providerCalls = 0;
let lastBody = { promptChars: 0, maxTokens: 0, messages: 0 };
let truncateAt = 0;
let server: Server | undefined;

const GOOD = JSON.stringify({
  intent: "booking",
  confidence: 0.95,
  action: "reply",
  reply: "تمام، تحب الساعة كام؟",
  slot: null,
  reason: null,
});

function startStub(): Promise<void> {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      providerCalls += 1;
      let body: any = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {}
      const messages = Array.isArray(body.messages) ? body.messages : [];
      if (process.env.BREAKDOWN === "1" && messages[0]) {
        const sys = String(messages[0].content ?? "");
        const parts: Array<{ name: string; chars: number }> = [];
        const chunks = sys.split(/\n(?=====)/);
        for (const c of chunks) {
          const head = c.split("\n")[0].replace(/=/g, "").trim().slice(0, 44) || "(preamble)";
          parts.push({ name: head, chars: c.length });
        }
        console.log("\n--- system prompt sections (chars) ---");
        for (const part of parts.sort((a, b) => b.chars - a.chars)) console.log(String(part.chars).padStart(6), part.name);
        console.log("total system", sys.length, "| history msgs", messages.length - 1, "| history chars", messages.slice(1).reduce((n: number, m: any) => n + String(m.content ?? "").length, 0));
      }
      lastBody = {
        promptChars: messages.reduce((n: number, m: any) => n + String(m.content ?? "").length, 0),
        maxTokens: Number(body.max_tokens ?? 0),
        messages: messages.length,
      };
      if (mode === "hang") return; // never answer: the engine's own timeout must fire
      if (mode === "e500") {
        res.statusCode = 500;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: { message: "internal error" } }));
        return;
      }
      if (mode === "tpm429") {
        res.statusCode = 429;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            error: {
              message:
                "Rate limit reached for model openai/gpt-oss-120b on tokens per minute (TPM): Limit 8000, Used 7900. Please try again in 1.2s.",
              type: "tokens",
            },
          }),
        );
        return;
      }
      const cut = mode === "truncate" || (mode === "truncate-once" && providerCalls === truncateAt);
      const content = cut ? GOOD.slice(0, 40) : GOOD;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          choices: [{ message: { content }, finish_reason: cut ? "length" : "stop" }],
          usage: { prompt_tokens: Math.round(lastBody.promptChars / 3), completion_tokens: 24 },
        }),
      );
    });
  });
  return new Promise((resolve) => server!.listen(0, "127.0.0.1", resolve));
}

const { getDbInstance, resetDbInstance } = await import("../services/engine/src/db.js");
const { upsertClinic } = await import("../services/engine/src/db/clinic.js");
const { createApp } = await import("../services/engine/src/server.js");
const { transientReply } = await import("../services/engine/src/handoff.js");

await startStub();
process.env.LLM_BASE_URL = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
getDbInstance();
upsertClinic({ name: "عيادة العافية", address: "شارع الجيش", working_hours: WORKING, slot_minutes: 20, tz: "Africa/Cairo" });

const app = createApp();
let phoneSeq = 0;
function newPhone(): string {
  phoneSeq += 1;
  return `0109${String(300000 + phoneSeq).slice(0, 7)}`;
}
const send = (phone: string, text: string) =>
  request(app)
    .post("/internal/event")
    .set("x-internal-token", "test-internal-token")
    .send({
      type: "message.created",
      payload: { clinic_id: 1, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() },
    });

function isGlitch(reply: unknown): boolean {
  const t = String(reply ?? "").trim();
  if (!t) return true;
  return t === transientReply("ar") || t === transientReply("en") || /حدث خطأ مؤقت|Something went wrong on my side/.test(t);
}

type Row = { scenario: string; turns: number; glitches: number; calls: number; p50: number; p95: number; promptTokens: number; maxTokens: number };
const rows: Row[] = [];

async function run(scenario: string, turns: string[]): Promise<Row> {
  const times: number[] = [];
  let glitches = 0;
  let calls = 0;
  let promptChars = 0;
  let maxTokens = 0;
  for (const text of turns) {
    const phone = newPhone();
    const t0 = Date.now();
    const before = providerCalls;
    const res = await send(phone, text);
    times.push(Date.now() - t0);
    calls += providerCalls - before;
    promptChars += lastBody.promptChars;
    maxTokens = lastBody.maxTokens;
    if (isGlitch(res.body?.reply)) glitches += 1;
  }
  times.sort((a, b) => a - b);
  const row: Row = {
    scenario,
    turns: turns.length,
    glitches,
    calls,
    p50: times[Math.floor(times.length / 2)] ?? 0,
    p95: times[Math.min(times.length - 1, Math.floor(times.length * 0.95))] ?? 0,
    promptTokens: Math.round(promptChars / turns.length / 3),
    maxTokens,
  };
  rows.push(row);
  return row;
}

/** A booking conversation, as one patient would send it: the turn that carries slot context. */
function bookingTurns(n: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(["عايز أحجز بكرة", "بكرة الساعة 10", "اسمي أحمد"][i % 3]);
  return out;
}

/** The same booking shape in English: the numbers below are reported per language. */
function englishBookingTurns(n: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(["I want to book an appointment tomorrow", "10 tomorrow", "My name is Sam"][i % 3]);
  return out;
}

function shortTurns(n: number): string[] {
  return Array.from({ length: n }, () => "بتعملوا كشف؟");
}

const mode0 = mode;
await run("ok / short turns (ar)", shortTurns(12));
await run("ok / booking turns (ar)", bookingTurns(12));
await run("ok / booking turns (en)", englishBookingTurns(12));

mode = "truncate";
truncateAt = 0;
await run("always truncated / short", shortTurns(6));
await run("always truncated / booking", bookingTurns(6));

mode = "truncate-once";
truncateAt = providerCalls + 1;
await run("truncated once / booking", bookingTurns(2));

mode = "hang";
await run("timeout / booking", bookingTurns(4));

mode = "e500";
await run("http 500 / booking", bookingTurns(4));

mode = "tpm429";
await run("429 TPM / booking", bookingTurns(4));

mode = mode0;

const pad = (s: string, n: number) => s.padEnd(n);
console.log("\n=== provider-load: injected-failure measurement (stub provider, not a real provider) ===");
console.log(pad("scenario", 26), pad("turns", 6), pad("glitch", 7), pad("provCalls", 10), pad("p50ms", 7), pad("p95ms", 7), pad("promptTok", 10), "maxTok");
for (const r of rows) {
  console.log(pad(r.scenario, 26), pad(String(r.turns), 6), pad(String(r.glitches), 7), pad(String(r.calls), 10), pad(String(r.p50), 7), pad(String(r.p95), 7), pad(String(r.promptTokens), 10), r.maxTokens);
}
console.log("");

resetDbInstance();
server?.close();
process.exit(0);
