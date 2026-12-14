/**
 * ConversationState db module (T019, US1) — drives the booking state machine (FR-03, FR-05).
 *
 * One row per customer. `state` is the machine node; `context` holds the pending JSON fields
 * (proposed slot, reason, last offer); `last_interaction_at` UTC drives the stale → reset(welcome)
 * rule; `step_started` marks when the current step began. Retention (FR-016) deletes these rows —
 * `context` is the only conversational content stored, so the daily scheduler purges that table
 * while `Appointment`/`AuditLog`/`Reminder` are retained.
 */
import { getDbInstance } from "../db.js";
import { phoneIdForms } from "../phoneIds.js";
import { ensureClinicId } from "./clinic.js";

export type ConversationStateValue =
  | "welcome"
  | "ask_reason"
  | "choosing_slot"
  | "collecting_details"
  | "confirming"
  | "done"
  | "escalate";

export interface ConversationStateRow {
  customer_id: string;
  clinic_id: number;
  state: ConversationStateValue;
  context: Record<string, unknown>;
  last_interaction_at: string;
  step_started: string;
  human_takeover: boolean; // 0 = bot, 1 = human took over (US3)
  /**
   * When the "the clinic team will answer you here" line was sent (2026-12-11). Its own column on
   * purpose: `context` is rewritten by the conversation flow on every turn, and a marker kept there
   * was dropped by the patient's own history write, so the holding line repeated on every message.
   * Null means the line has not been sent in this conversation.
   */
  takeover_holding_at: string | null;
}

/** Row as stored (context still a TEXT column). */
type ConversationStateStored = Omit<ConversationStateRow, "context" | "human_takeover"> & {
  context: string | null;
  human_takeover: number; // 0 or 1
  takeover_holding_at?: string | null;
};

// The id-form rules live in one module (2026-12-11) so the inbox, the patient page and this store
// cannot disagree about what the same patient is.
export { phoneIdForms } from "../phoneIds.js";

export interface ConversationStateUpsert {
  state: ConversationStateValue;
  context?: Record<string, unknown>;
}

/** Create or update the state row for a customer in one clinic, resetting the step clock. */
export function upsertConversationState(
  customerId: string,
  input: ConversationStateUpsert,
  clinicId = ensureClinicId(),
): ConversationStateRow {
  const now = new Date().toISOString();
  // Write to the row the patient already has, whichever id form it is keyed by (2026-12-11).
  // Meta delivers bare digits, whatsapp-web.js delivers `@c.us`; inserting under the arriving form
  // while a row exists under the other split one patient into two rows and dropped the booking
  // state of the first.
  const existingId = getConversationStateAnyForm(customerId, clinicId)?.customer_id ?? customerId;
  const row: ConversationStateStored = {
    customer_id: existingId,
    clinic_id: clinicId,
    state: input.state,
    context: input.context ? JSON.stringify(input.context) : null,
    last_interaction_at: now,
    step_started: now,
    human_takeover: 0, // default: bot owns the conversation
    // Not part of the INSERT below: the marker is never reset by an upsert, only by a stale reset
    // or by sending the line (2026-12-11).
    takeover_holding_at: null,
  };
  getDbInstance()
    .prepare(
      `INSERT INTO conversation_state (customer_id, clinic_id, state, context, last_interaction_at, step_started, human_takeover)
       VALUES (@customer_id, @clinic_id, @state, @context, @last_interaction_at, @step_started, @human_takeover)
       ON CONFLICT(clinic_id, customer_id) DO UPDATE SET
         state = excluded.state,
         context = excluded.context,
         last_interaction_at = excluded.last_interaction_at,
         step_started = excluded.step_started,
         human_takeover = conversation_state.human_takeover`,
    )
    .run(row);
  return getConversationState(customerId, clinicId)!;
}

/**
 * Read one patient's conversation inside one clinic. The clinic id is part of the key: the
 * same phone at another clinic is a different patient and must never return this row.
 */
export function getConversationState(
  customerId: string,
  clinicId = ensureClinicId(),
): ConversationStateRow | null {
  // Any id form, on purpose (2026-12-11): one patient has one row per clinic, whether the message
  // arrived from Meta (bare digits) or from whatsapp-web.js (`@c.us`). Reads that matched the exact
  // string saw nothing when the two disagreed, which silenced the bot for one form and split the
  // conversation when the other wrote.
  return getConversationStateAnyForm(customerId, clinicId);
}

/**
 * Set the human_takeover flag for one patient in one clinic.
 *
 * Exact id matches only. The old version used `customer_id LIKE '<phone>%'`, which flipped
 * every patient whose number started with the same digits — one dashboard click silenced a
 * whole block of patients.
 */
export function setHumanTakeover(
  customerId: string,
  value: boolean,
  clinicId = ensureClinicId(),
): void {
  const ids = phoneIdForms(customerId);
  const placeholders = ids.map(() => "?").join(", ");
  getDbInstance()
    .prepare(
      `UPDATE conversation_state
       SET human_takeover = ?,
           state = CASE WHEN ? = 0 AND state = 'escalate' THEN 'welcome' ELSE state END
       WHERE clinic_id = ? AND customer_id IN (${placeholders})`,
    )
    .run(value ? 1 : 0, value ? 1 : 0, clinicId, ...ids);
}

/**
 * The row for a patient, whatever form their id arrived in.
 *
 * WhatsApp hands the engine a chat id (`201234567890@c.us`), the dashboard and the operator
 * endpoints use the bare number, and the escalate paths write under whichever form they were
 * given. The exact-match read missed the row in the other form: the holding line was written to
 * one row and looked for in another, so it went out on every message (2026-12-11). Clinic scoping
 * is unchanged, so one clinic's patient is still never another's.
 */
