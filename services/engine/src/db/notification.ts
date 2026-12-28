/**
 * Clinic notifications and the patient-message log (2026-12-09).
 *
 * The dashboard is where a clinic actually notices things, so every event that a human
 * must see is written here first: a new booking, a patient message the bot could not
 * answer, and a patient writing while staff had the conversation. WhatsApp delivery is a
 * separate, optional layer that may fail without losing the record.
 *
 * `message_log` is a plain counter of inbound patient messages and outbound bot replies so
 * the dashboard can show "the bot answered N today, and M were not answered" instead of a
 * made-up percentage.
 */
import { getDbInstance } from "../db.js";
import { isLidId, phoneKey } from "../phoneIds.js";

/**
 * One phone, one spelling (2026-12-24, parent). The same patient reached the queue as 201000180003
 * and +201000180003, and before that as an @lid and as bare digits. Every row and every comparison
 * uses this form: digits only, no plus, no device suffix, no international prefix, and a local
 * Egyptian mobile (01000180003) written as the country form it is.
 */
export function canonicalPhone(raw: string | null | undefined): string {
  const key = phoneKey(raw);
  if (!key || isLidId(key)) return key;
  let digits = key.replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  // Egypt: 20 + 10 digits, and the same number written 0 + 10 digits, are one number.
  if (digits.startsWith("20") && digits.length === 12) digits = digits.slice(2);
  if (digits.startsWith("0") && digits.length === 11) digits = digits.slice(1);
  return digits;
}

export type NotificationKind =
  | "booking"
  | "takeover"
  | "skipped"
  | "reschedule"
  | "price_question"
  | "complaint"
  // A patient sent a photo or a document: a human has to look at it, because the bot cannot
  // (2026-12-11, his own requirement: the patient must not be told nobody will see it).
  | "media_review"
  // The front desk has to know about a slot that just came free, and about a patient who is on the
  // way but late: learning it by looking at a dashboard is the same as not learning it (2026-12-13).
  | "no_show_notice"
  | "late_notice"
  // A patient asked for their data to be deleted (2026-12-13): erasure is an owner-only action, so
  // the clinic has to hear the request and answer it. The bot deletes nothing.
  | "data_deletion_request"
  // A patient cancelling in advance frees the slot, and the front desk has to hear that as a
  // cancellation rather than as a no-show (2026-12-13).
  | "cancellation"
  // A patient asking for medical advice («آخد مضاد حيوي؟») has a symptom, so the urgent path
  // answers it, but the queue row says what it is instead of «skipped» (2026-12-24, parent).
  | "medical_question"
  // A bleeding patient cannot look like a question about opening hours in the list a receptionist
  // scans (2026-12-24, parent). An emergency is its own kind and sorts first.
  | "emergency";

export interface ClinicNotification {
  id: number;
  clinic_id: number;
  kind: NotificationKind;
  phone: string | null;
  patient_name: string | null;
  message: string | null;
  bot_reply: string | null;
  detail: Record<string, unknown> | null;
  created_at: string;
  seen_at: string | null;
}

type NotificationRow = Omit<ClinicNotification, "detail"> & { detail: string | null };

function parseRow(row: NotificationRow): ClinicNotification {
  let detail: Record<string, unknown> | null = null;
  if (row.detail) {
    try {
      detail = JSON.parse(row.detail) as Record<string, unknown>;
    } catch {
      detail = null;
    }
  }
  return { ...row, detail };
}

