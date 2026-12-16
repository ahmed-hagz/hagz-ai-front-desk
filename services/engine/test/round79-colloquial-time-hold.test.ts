/**
 * A colloquial time the engine accepted must still be held on the name turn (2026-12-16, verifier).
 *
 * Clean single-patient probe, clock pinned to Tuesday 15 December 09:00 Cairo, free 3:00 PM tomorrow:
 * the patient answers «3 بعد الضهر». The engine accepts it — «الميعاد ده متاح. اسم حضرتك إيه؟» — and then
 * the name turn answers «تحب أنهي وقت؟ عندي 9:00 صباحاً...» and writes nothing. The time was accepted
 * and then forgotten between turns. This is separate from round78: there the hour was refused and then
 * booked; here it is accepted and then lost.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r79-"));
process.env.DB_PATH = path.join(work, "r79.db");
process.env.LLM_API_KEY = "test-key";
process.env.INTERNAL_API_TOKEN = "r79-internal-token";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { upsertClinic, type Clinic } from "../src/db/clinic.js";
import { listAppointments } from "../src/db/appointment.js";
import { createApp } from "../src/server.js";
import { setEngineNow } from "@ai-front-desk/contracts";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "21:00"]];
  return acc;
}, {});
const TOMORROW = "2026-12-16";

let llm: Server | undefined;
let clinic: Clinic;
let app: ReturnType<typeof createApp>;
let reply = "تمام.";
let action = "reply";
let slot: Record<string, string> | null = null;

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ intent: "booking", confidence: 0.9, action, reply, slot, patient_name: null }) } }] }));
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

const phone = "201001595001";
async function say(text: string): Promise<string> {
  const res = await request(app)
    .post("/internal/event")
    .set("x-internal-token", "r79-internal-token")
    .send({ type: "message.created", payload: { clinic_id: clinic.id, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() } });
  assert.equal(res.status, 200);
  return String((res.body as { reply?: string }).reply ?? "");
}

before(async () => {
  setEngineNow(new Date("2026-12-15T07:00:00Z"));
  await startLlmStub();
  getDbInstance();
  app = createApp();
  clinic = upsertClinic({
    name: "El Shifa Clinic",
    address: "12 El Geish Street, Cairo",
    phone: "+201000000124",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "Dr. Mona", specialty: "internal" }],
    services: [{ name: "checkup", price: 200 }],
    price_list: [{ service: "checkup", price: 200, currency: "EGP" }],
  } as any);
});

after(() => {
  setEngineNow(null);
  llm?.close();
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

test("a colloquial time that was accepted is still held when the name arrives", async () => {
  reply = "عندي 3:00 مساءً بكرة. تحب أحجزهولك؟";
  action = "reply";
  slot = null;
  await say("عايز أحجز");

  reply = "الميعاد ده متاح. اسم حضرتك إيه؟";
  action = "book-something";
  slot = { start_at: `${TOMORROW}T15:00:00`, end_at: `${TOMORROW}T15:30:00` };
  const accepted = await say("3 بعد الضهر");
  assert.doesNotMatch(accepted, /مش هقدر أحجز|not available/i, `the engine accepted this time, so the case is about the hold: ${accepted}`);

  reply = "تم حجز موعدك.";
  action = "reply";
  slot = null;
  const named = await say("منى");
  const rows = listAppointments({ clinicId: clinic.id }).filter((r) => r.phone.replace(/\D/g, "").endsWith(phone.slice(-9)));
  assert.equal(
    rows.length,
    1,
    `the accepted time was forgotten on the name turn: accepted «${accepted}», then «${named}» wrote ${JSON.stringify(rows.map((r) => r.start_at))}`,
  );
  assert.equal(rows[0].start_at, `${TOMORROW}T15:00:00`, `the held time is the accepted one: ${JSON.stringify(rows[0])}`);
});
