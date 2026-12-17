/**
 * Scheduler US2 TDD — reminders.ts (plan Step 7).
 *
 * The scheduler is self-contained (no engine imports), so fixtures seed clinic +
 * appointment + reminder rows directly with SQL against the temp DB. Verifies:
 *   - listDueReminders selects only due `pending` rows on `confirmed` appointments
 *   - dispatch POSTs {GATEWAY_URL}/internal/send and marks the row `sent` on 2xx
 *   - non-2xx / network failure → row stays `pending` (retried next minute)
 *   - not-due and already-sent rows are never dispatched
 *   - renderReminderText renders the deterministic Arabic text (no LLM)
 *
 * Runs inside the Docker container (better-sqlite3 native bindings, R11).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import {
  dispatchDueReminders,
  listDueReminders,
  renderReminderText,
  type DueReminder,
} from "../src/reminders.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-scheduler-"));
process.env.DB_PATH = path.join(work, "test.db");

const APPOINTMENT_ID = "appt-1";
const NOW = "2026-08-10T10:00:00.000Z";
const GATEWAY = "http://gateway:3010";

/** Seed one clinic + one confirmed appointment (the shared fixture). */
function seedBase(): void {
  const db = getDbInstance();
  db.prepare(
    `INSERT INTO clinic (id, slug, name, address, phone, working_hours, slot_minutes, tz, reminder_leads, services, doctors, price_list)
     VALUES (1, 'clinic-1', 'عيادة النور للتخصصات الطبية', '٢٤ شارع التحرير، الدقي، الجيزة', '+201001234567',
             '{"sat":[["11:00","19:00"]]}', 20, 'Africa/Cairo', '["86400","7200"]', '[]', '[]', '[]')`,
  ).run();
  db.prepare(
    `INSERT INTO customer (id, clinic_id, phone, name, language, created_at, last_activity_at)
     VALUES ('cust-1', 1, '+201000000000', 'تجريبي', 'ar', '2026-08-10T08:00:00.000Z', '2026-08-10T08:00:00.000Z')`,
  ).run();
  db.prepare(
    `INSERT INTO appointment (id, clinic_id, customer_id, phone, name, reason, start_at, end_at, status, source, created_at, updated_at)
     VALUES ('${APPOINTMENT_ID}', 1, 'cust-1', '+201000000000', 'تجريبي', NULL, '2026-08-15T10:00:00', '2026-08-15T10:20:00', 'confirmed', 'whatsapp',
             '2026-08-10T08:00:00.000Z', '2026-08-10T08:00:00.000Z')`,
  ).run();
}

/** Seed one reminder row against the shared appointment. */
function seedReminder(id: string, scheduledFor: string, status = "pending"): void {
  getDbInstance()
    .prepare(
      `INSERT INTO reminder (id, clinic_id, appointment_id, scheduled_for, status, sent_at, run_after)
       VALUES (?, 1, ?, ?, ?, NULL, NULL)`,
    )
    .run(id, APPOINTMENT_ID, scheduledFor, status);
}

