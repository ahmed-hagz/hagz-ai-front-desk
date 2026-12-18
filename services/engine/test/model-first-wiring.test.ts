/**
 * ENGINE_MODE (2026-12-18, model-first plan section 7): both engines live in one build, the flag
 * chooses, and the default is the old one so the switch is a decision rather than an accident.
 *
 * This file proves the flag actually routes: the same message gets the rule engine's canned answer
 * with the flag off and the model's answer with it on, from one build and one clinic record.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-mode-"));
process.env.DB_PATH = path.join(work, "mode.db");
process.env.INTERNAL_API_TOKEN = "mode-token";

import { getDbInstance } from "../src/db.js";
import { createClinic, type Clinic } from "../src/db/clinic.js";
import { createApp } from "../src/server.js";
import { setEngineNow } from "@ai-front-desk/contracts";

let llm: Server;
let clinic: Clinic;
let app: ReturnType<typeof createApp>;
const MODEL_SENTENCE = "أهلاً بيك، أقدر أساعدك في حجز كشف عند د. كريم.";

before(async () => {
  setEngineNow(new Date("2026-12-15T07:00:00Z"));
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      // No tool calls: the model answers in words, and every fact in those words would have to be
      // backed by a tool result, which is why this sentence states none.
      res.end(JSON.stringify({ choices: [{ message: { content: MODEL_SENTENCE } }] }));
    });
  });
  await new Promise<void>((resolve) =>
    llm.listen(0, "127.0.0.1", () => {
      process.env.LLM_BASE_URL = `http://127.0.0.1:${(llm.address() as { port: number }).port}`;
      process.env.LLM_PROVIDER = "custom";
      process.env.LLM_API_KEY = "test-key";
      resolve();
    }),
  );
  getDbInstance();
  app = createApp();
  const hours: Record<string, string[][]> = {};
  for (const day of ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]) hours[day] = [["09:00", "21:00"]];
  clinic = createClinic({
    name: "عيادة الوضع",
    address: "3 شارع القصر، القاهرة",
    phone: "+201000000555",
    working_hours: hours,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. كريم", specialty: "أسنان" }],
    services: [{ name: "كشف", price: 300 }],
    price_list: [{ service: "كشف", price: 300, currency: "EGP" }],
  } as never) as Clinic;
});

after(() => {
  llm.close();
  delete process.env.ENGINE_MODE;
  rmSync(work, { recursive: true, force: true });
});

async function say(phone: string, text: string): Promise<string> {
  const res = await request(app)
    .post("/internal/event")
    .set("x-internal-token", "mode-token")
    .send({ type: "message.created", payload: { clinic_id: clinic.id, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() } });
  assert.equal(res.status, 200);
  return String((res.body as { reply?: string }).reply ?? "");
}

test("with the flag off, the rule engine answers and the model's sentence does not appear", async () => {
  delete process.env.ENGINE_MODE;
  const reply = await say("201001640001", "بكام الكشف؟");
  assert.doesNotMatch(reply, new RegExp(MODEL_SENTENCE));
  assert.match(reply, /300/, `the rule engine's price answer was: ${reply}`);
});

test("with the flag on, the model-first turn answers", async () => {
  process.env.ENGINE_MODE = "model";
  const reply = await say("201001640002", "عايز أحجز كشف");
  assert.equal(reply, MODEL_SENTENCE);
});

test("the flag is read per turn: switching back is one variable, not a revert", async () => {
  process.env.ENGINE_MODE = "model";
  const modelReply = await say("201001640003", "بكام الكشف؟");
  assert.equal(modelReply, MODEL_SENTENCE);
  delete process.env.ENGINE_MODE;
  const rulesReply = await say("201001640004", "بكام الكشف؟");
  assert.match(rulesReply, /300/);
  assert.doesNotMatch(rulesReply, new RegExp(MODEL_SENTENCE));
});
