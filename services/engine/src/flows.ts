/**
 * Deterministic conversation flows the model must not own.
 *
 * A small model can be persuaded to skip a confirmation, ignore a holiday, or answer a
 * cancellation with a booking attempt. These helpers keep those decisions in code:
 *   - cancel: ask once, act only on an explicit yes;
 *   - reschedule: never move a booking before the patient confirms the new time;
 *   - a date the patient named that the clinic is closed on gets a truthful "closed" reply
 *     with the next real opening, instead of whatever slots happen to be nearby.
 */
import {
  dayPlan,
  listAvailableSlots,
  listMultiDayAvailableSlots,
  nowNaiveInZone,
} from "./booking.js";
import { engineNowMs } from "@ai-front-desk/contracts";
import type { Clinic } from "./db/clinic.js";
import { dateLabel } from "./dateLabel.js";

export type FlowLang = "ar" | "en";

const AFFIRMATIVE =
  /^\s*(?:yes|yeah|yep|yup|sure|ok(?:ay)?|please|confirm|confirmed|do it|go ahead|that works|works for me|اه+|آه|[اأ]?يوه|ايوة|أيوة|ايوه|نعم|تمام|اكيد|أكيد|ماشي|اوكي|موافق|حاضر|الغيه|الغيه|الغي|حوله|حوليه|أجل|اجل)(?![\p{L}])/iu;

