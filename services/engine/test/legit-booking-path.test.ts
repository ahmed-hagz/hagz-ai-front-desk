/**
 * The legitimate booking, end to end, with the invented-slot rule switched on (2026-12-10).
 *
 * The rule exists to stop the bot inventing times. It must never stand between a patient and a
 * booking the patient actually asked for. This walks one conversation over the same HTTP endpoint
 * the WhatsApp gateway uses, and checks the two halves of the rule:
 *
 *   1. A time the engine offered, named back by the patient («خليها 9 الصبح»), books.
 *   2. A time the patient states that was never offered books too — that is a normal booking.
 *
 * The model is a stub: the live budget is spent today, so this proves the engine's gates, not the
 * model's Arabic. Every gate the booking passes is named in the test below.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type AddressInfo, type Server } from "node:http";
import request from "supertest";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { getClinic, upsertClinic } from "../src/db/clinic.js";
import { getConversationState } from "../src/db/conversationState.js";
import { listAppointments } from "../src/db/appointment.js";
import { createApp } from "../src/server.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-legit-"));
process.env.DB_PATH = path.join(work, "legit.db");
process.env.LLM_API_KEY = "test-key";
process.env.INTERNAL_API_TOKEN = "test-internal-token";
process.env.LLM_RETRY_MAX_MS = "200";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "18:00"]];
  return acc;
}, {});

function tomorrow(): string {
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });
  return new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

let llm: Server | undefined;

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += String(c);
    });
    req.on("end", () => {
      const slot = (hhmm: string) => {
        const [h, m] = hhmm.split(":").map(Number);
        const endMinutes = h * 60 + m + 30;
        const end = `${String(Math.floor(endMinutes / 60)).padStart(2, "0")}:${String(endMinutes % 60).padStart(2, "0")}`;
        return { start_at: `${tomorrow()}T${hhmm}:00`, end_at: `${tomorrow()}T${end}:00` };
      };
      // Match the patient's last message, never the whole request: the system prompt mentions
      // names and confirmations, and matching it made the stub answer before the patient spoke.
      let lastUser = "";
      try {
        const parsed = JSON.parse(body);
        const msgs = Array.isArray(parsed?.messages) ? parsed.messages : [];
        lastUser = String(msgs.filter((m: any) => m.role === "user").at(-1)?.content ?? "");
      } catch {
        lastUser = "";
      }
      const said = (s: string) => lastUser.includes(s);
      let reply: any;
      if (said("خليها 9") || said("اسمي") || said("أكد")) {
        reply = {
          intent: "book",
          confidence: 0.95,
          action: "book-something",
          slot: slot("09:00"),
          reply: said("أكد") ? "تم حجز موعدك" : "حاضر",
          patient_name: said("اسمي") ? "منى" : null,
          reason: null,
        };
      } else if (said("3 العصر")) {
        // A time the patient named that the engine never offered: a normal booking.
        reply = {
          intent: "book",
          confidence: 0.95,
          action: "book-something",
          slot: slot("15:00"),
          reply: "حاضر",
          patient_name: "سارة",
          reason: null,
        };
      } else {
        reply = {
          intent: "book",
          confidence: 0.95,
          action: "reply",
          slot: null,
          reply: "أكيد، متاح بكرة 9:00 صباحاً أو 9:30 صباحاً، تحب أحجزلك أنهي واحد؟",
          reason: null,
        };
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }));
    });
  });
  return new Promise((r) => llm!.listen(0, "127.0.0.1", () => r()));
}

function send(app: ReturnType<typeof createApp>, phone: string, text: string) {
  return request(app)
    .post("/internal/event")
    .set("x-internal-token", "test-internal-token")
    .send({
      type: "message.created",
      payload: { clinic_id: 1, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() },
    });
}

before(async () => {
  await startLlmStub();
  process.env.LLM_BASE_URL = `http://127.0.0.1:${(llm!.address() as AddressInfo).port}`;
  upsertClinic({ name: "عيادة النور", address: "شارع", working_hours: WORKING, slot_minutes: 30, doctors: [{ name: "طبيب العيادة", specialty: "عام" }], tz: "Africa/Cairo" });
});

after(() => {
  resetDbInstance();
  if (llm) llm.close();
  rmSync(work, { recursive: true, force: true });
});

test("offer, patient names the offered time, name, confirm — booked", async (t) => {
  // Pinned to 19:00 Cairo on a Wednesday (2026-12-16): after closing, so today has no slots left
  // and the engine's offer is tomorrow's. On the real clock this test read "tomorrow" from the
  // wall clock while the engine, between midnight and opening, rightly offered the same day it
  // was already in — and the two disagreed once the run crossed midnight (2026-12-13).
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-16T17:00:00Z") });
  const app = createApp();
  const phone = "01200000091";

  // Gate 1: the engine's offer is recorded (flows.ts sanitizeOfferedTimes -> onOffer).
  const offer = await send(app, phone, "عايز أحجز");
  assert.equal(offer.status, 200);
  const offered = (getConversationState(phone, getClinic()!.id)?.context as any)?.offeredSlots;
  assert.equal(offered?.day, tomorrow());
  assert.ok(offered.times.includes("09:00"), JSON.stringify(offered));

  // Gate 2: the patient names a time the engine offered -> judgeProposedSlot says "offered".
  // Gate 3: revalidateSlot passes it (grid, clock, no conflict).
  const pick = await send(app, phone, "خليها 9 الصبح");
  assert.equal(pick.status, 200);
  assert.doesNotMatch(String((pick.body as any)?.reply ?? ""), /مش هقدر أحجز|مش من اللي عرضته/);

  // Gate 4: the name guard does not ask again once the name arrives.
  const named = await send(app, phone, "اسمي منى");
  assert.equal(named.status, 200);
  assert.doesNotMatch(String((named.body as any)?.reply ?? ""), /ما اسمك|اسمك الكريم/);

  // Gate 5: explicit confirmation, then commitBooking revalidates once more before the write.
  const done = await send(app, phone, "أيوه أكد");
  assert.equal(done.status, 200);

  const appts = listAppointments({ clinicId: getClinic()!.id });
  assert.equal(appts.length, 1, `expected one appointment, got ${JSON.stringify(appts)}`);
  assert.equal(appts[0].start_at, `${tomorrow()}T09:00:00`);
  assert.equal(appts[0].name, "منى");
  assert.equal(getConversationState(phone, getClinic()!.id)?.state, "done");
  t.mock.timers.reset();
});

test("a time the patient states that was never offered still books", async (t) => {
  // Same pinned evening clock as the test above, so "tomorrow" means one thing to the test and to
  // the engine whatever hour the suite runs at (2026-12-13).
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-16T17:00:00Z") });
  const app = createApp();
  const phone = "01200000092";

  await send(app, phone, "عايز أحجز");
  const off = (getConversationState(phone, getClinic()!.id)?.context as any)?.offeredSlots;

  assert.ok(!off.times.includes("15:00"), `15:00 was offered: ${JSON.stringify(off)}`);

  const pick = await send(app, phone, "خليها 3 العصر");
  assert.equal(pick.status, 200);
  assert.doesNotMatch(String((pick.body as any)?.reply ?? ""), /مش هقدر أحجز|مش من اللي عرضته/);

  const appts = listAppointments({ clinicId: getClinic()!.id }).filter((a) => a.phone === phone);
  assert.equal(appts.length, 1, "the patient's own stated time was refused");
  assert.equal(appts[0].start_at, `${tomorrow()}T15:00:00`);
  t.mock.timers.reset();
});
