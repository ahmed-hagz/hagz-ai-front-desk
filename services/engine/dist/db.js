/**
 * Engine — thin SQLite access layer (T007, research.md R4)
 *
 * Deliberately thin: a single connection + helpers, and automatic loading of the
 * canonical `db/schema.sql`. No repository/ODM abstraction (YAGNI, constitution IV).
 *
 * - `getDbInstance()`  — lazy singleton; WAL journaling; schema auto-applied on first open.
 * - `resetDbInstance()` — close + drop (for tests; keep DB handles released).
 * - `withImmediateTransaction()` — `BEGIN IMMEDIATE` wrapper for race-free writes
 *   (FR-021 slot-conflict inserts).
 *
 * Single-process write serialization is provided naturally by better-sqlite3; two
 * concurrent booking attempts cannot both win the same slot (research.md R4).
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { doctorKey } from "./doctors.js";
import { phoneKey, toE164 } from "./phoneIds.js";
const here = path.dirname(fileURLToPath(import.meta.url));
// services/engine/src → ai-front-desk root
const repoRoot = path.resolve(here, "../../..");
const SCHEMA_FILE = path.join(repoRoot, "db", "schema.sql");
let db = null;
let currentStmtCache = null;
/**
 * Absolute path of the SQLite file (env DB_PATH overrides the default).
 *
 * An empty DB_PATH is treated as unset, not as a filename: `.env.example` ships `DB_PATH=`,
 * and better-sqlite3 opens an in-memory TEMPORARY database for an empty name. That database
 * lives only as long as the connection, so a clinic following the runbook would lose every
 * booking on restart, with no error and a healthy /health.
 */
export function dbFilePath() {
    const configured = (process.env.DB_PATH ?? "").trim();
    return configured || path.join(repoRoot, "db", "hagz.db");
}
/** True when the ALTER failed only because the column is already there. */
function isDuplicateColumn(err) {
    return /duplicate column name/i.test(String(err?.message ?? ""));
}
/**
 * Schema plus column migrations, as one serialised batch (2026-12-11).
 *
 * The engine and the scheduler open the same file and both migrate it, and docker-compose starts
 * them together on a fresh volume: two processes ran the same `ALTER TABLE ... ADD COLUMN` at the
 * same moment and one died at boot with "duplicate column name: address_en". BEGIN IMMEDIATE takes
 * the write lock first, so the second process waits, then finds the columns already present and
 * alters nothing. A duplicate-column error is still tolerated as "already applied" for any
 * migration that is not written this way.
 */
function applySchemaAndMigrations(instance) {
    // A caller that already holds a transaction (a test, or a future boot path) keeps it: the batch
    // joins that transaction instead of failing with "cannot start a transaction within a
    // transaction".
    // Join a transaction the caller already holds instead of failing with "cannot start a
    // transaction within a transaction" (a migration test seeds an old volume and opens one).
    let ownTransaction = false;
    try {
        instance.exec("BEGIN IMMEDIATE");
        ownTransaction = true;
    }
    catch (err) {
        if (!/within a transaction/i.test(String(err?.message ?? "")))
            throw err;
    }
    try {
        applySchema(instance);
        applyMigrations(instance);
        if (ownTransaction)
            instance.exec("COMMIT");
    }
    catch (err) {
        if (ownTransaction) {
            try {
                instance.exec("ROLLBACK");
            }
            catch {
                // the transaction may already be gone
            }
        }
        if (!isDuplicateColumn(err))
            throw err;
    }
}
/** Open the schema.sql DDL once into the connection (idempotent CREATE IF NOT EXISTS). */
function applySchema(instance) {
    instance.exec(readFileSync(SCHEMA_FILE, "utf8"));
}
/**
 * Idempotent column migration for an existing volume whose table was created under an
 * earlier schema. PRAGMA table_info → ALTER TABLE ADD COLUMN only when the column is
 * absent. No migration framework needed (data-model.md constitution I, no SQLite-only SQL).
 */
