/**
 * A time the engine refused out loud is never the time the name turn writes (2026-12-16, verifier).
 *
 * Reproduced with two patients on one clinic, clock pinned to Tuesday 15 December 09:00 Cairo.
 * Patient A takes tomorrow 3:00 PM. Patient B then answers a time-only «3 العصر»: the engine refuses
 * out loud — «معلش، مش هقدر أحجز 3:00 مساءً، الوقت ده مش متاح. يوم الثلاثاء 15 ديسمبر عندي ...» — and
 * the name turn then writes 2026-12-15T15:00 and confirms «اليوم الساعة 3:00 مساءً». So the hour the
 * engine refused is the hour it books, one turn later, on a day the refusal itself named.
 *
 * The rule pinned here: once a time has been refused in a sentence the patient received, the name turn
 * may not write that clock.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r78-"));
process.env.DB_PATH = path.join(work, "r78.db");
process.env.LLM_API_KEY = "test-key";
process.env.INTERNAL_API_TOKEN = "r78-internal-token";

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
      res.end(
        JSON.stringify({
          choices: [
            { message: { content: JSON.stringify({ intent: "booking", confidence: 0.9, action, reply, slot, patient_name: null }) } },
          ],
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

async function say(phone: string, text: string): Promise<string> {
  const res = await request(app)
    .post("/internal/event")
    .set("x-internal-token", "r78-internal-token")
    .send({ type: "message.created", payload: { clinic_id: clinic.id, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() } });
  assert.equal(res.status, 200);
  return String((res.body as { reply?: string }).reply ?? "");
}

/** The clock a refusal names, normalised to 24h so it can be compared with a stored start_at. */
const refusedClock = (t: string): string | null => {
  const m = t.match(/(?:مش هقدر أحجز|can't book)\s*(\d{1,2}):(\d{2})([^\d]{0,14})/i);
  if (!m) return null;
  let hour = Number(m[1]);
  const tail = (m[3] ?? "").toLowerCase();
  const pm = /مساء|م\b|pm/.test(tail);
  const am = /صباح|ص\b|am/.test(tail);
  if (pm && hour < 12) hour += 12;
  if (am && hour === 12) hour = 0;
  return `${String(hour).padStart(2, "0")}:${m[2]}`;
};

before(async () => {
  setEngineNow(new Date("2026-12-15T07:00:00Z")); // 09:00 Cairo
  await startLlmStub();
  getDbInstance();
  app = createApp();
  clinic = upsertClinic({
    name: "El Shifa Clinic",
    address: "12 El Geish Street, Cairo",
    phone: "+201000000123",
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

test("a time refused out loud is never the time the name turn writes", async () => {
  // Patient A takes tomorrow 3:00 PM, so B's 3:00 PM is genuinely taken.
  const a = "201001594001";
  reply = "عندي 3:00 مساءً بكرة. تحب أحجزهولك؟";
  action = "reply";
  slot = null;
  await say(a, "عايز أحجز");
  reply = "الميعاد ده متاح. اسم حضرتك إيه؟";
  action = "book-something";
  slot = { start_at: `${TOMORROW}T15:00:00`, end_at: `${TOMORROW}T15:30:00` };
  await say(a, "الساعة 3 مساءً");
  reply = "تم حجز موعدك.";
  action = "reply";
  slot = null;
  await say(a, "أحمد");
  assert.equal(listAppointments({ clinicId: clinic.id }).filter((x) => x.phone.replace(/\D/g, "").endsWith(a.slice(-9))).length, 1, "patient A booked");

  // Patient B names the same hour with no day.
  const b = "201001594002";
  reply = "عندي 3:00 مساءً بكرة. تحب أحجزهولك؟";
  action = "reply";
  slot = null;
  await say(b, "عايز أحجز");
  reply = "الميعاد ده متاح. اسم حضرتك إيه؟";
  action = "book-something";
  slot = { start_at: `${TOMORROW}T15:00:00`, end_at: `${TOMORROW}T15:30:00` };
  const answer = await say(b, "3 العصر");
  reply = "تم حجز موعدك.";
  action = "reply";
  slot = null;
  const named = await say(b, "منى");

  const allRows = listAppointments({ clinicId: clinic.id }).map((r) => `${r.phone}|${r.start_at}`);
  appendFileSync("/tmp/r78-diag.txt", JSON.stringify({ answer, named, allRows, b, refusedProbe: refusedClock(answer) }) + "\n");
  const refusedAt = refusedClock(answer);
  assert.ok(refusedAt, `the engine refuses this hour out loud, so the case is about what happens next: ${answer}`);
  const rows = listAppointments({ clinicId: clinic.id }).filter((x) => x.phone.replace(/\D/g, "").endsWith(b.slice(-9)));
  const written = rows.filter((r) => r.start_at.slice(11, 16) === refusedAt);
  assert.equal(
    written.length,
    0,
    `the refused hour was written on the name turn: refused ${refusedAt} in «${answer}», then «${named}» wrote ${JSON.stringify(rows.map((r) => r.start_at))}`,
  );
});
