/**
 * One provider hiccup must never let the bot remove itself from the conversation (2026-12-10).
 *
 * Live four-turn transcript that started this: booking request, then a 429 produced the glitch
 * line, then «أيوه» got «تم تحويلك للموظف المختص، يرجى الانتظار.» and the chat was taken over for
 * good — the patient's next message got an EMPTY reply at 2am, with the clinic asleep.
 *
 * The rule: when the previous assistant turn was the glitch line, an escalate on the next turn is
 * the model reacting to our own failure, so it is treated as transient. The patient is answered,
 * the handoff is queued for the portal, and the chat stays with the bot.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import request from "supertest";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { upsertClinic } from "../src/db/clinic.js";
import { listNotifications } from "../src/db/notification.js";
import { transientReply, wasGlitchReply } from "../src/handoff.js";
import { createApp } from "../src/server.js";

const work = mkdtempSync(path.join(tmpdir(), "esc-glitch-"));
process.env.DB_PATH = path.join(work, "test.db");
process.env.LLM_API_KEY = "test-key";
process.env.INTERNAL_API_TOKEN = "test-internal-token";
process.env.LLM_RETRY_MAX_MS = "200";

let llmServer: Server | undefined;
/**
 * One mode per turn, set by the test between turns. Retries inside a turn must see the same mode,
 * or the engine's retry lands on the next turn's answer and the transcript is not the one we ran.
 */
let mode: "quota" | "escalate" | "ok" = "ok";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "21:00"]];
  return acc;
}, {});

function startLlmStub(): Promise<void> {
  llmServer = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      if (mode === "quota") {
        res.statusCode = 429;
        res.end(
          JSON.stringify({
            error: { code: 429, message: "Quota exceeded. Please retry in 0.1s", status: "RESOURCE_EXHAUSTED" },
          }),
        );
        return;
      }
      if (mode === "escalate") {
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    intent: "book",
                    confidence: 0.9,
                    action: "escalate",
                    patient_name: null,
                    doctor_name: null,
                    reply: "تم تحويلك للموظف المختص، يرجى الانتظار.",
                    slot: null,
                    reason: "المريض محتاج متابعة من الفريق",
                  }),
                },
              },
            ],
          }),
        );
        return;
      }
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
                  reply: "تمام، تحب تحجز السبت الصبح؟",
                  slot: null,
                  reason: null,
                }),
              },
            },
          ],
        }),
      );
    });
  });
  return new Promise((resolve) => {
    llmServer!.listen(0, "127.0.0.1", () => {
      const addr = llmServer!.address() as { port: number };
      process.env.LLM_BASE_URL = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
}

before(async () => {
  getDbInstance();
  await startLlmStub();
  upsertClinic({
    name: "عيادة النور للأسنان",
    address: "١٢ شارع الجيش، القاهرة",
    phone: "+20227355555",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. منى عبد الرحمن" }],
    services: [{ name: "كشف أسنان" }],
    price_list: [{ service: "كشف أسنان", price: 400, currency: "EGP" }],
  } as any);
});

after(() => {
  llmServer?.close();
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

test("the glitch-line detector matches both languages and nothing else", () => {
  assert.equal(wasGlitchReply(transientReply("ar")), true);
  assert.equal(wasGlitchReply(transientReply("en")), true);
  assert.equal(wasGlitchReply("تم تحويلك للموظف المختص، يرجى الانتظار."), false);
  assert.equal(wasGlitchReply(""), false);
});

test("an escalate right after the glitch line keeps the chat with the bot", async () => {
  const app = createApp();
  const send = (text: string) =>
    request(app)
      .post("/internal/event")
      .set("x-internal-token", "test-internal-token")
      .send({
        type: "message.created",
        payload: { clinic_id: 1, phone: "01099990123", msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() },
      });

  mode = "quota";
  // A question about a time, not a booking request: a booking request that names a time is served by
  // the engine even when the model is down (2026-12-13), which is a different policy from this one.
  const first = await send("السبت الساعة 9 الصبح مناسب؟");
  assert.equal(first.status, 200);
  // 2026-12-15 (parent): a provider glitch is not a handoff — the chat stays with the bot, so the
  // patient hears the honest retry line, not a promise that a human was told.
  assert.match(String(first.body.reply), /حدث خطأ مؤقت/, "the provider failure answers honestly");

  // Turn 2: the model asks for a human. That must NOT take the chat over.
  mode = "escalate";
  const second = await send("اسمي سامح");
  assert.equal(second.status, 200);
  assert.notEqual(second.body.reply, "تم تحويلك للموظف المختص، يرجى الانتظار.", "the takeover line must not be sent");
  // 2026-12-15 (parent): the same line is never sent twice in a row, so after the glitch the promise
  // may arrive with a fresh lead-in. What matters is that it is still the honest promise and not the
  // takeover line.
  // Turn 2 is the model choosing escalate on its own: that IS a handoff, staff get the row, and the
  // patient is told so. What must not happen is the takeover line or silence.
  assert.match(String(second.body.reply), /بعتّ رسالتك لفريق العيادة|حدث خطأ مؤقت/, "the patient gets an honest line, not the takeover line");

  // The handoff is still queued for staff, so a real "someone should look at this" is not lost.
  const queued = listNotifications(1, { limit: 50 } as any) ?? [];
  const skipped = (queued as any[]).filter((n) => n.kind === "skipped" && String(n.phone).includes("01099990123"));
  assert.ok(skipped.length > 0, "the glitch turn is queued in the portal as skipped");

  // Turn 3: the bot is still alive. Before the fix this was an empty reply.
  mode = "ok";
  const third = await send("أيوه");
  assert.equal(third.status, 200);
  assert.ok(String(third.body.reply ?? "").trim().length > 0, "the chat is still with the bot");
  assert.notEqual(third.body.reply, transientReply("ar"), "and it is a real answer, not another holding line");
});