export function getConversationStateAnyForm(
  customerId: string,
  clinicId = ensureClinicId(),
): ConversationStateRow | null {
  const ids = phoneIdForms(customerId);
  const placeholders = ids.map(() => "?").join(", ");
  const row = getDbInstance()
    .prepare(
      `SELECT * FROM conversation_state
       WHERE clinic_id = ? AND customer_id IN (${placeholders})
       ORDER BY CASE WHEN customer_id = ? THEN 0 ELSE 1 END
       LIMIT 1`,
    )
    .get(clinicId, ...ids, customerId) as ConversationStateStored | undefined;
  if (!row) return null;
  return {
    ...row,
    context: row.context ? (JSON.parse(row.context) as Record<string, unknown>) : {},
    human_takeover: row.human_takeover === 1,
    takeover_holding_at: row.takeover_holding_at ?? null,
  };
}

/**
 * Has the takeover holding line already been sent in this conversation?
 *
 * Reads the column, and falls back to the context key the earlier build wrote, so a volume that
 * was already running keeps the marker across the upgrade instead of greeting the patient twice.
 */
export function takeoverHoldingSent(
  customerId: string,
  clinicId = ensureClinicId(),
): boolean {
  const row = getConversationStateAnyForm(customerId, clinicId);
  if (!row) return false;
  if (row.takeover_holding_at) return true;
  // A volume that ran the previous build keeps the marker in `context`. Honour it and move it onto
  // the column, so a later context rewrite cannot drop it again.
  if ((row.context as Record<string, unknown>).takeover_holding_sent) {
    markTakeoverHoldingSent(customerId, clinicId);
    return true;
  }
  return false;
}

/**
 * Record that the holding line went out. One column, one statement: no turn's context write can
 * undo it (2026-12-11).
 */
export function markTakeoverHoldingSent(
  customerId: string,
  clinicId = ensureClinicId(),
): boolean {
  const ids = phoneIdForms(customerId);
  const placeholders = ids.map(() => "?").join(", ");
  const info = getDbInstance()
    .prepare(
      `UPDATE conversation_state SET takeover_holding_at = ?
       WHERE clinic_id = ? AND customer_id IN (${placeholders})`,
    )
    .run(new Date().toISOString(), clinicId, ...ids);
  return info.changes > 0;
}

/**
 * Forget the holding-line marker: a new conversation gets one greeting again (2026-12-11).
 *
 * Called by the idle auto-resume, the live path that ends a takeover conversation. A plain
 * hand-back does not clear it (a re-escalate stays silent); the stale/idle reset does.
 */
export function clearTakeoverHolding(customerId: string, clinicId = ensureClinicId()): boolean {
  const ids = phoneIdForms(customerId);
  const placeholders = ids.map(() => "?").join(", ");
  const info = getDbInstance()
    .prepare(
      `UPDATE conversation_state SET takeover_holding_at = NULL
       WHERE clinic_id = ? AND customer_id IN (${placeholders})`,
    )
    .run(clinicId, ...ids);
  return info.changes > 0;
}

/** Get the human_takeover flag for one patient in one clinic. */
export function getHumanTakeover(customerId: string, clinicId = ensureClinicId()): boolean {
  const row = getDbInstance()
    .prepare("SELECT human_takeover FROM conversation_state WHERE customer_id = ? AND clinic_id = ?")
    .get(customerId, clinicId) as { human_takeover: number } | undefined;
  return row?.human_takeover === 1;
}

/** Refresh `last_interaction_at` (a new message) without changing state or step clock. */
export function touchConversationState(customerId: string, clinicId = ensureClinicId()): void {
  const ids = phoneIdForms(customerId);
  const placeholders = ids.map(() => "?").join(", ");
  getDbInstance()
    .prepare(
      `UPDATE conversation_state SET last_interaction_at = ?
       WHERE clinic_id = ? AND customer_id IN (${placeholders})`,
    )
    .run(new Date().toISOString(), clinicId, ...ids);
}

/** Reset a stale session back to `welcome` with empty context (FR-03 stale rule). Returns true if a row was reset. */
export function resetConversationState(customerId: string, clinicId = ensureClinicId()): boolean {
  const now = new Date().toISOString();
  const ids = phoneIdForms(customerId);
  const info = getDbInstance()
    .prepare(
      `UPDATE conversation_state
       SET state = 'welcome', context = NULL, last_interaction_at = ?, step_started = ?, human_takeover = 0,
           -- A stale conversation is a new conversation: the next takeover greets the patient once
           -- more (2026-12-11). A hand-back does NOT clear it; a chat handed back and escalated
           -- again stays quiet, which is what the round-7 measurement asks for.
           takeover_holding_at = NULL
       WHERE clinic_id = ? AND customer_id IN (${ids.map(() => "?").join(", ")})`,
    )
    .run(now, now, clinicId, ...phoneIdForms(customerId));
  return info.changes > 0;
}

/** Delete the state row (retention FR-016). Returns true when a row was removed. */
export function deleteConversationState(customerId: string, clinicId = ensureClinicId()): boolean {
  const ids = phoneIdForms(customerId);
  const info = getDbInstance()
    .prepare(
      `DELETE FROM conversation_state WHERE clinic_id = ? AND customer_id IN (${ids.map(() => "?").join(", ")})`,
    )
    .run(clinicId, ...ids);
  return info.changes > 0;
}