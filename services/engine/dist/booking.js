import { engineNowMs } from "@ai-front-desk/contracts";
/**
 * Slot calculator + conflict check (T021, US1) — FR-003.
 *
 * The engine (not the LLM) is the source of truth for offered times. Slots are derived from
 * the clinic's weekly working_hours × slot_minutes, then narrowed by everything a real clinic
 * configures:
 *
 *   - per-doctor working hours and weekly days off (a clinic can run one doctor or many),
 *   - per-doctor slot length,
 *   - clinic-wide and per-doctor daily breaks,
 *   - one-off closures (holidays, maintenance days),
 *   - a same-day cutoff (`min_lead_minutes`) and a booking horizon,
 *   - existing bookings for the same doctor (two doctors may see patients at once),
 *   - the clinic's own timezone, including DST gaps.
 *
 * `revalidateSlot` is the FR-003 gate that rejects LLM-proposed times that don't fit the
 * template or are already held (LLM times are never trusted directly, llm-llm.md).
 *
 * Slot bounds are clinic-local wall-clock (data-model.md): `day` is `YYYY-MM-DD`, and the
 * returned `start_at`/`end_at` are the naive local calendar strings the rest of the engine
 * uses (Appointment slots, reminder leads). "Zero-waste": the half-open [start, end) run is
 * split into whole `slot_minutes` chunks, and a trailing remainder that cannot fit a full
 * slot is dropped (never a partial slot).
 */
import { isSlotFree } from "./db/appointment.js";
import { doctorIdFor } from "./doctors.js";
import { getClinic, } from "./db/clinic.js";
/** JS `Date.getUTCDay()` (0=Sun…6=Sat) → the clinic's working-hours day key. */
const WEEKDAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
/** Working-hours day key for a `YYYY-MM-DD` clinic-local calendar day. */
export function dayKeyOf(day) {
    return WEEKDAY_KEYS[new Date(`${day}T00:00:00Z`).getUTCDay()];
}
/** Naive clinic-local instant `YYYY-MM-DDTHH:MM[:SS]` → its wall-clock ISO string. */
function toNaiveIso(d) {
    return d.toISOString().slice(0, 19);
}
function toMinutes(hhmm) {
    const [h, m] = hhmm.split(":").map((x) => parseInt(x, 10));
    return (h || 0) * 60 + (m || 0);
}
function fromMinutes(total) {
    const h = Math.floor(total / 60) % 24;
    const m = total % 60;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}
