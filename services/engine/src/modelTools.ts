/**
 * The tools the model may call, and the only way it can learn or change a fact (2026-12-18).
 *
 * The rewrite's rule is one sentence: the model does the understanding, the code holds the facts.
 * So the model never receives a slot list it can read as truth, never states a price it was not
 * given, and never writes a booking. It asks for these things, and every answer here comes from the
 * clinic record and the appointment table.
 *
 * Two words carry the whole design and must never be confused:
 *   - `not_available` — the clinic has this, and it is busy or closed at that moment. Offer the
 *     nearest free time.
 *   - `not_recorded` — nobody wrote this down. Say you do not know, and hand the question to staff.
 *
 * Nothing in this file calls a model. It is deterministic, and it is the source of truth for the
 * reply guards in section 3 of the plan: a time, a price or a booking id in a reply is allowed only
 * when a tool result in this turn carried it.
 *
 * INVARIANT — one writer (2026-12-18, agreed with the parent and recorded here so it stops being an
 * accident): the engine process is the only writer of appointments. Every booking, cancellation and
 * reschedule goes through the tools in this file, inside one BEGIN IMMEDIATE transaction, and no
 * other process writes the appointment table — not the scheduler, not a second gateway, not a
 * dashboard action outside this path. The transaction proof is single-process and single-connection,
 * which is exactly why the process boundary has to be the rule: a second writer would make the
 * check-and-write atomic only against itself. Anything that needs to write an appointment calls this
 * module, or it does not write one.
 */
import { engineNowMs } from "@ai-front-desk/contracts";
import {
  dayPlan,
  listAvailableSlots,
  templateSlots,
  resolveDoctorName,
  nowNaiveInZone,
  type ClosedReason,
  type Slot,
} from "./booking.js";
import { getClinic, getClinicById, type Clinic } from "./db/clinic.js";
import {
  cancelAppointmentById,
  createAppointment,
  getActiveAppointmentByPhone,
  isSlotFree,
  rescheduleAppointmentById,
} from "./db/appointment.js";
import { createNotification } from "./db/notification.js";
import { getDbInstance, withImmediateTransaction } from "./db.js";

/** What a tool call needs to know about the turn. */
export interface ToolContext {
  clinicId: number;
  /** The patient's phone, in the form the appointment table stores. */
  phone: string;
  /**
   * Identifies the turn these results belong to (2026-12-18, verifier). Without it a later turn
   * cannot tell this turn's tool result from the last one's, and "a booking claim is allowed only
   * when this turn's tool result carries an id" cannot be enforced.
   */
  turnId: string;
}

/** Why a requested time cannot be booked. Each one is a different sentence to the patient. */
export type TimeRefusal =
  | "unknown_doctor"
  | "closed_day"
  | "outside_hours"
  | "off_grid"
  | "taken"
  | "past"
  | "beyond_horizon"
  | "bad_input";

export interface NearestSlot {
  day: string;
  time: string;
  doctor: string | null;
}

/** A refusal always says whether there is anywhere to send the patient next. */
export interface RefusalTail {
  nearest: NearestSlot[];
  /** True when the search found nothing inside the booking horizon: say so, do not imply "busy". */
  has_nearest: boolean;
  nearest_note: string | null;
}

export type CheckTimeResult =
  | { ok: true; status: "free"; day: string; time: string; doctor: string | null; nearest: NearestSlot[]; turn_id: string }
  | ({ ok: false; status: TimeRefusal; day: string; time: string; doctor: string | null; turn_id: string } & RefusalTail);

export interface DayAvailability {
  day: string;
  open: boolean;
  closed_reason: ClosedReason | null;
  slots: Array<{ time: string; doctor: string | null }>;
}

export type AvailabilityResult =
  | { ok: true; days: DayAvailability[] }
  | { ok: false; reason: "bad_input"; detail: string };

export type BookResult =
  | { ok: true; appointment_id: string; day: string; time: string; doctor: string | null; turn_id: string }
  | { ok: false; reason: TimeRefusal | "conflict" | "not_recorded"; detail?: string; turn_id: string };

