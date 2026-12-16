/**
 * Step 1 TDD — ensureColumn migration adds services/doctors/price_list to an existing
 * clinic table created under the old schema (no migration column exists yet).
 *
 * Simulates the real upgrade path: an existing live DB volume has clinic rows with only
 * the original 8 columns. applyMigrations must add the 3 new columns without touching
 * the existing row data. getClinic() must then parse the new JSON columns as [].
 *
 * Runs inside the Docker container (better-sqlite3 native bindings, research.md R11).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

import { resetDbInstance, getDbInstance } from "../src/db.js";
import { bootstrapClinic, getClinic, createClinic } from "../src/db/clinic.js";

// ── Create an "old schema" DB without the 3 new columns ──────────────────────
const work = mkdtempSync(path.join(tmpdir(), "afd-migration-"));
const dbPath = path.join(work, "test.db");

function buildOldSchemaSql(): string {
  // The original clinic table — missing services, doctors, price_list.
  return `
    CREATE TABLE IF NOT EXISTS clinic (
      id             INTEGER PRIMARY KEY,
      name           TEXT    NOT NULL,
      address        TEXT    NOT NULL,
      phone          TEXT    NOT NULL,
      working_hours  TEXT    NOT NULL DEFAULT '{}',
      slot_minutes   INTEGER NOT NULL DEFAULT 20,
      tz             TEXT    NOT NULL DEFAULT 'UTC',
      reminder_leads TEXT    NOT NULL DEFAULT '[]'
    );
  `;
}

/**
 * Write old schema + seed a clinic row BEFORE engine's db.ts ever runs. The Database
 * is created, used, and closed entirely inside this function so no better-sqlite3
 * object survives to process teardown — a module-scope reference triggers a native
 * finalizer race on Node 24 (`RemoveEnvironmentCleanupHook (env) != nullptr`) that
 * crashes the test runner at exit even though every assertion passed.
 */
function seedOldSqliteVolume(file: string): void {
  const seedDb = new Database(file);
  seedDb.exec(buildOldSchemaSql());
  seedDb
    .prepare(
      `INSERT INTO clinic (id, name, address, phone, working_hours, slot_minutes, tz, reminder_leads)
       VALUES (1, 'عيادة تجريبية', 'شارع قديم', '+201000000000', '{}', 20, 'Africa/Cairo', '[]')`,
    )
    .run();
  seedDb.close();
}

seedOldSqliteVolume(dbPath);

// Point the engine's DB singleton at the old-schema file.
process.env.DB_PATH = dbPath;

after(() => {
  resetDbInstance();
  rmSync(work, { recursive: true, force: true });
});

test("applyMigrations adds services/doctors/price_list columns to an old-schema clinic", () => {
  // getDbInstance() runs applySchema (CREATE IF NOT EXISTS — no-op on existing table)
  // then applyMigrations which should add the 3 missing columns via ensureColumn.
  const clinic = getClinic();
  assert.ok(clinic, "clinic row exists after migration");

  // Existing data is preserved.
  assert.equal(clinic!.name, "عيادة تجريبية", "original name preserved");
  assert.equal(clinic!.phone, "+201000000000", "original phone preserved");
  assert.equal(clinic!.tz, "Africa/Cairo", "original tz preserved");

  // New columns are present with the default [] value.
  assert.deepEqual(clinic!.services, [], "services defaults to []");
  assert.deepEqual(clinic!.doctors, [], "doctors defaults to []");
  assert.deepEqual(clinic!.price_list, [], "price_list defaults to []");
});

test("applyMigrations is idempotent — running getDbInstance twice does not error", () => {
  // First call already ran above; this proves a second getDbInstance() call
  // (which re-runs applyMigrations) does not throw on already-added columns.
  const clinic = getClinic();
  assert.ok(clinic, "clinic still accessible");
  assert.deepEqual(clinic!.services, [], "still defaults to []");
});