function ensureColumn(instance, table, column, ddl) {
    const cols = instance.pragma(`table_info(${table})`);
    if (!cols.some((c) => c.name === column)) {
        instance.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    }
}
/** Add columns introduced after the original schema.sql for existing live volumes. */
function applyMigrations(instance) {
    ensureColumn(instance, "clinic_whatsapp_account", "access_token", "TEXT NOT NULL DEFAULT ''");
    ensureColumn(instance, "clinic", "name_en", "TEXT");
    ensureColumn(instance, "clinic", "address_en", "TEXT");
    ensureColumn(instance, "clinic", "services", "TEXT NOT NULL DEFAULT '[]'");
    ensureColumn(instance, "clinic", "doctors", "TEXT NOT NULL DEFAULT '[]'");
    ensureColumn(instance, "clinic", "price_list", "TEXT NOT NULL DEFAULT '[]'");
    // Per-clinic scheduling flexibility (2026-12-09): one-off closures, daily breaks,
    // same-day cutoff and booking horizon.
    ensureColumn(instance, "clinic", "holidays", "TEXT NOT NULL DEFAULT '[]'");
    ensureColumn(instance, "clinic", "breaks", "TEXT NOT NULL DEFAULT '[]'");
    ensureColumn(instance, "clinic", "min_lead_minutes", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn(instance, "clinic", "booking_horizon_days", "INTEGER NOT NULL DEFAULT 0");
    // The number the clinic owner is alerted on (2026-12-16). Deliberately not defaulted to the
    // clinic's own number: that line is the bot, so a fallback would have the bot message itself.
    ensureColumn(instance, "clinic", "alert_phone", "TEXT NOT NULL DEFAULT ''");
    // Queue mode (2026-12-21): 0 = appointments, 1 = the clinic gives a number and an approximate
    // arrival time instead of fixed slots. Per clinic, default appointments.
    ensureColumn(instance, "clinic", "queue_mode", "INTEGER NOT NULL DEFAULT 0");
    // How each reminder actually went out: free-form inside the 24h window, template outside it.
    ensureColumn(instance, "reminder", "delivery_mode", "TEXT");
    ensureColumn(instance, "reminder", "attempt_count", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn(instance, "reminder", "next_attempt_at", "TEXT");
    ensureColumn(instance, "reminder", "failed_at", "TEXT");
    ensureColumn(instance, "reminder", "failure_code", "TEXT");
    // Multi-tenant substrate (constitution IX, T009):
    ensureColumn(instance, "clinic", "slug", "TEXT NOT NULL DEFAULT ''");
    ensureColumn(instance, "clinic", "status", "TEXT NOT NULL DEFAULT 'active'");
    ensureColumn(instance, "clinic", "plan", "TEXT");
    // Post-column indexes referencing migration-added columns CANNOT live in schema.sql:
    // `CREATE INDEX IF NOT EXISTS` still validates the columns at create time, so on an old
    // volume that lacks them it throws before applyMigrations ever runs (boot-killer caught
    // by the migrations suite in the container, 2026-08-12). Built here, post-ensureColumn,
    // so fresh AND upgraded volumes both get them.
    instance.exec("CREATE INDEX IF NOT EXISTS idx_clinic_status ON clinic (status)");
    // reminder gains the mandatory tenant key. SQLite rejects a REFERENCES clause on an
    // ADD COLUMN while FK enforcement is on, so the live-volume column is a plain NOT NULL
    // with the pre-existing single-clinic id (1) as a compat default; fresh volumes get the
    // constrained column straight from schema.sql. All writes supply clinic_id explicitly
    // (db/reminder.ts), so the default is inert.
    ensureColumn(instance, "reminder", "clinic_id", "INTEGER NOT NULL DEFAULT 1");
    instance.exec("CREATE INDEX IF NOT EXISTS idx_reminder_clinic ON reminder (clinic_id)");
    // Preserve existing slugs. Backfill blanks deterministically even if their old default
    // (clinic-<id>) is already another clinic's slug, then enforce uniqueness on every legacy row.
    const blankSlugs = instance.prepare("SELECT id FROM clinic WHERE slug = '' ORDER BY id").all();
    if (blankSlugs.length) {
        const exists = instance.prepare("SELECT 1 FROM clinic WHERE slug = ?");
        const set = instance.prepare("UPDATE clinic SET slug = ? WHERE id = ?");
        for (const { id } of blankSlugs) {
            const base = `clinic-${id}`;
            let slug = base;
            for (let n = 2; exists.get(slug); n++)
                slug = `${base}-${n}`;
            set.run(slug, id);
        }
    }
    // This name differs from the previously shipped partial index, so upgrades cannot keep
    // that narrower constraint by accident. Both fresh and legacy databases enforce all values.
    instance.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_clinic_slug_all ON clinic (slug)");
    instance.exec("DROP INDEX IF EXISTS idx_clinic_slug");
    // Phase 2: doctor selection — every appointment can carry the assigned doctor name.
    ensureColumn(instance, "appointment", "doctor_name", "TEXT");
    // Attendance acknowledgment for automated reminders (US2 / Phase 3)
    ensureColumn(instance, "appointment", "acknowledged", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn(instance, "appointment", "acknowledged_at", "TEXT");
    // Clinical attendance lifecycle & Queue Management (Phase 4 / Launch Ready)
    ensureColumn(instance, "appointment", "attendance_status", "TEXT NOT NULL DEFAULT 'scheduled'");
    ensureColumn(instance, "appointment", "checked_in_at", "TEXT");
    ensureColumn(instance, "appointment", "consultation_started_at", "TEXT");
    ensureColumn(instance, "appointment", "completed_at", "TEXT");
    ensureColumn(instance, "appointment", "notes", "TEXT");
    instance.exec("CREATE INDEX IF NOT EXISTS idx_appointment_attendance ON appointment (clinic_id, attendance_status, start_at)");
    // conversation_state was originally keyed by customer_id alone. That lets one clinic's
    // patient row collide with the same phone at another clinic, and any unscoped read could
    // return another tenant's conversation. Rebuild the table once with the composite key.
    ensureConversationStateTenantKey(instance);
    // The "we already sent the takeover holding line" marker lives in its own column (2026-12-11).
    // It used to sit inside `context`, which the conversation flow rewrites on every turn: the
    // patient's own history write dropped it and the holding line repeated on every message.
    // A column no turn rewrites survives all of that.
    ensureColumn(instance, "conversation_state", "takeover_holding_at", "TEXT");
    // A doctor's stable identity on the booking (2026-12-11). The overlap check keyed on the name
    // string, so renaming a doctor re-opened every slot they had booked. Existing rows are matched
    // to the clinic's list below; a name that matches nothing keeps working by name.
    ensureColumn(instance, "appointment", "doctor_id", "TEXT");
    instance.exec("CREATE INDEX IF NOT EXISTS idx_appointment_doctor ON appointment (clinic_id, doctor_id)");
    // A clinic row written before doctors carried ids gets them here, on the same boot, so the
    // upgrade does not depend on someone opening the settings page before the next booking.
    ensureClinicDoctorIds(instance);
    backfillAppointmentDoctorIds(instance);
    removeUnusedLegacyDemoClinic(instance);
}
/** Remove only the exact, empty stock seed; a claimed or used tenant is never purged. */
function removeUnusedLegacyDemoClinic(instance) {
    const demoId = 1;
    const fingerprint = {
        id: demoId,
        slug: "alnour-clinic",
        name: "عيادة النور للتخصصات الطبية",
        address: "٢٤ شارع التحرير، الدقي، الجيزة",
        phone: "+201001234567",
    };
    const exactDemo = "id=@id AND slug=@slug AND name=@name AND address=@address AND phone=@phone";
    if (!instance.prepare(`SELECT 1 FROM clinic WHERE ${exactDemo}`).get(fingerprint))
        return;
    // Check every table with clinic_id, including older tables whose column has no FK.
    // Never cascade or delete owner, patient, staff, message, or integration data.
    const ref = instance.prepare(`
    SELECT m.name FROM sqlite_master m
    WHERE m.type='table' AND m.name NOT LIKE 'sqlite_%' AND m.name <> 'clinic'
      AND EXISTS (SELECT 1 FROM pragma_table_info(m.name) WHERE name='clinic_id')
  `).all();
    for (const { name } of ref) {
        const identifier = `"${name.replaceAll('"', '""')}"`;
        if (instance.prepare(`SELECT 1 FROM ${identifier} WHERE clinic_id = ? LIMIT 1`).get(demoId))
            return;
    }
    instance.prepare(`DELETE FROM clinic WHERE ${exactDemo}`).run(fingerprint);
}
/**
 * One-time (idempotent) backfill of `appointment.doctor_id` from the stored doctor name.
 *
 * A row whose name does not match any doctor in the clinic's list keeps `doctor_id` NULL and goes
 * on being conflict-checked by name, so an upgraded volume never loses a booking and never starts
 * double-booking the slots it already holds.
 */
function ensureClinicDoctorIds(instance) {
    const rows = instance.prepare("SELECT id, doctors FROM clinic").all();
    const update = instance.prepare("UPDATE clinic SET doctors = ? WHERE id = ?");
    for (const row of rows) {
        let doctors;
        try {
            const parsed = JSON.parse(row.doctors ?? "[]");
            if (!Array.isArray(parsed) || parsed.length === 0)
                continue;
            doctors = parsed;
        }
        catch {
            continue;
        }
        let changed = false;
        const next = doctors.map((doctor) => {
            if (doctor && typeof doctor === "object" && typeof doctor.id === "string" && doctor.id)
                return doctor;
            changed = true;
            return { ...doctor, id: randomUUID() };
        });
        if (changed)
            update.run(JSON.stringify(next), row.id);
    }
}
function backfillAppointmentDoctorIds(instance) {
    const clinics = instance
        .prepare("SELECT id, doctors FROM clinic")
        .all();
    for (const clinic of clinics) {
        let doctors = [];
        try {
            const parsed = JSON.parse(clinic.doctors ?? "[]");
            if (Array.isArray(parsed))
                doctors = parsed;
        }
        catch {
            continue;
        }
        const byKey = new Map();
        for (const doctor of doctors) {
            if (doctor?.id && doctor?.name)
                byKey.set(doctorKey(doctor.name), String(doctor.id));
        }
        if (byKey.size === 0)
            continue;
        // A clinic with exactly one doctor: every booking it ever took was for that doctor, so a row
        // written under the old spelling of their name is linked to them — a rename of the only doctor
        // is unambiguous (2026-12-11). With two or more doctors an unmatched name is genuinely
        // unknown; guessing would hold another doctor's slots, so those rows keep NULL and go on being
        // checked by name.
        const onlyDoctorId = byKey.size === 1 ? [...byKey.values()][0] : null;
        const rows = instance
            .prepare("SELECT id, doctor_name FROM appointment WHERE clinic_id = ? AND doctor_id IS NULL AND doctor_name IS NOT NULL")
            .all(clinic.id);
        const update = instance.prepare("UPDATE appointment SET doctor_id = ? WHERE id = ?");
        for (const row of rows) {
            const id = byKey.get(doctorKey(row.doctor_name)) ?? onlyDoctorId;
            if (id)
                update.run(id, row.id);
        }
    }
}
/**
 * One-time rebuild: conversation_state PK customer_id → (clinic_id, customer_id).
 * SQLite cannot alter a primary key in place, so the table is recreated and copied.
 * Idempotent: no-op once the composite key is in place.
 */
function ensureConversationStateTenantKey(instance) {
    const cols = instance.pragma("table_info(conversation_state)");
    const pkCols = cols.filter((c) => c.pk > 0).map((c) => c.name);
    if (pkCols.includes("clinic_id") && pkCols.includes("customer_id"))
        return;
    // The caller's batch may already hold the write lock (2026-12-11): join that transaction
    // instead of failing with "cannot start a transaction within a transaction".
    let ownTransaction = false;
    try {
        instance.exec("BEGIN IMMEDIATE");
        ownTransaction = true;
    }
    catch (err) {
        if (!/within a transaction/i.test(String(err?.message ?? "")))
            throw err;
    }
    try {
        instance.exec("ALTER TABLE conversation_state RENAME TO conversation_state_legacy");
        instance.exec(`
      CREATE TABLE conversation_state (
        customer_id        TEXT    NOT NULL,
        clinic_id          INTEGER NOT NULL REFERENCES clinic(id),
        state              TEXT    NOT NULL,
        context            TEXT,
        last_interaction_at TEXT   NOT NULL,
        step_started       TEXT    NOT NULL,
        human_takeover     INTEGER NOT NULL DEFAULT 0,
        takeover_holding_at TEXT,
        PRIMARY KEY (clinic_id, customer_id)
      )`);
        // A pre-tenant volume may also predate human_takeover (and, on the oldest volumes,
        // clinic_id/context). Copy what exists and fill the rest with safe defaults.
        const legacyNames = new Set(cols.map((c) => c.name));
        const col = (name, fallback) => (legacyNames.has(name) ? name : fallback);
        instance.exec(`
      INSERT OR IGNORE INTO conversation_state
        (customer_id, clinic_id, state, context, last_interaction_at, step_started, human_takeover, takeover_holding_at)
      SELECT customer_id,
             ${col("clinic_id", "1")},
             ${col("state", "'welcome'")},
             ${col("context", "NULL")},
             ${col("last_interaction_at", "datetime('now')")},
             ${col("step_started", "datetime('now')")},
             ${col("human_takeover", "0")},
             ${col("takeover_holding_at", "NULL")}
      FROM conversation_state_legacy`);
        instance.exec("DROP TABLE conversation_state_legacy");
        if (ownTransaction)
            instance.exec("COMMIT");
    }
    catch (err) {
        if (ownTransaction)
            instance.exec("ROLLBACK");
        throw err;
    }
}
/**
 * SQLite busy timeout for the shared database, in milliseconds (2026-12-10).
 *
 * Matches what a patient is promised inside one turn: wait briefly for the other writer, then
 * fail into the apology instead of stalling the request.
 */
export const BUSY_TIMEOUT_MS = 3000;
/** Lazy singleton connection. */
export function getDbInstance() {
    if (db)
        return db;
    const file = dbFilePath();
    mkdirSync(path.dirname(file), { recursive: true });
    const instance = new Database(file);
    instance.pragma("journal_mode = WAL");
    instance.pragma("foreign_keys = ON");
    // How long SQLite waits for another writer before it raises SQLITE_BUSY (2026-12-10). The
    // engine and the scheduler share this file by design, so a retention delete, a VACUUM or an
    // operator's sqlite3 session can hold the write lock while a patient is mid-turn. 3 s is the
    // wait a patient can afford inside one turn; past it the route answers with the apology line
    // instead of hanging until the gateway gives up. Set explicitly because the default is 0:
    // without it the very first busy database threw straight out of the handler.
    instance.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
    // Doctor identity inside SQL (2026-12-11): the overlap query has to compare "سارة" and
    // "د. سارة" as one doctor, and the same key function has to be the one the writes use.
    instance.function("doctor_key", { deterministic: true }, (value) => doctorKey(typeof value === "string" ? value : null));
    // The same patient may be stored as bare digits, `@c.us`, `@s.whatsapp.net` or `@lid`
    // (2026-12-11). Joins and lookups compare this key instead of the raw string.
    instance.function("phone_key", { deterministic: true }, (value) => phoneKey(typeof value === "string" ? value : null));
    // Appointment lookups compare patients on the E.164 form, exactly (2026-12-18): the old
    // last-nine-digit match handed one patient another patient's booking.
    instance.function("e164", { deterministic: true }, (value) => toE164(typeof value === "string" ? value : null));
    // Statement cache prevents ephemeral statement destruction & V8 GC native crash on Node 22/24
    const originalPrepare = instance.prepare.bind(instance);
    currentStmtCache = new Map();
    instance.prepare = function (sql) {
        let stmt = currentStmtCache ? currentStmtCache.get(sql) : undefined;
        if (!stmt) {
            stmt = originalPrepare(sql);
            if (currentStmtCache)
                currentStmtCache.set(sql, stmt);
        }
        return stmt;
    };
    applySchemaAndMigrations(instance);
    db = instance;
    return db;
}
/** Close + release the handle (tests only — keeps the native test runner from hanging). */
export function resetDbInstance() {
    if (db) {
        if (currentStmtCache) {
            currentStmtCache.clear();
            currentStmtCache = null;
        }
        db.close();
        db = null;
    }
}
/**
 * Run `fn` inside `BEGIN IMMEDIATE` … `COMMIT`, rolling back on throw.
 * IMMEDIATE takes the write lock up-front so two concurrent booking inserts cannot
 * both pass an "is this slot free?" check before either commits (FR-021).
 */
export function withImmediateTransaction(fn) {
    const instance = getDbInstance();
    instance.exec("BEGIN IMMEDIATE");
    try {
        const result = fn();
        instance.exec("COMMIT");
        return result;
    }
    catch (err) {
        instance.exec("ROLLBACK");
        throw err;
    }
}
