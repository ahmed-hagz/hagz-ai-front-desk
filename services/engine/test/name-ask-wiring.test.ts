/**
 * A patient who gives their name must never be asked for it again (2026-12-10).
 *
 * Live: the patient said «اسمي أحمد» once. The bot then asked for the name on the next turn and
 * again after that. The guard that drops a repeated name request only ran on the turn that captured
 * the name, so every later turn let the question through. The guard was fine; the wiring was one
 * condition too narrow.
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
import { createApp } from "../src/server.js";

const work = mkdtempSync(path.join(tmpdir(), "name-ask-"));
process.env.DB_PATH = path.join(work, "test.db");
process.env.LLM_API_KEY = "test-key";
process.env.INTERNAL_API_TOKEN = "test-internal-token";

let llmServer: Server | undefined;

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "21:00"]];
  return acc;
}, {});

/** Every turn answers with a reply that asks for the name, which is the model behaviour we hit. */
function startLlmStub(): Promise<void> {
  llmServer = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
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
                  reply: "12:30 مساءً اليوم، تحب نحجز لك؟ من فضلك ما اسمك الكريم لتأكيد الحجز؟",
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

let app: ReturnType<typeof createApp>;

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
    doctors: [{ name: "د. منى عبد الرحمن", specialty: "أسنان" }],
    services: [{ name: "كشف أسنان" }],
    price_list: [{ service: "كشف أسنان", price: 400, currency: "EGP" }],
  } as any);
  app = createApp();
});

after(() => {
  llmServer?.close();
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

async function say(phone: string, text: string): Promise<string> {
  const res = await request(app)
    .post("/internal/event")
    .set("x-internal-token", "test-internal-token")
    .send({ type: "message.created", payload: { clinic_id: 1, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() } });
  assert.equal(res.status, 200);
  return String(res.body.reply ?? "");
}

test("the name is asked once, never again on later turns", async () => {
  const phone = "01200000991";
  const first = await say(phone, "اسمي أحمد");
  // The name is captured on this turn, so the ask is already dropped.
  assert.ok(!/اسمك الكريم|اسمك/.test(first), `asked for the name on the turn it was given: ${first}`);

  const second = await say(phone, "أيوه");
  assert.ok(
    !/اسمك الكريم|اسمك/.test(second),
    `asked for the name again after it was given: ${second}`,
  );

  const third = await say(phone, "أيوه");
  assert.ok(!/اسمك الكريم|اسمك/.test(third), `asked for the name a third time: ${third}`);
});
