/**
 * Clinic-local naive → UTC conversion (T011, promoted from services/engine/src/tz.ts;
 * constitution IX timezone rule — UTC-only storage, per-clinic timezone computation).
 *
 * Appointment `start_at`/`end_at` are clinic-local naive strings ("YYYY-MM-DDTHH:MM:SS");
 * reminders/`scheduled_for` must be real UTC instants. Zero-dependency, DST-safe:
 * iterate candidate UTC instants (one per possible UTC offset −12:00..+14:00, 15-min
 * steps), format each back into the target zone, and return the first whose zone
 * wall-clock equals the naive string.
 *
 * - Summer/winter (Africa/Cairo +3/+2): only the matching offset reproduces the wall
 *   clock → exact instant.
 * - Fall fold (ambiguous wall clock): candidates are tried earliest-instant first, so
 *   the deterministic result is the earlier occurrence.
 * - Spring gap (nonexistent wall clock): no offset reproduces it → `TzResolutionError`;
 *   reminder creation catches this, logs, and skips — the booking still stands.
 */
export class TzResolutionError extends Error {
  constructor(
    public readonly naive: string,
    public readonly timeZone: string,
  ) {
    super(`no real instant in ${timeZone} matches wall-clock ${naive} (DST gap?)`);
    this.name = "TzResolutionError";
  }
}

/** Format a UTC epoch-ms instant as naive "YYYY-MM-DDTHH:MM:SS" in `timeZone`. */
function formatInZone(ms: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const pick = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? "";
  return `${pick("year")}-${pick("month")}-${pick("day")}T${pick("hour")}:${pick("minute")}:${pick("second")}`;
}

const MIN_OFFSET_MINUTES = -720; // UTC−12:00
const MAX_OFFSET_MINUTES = 840; // UTC+14:00
const OFFSET_STEP_MINUTES = 15;

/**
 * Convert a clinic-local naive wall-clock string to the UTC ISO-8601 instant it denotes
 * in `timeZone`. Accepts "YYYY-MM-DDTHH:MM" or "YYYY-MM-DDTHH:MM:SS".
 *
 * @throws {TzResolutionError} when the wall clock does not exist in the zone (DST gap).
 * @throws {TypeError} when `naive` is not a parseable timestamp.
 */
export function naiveToUtc(naive: string, timeZone: string): string {
  const full = naive.length === 16 ? `${naive}:00` : naive;
  const asUtc = Date.parse(`${full}Z`);
  if (Number.isNaN(asUtc)) {
    throw new TypeError(`invalid naive timestamp: ${naive}`);
  }
  // Descending offsets = ascending candidate instants, so an ambiguous (fold) wall
  // clock resolves to the earlier occurrence (matching date-fns-tz / Luxon defaults).
  for (let offsetMin = MAX_OFFSET_MINUTES; offsetMin >= MIN_OFFSET_MINUTES; offsetMin -= OFFSET_STEP_MINUTES) {
    const candidateUtc = asUtc - offsetMin * 60_000;
    if (formatInZone(candidateUtc, timeZone) === full) {
      return new Date(candidateUtc).toISOString();
    }
  }
  throw new TzResolutionError(full, timeZone);
}

/**
 * Today's clinic-local calendar day as "YYYY-MM-DD" in `timeZone` — the day key the slot
 * grid is built from (FR-003 injection). Defaults to the real clock; tests inject `atMs`.
 */
/**
 * A clock a test can pin (2026-12-16). The engine read the wall clock everywhere, so a fixture that
 * computed "tomorrow" at start and then drove day-relative messages could pass at 23:58 and fail at
 * 00:01 with no code change - it cost a diagnosis a round. A test sets this once and both sides (the
 * engine and the fixture's own expectations) see the same now.
 */
let pinnedNowMs: number | null = null;

export function setEngineNow(at: Date | number | null): void {
  pinnedNowMs = at === null ? null : at instanceof Date ? at.getTime() : at;
}

export function engineNowMs(): number {
  return pinnedNowMs ?? Date.now();
}

export function todayInZone(timeZone: string, atMs: number = engineNowMs()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(atMs));
  const pick = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? "";
  return `${pick("year")}-${pick("month")}-${pick("day")}`;
}