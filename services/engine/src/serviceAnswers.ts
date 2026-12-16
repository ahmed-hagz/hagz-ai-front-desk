/**
 * Service questions answered from the clinic's own data (2026-12-15).
 *
 * Live English: "Do you treat sensitive teeth?" was answered 3 times out of 4 with "That one needs
 * someone from the clinic team" and a complaint row, and once with "Dr. X will answer your questions
 * during your visit". A clinic notices that on day one: the bot files work instead of saying yes or
 * no. The clinic's own service list and price list answer most of these, so the engine answers from
 * them, and only queues staff when the clinic genuinely does not list the thing asked about.
 */
import type { Clinic } from "./db/clinic.js";
import { normalizeArabicLetters } from "./guards.js";

/** Words a patient uses for a treatment, mapped to the ways a clinic writes it. */
const TREATMENT_WORDS: Array<{ asked: RegExp; listed: string[] }> = [
  {
    asked: /sensitive teeth|tooth sensitivity|sensitive tooth|حساسية الأسنان|حساسية اسنان|الأسنان الحساسة|اسناني حساسة|أسناني حساسة/i,
    listed: ["حساسية", "sensitive"],
  },
  { asked: /cleaning|scale and polish|تنظيف الأسنان|تنظيف اسنان|جير/i, listed: ["تنظيف", "cleaning", "جير"] },
  { asked: /whitening|bleach|تبييض/i, listed: ["تبييض", "whitening"] },
  { asked: /filling|حشو/i, listed: ["حشو", "filling"] },
  { asked: /root canal|علاج عصب|عصب/i, listed: ["عصب", "root canal"] },
  { asked: /implant|زرع|زراعة أسنان/i, listed: ["زرع", "زراعة", "implant"] },
  { asked: /braces|orthodont|تقويم/i, listed: ["تقويم", "braces", "orthodont"] },
  { asked: /crown|تاج|طربوش/i, listed: ["تاج", "crown"] },
  { asked: /extraction|pulling a tooth|خلع/i, listed: ["خلع", "extraction"] },
  { asked: /children|kids|pediatric|أطفال|اطفال/i, listed: ["أطفال", "اطفال", "pediatric", "children"] },
  { asked: /x-?ray|أشعة|اشعة/i, listed: ["أشعة", "اشعة", "x-ray", "ray"] },
  { asked: /checkup|check-up|consultation|كشف|استشارة/i, listed: ["كشف", "استشارة", "consultation", "checkup"] },
  { asked: /molar|toothache|ضرس|ضرسي/i, listed: ["ضرس", "molar", "كشف", "حشو"] },
];

/** Is this message asking whether the clinic offers something? */
export function asksAboutService(text: string): boolean {
  const t = String(text ?? "");
  // The "do you treat X?" shape only. A generic «عندكم» is how a deletion request or an insurance
  // question starts, and those keep their own flow.
  return /(?:\bdo you (?:treat|offer|do|provide|have|handle)\b|\bis (?:there|it) .{0,30}\bavailable\b|\bcan you (?:treat|do|help with)\b|بتعالجوا|بتعالجون|بتعملوا|بتقدموا|بتاخدوا)/i.test(t);
}

/** The thing the patient named after "do you treat/offer …", when there is one. */
export function askedTreatment(text: string): string | null {
  const t = String(text ?? "");
  const m =
    /\bdo you (?:treat|offer|do|provide|have|handle)\s+(.{3,40})/i.exec(t) ??
    /(?:بتعالجوا|بتعالجون|بتعملوا|بتقدموا|بتاخدوا)\s+(.{3,40})/i.exec(t);
  return m ? m[1].replace(/[؟?.!]+$/u, "").trim() : null;
}

/**
 * The clinic's own line for the treatment the patient asked about. `known` is false when the clinic
 * does not list it, which is the only case that goes to staff.
 */
export function serviceFromClinic(
  text: string,
  clinic: Clinic,
  lang: "ar" | "en",
): { answer: string; known: boolean; service?: string; lookedUp?: boolean } {
  const services = (clinic.services ?? []).map((s) => ({ name: s.name, description: s.description ?? "" }));
  const prices = clinic.price_list ?? [];
  const said = String(text ?? "");
  const norm = normalizeArabicLetters(said);
  const normIncludes = (hay: string, term: string) => normalizeArabicLetters(hay).includes(normalizeArabicLetters(term));

  const words = TREATMENT_WORDS.find((w) => w.asked.test(said));
  let matched = words
    ? services.filter((s) => words.listed.some((term) => normIncludes(`${s.name} ${s.description}`, term)))
    : [];
  if (!matched.length) {
    // No synonym entry: match the service names the patient wrote themselves.
    matched = services.filter((s) => {
      const name = normalizeArabicLetters(s.name);
      return name.length >= 4 && norm.includes(name);
    });
  }
  // Only a message that names a treatment the engine knows how to look up is intercepted: any other
  // question keeps the flow it had (insurance, a deletion request, a medical question deferred to the
  // visit), which is why `words` is required rather than the generic "do you…" shape alone.
  if (!matched.length) return { answer: "", known: false, lookedUp: !!words || !!askedTreatment(said) };

  const service = matched[0];
  const price = prices.find((p) => normalizeArabicLetters(p.service) === normalizeArabicLetters(service.name));
  const priceLine = price
    ? lang === "en"
      ? ` It is ${price.price} ${price.currency}.`
      : ` بـ ${price.price} ${price.currency}.`
    : "";
  const answer =
    lang === "en"
      ? `Yes, we offer ${service.name}.${priceLine} Would you like to book it?`
      : `أيوه، بنقدم ${service.name}.${priceLine} تحب أحجزلك؟`;
  return { answer, known: true, service: service.name };
}
