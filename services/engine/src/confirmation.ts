import { nowNaiveInZone } from "./booking.js";
/**
 * Deterministic booking confirmation (FR-05).
 *
 * The model writes the confirmation text, and small/fast models sometimes leave out the
 * doctor, the time or the price — or answer in one thin line. The clinic data already holds
 * every one of those facts, so the engine appends whatever is missing from the real
 * appointment row instead of trusting the model to be complete.
 */
import type { Appointment } from "./db/appointment.js";
import { dateLabel } from "./dateLabel.js";
import type { Clinic } from "./db/clinic.js";
import { formatTime12h, toEnglishDoctor } from "./llm.js";

const norm = (t: string): string =>
  t
    .toLowerCase()
    // Fold Arabic-Indic digits to Latin so "١٢ شارع الجيش" and "12 شارع الجيش" compare equal.
    // Without this, a model that wrote the address in Latin digits looked like it had left the
    // address out, and the confirmation appended it a second time in the other numeral form.
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[\u064B-\u065F\u0640]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/\s+/g, " ")
    .trim();

/** The service price for this appointment, or null when the data cannot settle it. */
export function priceFor(
  appt: Appointment,
  clinic: Clinic,
): { amount: number; currency: string } | null {
  const list = clinic.price_list ?? [];
  if (list.length === 0) return null;
  const reason = appt.reason ? norm(appt.reason) : "";
  if (reason) {
    const hit = list.find((p) => {
      const svc = norm(p.service);
      return svc.includes(reason) || reason.includes(svc);
    });
    if (hit) return { amount: hit.price, currency: hit.currency ?? "EGP" };
  }
  // No specialty fallback (2026-12-11 round 23): matching the doctor's specialty against a
  // price-list name could show one service's price for another — the same wrong number in a smaller
  // costume. No price is better than a real price for the wrong thing.
  // A single-price clinic with a single service needs no matching: one price is the price. A clinic
  // that offers several services but priced only one is not that (2026-12-11 round 23) — a booking
  // for the unpriced service must not be shown the other service's price.
  const serviceCount = (clinic.services ?? []).length;
  if (list.length === 1 && serviceCount <= 1) return { amount: list[0].price, currency: list[0].currency ?? "EGP" };
  return null;
}

function hhmm12(startAt: string): string {
  const hour = Number(startAt.slice(11, 13));
  const minute = startAt.slice(14, 16);
  return `${hour % 12 === 0 ? 12 : hour % 12}:${minute}`;
}

/**
 * Append only the confirmation facts the reply is missing (doctor, time, price, address).
 * A complete reply is returned untouched, so a good model answer never gets duplicated.
 */
export function ensureConfirmationDetails(
  reply: string,
  appt: Appointment,
  clinic: Clinic,
  lang: "ar" | "en" = "ar",
): string {
  const date = dateLabel(appt.start_at, lang, nowNaiveInZone(clinic.tz || "Africa/Cairo"));
  const text = (reply ?? "").trim().replace(/\b\d{4}-\d{2}-\d{2}\b/g, date);
  const flat = norm(text);
  const time = formatTime12h(appt.start_at, lang);
  const doctor = appt.doctor_name
    ? lang === "en"
      ? toEnglishDoctor(appt.doctor_name)
      : appt.doctor_name
    : "";
  const price = priceFor(appt, clinic);
  const address = lang === "en" ? clinic.address_en || clinic.address : clinic.address;

  const hasDoctor = !doctor || flat.includes(norm(doctor)) || flat.includes(norm(doctor.replace(/^د\.?\s*/, "")));
  const hasTime = text.includes(time) || text.includes(hhmm12(appt.start_at));
  const hasPrice = !price || text.includes(String(price.amount));
  const hasAddress = !address || flat.includes(norm(address).slice(0, 18));

  // Sentences, not a spec sheet (2026-12-11, his copy pass): a patient reads this in a WhatsApp
  // chat, so the details join the confirmation as one or two plain sentences. The price appears
  // only when the clinic records one for that service; when the price list is empty there is
  // nothing to quote and no line about money is printed.
  const parts: string[] = [];
  if (lang === "en") {
    if (!hasDoctor && doctor) parts.push(`with ${doctor}`);
    if (!hasTime) parts.push(`${date} at ${time}`);
    if (!hasAddress && address) parts.push(`The clinic is at ${address}`);
    if (!hasPrice && price) parts.push(`The fee is ${price.amount} ${price.currency}`);
  } else {
    if (!hasDoctor && doctor) parts.push(`مع ${doctor}`);
    if (!hasTime) parts.push(`${date} الساعة ${time}`);
    if (!hasAddress && address) parts.push(`العيادة في ${address}`);
    if (!hasPrice && price) parts.push(`الكشف ${price.amount} جنيه`);
  }
  if (parts.length === 0) return text;

  const head = parts.filter((x) => !x.startsWith("العيادة") && !x.startsWith("The clinic") && !x.startsWith("الكشف") && !x.startsWith("The fee"));
  const tail = parts.filter((x) => !head.includes(x));
  // English joins the details onto the confirmation as one sentence; Arabic keeps its own comma.
  if (lang === "en" && head.length > 0) {
    const stem = text.replace(/[.\s]+$/, "");
    const details = `${head.join(", ")}.${tail.length > 0 ? ` ${tail.join(". ")}.` : ""}`;
    return `${stem} ${details}`;
  }
  const first = head.length > 0 ? ` ${head.join("، ")}.` : "";
  const rest = tail.length > 0 ? ` ${tail.join(". ")}.` : "";
  return `${text}${first}${rest}`;
}