const NEGATIVE =
  /^\s*(?:no|nope|don'?t|do not|cancel that|never mind|nevermind|لأ|لا|مش|بلاش|خلاص لا|مش عايز|مش عاوز)(?![\p{L}])/iu;

/** A short "yes" that answers a pending question (not a new request). */
export function isAffirmative(text: string): boolean {
  const t = (text ?? "").trim();
  if (!t || t.length > 30) return false;
  return AFFIRMATIVE.test(t);
}

export function isNegative(text: string): boolean {
  const t = (text ?? "").trim();
  if (!t || t.length > 30) return false;
  return NEGATIVE.test(t);
}

const CANCEL_INTENT =
  /(?:عايز|عاوز|أريد|اريد|ممكن|ينفع)?\s*(?:ألغي|الغي|إلغاء|الغاء|ألغى|الغى|بلاش الموعد|مش عايز الموعد|أكنسل|اكنسل|cancel|call off)/i;
const RESCHEDULE_INTENT =
  /(?:أأجل|اأجل|أأخّر|أأخر|(?:[أا]غي[ّ]?ر|[أا]بدل|[أا]نقل|[أا]حول)\s+(?:ال)?(?:موعد|ميعاد|معاد|حجز)(?:ي|\b)?|تأجيل|تاجيل|أعيد حجزه|reschedule|move (?:my|the) appointment|change (?:my|the) appointment|postpone)/i;

export function isCancelIntent(text: string): boolean {
  return CANCEL_INTENT.test(text ?? "");
}

export function isRescheduleIntent(text: string): boolean {
  return RESCHEDULE_INTENT.test(text ?? "");
}

/** Arabic diacritics are noise for intent matching: «أحوّل» and «أحول» are the same word. */
function stripTashkeel(text: string): string {
  return String(text ?? "").replace(/[\u064B-\u0652\u0670]/g, "");
}

export function asksCancelConfirmation(botText: string): boolean {
  const t = stripTashkeel(botText);
  return (
    /(?:ألغي|الغي|إلغاء|الغاء).{0,40}(?:موعدك|الحجز|الموعد)/i.test(t) ||
    /(?:تحب|عايز|تأكد|أكد).{0,30}(?:ألغي|الغي)/i.test(t) ||
    /cancel (?:your|the) appointment/i.test(t)
  );
}

export function asksRescheduleConfirmation(botText: string): boolean {
  const t = stripTashkeel(botText);
  return (
    /(?:أأجل|أجل|أغير|أحول|احول|تأجيل).{0,50}(?:موعدك|الموعد|إلى|لـ)/i.test(t) ||
    /(?:تحب|تأكد|أكد).{0,30}(?:أأجل|أجل|أحول)/i.test(t) ||
    /(?:move|reschedule|change).{0,40}appointment/i.test(t)
  );
}

/** The weekday the patient named (0=Sun…6=Sat), or null. */
export function namedWeekday(text: string): number | null {
  for (const [re, dow] of AR_WEEKDAYS) {
    if (re.test(text ?? "")) return dow;
  }
  return null;
}

const AR_WEEKDAYS: Array<[RegExp, number]> = [
  [/الأحد|الاحد|يوم الأحد|sunday/i, 0],
  [/الاثنين|الاتنين|monday/i, 1],
  [/الثلاثاء|التلات|tuesday/i, 2],
  // «الأربع» is how a patient says Wednesday (2026-12-15, live Arabic: «كشف أسنان الأربع الساعة
  // 5:30 مساءً» was read as no day at all, and the list fell back to tonight).
  [/الأربعاء|الاربعاء|الأربع|الاربع|يوم الأربع|wednesday/i, 3],
  [/الخميس|thursday/i, 4],
  [/الجمعة|الجمعه|friday/i, 5],
  [/السبت|saturday/i, 6],
];

const MONTHS: Record<string, number> = {
  "يناير": 1, "فبراير": 2, "مارس": 3, "ابريل": 4, "أبريل": 4, "مايو": 5, "يونيو": 6,
  "يوليو": 7, "اغسطس": 8, "أغسطس": 8, "سبتمبر": 9, "اكتوبر": 10, "أكتوبر": 10,
  "نوفمبر": 11, "ديسمبر": 12,
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7,
  august: 8, september: 9, october: 10, november: 11, december: 12,
};

export interface DayCandidate {
  date: string;
  rolledYear: boolean;
  yearWritten: boolean;
}

/**
 * A sentence about something that already happened is a reference, not an intention (2026-12-11):
 * «حجزت قبل كده يوم 20/12» was read as "book 20 December". A fresh booking word in the same
 * sentence keeps it a booking, so «حجزت معاكم قبل كده وعايز أحجز تاني» still books.
 */
// \b does not work after Arabic letters in JavaScript (they are not word characters), so each
// Arabic verb is closed with "not followed by another Arabic letter" instead (2026-12-11 round 21).
const AR_LETTER = "[\\u0621-\\u064A]";
const PAST_MARKER = new RegExp(
  `(?:^|\\s)(?:حجزت|جيت|كنت|اتصلت|كلمت|رحت|زرت|دخلت|عملت|مولود|مواليد)(?!${AR_LETTER})` +
    `|قبل\\s*كده|قبل\\s*كدا|تاريخ\\s*الميلاد|(?:^|\\s)(?:born|visited|came)\\b`,
  "i",
);

/** Does the sentence talk about something that already happened? */
function hasPastMarker(t: string): boolean {
  return PAST_MARKER.test(t);
}

function isPastReference(t: string): boolean {
  const past = PAST_MARKER;
  if (!past.test(t)) return false;
  const fresh =
    /(?:عايز|عاوز|عايزة|محتاج|محتاجة|حابب|حابة|نفسي|هحجز|ممكن)\s*(?:أ|ا)?حجز|(?:book|reserve|appointment)/i;
  return !fresh.test(t);
}

/** Every day the text names, earliest first, with no opinion about whether it is a booking day. */
function scanDays(text: string, today: string, writtenYear: number | null, allowRoll = true): DayCandidate[] {
  const t = (text ?? "").replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));
  const [ty, tm, td] = today.split("-").map(Number);
  const out: DayCandidate[] = [];
  const push = (c: DayCandidate | null): void => {
    if (c && !out.some((o) => o.date === c.date)) out.push(c);
  };

  // ISO dates are read once and then removed, so their digits are not read again as a day and month.
  let rest = t;
  for (const m of t.matchAll(/\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/g)) {
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    if (isRealDate(y, mo, d) && y >= ty) push({ date: ymd(y, mo, d), rolledYear: y !== ty, yearWritten: true });
    rest = rest.replace(m[0], " ");
  }

  // "20 ديسمبر" / "ديسمبر 20" / "20 من ديسمبر": the number next to a month name.
  const names = Object.keys(MONTHS).join("|");
  for (const m of rest.matchAll(new RegExp(names, "gi"))) {
    const at = m.index ?? 0;
    const before = rest.slice(Math.max(0, at - 6), at).match(/(\d{1,2})\s*(?:من\s*)?$/);
    const after = rest.slice(at + m[0].length, at + m[0].length + 5).match(/^\s*(\d{1,2})(?!\d)/);
    const day = before ? Number(before[1]) : after ? Number(after[1]) : NaN;
    const month = MONTHS[m[0].toLowerCase()];
    if (month && Number.isFinite(day)) push(yearFor(day, month, ty, tm, td, writtenYear, allowRoll));
  }

  // "20/12", "20-12": a day and a month with no year.
  for (const m of rest.matchAll(/(?:^|\D)(\d{1,2})[\/\-](\d{1,2})(?!\d)/g)) {
    const day = Number(m[1]);
    const month = Number(m[2]);
    if (month >= 1 && month <= 12) push(yearFor(day, month, ty, tm, td, writtenYear, allowRoll));
  }

  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/**
 * The year a patient wrote as part of a date: "1996-12-20", "20/12/1996", "20 ديسمبر 1996",
 * "ديسمبر 1996". A four-digit number standing on its own is not the booking year (2026-12-11
 * round 21): «عايز أحجز يوم 20/12 ومولود 1996» is a booking on 20 December, and 1996 is the
 * patient's birth year, not the day.
 */
function attachedYear(t: string): number | null {
  const iso = /\b((?:19|20)\d{2})-(\d{1,2})-(\d{1,2})\b/.exec(t);
  if (iso) return Number(iso[1]);
  const dmy = /\b(\d{1,2})[\/\-](\d{1,2})[\/\-]((?:19|20)\d{2})\b/.exec(t);
  if (dmy) return Number(dmy[3]);
  const names = Object.keys(MONTHS).join("|");
  const dayFirst = new RegExp(`\\d{1,2}\\s*(?:من\\s*)?(?:${names})\\s*(?:،|,)?\\s*((?:19|20)\\d{2})`, "i").exec(t);
  if (dayFirst) return Number(dayFirst[1]);
  const monthFirst = new RegExp(`(?:${names})\\s*(?:،|,)?\\s*((?:19|20)\\d{2})`, "i").exec(t);
  if (monthFirst) return Number(monthFirst[1]);
  return null;
}

/**
 * Remove dates the patient wrote with a year that has gone ("2025-12-20", "20/12/2025") from the
 * text, leaving the rest of the sentence intact (2026-12-11 round 20).
 */
