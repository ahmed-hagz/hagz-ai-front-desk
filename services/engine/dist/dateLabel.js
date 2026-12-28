/**
 * How a date is shown to a patient (2026-12-10).
 *
 * Every confirmation printed the raw calendar date — «أحجزلك 9:00 صباحاً يوم 2026-12-10», «تم
 * إلغاء موعدك (2026-08-08 الساعة 9:00 صباحاً)». That is a machine date, not something a patient
 * reads, and it did not match the model's own prompt, which is given «الجمعة 28 أغسطس». The
 * patient now reads the same shape the model reasons with.
 *
 * Deliberately dependency-free: conversation.ts imports it, and that module must stay runnable
 * with no database and no network (research.md R11).
 */
const AR_DAYS = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];
const AR_MONTHS = [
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
const EN_DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const EN_MONTHS = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];
export function weekdayLabel(isoDay, lang) {
    const weekday = new Date(`${isoDay}T00:00:00Z`).getUTCDay();
    return (lang === "ar" ? AR_DAYS : EN_DAYS)[weekday] ?? "";
}
/**
 * "2026-08-08" → «السبت 8 أغسطس» / "Saturday 8 August", or «اليوم» / «بكرة» when the caller
 * supplies the clinic's current wall clock and the date is today or tomorrow. Western digits
 * throughout, matching the times in the same message (Ahmed's call, 2026-12-10).
 */
export function dateLabel(naiveIso, lang = "ar", nowNaive) {
    const date = String(naiveIso ?? "").slice(0, 10);
    const d = new Date(`${date}T00:00:00Z`);
    if (Number.isNaN(d.getTime()))
        return date;
    if (nowNaive) {
        const today = String(nowNaive).slice(0, 10);
        if (date === today)
            return lang === "en" ? "today" : "اليوم";
        const t = new Date(`${today}T00:00:00Z`);
        if (!Number.isNaN(t.getTime())) {
            t.setUTCDate(t.getUTCDate() + 1);
            if (date === t.toISOString().slice(0, 10))
                return lang === "en" ? "tomorrow" : "بكرة";
        }
    }
    const day = weekdayLabel(date, lang);
    const month = lang === "en" ? EN_MONTHS[d.getUTCMonth()] : AR_MONTHS[d.getUTCMonth()];
    const label = `${day} ${d.getUTCDate()} ${month}`;
    // A date in another year prints the year (2026-12-11). «5 ديسمبر» had already passed this year, so
    // it resolved to next year and the confirmation read «هحجزلك الأحد 5 ديسمبر» — a date a year away
    // that reads like next week, and the patient agreed to it. Any label whose year is not the
    // current one carries the year, in one place so no confirmation path can miss it.
    const nowYear = Number(String(nowNaive ?? new Date().toISOString()).slice(0, 4));
    const year = d.getUTCFullYear();
    if (Number.isFinite(nowYear) && year !== nowYear)
        return `${label} ${year}`;
    return label;
}
/**
 * The same label, with the year when it is not the current one (2026-12-11).
 *
 * A day the patient named that already passed this year resolves to next year. «أحجزلك الأحد 5
 * ديسمبر» with no year is a date a year away that reads like next week, and the patient agrees to
 * it. Any confirmation or offer for another year says the year.
 */
export function dateLabelWithYear(naiveIso, lang = "ar", nowNaive) {
    return dateLabel(naiveIso, lang, nowNaive);
}