export type CancelResult =
  | { ok: true; appointment_id: string; turn_id: string }
  | { ok: false; reason: "not_found"; turn_id: string };

export type EscalateResult = { ok: true; notification_id: number | null; deduped: boolean; turn_id: string };

/** Everything the model is told about the clinic, with absent fields named as absent. */
export interface ClinicProfile {
  name: string;
  address: string;
  phone: string;
  hours: Record<string, string | string[]>;
  holidays: Array<{ date: string; to: string | null; reason: string | null }>;
  doctors: Array<{ name: string; specialty: string; days_off: string[] }>;
  services: Array<{ name: string; price: string; currency: string }>;
}

export const NOT_RECORDED = "not_recorded";

const DAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
const DAY_NAMES_AR: Record<string, string> = {
  sun: "الأحد",
  mon: "الاثنين",
  tue: "الثلاثاء",
  wed: "الأربعاء",
  thu: "الخميس",
  fri: "الجمعة",
  sat: "السبت",
};

/** The clinic's own record, with every empty field marked rather than omitted. */
export function clinicProfile(clinic: Clinic): ClinicProfile {
  const hours: Record<string, string | string[]> = {};
  for (const key of DAY_KEYS) {
    const intervals = clinic.working_hours?.[key] ?? [];
    if (!intervals.length) {
      hours[DAY_NAMES_AR[key]] = "closed";
      continue;
    }
    hours[DAY_NAMES_AR[key]] = intervals.map(([open, close]) => `${open}-${close}`);
  }
  // A doctor's weekly day off is part of the record (2026-12-18, parent): without it the model was
  // told nothing, so a true "she does not work Wednesdays" was blocked as unsupported - a true
  // statement withheld is worse than the hole that rule was closing.
  const doctors = (clinic.doctors ?? [])
    .filter((d) => d?.name?.trim())
    .map((d) => ({
      name: d.name.trim(),
      specialty: (d.specialty ?? "").trim() || NOT_RECORDED,
      days_off: (d.days_off ?? []).map((key) => DAY_NAMES_AR[String(key)] ?? String(key)),
    }));
  // A service is priced only where the clinic recorded a price for it. The price list is the record;
  // a service row with no price is `not_recorded`, never zero and never a guess.
  const priced = new Map<string, { price: number; currency: string }>();
  for (const row of clinic.price_list ?? []) {
    const label = String(row?.service ?? "").trim();
    // Zero is not "free" (2026-12-18, parent): a price of 0 in a row means nobody recorded a price,
    // and telling a patient a service is free when it is not is the worse error. Only an explicit
    // free marker can mean free, and the clinic record has no such marker today.
    if (!label || row.price === null || row.price === undefined) continue;
    if (Number(row.price) === 0) continue;
    priced.set(label.toLowerCase(), { price: Number(row.price), currency: String(row.currency ?? "EGP") });
  }
  const services = (clinic.services ?? [])
    .filter((s) => s?.name?.trim())
    .map((s) => {
      const hit = priced.get(s.name.trim().toLowerCase());
      // The portal's service editor saves prices into price_list, so that is the record; a service
      // row that carries its own price (another writer, or an older record) is read too rather than
      // shown to the model as unrecorded (2026-12-18, parent).
      const own = Number((s as { price?: number | null }).price ?? 0);
      if (hit) return { name: s.name.trim(), price: String(hit.price), currency: hit.currency };
      if (own > 0) return { name: s.name.trim(), price: String(own), currency: "EGP" };
      return { name: s.name.trim(), price: NOT_RECORDED, currency: NOT_RECORDED };
    });
  return {
    name: clinic.name?.trim() || NOT_RECORDED,
    address: clinic.address?.trim() || NOT_RECORDED,
    phone: clinic.phone?.trim() || NOT_RECORDED,
    hours,
    holidays: (clinic.holidays ?? []).map((h) => ({
      date: h.date,
      to: h.to ?? null,
      reason: h.reason ?? null,
    })),
    doctors: doctors.length ? doctors : [],
    services: services.length ? services : [],
  };
}