/** Add minutes to a naive wall-clock string, keeping `YYYY-MM-DDTHH:MM:SS`. */
function addMinutesNaive(naive, minutes) {
    const ms = new Date(`${naive}Z`).getTime() + minutes * 60_000;
    return toNaiveIso(new Date(ms));
}
/** A one-off closure covering `day`, if any (inclusive `date`→`to` range). */
export function holidayFor(clinic, day) {
    for (const h of clinic.holidays ?? []) {
        if (!h?.date)
            continue;
        const to = h.to && h.to >= h.date ? h.to : h.date;
        if (day >= h.date && day <= to)
            return { reason: h.reason, date: h.date };
    }
    return null;
}
/** Breaks that apply to this weekday (clinic-wide + the doctor's own). */
function breaksFor(clinic, doctor, dayKey) {
    const all = [...(clinic.breaks ?? []), ...(doctor?.breaks ?? [])];
    return all.filter((b) => b && b.start && b.end && (!b.days || b.days.length === 0 || b.days.includes(dayKey)));
}
/** Cut [open, close] intervals where a break overlaps; breaks may split one interval in two. */
function subtractBreaks(intervals, breaks) {
    let out = intervals.map(([o, c]) => [toMinutes(o), toMinutes(c)]);
    for (const b of breaks) {
        const bs = toMinutes(b.start);
        const be = toMinutes(b.end);
        if (be <= bs)
            continue;
        const next = [];
        for (const [o, c] of out) {
            if (be <= o || bs >= c) {
                next.push([o, c]);
                continue;
            }
            if (bs > o)
                next.push([o, Math.min(bs, c)]);
            if (be < c)
                next.push([Math.max(be, o), c]);
        }
        out = next.filter(([o, c]) => c > o);
    }
    return out.map(([o, c]) => [fromMinutes(o), fromMinutes(c)]);
}
/** Resolve a patient/model-supplied doctor string to a clinic doctor's canonical name. */
export function resolveDoctorName(clinic, raw) {
    if (!clinic || !raw)
        return null;
    const norm = (t) => t
        .toLowerCase()
        .replace(/[\u064B-\u065F\u0640]/g, "")
        .replace(/[أإآ]/g, "ا")
        .replace(/ى/g, "ي")
        .replace(/ة/g, "ه")
        .replace(/\b(د|dr|doctor|دكتوره|دكتور|الدكتوره|الدكتور)\.?\b/g, "")
        .replace(/[^a-z0-9\u0600-\u06FF ]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    const target = norm(raw);
    if (!target)
        return null;
    for (const d of clinic.doctors ?? []) {
        if (norm(d.name) === target)
            return d.name;
    }
    for (const d of clinic.doctors ?? []) {
        const n = norm(d.name);
        if (n.includes(target) || target.includes(n))
            return d.name;
        const tokens = n.split(" ").filter((t) => t.length >= 3);
        if (tokens.length > 0 && tokens.every((t) => target.includes(t)))
            return d.name;
    }
    return null;
}
function doctorFor(clinic, doctorName) {
    if (!doctorName)
        return null;
    const canonical = resolveDoctorName(clinic, doctorName) ?? doctorName;
    return (clinic.doctors ?? []).find((d) => d.name === canonical) ?? null;
}
function doctorHoursOf(doctor) {
    const wh = doctor?.working_hours;
    if (!wh)
        return null;
    if (Array.isArray(wh)) {
        const intervals = wh.filter((p) => Array.isArray(p) && p.length === 2 && typeof p[0] === "string" && typeof p[1] === "string");
        return { kind: "all", intervals };
    }
    if (typeof wh === "object")
        return { kind: "perDay", map: wh };
    return null;
}
/** The doctor's own intervals for one weekday, or null when they inherit the clinic's. */
function doctorIntervalsOn(doctor, dayKey) {
    const hours = doctorHoursOf(doctor);
    if (!hours)
        return null;
    if (hours.kind === "all")
        return hours.intervals;
    return Object.prototype.hasOwnProperty.call(hours.map, dayKey) ? (hours.map[dayKey] ?? []) : null;
}
/**
 * Intervals a day can actually produce slots from. A closing time at or before the opening
 * time (22:00→02:00, the classic mistyped night shift) yields no grid: the day is treated as
 * having no hours instead of being advertised as open with every slot "fully booked".
 */
function usableIntervals(list) {
    return list.filter(([o, c]) => toMinutes(c) > toMinutes(o));
}
/** Overlap two interval lists, so a doctor can never be booked outside the clinic's own hours. */
function intersectIntervals(a, b) {
    const out = [];
    for (const [a1, a2] of a) {
        for (const [b1, b2] of b) {
            const start = Math.max(toMinutes(a1), toMinutes(b1));
            const end = Math.min(toMinutes(a2), toMinutes(b2));
            if (end > start)
                out.push([fromMinutes(start), fromMinutes(end)]);
        }
    }
    return out.sort((x, y) => toMinutes(x[0]) - toMinutes(y[0]));
}
/** Does a doctor work this weekday at all (independent of hours)? */
function doctorWorksOn(doctor, dayKey) {
    if (!doctor)
        return true;
    if ((doctor.days_off ?? []).includes(dayKey))
        return false;
    const own = doctorIntervalsOn(doctor, dayKey);
    if (own !== null)
        return own.length > 0;
    return true;
}
/**
 * The raw (conflict-free) plan for one clinic day, optionally for one doctor.
 * `closed` explains an empty plan so the bot can say "closed for the holiday" rather than
 * "fully booked".
 */
export function dayPlan(clinic, day, doctorName) {
    const dayKey = dayKeyOf(day);
    const holiday = holidayFor(clinic, day);
    if (holiday)
        return { intervals: [], slotMinutes: clinic.slot_minutes, closed: "holiday" };
    const rawClinicIntervals = clinic.working_hours?.[dayKey] ?? [];
    const clinicIntervals = usableIntervals(rawClinicIntervals);
    if (clinicIntervals.length === 0) {
        // Hours that are saved but end at or before they start (22:00→02:00) are a configuration
        // mistake, not a day off: say so instead of inventing a reason.
        const closed = rawClinicIntervals.length > 0 ? "hours_unusable" : "weekly";
        return { intervals: [], slotMinutes: clinic.slot_minutes, closed };
    }
    const doctor = doctorFor(clinic, doctorName);
    if (doctor) {
        if ((doctor.days_off ?? []).includes(dayKey)) {
            return { intervals: [], slotMinutes: doctor.slot_minutes ?? clinic.slot_minutes, closed: "doctor_day_off" };
        }
        const ownRaw = doctorIntervalsOn(doctor, dayKey);
        if (ownRaw !== null) {
            const slotMinutes = doctor.slot_minutes ?? clinic.slot_minutes;
            const inside = intersectIntervals(usableIntervals(ownRaw), clinicIntervals);
            if (inside.length === 0)
                return { intervals: [], slotMinutes, closed: "doctor_hours" };
            return { intervals: subtractBreaks(inside, breaksFor(clinic, doctor, dayKey)), slotMinutes };
        }
    }
    const slotMinutes = doctor?.slot_minutes ?? clinic.slot_minutes;
    return { intervals: subtractBreaks(clinicIntervals, breaksFor(clinic, doctor, dayKey)), slotMinutes };
}
/**
 * Build the day's slot list from a weekly template. Kept as a pure helper (and for the
 * existing unit tests); `breaks` and `slotMinutes` are optional.
 */
export function buildDaySlots(workingHours, slotMinutes, day, breaks = []) {
    const slots = [];
    const intervals = subtractBreaks(workingHours[dayKeyOf(day)] ?? [], breaks);
    const stepMs = slotMinutes * 60_000;
    for (const [open, close] of intervals) {
        let cursor = new Date(`${day}T${open}Z`).getTime();
        const closeMs = new Date(`${day}T${close}Z`).getTime();
        while (cursor + stepMs <= closeMs) {
            const start = new Date(cursor);
            cursor += stepMs;
            slots.push({ start_at: toNaiveIso(start), end_at: toNaiveIso(new Date(cursor)) });
        }
    }
    return slots;
}
/** Current wall-clock in the clinic's timezone as a naive `YYYY-MM-DDTHH:MM:SS` string. */
export function nowNaiveInZone(tz, at = new Date(engineNowMs())) {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: tz,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
        hourCycle: "h23",
    }).formatToParts(at);
    const g = (t) => parts.find((p) => p.type === t)?.value ?? "00";
    return `${g("year")}-${g("month")}-${g("day")}T${g("hour")}:${g("minute")}:${g("second")}`;
}
/**
 * Is this naive wall-clock a real instant in `tz`? A DST spring-forward gap (02:30 in a
 * 02:00→03:00 jump) has no instant, so it must never be offered or booked.
 *
 * The check maps the wall clock to an instant with every zone offset in force around that
 * time and asks whether any of them formats back to the same wall clock. A gap has none.
 * Comparing the offset at the start and the end of the day (the earlier shortcut) misses a
 * zone that shifts AT midnight — Egypt springs forward 00:00→01:00, so Cairo's 00:30 on
 * 2026-04-24 does not exist while both ends of that day carry the same offset.
 */