test("a fresh DB gets all columns from schema.sql (no migration needed)", async () => {
  // Separate fresh path — the schema.sql CREATE TABLE includes the new columns,
  // so bootstrapClinic() seeds the realistic DEFAULT_CLINIC profile (Step 3).
  const freshWork = mkdtempSync(path.join(tmpdir(), "afd-fresh-"));
  const freshPath = path.join(freshWork, "fresh.db");
  const prevDbPath = process.env.DB_PATH;

  try {
    process.env.DB_PATH = freshPath;
    resetDbInstance();
    const { bootstrapClinic } = await import("../src/db/clinic.js");
    const clinic = bootstrapClinic();
    // Columns exist AND round-trip — the seeded profile proves it (not []).
    assert.ok(clinic.services.length > 0, "fresh DB: services column populated from profile");
    assert.equal(clinic.services[0].name, "كشف عام");
    assert.ok(clinic.doctors.length > 0, "fresh DB: doctors column populated from profile");
    assert.equal(clinic.doctors[0].specialty, "باطنة عامة");
    assert.ok(clinic.price_list.length > 0, "fresh DB: price_list column populated from profile");
  } finally {
    process.env.DB_PATH = prevDbPath;
    resetDbInstance();
    rmSync(freshWork, { recursive: true, force: true });
  }
});

// ── Pre-multi-tenant live volume → tenant substrate (T009) ─────────────────────
// The real upgrade path: a deployed volume has the clinic WITHOUT slug/status/plan,
// all tenant tables already carry clinic_id EXCEPT reminder, and the 6 new substrate
// tables don't exist yet. applyMigrations must add all of it in place without touching
// existing rows.
function buildPreTenantSchemaSql(): string {
  return `
    CREATE TABLE clinic (
      id             INTEGER PRIMARY KEY,
      name           TEXT    NOT NULL,
      address        TEXT    NOT NULL,
      phone          TEXT    NOT NULL,
      working_hours  TEXT    NOT NULL DEFAULT '{}',
      slot_minutes   INTEGER NOT NULL DEFAULT 20,
      tz             TEXT    NOT NULL DEFAULT 'UTC',
      reminder_leads TEXT    NOT NULL DEFAULT '[]',
      services       TEXT    NOT NULL DEFAULT '[]',
      doctors        TEXT    NOT NULL DEFAULT '[]',
      price_list     TEXT    NOT NULL DEFAULT '[]'
    );
    CREATE TABLE customer (
      id TEXT PRIMARY KEY, clinic_id INTEGER NOT NULL REFERENCES clinic(id),
      phone TEXT NOT NULL, name TEXT, language TEXT NOT NULL DEFAULT 'ar',
      created_at TEXT NOT NULL, last_activity_at TEXT NOT NULL, erased_at TEXT
    );
    CREATE TABLE appointment (
      id TEXT PRIMARY KEY, clinic_id INTEGER NOT NULL REFERENCES clinic(id),
      customer_id TEXT, phone TEXT NOT NULL, name TEXT NOT NULL, reason TEXT,
      start_at TEXT NOT NULL, end_at TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending','confirmed','cancelled')),
      source TEXT NOT NULL DEFAULT 'whatsapp', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE knowledge_base (
      id TEXT PRIMARY KEY, clinic_id INTEGER NOT NULL REFERENCES clinic(id),
      question_key TEXT NOT NULL, keywords TEXT NOT NULL, answer TEXT
    );
    CREATE TABLE conversation_state (
      customer_id TEXT PRIMARY KEY, clinic_id INTEGER NOT NULL REFERENCES clinic(id),
      state TEXT NOT NULL, context TEXT, last_interaction_at TEXT NOT NULL,
      step_started TEXT NOT NULL
    );
    CREATE TABLE reminder (
      id TEXT PRIMARY KEY,
      appointment_id TEXT NOT NULL,
      scheduled_for TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending','sent','acknowledged','superseded')),
      sent_at TEXT, run_after TEXT
    );
    CREATE TABLE audit_log (
      id TEXT PRIMARY KEY, clinic_id INTEGER NOT NULL REFERENCES clinic(id),
      appointment_id TEXT, phone TEXT, action TEXT NOT NULL, event_source TEXT NOT NULL,
      detail TEXT, at TEXT NOT NULL
    );
  `;
}

