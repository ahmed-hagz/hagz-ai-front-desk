/**
 * Retention purge (T049, extended by security review H3 2026-12-09).
 *
 * The privacy promise to a clinic is only true if something actually deletes the data. Once a
 * day this removes conversation state that has been idle longer than the retention window
 * (default 90 days, `CONVERSATION_RETENTION_DAYS`), plus stale media, vector rows, the message
 * log and old notifications. Old audit rows lose their free text and keep their skeleton.
 *
 * Kept on purpose: appointments, reminders, the customer row, and the audit columns that record
 * what happened (action, event_source, appointment_id, phone, at). A notification that belongs to
 * a conversation still sitting in the staff handover queue is kept as well: emptying that queue
 * would leave a patient waiting with nobody able to see why.
 */
import type Database from "better-sqlite3";

export interface PurgeResult {
  cutoff: string;
  conversations: number;
  media: number;
  vectors: number;
  messages: number;
  notifications: number;
  auditDetails: number;
}

export function retentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.CONVERSATION_RETENTION_DAYS ?? 90);
  if (!Number.isFinite(raw) || raw < 1) return 90;
  return Math.floor(raw);
}

/**
 * Keys an audit detail row may hold that are a patient's own words. The audit log keeps the
 * booking skeleton; these are the fields the privacy page promises to remove.
 */
const FREE_TEXT_KEYS = new Set([
  "message",
  "messages",
  "msgtext",
  "text",
  "body",
  "patient_message",
  "patient_name",
  "name",
  "reply",
  "bot_reply",
  "reason",
  "note",
  "notes",
  "content",
  "summary",
  "transcript",
  "complaint",
  "words",
]);

/** Recursive: nested objects are walked too, so `{changes:{name:{from,to}}}` loses its words. */
function scrubValue(value: unknown, depth: number): unknown {
  if (depth > 6) return null;
  if (Array.isArray(value)) return value.map((v) => scrubValue(v, depth + 1));
  if (value && typeof value === "object") {
    const kept: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      if (FREE_TEXT_KEYS.has(key.toLowerCase())) continue;
      kept[key] = scrubValue(inner, depth + 1);
    }
    return kept;
  }
  if (typeof value === "string") return value.length > 200 ? "[removed]" : value;
  return value;
}

function scrubDetail(raw: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const kept = scrubValue(parsed, 0) as Record<string, unknown>;
  return Object.keys(kept).length ? JSON.stringify(kept) : null;
}

/**
 * The same phone in every form the database uses: `201555555555@c.us`, `201555555555` and a
 * leading `+` all collapse to bare digits (review H3: the queue guard never matched because
 * notifications store digits and conversation_state stores the JID).
 */
function phoneKey(value: string | null | undefined): string {
  return String(value ?? "").replace(/@.*$/, "").replace(/\D/g, "");
}

/**
 * Delete everything older than the retention window. One transaction, safe to run twice: the
 * second run finds nothing left to remove.
 */
export function purgeExpired(
  db: Database.Database,
  opts: { days?: number; now?: Date } = {},
): PurgeResult {
  const days = opts.days ?? retentionDays();
  const now = opts.now ?? new Date();
  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();

  const run = db.transaction((): PurgeResult => {
    // Read the live handover queue before anything is deleted: these conversations and their
    // notifications stay. Identifiers are compared in one form (see phoneKey).
    const liveRows = db
      .prepare(
        "SELECT DISTINCT customer_id FROM conversation_state WHERE human_takeover = 1 OR state = 'escalate'",
      )
      .all() as Array<{ customer_id: string }>;
    const liveQueue = new Set(liveRows.map((r) => phoneKey(r.customer_id)).filter(Boolean));

    const messages = db.prepare("DELETE FROM message_log WHERE at < ?").run(cutoff).changes;

    const staleNotifications = db
      .prepare("SELECT id, phone FROM notification WHERE created_at < ?")
      .all(cutoff) as Array<{ id: number; phone: string | null }>;
    const deleteNotification = db.prepare("DELETE FROM notification WHERE id = ?");
    let notifications = 0;
    for (const row of staleNotifications) {
      if (liveQueue.has(phoneKey(row.phone))) continue;
      notifications += deleteNotification.run(row.id).changes;
    }

    const staleAudit = db
      .prepare("SELECT id, detail FROM audit_log WHERE at < ? AND detail IS NOT NULL")
      .all(cutoff) as Array<{ id: string; detail: string }>;
    const updateAudit = db.prepare("UPDATE audit_log SET detail = ? WHERE id = ?");
    let auditDetails = 0;
    for (const row of staleAudit) {
      const scrubbed = scrubDetail(row.detail);
      if (scrubbed === row.detail) continue;
      auditDetails += updateAudit.run(scrubbed, row.id).changes;
    }

    // A conversation still in the staff handover queue is never deleted: the queue is built from
    // these rows, so removing one leaves a patient waiting with nothing to act on.
    // Keyed on the clinic as well as the phone (review round 3): the same phone can be stale in one
    // clinic and live in another, and deleting by customer_id alone took the live row with it.
    const staleConversations = db
      .prepare("SELECT customer_id, clinic_id FROM conversation_state WHERE last_interaction_at < ?")
      .all(cutoff) as Array<{ customer_id: string; clinic_id: number | null }>;
    const deleteConversation = db.prepare(
      "DELETE FROM conversation_state WHERE customer_id = ? AND clinic_id IS ?",
    );
    let conversations = 0;
    for (const row of staleConversations) {
      if (liveQueue.has(phoneKey(row.customer_id))) continue;
      conversations += deleteConversation.run(row.customer_id, row.clinic_id).changes;
    }
    const media = db.prepare("DELETE FROM media_file WHERE created_at < ?").run(cutoff).changes;
    const vectors = db.prepare("DELETE FROM vector_embedding WHERE created_at < ?").run(cutoff).changes;

    return { cutoff, conversations, media, vectors, messages, notifications, auditDetails };
  });

  return run();
}
