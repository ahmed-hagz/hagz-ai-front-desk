/**
 * Restart survival (2026-12-09).
 *
 * Everything the bot decides has to survive a restart, a redeploy or a crash: the
 * conversation it was in the middle of, the slot it offered, and a chat staff had taken
 * over. The in-memory session map is a cache, never the record.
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
import { getConversationState, setHumanTakeover } from "../src/db/conversationState.js";
import { listAppointments } from "../src/db/appointment.js";
import { createApp, clearSessionsForTest } from "../src/server.js";
import { listAvailableSlots } from "../src/booking.js";
import { parseTargetDate } from "../src/flows.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-restart-"));
process.env.DB_PATH = path.join(work, "restart.db");
process.env.LLM_API_KEY = "test-key";
process.env.INTERNAL_API_TOKEN = "test-internal-token";
process.env.LLM_RETRY_MAX_MS = "200";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "18:00"]];
  return acc;
}, {});

let llm: Server | undefined;
function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      // The stub proposes the slot the engine actually offered, because that is what a model
      // echoing the patient's "الموعد ده تمام" would do. It used to propose 2036-08-09T10:00:00 —
      // a time nobody was ever shown — and the engine booked it, so the test was passing on the
      // invented-slot hole. What the test asserts is unchanged (2026-12-10).
      const c = getClinic();
      const tomorrow = parseTargetDate("بكرة", "Africa/Cairo")!.date;
      const offered = c ? listAvailableSlots(tomorrow, c) : [];
      const pick = offered[0] ?? { start_at: "2036-08-09T10:00:00", end_at: "2036-08-09T10:20:00" };
      const reply = {
        intent: "book",
        confidence: 0.95,
        action: "book-something",
        slot: { start_at: pick.start_at, end_at: pick.end_at },
        reply: "حاضر",
        reason: null,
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
  await startLlmStub();
  process.env.LLM_BASE_URL = `http://127.0.0.1:${(llm!.address() as AddressInfo).port}`;
  upsertClinic({ name: "عيادة الاستمرارية", address: "شارع", working_hours: WORKING, slot_minutes: 20, doctors: [{ name: "طبيب العيادة", specialty: "عام" }], tz: "Africa/Cairo" });
});

after(() => {
  resetDbInstance();
  if (llm) llm.close();
  rmSync(work, { recursive: true, force: true });
});

test("a booking in progress survives a restart and still completes", async () => {
  const app = createApp();
  const phone = "01200000001";

  const first = await send(app, phone, "عايز أحجز بكرة الصبح");
  assert.equal(first.status, 200);
  const stateBefore = getConversationState(phone, getClinic()!.id);
  assert.ok(stateBefore, "the conversation was never persisted");
  assert.ok(
    (stateBefore!.context as any)?.history?.length >= 2,
    "no history was written to the database",
  );

  // Restart: the session cache is gone, the database is reopened.
  clearSessionsForTest();
  resetDbInstance();
  getDbInstance();
  const appAfterRestart = createApp();

  for (const text of ["الموعد ده تمام", "اسمي منى", "أيوه أكد"]) {
    const r = await send(appAfterRestart, phone, text);
    assert.equal(r.status, 200);
  }

  const appts = listAppointments({ clinicId: getClinic()!.id });
  assert.equal(appts.length, 1, "the booking was lost across the restart");
  assert.equal(appts[0].status, "confirmed");
});

test("a chat staff took over stays theirs after a restart", async () => {
  const app = createApp();
  const phone = "01200000002";
  const clinicId = getClinic()!.id;

  await send(app, phone, "السلام عليكم");
  setHumanTakeover(phone, true, clinicId);

  clearSessionsForTest();
  resetDbInstance();
  getDbInstance();
  const appAfterRestart = createApp();

  const res = await send(appAfterRestart, phone, "ممكن أتكلم مع حد؟");
  assert.equal(res.status, 200);
  // One holding line, then silence (2026-12-10): the takeover still owns the chat, and the
  // patient is told so once instead of hearing nothing at all.
  assert.equal(res.body.reply, "وصلت رسالتك، وفريق العيادة هيرد عليك هنا.", "the first message after a takeover gets the holding line");
  const again = await send(appAfterRestart, phone, "ممكن حد يرد؟");
  assert.equal(again.body.reply, "", "the bot answered a chat that staff own");
  assert.equal(getConversationState(phone, clinicId)?.human_takeover, true);
});

test("a message that arrives while staff own the chat is still counted after a restart", async () => {
  const { listNotifications } = await import("../src/db/notification.js");
  const app = createApp();
  const phone = "01200000003";
  const clinicId = getClinic()!.id;

  await send(app, phone, "السلام عليكم");
  setHumanTakeover(phone, true, clinicId);

  // Restart: sessions dropped, connection reopened, a fresh app.
  clearSessionsForTest();
  resetDbInstance();
  getDbInstance();
  const appAfterRestart = createApp();

  const res = await send(appAfterRestart, phone, "ممكن حد يرد عليا؟");
  assert.equal(res.body.reply, "وصلت رسالتك، وفريق العيادة هيرد عليك هنا.", "the first message after a takeover gets the holding line");

  const waiting = listNotifications(clinicId, { limit: 50 }).filter(
    (n) => n.kind === "takeover" && (n.phone ?? "").startsWith(phone),
  );
  assert.ok(waiting.length >= 1, "the patient's message was not queued for staff after the restart");
  assert.ok(
    String(waiting[0].message ?? "").includes("ممكن حد يرد عليا"),
    "the queued message should be the one the patient sent",
  );
});

test("a chat handed back after a restart is the bot's again", async () => {
  // Class 1 rotation: the queue survives the restart (covered above), but the hand-back has to
  // work afterwards too, or the chat stays parked with staff for ever.
  const app = createApp();
  const phone = "01200000004";
  const clinicId = getClinic()!.id;

  await send(app, phone, "السلام عليكم");
  setHumanTakeover(phone, true, clinicId);

  clearSessionsForTest();
  resetDbInstance();
  getDbInstance();
  const afterRestart = createApp();

  const during = await send(afterRestart, phone, "ممكن حد يرد عليا؟");
  assert.equal(during.body.reply, "وصلت رسالتك، وفريق العيادة هيرد عليك هنا.", "the first message after a takeover gets the holding line");

  setHumanTakeover(phone, false, clinicId);
  const resumed = await send(afterRestart, phone, "عايز أحجز");
  assert.ok(resumed.body.reply.trim().length > 0, "the bot stayed silent after staff handed the chat back");
});
