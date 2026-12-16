/**
 * A facility claim the clinic never recorded is handed off, in both languages (2026-12-13).
 *
 * The gate is decided on the REPLY, not on the patient's message: a reply that asserts nothing about
 * facilities passes whatever the message looked like, so a booking reply after a parking question is
 * not swallowed, and a statement that mentions parking is still caught when the answer invents one.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r45-"));
process.env.DB_PATH = path.join(work, "r45.db");
process.env.LLM_API_KEY = "test-key";
process.env.INTERNAL_API_TOKEN = "test-internal-token";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { upsertClinic, type Clinic } from "../src/db/clinic.js";
import { listNotifications } from "../src/db/notification.js";
import { createApp } from "../src/server.js";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "21:00"]];
  return acc;
}, {});

let llm: Server | undefined;
let clinic: Clinic;
let app: ReturnType<typeof createApp>;
let reply = "أيوه، فيه باركنج.";

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ intent: "other", confidence: 0.9, action: "reply", reply, slot: null }) } }],
        }),
      );
    });
  });
  return new Promise((resolve) =>
    llm!.listen(0, "127.0.0.1", () => {
      process.env.LLM_BASE_URL = `http://127.0.0.1:${(llm!.address() as { port: number }).port}`;
      process.env.LLM_PROVIDER = "custom";
      resolve();
    }),
  );
}

before(async () => {
  await startLlmStub();
  getDbInstance();
  app = createApp();
  clinic = upsertClinic({
    name: "عيادة الجمهورية",
    address: "١٢ شارع الجمهورية",
    phone: "+20841234999",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي", specialty: "أسنان" }],
    services: [{ name: "كشف", price: 400 }],
    price_list: [{ service: "كشف", price: 400, currency: "EGP" }],
  } as any);
});

after(() => {
  llm?.close();
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

async function say(phone: string, text: string): Promise<string> {
  const res = await request(app)
    .post("/internal/event")
    .set("x-internal-token", "test-internal-token")
    .send({
      type: "message.created",
      payload: { clinic_id: clinic.id, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() },
    });
  assert.equal(res.status, 200);
  return String((res.body as { reply?: string })?.reply ?? "");
}

const notes = () => listNotifications(clinic.id, { limit: 200 }).length;

test("an invented Arabic parking claim is handed off, not answered with the address", async () => {
  reply = "أيوه، فيه باركنج مجاني.";
  const before = notes();
  const out = await say("20100050001", "في باركنج؟");
  assert.ok(notes() > before, "the clinic was told nothing");
  assert.doesNotMatch(out, /باركنج مجاني/, `the invented claim went out: ${out}`);
});

test("the English parking claim is handed off too", async () => {
  reply = "Yes, there is parking behind the building.";
  const before = notes();
  const out = await say("20100050002", "is there parking?");
  assert.ok(notes() > before, "the clinic was told nothing");
  assert.doesNotMatch(out, /parking behind/, `the invented claim went out: ${out}`);
});

test("the gate reads the reply, so a statement that mentions parking is still caught", async () => {
  reply = "أيوه، عندنا باركنج.";
  const before = notes();
  const out = await say("20100050003", "سألت أمس عن الباركنج");
  assert.ok(notes() > before, "a statement let an invented claim through");
  assert.doesNotMatch(out, /عندنا باركنج/, `the invented claim went out: ${out}`);
});

test("a booking offer is not an answer to a parking question", async () => {
  // The front desk failed to answer the question, so the staff hear about it (2026-12-13).
  reply = "عندنا مواعيد بكرة 10:00 صباحاً و10:30 صباحاً. تحب أنهي واحد؟";
  const before = notes();
  const out = await say("20100050004", "في باركنج؟");
  assert.ok(notes() > before, "a non-answer to a parking question reached the clinic as nothing");
  assert.doesNotMatch(out, /10:00/, `the non-answer went out: ${out}`);
});
