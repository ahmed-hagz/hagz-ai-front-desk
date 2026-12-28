/**
 * Scheduler — thin SQLite access layer (US2, plan Step 7).
 *
 * Deliberately self-contained: the scheduler shares the engine's SQLite file via the
 * compose `ai-db` volume, so this module mirrors the engine's thin connection pattern
 * WITHOUT importing any engine code (option B — no package.json/lockfile churn). It
 * applies the canonical `db/schema.sql` on first open; the schema is already current,
 * so no per-column migrations live here (the engine's connection keeps the file in sync).
 *
 * Only the scheduler writes `reminder` rows; the engine only inserts them. WAL single
 * writer + the `WHERE status='pending'` update guard keep the two safe.
 */
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
const here = path.dirname(fileURLToPath(import.meta.url));
// services/scheduler/src → ai-front-desk root
const repoRoot = path.resolve(here, "../../..");
const SCHEMA_FILE = path.join(repoRoot, "db", "schema.sql");
let db = null;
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
/** Open the schema.sql DDL once into the connection (idempotent CREATE IF NOT EXISTS). */
function applySchema(instance) {
    instance.exec(readFileSync(SCHEMA_FILE, "utf8"));
}
/** Idempotent column add for a volume created under an earlier schema. */
function ensureColumn(instance, table, column, ddl) {
    const cols = instance.pragma(`table_info(${table})`);
    if (!cols.some((c) => c.name === column)) {
        instance.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    }
}
/** Lazy singleton connection. */
export function getDbInstance() {
    if (db)
        return db;
    const file = dbFilePath();
    mkdirSync(path.dirname(file), { recursive: true });
    const instance = new Database(file);
    instance.pragma("journal_mode = WAL");
    instance.pragma("foreign_keys = ON");
    // Same shared file as the engine: wait briefly for a writer, then fail loudly (2026-12-10).
    instance.pragma("busy_timeout = 3000");
    // Schema plus migrations as one serialised batch: the engine migrates the same file at the same
    // time on a fresh volume, and two concurrent ALTERs for one column killed one of the two
    // processes at boot (2026-12-11). BEGIN IMMEDIATE makes the second waiter find the columns
    // already there; a duplicate-column error is still treated as "already applied".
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
        migrateReminderColumns(instance);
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
        if (!/duplicate column name/i.test(String(err?.message ?? "")))
            throw err;
    }
    db = instance;
    return db;
}
/** The scheduler's own column migrations (kept out of getDbInstance so the batch above reads). */
function migrateReminderColumns(instance) {
    ensureColumn(instance, "reminder", "delivery_mode", "TEXT");
    ensureColumn(instance, "reminder", "attempt_count", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn(instance, "reminder", "next_attempt_at", "TEXT");
    ensureColumn(instance, "reminder", "failed_at", "TEXT");
    ensureColumn(instance, "reminder", "failure_code", "TEXT");
}
/** Close + release the handle (tests only — keeps the native test runner from hanging). */
export function resetDbInstance() {
    if (db) {
        db.close();
        db = null;
    }
}