function naive(day: string, time: string): string {
  return `${day}T${time.length === 5 ? `${time}:00` : time}`;
}

function isDay(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function isTime(value: unknown): value is string {
  return typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function horizonLastDay(clinic: Clinic, today: string): string {
  const horizon = clinic.booking_horizon_days ?? 0;
  if (horizon <= 0) return "9999-12-31";
  const ms = new Date(`${today}T00:00:00Z`).getTime() + horizon * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

function insideIntervals(clinic: Clinic, day: string, time: string, doctor: string | null): boolean {
  const plan = dayPlan(clinic, day, doctor);
  const hhmm = time.slice(0, 5);
  return plan.intervals.some(([open, close]) => hhmm >= open && hhmm < close);
}

/** The next free times after a refusal, always with the day they belong to. */
function nearestFree(clinic: Clinic, from: string, doctor: string | null, limit = 3): NearestSlot[] {
  const out: NearestSlot[] = [];
  const tz = clinic.tz || "Africa/Cairo";
  const today = nowNaiveInZone(tz).slice(0, 10);
  const last = horizonLastDay(clinic, today);
  // Start from the requested day, but never before today and never past the horizon: a search that
  // runs past the horizon answers with days the clinic does not take bookings for.
  const startDay = from > today ? from : today;
  const start = new Date(`${startDay}T00:00:00Z`).getTime();
  for (let i = 0; i < 14 && out.length < limit; i += 1) {
    const day = new Date(start + i * 86_400_000).toISOString().slice(0, 10);
    if (day > last) break;
    const slots = listAvailableSlots(day, clinic, doctor);
    for (const slot of slots) {
      const time = slot.start_at.slice(11, 16);
      if (day === from && time <= from.slice(11, 16)) continue;
      if (out.length >= limit) break;
      out.push({ day, time, doctor });
    }
  }
  return out;
}

/**
 * Is this exact day and time bookable? Answers with a reason a receptionist could say out loud,
 * and never with a bare "no".
 */
export function checkTime(
  clinic: Clinic,
  day: string,
  time: string,
  doctorRaw: string | null | undefined,
  turnId: string,
  now: Date = new Date(engineNowMs()),
): CheckTimeResult {
  // A doctor the clinic does not have is refused, never carried (2026-12-18, verifier): the raw
  // string used to fall through into a confirmed row naming a doctor who does not exist, and into a
  // "free" answer the model could put in front of a patient.
  let doctor: string | null = null;
  const wanted = String(doctorRaw ?? "").trim();
  if (wanted) {
    doctor = resolveDoctorName(clinic, wanted);
    if (!doctor) {
      return {
        ok: false,
        status: "unknown_doctor",
        day,
        time,
        doctor: null,
        turn_id: turnId,
        nearest: [],
        has_nearest: false,
        nearest_note: "no such doctor at this clinic",
      };
    }
  }
  const tz = clinic.tz || "Africa/Cairo";
  const nowNaive = nowNaiveInZone(tz, now);
  const today = nowNaive.slice(0, 10);
  const refuse = (status: TimeRefusal): CheckTimeResult => {
    const nearest = status === "unknown_doctor" ? [] : nearestFree(clinic, day, doctor);
    return {
      ok: false,
      status,
      day,
      time,
      doctor,
      turn_id: turnId,
      nearest,
      has_nearest: nearest.length > 0,
      nearest_note: nearest.length ? null : "nothing free inside the clinic's booking horizon",
    };
  };
  if (!isDay(day) || !isTime(time)) return refuse("bad_input");
  if (day > horizonLastDay(clinic, today)) return refuse("beyond_horizon");
  if (day < today) return refuse("past");
  const plan = dayPlan(clinic, day, doctor);
  if (plan.closed || plan.intervals.length === 0) return refuse("closed_day");
  if (!insideIntervals(clinic, day, time, doctor)) return refuse("outside_hours");
  const lead = Math.max(0, clinic.min_lead_minutes ?? 0);
  const earliest = new Date(new Date(`${nowNaive}Z`).getTime() + lead * 60_000)
    .toISOString()
    .slice(0, 16);
  if (naive(day, time).slice(0, 16) < earliest) return refuse("past");
  // The grid comes from the clinic's template, not from the free list: `listAvailableSlots` drops
  // busy slots, so asking it whether a minute exists answered "off_grid" for a time that is on the
  // grid and simply booked (2026-12-18, caught by the tool's own test).
  const grid = templateSlots(clinic, day, doctor).find((slot) => slot.start_at.slice(11, 16) === time.slice(0, 5));
  if (!grid) return refuse("off_grid");
  if (!isSlotFree(grid.start_at, grid.end_at, clinic.id, doctor, null)) return refuse("taken");
  return { ok: true, status: "free", day, time, doctor, nearest: [], turn_id: turnId };
}

export function checkAvailability(
  clinic: Clinic,
  dayFrom: string,
  dayTo: string,
  doctorRaw?: string | null,
): AvailabilityResult {
  if (!isDay(dayFrom) || !isDay(dayTo)) return { ok: false, reason: "bad_input", detail: "days must be YYYY-MM-DD" };
  if (dayTo < dayFrom) return { ok: false, reason: "bad_input", detail: "day_to is before day_from" };
  const span = (new Date(`${dayTo}T00:00:00Z`).getTime() - new Date(`${dayFrom}T00:00:00Z`).getTime()) / 86_400_000;
  if (span > 6) return { ok: false, reason: "bad_input", detail: "a window is at most 7 days" };
  const doctor = resolveDoctorName(clinic, doctorRaw ?? null) ?? (doctorRaw ?? null);
  const days: DayAvailability[] = [];
  for (let i = 0; i <= span; i += 1) {
    const day = new Date(new Date(`${dayFrom}T00:00:00Z`).getTime() + i * 86_400_000).toISOString().slice(0, 10);
    const plan = dayPlan(clinic, day, doctor);
    const closed = plan.closed || plan.intervals.length === 0;
    days.push({
      day,
      open: !closed,
      closed_reason: closed ? (plan.closed ?? "weekly") : null,
      slots: closed
        ? []
        : listAvailableSlots(day, clinic, doctor).map((slot) => ({ time: slot.start_at.slice(11, 16), doctor })),
    });
  }
  return { ok: true, days };
}

/**
 * Write a booking. The slot is re-checked inside the same call, and the insert itself is atomic
 * (`createAppointment` wraps check + insert in BEGIN IMMEDIATE), so a time taken a second ago cannot
 * be double-booked.
 */
export function bookAppointment(
  clinic: Clinic,
  phone: string,
  day: string,
  time: string,
  name: string,
  doctorRaw: string | null | undefined,
  turnId: string,
): BookResult {
  const cleanName = String(name ?? "").trim().slice(0, 80);
  if (!cleanName) return { ok: false, reason: "not_recorded", detail: "a booking needs a patient name", turn_id: turnId };
  const checked = checkTime(clinic, day, time, doctorRaw, turnId, new Date(engineNowMs()));
  if (!checked.ok) return { ok: false, reason: checked.status, turn_id: turnId };
  const start = naive(day, time);
  const end = new Date(new Date(`${start}Z`).getTime() + (clinic.slot_minutes || 20) * 60_000)
    .toISOString()
    .slice(0, 19);
  // The insert is the check: createAppointment opens BEGIN IMMEDIATE and re-tests the conflict
  // inside it, so two turns that both passed the check above cannot both write (2026-12-18).
  try {
    const row = withImmediateTransaction(() =>
      createAppointment({
        clinic_id: clinic.id,
        phone,
        name: cleanName,
        doctor_name: checked.doctor ?? undefined,
        start_at: start,
        end_at: end,
        status: "confirmed",
        source: "model_tool",
      }),
    );
    return { ok: true, appointment_id: row.id, day, time, doctor: checked.doctor ?? null, turn_id: turnId };
  } catch (err) {
    const message = String((err as Error)?.message ?? "");
    if (/conflict|unique|constraint|busy/i.test(message)) return { ok: false, reason: "conflict", detail: message, turn_id: turnId };
    throw err;
  }
}

/** The only way a booking is removed. By id, or the patient's own live appointment. */
export function cancelAppointment(ctx: ToolContext, appointmentId?: string | null): CancelResult {
  let id = String(appointmentId ?? "").trim();
  if (!id) {
    const active = getActiveAppointmentByPhone(ctx.phone, ctx.clinicId);
    if (!active) return { ok: false, reason: "not_found", turn_id: ctx.turnId };
    id = active.id;
  }
  // Read and write in one transaction: a second cancel racing the first must not confirm a booking
  // that is already gone, and must not read "active" between the other turn's read and write.
  const outcome = withImmediateTransaction(() => {
    const existing = getDbInstance().prepare("SELECT status FROM appointment WHERE id = ?").get(id) as
      | { status?: string }
      | undefined;
    if (!existing || String(existing.status) === "cancelled") return null;
    return cancelAppointmentById(id);
  });
  return outcome
    ? { ok: true, appointment_id: outcome.id, turn_id: ctx.turnId }
    : { ok: false, reason: "not_found", turn_id: ctx.turnId };
}

export function rescheduleAppointment(
  ctx: ToolContext,
  clinic: Clinic,
  appointmentId: string,
  day: string,
  time: string,
): BookResult {
  const active = getActiveAppointmentByPhone(ctx.phone, ctx.clinicId);
  const id = String(appointmentId ?? "").trim() || (active?.id ?? "");
  if (!id || !active || active.id !== id) {
    return { ok: false, reason: "not_recorded", detail: "no such appointment for this phone", turn_id: ctx.turnId };
  }
  const checked = checkTime(clinic, day, time, active.doctor_name ?? null, ctx.turnId, new Date(engineNowMs()));
  if (!checked.ok) return { ok: false, reason: checked.status, turn_id: ctx.turnId };
  const start = naive(day, time);
  const end = new Date(new Date(`${start}Z`).getTime() + (clinic.slot_minutes || 20) * 60_000)
    .toISOString()
    .slice(0, 19);
  const row = withImmediateTransaction(() => rescheduleAppointmentById(id, start, end, clinic));
  if (!row) return { ok: false, reason: "conflict", turn_id: ctx.turnId };
  return { ok: true, appointment_id: row.id, day, time, doctor: checked.doctor ?? null, turn_id: ctx.turnId };
}

/** A question the clinic's records cannot answer becomes a row the team can see. */
const escalationsThisTurn = new Map<string, number | null>();

export function escalateToStaff(ctx: ToolContext, reason: string, whatThePatientAsked: string): EscalateResult {
  const text = String(whatThePatientAsked ?? "").slice(0, 500);
  const key = `${ctx.turnId}|${ctx.clinicId}|${String(reason ?? "")}|${text}`;
  // One turn, one row: a model that escalates the same question twice must not leave two rows for
  // the clinic to read (2026-12-18, verifier).
  if (escalationsThisTurn.has(key)) {
    return { ok: true, notification_id: escalationsThisTurn.get(key) ?? null, deduped: true, turn_id: ctx.turnId };
  }
  const id = createNotification({
    clinic_id: ctx.clinicId,
    kind: "skipped",
    phone: String(ctx.phone ?? "").replace(/@.*$/, ""),
    message: text,
    bot_reply: null,
    detail: { reason: String(reason ?? "model_escalation").slice(0, 120), source: "model_tool", turn_id: ctx.turnId },
  });
  escalationsThisTurn.set(key, id);
  return { ok: true, notification_id: id, deduped: false, turn_id: ctx.turnId };
}

/** Test hook: forget the per-turn escalation memory. */
export function resetEscalationsForTests(): void {
  escalationsThisTurn.clear();
}

function clinicFor(ctx: ToolContext): Clinic {
  const clinic = getClinicById(ctx.clinicId) ?? getClinic();
  if (!clinic) throw new Error("no clinic record");
  return clinic;
}

/**
 * One entry point for the model's tool calls. Unknown names are refused rather than ignored, so a
 * hallucinated tool is visible in the turn's results.
 */
export function runClinicTool(name: string, args: Record<string, unknown>, ctx: ToolContext): unknown {
  const clinic = clinicFor(ctx);
  switch (name) {
    case "get_clinic_profile":
      return clinicProfile(clinic);
    case "check_time":
      return checkTime(clinic, String(args.day ?? ""), String(args.time ?? ""), (args.doctor as string) ?? null, ctx.turnId);
    case "check_availability":
      return checkAvailability(clinic, String(args.day_from ?? ""), String(args.day_to ?? ""), (args.doctor as string) ?? null);
    case "book_appointment":
      return bookAppointment(
        clinic,
        ctx.phone,
        String(args.day ?? ""),
        String(args.time ?? ""),
        String(args.name ?? ""),
        (args.doctor as string) ?? null,
        ctx.turnId,
      );
    case "cancel_appointment":
      return cancelAppointment(ctx, (args.appointment_id as string) ?? null);
    case "reschedule_appointment":
      return rescheduleAppointment(ctx, clinic, String(args.appointment_id ?? ""), String(args.day ?? ""), String(args.time ?? ""));
    case "escalate_to_staff":
      return escalateToStaff(ctx, String(args.reason ?? ""), String(args.what_the_patient_asked ?? ""));
    default:
      return { ok: false, reason: "unknown_tool", detail: String(name) };
  }
}

/** The tool schemas handed to the model, in the shape the provider's function calling expects. */
export const CLINIC_TOOLS = [
  {
    type: "function" as const,
    function: {
      name: "get_clinic_profile",
      description:
        "The clinic's own record: name, address, phone, opening hours per day, holidays, doctors with specialties, services with prices. A field nobody filled in comes back as not_recorded, which means you do not know it and must hand the question to staff rather than answer it.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "check_time",
      description:
        "Ask whether one exact day and time can be booked. Always returns a reason when it cannot (closed_day, outside_hours, off_grid, taken, past, beyond_horizon) plus up to three nearest free times with their day. Use this instead of guessing availability.",
      parameters: {
        type: "object",
        properties: {
          day: { type: "string", description: "YYYY-MM-DD, resolved from the patient's words" },
          time: { type: "string", description: "24-hour HH:MM, clinic local time" },
          doctor: { type: "string", description: "Doctor name when the patient chose one" },
        },
        required: ["day", "time"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "check_availability",
      description:
        "Free slots for a window of up to seven days, per day, with the reason a day is closed. Use it when the patient asks what is free without naming one time.",
      parameters: {
        type: "object",
        properties: {
          day_from: { type: "string", description: "YYYY-MM-DD" },
          day_to: { type: "string", description: "YYYY-MM-DD, at most six days after day_from" },
          doctor: { type: "string" },
        },
        required: ["day_from", "day_to"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "book_appointment",
      description:
        "Write the booking. The server re-checks the slot and returns an appointment_id. A reply may only tell the patient they are booked when this call returned ok with an id.",
      parameters: {
        type: "object",
        properties: {
          day: { type: "string" },
          time: { type: "string" },
          name: { type: "string", description: "The patient's name, as they gave it" },
          doctor: { type: "string" },
        },
        required: ["day", "time", "name"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "cancel_appointment",
      description:
        "Cancel this patient's appointment. Pass the id when you have it; with no id it cancels the patient's live appointment. Nothing else cancels a booking.",
      parameters: {
        type: "object",
        properties: { appointment_id: { type: "string" } },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "reschedule_appointment",
      description: "Move this patient's appointment to another day and time. The new slot is re-checked.",
      parameters: {
        type: "object",
        properties: {
          appointment_id: { type: "string" },
          day: { type: "string" },
          time: { type: "string" },
        },
        required: ["day", "time"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "escalate_to_staff",
      description:
        "Hand a question the clinic's record cannot answer to the clinic team, with the reason and what the patient asked. Use it instead of guessing, and tell the patient their question reached the team.",
      parameters: {
        type: "object",
        properties: {
          reason: { type: "string" },
          what_the_patient_asked: { type: "string" },
        },
        required: ["reason", "what_the_patient_asked"],
        additionalProperties: false,
      },
    },
  },
] as const;