function dropPastWrittenDates(t: string, year: number): string {
  return t
    .replace(/\b((?:19|20)\d{2})-(\d{1,2})-(\d{1,2})\b/g, (m, y) => (Number(y) < year ? " " : m))
    .replace(/\b(\d{1,2})[\/\-](\d{1,2})[\/\-]((?:19|20)\d{2})\b/g, (m, d, mo, y) =>
      Number(y) < year ? " " : m,
    );
}

/** Every distinct day this text names, earliest first. */
export function parseDayOfMonthAll(text: string, today: string): DayCandidate[] {
  const t = (text ?? "").replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));
  const [ty] = today.split("-").map(Number);
  // A year written in the past is a reference, not an intention (2026-12-11): «مولود 20/12/1990»
  // was read as "book 20 December" because only the day and month were looked at.
  // A written past year is a reference, not an intention (2026-12-11): «مولود 20/12/1990» was read
  // as "book 20 December". Only the stale date is dropped, so a past date in one clause does not
  // swallow a future booking day in another (2026-12-11 round 20):
  // «آخر زيارة 2025-12-20 وعايز أحجز يوم 22/12» still books 22 December.
  const t2 = dropPastWrittenDates(t, ty);
  if (isPastReference(t2)) return [];
  // A year the patient wrote themselves is theirs to name, but only when it is attached to the day
  // and month (2026-12-11 round 21): a bare year anywhere in the sentence — «عايز أحجز يوم 20/12
  // ومولود 1996» — used to bind 20/12 to 1996 and lose the booking day. «29 فبراير 2028» is still a
  // real leap day and books there, not recomputed from the current year.
  const written = attachedYear(t2);
  return scanDays(t2, today, written, !hasPastMarker(t2));
}

/**
 * The day a sentence about the past names, when it names one (2026-12-11). It is not a booking day,
 * but the engine still has to answer it: «حجزت قبل كده يوم 20/12» is not a request to book 20
 * December, and a model proposal on that day must not be confirmed either.
 */
export function pastReferenceDay(text: string, tz: string, now: Date = new Date(engineNowMs())): string | null {
  const t = (text ?? "").replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));
  if (!isPastReference(t)) return null;
  const today = nowNaiveInZone(tz, now).slice(0, 10);
  const anyYear = /(?:^|\D)((?:19|20)\d{2})(?:\D|$)/.exec(t);
  return scanDays(t, today, anyYear ? Number(anyYear[1]) : null)[0]?.date ?? null;
}

/**
 * An ISO date written with a year that has already gone ("2025-12-20") is not a booking day. The
 * sentence gets a truthful answer about the stale date, instead of falling through to the model with
 * no day at all and coming back as a bare «تمام» (2026-12-11).
 */
export function pastIsoYearDay(text: string, tz: string, now: Date = new Date(engineNowMs())): string | null {
  const t = (text ?? "").replace(/[\u0660-\u0669]/g, (d) => String("\u0660\u0661\u0662\u0663\u0664\u0665\u0666\u0667\u0668\u0669".indexOf(d)));
  const today = nowNaiveInZone(tz, now).slice(0, 10);
  const iso = /\b((?:19|20)\d{2})-(\d{2})-(\d{2})\b/.exec(t);
  if (!iso) return null;
  const y = Number(iso[1]), m = Number(iso[2]), d = Number(iso[3]);
  if (!isRealDate(y, m, d)) return null;
  if (y >= Number(today.slice(0, 4))) return null;
  return ymd(y, m, d);
}

/**
 * "20 ديسمبر", "ديسمبر 20", "20/12", "20-12-2026" — the calendar day a patient wrote, or null.
 *
 * A month with no year is this year, or next year when that day has already passed: a patient
 * booking on 28 December is not asking for last year's. When the text names more than one day the
 * nearest one wins (2026-12-11): «5 ديسمبر أو 20 ديسمبر» kept only 5 December and offered a date a
 * year away while the patient had also named one nine days out.
 */
export function parseDayOfMonth(text: string, today: string): DayCandidate | null {
  return parseDayOfMonthAll(text, today)[0] ?? null;
}

