/**
 * Independent verification, round 2 — reminder retry ladder (2026-12-10).
 *
 * Written against the fixed contract without using the author's new exports, so the
 * behaviour is proven through dispatchDueReminders alone.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { dispatchDueReminders } from "../src/reminders.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-r2-sched-"));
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
  // starts 2026-08-15 10:00 Cairo = 07:00Z
  db.prepare(
    `INSERT INTO appointment (id, clinic_id, customer_id, phone, name, reason, start_at, end_at, status, source, created_at, updated_at)
     VALUES ('appt-far', 1, 'cust-1', '+201000000000', 'تجريبي', NULL, '2026-08-15T10:00:00', '2026-08-15T10:20:00', 'confirmed', 'whatsapp',
             '2026-08-10T08:00:00.000Z', '2026-08-10T08:00:00.000Z')`,
  ).run();
  // starts 2026-08-10 10:30 Cairo = 07:30Z
  db.prepare(
    `INSERT INTO appointment (id, clinic_id, customer_id, phone, name, reason, start_at, end_at, status, source, created_at, updated_at)
     VALUES ('appt-soon', 1, 'cust-1', '+201000000001', 'تجريبي', NULL, '2026-08-10T10:30:00', '2026-08-10T10:50:00', 'confirmed', 'whatsapp',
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

const row = (id: string) =>
  getDbInstance()
    .prepare("SELECT status, attempt_count, sent_at, failed_at, failure_code, next_attempt_at, delivery_mode FROM reminder WHERE id = ?")
    .get(id) as any;

after(() => {
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

seedBase();

test("L12 — a gateway down for twelve minutes still delivers the reminder", async () => {
  getDbInstance().prepare("DELETE FROM reminder").run();
  seedReminder("l12", "appt-far", "2026-08-10T09:00:00.000Z");
  const attempts: string[] = [];
  let gatewayUp = false;
  const fetchImpl = (async () => {
    attempts.push("call");
    if (!gatewayUp) return Response.json({ error: "send_failed" }, { status: 502 });
    return Response.json({ ok: true, sent: "text" }, { status: 200 });
  }) as unknown as typeof fetch;
  const tick = (now: string) => dispatchDueReminders({ gatewayUrl: GATEWAY, now, fetchImpl });

  await tick("2026-08-10T10:00:00.000Z"); // attempt 1 fails
  await tick("2026-08-10T10:02:00.000Z"); // attempt 2 fails
  await tick("2026-08-10T10:07:00.000Z"); // attempt 3 fails
  const mid = row("l12");
  assert.equal(mid.status, "pending", `abandoned after three attempts: ${JSON.stringify(mid)}`);
  assert.equal(mid.failure_code, null);
  // The gateway comes back twelve minutes in. Nothing is due until the next rung.
  gatewayUp = true;
  await tick("2026-08-10T10:12:00.000Z");
  assert.equal(attempts.length, 3, "a retry fired before its ladder rung");
  const done = await tick("2026-08-10T10:17:00.000Z");
  assert.equal(done.sent, 1, "the reminder never went out after the outage");
  const final = row("l12");
  assert.equal(final.status, "sent");
  assert.ok(final.sent_at, "sent_at was not recorded");
});

test("LSTART — nothing is sent at or after the appointment start", async () => {
  getDbInstance().prepare("DELETE FROM reminder").run();
  seedReminder("lstart", "appt-soon", "2026-08-10T06:00:00.000Z");
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    return Response.json({ error: "send_failed" }, { status: 502 });
  }) as unknown as typeof fetch;
  // 07:29Z is one minute before the 07:30Z appointment.
  await dispatchDueReminders({ gatewayUrl: GATEWAY, now: "2026-08-10T07:29:00.000Z", fetchImpl });
  assert.equal(calls, 1);
  // 07:30Z: the appointment has started.
  await dispatchDueReminders({ gatewayUrl: GATEWAY, now: "2026-08-10T07:30:00.000Z", fetchImpl });
  assert.equal(calls, 1, "a reminder was sent at the appointment instant");
  await dispatchDueReminders({ gatewayUrl: GATEWAY, now: "2026-08-10T09:00:00.000Z", fetchImpl });
  assert.equal(calls, 1, "a reminder was sent long after the appointment started");
  const r = row("lstart");
  assert.equal(r.status, "superseded");
  assert.equal(r.failure_code, "appointment_elapsed");
  assert.equal(r.sent_at, null);
});

test("L401 — a wrong shared secret is terminal on the first attempt and the log holds no secret or patient data", async () => {
  getDbInstance().prepare("DELETE FROM reminder").run();
  seedReminder("l401", "appt-far", "2026-08-10T09:00:00.000Z");
  const token = "scheduler-secret-value-should-never-be-logged";
  const previousToken = process.env.INTERNAL_API_TOKEN;
  process.env.INTERNAL_API_TOKEN = token;
  const logged: string[] = [];
  const origError = console.error;
  const origWarn = console.warn;
  const origLog = console.log;
  console.error = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
  console.warn = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
  console.log = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
  let calls = 0;
  const fetchImpl = (async () => { calls++; return Response.json({ error: "unauthorized" }, { status: 401 }); }) as unknown as typeof fetch;
  try {
    await dispatchDueReminders({ gatewayUrl: GATEWAY, now: "2026-08-10T10:00:00.000Z", fetchImpl });
    await dispatchDueReminders({ gatewayUrl: GATEWAY, now: "2026-08-10T10:02:00.000Z", fetchImpl });
    await dispatchDueReminders({ gatewayUrl: GATEWAY, now: "2026-08-10T10:07:00.000Z", fetchImpl });
  } finally {
    console.error = origError;
    console.warn = origWarn;
    console.log = origLog;
    if (previousToken === undefined) delete process.env.INTERNAL_API_TOKEN;
    else process.env.INTERNAL_API_TOKEN = previousToken;
  }
  assert.equal(calls, 1, "a 401 was retried");
  const r = row("l401");
  assert.equal(r.status, "superseded");
  assert.equal(r.failure_code, "auth_failed");
  assert.equal(r.attempt_count, 1);
  assert.equal(r.sent_at, null);
  const joined = logged.join("\n");
  assert.ok(joined.length > 0, "a wrong shared secret was not logged at all");
  assert.ok(!joined.includes(token), "the shared secret appeared in the log");
  assert.ok(!joined.includes("+201000000000"), "the patient number appeared in the log");
  assert.ok(!joined.includes("تجريبي"), "the patient name appeared in the log");
});

test("LTZ — a reminder for a long-past appointment stops even if the clinic zone is unusable", async () => {
  getDbInstance().prepare("DELETE FROM reminder").run();
  seedReminder("ltz", "appt-far", "2026-08-10T09:00:00.000Z");
  // A clinic row whose tz cannot be resolved: the deadline must not become "never".
  getDbInstance().prepare("UPDATE clinic SET tz = '' WHERE id = 1").run();
  let calls = 0;
  const fetchImpl = (async () => { calls++; return Response.json({ error: "send_failed" }, { status: 502 }); }) as unknown as typeof fetch;
  try {
    // A year after the appointment, an unresolvable zone must not keep the row retrying.
    await dispatchDueReminders({ gatewayUrl: GATEWAY, now: "2027-08-10T10:00:00.000Z", fetchImpl });
    const r = row("ltz");
    assert.equal(r.status, "superseded",
      `a reminder for a year-old appointment is still pending (failure_code=${r.failure_code}) - the deadline became unbounded`);
  } finally {
    getDbInstance().prepare("UPDATE clinic SET tz = 'Africa/Cairo' WHERE id = 1").run();
  }
});
