/**
 * Scheduler — reminder selection + dispatch (US2, T032/T033, plan Step 7).
 *
 * NO LLM: reminder text is deterministic Arabic rendered from the appointment + clinic
 * rows (data-model.md), so a delivery can never drift from the booked slot. Each tick:
 *
 *   1. listDueReminders  — pending rows whose `scheduled_for` has passed, joined to a
 *      CONFIRMED appointment + its clinic (a cancelled appointment's stray pending rows
 *      are never selected).
 *   2. POST /internal/send on the gateway for each due row (10s AbortController timeout).
 *   3. Record gateway acceptance, a laddered transient retry (up to the appointment), or a
 *      terminal failure for an explicit rejection.
 * A guarded DB claim is taken before network I/O. It limits attempts across restarts
 * and overlapping ticks. It cannot guarantee exactly-once external delivery.
 */
import { naiveToUtc, reminderSendSchema } from "@ai-front-desk/contracts";
import { getDbInstance } from "./db.js";

/** A due reminder joined with the fields the Arabic renderer needs. */
export interface DueReminder {
  reminder_id: string;
  appointment_id: string;
  clinic_id: number;
  scheduled_for: string; // UTC ISO-8601 the reminder leads to fire
  start_at: string; // clinic-local naive appointment slot (wall calendar)
  patient_name: string;
  phone: string;
  clinic_name: string;
  clinic_address: string;
  clinic_phone: string;
}

export interface DispatchResult {
  sent: number;
  failed: number;
  skipped: number; // gateway accepted but a concurrent tick already marked it sent
}

export interface DispatchOptions {
  gatewayUrl?: string; // defaults to env GATEWAY_URL
  now?: string; // injected "now" for tests
  fetchImpl?: typeof fetch; // injected fetch for tests
}

const DISPATCH_TIMEOUT_MS = 10_000;
/**
 * Transient-failure retry ladder: 2, 5, 10 then 30 minutes, capped at 30 minutes for every
 * later attempt. Retries continue until the appointment's own start instant instead of
 * stopping after a fixed number of tries or a fixed six-minute window, so a gateway that is
 * down for ten minutes still delivers the reminder.
 */
export const RETRY_LADDER_MS = [120_000, 300_000, 600_000, 1_800_000] as const;
export const MAX_RETRY_DELAY_MS = RETRY_LADDER_MS[RETRY_LADDER_MS.length - 1];

/** Delay before the next attempt, given how many attempts have already been claimed. */
export function retryDelayMs(attemptsSoFar: number): number {
  return RETRY_LADDER_MS[Math.min(Math.max(attemptsSoFar, 0), RETRY_LADDER_MS.length - 1)];
}

/**
 * Failure codes. The first three are explicit rejections (terminal on the spot); the last
 * two record the end of retrying for other reasons, not a claim that the patient refused.
 */
type FailureCode =
  | "recipient_not_registered"
  | "request_rejected"
  | "auth_failed"
  | "appointment_elapsed"
  | "outbound_policy_refused";
type GatewayOutcome = {kind: "ok"; mode?: "text" | "template"} | {kind: "retry"} | {kind: "reject"; code: FailureCode; reason?: string};

