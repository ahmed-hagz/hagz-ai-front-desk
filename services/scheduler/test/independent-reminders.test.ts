/**
 * Independent verification — scheduler reminder dispatch (2026-12-10).
 *
 * Fresh-eyes cases around the new bounded-retry claim: what the dispatcher does when the
 * gateway answers 200 with a non-ok body, when a transient failure later succeeds, when the
 * shared secret is wrong, and whether the backoff window is actually respected.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import { dispatchDueReminders } from "../src/reminders.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-indep-sched-"));
process.env.DB_PATH = path.join(work, "test.db");

const APPT = "appt-indep";
const NOW = "2026-08-10T10:00:00.000Z";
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
  db.prepare(
    `INSERT INTO appointment (id, clinic_id, customer_id, phone, name, reason, start_at, end_at, status, source, created_at, updated_at)
     VALUES ('${APPT}', 1, 'cust-1', '+201000000000', 'تجريبي', NULL, '2026-08-15T10:00:00', '2026-08-15T10:20:00', 'confirmed', 'whatsapp',
             '2026-08-10T08:00:00.000Z', '2026-08-10T08:00:00.000Z')`,
  ).run();
}

function seedReminder(id: string, scheduledFor = "2026-08-10T09:00:00.000Z"): void {
  getDbInstance()
    .prepare(
      `INSERT INTO reminder (id, clinic_id, appointment_id, scheduled_for, status, sent_at, run_after)
       VALUES (?, 1, ?, ?, 'pending', NULL, NULL)`,
    )
    .run(id, APPT, scheduledFor);
}

function row(id: string) {
  return getDbInstance()
    .prepare("SELECT status, attempt_count, sent_at, failed_at, failure_code, next_attempt_at FROM reminder WHERE id = ?")
    .get(id) as any;
}

after(() => {
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

seedBase();

test("S1 — a 200 whose body is not ok is not treated as delivered", async () => {
  getDbInstance().prepare("DELETE FROM reminder").run();
  seedReminder("s1");
  const fetchImpl = (async () => Response.json({ ok: false }, { status: 200 })) as unknown as typeof fetch;
  await dispatchDueReminders({ gatewayUrl: GATEWAY, now: NOW, fetchImpl });
  const r = row("s1");
  assert.equal(r.status, "pending", "an unconfirmed body marked the reminder sent");
  assert.equal(r.sent_at, null);
  assert.equal(r.attempt_count, 1);
});

test("S2 — a transient failure that later succeeds is sent once, on attempt two", async () => {
  getDbInstance().prepare("DELETE FROM reminder").run();
  seedReminder("s2");
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    return calls === 1
      ? Response.json({ error: "send_failed" }, { status: 502 })
      : Response.json({ ok: true, sent: "text" }, { status: 200 });
  }) as unknown as typeof fetch;

  await dispatchDueReminders({ gatewayUrl: GATEWAY, now: NOW, fetchImpl });
  assert.equal(row("s2").status, "pending");
  // Inside the backoff window: no second attempt.
  await dispatchDueReminders({ gatewayUrl: GATEWAY, now: "2026-08-10T10:01:00.000Z", fetchImpl });
  assert.equal(calls, 1, "the backoff window was ignored");
  // Past it: the second attempt succeeds.
  await dispatchDueReminders({ gatewayUrl: GATEWAY, now: "2026-08-10T10:02:00.000Z", fetchImpl });
  const r = row("s2");
  assert.equal(r.status, "sent");
  assert.equal(r.attempt_count, 2);
  assert.ok(r.sent_at, "sent_at was not recorded");
});

test("S3 — a wrong shared secret fails fast with its own auth_failed code", async () => {
  getDbInstance().prepare("DELETE FROM reminder").run();
  seedReminder("s3");
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }) as unknown as typeof fetch;
  await dispatchDueReminders({ gatewayUrl: GATEWAY, now: NOW, fetchImpl });
  await dispatchDueReminders({ gatewayUrl: GATEWAY, now: "2026-08-10T10:02:00.000Z", fetchImpl });
  await dispatchDueReminders({ gatewayUrl: GATEWAY, now: "2026-08-10T10:06:00.000Z", fetchImpl });
  const r = row("s3");
  // UPDATED 2026-12-10 by the author, on the reviewer's finding 4: a 401 is a configuration
  // error, not a transient one. One attempt, a distinct code, and no generic exhaustion.
  assert.equal(calls, 1, "a 401 must not be retried");
  assert.equal(r.attempt_count, 1);
  assert.equal(r.status, "superseded");
  assert.equal(r.failure_code, "auth_failed");
  assert.notEqual(r.failure_code, "attempts_exhausted");
});

test("S4 — a reminder for a cancelled appointment is never dispatched", async () => {
  getDbInstance().prepare("DELETE FROM reminder").run();
  seedReminder("s4");
  getDbInstance().prepare("UPDATE appointment SET status = 'cancelled' WHERE id = ?").run(APPT);
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    return Response.json({ ok: true, sent: "text" }, { status: 200 });
  }) as unknown as typeof fetch;
  const res = await dispatchDueReminders({ gatewayUrl: GATEWAY, now: NOW, fetchImpl });
  assert.equal(calls, 0, "a reminder for a cancelled appointment was sent");
  assert.equal(res.sent, 0);
  getDbInstance().prepare("UPDATE appointment SET status = 'confirmed' WHERE id = ?").run(APPT);
});

test("S5 — the claim never sends the same reminder twice for one due tick", async () => {
  getDbInstance().prepare("DELETE FROM reminder").run();
  seedReminder("s5");
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    await new Promise((r) => setTimeout(r, 10));
    return Response.json({ ok: true, sent: "text" }, { status: 200 });
  }) as unknown as typeof fetch;
  await Promise.all([
    dispatchDueReminders({ gatewayUrl: GATEWAY, now: NOW, fetchImpl }),
    dispatchDueReminders({ gatewayUrl: GATEWAY, now: NOW, fetchImpl }),
  ]);
  assert.equal(calls, 1, `overlapping ticks sent the same reminder ${calls} times`);
});
