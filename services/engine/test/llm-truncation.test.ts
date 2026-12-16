/**
 * A completion cut off at max_tokens must not reach the patient as the glitch line.
 *
 * 2026-12-15 (parent): on the live night the glitch line hit 6 booking turns out of 6 while
 * single-message turns in the same minutes answered fine, and the failing turns are the longer
 * ones — the booking prompt with slot context. A truncated completion parses as broken JSON, so
 * the parser reported a provider failure that never happened. `finish_reason: "length"` is the
 * provider telling us the reply was cut, and it must be answered with one retry on a larger
 * completion budget instead of a fallback.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type AddressInfo, type Server } from "node:http";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { upsertClinic } from "../src/db/clinic.js";
import { askLLM } from "../src/llm.js";

const work = mkdtempSync(path.join(tmpdir(), "llm-truncation-"));
process.env.DB_PATH = path.join(work, "test.db");
process.env.LLM_API_KEY = "test-key";
process.env.LLM_PROVIDER = "custom";
process.env.LLM_RETRY_MAX_MS = "100";
process.env.LLM_TIMEOUT_MS = "4000";

const FULL = JSON.stringify({
  intent: "booking",
  confidence: 0.95,
  action: "reply",
  reply: "بكرة الصبح المتاح 10 و10:30 و11، تحب أنهي وقت؟",
  slot: null,
  reason: null,
});

let calls = 0;
let truncationsLeft = 1;
let lastMaxTokens = 0;
let server: Server | undefined;

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "18:00"]];
  return acc;
}, {});

before(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      calls += 1;
      try {
        lastMaxTokens = Number(JSON.parse(raw || "{}").max_tokens ?? 0);
      } catch {}
      const cut = truncationsLeft > 0;
      if (cut) truncationsLeft -= 1;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          choices: [
            { message: { content: cut ? FULL.slice(0, 45) : FULL }, finish_reason: cut ? "length" : "stop" },
          ],
          usage: { prompt_tokens: 4049, completion_tokens: cut ? 600 : 90 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  process.env.LLM_BASE_URL = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  getDbInstance();
  upsertClinic({ name: "عيادة العافية", address: "شارع الجيش", working_hours: WORKING, slot_minutes: 20, tz: "Africa/Cairo" });
});

after(() => {
  resetDbInstance();
  if (server) server.close();
  rmSync(work, { recursive: true, force: true });
});

const ask = () =>
  askLLM(
    [
      { role: "user", content: "عايز أحجز بكرة" },
      { role: "assistant", content: "تحب الساعة كام؟" },
      { role: "user", content: "بكرة الساعة 10" },
    ],
    null,
    [],
    "",
    "ar",
  );

test("a completion cut off at max_tokens is retried with a larger budget, not sent as a glitch", async () => {
  calls = 0;
  truncationsLeft = 1;
  lastMaxTokens = 0;
  const reply = await ask();
  assert.equal(calls, 2, "the truncation must be retried once, not accepted as a provider failure");
  assert.ok(lastMaxTokens > 600, `the retry must raise the completion budget (got ${lastMaxTokens})`);
  assert.match(reply.reply, /تحب أنهي وقت/, "the patient gets the model's real answer");
  assert.doesNotMatch(reply.reply, /حدث خطأ مؤقت|حصلت مشكلة/);
});

test("a provider that truncates every attempt still ends in one spoken sentence", async () => {
  calls = 0;
  truncationsLeft = 99;
  const reply = await ask();
  assert.ok(reply.reply.trim().length > 0, "never silence");
  assert.ok(calls >= 2, "the retry still happens before giving up");
});
