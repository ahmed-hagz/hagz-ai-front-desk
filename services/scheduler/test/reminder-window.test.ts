/**
 * Reminders and Meta's 24-hour window (2026-12-09).
 *
 * A reminder sent inside the customer service window may be free-form. Outside it, WhatsApp only
 * accepts a pre-approved template, so the scheduler has to send one. Before this, every reminder
 * went out as free-form text: the day-before reminder for a booking made last week was refused by
 * the provider, marked failed, and never shown to the clinic.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { getDbInstance, resetDbInstance } from "../src/db.js";
import {
  dispatchDueReminders,
} from "../src/reminders.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-reminder-window-"));
process.env.DB_PATH = path.join(work, "test.db");

const NOW = "2026-08-10T10:00:00.000Z";
const GATEWAY = "http://gateway:3010";
const APPOINTMENT_ID = "appt-win-1";
const PHONE = "+201000000000";

function seed(): void {
  const db = getDbInstance();
  db.prepare(
    `INSERT INTO clinic (id, slug, name, address, phone, working_hours, slot_minutes, tz, reminder_leads, services, doctors, price_list)
     VALUES (1, 'clinic-1', 'عيادة النور للتخصصات الطبية', '٢٤ شارع التحرير، الدقي، الجيزة', '+201001234567',
             '{"sat":[["11:00","19:00"]]}', 20, 'Africa/Cairo', '["86400"]', '[]', '[]', '[]')`,
  ).run();
  db.prepare(
    `INSERT INTO customer (id, clinic_id, phone, name, language, created_at, last_activity_at)
     VALUES ('cust-1', 1, ?, 'تجريبي', 'ar', '2026-08-10T08:00:00.000Z', '2026-08-10T08:00:00.000Z')`,
  ).run(PHONE);
  db.prepare(
    `INSERT INTO appointment (id, clinic_id, customer_id, phone, name, reason, start_at, end_at, status, source, created_at, updated_at)
     VALUES (?, 1, 'cust-1', ?, 'تجريبي', NULL, '2026-08-15T10:00:00', '2026-08-15T10:20:00', 'confirmed', 'whatsapp',
             '2026-08-10T08:00:00.000Z', '2026-08-10T08:00:00.000Z')`,
  ).run(APPOINTMENT_ID, PHONE);
}

function seedDueReminder(id: string): void {
  getDbInstance()
    .prepare(
      `INSERT INTO reminder (id, clinic_id, appointment_id, scheduled_for, status, sent_at, run_after)
       VALUES (?, 1, ?, '2026-08-10T09:00:00.000Z', 'pending', NULL, NULL)`,
    )
    .run(id, APPOINTMENT_ID);
}

function seedInbound(at: string): void {
  getDbInstance()
    .prepare(
      `INSERT INTO message_log (clinic_id, phone, direction, body, at) VALUES (1, ?, 'in', 'رسالة', ?)`,
    )
    .run(PHONE, at);
}

function cleanup(): void {
  const db = getDbInstance();
  db.prepare("DELETE FROM reminder").run();
  db.prepare("DELETE FROM message_log").run();
}

after(() => {
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

seed();

test("a cold manual reminder rejected at the gateway becomes terminal, with no template", async () => {
  cleanup();
  seedDueReminder("r-cold");
  getDbInstance().prepare("UPDATE appointment SET source='manual' WHERE id=?").run(APPOINTMENT_ID);
  const bodies: any[] = [];
  const fetchImpl = async (_url: string, init: { body: string }) => {
    bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ error: "no_prior_inbound" }), { status: 403 });
  };
  const result = await dispatchDueReminders({ gatewayUrl: GATEWAY, now: NOW, fetchImpl });
  assert.equal(result.sent, 0);
  assert.equal(result.failed, 1);
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].clinicId, 1);
  assert.equal(bodies[0].path, "reminder");
  assert.equal(bodies[0].template, undefined);
  const row = getDbInstance().prepare("SELECT status, failure_code FROM reminder WHERE id = ?").get("r-cold") as any;
  assert.equal(row.status, "superseded");
  assert.equal(row.failure_code, "outbound_policy_refused");
});

test("a reminder inside the window stays free-form", async () => {
  cleanup();
  seedDueReminder("r-inside");
  seedInbound("2026-08-10T09:15:00.000Z"); // 45 minutes ago
  const bodies: any[] = [];
  const fetchImpl = async (_url: string, init: { body: string }) => {
    bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const result = await dispatchDueReminders({ gatewayUrl: GATEWAY, now: NOW, fetchImpl });
  assert.equal(result.sent, 1);
  assert.equal(bodies[0].template, undefined, "no template inside the window");
  const row = getDbInstance().prepare("SELECT delivery_mode FROM reminder WHERE id = ?").get("r-inside") as any;
  assert.equal(row.delivery_mode, "text");
});

