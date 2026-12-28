-- ============================================================================
-- AI Front Desk — portable schema (data-model.md)
-- ============================================================================
-- Multi-tenant SaaS (constitution IX): every tenant-owned table carries
-- `clinic_id INTEGER NOT NULL REFERENCES clinic(id)` — the mandatory tenant key.
-- Clinic is the tenant root; `slug` is its unique human-readable identifier (FR-001,
-- TASKS-001: identifier stays INTEGER PK; slug UNIQUE carries public identity).
-- Conventions (constitution I timezone rule):
--   * All instants stored as TEXT ISO-8601 in UTC (except slot bounds, which are
--     stored in clinic-local wall-clock terms — see Appointment notes).
--   * No SQLite-only SQL in logic; types chosen with an eye to an eventual
--     PostgreSQL move (research.md R4). App generates TEXT PKs (no AUTOINCREMENT).
--   * Idempotent: safe to re-run against an existing database.
--
-- Executed automatically by the engine's thin DB layer (services/engine/src/db.ts)
-- on first connection. Foreign keys are enabled per-connection in db.ts.

CREATE TABLE IF NOT EXISTS clinic (
  id             INTEGER PRIMARY KEY,
  name           TEXT    NOT NULL,
  name_en        TEXT,              -- English display name (optional, fallback to name)
  address        TEXT    NOT NULL,
  phone          TEXT    NOT NULL,
  slug           TEXT    NOT NULL UNIQUE,  -- legacy tables get a full unique index in applyMigrations
  status         TEXT    NOT NULL DEFAULT 'active'
                 CHECK (status IN ('pending','active','suspended')),
  plan           TEXT,              -- subscription plan label (US4); NULL = unset
  working_hours  TEXT    NOT NULL,  -- JSON: weekly template, clinic-local, e.g. {"sun":[["09:00","14:00"]]}
  slot_minutes   INTEGER NOT NULL DEFAULT 20,
  tz             TEXT    NOT NULL,  -- IANA, e.g. 'Africa/Cairo'
  reminder_leads TEXT    NOT NULL DEFAULT '["86400","7200"]',  -- JSON: seconds before slot_start (24h, 2h)
  services       TEXT    NOT NULL DEFAULT '[]',  -- JSON: [{name, description?}]
  doctors        TEXT    NOT NULL DEFAULT '[]',  -- JSON: [{name, specialty?}]
  price_list     TEXT    NOT NULL DEFAULT '[]',  -- JSON: [{service, price, currency?}]
  holidays       TEXT    NOT NULL DEFAULT '[]',  -- JSON: [{date:'YYYY-MM-DD', to?:'YYYY-MM-DD', reason?}] one-off closures
  breaks         TEXT    NOT NULL DEFAULT '[]',  -- JSON: [{start:'HH:MM', end:'HH:MM', days?:['sun',...]}] daily breaks
  min_lead_minutes   INTEGER NOT NULL DEFAULT 0, -- same-day cutoff: a slot must start at least N minutes from now
  alert_phone        TEXT NOT NULL DEFAULT '', -- the number the owner is alerted on; never the clinic's own line
  booking_horizon_days INTEGER NOT NULL DEFAULT 0  -- 0 = no limit; N = offer at most N days ahead
);

-- idx_clinic_status is built by the engine's applyMigrations (services/engine/src/db.ts):
-- on an old volume the `status` column is ADD COLUMN'd there, and a schema.sql index
-- would validate the missing column at CREATE time and kill the boot.

