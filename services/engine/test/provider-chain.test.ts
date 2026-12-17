/**
 * Provider chain (2026-12-13).
 *
 * One free key dying at 3pm must not stop the clinic. The chain is configuration only: the primary
 * provider, then the providers named in LLM_PROVIDERS, each with its own key. A provider that says
 * its quota is gone is marked spent for the day and skipped; the next one answers the same turn, so
 * the patient still gets one coherent reply.
 *
 * What these pin:
 *   - a quota-refused primary moves to the next provider within the same turn;
 *   - the spent provider is not called again that day;
 *   - the provider that answered is recorded, so a test result says what produced it;
 *   - with the whole chain dead the turn ends the way the model-down path expects (an escalate
 *     reply), not with an exception.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

let primaryCalls = 0;
let fallbackCalls = 0;
let primaryMode: "quota" | "tpm" | "ok" = "quota";
let fallbackMode: "quota" | "ok" = "ok";

function stub(handler: (res: import("node:http").ServerResponse) => void): Promise<Server> {
  const server = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => handler(res));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

const answer = (res: import("node:http").ServerResponse, text: string) => {
  res.setHeader("Content-Type", "application/json");
  res.end(
    JSON.stringify({
      choices: [
        {
          message: {
            content: JSON.stringify({
              intent: "book",
              confidence: 0.9,
              action: "reply",
              patient_name: null,
              doctor_name: null,
              slot: null,
              reason: null,
              reply: text,
            }),
          },
        },
      ],
    }),
  );
};

const quota = (res: import("node:http").ServerResponse) => {
  res.statusCode = 429;
  res.setHeader("Content-Type", "application/json");
  res.end(
    JSON.stringify({
      error: {
        code: 429,
        status: "RESOURCE_EXHAUSTED",
        message: "You exceeded your current quota, please check your plan and billing details.",
      },
    }),
  );
};

/** Groq's per-minute token cap: a wait, not a spent quota (2026-12-14, seen live). */
const tokensPerMinute = (res: import("node:http").ServerResponse) => {
  res.statusCode = 429;
  res.setHeader("Content-Type", "application/json");
  res.end(
    JSON.stringify({
      error: {
        message: "Rate limit reached for model in tokens per minute (TPM): Limit 8000. Please try again in 3.93s.",
        type: "tokens",
        code: "rate_limit_exceeded",
      },
    }),
  );
};

let primary: Server;
let fallback: Server;
let llm: typeof import("../src/llm.js");

before(async () => {
  primary = await stub((res) => {
    primaryCalls += 1;
    if (primaryMode === "quota") quota(res);
    else if (primaryMode === "tpm") tokensPerMinute(res);
    else answer(res, "primary answered");
  });
  fallback = await stub((res) => {
    fallbackCalls += 1;
    if (fallbackMode === "quota") quota(res);
    else answer(res, "fallback answered");
  });
  process.env.LLM_PROVIDER = "groq";
  process.env.LLM_BASE_URL = `http://127.0.0.1:${(primary.address() as AddressInfo).port}`;
  process.env.LLM_API_KEY = "primary-key";
  process.env.LLM_PROVIDERS = "nvidia";
  process.env.LLM_NVIDIA_BASE_URL = `http://127.0.0.1:${(fallback.address() as AddressInfo).port}`;
  process.env.LLM_NVIDIA_API_KEY = "fallback-key";
  process.env.LLM_NVIDIA_MODEL = "stub-model";
  process.env.LLM_RETRY_MAX_MS = "10";
  process.env.LLM_RATE_LIMIT_MAX_WAIT_MS = "10";
  llm = await import("../src/llm.js");
});

after(() => {
  primary?.close();
  fallback?.close();
});

const ask = () =>
  llm.askLLM([{ role: "user", content: "عايز أحجز" }] as never, null, undefined, undefined, "ar");

test("a spent primary moves to the next provider inside the same turn", async () => {
  llm.resetProviderSpend();
  llm.resetRejectedTargets();
  primaryMode = "quota";
  fallbackMode = "ok";
  const before = { primaryCalls, fallbackCalls };

  const reply = await ask();
  assert.equal(reply.reply, "fallback answered", "the patient gets one coherent reply from the next provider");
  assert.equal(primaryCalls - before.primaryCalls, 1, "the primary was tried once");
  assert.equal(fallbackCalls - before.fallbackCalls, 1, "the fallback answered");
  assert.deepEqual(
    { provider: llm.lastProvider()?.provider, fallback: llm.lastProvider()?.fallback },
    { provider: "nvidia", fallback: true },
    "and the turn records which provider produced it",
  );
});

test("a provider that is spent for the day is not called again", async () => {
  const before = { primaryCalls, fallbackCalls };
  const reply = await ask();
  assert.equal(reply.reply, "fallback answered");
  assert.equal(primaryCalls - before.primaryCalls, 0, "the spent provider is skipped, not retried");
  assert.equal(fallbackCalls - before.fallbackCalls, 1);
});

test("with the whole chain spent the turn ends as the model-down path expects", async () => {
  fallbackMode = "quota";
  const reply = await ask();
  assert.equal(reply.action, "escalate", `no provider left is the provider-down case: ${JSON.stringify(reply)}`);
  fallbackMode = "ok";
});

test("a per-minute token limit does not take the provider out for the day", async () => {
  llm.resetProviderSpend();
  llm.resetRejectedTargets();
  primaryMode = "tpm";
  fallbackMode = "ok";
  process.env.LLM_RATE_LIMIT_MAX_WAIT_MS = "1";
  const reply = await ask();
  assert.equal(reply.reply, "fallback answered", "this turn is still served");
  assert.equal(
    llm.providerSpentToday({ provider: "groq", model: process.env.LLM_MODEL ?? "" }),
    false,
    "a tokens-per-minute cap is a wait, not a spent quota",
  );
  primaryMode = "quota";
});