test("pre-tenant volume gains slug/status/plan, reminder.clinic_id, and the 6 substrate tables", () => {
  const oldWork = mkdtempSync(path.join(tmpdir(), "afd-pretenant-"));
  const oldPath = path.join(oldWork, "old.db");
  const prevDbPath = process.env.DB_PATH;

  try {
    const seedDb = new Database(oldPath);
    seedDb.exec(buildPreTenantSchemaSql());
    seedDb
      .prepare(
        `INSERT INTO clinic (id, name, address, phone, working_hours, slot_minutes, tz, reminder_leads, services, doctors, price_list)
         VALUES (1, 'عيادة قديمة', 'عنوان قديم', '+201000000000', '{}', 20, 'Africa/Cairo', '[]', '[]', '[]', '[]')`,
      )
      .run();
    seedDb
      .prepare(
        `INSERT INTO reminder (id, appointment_id, scheduled_for, status, sent_at, run_after)
         VALUES ('r-old', 'a-old', '2026-08-01T07:00:00.000Z', 'pending', NULL, NULL)`,
      )
      .run();
    seedDb.close();

    process.env.DB_PATH = oldPath;
    resetDbInstance();
    const db = getDbInstance();

    // ── clinic root: slug/status/plan added + backfilled ──
    const clinic = getClinic();
    assert.ok(clinic, "clinic row survives");
    assert.equal(clinic!.name, "عيادة قديمة", "existing data preserved");
    assert.equal(clinic!.slug, "clinic-1", "slug backfilled from id (clinic-1)");
    assert.equal(clinic!.status, "active", "status defaults to active");
    assert.equal(clinic!.plan, null, "plan stays NULL (unset)");

    // ── reminder: clinic_id column added, existing row backfilled to 1 ──
    const reminderRow = db
      .prepare("SELECT clinic_id FROM reminder WHERE id = 'r-old'")
      .get() as { clinic_id: number };
    assert.equal(reminderRow.clinic_id, 1, "existing reminder rows get the compat default (id 1)");

    // ── the 6 new substrate tables exist ──
    const tableNames = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
    ).map((r) => r.name);
    for (const t of [
      "clinic_whatsapp_account",
      "user",
      "subscription",
      "media_file",
      "vector_embedding",
      "job",
    ]) {
      assert.ok(tableNames.includes(t), `${t} table created by migration`);
    }

    // ── the full unique slug index exists (built after backfill) ──
    const slugIdx = db
      .prepare(
        `SELECT * FROM sqlite_master WHERE type = 'index' AND name = 'idx_clinic_slug_all'`,
      )
      .get() as { sql: string } | undefined;
    assert.ok(slugIdx, "idx_clinic_slug_all index exists");
    assert.match(slugIdx!.sql, /UNIQUE/i, "slug index is unique");
    assert.doesNotMatch(slugIdx!.sql, /WHERE/i, "slug index covers every row");
  } finally {
    process.env.DB_PATH = prevDbPath;
    resetDbInstance();
    rmSync(oldWork, { recursive: true, force: true });
  }
});


test("upgrade removes the empty demo, preserving a customized, claimed or used clinic", () => {
  const saved = process.env.DB_PATH;
  const variants = ["empty", "custom", "owner", "legacy usage"] as const;
  try {
    for (const variant of variants) {
      resetDbInstance();
      process.env.DB_PATH = path.join(work, `demo-${variant}.db`);
      const d = getDbInstance();
      const demo = bootstrapClinic();
      assert.equal(demo.slug, "alnour-clinic");
      const kept = createClinic({ name: "Real tenant", address: "Real address", phone: "+201000000025", working_hours: {} });
      if (variant === "custom") d.prepare("UPDATE clinic SET address = ? WHERE id = ?").run("Updated address", demo.id);
      if (variant === "owner") d.prepare(`INSERT INTO "user" (clinic_id, email, role, password_hash) VALUES (?, 'owner@test.invalid', 'owner', 'fixture')`).run(demo.id);
      if (variant === "legacy usage") {
        d.exec("CREATE TABLE legacy_demo_usage (clinic_id INTEGER NOT NULL)");
        d.prepare("INSERT INTO legacy_demo_usage VALUES (?)").run(demo.id);
      }
      resetDbInstance();
      const reopened = getDbInstance();
      assert.equal(Boolean(reopened.prepare("SELECT 1 FROM clinic WHERE id = ?").get(demo.id)), variant !== "empty", variant);
      assert.ok(reopened.prepare("SELECT 1 FROM clinic WHERE id = ? AND slug = ?").get(kept.id, kept.slug));
      assert.deepEqual(reopened.pragma("foreign_key_check"), []);
    }
  } finally {
    resetDbInstance();
    if (saved === undefined) delete process.env.DB_PATH;
    else process.env.DB_PATH = saved;
  }
});
