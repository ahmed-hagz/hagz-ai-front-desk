import Database from "better-sqlite3";

const db = new Database(process.env.DB_FILE ?? "/tmp/uidash/db.sqlite");
const clinicId = Number(process.env.CLINIC_ID ?? 2);

let appt = db.prepare("SELECT id FROM appointment WHERE clinic_id = ? LIMIT 1").get(clinicId) as
  | { id: string }
  | undefined;
if (!appt) {
  db.prepare(
    `INSERT INTO appointment (id, clinic_id, phone, name, start_at, end_at, status, source, created_at, updated_at)
     VALUES ('appt-check', ?, '+201000000000', 'x', '2026-12-12T10:00:00', '2026-12-12T10:30:00', 'confirmed', 'whatsapp', '2026-12-09T00:00:00Z', '2026-12-09T00:00:00Z')`,
  ).run(clinicId);
  appt = { id: "appt-check" };
}

db.prepare("DELETE FROM reminder WHERE clinic_id = ?").run(clinicId);
const ins = db.prepare(
  `INSERT INTO reminder (id, clinic_id, appointment_id, scheduled_for, status, sent_at, delivery_mode)
   VALUES (?, ?, ?, ?, ?, ?, ?)`,
);
const rows: Array<[string, string, string | null, string | null]> = [
  ["rem-t1", "2026-12-12T05:00:00Z", "sent", "template"],
  ["rem-t2", "2026-12-12T06:00:00Z", "sent", "template"],
  ["rem-t3", "2026-12-12T07:00:00Z", "sent", "template"],
  ["rem-x1", "2026-12-12T08:00:00Z", "sent", "text"],
  ["rem-r1", "2026-12-12T09:00:00Z", "superseded", "refused"],
  ["rem-p1", "2026-12-12T10:00:00Z", "pending", null],
];
for (const [id, when, status, mode] of rows) {
  ins.run(id, clinicId, appt.id, when, status, status === "pending" ? null : when, mode);
}
console.log("seeded", rows.length, "reminders for clinic", clinicId);
