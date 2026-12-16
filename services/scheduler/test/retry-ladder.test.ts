/**
 * Regression tests for the reminder retry ladder (2026-12-10).
 *
 * The old contract stopped after three attempts (six minutes) and called any 401 an
 * exhaustion. The new contract retries on a widening ladder until the appointment's own
 * start instant, ends the ladder there, and treats a wrong shared secret as its own
 * terminal configuration error.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { dispatchDueReminders, MAX_RETRY_DELAY_MS, retryDelayMs } from "../src/reminders.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-ladder-"));
process.env.DB_PATH = path.join(work, "test.db");
const GATEWAY = "http://gateway:3010";

function seedBase(): void {
  const db = getDbInstance();
  db.prepare(
    `INSERT INTO clinic (id, slug, name, address, phone, working_hours, slot_minutes, tz, reminder_leads, services, doctors, price_list)
     VALUES (1, 'clinic-1', 'عيادة النور', '٢٤ شارع التحرير', '+201001234567',
             '{"sat":[["11:00","19:00"]]}', 20, 'Africa/Cairo', '["86400","7200"]', '[]', '[]', '[]')`,
  ).run();
  db.prepare(
    `INSERT INTO customer (id, clinic_id, phone, name, language, created_at, last_activity_at)
     VALUES ('cust-1', 1, '+201000000000', 'تجريبي', 'ar', '2026-08-10T08:00:00.000Z', '2026-08-10T08:00:00.000Z')`,
  ).run();
  // 2026-08-15 10:00 Cairo = 07:00Z
  db.prepare(
    `INSERT INTO appointment (id, clinic_id, customer_id, phone, name, reason, start_at, end_at, status, source, created_at, updated_at)
     VALUES ('appt-far', 1, 'cust-1', '+201000000000', 'تجريبي', NULL, '2026-08-15T10:00:00', '2026-08-15T10:20:00', 'confirmed', 'whatsapp',
             '2026-08-10T08:00:00.000Z', '2026-08-10T08:00:00.000Z')`,
  ).run();
  // 2026-08-10 09:30 Cairo = 06:30Z — already started by 10:00Z.
  db.prepare(
    `INSERT INTO appointment (id, clinic_id, customer_id, phone, name, reason, start_at, end_at, status, source, created_at, updated_at)
     VALUES ('appt-past', 1, 'cust-1', '+201000000001', 'تجريبي', NULL, '2026-08-10T09:30:00', '2026-08-10T09:50:00', 'confirmed', 'whatsapp',
             '2026-08-10T08:00:00.000Z', '2026-08-10T08:00:00.000Z')`,
  ).run();
  // 2026-08-10 09:00 Cairo = 06:00Z — starts exactly at the dispatch instant below.
  db.prepare(
    `INSERT INTO appointment (id, clinic_id, customer_id, phone, name, reason, start_at, end_at, status, source, created_at, updated_at)
     VALUES ('appt-now', 1, 'cust-1', '+201000000002', 'تجريبي', NULL, '2026-08-10T09:00:00', '2026-08-10T09:20:00', 'confirmed', 'whatsapp',
             '2026-08-10T08:00:00.000Z', '2026-08-10T08:00:00.000Z')`,
  ).run();
}

function seedReminder(id: string, appointmentId: string, scheduledFor: string): void {
  getDbInstance()
    .prepare(
      `INSERT INTO reminder (id, clinic_id, appointment_id, scheduled_for, status, sent_at, run_after)
       VALUES (?, 1, ?, ?, 'pending', NULL, NULL)`,
    )
    .run(id, appointmentId, scheduledFor);
}

function row(id: string) {
  return getDbInstance()
    .prepare("SELECT status, attempt_count, sent_at, failed_at, failure_code, next_attempt_at, delivery_mode FROM reminder WHERE id = ?")
    .get(id) as any;
}

after(() => {
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

seedBase();

test("L1 — the ladder is 2, 5, 10 then 30 minutes, capped", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 9].map(retryDelayMs), [120_000, 300_000, 600_000, 1_800_000, 1_800_000, 1_800_000]);
  assert.equal(MAX_RETRY_DELAY_MS, 1_800_000);
});

test("L2 — a gateway down for twelve minutes still delivers, well past the old six-minute cutoff", async () => {
  getDbInstance().prepare("DELETE FROM reminder").run();
  seedReminder("l-recover", "appt-far", "2026-08-10T09:00:00.000Z");
  const calls: string[] = [];
  const fetchImpl = (async (_url: string, init: { body: string }) => {
    const at = new Date().toISOString();
    calls.push(at);
    return calls.length <= 3
      ? Response.json({ error: "send_failed" }, { status: 502 })
      : Response.json({ ok: true, sent: "text" }, { status: 200 });
  }) as unknown as typeof fetch;

  const tick = (now: string) => dispatchDueReminders({ gatewayUrl: GATEWAY, now, fetchImpl });
  await tick("2026-08-10T10:00:00.000Z"); // attempt 1, next 10:02
  await tick("2026-08-10T10:02:00.000Z"); // attempt 2, next 10:07
  await tick("2026-08-10T10:07:00.000Z"); // attempt 3, next 10:17
  const between = row("l-recover");
  assert.equal(between.status, "pending", "the reminder was abandoned after three attempts");
  assert.equal(between.failure_code, null);
  await tick("2026-08-10T10:12:00.000Z"); // not yet due on the ladder
  assert.equal(calls.length, 3, "a retry fired before its ladder rung");
  const done = await tick("2026-08-10T10:17:00.000Z"); // attempt 4 succeeds
  assert.equal(done.sent, 1);
  assert.equal(calls.length, 4);
  const final = row("l-recover");
  assert.equal(final.status, "sent");
  assert.equal(final.failure_code, null);
});

test("L3 — after the ladder reaches its cap the next rung is 30 minutes out", async () => {
  getDbInstance().prepare("DELETE FROM reminder").run();
  seedReminder("l-cap", "appt-far", "2026-08-10T09:00:00.000Z");
  const fetchImpl = (async () => Response.json({ error: "send_failed" }, { status: 502 })) as unknown as typeof fetch;
  const tick = (now: string) => dispatchDueReminders({ gatewayUrl: GATEWAY, now, fetchImpl });
  await tick("2026-08-10T10:00:00.000Z");
  await tick("2026-08-10T10:02:00.000Z");
  await tick("2026-08-10T10:07:00.000Z");
  await tick("2026-08-10T10:17:00.000Z");
  const r = row("l-cap");
  assert.equal(r.attempt_count, 4);
  assert.equal(r.next_attempt_at, "2026-08-10T10:47:00.000Z", "the retry delay is not capped at 30 minutes");
});

test("L4 — a reminder for an appointment that has already started is never sent", async () => {
  getDbInstance().prepare("DELETE FROM reminder").run();
  seedReminder("l-past", "appt-past", "2026-08-10T06:00:00.000Z");
  let calls = 0;
  const fetchImpl = (async () => { calls++; return Response.json({ ok: true }); }) as unknown as typeof fetch;
  const result = await dispatchDueReminders({ gatewayUrl: GATEWAY, now: "2026-08-10T10:00:00.000Z", fetchImpl });
  assert.equal(calls, 0, "a reminder was sent after the appointment had started");
  assert.equal(result.sent, 0);
  const r = row("l-past");
  assert.equal(r.status, "superseded");
  assert.equal(r.failure_code, "appointment_elapsed");
  assert.equal(r.delivery_mode, "expired", "an elapsed appointment must not read as a refusal");
  assert.equal(r.sent_at, null);
});

test("L5 — the ladder stops at the appointment instant, not after it", async () => {
  getDbInstance().prepare("DELETE FROM reminder").run();
  seedReminder("l-edge", "appt-now", "2026-08-10T05:55:00.000Z");
  let calls = 0;
  const fetchImpl = (async () => { calls++; return Response.json({ error: "send_failed" }, { status: 502 }); }) as unknown as typeof fetch;
  await dispatchDueReminders({ gatewayUrl: GATEWAY, now: "2026-08-10T05:58:00.000Z", fetchImpl });
  assert.equal(calls, 1);
  assert.equal(row("l-edge").next_attempt_at, "2026-08-10T06:00:00.000Z", "the last rung should land at the appointment");
  // 06:00Z is 09:00 Cairo: the appointment has started, so nothing more is sent.
  await dispatchDueReminders({ gatewayUrl: GATEWAY, now: "2026-08-10T06:00:00.000Z", fetchImpl });
  assert.equal(calls, 1, "a reminder was sent at or after the appointment instant");
  assert.equal(row("l-edge").failure_code, "appointment_elapsed");
});

test("L6 — a 401 is terminal on the first attempt, logged loudly, and the log holds no secret or phone", async () => {
  getDbInstance().prepare("DELETE FROM reminder").run();
  seedReminder("l-auth", "appt-far", "2026-08-10T09:00:00.000Z");
  const token = "scheduler-secret-value-should-never-be-logged";
  const previousToken = process.env.INTERNAL_API_TOKEN;
  process.env.INTERNAL_API_TOKEN = token;
  const logged: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
  let calls = 0;
  const fetchImpl = (async () => { calls++; return Response.json({ error: "unauthorized" }, { status: 401 }); }) as unknown as typeof fetch;
  try {
    await dispatchDueReminders({ gatewayUrl: GATEWAY, now: "2026-08-10T10:00:00.000Z", fetchImpl });
    await dispatchDueReminders({ gatewayUrl: GATEWAY, now: "2026-08-10T10:02:00.000Z", fetchImpl });
  } finally {
    console.error = originalError;
    if (previousToken === undefined) delete process.env.INTERNAL_API_TOKEN;
    else process.env.INTERNAL_API_TOKEN = previousToken;
  }
  assert.equal(calls, 1, "a 401 was retried");
  const r = row("l-auth");
  assert.equal(r.status, "superseded");
  assert.equal(r.failure_code, "auth_failed");
  assert.equal(r.attempt_count, 1);
  const joined = logged.join("\n");
  assert.ok(joined.length > 0, "a wrong shared secret was not logged at all");
  assert.ok(!joined.includes(token), "the shared secret appeared in the log");
  assert.ok(!joined.includes("+201000000000"), "the patient number appeared in the log");
  assert.ok(!joined.includes("تجريبي"), "the patient name appeared in the log");
});