/** Does this calendar date exist? "31 فبراير" and "2026-02-30" do not (2026-12-11). */
export function isRealDate(y: number, m: number, d: number): boolean {
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function ymd(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/**
 * The date for a day and month with no year: this year, or next year when it has already passed —
 * and the caller is told which, because a date a year away must say so (2026-12-11).
 */
function yearFor(
  day: number,
  month: number,
  ty: number,
  tm: number,
  td: number,
  writtenYear: number | null = null,
  allowRoll = true,
): { date: string; rolledYear: boolean; yearWritten: boolean } | null {
  if (writtenYear) {
    if (!isRealDate(writtenYear, month, day)) return null;
    return { date: ymd(writtenYear, month, day), rolledYear: writtenYear !== ty, yearWritten: true };
  }
  if (!isRealDate(ty, month, day) && !isRealDate(ty + 1, month, day)) return null;
  const passed = month < tm || (month === tm && day < td);
  if (!passed && isRealDate(ty, month, day)) {
    return { date: ymd(ty, month, day), rolledYear: false, yearWritten: false };
  }
  // A day that has gone is rolled forward only when the sentence is not about the past (2026-12-11
  // round 21): «حجزت يوم 5/12 وعايز أحجز» was read as 5 December next year, a year away, because a
  // fresh booking word was enough to roll it. It asks which day instead.
  if (!allowRoll) return null;
  if (!isRealDate(ty + 1, month, day)) return null;
  return { date: ymd(ty + 1, month, day), rolledYear: true, yearWritten: false };
}

/**
 * The calendar day a patient is talking about, if they named one. ISO dates win, then
 * relative words, then a weekday name (the next occurrence, today included).
 */
export function parseTargetDate(
  text: string,
  tz: string,
  now: Date = new Date(engineNowMs()),
): {
  date: string;
  explicit: boolean;
  rolledYear?: boolean;
  yearWritten?: boolean;
  /** Every day the text names, earliest first — so a caller can take the nearest one it can book. */
  candidates?: DayCandidate[];
} | null {
  const t = text ?? "";
  // A sentence about the past is a reference, whatever shape the date in it takes (2026-12-11).
  if (isPastReference(t)) return null;
  const today = nowNaiveInZone(tz, now).slice(0, 10);
  // Every ISO date in the sentence is looked at, and the first one that can be booked wins
  // (2026-12-11 round 20): «آخر زيارة 2025-12-20 وعايز أحجز يوم 22/12» used to return nothing at all
  // because the first ISO date had a year that has gone.
  const yearNow = Number(today.slice(0, 4));
  for (const iso of t.matchAll(/\b(20\d{2})-(\d{2})-(\d{2})\b/g)) {
    const y = Number(iso[1]), m = Number(iso[2]), d = Number(iso[3]);
    // An ISO date that does not exist on the calendar is not a date (2026-12-11): "2026-02-30" used
    // to be carried through as a booking day.
    if (!isRealDate(y, m, d)) continue;
    // A year in the past is a reference, never the booking day (2026-12-11): "2025-12-20" walked
    // straight through the ISO branch.
    if (y < yearNow) continue;
    const day = ymd(y, m, d);
    if (day < today) {
      // A day that already passed this year is asked about, not booked and not silently rolled
      // (2026-12-11): «2026-12-05» used to reach the calendar with no question at all.
      if (!isRealDate(y + 1, m, d)) return null;
      const next = ymd(y + 1, m, d);
      const candidates = [{ date: next, rolledYear: true, yearWritten: false }];
      return { date: next, explicit: true, rolledYear: true, yearWritten: false, candidates };
    }
    return { date: day, explicit: true, candidates: [{ date: day, rolledYear: false, yearWritten: true }] };
  }

  const shift = (n: number) =>
    new Date(new Date(`${today}T00:00:00Z`).getTime() + n * 86_400_000).toISOString().slice(0, 10);

  // A day of the month beats a weekday name (2026-12-11): «الأحد 20 ديسمبر» was read as "the coming
  // Sunday" (13 December) and the patient's own day was dropped, so the bot offered — and then
  // booked — a day the patient had not asked for.
  const days = parseDayOfMonthAll(t, today);
  if (days.length > 0) {
    return {
      date: days[0].date,
      explicit: true,
      rolledYear: days[0].rolledYear,
      yearWritten: days[0].yearWritten,
      candidates: days,
    };
  }

  // "بعد ٣ أيام" / "بعد 3 أيام" / "in 3 days" (quality finding, 2026-12-09): the patient named a
  // day and the bot answered with tomorrow's slots, because only the fixed phrases were understood.
  const arDigits: Record<string, string> = {
    "٠": "0", "١": "1", "٢": "2", "٣": "3", "٤": "4",
    "٥": "5", "٦": "6", "٧": "7", "٨": "8", "٩": "9",
  };
  const toLatin = (v: string) => v.replace(/[٠-٩]/g, (d) => arDigits[d] ?? d);
  if (/بعد\s*أسبوعين|بعد\s*اسبوعين|in\s*two\s*weeks/i.test(t)) return { date: shift(14), explicit: true };
  if (/بعد\s*أسبوع|بعد\s*اسبوع|in\s*a\s*week/i.test(t)) return { date: shift(7), explicit: true };
  // «الأسبوع الجاي» with no weekday named (2026-12-15): read as the same weekday next week, so the
  // engine has a real date to offer instead of falling back to today.
  if (/الأسبوع\s*(?:الجاي|اللي\s*جاي|اللي\s*جاى|القادم)|اسبوع\s*(?:الجاي|القادم)|next\s*week/i.test(t)) {
    return { date: shift(7), explicit: true };
  }
  if (/بعد\s*يومين/i.test(t)) return { date: shift(2), explicit: true };
  const relDays =
    /بعد\s*([0-9٠-٩]{1,2})\s*(?:أيام|ايام|يوم|أيام)/.exec(t) ??
    /\bin\s*([0-9]{1,2})\s*days?\b/i.exec(t);
  if (relDays) {
    const n = Number(toLatin(relDays[1]));
    if (Number.isFinite(n) && n >= 1 && n <= 60) return { date: shift(n), explicit: true };
  }
  if (/بعد\s*بكرة|بعد\s*بكره|day after tomorrow/i.test(t)) return { date: shift(2), explicit: true };
  if (/بكرة|بكره|غدا|غداً|\b(?:tomorrow|tomorow)\b/i.test(t)) return { date: shift(1), explicit: true };
  if (/النهاردة|النهارده|اليوم|today/i.test(t)) return { date: today, explicit: true };

  // «الجمعة الجاية» is next week's Friday, not today's (2026-12-11 round 23): the nearest
  // occurrence was returned even when the patient had just said "next", so on a Friday the day they
  // asked for became today. The qualifier is honoured, and both spellings of the day are read.
  const nextQualifier = /الجاي|القادم|next\s+week/i.test(t);
  for (const [re, dow] of AR_WEEKDAYS) {
    if (re.test(t)) {
      const todayDow = new Date(`${today}T00:00:00Z`).getUTCDay();
      let delta = (dow - todayDow + 7) % 7;
      if (nextQualifier && delta === 0) delta = 7;
      return { date: shift(delta), explicit: true };
    }
  }
  return null;
}

const AR_DAY_SHORT = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];

function dayName(date: string, lang: FlowLang): string {
  const idx = new Date(`${date}T00:00:00Z`).getUTCDay();
  return lang === "en"
    ? ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][idx]
    : AR_DAY_SHORT[idx];
}

