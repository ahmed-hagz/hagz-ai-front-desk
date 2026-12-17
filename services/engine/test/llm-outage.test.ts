/**
 * Regression: a patient must never receive silence when the LLM provider misbehaves.
 *
 * Observed live on 2026-12-09 with an exhausted Gemini free tier: a turn returned HTTP 200
 * with an EMPTY reply. Three provider behaviours can cause it and all three are pinned here:
 *   1. 200 with an empty body            (provider hiccup)
 *   2. 429 with the quota-exhausted JSON (free tier done for the day)
 *   3. 200 with a valid JSON object whose `reply` is blank (schema-valid, no words)
 *
 * Every one of them must end in a short human sentence, and the conversation must stay alive
 * with its context instead of being parked or reset.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type AddressInfo, type Server } from "node:http";
import request from "supertest";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { upsertClinic } from "../src/db/clinic.js";
import { askLLM } from "../src/llm.js";
import { isTransientEscalate, transientReply } from "../src/handoff.js";
import { createApp } from "../src/server.js";

type Mode = "ok" | "empty-body" | "quota" | "blank-reply" | "prose" | "prose-then-json";
let calls = 0;
let mode: Mode = "ok";
let llmServer: Server | undefined;

const work = mkdtempSync(path.join(tmpdir(), "llm-outage-"));
process.env.DB_PATH = path.join(work, "test.db");
process.env.LLM_API_KEY = "test-key";
process.env.INTERNAL_API_TOKEN = "test-internal-token";
process.env.LLM_RETRY_MAX_MS = "300";

const QUOTA_BODY = JSON.stringify({
  error: {
    code: 429,
    message:
      "You exceeded your current quota. Please retry in 0.1s. Quota exceeded for metric: generate_content_free_tier_requests",
    status: "RESOURCE_EXHAUSTED",
  },
});

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "18:00"]];
  return acc;
}, {});

function startLlmStub(): Promise<void> {
  llmServer = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      if (mode === "empty-body") {
        res.setHeader("Content-Type", "application/json");
        res.end("");
        return;
      }
      if (mode === "quota") {
        res.statusCode = 429;
        res.setHeader("Content-Type", "application/json");
        res.end(QUOTA_BODY);
        return;
      }
      calls += 1;
      const content =
        mode === "prose"
          ? "تمام يا أستاذة هدى، أخليها 1:00 مساءً بكرة؟"
          : mode === "prose-then-json" && calls === 1
          ? "تمام يا أستاذة هدى، أخليها 1:00 مساءً بكرة؟"
          : mode === "blank-reply"
          ? JSON.stringify({ intent: "other", confidence: 0.95, action: "reply", reply: "   ", slot: null, reason: null })
          : JSON.stringify({
              intent: "greeting",
              confidence: 0.95,
              action: "reply",
              reply: "أهلاً بيك في العيادة، تحب تحجز موعد؟",
              slot: null,
              reason: null,
            });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  return new Promise((resolve) => llmServer!.listen(0, "127.0.0.1", resolve));
}

before(async () => {
  await startLlmStub();
  process.env.LLM_BASE_URL = `http://127.0.0.1:${(llmServer!.address() as AddressInfo).port}`;
  getDbInstance();
  upsertClinic({ name: "عيادة العافية", address: "شارع الجيش", working_hours: WORKING, slot_minutes: 20, tz: "Africa/Cairo" });
});

after(() => {
  resetDbInstance();
  if (llmServer) llmServer.close();
  rmSync(work, { recursive: true, force: true });
});

const ask = () => askLLM([{ role: "user", content: "السلام عليكم" }], null, [], "", "ar");

test("a 200 with an empty body falls back to a spoken reply, not silence", async () => {
  mode = "empty-body";
  const reply = await ask();
  assert.ok(reply.reply.trim().length > 0, "the reply text must never be empty");
  assert.equal(isTransientEscalate(reply.reason), true, "an empty body is a transient failure, not a human handoff");
});

test("a 429 quota exhaustion falls back to a spoken reply, not silence", async () => {
  mode = "quota";
  const reply = await ask();
  assert.ok(reply.reply.trim().length > 0, "the reply text must never be empty");
  assert.equal(isTransientEscalate(reply.reason), true, "a rate limit is transient, not a human handoff");
});

test("a schema-valid JSON object with a blank reply is treated as a provider failure", async () => {
  mode = "blank-reply";
  const reply = await ask();
  assert.ok(reply.reply.trim().length > 0, "a blank `reply` field must not reach the patient as silence");
  assert.equal(isTransientEscalate(reply.reason), true);
});

test("the engine answers a blank LLM reply with the polite retry message and keeps the chat", async () => {
  mode = "blank-reply";
  const app = createApp();
  const send = (text: string) =>
    request(app)
      .post("/internal/event")
      .set("x-internal-token", "test-internal-token")
      .send({
        type: "message.created",
        payload: { clinic_id: 1, phone: "01099990001", msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() },
      });

  const first = await send("فيه باركينج؟");
  assert.equal(first.status, 200);
  // 2026-12-15 (parent): the outage answers with the honest retry line, not a handoff promise.
  assert.match(String(first.body.reply), /حدث خطأ مؤقت/, "the patient gets a spoken sentence, not an empty body");

  // The provider recovers: the next turn must be a normal answer, so the chat is still alive.
  mode = "ok";
  const second = await send("عايز أحجز");
  assert.equal(second.status, 200);
  assert.ok(String(second.body.reply ?? "").trim().length > 0);
  assert.notEqual(second.body.reply, transientReply("ar"));
});

test("a prose answer is re-asked once for the JSON contract, and the JSON answer is used", async () => {
  // 2026-12-11 live run: prose was accepted as a plain reply with no intent/action, so a
  // booking turn could not advance. The turn now asks once more for the contract, and a model
  // that complies on the re-ask still answers inside the same turn.
  mode = "prose-then-json";
  calls = 0;
  const reply = await ask();
  assert.match(reply.reply, /أهلاً بيك في العيادة/);
  assert.equal(reply.action, "reply");
  assert.equal(calls, 2, "prose costs exactly one re-ask");
});

test("prose that never becomes JSON ends in the recovery path, not a repeated stock line", async () => {
  // Before the fix the prose became {intent:"other", confidence:0.6}, the unbacked-promise
  // guard replaced it with one stock line, and every later message got that same line while
  // the thread stayed in welcome. Now the turn is a provider failure the engine can recover
  // from, and the unverified prose never reaches the patient.
  mode = "prose";
  calls = 0;
  const reply = await ask();
  assert.doesNotMatch(reply.reply, /1:00 مساءً/, "unverified prose never reaches the patient");
  assert.ok(calls >= 2, `one re-ask at least, then the provider is treated as failed (calls=${calls})`);
  assert.equal(reply.action, "escalate", "the turn ends in the recovery path");
});