/** Record something a human has to see. Never throws into the caller's flow. */
export function createNotification(input: {
  clinic_id: number;
  kind: NotificationKind;
  phone?: string | null;
  patient_name?: string | null;
  message?: string | null;
  bot_reply?: string | null;
  detail?: Record<string, unknown> | null;
  at?: string;
}): number | null {
  try {
    const db = getDbInstance();
    const at = input.at ?? new Date().toISOString();
    // One patient, one spelling: the row is written under the canonical phone, so a second write for
    // the same patient matches even when the provider spelled the number differently.
    const phone = String(input.phone ?? "");
    // One message, one row (2026-12-15, parent). Whatever path writes a row for an inbound message —
    // urgent, promise, handoff, skipped, price — the clinic's queue shows that message once. A second
    // row for the same text inside the same turn is merged into the first instead of inserted: the
    // detail keys are added (so a later urgent marker is kept), and a later row with no reason never
    // erases the reason the first one carried.
    // Only the generic queue row is merged. Rows that describe a specific thing (a picture, a file,
    // a booking) are their own events even when the wording repeats.
    // An emergency is the row for that message, whatever else writes afterwards (2026-12-24, live:
    // one bleeding message showed twice, once as emergency and once as a skipped row from the model's
    // escalation tool). A skipped row for the same patient inside the window merges into it.
    // One message, one row across spellings (2026-12-24, parent): the same number arrived as
    // 201000180003 and +201000180003 and wrote two rows. A generic row for a patient who already has
    // a specific one (an emergency or a medical question) merges into it, and a specific row absorbs
    // the generic rows already written for that patient in the window.
    const genericKinds = new Set<NotificationKind>(["skipped", "complaint", "price_question"]);
    const specificKinds = new Set<NotificationKind>(["emergency", "medical_question"]);
    if (phone) {
      const since = new Date(Date.parse(at) - 2 * 60_000).toISOString();
      const wanted = canonicalPhone(phone);
      const recent = (db
        .prepare(
          `SELECT id, kind, phone FROM notification
            WHERE clinic_id = ? AND created_at >= ?
            ORDER BY id ASC`,
        )
        .all(input.clinic_id, since) as Array<{ id: number; kind: NotificationKind; phone: string | null }>)
        .filter((row) => canonicalPhone(row.phone) === wanted);
      if (genericKinds.has(input.kind)) {
        const specific = recent.find((row) => specificKinds.has(row.kind));
        if (specific) return specific.id;
      }
      if (specificKinds.has(input.kind)) {
        for (const row of recent.filter((candidate) => genericKinds.has(candidate.kind))) {
          db.prepare("DELETE FROM notification WHERE id = ?").run(row.id);
        }
      }
    }
    if ((input.kind === "skipped" || input.kind === "medical_question" || input.kind === "emergency") && phone && input.message) {
      const since = new Date(Date.parse(at) - 2 * 60_000).toISOString();
      const wanted = canonicalPhone(phone);
      const prior = (db
        .prepare(
          `SELECT id, detail, phone FROM notification
            WHERE clinic_id = ? AND message = ? AND created_at >= ?
            ORDER BY id ASC`,
        )
        .all(input.clinic_id, input.message, since) as Array<{ id: number; detail: string | null; phone: string | null }>)
        .find((row) => canonicalPhone(row.phone) === wanted);
      if (prior) {
        const before = (() => {
          try {
            return JSON.parse(String(prior.detail ?? "{}")) as Record<string, unknown>;
          } catch {
            return {} as Record<string, unknown>;
          }
        })();
        const merged: Record<string, unknown> = { ...before, ...(input.detail ?? {}) };
        if (!(input.detail as { reason?: unknown } | null | undefined)?.reason && before.reason) {
          merged.reason = before.reason;
        }
        // A specific reason is never overwritten by a later generic one: the urgent and medical rows
        // are what the queue sorts and colours by, and a promise row merging in must not relabel them
        // (2026-12-24, test: the medicine row came back as "promise_without_row").
        const specific = new Set(["urgent_symptom", "medical_question"]);
        if (specific.has(String(before.reason)) && String((input.detail as { reason?: unknown } | null)?.reason) !== String(before.reason)) {
          merged.reason = before.reason;
        }
        db.prepare("UPDATE notification SET detail = ?, bot_reply = COALESCE(?, bot_reply) WHERE id = ?").run(
          Object.keys(merged).length ? JSON.stringify(merged) : null,
          input.bot_reply ?? null,
          prior.id,
        );
        return prior.id;
      }
    }
    const info = db
      .prepare(
        `INSERT INTO notification (clinic_id, kind, phone, patient_name, message, bot_reply, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.clinic_id,
        input.kind,
        phone || null,
        input.patient_name ?? null,
        input.message ?? null,
        input.bot_reply ?? null,
        input.detail ? JSON.stringify(input.detail) : null,
        at,
      );
    return Number(info.lastInsertRowid);
  } catch {
    return null;
  }
}

/**
 * Drop the row this turn just wrote for the same message (2026-12-13). A pain message wrote the
 * urgent row and, because the model call had failed, a second "skipped" row for the same message:
 * one message, one row for the clinic to read.
 */
export function dropRecentNotification(
  clinicId: number,
  phone: string,
  kind: NotificationKind,
  withinSeconds = 30,
): number {
  try {
    const since = new Date(Date.now() - withinSeconds * 1000).toISOString();
    const info = getDbInstance()
      .prepare(
        `DELETE FROM notification
          WHERE clinic_id = ? AND phone = ? AND kind = ? AND created_at >= ?`,
      )
      .run(clinicId, phone.replace(/@.*$/, ""), kind, since);
    return Number(info.changes ?? 0);
  } catch {
    return 0;
  }
}

/** Clinic-scoped list, newest first. */
export function listNotifications(
  clinicId: number,
  opts: { limit?: number; unseenOnly?: boolean; kinds?: NotificationKind[] } = {},
): ClinicNotification[] {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const clauses = ["clinic_id = ?"];
  const params: unknown[] = [clinicId];
  if (opts.unseenOnly) clauses.push("seen_at IS NULL");
  if (opts.kinds && opts.kinds.length > 0) {
    clauses.push(`kind IN (${opts.kinds.map(() => "?").join(",")})`);
    params.push(...opts.kinds);
  }
  params.push(limit);
  const rows = getDbInstance()
    .prepare(
      // An emergency is the first thing a receptionist must see, whatever else came in after it.
      `SELECT * FROM notification WHERE ${clauses.join(" AND ")}
        ORDER BY CASE WHEN kind = 'emergency' THEN 0 ELSE 1 END, created_at DESC, id DESC LIMIT ?`,
    )
    .all(...params) as NotificationRow[];
  return rows.map(parseRow);
}

/** Unseen counts per kind, for the dashboard badges. */
export function unseenCounts(clinicId: number): {
  total: number;
  skipped: number;
  takeover: number;
  booking: number;
} {
  const rows = getDbInstance()
    .prepare(
      `SELECT kind, COUNT(*) AS n FROM notification
       WHERE clinic_id = ? AND seen_at IS NULL GROUP BY kind`,
    )
    .all(clinicId) as Array<{ kind: NotificationKind; n: number }>;
  const out = { total: 0, skipped: 0, takeover: 0, booking: 0 };
  for (const r of rows) {
    out.total += r.n;
    if (r.kind === "skipped") out.skipped += r.n;
    if (r.kind === "takeover") out.takeover += r.n;
    if (r.kind === "booking") out.booking += r.n;
  }
  return out;
}

/** Mark notifications seen. Without ids, every unseen row of this clinic is marked. */
export function markNotificationsSeen(clinicId: number, ids?: number[], at?: string): number {
  const when = at ?? new Date().toISOString();
  const db = getDbInstance();
  if (ids && ids.length > 0) {
    const info = db
      .prepare(
        `UPDATE notification SET seen_at = ?
         WHERE clinic_id = ? AND seen_at IS NULL AND id IN (${ids.map(() => "?").join(",")})`,
      )
      .run(when, clinicId, ...ids);
    return info.changes;
  }
  return db
    .prepare("UPDATE notification SET seen_at = ? WHERE clinic_id = ? AND seen_at IS NULL")
    .run(when, clinicId).changes;
}

/** Append one line to the patient-message log. Never throws into the caller's flow. */
export function logMessage(
  clinicId: number,
  phone: string,
  direction: "in" | "out",
  body: string,
  at?: string,
): void {
  try {
    getDbInstance()
      .prepare(
        `INSERT INTO message_log (clinic_id, phone, direction, body, at) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(clinicId, phone, direction, body ?? "", at ?? new Date().toISOString());
  } catch {
    /* the log is a counter, never a reason to fail a patient's message */
  }
}

/** Inbound/outbound message counts since `sinceIso` (clinic-scoped). */
export function messageStats(clinicId: number, sinceIso: string): { inbound: number; outbound: number } {
  const rows = getDbInstance()
    .prepare(
      `SELECT direction, COUNT(*) AS n FROM message_log
       WHERE clinic_id = ? AND at >= ? GROUP BY direction`,
    )
    .all(clinicId, sinceIso) as Array<{ direction: string; n: number }>;
  const out = { inbound: 0, outbound: 0 };
  for (const r of rows) {
    if (r.direction === "in") out.inbound = r.n;
    if (r.direction === "out") out.outbound = r.n;
  }
  return out;
}