/**
 * If the named day is closed (clinic holiday/weekly off, or the chosen doctor's day off),
 * a truthful reply that offers the next real opening. `null` when the day is open.
 */
export function closedDayReply(
  clinic: Clinic,
  date: string,
  doctorName: string | null | undefined,
  lang: FlowLang,
  opts: { now?: Date; daysAhead?: number } = {},
): string | null {
  const plan = dayPlan(clinic, date, doctorName ?? null);
  if (!plan.closed) return null;

  // Find the next day this clinic (and doctor, when chosen) actually works.
  const daysAhead = opts.daysAhead ?? 14;
  const multi = listMultiDayAvailableSlots(date, daysAhead, clinic, doctorName ?? null, {
    now: opts.now,
  });
  const nextOpen = multi.find((d) => d.isOpen && d.slots.length > 0);
  const nextTimes = nextOpen
    ? nextOpen.slots.slice(0, 3).map((s) => {
        const h = parseInt(s.start_at.slice(11, 13), 10);
        const m = s.start_at.slice(14, 16);
        const suffix = h < 12 ? (lang === "en" ? "AM" : "صباحاً") : h < 17 ? (lang === "en" ? "PM" : "ظهراً") : lang === "en" ? "PM" : "مساءً";
        const h12 = h % 12 === 0 ? 12 : h % 12;
        return `${h12}:${m} ${suffix}`;
      })
    : [];

  const why =
    plan.closed === "holiday"
      ? lang === "en"
        ? "the clinic is closed that day (one-off holiday)"
        : "العيادة مغلقة اليوم ده (إجازة رسمية)"
      : plan.closed === "weekly"
        ? lang === "en"
          ? "the clinic is closed that day (weekly day off)"
          : "العيادة مغلقة اليوم ده (إجازة أسبوعية)"
        : lang === "en"
          ? `${doctorName ?? "the doctor"} is off that day`
          : `${doctorName ?? "الطبيب"} مش متاح اليوم ده (إجازة)`;

  if (!nextOpen) {
    return lang === "en"
      ? `Sorry, ${why}. There are no open days in the next two weeks — I will pass this to the clinic team, who will reply to you here.`
      : `معلش، ${why}. مفيش أيام متاحة في الأسبوعين الجايين — هبلّغ فريق العيادة وهما هيرجعوا لك هنا.`;
  }

  // The patient reads a date, not a machine date (2026-12-10): «السبت 8 أغسطس», not «السبت 2026-08-08».
  const nextLabel = dateLabel(nextOpen.date, lang);
  if (lang === "en") {
    return `Sorry, ${why}. The next opening is ${nextLabel}${nextTimes.length ? `: ${nextTimes.join(", ")}` : ""}. Would you like one of these?`;
  }
  return `معلش، ${why}. أقرب يوم متاح ${nextLabel}${nextTimes.length ? `، وفيه ${nextTimes.join("، ")}` : ""}. تحب أحجزلك فيه؟`;
}

/** Does the reply already tell the patient the day is closed? */
/** Does the patient's own message name a clock time (9:00, «9 ونص», 10 am)? */
export function namesClockTime(text: string): boolean {
  const t = String(text ?? "");
  // One normalisation, not two (2026-12-13). appointmentTime already folds Arabic-Indic digits,
  // «10.30», «الساعة 1030» and the period words; this check had its own narrower idea of a clock, so
  // «بكرة الساعة ٦ المغرب» parsed to 18:00 and was still refused as a time the patient had invented.
  if (appointmentTime(t) !== null) return true;
  if (extractTimes(t).length > 0) return true;
  // Egyptians name a time with a bare hour and a part of the day: «خليها 3 العصر», «9 الصبح».
  // extractTimes wants a colon or am/pm, so without this a patient who states a time themselves
  // was read as inventing one, and the invented-slot rule refused their own booking (2026-12-10).
  return /(?:^|[^\d])(\d{1,2})\s*(?:ونص|و\s*نص)?\s*(?:الصبح|العصر|الظهر|بعد\s*الضهر|بالليل|بالعشية|المغرب|am|pm)/i.test(t);
}