export function isWallClockValid(naive, tz) {
    const target = naive.slice(0, 19);
    const ms = Date.parse(`${target}Z`);
    if (Number.isNaN(ms))
        return false;
    const around = [ms - 36 * 3_600_000, ms, ms + 36 * 3_600_000];
    for (const offset of new Set(around.map((t) => offsetAtInstant(t, tz)))) {
        if (formatInZone(ms - offset * 60_000, tz) === target)
            return true;
    }
    return false;
}
/** The zone's offset in minutes at one real instant. */
function offsetAtInstant(ms, tz) {
    return (Date.parse(`${formatInZone(ms, tz)}Z`) - ms) / 60_000;
}
const zoneFormatters = new Map();
function formatInZone(ms, tz) {
    let fmt = zoneFormatters.get(tz);
    if (!fmt) {
        fmt = new Intl.DateTimeFormat("en-CA", {
            timeZone: tz,
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
            hour12: false,
            hourCycle: "h23",
        });
        zoneFormatters.set(tz, fmt);
    }
    const parts = fmt.formatToParts(new Date(ms));
    const g = (t) => parts.find((p) => p.type === t)?.value ?? "00";
    return `${g("year")}-${g("month")}-${g("day")}T${g("hour")}:${g("minute")}:${g("second")}`;
}
/** A slot that has already started (or is inside the clinic's same-day cutoff) cannot be booked. */
function isBookableTime(slot, clinic, nowNaive) {
    const earliest = addMinutesNaive(nowNaive, Math.max(0, clinic.min_lead_minutes ?? 0));
    return slot.start_at >= earliest;
}
/** How many days ahead the clinic allows booking (inclusive of today; 0 = no limit). */
function withinHorizon(clinic, day, nowNaive) {
    const horizon = clinic.booking_horizon_days ?? 0;
    const today = nowNaive.slice(0, 10);
    if (day < today)
        return false;
    if (horizon <= 0)
        return true;
    const last = addMinutesNaive(`${today}T00:00:00`, horizon * 24 * 60).slice(0, 10);
    return day <= last;
}
/** All raw template slots for a clinic day (no conflict/time filtering). */
export function templateSlots(clinic, day, doctorName) {
    const plan = dayPlan(clinic, day, doctorName);
    if (plan.closed || plan.intervals.length === 0)
        return [];
    return buildDaySlots({ [dayKeyOf(day)]: plan.intervals }, plan.slotMinutes, day);
}
/** All free slots for a clinic-local calendar day (FR-003): template-fit, future, no conflict. */
export function listAvailableSlots(day, clinic = getClinic(), doctorName, opts = {}) {
    if (!clinic)
        return [];
    const tz = clinic.tz || "Africa/Cairo";
    const now = opts.now ?? new Date(engineNowMs());
    const nowNaive = nowNaiveInZone(tz, now);
    if (!withinHorizon(clinic, day, nowNaive))
        return [];
    const doctor = doctorFor(clinic, doctorName)?.name ?? doctorName ?? null;
    return templateSlots(clinic, day, doctor).filter((s) => {
        if (!opts.skipTimeFilter && !isBookableTime(s, clinic, nowNaive))
            return false;
        if (!isWallClockValid(s.start_at, tz))
            return false;
        return isSlotFree(s.start_at, s.end_at, clinic.id, doctor, doctorIdFor(clinic.doctors, doctor));
    });
}
const AR_DAYS = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];
const AR_MONTHS = ["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"];
/** Build multi-day slot summary for today, tomorrow, and subsequent days (up to daysCount). */
export function listMultiDayAvailableSlots(startDay, daysCount = 4, clinic = getClinic(), doctorName, opts = {}) {
    if (!clinic)
        return [];
    const base = new Date(`${startDay}T00:00:00Z`);
    const res = [];
    const doctor = resolveDoctorName(clinic, doctorName) ?? doctorName ?? null;
    for (let i = 0; i < daysCount; i++) {
        const d = new Date(base.getTime() + i * 86_400_000);
        const dayIso = d.toISOString().slice(0, 10);
        const dayIdx = d.getUTCDay();
        const dayNameAr = AR_DAYS[dayIdx];
        const monthNameAr = AR_MONTHS[d.getUTCMonth()];
        const dayNum = d.getUTCDate();
        let prefix = "";
        if (i === 0)
            prefix = "اليوم ";
        else if (i === 1)
            prefix = "غداً ";
        else if (i === 2)
            prefix = "بعد غد ";
        const plan = dayPlan(clinic, dayIso, doctor);
        const isOpen = !plan.closed && plan.intervals.length > 0;
        const slots = isOpen ? listAvailableSlots(dayIso, clinic, doctor, opts) : [];
        const dayLabel = `${prefix}(${dayNameAr} ${dayNum} ${monthNameAr})`;
        res.push({
            date: dayIso,
            dayNameAr,
            dayLabel,
            isOpen,
            slots,
            closedReason: plan.closed,
            doctorName: doctor,
        });
    }
    return res;
}
/**
 * Engine re-validates an LLM-proposed time (FR-003): it must be exactly one of the day's
 * template slots AND free for that doctor AND bookable now. Never trust the LLM's times.
 */
