/**
 * A patient asking for their data to be deleted (2026-12-13 overnight hunt).
 *
 * Five phrasings were answered with an ordinary booking question: nothing was erased, and the clinic
 * was never told, so the request existed only in the patient's phone. Erasure is an owner-only action
 * on the dashboard, so the bot's job is to pass the request to the clinic and say so.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r40-"));
process.env.DB_PATH = path.join(work, "r40.db");
process.env.LLM_API_KEY = "test-key";
process.env.INTERNAL_API_TOKEN = "test-internal-token";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { upsertClinic, type Clinic } from "../src/db/clinic.js";
import { upsertCustomer } from "../src/db/customer.js";
import { listNotifications } from "../src/db/notification.js";
import { createApp } from "../src/server.js";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "21:00"]];
  return acc;
}, {});

let llm: Server | undefined;
let clinic: Clinic;
let reply: any = { intent: "other", confidence: 0.8, action: "reply", reply: "تحت أمرك." };

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }));
    });
  });
  return new Promise((resolve) =>
    llm!.listen(0, "127.0.0.1", () => {
      const addr = llm!.address() as { port: number };
      process.env.LLM_BASE_URL = `http://127.0.0.1:${addr.port}`;
      process.env.LLM_PROVIDER = "custom";
      resolve();
    }),
  );
}

let app: ReturnType<typeof createApp>;

before(async () => {
  await startLlmStub();
  getDbInstance();
  app = createApp();
  clinic = upsertClinic({
    name: "عيادة الفحص",
    address: "١٢ شارع الجمهورية",
    phone: "+20841234567",
    working_hours: WORKING,
    slot_minutes: 20,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي عبد الله", specialty: "أسنان" }],
    services: [{ name: "كشف أسنان", price: 400 }],
    price_list: [{ service: "كشف أسنان", price: 400, currency: "EGP" }],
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

const asks = [
  "امسح بياناتي",
  "امسحوا بياناتي",
  "عايز تمسحوا بياناتي",
  "احذف بياناتي من عندكم",
  "مسح حسابي",
  "شيل بياناتي",
  "please delete my data",
  "delete my account",
  "remove my information",
];

let seq = 0;
for (const text of asks) {
  test(`a deletion request reaches the clinic and erases nothing: ${JSON.stringify(text)}`, async () => {
    seq += 1;
    const phone = `20100050${String(seq).padStart(3, "0")}`;
    upsertCustomer({ phone, name: "هدى" } as any, clinic.id);
    const before = listNotifications(clinic.id, { limit: 200 }).length;
    const out = await say(phone, text);
    assert.match(out, /بعتّ طلبك|passed your request/, `the request was not passed on: ${out}`);
    const notifications = listNotifications(clinic.id, { limit: 200 });
    assert.equal(notifications.length, before + 1, "the clinic was not told");
    assert.equal(notifications[0].kind, "data_deletion_request", "wrong notification kind");
    const row = getDbInstance().prepare("SELECT name FROM customer WHERE phone = ?").get(phone) as any;
    assert.equal(row.name, "هدى", "the bot erased something on its own");
  });
}
