/**
 * Boot-time health check for clinic working hours (2026-12-10).
 *
 * The portal refuses to save a window whose closing time is at or before its opening time,
 * but a clinic written straight into the database — a seed, a migration, a support fix —
 * never passes through that endpoint. `usableIntervals` in booking.ts then drops the window
 * silently, and the patient sees a day with no slots and no explanation: the Ramadan
 * overnight shift (20:00→01:00) produced exactly that, live.
 *
 * So every clinic's hours are re-read at boot and a broken window is named in the log. This
 * changes nothing a patient sees; it only makes a configuration fault loud to the operator.
 */
import { listClinics, type Clinic, type DayKey } from "./db/clinic.js";
import { logger } from "./logging.js";

const DAYS: DayKey[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** "HH:MM" → minutes since midnight, or null when the value is not a readable clock time. */
function toMinutes(hhmm: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm ?? "").trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

export type BrokenHoursReason = "closes-before-opens" | "unreadable-time";

export interface BrokenHoursWindow {
  clinic_id: number;
  clinic: string;
  /** null when a doctor's hours are one pair of times for every open day. */
  day: DayKey | null;
  window: [string, string];
  reason: BrokenHoursReason;
  /** Set when the window is a doctor's own override, not the clinic's hours. */
  doctor?: string;
}

/**
 * Every window that can never produce a slot. A window is broken when either end is not a
 * clock time, or when it closes at or before it opens (22:00→02:00 is the mistyped night
 * shift; a same-time window is a zero-length one).
 *
 * Doctor overrides are checked too: a doctor's own hours are intersected with the clinic's,
 * so a broken override silently drops that doctor's evening while the clinic looks healthy.
 */
export function findBrokenHours(clinics: Clinic[]): BrokenHoursWindow[] {
  const out: BrokenHoursWindow[] = [];

  const scan = (
    clinic: Clinic,
    windows: unknown,
    day: DayKey | null,
    doctor?: string,
  ): void => {
    if (!Array.isArray(windows)) return;
    for (const win of windows) {
      if (!Array.isArray(win) || win.length < 2) continue;
      const [open, close] = win as [string, string];
      const o = toMinutes(open);
      const c = toMinutes(close);
      const base = { clinic_id: clinic.id, clinic: clinic.name, day, window: [open, close] as [string, string], ...(doctor ? { doctor } : {}) };
      if (o === null || c === null) out.push({ ...base, reason: "unreadable-time" });
      else if (c <= o) out.push({ ...base, reason: "closes-before-opens" });
    }
  };

  for (const clinic of clinics) {
    const hours = clinic.working_hours ?? {};
    for (const day of DAYS) scan(clinic, hours[day], day);

    for (const doctor of clinic.doctors ?? []) {
      const own = (doctor as { working_hours?: unknown }).working_hours;
      if (!own) continue;
      // Two shapes reach the row: one pair of times for every open day (the portal's doctor
      // form), or a day-keyed map (the API and older tests).
      if (Array.isArray(own)) {
        scan(clinic, own, null, doctor.name);
      } else if (typeof own === "object") {
        for (const day of DAYS) scan(clinic, (own as Record<string, unknown>)[day], day, doctor.name);
      }
    }
  }
  return out;
}

/**
 * Run at boot. Logs one warning per broken window, naming the clinic (and the doctor, when it
 * is their override) and the day, and returns what it found so a test can assert on it.
 */
export function checkClinicHoursAtBoot(
  warn: (obj: Record<string, unknown>, msg: string) => void = (obj, msg) => logger.warn(obj, msg)
): BrokenHoursWindow[] {
  const broken = findBrokenHours(listClinics());
  for (const b of broken) {
    const detail =
      b.reason === "unreadable-time"
        ? `window ${JSON.stringify(b.window)} is not a readable clock time`
        : `closes at ${b.window[1]} and opens at ${b.window[0]}`;
    const whose = b.doctor ? `doctor ${b.doctor} at ${b.clinic} (clinic id ${b.clinic_id})` : `${b.clinic} (clinic id ${b.clinic_id})`;
    const when = b.day ?? "every open day";
    warn(
      { clinic_id: b.clinic_id, clinic: b.clinic, doctor: b.doctor ?? null, day: b.day, window: b.window, reason: b.reason },
      `clinic working hours: ${whose} ${when} ${detail} — this window produces no slots, so patients see the time as unavailable. Fix the hours in the portal (or the DB row) to a closing time after the opening time.`
    );
  }
  return broken;
}

/**
 * A clinic with no doctors cannot take a booking (2026-12-11). Nothing told the owner: the first
 * person to find out was a patient, who was told there is no availability. Say it at boot, the way
 * broken working hours are said, so it is visible in `docker compose logs` without a patient.
 */
export function checkClinicDoctorsAtBoot(
  warn: (obj: Record<string, unknown>, msg: string) => void = (obj, msg) => logger.warn(obj, msg),
): number[] {
  const empty = listClinics().filter((clinic) => (clinic.doctors ?? []).length === 0);
  for (const clinic of empty) {
    warn(
      { clinic_id: clinic.id, clinic: clinic.name },
      `clinic has no doctors: ${clinic.name} (clinic id ${clinic.id}) lists no doctors, so every booking request is refused. Add at least one doctor in the portal (Settings → Doctors) to take bookings.`,
    );
  }
  return empty.map((c) => c.id);
}