/** A single clock reference for deterministic appointment changes. Ambiguity stays in the UI. */
export function appointmentTime(text: string): { hour: number; minute: number; period: "am" | "pm" | null } | null {
  const t = text
    .replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)))
    // «الساعة 1030» is 10:30, not 10:00 with the minutes dropped (2026-12-13).
    .replace(/((?:الساعة|الساعه)\s*)(\d{2})(\d{2})(?!\d)/g, "$1$2:$3");
  const numbers: Record<string, number> = {واحدة:1, واحد:1, اتنين:2, اثنين:2, تلاتة:3, ثلاثة:3, اربعة:4, أربعة:4, خمسة:5, ستة:6, سبعة:7, تمانية:8, ثمانية:8, تسعة:9, عشرة:10, عشر:10, حداشر:11, اتناشر:12};
  const word = Object.keys(numbers).join("|");
  // «المغرب» and «بالعشية» belong here too (2026-12-13): with «الساعة» in front of the hour the
  // strict form matched and dropped the period word, so «الساعة ٦ المغرب» came back as 6:00 with no
  // period — a patient's evening appointment read as early morning. Without «الساعة» the loose form
  // caught it, which is why the same sentence in Latin digits worked and hid this.
  const periods =
    "الصبح|صباح[اً]*|am|pm|مساء[ًءا]*|بالليل|العصر|بعد الضهر|بعد الظهر|الضهر|الظهر|المغرب|بالعشية|بالعشي";
  // Minutes may follow a colon, a dot or a space (2026-12-13): "10.30" and "10 30" were read as
  // 10:00, which books a patient half an hour early, and «الساعة 1030» lost its minutes entirely.
  const source = `(?:الساعة|الساعه|\\bat)\\s+(${word}|\\d{1,2})(?:[:.](\\d{2})|\\s+(\\d{2})(?=\\s*(?:${periods})|$)|\\s*(ونص|و نص))?(?:\\s*(${periods}))?|(?:^|\\s)(\\d{1,2}):(\\d{2})(?:\\s*(${periods}))?`;
  const matches = [...t.matchAll(new RegExp(source, "gi"))];
  if (matches.length !== 1) {
    // Egyptians name a time with a bare hour and a part of the day: «6 المغرب»، «3 العصر»،
    // «9 الصبح». The strict form above needs «الساعة» or a colon, so the patient's own time was
    // invisible to the booking flow and the bot answered with the earliest three slots instead of
    // confirming it (2026-12-11 live run).
    const loose = t.match(/(?:^|[^\d:])(\d{1,2})\s*(?::(\d{2}))?\s*(المغرب|العصر|الضهر|الظهر|بعد\s*الضهر|بالليل|بالعشية|الصبح|صباح[اً]*|مساء[ًءا]*|am|pm)/i);
    if (!loose) {
      // A bare four-digit clock, «1030», is how a hurried patient types a time (2026-12-13). It must
      // not read a date: «2026-12-15» was parsed as 20:26 and the flow thought the patient had named
      // an evening time. Digits touching a separator are not a clock.
      const compact = t.match(/(?<![\d:/.-])(\d{2})(\d{2})(?![\d:/.-])/);
      if (compact) {
        const h = Number(compact[1]);
        const m = Number(compact[2]);
        if (h <= 23 && m <= 59) return { hour: h, minute: m, period: null };
      }
      return null;
    }
    const looseHour = Number(loose[1]);
    const looseMinute = Number(loose[2] ?? "0");
    if (!Number.isInteger(looseHour) || looseHour < 1 || looseHour > 12 || looseMinute > 59) return null;
    const loosePeriod = /^(?:am|الصبح|صباح)/i.test(loose[3]) ? "am" : "pm";
    return { hour: looseHour, minute: looseMinute, period: loosePeriod };
  }
  const [, namedHour, dotMinutes, spaceMinutes, half, periodA, numericHour, numericMinute, periodB] = matches[0];
  const rawHour = namedHour ?? numericHour;
  const hour = numbers[rawHour] ?? Number(rawHour);
  const minute = half ? 30 : Number(dotMinutes ?? spaceMinutes ?? numericMinute ?? "0");
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || minute > 59) return null;
  const rawPeriod = periodA ?? periodB;
  const period = rawPeriod ? (/^(?:am|الصبح|صباح)/i.test(rawPeriod) ? "am" : "pm") : null;
  if (period && (hour < 1 || hour > 12)) return null;
  return { hour, minute, period };
}

export function mentionsClosed(text: string): boolean {
  return /(?:مغلق|مقفول|إجازة|اجازة|مش متاح اليوم|closed|holiday|day off)/i.test(text ?? "");
}


/**
 * Any clock time the bot offers must be a real, free slot. Live testing caught the model
 * inventing "8:00, 8:30, 9:15" for a clinic whose grid is 20 minutes from 9:00 — a patient
 * who says yes to one of those gets a failed booking. When a reply offers a time that is
 * not on the grid, rebuild the offer from the real slots instead of sending it.
 */
