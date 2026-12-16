/**
 * A burst limit is a wait, not a dropped message (2026-12-13).
 *
 * The engine's per-sender bucket answers 429 with Retry-After once a patient sends more than 16
 * texts quickly. The gateway used to turn that into an empty reply, so the message vanished with no
 * answer and nothing said. It now waits the interval out once and retries, and if the retry is
 * throttled too the patient gets one short line instead of silence.
 */
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { forwardToEngine } from "../src/toEngine.js";

process.env.INTERNAL_API_TOKEN = "burst-test-token";

let server: Server | undefined;

function startEngine(script: Array<{ status: number; retryAfter?: string; reply?: string }>): Promise<void> {
  let call = 0;
  server = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      const step = script[Math.min(call, script.length - 1)];
      call += 1;
      if (step.retryAfter) res.setHeader("Retry-After", step.retryAfter);
      res.statusCode = step.status;
      if (step.status === 200) {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ reply: step.reply ?? "تم" }));
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "sender_rate_limited" }));
    });
  });
  return new Promise((resolve) =>
    server!.listen(0, "127.0.0.1", () => {
      process.env.ENGINE_URL = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
      resolve();
    }),
  );
}

afterEach(() => {
  server?.close();
  server = undefined;
});

const event = {
  type: "message.created" as const,
  payload: { phone: "20100009001", msgText: "السلام عليكم", isMedia: false, kind: "text" as const, ts: new Date().toISOString() },
};

test("a throttled message is retried after Retry-After and answered", async () => {
  await startEngine([{ status: 429, retryAfter: "1" }, { status: 200, reply: "أهلاً بيك" }]);
  const started = Date.now();
  const out = await forwardToEngine(event);
  assert.equal(out.reply, "أهلاً بيك");
  assert.ok(Date.now() - started >= 900, "the retry did not wait for Retry-After");
});

test("a message throttled twice gets one short line, never silence", async () => {
  await startEngine([{ status: 429, retryAfter: "1" }, { status: 429, retryAfter: "1" }]);
  const out = await forwardToEngine({ ...event, payload: { ...event.payload, phone: "20100009002" } });
  assert.equal(out.reply, "لحظة واحدة، بجهزلك الرد.");
  assert.notEqual(out.reply.trim(), "");
});

test("the same patient is not bounced twice in a minute", async () => {
  await startEngine([{ status: 429, retryAfter: "1" }, { status: 429, retryAfter: "1" }]);
  const phone = "20100009003";
  const first = await forwardToEngine({ ...event, payload: { ...event.payload, phone } });
  const second = await forwardToEngine({ ...event, payload: { ...event.payload, phone } });
  assert.equal(first.reply, "لحظة واحدة، بجهزلك الرد.");
  assert.equal(second.reply, "");
});

test("an ordinary reply is untouched", async () => {
  await startEngine([{ status: 200, reply: "المواعيد المتاحة 9:00" }]);
  const out = await forwardToEngine(event);
  assert.equal(out.reply, "المواعيد المتاحة 9:00");
});
