/**
 * Retention purge (T049): the privacy promise has to be executed, not just documented.
 * Old conversation state, media and vectors go; the clinic's appointments and audit stay.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const work = mkdtempSync(path.join(tmpdir(), "afd-retention-"));
process.env.DB_PATH = path.join(work, "retention.db");

import { getDbInstance } from "../src/db.js";
import { purgeExpired, retentionDays } from "../src/retention.js";

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
let clinicId = 0;

before(() => {
  const db = getDbInstance();
  const info = db
    .prepare(
      `INSERT INTO clinic (name, address, phone, slug, status, working_hours, slot_minutes, tz)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run("عيادة الخصوصية", "شارع", "+201000007777", "retention-clinic", "active", "{}", 20, "Africa/Cairo");
  clinicId = Number(info.lastInsertRowid);

  const conv = db.prepare(
    `INSERT INTO conversation_state (customer_id, clinic_id, state, context, last_interaction_at, step_started, human_takeover)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  conv.run("01000000001", clinicId, "welcome", "{}", daysAgo(120), daysAgo(120), 0); // old
  conv.run("01000000002", clinicId, "welcome", "{}", daysAgo(10), daysAgo(10), 0); // recent
  conv.run("01000000003", clinicId, "escalate", "{}", daysAgo(200), daysAgo(200), 1); // old, taken over

  db.prepare(
    `INSERT INTO media_file (clinic_id, object_key, mime_type, created_at) VALUES (?, ?, ?, ?)`,
  ).run(clinicId, "old-file", "image/jpeg", daysAgo(150));
  db.prepare(
    `INSERT INTO vector_embedding (clinic_id, chunk, source_id, created_at) VALUES (?, ?, ?, ?)`,
  ).run(clinicId, "قديم", "kb_1", daysAgo(120));

  db.prepare(
    `INSERT INTO appointment (id, clinic_id, phone, name, doctor_name, start_at, end_at, status, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run("appt-old", clinicId, "01000000001", "منى", null, "2025-01-01T10:00:00", "2025-01-01T10:20:00", "confirmed", "whatsapp", daysAgo(400), daysAgo(400));
});

after(() => {
  rmSync(work, { recursive: true, force: true });
});

test("the window defaults to 90 days and can be overridden", () => {
  assert.equal(retentionDays({}), 90);
  assert.equal(retentionDays({ CONVERSATION_RETENTION_DAYS: "30" }), 30);
  assert.equal(retentionDays({ CONVERSATION_RETENTION_DAYS: "nonsense" }), 90);
});

test("old conversations, media and vectors are deleted; recent ones and the clinic's records stay", () => {
  const db = getDbInstance();
  const result = purgeExpired(db, { days: 90 });

  // One old conversation goes. The other old one is in the live handover queue (state escalate,
  // human_takeover 1), and the purge must leave it alone (review H3, round 2).
  assert.equal(result.conversations, 1, "old conversation rows were not removed");
  assert.equal(result.media, 1);
  assert.equal(result.vectors, 1);

  const left = db.prepare("SELECT customer_id FROM conversation_state ORDER BY customer_id").all() as Array<{
    customer_id: string;
  }>;
  assert.deepEqual(
    left.map((r) => r.customer_id),
    ["01000000002", "01000000003"],
    "the recent conversation and the one still waiting for staff must both survive",
  );

  const appts = db.prepare("SELECT id FROM appointment").all() as Array<{ id: string }>;
  assert.equal(appts.length, 1, "the clinic's own booking record was deleted");
  assert.equal(appts[0].id, "appt-old");
});

test("a second run is a no-op", () => {
  const result = purgeExpired(getDbInstance(), { days: 90 });
  assert.equal(result.conversations, 0);
  assert.equal(result.media, 0);
  assert.equal(result.vectors, 0);
});

test("the purge never empties the live handover queue (review H3, round 2)", () => {
  const db = getDbInstance();
  // A patient who escalated and was never answered, with a notification in the queue. The
  // conversation row carries the JID while the notification stores bare digits, which is the
  // shape that made the first version of this guard dead code.
  const jid = "201555555555@c.us";
  db.prepare(
    `INSERT INTO conversation_state (customer_id, clinic_id, state, context, last_interaction_at, step_started, human_takeover)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(jid, clinicId, "escalate", "{}", daysAgo(200), daysAgo(200), 1);
  db.prepare(
    `INSERT INTO notification (clinic_id, kind, phone, patient_name, message, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(clinicId, "takeover", "201555555555", "سارة", "عايزة أتكلم مع حد", daysAgo(200));

  purgeExpired(db, { days: 90 });

  const convLeft = db
    .prepare("SELECT customer_id FROM conversation_state WHERE customer_id = ?")
    .get(jid) as { customer_id: string } | undefined;
  const notifLeft = db
    .prepare("SELECT phone FROM notification WHERE phone = ?")
    .get("201555555555") as { phone: string } | undefined;
  assert.ok(convLeft, "the escalated conversation was deleted and the queue emptied");
  assert.ok(notifLeft, "the notification for a patient still in the queue was deleted");

  const queue = db
    .prepare(
      `SELECT n.phone FROM notification n
       JOIN conversation_state cs ON replace(replace(cs.customer_id, '@c.us', ''), '@s.whatsapp.net', '') = n.phone
       WHERE cs.human_takeover = 1 OR cs.state = 'escalate'`,
    )
    .all() as Array<{ phone: string }>;
  assert.ok(
    queue.some((row) => row.phone === "201555555555"),
    "the handover queue no longer lists the escalated patient",
  );
});

test("the audit scrub walks nested objects too (review H3, round 2)", () => {
  const db = getDbInstance();
  db.prepare(
    `INSERT INTO audit_log (id, clinic_id, appointment_id, phone, action, event_source, detail, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "audit-nested",
    clinicId,
    null,
    "01000000009",
    "modify",
    "whatsapp",
    JSON.stringify({ changes: { name: { from: "علي", to: "محمد" } }, slot: "10:00" }),
    daysAgo(200),
  );

  purgeExpired(db, { days: 90 });

  const row = db.prepare("SELECT detail, action, phone, at FROM audit_log WHERE id = ?").get("audit-nested") as
    | { detail: string | null; action: string; phone: string; at: string }
    | undefined;
  assert.ok(row, "the audit row itself must survive");
  assert.equal(row.action, "modify", "the audit skeleton was lost");
  assert.equal(row.phone, "01000000009", "the phone column must survive");
  const detail = String(row.detail ?? "");
  assert.ok(!detail.includes("علي") && !detail.includes("محمد"), "nested patient text survived the scrub");
  assert.ok(detail.includes("slot"), "structural keys should survive the scrub");
});

test("a phone that is stale in one clinic does not lose its live row in another (review round 3, item 2)", () => {
  const db = getDbInstance();
  const other = db
    .prepare(
      `INSERT INTO clinic (name, address, phone, slug, status, working_hours, slot_minutes, tz)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run("عيادة تانية", "شارع", "+201000009999", "retention-clinic-2", "active", "{}", 20, "Africa/Cairo");
  const otherClinic = Number(other.lastInsertRowid);

  // The same patient, same phone, in two clinics: idle in the first, live in the second.
  const shared = "201222222222@c.us";
  const conv = db.prepare(
    `INSERT INTO conversation_state (customer_id, clinic_id, state, context, last_interaction_at, step_started, human_takeover)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const staleAt = daysAgo(150);
  const liveAt = daysAgo(2);
  conv.run(shared, clinicId, "welcome", "{}", staleAt, staleAt, 0);
  conv.run(shared, otherClinic, "welcome", "{}", liveAt, liveAt, 0);

  const result = purgeExpired(db, { days: 90 });
  assert.ok(result.conversations >= 1, "the idle row should have been deleted");

  const left = db
    .prepare("SELECT clinic_id, last_interaction_at FROM conversation_state WHERE customer_id = ?")
    .all(shared) as Array<{ clinic_id: number; last_interaction_at: string }>;
  assert.equal(left.length, 1, "the delete took both clinics' rows, not just the stale one");
  assert.equal(left[0].clinic_id, otherClinic, "the surviving row is not the live one");
  assert.equal(left[0].last_interaction_at, liveAt, "the live conversation was replaced or rewritten");
});