export function sanitizeOfferedTimes(
  reply: string,
  clinic: Clinic,
  doctorName: string | null | undefined,
  userText: string,
  lang: FlowLang,
  now: Date = new Date(engineNowMs()),
  recentUserText = "",
  onOffer?: (info: { day: string; times: string[] }) => void,
  currentOfferDay?: string | null,
  currentOfferTimes?: string[] | null,
): string | null {
  const text = reply ?? "";
  if (!text) return null;
  // Hours statements are facts, not offers; leave them to the prompt.
  if (/(?:ساعات|مواعيد)\s*العمل|بنشتغل|بنفتح|بنقفل|مقفول|مغلق|opening hours|working hours|business hours|\b(?:we|the clinic) (?:are |is )?open\b|closed/i.test(text)) return null;
  if (!/(?:متاح|تحب|يناسبك|أحجزلك|احجزلك|(?:عندي|عندنا)\s*[0-9٠-٩]{1,2}:|available|openings|slots|times|shall I|would you like|book you)/i.test(text)) return null;

  const times = extractTimes(text);
  if (times.length === 0) return null;

  // The part of the day the patient asked for decides which slots may be offered. Live
  // transcript: "Actually can you do Thursday evening instead?" answered with "1:00 PM, 1:30 PM
  // and 5:00 PM" - every time real, none of them evening. The earliest time offered has to fall
  // in the period the patient named.
  const period =
    requestedPeriod(userText) ?? (recentUserText ? requestedPeriod(recentUserText) : null);
  const inPeriod = (t: string): boolean => {
    if (!period) return true;
    const h = parseInt(t.slice(0, 2), 10);
    if (period === "morning") return h < 12;
    if (period === "afternoon") return h >= 12 && h < 17;
    return h >= 17;
  };

  const today = nowNaiveInZone(clinic.tz || "Africa/Cairo", now).slice(0, 10);
  // The day may have been said a turn or two earlier ("خليها بكرة بعد الضهر", then "اسمي هدى").
  // Falling straight back to today there re-offered today's times after the patient had moved
  // to tomorrow, which reads to the patient as the bot having forgotten the conversation.
  const parsed =
    parseTargetDate(userText, clinic.tz || "Africa/Cairo", now) ??
    (recentUserText ? parseTargetDate(recentUserText, clinic.tz || "Africa/Cairo", now) : null);
  // The list a patient is choosing from stays fixed for the conversation (2026-12-15). Falling back
  // to today when the patient's message names no day moved the offer from tomorrow to today mid
  // conversation — turn 5 offered 2026-12-16, turn 6 offered 2026-12-15 — and the name that followed
  // booked a time on a day the patient never chose.
  let day = parsed?.date ?? (currentOfferDay || today);
  // When the patient names more than one day, the nearest one that can actually be booked wins
  // (2026-12-11): «5 ديسمبر أو 20 ديسمبر» kept only the year-away day and dropped the one nine days
  // out, so a yes booked next year.
  if (parsed?.candidates && parsed.candidates.length > 1) {
    const bookable = parsed.candidates
      .map((c) => c.date)
      .find((d) => listAvailableSlots(d, clinic, doctorName ?? null, { now }).length > 0);
    if (bookable) day = bookable;
  }
  // Keep the frozen day here too (2026-12-15). This line used to fall straight back to today and undo
  // the freeze above it, so the times were computed for today while the list still said the day the
  // patient was choosing from: the reply said «النهاردة» and booked Wednesday.
  if (!parsed) day = parseTargetDate(text, clinic.tz || "Africa/Cairo", now)?.date ?? (currentOfferDay || today);

  const validFor = (d: string) =>
    listAvailableSlots(d, clinic, doctorName ?? null, { now }).map((s) => s.start_at.slice(11, 16));

  let valid = validFor(day);
  // The menu a patient is choosing from does not change under them (2026-12-15, live Arabic): the
  // same day, the same conversation, and the evening times 6:00/6:30/7:00 were replaced by the
  // morning times 9:00/9:30/10:00 on the next turn. While the times already offered are still free,
  // they are the list, unless the patient asked for another part of the day.
  if (currentOfferTimes?.length && currentOfferDay && day === currentOfferDay && !period) {
    const stillFree = new Set(valid);
    const kept = currentOfferTimes.filter((t) => stillFree.has(t));
    if (kept.length) valid = kept;
  }
  let usedDay = day;
  /** The day the patient asked for, when the offer had to move off it (2026-12-11). */
  let movedFrom: string | null = null;
  if (valid.length === 0) {
    const next = listMultiDayAvailableSlots(day, 10, clinic, doctorName ?? null, { now }).find(
      (d) => d.isOpen && d.slots.length > 0,
    );
    if (!next) return null;
    if (parsed?.date && parsed.date !== next.date) movedFrom = parsed.date;
    usedDay = next.date;
    valid = next.slots.map((s) => s.start_at.slice(11, 16));
  }

  const hours = Object.values(clinic.working_hours ?? {}).flat() as Array<[string, string]>;
  const boundaries = new Set(hours.flat());
  const allReal = times.every((t) => valid.includes(t) || boundaries.has(t));
  // When the model mixes a rejection and a list, it may reject one of the same
  // times it offers. Rebuild the whole offer from the schedule, not its prose.
  const mixedNegativeOffer = /مش متاح|غير متاح|محجوز|مبقاش متاح|unavailable|not available|already booked/i.test(text);
  // When the day the patient asked for has nothing, the offer is rebuilt even if the model's
  // times are real for some other day: the patient has to hear about their own day first
  // (2026-12-11).
  // A reply that names its own day is left alone (2026-12-15): the sentence is the bot's, and rewriting
  // a day it already stated is how «أقرب مواعيد متاحة بكرة» became another day's list.
  const statedDay =
    parseTargetDate(text, clinic.tz || "Africa/Cairo", now)?.date ??
    parseTargetDate(userText, clinic.tz || "Africa/Cairo", now)?.date;
  if (!mixedNegativeOffer && allReal && !movedFrom && (!statedDay || statedDay === usedDay) && times.every(inPeriod)) {
    // The model's own offer was real, so nothing is rewritten — but it still has to be remembered.
    // Recording only the offers the engine had to correct left the invented-slot rule blind to the
    // common case, where the model names real times itself (2026-12-10).
    // The list is the patient's menu, and only the patient changes it (2026-12-15, verifier). A reply
    // that prints one, two or all three of its times never rewrites it: the list stays exactly as it
    // was until the patient names a time or a day, or the clinic's availability genuinely changes.
    // Narrowing to the times a reply happens to mention is the whole bug in both its forms (the live
    // runs showed ["18:00"] and then ["18:00","18:30"] against a previous list of three).
    const patientNamesNothing =
      extractTimes(userText).length === 0 &&
      !parseTargetDate(userText, clinic.tz || "Africa/Cairo", now)?.date;
    const keptList =
      patientNamesNothing && currentOfferTimes?.length && currentOfferDay === usedDay
        ? currentOfferTimes.filter((t) => valid.includes(t))
        : [];
    if (keptList.length) {
      onOffer?.({ day: usedDay, times: keptList });
      const printed = times.filter((t) => valid.includes(t));
      if (printed.length < keptList.length) {
        // The reply shows only part of the menu: show the whole menu instead.
        const labels = keptList.map((t) => formatTime(t, lang)).join(lang === "en" ? ", " : "، ");
        return lang === "en" ? `Which time suits you? I have ${labels}.` : `تحب أنهي وقت؟ عندي ${labels}.`;
      }
      return null;
    }
    const offered = times.filter((t) => valid.includes(t)).slice(0, 3);
    if (offered.length) onOffer?.({ day: usedDay, times: offered });
    if (offered.length > 1 && !/[؟?]/.test(text)) {
      return lang === "en" ? `${text.trim()} Which time suits you?` : `${text.trim()} أنهي وقت يناسبك؟`;
    }
    return null;
  }

  // Offer only the part of the day the patient asked for, when the clinic has slots there.
  const periodValid = valid.filter(inPeriod);
  if (period && periodValid.length > 0) valid = periodValid;

  // A patient reads a date, not a machine date (2026-12-10). Live: «أقرب مواعيد متاحة يوم
  // 2026-12-12» was what a patient actually received.
  const label =
    usedDay === today
      ? lang === "en"
        ? "today"
        : "النهاردة"
      : lang === "en"
        ? `on ${dateLabel(usedDay, "en")}`
        : `يوم ${dateLabel(usedDay, "ar")}`;
  const offeredTimes = valid.slice(0, 3);
  const shown = offeredTimes.map((t) => formatTime(t, lang)).join(lang === "en" ? ", " : "، ");
  // The engine must remember what it just offered: live, a patient was offered 9:00/9:30/10:00 on
  // Saturday and the model then proposed «12:30 مساءً اليوم» (2026-12-10).
  onOffer?.({ day: usedDay, times: offeredTimes });
  // Never quietly move to another day (2026-12-11): the patient asked for a day, so say that day
  // has nothing free before offering the nearest one.
  if (movedFrom) {
    const askedLabel = lang === "en" ? dateLabel(movedFrom, "en") : `يوم ${dateLabel(movedFrom, "ar")}`;
    return lang === "en"
      ? `There is nothing free ${askedLabel}. The nearest open times are ${label}: ${shown}. Which one works for you?`
      : `مفيش مواعيد فاضية ${askedLabel}. أقرب مواعيد ${label}: ${shown}. تحب أحجزلك في أنهي واحد؟`;
  }
  if (lang === "en") {
    return `The nearest open times ${label} are ${shown}. Which one works for you?`;
  }
  return `أقرب مواعيد متاحة ${label}: ${shown}. تحب أحجزلك في أنهي واحد؟`;
}

