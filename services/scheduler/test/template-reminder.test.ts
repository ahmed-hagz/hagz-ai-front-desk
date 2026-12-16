/**
 * A reminder outside the window is sent as the approved template (2026-12-16).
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

const work = mkdtempSync(path.join(tmpdir(), "afd-template-reminder-"));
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

after(() => {
  delete process.env.REMINDER_TEMPLATE_NAME;
  delete process.env.REMINDER_TEMPLATE_LANG;
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

test("a patient who has not written in 24 hours gets the template, not a refusal", async () => {
  process.env.REMINDER_TEMPLATE_NAME = "appointment_reminder_ar";
  process.env.REMINDER_TEMPLATE_LANG = "ar";
  cleanup();
  seedDueReminder("r-tpl");
  getDbInstance().prepare("UPDATE appointment SET source='manual' WHERE id=?").run(APPOINTMENT_ID);
  const bodies: any[] = [];
  const fetchImpl = async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    if (body.template) return new Response(JSON.stringify({ ok: true, sent: "template" }), { status: 200 });
    return new Response(JSON.stringify({ error: "no_prior_inbound" }), { status: 403 });
  };
  const result = await dispatchDueReminders({ gatewayUrl: GATEWAY, now: NOW, fetchImpl });
  assert.equal(result.sent, 1, JSON.stringify(result));
  assert.equal(bodies.length, 2, "a text attempt, then the template");
  assert.equal(bodies[0].template, undefined);
  assert.equal(bodies[1].template.name, "appointment_reminder_ar");
  assert.equal(bodies[1].template.language, "ar");
  assert.equal(bodies[1].template.values.length, 4, "one value per variable");
  assert.equal(bodies[1].template.values[0], "تجريبي", "the patient name leads");
  const row = getDbInstance().prepare("SELECT status, delivery_mode FROM reminder WHERE id = ?").get("r-tpl") as any;
  assert.equal(row.status, "sent");
  assert.equal(row.delivery_mode, "template");
});

test("a template that is itself refused ends the reminder, and says why", async () => {
  process.env.REMINDER_TEMPLATE_NAME = "appointment_reminder_ar";
  cleanup();
  seedDueReminder("r-tpl-refused");
  getDbInstance().prepare("UPDATE appointment SET source='manual' WHERE id=?").run(APPOINTMENT_ID);
  const fetchImpl = async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    return body.template
      ? new Response(JSON.stringify({ error: "outbound_templates_disabled" }), { status: 403 })
      : new Response(JSON.stringify({ error: "no_prior_inbound" }), { status: 403 });
  };
  const result = await dispatchDueReminders({ gatewayUrl: GATEWAY, now: NOW, fetchImpl });
  assert.equal(result.sent, 0);
  assert.equal(result.failed, 1);
  const row = getDbInstance().prepare("SELECT status, failure_code FROM reminder WHERE id = ?").get("r-tpl-refused") as any;
  assert.equal(row.status, "superseded");
  assert.equal(row.failure_code, "outbound_policy_refused");
});
