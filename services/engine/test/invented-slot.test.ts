/**
 * The invented-slot rule, end to end (2026-12-10).
 *
 * Live: the bot offered Saturday 12 December at 9:00, 9:30 and 10:00, the patient agreed, and the
 * model then proposed «12:30 مساءً اليوم» — a different time on the wrong day. Revalidation could
 * not stop it, because 12:30 is a real slot on the grid, so an appointment could land at a time
 * nobody had shown the patient.
 *
 * The rule: a time the patient states is a normal booking, offered or not. A time the model
 * proposes that the patient never said and the engine never offered is refused — and the patient
 * gets a re-offer in the same turn, never silence.
 *
 * This is the test the restart-survival fixture could not be: its stub used to propose a slot a
 * decade out and the engine booked it, which is the hole this file now pins shut.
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
import { setEngineNow } from "@ai-front-desk/contracts";
import { listAvailableSlots } from "../src/booking.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-invented-"));
process.env.DB_PATH = path.join(work, "invented.db");
process.env.LLM_API_KEY = "test-key";
process.env.INTERNAL_API_TOKEN = "test-internal-token";
process.env.LLM_RETRY_MAX_MS = "200";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "18:00"]];
  return acc;
}, {});

let llm: Server | undefined;


/** Tomorrow's last open slot: real on the grid, never among the three the engine offered. */
function invented() {
  const c = getClinic()!;
  const tomorrow = new Date(Date.parse(`${new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" })}T00:00:00Z`) + 86_400_000)
    .toISOString()
    .slice(0, 10);
  const slots = listAvailableSlots(tomorrow, c);
  const pick = slots[slots.length - 1];
  return { start_at: pick.start_at, end_at: pick.end_at };
}



function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      // The opener took the calendar path. Only its follow-up calls the model, which tries a
      // real, bookable slot that the engine never showed. Calendar revalidation alone cannot
      // detect that, so the invented-slot guard must refuse it.
      const reply = {
        intent: "book", confidence: 0.95, action: "book-something", slot: invented(),
        reply: "تم حجز موعدك", reason: null,
      };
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
  // Pinned (2026-12-16): this fixture needs several bookable hours TODAY, so it went red once the
  // afternoon ran out of slots. A fixed morning makes "today" a day with a full grid.
  setEngineNow(new Date("2026-12-15T07:00:00Z"));
  await startLlmStub();
  process.env.LLM_BASE_URL = `http://127.0.0.1:${(llm!.address() as AddressInfo).port}`;
  upsertClinic({ name: "عيادة الاستمرارية", address: "شارع", working_hours: WORKING, slot_minutes: 30, doctors: [{ name: "طبيب العيادة", specialty: "عام" }], tz: "Africa/Cairo" });
});

after(() => {
  setEngineNow(null);
  resetDbInstance();
  if (llm) llm.close();
  rmSync(work, { recursive: true, force: true });
});

test("a slot the model invents is refused, and the patient is re-offered instead of left waiting", async () => {
  const app = createApp();
  const phone = "01200000077";

  const first = await send(app, phone, "عايز أحجز");
  assert.equal(first.status, 200);
  const state = getConversationState(phone, getClinic()!.id);
  const offered = (state?.context as any)?.offeredSlots;
  assert.ok(offered?.day, "the engine's offer was not recorded, so there is nothing to hold the model to");
  assert.ok(offered.times.length >= 2, `expected at least two offered times, got ${JSON.stringify(offered)}`);

  // The model now proposes 2036-08-09T10:00:00 — a real grid slot, far outside anything offered.
  const second = await send(app, phone, "الموعد ده تمام");
  assert.equal(second.status, 200);

  const appts = listAppointments({ clinicId: getClinic()!.id });
  assert.equal(appts.length, 0, "the invented slot became an appointment");

  const reply = String((second.body as any)?.reply ?? "");
  assert.match(reply, /مش من اللي عرضته|مش هقدر أحجز/, `no refusal in the reply: ${reply}`);
  const reoffered = offered.times.some((t: string) => {
    const [h, m] = t.split(":").map(Number);
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return reply.includes(`${h12}:${String(m).padStart(2, "0")}`);
  });
  assert.ok(reoffered, `the refusal offered nothing real: ${reply}`);
  assert.equal(
    getConversationState(phone, getClinic()!.id)?.state,
    "choosing_slot",
    "the flow did not go back to picking a time",
  );
});