type DayPeriod = "morning" | "afternoon" | "evening";

/** The part of the day a patient named, if any. */
export function requestedPeriod(text: string): DayPeriod | null {
  const t = text ?? "";
  if (/(?:مساء|بالليل|الليل|بعد\s*المغرب|evening|at night)/i.test(t)) return "evening";
  if (/(?:بعد\s*الضهر|بعد\s*الظهر|afternoon)/i.test(t)) return "afternoon";
  if (/(?:الصبح|صباح|بدري|morning)/i.test(t)) return "morning";
  return null;
}

function formatTime(hhmm: string, lang: FlowLang): string {
  const h = parseInt(hhmm.slice(0, 2), 10);
  const m = hhmm.slice(3, 5);
  const suffix = h < 12 ? (lang === "en" ? "AM" : "صباحاً") : h < 17 ? (lang === "en" ? "PM" : "ظهراً") : lang === "en" ? "PM" : "مساءً";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${m} ${suffix}`;
}

/** Normalize every clock time in a reply to 24-hour "HH:MM". */
function extractTimes(text: string): string[] {
  const out: string[] = [];
  const period = (raw: string | undefined): "am" | "pm" | null => {
    if (!raw) return null;
    if (/^(?:am|ص|صباحاً|صباحا)$/i.test(raw)) return "am";
    if (/^(?:pm|م|مساءً|مساء|ظهراً|ظهرا|عصراً|عصرا)$/i.test(raw)) return "pm";
    return null;
  };
  const re = /(\d{1,2})(?::(\d{2}))?\s*(am|pm|ص|م|صباحاً|صباحا|مساءً|مساء|ظهراً|ظهرا|عصراً|عصرا)?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    // Ignore plain numbers without a colon or a period word (prices, counts, dates).
    if (!m[2] && !m[3]) continue;
    let h = parseInt(m[1], 10);
    const min = m[2] ?? "00";
    const p = period(m[3]);
    if (p === "pm" && h < 12) h += 12;
    if (p === "am" && h === 12) h = 0;
    if (h > 23 || parseInt(min, 10) > 59) continue;
    out.push(`${String(h).padStart(2, "0")}:${min}`);
  }
  return Array.from(new Set(out));
}