after(() => {
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

seedBase();

/** Remove all reminders so each dispatch test starts with a clean slate. */
function cleanupReminders(): void {
  getDbInstance().prepare("DELETE FROM reminder").run();
}

test("renderReminderText produces the deterministic Arabic text", () => {
  const due: DueReminder = {
    reminder_id: "r1",
    appointment_id: APPOINTMENT_ID,
    scheduled_for: "2026-08-15T05:00:00.000Z",
    start_at: "2026-08-15T10:00:00",
    patient_name: "تجريبي",
    phone: "+201000000000",
    clinic_name: "عيادة النور للتخصصات الطبية",
    clinic_address: "٢٤ شارع التحرير، الدقي، الجيزة",
    clinic_phone: "+201001234567",
  };
  const text = renderReminderText(due);
  // Clinic identity + address + phone all present.
  assert.ok(text.includes("تذكير من عيادة النور للتخصصات الطبية"), "clinic name");
  assert.ok(text.includes("٢٤ شارع التحرير، الدقي، الجيزة"), "address");
  assert.ok(text.includes("+201001234567"), "clinic phone");
  // Calendar rendering: 2026-08-15 is a Saturday, Arabic-Indic digits.
  assert.ok(text.includes("السبت"), "weekday");
  assert.ok(text.includes("١٥ أغسطس ٢٠٢٦"), "date");
  assert.ok(text.includes("١٠:٠٠ صباحاً"), "time 12h morning");
  assert.ok(text.includes("للتواصل والاستفسار: +201001234567"), "clinic phone with label");
  // Escalation hook.
  assert.ok(text.includes("لو حابب تعدّل أو تلغي رد هنا"), "change/cancel hook");

  // PM time test (19:00 -> ٧:٠٠ مساءً)
  const duePm: DueReminder = {
    ...due,
    start_at: "2026-08-15T19:00:00",
  };
  const textPm = renderReminderText(duePm);
  assert.ok(textPm.includes("٧:٠٠ مساءً"), "time 12h evening");
});

test("dispatch sends due reminders and marks them sent", async () => {
  cleanupReminders();
  seedReminder("r-due-1", "2026-08-10T09:00:00.000Z"); // due under NOW
  const calls: Array<{ url: string; body: Record<string, string> }> = [];
  const fetchImpl = async (url: string, init: { body: string }) => {
    calls.push({ url, body: JSON.parse(init.body) as Record<string, string> });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const result = await dispatchDueReminders({
    gatewayUrl: GATEWAY,
    now: NOW,
    fetchImpl,
  });

  assert.equal(result.sent, 1);
  assert.equal(result.failed, 0);
  assert.equal(calls.length, 1, "one POST to the gateway");
  assert.equal(calls[0].url, `${GATEWAY}/internal/send`);
  const body = calls[0].body;
  assert.equal(body.phone, "+201000000000");
  assert.ok(body.text.includes("تذكير من"), "text is the rendered reminder");
  assert.equal(body.appointmentId, APPOINTMENT_ID);
  assert.equal(body.scheduledFor, "2026-08-10T09:00:00.000Z");

  const row = getDbInstance()
    .prepare("SELECT status, sent_at FROM reminder WHERE id = ?")
    .get("r-due-1") as { status: string; sent_at: string | null };
  assert.equal(row.status, "sent");
  assert.equal(row.sent_at, NOW);
});

test("non-2xx response leaves the reminder pending", async () => {
  cleanupReminders();
  seedReminder("r-fail-1", "2026-08-10T09:00:00.000Z");
  const fetchImpl = async () => new Response("nope", { status: 502 });

  const result = await dispatchDueReminders({ gatewayUrl: GATEWAY, now: NOW, fetchImpl });

  assert.equal(result.sent, 0);
  assert.equal(result.failed, 1);
  const row = getDbInstance()
    .prepare("SELECT status FROM reminder WHERE id = ?")
    .get("r-fail-1") as { status: string };
  assert.equal(row.status, "pending", "retried next minute");
});

test("network failure leaves the reminder pending", async () => {
  cleanupReminders();
  seedReminder("r-net-1", "2026-08-10T09:00:00.000Z");
  const fetchImpl = async () => {
    throw new Error("ECONNREFUSED");
  };

  const result = await dispatchDueReminders({ gatewayUrl: GATEWAY, now: NOW, fetchImpl });

  assert.equal(result.sent, 0);
  assert.equal(result.failed, 1);
  const row = getDbInstance()
    .prepare("SELECT status FROM reminder WHERE id = ?")
    .get("r-net-1") as { status: string };
  assert.equal(row.status, "pending");
});

test("not-due and already-sent reminders are never dispatched", async () => {
  cleanupReminders();
  seedReminder("r-notdue", "2026-08-15T09:00:00.000Z"); // future
  seedReminder("r-sent", "2026-08-10T09:00:00.000Z", "sent");
  const fetchImpl = async () => {
    throw new Error("should never be called");
  };

  const result = await dispatchDueReminders({ gatewayUrl: GATEWAY, now: NOW, fetchImpl });

  assert.equal(result.sent, 0);
  assert.equal(result.failed, 0);
  const notDue = getDbInstance()
    .prepare("SELECT status FROM reminder WHERE id = ?")
    .get("r-notdue") as { status: string };
  const sent = getDbInstance()
    .prepare("SELECT status FROM reminder WHERE id = ?")
    .get("r-sent") as { status: string };
  assert.equal(notDue.status, "pending");
  assert.equal(sent.status, "sent");
});

test("pending reminder on a cancelled appointment is never selected", () => {
  cleanupReminders();
  const db = getDbInstance();
  db.prepare(
    `INSERT INTO appointment (id, clinic_id, phone, name, start_at, end_at, status, created_at, updated_at)
     VALUES ('appt-cancelled', 1, '+201000000001', 'ملغي', '2026-08-16T10:00:00', '2026-08-16T10:20:00', 'cancelled',
             '2026-08-10T08:00:00.000Z', '2026-08-10T08:00:00.000Z')`,
  ).run();
  db.prepare(
    `INSERT INTO reminder (id, clinic_id, appointment_id, scheduled_for, status)
     VALUES ('r-cancelled', 1, 'appt-cancelled', '2026-08-10T09:00:00.000Z', 'pending')`,
  ).run();

  const due = listDueReminders(NOW);
  assert.ok(!due.some((r) => r.reminder_id === "r-cancelled"), "cancelled excluded");
});

test("dispatch is a no-op when GATEWAY_URL is unset", async () => {
  cleanupReminders();
  const previous = process.env.GATEWAY_URL;
  delete process.env.GATEWAY_URL;
  try {
    const result = await dispatchDueReminders({ now: NOW });
    assert.equal(result.sent, 0);
    assert.equal(result.failed, 0);
  } finally {
    if (previous !== undefined) process.env.GATEWAY_URL = previous;
  }
});

test("4xx rejection supersedes the reminder (no infinite retry)", async () => {
  cleanupReminders();
  seedReminder("r-400", "2026-08-10T09:00:00.000Z");
  const fetchImpl = async () => new Response("bad", { status: 400 });
  await dispatchDueReminders({ gatewayUrl: GATEWAY, now: NOW, fetchImpl: fetchImpl as unknown as typeof fetch });
  const row = getDbInstance().prepare("SELECT status FROM reminder WHERE id = ?").get("r-400") as { status: string };
  assert.equal(row.status, "superseded");
});

test("dispatch carries the shared secret the gateway requires", async () => {
  cleanupReminders();
  seedReminder("r-auth-1", "2026-08-10T09:00:00.000Z");
  const headers: Array<Record<string, string>> = [];
  const fetchImpl = async (_url: string, init: { headers: Record<string, string> }) => {
    headers.push(init.headers);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const prev = process.env.INTERNAL_API_TOKEN;
  process.env.INTERNAL_API_TOKEN = "scheduler-gateway-secret";
  try {
    const result = await dispatchDueReminders({
      gatewayUrl: GATEWAY,
      now: NOW,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    assert.equal(result.sent, 1, "the reminder was not dispatched");
  } finally {
    if (prev === undefined) delete process.env.INTERNAL_API_TOKEN;
    else process.env.INTERNAL_API_TOKEN = prev;
  }

  assert.equal(
    headers[0]?.["x-internal-token"],
    "scheduler-gateway-secret",
    "the gateway answers 401 without the secret, and a 401 is read as a permanent rejection",
  );
});

test('unregistered recipient is terminal on the first attempt and never marked sent', async () => {
  cleanupReminders();
  seedReminder('r-unregistered', '2026-08-10T09:00:00.000Z');
  let calls=0;
  const fetchImpl: typeof fetch=async()=>{ calls++; return Response.json({error:'recipient_not_registered'},{status:422}); };
  await dispatchDueReminders({gatewayUrl:GATEWAY,now:NOW,fetchImpl});
  await dispatchDueReminders({gatewayUrl:GATEWAY,now:'2026-08-10T10:30:00.000Z',fetchImpl});
  const row=getDbInstance().prepare('SELECT status,attempt_count,failed_at,failure_code,sent_at FROM reminder WHERE id=?').get('r-unregistered');
  assert.deepEqual(row,{status:'superseded',attempt_count:1,failed_at:NOW,failure_code:'recipient_not_registered',sent_at:null});
  assert.equal(calls,1);
});

test('ambiguous browser failures retry on the ladder across reopen and overlapping ticks', async () => {
  cleanupReminders();
  seedReminder('r-unknown', '2026-08-10T09:00:00.000Z');
  let calls=0;
  const fetchImpl: typeof fetch=async()=>{calls++;return Response.json({error:'send_failed'},{status:502});};
  const run=(minute:string)=>dispatchDueReminders({gatewayUrl:GATEWAY,now:`2026-08-10T10:${minute}:00.000Z`,fetchImpl});
  // Two overlapping ticks claim once; the rung is 2 minutes out.
  await Promise.all([run('00'),run('00')]);
  await run('01');
  assert.equal(calls,1);
  resetDbInstance();
  // A reopened process still honours the stored claim, then the next rung fires at +2.
  await run('02');
  assert.equal(calls,2);
  await run('05');
  assert.equal(calls,2);
  // +5 after attempt two, then +10 after attempt three.
  await run('07');
  assert.equal(calls,3);
  // Past the old six-minute cutoff the reminder is still pending, never exhausted.
  await run('12');
  assert.equal(calls,3);
  await run('17');
  assert.equal(calls,4);
  const row=getDbInstance().prepare('SELECT status,attempt_count,failure_code,sent_at FROM reminder WHERE id=?').get('r-unknown');
  assert.deepEqual(row,{status:'pending',attempt_count:4,failure_code:null,sent_at:null});
});