/** The appointment's start instant in UTC ms, or null when the zone cannot be resolved. */
function appointmentDeadline(startAt: string, timeZone: string): number | null {
  try {
    const iso = naiveToUtc(startAt, timeZone);
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

function claimAttempt(id: string, now: string): boolean {
  const db = getDbInstance();
  const claim = db.transaction(() => {
    const row = db
      .prepare(
        `SELECT r.attempt_count, a.start_at, c.tz AS clinic_tz
         FROM reminder r
         JOIN appointment a ON a.id = r.appointment_id
         JOIN clinic c ON c.id = a.clinic_id
         WHERE r.id = ? AND r.status = 'pending' AND (r.next_attempt_at IS NULL OR r.next_attempt_at <= ?)`,
      )
      .get(id, now) as { attempt_count: number; start_at: string; clinic_tz: string } | undefined;
    if (!row) return false;
    // Same fallback as the rest of the codebase: an empty or unusable clinic zone must not
    // turn the deadline into "never" and leave the row retrying forever.
    const deadline = appointmentDeadline(row.start_at, row.clinic_tz || "Africa/Cairo");
    // The appointment has already started: never send a reminder for it.
    if (deadline !== null && Date.parse(now) >= deadline) {
      markReminderFailed(id, now, "appointment_elapsed", "expired");
      return false;
    }
    // Walk the ladder until the appointment instant; the last rung may be shortened so the
    // final attempt lands at the deadline, where the check above stops further sends.
    const nextAt = Math.min(Date.parse(now) + retryDelayMs(row.attempt_count), deadline ?? Number.POSITIVE_INFINITY);
    return db.prepare(`UPDATE reminder SET attempt_count = attempt_count + 1, next_attempt_at = ?
      WHERE id = ? AND status = 'pending' AND EXISTS (
        SELECT 1 FROM appointment WHERE id = reminder.appointment_id AND status = 'confirmed'
      )`).run(new Date(nextAt).toISOString(), id).changes === 1;
  });
  return claim.immediate();
}


// ── Arabic rendering ───────────────────────────────────────────────────────────

const AR_DIGITS = "٠١٢٣٤٥٦٧٨٩";
/** JS `Date.getUTCDay()` (0=Sun…6=Sat) → Arabic weekday (same trick as booking.ts). */
const WEEKDAY_AR = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];
const MONTH_AR = [
  "يناير",
  "فبراير",
  "مارس",
  "أبريل",
  "مايو",
  "يونيو",
  "يوليو",
  "أغسطس",
  "سبتمبر",
  "أكتوبر",
  "نوفمبر",
  "ديسمبر",
];

/** ASCII digits → Arabic-Indic digits (٠١٢٣٤٥٦٧٨٩), the default Egyptian clock. */
function arDigits(s: string): string {
  return s.replace(/\d/g, (d) => AR_DIGITS[Number(d)]);
}

/**
 * Format a 24-hour time string ("19:00:00" or "2026-08-15T19:00:00") into
 * Egyptian colloquial 12-hour format with Arabic-Indic digits and period ("٧:٠٠ مساءً").
 */
export function formatTime12hArabic(timeStr: string): string {
  if (!timeStr) return "";
  const t = timeStr.includes("T") ? timeStr.slice(11, 16) : timeStr.slice(0, 5);
  const [hStr, mStr = "00"] = t.split(":");
  let h = parseInt(hStr, 10);
  if (isNaN(h)) return timeStr;
  const period = h >= 12 ? "مساءً" : "صباحاً";
  h = h % 12;
  if (h === 0) h = 12;
  return `${arDigits(String(h))}:${arDigits(mStr)} ${period}`;
}

/**
 * Deterministic Arabic reminder text (no LLM). `start_at` is the clinic-local naive slot
 * bound ("YYYY-MM-DDTHH:MM:SS"), so weekday + date + time all come straight off the
 * wall calendar the patient agreed to — never an offset-converted instant.
 */
export function renderReminderText(r: DueReminder): string {
  const [datePart, timePart] = r.start_at.split("T");
  const [, month, day] = datePart.split("-");
  const year = datePart.slice(0, 4);
  const weekday = WEEKDAY_AR[new Date(`${datePart}T00:00:00Z`).getUTCDay()];
  const timeAr = formatTime12hArabic(timePart);
  const dateAr = `${arDigits(day)} ${MONTH_AR[Number(month) - 1]} ${arDigits(year)}`;
  return (
    `تذكير من ${r.clinic_name}: عندك موعد يوم ${weekday} ${dateAr} الساعة ${timeAr}` +
    `، ${r.clinic_address}` +
    (r.clinic_phone ? ` — للتواصل والاستفسار: ${r.clinic_phone}` : "") +
    ` — لتأكيد الحضور رد بـ "تأكيد"، أو لو حابب تعدّل أو تلغي رد هنا.`
  );
}



// ── Selection ─────────────────────────────────────────────────────────────────

/** Pending reminders due at/before `nowIso` on confirmed appointments, newest-first. */
export function listDueReminders(nowIso: string): DueReminder[] {
  const rows = getDbInstance()
    .prepare(
      `SELECT r.id AS reminder_id,
              r.appointment_id,
              a.clinic_id AS clinic_id,
              r.scheduled_for,
              a.start_at,
              a.name AS patient_name,
              a.phone,
              c.name AS clinic_name,
              c.address AS clinic_address,
              c.phone AS clinic_phone
       FROM reminder r
       JOIN appointment a ON a.id = r.appointment_id
       JOIN clinic c ON c.id = a.clinic_id
       WHERE r.status = 'pending'
         AND r.scheduled_for <= ?
         AND (r.next_attempt_at IS NULL OR r.next_attempt_at <= ?)
         AND a.status = 'confirmed'
       ORDER BY r.scheduled_for ASC`,
    )
    .all(nowIso, nowIso) as DueReminder[];
  return rows;
}

/** Record gateway acceptance only if the reminder is still pending. */
export function markReminderSent(
  id: string,
  sentAtIso: string,
  deliveryMode: "text" | "template" = "text",
): number {
  const result = getDbInstance()
    .prepare(
      "UPDATE reminder SET status = 'sent', sent_at = ?, delivery_mode = ?, next_attempt_at = NULL WHERE id = ? AND status = 'pending'",
    )
    .run(sentAtIso, deliveryMode, id);
  return result.changes;
}

/**
 * Terminal failure, stored separately from the old status enum for existing SQLite volumes.
 * `delivery_mode` keeps the reason readable: 'refused' only when the provider rejected the
 * message, 'expired' when retrying simply ran out of time before the appointment.
 */
export function markReminderFailed(
  id: string,
  at: string,
  code: FailureCode,
  mode: "refused" | "expired" = "refused",
): number {
  return getDbInstance().prepare(`UPDATE reminder
    SET status = 'superseded', delivery_mode = ?, failed_at = ?, failure_code = ?, next_attempt_at = NULL
    WHERE id = ? AND status = 'pending'`).run(mode, at, code, id).changes;
}

// ── Dispatch ──────────────────────────────────────────────────────────────────

/** Shared-secret header for gateway calls, when the deployment sets one. */
function internalHeaders(): Record<string, string> {
  const token = (process.env.INTERNAL_API_TOKEN ?? "").trim();
  return token ? { "x-internal-token": token } : {};
}

async function postToGateway(
  fetchImpl: typeof fetch,
  gatewayUrl: string,
  payload: unknown,
): Promise<GatewayOutcome> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DISPATCH_TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${gatewayUrl}/internal/send`, {
      method: "POST",
      // The gateway guards /internal/send with the shared secret. Without it the call came back
      // 401, which reads as a permanent rejection: reminders were dropped and never retried.
      headers: { "Content-Type": "application/json", ...internalHeaders() },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (res.ok) {
      const body = await res.json().catch(() => null) as { ok?: boolean; transport?: string; sent?: string } | null;
      if (!body?.ok) return {kind: "retry"};
      const mode = body.sent === "text" || body.sent === "template" ? body.sent : undefined;
      return {kind: "ok", mode};
    }
    if (res.status === 422) {
      const body = await res.json().catch(() => null) as { error?: string } | null;
      if (body?.error === "recipient_not_registered") return {kind: "reject", code: "recipient_not_registered"};
    }
    if (res.status === 403) {
      // The reason decides whether this is a dead end or a message that needs a template
      // (2026-12-16). It is the gateway's own refusal string, never the patient's text.
      const body = await res.json().catch(() => null) as { error?: string } | null;
      return {kind: "reject", code: "outbound_policy_refused", reason: String(body?.error ?? "")};
    }
    if (res.status === 400) return {kind: "reject", code: "request_rejected"};
    if (res.status === 401) {
      // A wrong shared secret cannot be fixed by retrying, and the number and text must not
      // appear in the log. Loud, because every reminder stops until the config is corrected.
      console.error(
        "[scheduler] reminders: gateway rejected the shared secret (401). Check that INTERNAL_API_TOKEN matches on the scheduler and the gateway; reminders will not retry until it is fixed.",
      );
      return {kind: "reject", code: "auth_failed"};
    }
    return {kind: "retry"};
  } catch {
    console.warn("[scheduler] reminders: gateway request failed or timed out");
    return {kind: "retry"};
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The approved reminder template, when the deployment has one (2026-12-16).
 *
 * Nothing here writes copy: the wording lives in Meta's approved template, and this only says which
 * template to use. Until a name is configured, a reminder that falls outside the window is refused
 * exactly as before.
 */
export function reminderTemplateConfig(): { name: string; language: string } | null {
  const name = String(process.env.REMINDER_TEMPLATE_NAME ?? "").trim();
  if (!name) return null;
  const language = String(process.env.REMINDER_TEMPLATE_LANG ?? "ar").trim() || "ar";
  return { name, language };
}

/**
 * The values for the template's variables, in the order the approved body expects them:
 * patient name, clinic name, weekday and date, time. Provisional until the wording is approved —
 * when it is, this order is checked against it and changed here, in one place.
 */
export function renderReminderTemplateValues(r: DueReminder): string[] {
  const [datePart, timePart] = r.start_at.split("T");
  const [, month, day] = datePart.split("-");
  const year = datePart.slice(0, 4);
  const weekday = WEEKDAY_AR[new Date(`${datePart}T00:00:00Z`).getUTCDay()];
  return [
    String(r.patient_name ?? "").trim(),
    String(r.clinic_name ?? "").trim(),
    `${weekday} ${arDigits(day)} ${MONTH_AR[Number(month) - 1]} ${arDigits(year)}`,
    formatTime12hArabic(timePart),
  ];
}

/** A refusal that means "outside the 24-hour window", where only a template may leave. */
const WINDOW_REFUSAL = /no_prior_inbound|cloud_window_closed|no_template_configured|outbound_templates_disabled/;

/**
 * Dispatch every due reminder to the gateway. Returns {sent, failed, skipped}. Safe to
 * call every minute from the cron tick; a DB claim is acquired before dispatch.
 */
export async function dispatchDueReminders(opts: DispatchOptions = {}): Promise<DispatchResult> {
  const gatewayUrl = opts.gatewayUrl ?? process.env.GATEWAY_URL;
  if (!gatewayUrl) {
    console.warn("[scheduler] reminders: GATEWAY_URL not set — skipping dispatch");
    return { sent: 0, failed: 0, skipped: 0 };
  }
  const now = opts.now ?? new Date().toISOString();
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const due = listDueReminders(now);

  let sent = 0;
  let failed = 0;
  let skipped = 0;
  for (const reminder of due) {
    const payload = reminderSendSchema.parse({
      clinicId: reminder.clinic_id, path: "reminder", phone: reminder.phone, text: renderReminderText(reminder),
      appointmentId: reminder.appointment_id, scheduledFor: reminder.scheduled_for,
    });
    if (!claimAttempt(reminder.reminder_id, now)) { skipped++; continue; }
    let outcome = await postToGateway(fetchImpl, gatewayUrl, payload);
    // Outside the 24-hour window a free-text reminder is refused, and a refusal is not the end of
    // the road any more (2026-12-16): when an approved template is configured, the same reminder is
    // sent as that template before anything is called failed. With no template configured the old
    // behaviour stands, and the row records why.
    const template = reminderTemplateConfig();
    if (outcome.kind === "reject" && template && WINDOW_REFUSAL.test(outcome.reason ?? "")) {
      outcome = await postToGateway(fetchImpl, gatewayUrl, {
        ...payload,
        text: "",
        template: { name: template.name, language: template.language, values: renderReminderTemplateValues(reminder) },
      });
    }
    if (outcome.kind !== "ok") {
      failed++;
      // Only an explicit rejection ends the reminder here. Transient failures stay pending:
      // claimAttempt already set the next rung, and the appointment instant ends the ladder.
      if (outcome.kind === "reject") markReminderFailed(reminder.reminder_id, now, outcome.code);
      continue;
    }
    if (markReminderSent(reminder.reminder_id, now, outcome.mode ?? "text") > 0) {
      sent++;
    } else {
      skipped++; // a concurrent tick already marked it sent
    }
  }
  if (sent > 0 || failed > 0) {
    console.log(`[scheduler] reminders: dispatched=${sent} failed=${failed} skipped=${skipped}`);
  }
  return { sent, failed, skipped };
}