CREATE TABLE IF NOT EXISTS customer (
  id                TEXT PRIMARY KEY,
  clinic_id         INTEGER NOT NULL REFERENCES clinic(id),
  phone             TEXT    NOT NULL,             -- stable identity for lookup (FR-010)
  name              TEXT,                         -- gathered during the flow
  language          TEXT    NOT NULL DEFAULT 'ar',
  created_at        TEXT    NOT NULL,             -- UTC ISO-8601
  last_activity_at  TEXT    NOT NULL,             -- UTC ISO-8601
  erased_at         TEXT                           -- right-to-erasure marker (FR-018)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_customer_phone_per_clinic
  ON customer (clinic_id, phone);

CREATE TABLE IF NOT EXISTS appointment (
  id          TEXT PRIMARY KEY,
  clinic_id   INTEGER NOT NULL REFERENCES clinic(id),
  customer_id TEXT REFERENCES customer(id),      -- null only if customer row erased (retained booking)
  phone       TEXT    NOT NULL,                  -- denormalized so a booking survives erasure
  name        TEXT    NOT NULL,                  -- denormalized
  reason      TEXT,                              -- consultation type (if clinic requires)
  doctor_name TEXT,                              -- Phase 2: assigned doctor (e.g. "د. أحمد النور")
  doctor_id   TEXT,                              -- the doctor's id in the clinic's list; the overlap key
  start_at    TEXT    NOT NULL,                  -- clinic-local slot bounds on the wall calendar
  end_at      TEXT    NOT NULL,
  status      TEXT    NOT NULL CHECK (status IN ('pending','confirmed','cancelled')),
  source      TEXT    NOT NULL DEFAULT 'whatsapp',
  created_at  TEXT    NOT NULL,                  -- UTC ISO-8601
  updated_at  TEXT    NOT NULL                   -- UTC ISO-8601
);

CREATE INDEX IF NOT EXISTS idx_appointment_slot
  ON appointment (clinic_id, status, start_at);


CREATE TABLE IF NOT EXISTS knowledge_base (
  id           TEXT PRIMARY KEY,
  clinic_id    INTEGER NOT NULL REFERENCES clinic(id),
  question_key TEXT    NOT NULL,                 -- e.g. 'hours','address','fees'
  keywords     TEXT    NOT NULL,                 -- JSON: Arabic words for local matching (FR-012)
  answer       TEXT                              -- exact Arabic answer; NULL → escalate (FR-013)
);

CREATE TABLE IF NOT EXISTS conversation_state (
  customer_id        TEXT    NOT NULL,
  clinic_id          INTEGER NOT NULL REFERENCES clinic(id),
  state              TEXT    NOT NULL,           -- welcome/ask_reason/choosing_slot/collecting_details/confirming/done/escalate
  context            TEXT,                       -- JSON: pending fields (proposed slot_start, reason, last offer)
  last_interaction_at TEXT   NOT NULL,           -- drives stale → reset to welcome
  step_started       TEXT    NOT NULL,           -- UTC ISO-8601
  human_takeover     INTEGER NOT NULL DEFAULT 0, -- 0 = bot, 1 = human took over (US3)
  takeover_holding_at TEXT,                      -- when the "staff will answer you" line was sent (2026-12-11)
  PRIMARY KEY (clinic_id, customer_id)            -- one conversation per patient PER clinic
);

CREATE TABLE IF NOT EXISTS reminder (
  id             TEXT PRIMARY KEY,
  clinic_id      INTEGER NOT NULL REFERENCES clinic(id),  -- mandatory tenant key (constitution IX)
  appointment_id TEXT NOT NULL REFERENCES appointment(id),
  scheduled_for  TEXT NOT NULL,                  -- UTC instant this reminder leads to fire
  status         TEXT NOT NULL CHECK (status IN ('pending','sent','acknowledged','superseded')),
  sent_at        TEXT,                           -- UTC ISO-8601 when actually dispatched
  delivery_mode  TEXT,                           -- text (inside the 24h window) | template (outside)
  run_after      TEXT,                           -- UTC instant when the ack reply was recorded
  attempt_count  INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,                          -- UTC instant when another dispatch may be tried
  failed_at      TEXT,                           -- terminal outcome, never a send timestamp
  failure_code   TEXT                            -- bounded internal reason code
);

CREATE INDEX IF NOT EXISTS idx_reminder_due
  ON reminder (status, scheduled_for);

-- idx_reminder_clinic is built by applyMigrations after ADD COLUMN clinic_id (same
-- old-vol-leak as idx_clinic_status above).

-- First-run claim (security review L5): a single row means "an owner already exists", so two
-- simultaneous signups on a fresh install cannot both create one.
CREATE TABLE IF NOT EXISTS first_run_claim (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  claimed_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id             TEXT PRIMARY KEY,
  clinic_id      INTEGER NOT NULL REFERENCES clinic(id),
  appointment_id TEXT REFERENCES appointment(id),
  phone          TEXT,                           -- survives erasure (no conversation body stored)
  action         TEXT    NOT NULL,               -- booking/confirm/cancel/modify/escalate/erasure
  event_source   TEXT    NOT NULL,               -- whatsapp/admin/scheduler
  detail         TEXT,                           -- JSON: changed fields, old→new
  at             TEXT    NOT NULL                -- UTC ISO-8601
);

CREATE INDEX IF NOT EXISTS idx_audit_appointment
  ON audit_log (appointment_id);

-- Retention (FR-016, constitution I): ConversationState rows are deleted by the
-- daily scheduler job; appointment/audit_log/reminder are retained (no body).

-- ============================================================================
-- Multi-tenant substrate (constitution IX, FR-002/003/004/005/007)
-- ============================================================================
-- All new tables are tenant-owned: `clinic_id INTEGER NOT NULL REFERENCES clinic(id)`.
-- The 90-day retention + vector purge (FR-018) operate on these per-clinic.

-- Sole inbound resolver (FR-003): a WABA / Meta Phone Number ID maps to exactly one
-- clinic. `phone_number_id` and `to_number` are each unique platform-wide, so a number
-- can never be linked to two clinics (FR-010 dup → 409 at the API layer).
CREATE TABLE IF NOT EXISTS clinic_whatsapp_account (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  clinic_id       INTEGER NOT NULL REFERENCES clinic(id),
  waba_account_id TEXT    NOT NULL DEFAULT '',
  phone_number_id TEXT    NOT NULL UNIQUE,   -- source of truth for inbound resolution
  to_number       TEXT    NOT NULL UNIQUE,   -- the clinic's receiving number
  status          TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  -- This clinic's own Cloud API access token (2026-12-13). Empty means the clinic has no Cloud API
  -- credentials yet: an outbound send must then fail closed, never borrow another clinic's token.
  access_token    TEXT    NOT NULL DEFAULT '',
  created_at      TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_cwa_clinic ON clinic_whatsapp_account (clinic_id);

-- Per-clinic usage (2026-12-09): turns and provider tokens per clinic per local day. Feeds the
-- owner's cost view and the operator's fairness check; see MODEL-ECONOMICS.md.
CREATE TABLE IF NOT EXISTS clinic_usage_daily (
  clinic_id         INTEGER NOT NULL REFERENCES clinic(id),
  day               TEXT    NOT NULL,          -- YYYY-MM-DD in the clinic's timezone
  turns             INTEGER NOT NULL DEFAULT 0,
  requests          INTEGER NOT NULL DEFAULT 0,
  prompt_tokens     INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (clinic_id, day)
);


-- Dashboard login (US3, FR-014): clinic scope + role carried by the JWT (FR-015).
CREATE TABLE IF NOT EXISTS "user" (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  clinic_id     INTEGER NOT NULL REFERENCES clinic(id),
  email         TEXT    NOT NULL,
  password_hash TEXT    NOT NULL DEFAULT '',
  role          TEXT    NOT NULL DEFAULT 'owner' CHECK (role IN ('owner','receptionist','platform_admin')),
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (clinic_id, email)
);

-- Subscription + billing state (US4, FR-016..018): status drives bot suspension.
CREATE TABLE IF NOT EXISTS subscription (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  clinic_id       INTEGER NOT NULL REFERENCES clinic(id),
  provider        TEXT    NOT NULL DEFAULT 'paymob' CHECK (provider IN ('paymob','stripe')),
  plan            TEXT    NOT NULL DEFAULT 'free',
  status          TEXT    NOT NULL DEFAULT 'active'
                  CHECK (status IN ('trial','active','grace','suspended','cancelled')),
  grace_until     TEXT,                   -- UTC; when the 3-day grace expires → suspended
  message_balance INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at      TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_subscription_clinic ON subscription (clinic_id);

-- Clinic media (FR-005): object_key lives under '/clinics/{clinic_id}/…'; served only
-- via presigned, time-limited URLs after per-clinic authorization.
CREATE TABLE IF NOT EXISTS media_file (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  clinic_id   INTEGER NOT NULL REFERENCES clinic(id),
  object_key  TEXT    NOT NULL,
  mime_type   TEXT    NOT NULL DEFAULT '',
  uploaded_by INTEGER REFERENCES "user"(id),
  created_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (clinic_id, object_key)
);

-- RAG scope (FR-004): every similarity query MUST carry clinic_id; purged on hard-delete (FR-018).
CREATE TABLE IF NOT EXISTS vector_embedding (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  clinic_id  INTEGER NOT NULL REFERENCES clinic(id),
  chunk      TEXT    NOT NULL,
  embedding  BLOB,                        -- float32 blob (US1 RAG)
  source_id  TEXT    NOT NULL DEFAULT '',
  created_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_vector_embedding_clinic ON vector_embedding (clinic_id);

-- Per-tenant job queue (FR-007): WhatsApp dispatch, reminders, background ops. One
-- clinic's load can never stall another's (noisy-neighbor prevention).
CREATE TABLE IF NOT EXISTS job (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  clinic_id  INTEGER NOT NULL REFERENCES clinic(id),
  type       TEXT    NOT NULL,
  payload    TEXT    NOT NULL DEFAULT '{}',
  status     TEXT    NOT NULL DEFAULT 'pending'
             CHECK (status IN ('pending','running','done','failed','cancelled')),
  run_at     TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  attempts   INTEGER NOT NULL DEFAULT 0,
  created_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_job_due    ON job (status, run_at);
CREATE INDEX IF NOT EXISTS idx_job_clinic ON job (clinic_id);

-- ============================================================================
-- Clinic notifications + patient-message log (2026-12-09)
-- ----------------------------------------------------------------------------
-- The dashboard is where a clinic actually notices things. A new booking, or a
-- patient message the bot could not answer, is written here FIRST; WhatsApp is
-- an optional delivery layer that may fail without losing the record.
-- ============================================================================
CREATE TABLE IF NOT EXISTS notification (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  clinic_id      INTEGER NOT NULL REFERENCES clinic(id),
  kind           TEXT    NOT NULL,               -- booking | takeover | skipped | reschedule
  phone          TEXT,
  patient_name   TEXT,
  message        TEXT,                           -- the patient's own words
  bot_reply      TEXT,                           -- what the bot said, when it said anything
  detail         TEXT,                           -- JSON: appointment id, doctor, slot
  created_at     TEXT    NOT NULL,               -- UTC ISO-8601
  seen_at        TEXT                            -- NULL until staff looked at it
);

CREATE INDEX IF NOT EXISTS idx_notification_clinic
  ON notification (clinic_id, created_at);

CREATE INDEX IF NOT EXISTS idx_notification_unseen
  ON notification (clinic_id, seen_at);

-- One row per inbound patient message and per outbound bot reply, so the
-- dashboard can count what actually happened instead of showing a guess.
CREATE TABLE IF NOT EXISTS message_log (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  clinic_id      INTEGER NOT NULL REFERENCES clinic(id),
  phone          TEXT    NOT NULL,
  direction      TEXT    NOT NULL,               -- in | out
  body           TEXT    NOT NULL DEFAULT '',
  at             TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_message_log_clinic
  ON message_log (clinic_id, at);


-- Queue mode (2026-12-21). A clinic that runs on turns instead of appointments gives a patient a
-- number for the day and an approximate arrival time computed from the queue itself. One number
-- per patient per day, unique per clinic and day, so two patients at the same second cannot share
-- one. Tickets never carry over: a ticket belongs to the day it was issued.
CREATE TABLE IF NOT EXISTS queue_ticket (
  id          TEXT PRIMARY KEY,
  clinic_id   INTEGER NOT NULL REFERENCES clinic(id),
  day         TEXT    NOT NULL,                  -- clinic-local YYYY-MM-DD
  number      INTEGER NOT NULL,                  -- 1, 2, 3 ... per clinic per day
  phone       TEXT    NOT NULL,
  name        TEXT,
  status      TEXT    NOT NULL CHECK (status IN ('waiting','called','in_service','done','missed','dropped')),
  estimate_at TEXT,                              -- clinic-local HH:MM given at issue, for the record
  called_at   TEXT,                              -- UTC ISO-8601
  started_at  TEXT,
  finished_at TEXT,
  created_at  TEXT    NOT NULL,
  updated_at  TEXT    NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_queue_ticket_number
  ON queue_ticket (clinic_id, day, number);

CREATE INDEX IF NOT EXISTS idx_queue_ticket_open
  ON queue_ticket (clinic_id, day, status, number);