export function revalidateSlot(slot, clinic, doctorName, opts = {}) {
    if (!clinic)
        return false;
    const day = slot.start_at.slice(0, 10);
    const tz = clinic.tz || "Africa/Cairo";
    const nowNaive = nowNaiveInZone(tz, opts.now ?? new Date(engineNowMs()));
    if (!withinHorizon(clinic, day, nowNaive))
        return false;
    if (!isWallClockValid(slot.start_at, tz))
        return false;
    const doctor = resolveDoctorName(clinic, doctorName) ?? doctorName ?? null;
    const fits = templateSlots(clinic, day, doctor).some((c) => c.start_at === slot.start_at && c.end_at === slot.end_at);
    return (fits &&
        isBookableTime(slot, clinic, nowNaive) &&
        isSlotFree(slot.start_at, slot.end_at, clinic.id, doctor, doctorIdFor(clinic.doctors, doctor)));
}
/**
 * Why a slot that was bookable a moment ago is not bookable now (2026-12-11).
 *
 * Every revalidation failure used to be reported to the patient as «اتحجز قبل رسالتك بلحظة» — a race
 * with another patient. With the slot length changed mid-confirmation nothing had been taken, so the
 * patient was told something untrue about their own clinic. `null` means the slot is still bookable.
 */
export function slotGoneReason(slot, clinic, doctorName, opts = {}) {
    if (!clinic)
        return "changed";
    const day = slot.start_at.slice(0, 10);
    const tz = clinic.tz || "Africa/Cairo";
    const nowNaive = nowNaiveInZone(tz, opts.now ?? new Date(engineNowMs()));
    if (day < nowNaive.slice(0, 10))
        return "past";
    // The time is still ahead; the clinic's own rules moved past it. Saying «عدّى خلاص» about a slot
    // later today was untrue (2026-12-11): the notice period was raised, or the booking horizon cut.
    if (!withinHorizon(clinic, day, nowNaive))
        return "horizon";
    if (!isBookableTime(slot, clinic, nowNaive))
        return "notice";
    const doctor = resolveDoctorName(clinic, doctorName) ?? doctorName ?? null;
    const plan = dayPlan(clinic, day, doctor);
    if (plan.closed || plan.intervals.length === 0)
        return "closed";
    const fits = templateSlots(clinic, day, doctor).some((c) => c.start_at === slot.start_at && c.end_at === slot.end_at);
    // The time no longer exists in the schedule as it stands: the slot length, the working hours or
    // the doctor's day changed after it was offered.
    if (!fits)
        return "changed";
    if (!isSlotFree(slot.start_at, slot.end_at, clinic.id, doctor, doctorIdFor(clinic.doctors, doctor))) {
        return "taken";
    }
    return null;
}
/** Canonical doctor for a clinic: the only doctor, or the one the patient picked. */
export function canonicalDoctor(clinic, raw) {
    if (!clinic)
        return null;
    const resolved = resolveDoctorName(clinic, raw);
    if (resolved)
        return resolved;
    if ((clinic.doctors ?? []).length === 1)
        return clinic.doctors[0].name;
    return null;
}
