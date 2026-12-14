/**
 * T008 regression — askLLM only parses a NON-streaming JSON completion.
 *
 * LLM provider (the only LLM backend) streams by default: without `stream:false` it returns
 * `text/event-stream` chunks and `askLLM`'s `res.json()` throws → Arabic fallback.
 * Verified against the live LLM provider on 2026-08-09 (SSE → fallback, `stream:false` → JSON
 * reply in ~5s). This test pins the request shape so the bug cannot silently return.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { buildRequestBody, llmReplySchema } from "../src/llm.js";

test("buildRequestBody pins stream:false so LLM provider returns JSON, never SSE", () => {
  const body = buildRequestBody([{ role: "user", content: "السلام عليكم" }]);

  assert.equal(body.stream, false, "LLM provider defaults to streaming — must be explicitly off");
  // The conversation provider is the non-streaming one; a streamed body would break
  // askLLM's `res.json()` and downgrade every turn to the Arabic fallback.
  assert.equal("stream" in body, true);
  assert.deepEqual(body.response_format, { type: "json_object" });
  assert.equal(body.model, process.env.LLM_MODEL ?? "openai/gpt-oss-120b");
  // The system prompt that demands a single JSON object is always present.
  const system = body.messages.find((m) => m.role === "system");
  assert.ok(system, "system prompt must be present");
  assert.match(system!.content, /ارجع كائن JSON واحد/);
});

test("action accepts `reply` for confident non-booking turns; intent values still rejected", () => {
  // Regression: the enum used to be {book-something, escalate} only, so a confident
  // greeting/question was FORCED to `escalate` → terminal state → the conversation
  // died (2026-08-11 incident). `reply` lets those turns pass through harmlessly.
  const ok = llmReplySchema.safeParse({
    intent: "greeting",
    confidence: 0.9,
    action: "reply",
    reply: "أهلاً بيك في العيادة",
    slot: null,
    reason: null,
  });
  assert.equal(ok.success, true, "a confident non-booking answer must be schema-valid");

  const bad = llmReplySchema.safeParse({
    intent: "greeting",
    confidence: 0.9,
    action: "other", // an intent value smuggled into action must still be rejected
    reply: "أهلاً",
    slot: null,
    reason: null,
  });
  assert.equal(bad.success, false, "action must stay a strict enum");
});

test("slot and reason are optional metadata — a reply omitting them still validates", () => {
  // Live regression (2026-08-11): the real gpt-4o-mini confirm reply omitted `slot`
  // and `reason` keys entirely → schema rejected it → askLLM downgraded the
  // booking confirmation to the Arabic fallback → escalate → the booking never wrote.
  const omitted = llmReplySchema.safeParse({
    intent: "book",
    confidence: 0.9,
    action: "book-something",
    reply: "تمام، تم الحجز",
    // slot and reason keys absent
  });
  assert.equal(omitted.success, true, "slot/reason are metadata, not required fields");
  assert.equal(omitted.success && omitted.data.slot, null);
  assert.equal(omitted.success && omitted.data.reason, null);
});