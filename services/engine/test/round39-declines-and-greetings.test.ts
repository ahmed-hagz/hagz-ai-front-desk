/**
 * Two defects the verifier found on the p12 tree (2026-12-13).
 *
 * 1. A patient who declines was escalated: «لا شكراً», «مش دلوقتي», "no thanks", "that's all" got
 *    the handoff sentence in 19 of 24 runs, so the clinic got a queue entry for someone who had
 *    already said no, and the patient was promised a reply they never asked for.
 * 2. «أهلاً بيك» (3 of 3), «صباح الفل» (1 of 3) and "morning" alone (3 of 3) dead-ended.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r39-"));
process.env.DB_PATH = path.join(work, "r39.db");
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
let reply: any = { intent: "other", confidence: 0.4, action: "reply", reply: "" };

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

const HANDOFF = /بعتّ رسالتك|passed your message|هيرد عليك|will get back to you/;
const CLOSING = /تحت أمرك في أي وقت|I'm here if you need anything else/;

const declines = [
  "لا شكراً",
  "لا شكرا",
  "خلاص مش عايز",
  "مش دلوقتي",
  "مش محتاج",
  "لا خلاص",
  "سيبها",
  "no thanks",
  "never mind",
  "not now thanks",
  "that's all",
  "no need",
  "I'm good thanks",
];

let phoneSeq = 0;
for (const text of declines) {
  test(`a decline gets the closing line, not the clinic queue: ${JSON.stringify(text)}`, async () => {
    phoneSeq += 1;
    const phone = `20100040${String(phoneSeq).padStart(3, "0")}`;
    const before = listNotifications(clinic.id, { limit: 200 }).length;
    const out = await say(phone, text);
    assert.match(out, CLOSING, `expected the closing line, got: ${out}`);
    assert.doesNotMatch(out, HANDOFF, `the patient was promised a reply: ${out}`);
    assert.equal(listNotifications(clinic.id, { limit: 200 }).length, before, "a queue entry was written for a decline");
  });
}

for (const text of ["أهلاً بيك", "صباح الفل", "morning"]) {
  test(`a greeting is greeted and asks what the patient needs: ${JSON.stringify(text)}`, async () => {
    phoneSeq += 1;
    const phone = `20100041${String(phoneSeq).padStart(3, "0")}`;
    const out = await say(phone, text);
    assert.match(out, /[؟?]/, `no question in the greeting: ${out}`);
    assert.doesNotMatch(out, /مش فاهم|تحت أمرك/, `the greeting dead-ended: ${out}`);
  });
}
