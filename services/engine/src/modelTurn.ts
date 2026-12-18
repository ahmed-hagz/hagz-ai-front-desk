/**
 * The model-first turn (2026-12-18, model-first plan sections 1 and 3).
 *
 * The model reads the patient's words and decides what they want. It cannot state a fact it was not
 * given, and it cannot write a booking: it calls the tools, and every time, price or booking in the
 * reply must be traceable to a tool result from this same turn. Anything else is stripped before the
 * reply leaves.
 *
 * Nothing here replaces the deterministic guards of plan section 3 — the inbound kind gate, the
 * outbound proof gate, the empty-body rule, the queue and the rate limits all stay where they are.
 * This is only the turn: what the model sees, what it may call, and what may go out.
 */
import { getFallbackReply, LLM_MODEL } from "./llm.js";
import { CLINIC_TOOLS, runClinicTool, type ToolContext } from "./modelTools.js";
import { buildFactBlock, renderFactBlock, type ConversationTurn } from "./factLayer.js";
import type { Clinic } from "./db/clinic.js";
import { engineNowMs } from "@ai-front-desk/contracts";

export interface ToolCallRecord {
  name: string;
  args: Record<string, unknown>;
  result: unknown;
}

export interface ModelTurnResult {
  reply: string;
  toolCalls: ToolCallRecord[];
  appointmentId: string | null;
  cancelled: boolean;
  providerFailed: boolean;
  /** What the guard took out of the model's draft, for the audit trail. */
  stripped: string[];
}

const MAX_TOOL_ROUNDS = 4;

const SYSTEM_PROMPT = [
  "You are the front desk of a clinic, answering patients on WhatsApp in their own language.",
  "Arabic patients get Arabic, English patients get English, and you match the register they use.",
  "",
  "THE FACTS: everything you may say about this clinic is in the block below or comes back from a tool call.",
  "- A field marked not_recorded was never written down. Say you do not know, and call escalate_to_staff so the team answers.",
  "- Never state a time, a price, a doctor's name or a booking that did not come from a tool result in this turn.",
  "- not available (busy or closed) and not recorded (nobody wrote it down) are different answers. Treat them differently.",
  "",
  "BOOKINGS: you cannot write one yourself. To book, call book_appointment and only tell the patient they are booked once it returns ok with an appointment_id. To cancel or move one, call the tool. If a tool fails, say what actually happened.",
  "",
  "STYLE: short, warm, concrete. Answer the question that was asked before anything else. One question at a time when you need something. Never invent, never pad, never ask for information you already have.",
].join("\n");

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
}

function llmEndpoint(): { url: string; key: string; model: string } {
  const base = (process.env.LLM_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  const key = process.env.LLM_API_KEY ?? "";
  const model = process.env.LLM_MODEL ?? LLM_MODEL;
  return { url: `${base}/chat/completions`, key, model };
}

async function callModel(messages: ChatMessage[]): Promise<{ content: string; toolCalls: Array<{ id: string; name: string; args: string }> } | null> {
  const { url, key, model } = llmEndpoint();
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify({
        model,
        messages,
        tools: CLINIC_TOOLS,
        tool_choice: "auto",
        temperature: 0.2,
        max_tokens: 600,
      }),
    });
  } catch {
    return null;
  }
  if (!response.ok) return null;
  let payload: any;
  try {
    payload = await response.json();
  } catch {
    return null;
  }
  const message = payload?.choices?.[0]?.message;
  if (!message) return null;
  const toolCalls = Array.isArray(message.tool_calls)
    ? message.tool_calls
        .filter((call: any) => call?.function?.name)
        .map((call: any) => ({
          id: String(call.id ?? ""),
          name: String(call.function.name),
          args: String(call.function.arguments ?? "{}"),
        }))
    : [];
  const content = typeof message.content === "string" ? message.content : "";
  if (!content.trim() && toolCalls.length === 0) return null;
  return { content, toolCalls };
}

function collectAllowed(result: unknown, into: { times: Set<string>; prices: Set<string> }): void {
  const walk = (value: unknown): void => {
    if (value === null || value === undefined) return;
    if (typeof value === "string") {
      for (const match of value.matchAll(/\b([01]?\d|2[0-3])[:.]([0-5]\d)\b/g)) {
        into.times.add(`${match[1].padStart(2, "0")}:${match[2]}`);
      }
      return;
    }
    if (typeof value === "number") {
      into.prices.add(String(value));
      return;
    }
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (typeof value === "object") {
      for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
        if (/price|amount/i.test(key) && (typeof inner === "string" || typeof inner === "number")) {
          into.prices.add(String(inner));
        }
        walk(inner);
      }
    }
  };
  walk(result);
}

const BOOKING_CLAIM =
  /(?:تم\s+(?:حجز|تأكيد|تثبيت|عمل)\s*(?:الموعد|الحجز|حجزك|موعدك)?|حجزتلك|حجزت\s+لك|اتحجز|عملتلك\s+(?:الحجز|حجز|موعد)|حجزك\s+(?:جاهز|اتأكد|تم)|your\s+(?:booking|appointment)\s+(?:is|has been)?\s*(?:confirmed|booked|ready)|I(?:'ve| have)?\s+(?:booked|made)\s+(?:you\s+)?(?:a\s+)?(?:booking|appointment|reservation))/i;
const CANCEL_CLAIM =
  /(?:تم\s+إلغاء|اتلغى|لغيت\s+الحجز|إلغاء\s+الموعد|your\s+appointment\s+(?:is|has been)\s+cancelled|I(?:'ve| have)?\s+cancelled)/i;
const PRICE_MENTION = /(\d[\d,]*)\s*(?:جنيه|ج\.م|EGP|E£|LE|pounds?|USD)/gi;
const HOURS_WORDS = /(?:فاتحة|فاتحين|مقفولة|مقفول|مغلق|بنفتح|بنقفل|بيفتح|مواعيد العمل|ساعات العمل|opening hours|working hours|\bopen\b|\bclosed\b)/i;
const CLOSED_WORDS = /(?:مقفول|مقفولة|مغلق|مغلقة|إجازة|اجازة|closed|off)/i;
const ADDRESS_CLAIM = /(?:العيادة\s+في|العياده\s+في|عنواننا|مكاننا|the clinic is in|we are (?:in|at)|our address is)/i;
/** «we have no doctor by that name»: a denial of existence, not a claim about her. */
export const DOCTOR_DENIAL = /(?:مفيش|مافيش|مش\s*عندنا|لا\s*يوجد|there\s+is\s+no|we\s+(?:don'?t|do\s+not)\s+have|we\s+have\s+no|no\s+(?:doctor|dentist))/i;
/** The name a denial is about: «اسمها سارة», «called Sara». */
const DENIED_NAME = /(?:اسمها|اسمه|باسم|called|named)\s+([\u0600-\u06FFA-Za-z]{2,20})/i;
// «د.» and «دكتور» as a title, never a bare «د» inside a word.
const DOCTOR_MENTION = /(?<![\u0600-\u06FF])(?:د\.|دكتور|دكتورة|Dr\.?)\s*([\u0600-\u06FFA-Za-z][\u0600-\u06FFA-Za-z]{1,20})/g;

/** Arabic-Indic and Persian digits become ASCII, so ٦:٣٠ and 6:30 are the same fact. */
export function toAsciiDigits(text: string): string {
  return String(text ?? "")
    .replace(/[\u0660-\u0669]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[\u06f0-\u06f9]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0));
}

/** Letters unified and diacritics dropped, so «ستّة» and «سته» are the same word. */
function foldArabic(text: string): string {
  return toAsciiDigits(String(text ?? ""))
    .replace(/[\u064b-\u0652\u0670\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .toLowerCase();
}

const NUMBER_WORDS: Record<string, number> = {
  // hours and counts
  واحد: 1, اثنين: 2, اتنين: 2, ثلاثه: 3, تلاته: 3, اربعه: 4, خمسه: 5, سته: 6, سبعه: 7, ثمانيه: 8,
  تمانيه: 8, تسعه: 9, عشره: 10, حداشر: 11, احداشر: 11, اتناشر: 12, اثناشر: 12,
  // tens
  عشرين: 20, تلاتين: 30, ثلاثين: 30, اربعين: 40, خمسين: 50, ستين: 60, سبعين: 70, تمانين: 80,
  ثمانين: 80, تسعين: 90,
  // hundreds and thousands, the way a patient says a price
  ميه: 100, مية: 100, ميتين: 200, متين: 200, تلتميه: 300, تلاتميه: 300, ربعميه: 400, اربعميه: 400,
  خمسميه: 500, ستميه: 600, سبعميه: 700, تمنميه: 800, تسعميه: 900, الف: 1000, مليون: 1000000,
  // the same hundreds said with a «ـميت» ending: «بخمسميت جنيه» is 500 (2026-12-18, verifier)
  ميت: 100, تلتميت: 300, تلاتميت: 300, ربعميت: 400, اربعميت: 400, خمسميت: 500, ستميت: 600,
  سبعميت: 700, تمنميت: 800, تسعميت: 900, الفين: 2000,
  // English words that appear in a mixed sentence
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, twenty: 20, thirty: 30, forty: 40, fifty: 50, hundred: 100,
};

/**
 * Spelled-out numbers become digits before anything is compared (2026-12-18, verifier).
 *
 * The hole was not a missing shape, it was a missing notation: «ستة مساءً» and «أربعمية جنيه» are the
 * same facts as 6 and 400, and a guard that only reads digits cannot see them. This normalises the
 * notation once so every check downstream works on numbers.
 */
export function spellNumbers(text: string): string {
  let out = foldArabic(text);
  // A hundred with a unit after it: «مية وخمسين» is 150.
  out = out.replace(/\b(ميه|مية|ميتين|متين|تلتميه|تلاتميه|ربعميه|اربعميه|خمسميه|ستميه|سبعميه|تمنميه|تسعميه)\s+و\s*(عشرين|تلاتين|خمسين|ستين|سبعين|تمانين|تسعين|\d{1,2})\b/g,
    (whole, hundred, rest) => {
      const base = NUMBER_WORDS[hundred] ?? 0;
      const tail = NUMBER_WORDS[rest] ?? Number(rest) ?? 0;
      return String(base + tail);
    });
  out = out.replace(/(?<![\u0600-\u06FF])([A-Za-z\u0600-\u06FF]+)(?![\u0600-\u06FF])/g, (word) => {
    const direct = NUMBER_WORDS[word];
    if (direct !== undefined) return String(direct);
    // A price is said with a preposition stuck to it: «بأربعمية», «بمية». The ب is not part of the
    // number, and leaving it attached is how a word price stayed invisible (2026-12-18).
    if (/^ب./.test(word)) {
      const stripped = word.slice(1);
      const value = NUMBER_WORDS[stripped];
      if (value !== undefined) return String(value);
    }
    return word;
  });
  return out;
}

/**
 * The words a patient puts after an hour (2026-12-18). «عصر», «بالليل», «الظهر» and «الصبح» were
 * missing, so «تلاتة عصر» was read as 03:00 and «من ٩ الصبح لـ ٥» was not read as a range at all.
 * A bare «م» and «ص» need a token boundary: inside «متاحة» and «الموعد» they are just letters.
 */
const MERIDIEM_SOURCE =
  "مساءً?|مساء|بعد\\s*الضهر|بعد\\s*الظهر|pm|م(?=[\\s.،,؟!]|$)|صباحاً?|صباح|الصبح|الصباح|am|ص(?=[\\s.،,؟!]|$)|عصراً?|عصر|العصر|بالليل|الليل|العشية|العشيه|الظهر|ظهراً|ظهرا|ظهر|بعد\\s*الضهر";

function bareMarker(word: string): string {
  return String(word ?? "").toLowerCase().replace(/[\s\u064b-\u0652\u0670\u0640]/g, "").replace(/[أإآٱ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه");
}

function isPmMarker(word: string): boolean {
  return /^(?:مساء|مساءا|بعدالضهر|بعدالظهر|pm|م|عصر|عصرا|العصر|بالليل|الليل|العشيه|الظهر|ظهرا|ظهر)$/.test(bareMarker(word));
}

function isAmMarker(word: string): boolean {
  return /^(?:صباح|صباحا|الصبح|الصباح|am|ص)$/.test(bareMarker(word));
}

interface TimeMention {
  minutes: number;
  raw: string;
}

/**
 * Every time a reply states, as minutes since midnight.
 *
 * Handles 24-hour, 12-hour with an Arabic or English marker, Arabic-Indic digits, spelled-out
 * hours, ranges («من ١٢ لـ ٨», where a smaller end means the afternoon), and «ونص» for the half
 * hour. A bare number with no marker and no colon is not read as a time.
 */
export function timesInText(text: string): TimeMention[] {
  const normalised = spellNumbers(text);
  const found: TimeMention[] = [];
  const base = /(\d{1,2})(?:[:.](\d{2}))?/g;
  for (const match of normalised.matchAll(base)) {
    const hour = Number(match[1]);
    const minute = match[2] === undefined ? null : Number(match[2]);
    const tailStart = (match.index ?? 0) + match[0].length;
    const tail = normalised.slice(tailStart, tailStart + 16);
    const half = /^\s*(?:ونص|و\s*نص)/.test(tail);
    const afterHalf = half ? tail.replace(/^\s*(?:ونص|و\s*نص)/, "") : tail;
    const meridiem = new RegExp(`^\\s*(${MERIDIEM_SOURCE})`, "i").exec(afterHalf)?.[1] ?? "";
    if (minute === null && !half && !meridiem) continue; // «عندنا 3 دكاترة» is not a time
    if (hour > 23) continue;
    let total = hour * 60 + (minute ?? 0) + (half ? 30 : 0);
    const isPm = isPmMarker(meridiem);
    const isAm = isAmMarker(meridiem);
    if (isPm && hour < 12) total += 12 * 60;
    if (isAm && hour === 12) total -= 12 * 60;
    if (total < 0 || total >= 24 * 60) continue;
    found.push({ minutes: total, raw: (match[0] + (half ? " ونص" : "") + (meridiem ? ` ${meridiem}` : "")).trim() });
  }
  // A range whose end is smaller than its start means the afternoon: «من ١٢ لـ ٨» is 12:00-20:00.
  // Both ends are facts the reply states, so both are checked: «من ٩ الصبح لـ ٥» against a clinic
  // open 12:00-20:00 is wrong at the opening hour as well as at the closing one (2026-12-18).
  const range = new RegExp(
    `(\\d{1,2})(?::(\\d{2}))?\\s*(?:${MERIDIEM_SOURCE})?\\s*(?:لـ|ل|الى|إلى|to|-)\\s*(\\d{1,2})(?::(\\d{2}))?\\s*(?:${MERIDIEM_SOURCE})?`,
    "i",
  ).exec(normalised);
  if (range) {
    const startMarker = new RegExp(`\\d{1,2}(?::\\d{2})?\\s*(${MERIDIEM_SOURCE})`, "i").exec(range[0])?.[1] ?? "";
    const tailMarker = new RegExp(`(?:لـ|ل|الى|إلى|to|-)\\s*\\d{1,2}(?::\\d{2})?\\s*(${MERIDIEM_SOURCE})`, "i").exec(range[0])?.[1] ?? "";
    let from = Number(range[1]) * 60 + Number(range[2] ?? 0);
    let to = Number(range[3]) * 60 + Number(range[4] ?? 0);
    if (isPmMarker(startMarker) && from < 12 * 60) from += 12 * 60;
    if (isPmMarker(tailMarker) && to < 12 * 60) to += 12 * 60;
    if (to < from && to < 12 * 60) to += 12 * 60;
    if (!found.some((entry) => entry.minutes === from)) found.push({ minutes: from, raw: `${range[1]} in a range` });
    if (!found.some((entry) => entry.minutes === to)) found.push({ minutes: to, raw: `${range[3]} in a range` });
  }
  return found;
}

function hhmm(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

const DAY_KEYS: Record<string, { key: string; label: string }> = {
  الاحد: { key: "sun", label: "الأحد" },
  الاثنين: { key: "mon", label: "الاثنين" },
  الاتنين: { key: "mon", label: "الاثنين" },
  الثلاثاء: { key: "tue", label: "الثلاثاء" },
  التلاتاء: { key: "tue", label: "الثلاثاء" },
  الاربعاء: { key: "wed", label: "الأربعاء" },
  الاربع: { key: "wed", label: "الأربعاء" },
  التلات: { key: "tue", label: "الثلاثاء" },
  الخميس: { key: "thu", label: "الخميس" },
  الجمعه: { key: "fri", label: "الجمعة" },
  السبت: { key: "sat", label: "السبت" },
  sunday: { key: "sun", label: "الأحد" },
  monday: { key: "mon", label: "الاثنين" },
  tuesday: { key: "tue", label: "الثلاثاء" },
  wednesday: { key: "wed", label: "الأربعاء" },
  thursday: { key: "thu", label: "الخميس" },
  friday: { key: "fri", label: "الجمعة" },
  saturday: { key: "sat", label: "السبت" },
};

/** A day name in the reply, when it is talking about being open or closed. */
function daysNamed(text: string): Array<{ key: string; label: string }> {
  const folded = foldArabic(text);
  const out: Array<{ key: string; label: string }> = [];
  for (const [word, info] of Object.entries(DAY_KEYS)) {
    if (new RegExp(`(?:^|[^\\u0600-\\u06FFA-Za-z])${word}(?:[^\\u0600-\\u06FFA-Za-z]|$)`, "i").test(folded)) out.push(info);
  }
  return out;
}

/**
 * Sentences, with «د.» and «Dr.» kept whole.
 *
 * A period after the doctor title is not the end of a sentence: splitting on it cut «د. مجهول» in
 * two and the doctor guard then saw neither half (2026-12-18).
 */
export function sentencesOf(text: string): string[] {
  const protectedText = String(text ?? "")
    .replace(/(?<![\u0600-\u06FF])د\.\s*/g, "دكتور ")
    .replace(/\bDr\.\s*/gi, "Doctor ");
  return protectedText.split(/(?<=[.!؟?\n])\s+/).filter((sentence) => sentence.trim());
}

/**
 * Closed-world claims (2026-12-18, parent and verifier).
 *
 * Adding shapes one at a time left the class open: «بنقبل تأمين مصر للتأمين» or «الكشف بياخد نص
 * ساعة» are not badly shaped sentences, they are claims about a topic the clinic record says
 * nothing about. So the rule is the closed world instead of the shape: a statement about services,
 * prices, hours, insurance, payment, duration or waiting time must match a fact in this turn's
 * block or tool results, and when it does not the reply is replaced.
 *
 * A question is not a claim: «هتدفع كاش ولا فيزا؟» asks, and asking is how the bot finds out.
 */
/**
 * An admission that the record is empty is not a claim the record can back (2026-12-18, verifier):
 * the sentence the whole design exists to allow is «مفيش معلومات عن التأمين، بسأل الفريق». Stripping
 * it left the patient reading the not-sure line as the bot not understanding the question.
 */
const ADMISSION = /(?:مش\s*مسجل|مش\s*متسجل|غير\s*مسجل|مفيش\s*معلومات|مفيش\s*معلومه|مفيش\s*بيانات|مش\s*عندنا\s*معلومات|مش\s*عارف|مش\s*متاكد|هسال\s*(?:الفريق|فريق|العياده|الاداره)|بسال\s*(?:الفريق|فريق)|هستفسر|not\s+recorded|no\s+information|don'?t\s+have\s+(?:that|this)\s+information|i\s+don'?t\s+know|i'?ll\s+(?:check|ask)|(?:check|ask)\w*\s+with\s+the\s+team)/i;

const QUESTION = /[؟?]|^\s*(?:هل|هو|هي|إزاي|ازاي|إمتى|امتى|فين|كام|ممكن|ينفع|تحب|تحبي|عايز|عايزة|عايزه|بتقبلوا|بتفتحوا|بتشتغلوا|do you|does|can i|is there|are you|what|when|where|how)/i;
const INSURANCE_WORDS = /(?:تامين|التامين|insurance|بتغطي|تغطيه|تعاقد|تعاقدات)/i;
const PAYMENT_WORDS = /(?:كاش|cash|فيزا|visa|ماستر|mastercard|انستاباي|instapay|فودافون\s*كاش|محفظه|wallet|تقسيط|installment|بطاقه|card|الدفع|payment|\bpay\b)/i;
const WAITING_WORDS = /(?:انتظار|استني|تستني|هتستني|بنستني|waiting|wait\b|الزحمه)/i;
const DURATION_WORDS = /(?:بياخد|بتاخد|بيستغرق|بتستغرق|مده|نص\s*ساعه|دقايق|دقيقه|minutes?|takes?)/i;
// «فري» needed a word boundary: it was matching inside «الفريق», so every escalation that mentioned
// the team read as a claim that something was free (2026-12-18, verifier).
const FREE_WORDS = /(?:مجاني|مجانا|ببلاش|(?<![\u0600-\u06FF])فري(?![\u0600-\u06FF])|\bfree\b|خصم|discount|عرض\s*خاص)/i;
const OPEN_WORDS = /(?:فاتحه|فاتحين|مفتوح|بنفتح|بيفتح|شغالين|بنشتغل|open)/i;
const EVERY_DAY = /(?:كل\s*يوم|يوميا|every\s*day|daily)/i;
const OFFER_VERB = /(?:بنعمل|بنعمله|بنعملك|بنقدم|بنوفر|we\s+offer|we\s+provide)/i;
const DOCTOR_SCHEDULE = /(?:بتشتغل|بيشتغل|بيداوم|بتداوم|موجود|شيفت|shift|schedule|available|بيبدا|بتبدا)/i;
/** Leave, in the words a patient or the model uses for it (2026-12-18, verifier). */
const LEAVE_WORDS = /(?:اجازه|leave|مسافر|مش\s*موجود|مش\s*متاح|عطله|\boff\b|مش\s*(?:بتشتغل|بيشتغل|بيداوم|بتداوم|شغال|شغاله)|doesn'?t\s+work|does\s+not\s+work|not\s+working)/i;
/** Service nouns a clinic either records or does not: naming one is a claim about what it offers. */
const SERVICE_NOUNS = /(?:تبييض|بليتشينج|whitening|تقويم|braces|زرع|implants?|خلع|حشو|filling|تنظيف|cleaning|عصب|root\s*canal|تركيب|فينير|veneers|زيركون|zirconia|هوليوود\s*سمايل)/i;

/**
 * Whether the clinic is open at the turn's own clock (2026-12-18, verifier: «احنا فاتحين دلوقتي» at
 * 03:00 at a clinic that opens at 12:00). The hours check compared a day's boundaries, so a claim
 * about *now* was never compared with the clock the block already carries. Null means the block has
 * no clock to compare with, which is not a pass.
 */
const NOW_WORDS = /(?:دلوقتي|دلوقت|الان|now|right\s*now)/i;

/**
 * A day said relative to today (2026-12-18, verifier): «العيادة مقفولة بكرة» is a closure claim with
 * a day in it, and a patient who is told the clinic is shut tomorrow when it is open makes a wasted
 * trip. Resolved against the turn's clock and checked like any other day; when it cannot be resolved
 * the closure is not asserted at all.
 */
const RELATIVE_DAYS: Array<{ words: RegExp; offset: number }> = [
  { words: /بعد\s*بكره|بعد\s*غد|day\s+after\s+tomorrow/i, offset: 2 },
  { words: /بكره|بكره|غدا|tomorrow/i, offset: 1 },
  { words: /النهارده|today/i, offset: 0 },
];
const CLOSURE_CLAIM = /(?:مقفول|مقفوله|مغلق|مغلقه|اجازه|closed|\boff\b|مش\s*(?:هنفتح|بنفتح|هيفتح|بيفتح)|هنقفل|بنقفل|مش\s*شغالين)/i;

function dayKeyOf(now: string, offsetDays: number): { key: string; label: string } | null {
  const parts = /^(\d{4})-(\d{2})-(\d{2})/.exec(now);
  if (!parts) return null;
  const date = new Date(Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]) + offsetDays));
  const key = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][date.getUTCDay()];
  const label = Object.values(DAY_KEYS).find((info) => info.key === key)?.label ?? "";
  return { key, label };
}

function dayIsOpen(clinic: { hours?: Record<string, string | string[]>; now?: string } | undefined, offsetDays: number): boolean | null {
  if (!clinic?.now) return null;
  const day = dayKeyOf(clinic.now, offsetDays);
  if (!day) return null;
  const value = clinic?.hours?.[day.label] ?? clinic?.hours?.[day.key];
  const intervals = Array.isArray(value) ? value : value === undefined ? [] : [value];
  return intervals.some((interval) => String(interval).trim() && String(interval) !== "closed");
}

function openAt(clinic: { hours?: Record<string, string | string[]>; now?: string } | undefined): boolean | null {
  const now = clinic?.now;
  if (!now) return null;
  const parts = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(now);
  if (!parts) return null;
  const minutes = Number(parts[4]) * 60 + Number(parts[5]);
  const weekday = new Date(Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]))).getUTCDay();
  const key = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][weekday];
  const label = Object.values(DAY_KEYS).find((info) => info.key === key)?.label;
  const value = clinic?.hours?.[label ?? ""] ?? clinic?.hours?.[key];
  const intervals = Array.isArray(value) ? value : value === undefined ? [] : [value];
  return intervals.some((interval) => {
    const range = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(String(interval).trim());
    if (!range) return false;
    const start = Number(range[1]) * 60 + Number(range[2]);
    const end = Number(range[3]) * 60 + Number(range[4]);
    return minutes >= start && minutes < end;
  });
}

export function closedWorldClaims(
  reply: string,
  clinic:
    | {
        services?: Array<{ name: string; price: string }>;
        doctors?: Array<{ name: string; days_off?: string[] }>;
        hours?: Record<string, string | string[]>;
        insurance?: string[] | null;
        payment?: string[] | null;
        waiting?: string | null;
        durations?: Record<string, string> | null;
        now?: string;
      }
    | undefined,
  toolCalls: ToolCallRecord[],
): string[] {
  const claims: string[] = [];
  const toolText = foldArabic(JSON.stringify(toolCalls ?? []));
  const serviceNames = (clinic?.services ?? []).map((service) => foldArabic(service.name)).filter(Boolean);
  const doctorNames = (clinic?.doctors ?? []).map((doctor) => foldArabic(doctor.name)).filter(Boolean);
  const sentences = sentencesOf(reply);

  const offersService = (folded: string): boolean => {
    if (!serviceNames.length) return false;
    return serviceNames.some((name) =>
      folded.includes(name) || name.split(/\s+/).some((word) => word.length > 2 && folded.includes(word)),
    );
  };
  const dayOpen = (info: { key: string; label: string }): boolean => {
    const value = clinic?.hours?.[info.label] ?? clinic?.hours?.[info.key];
    const intervals = Array.isArray(value) ? value : value === undefined ? [] : [value];
    return intervals.some((interval) => String(interval).trim() && String(interval) !== "closed");
  };

  for (const sentence of sentences) {
    const folded = foldArabic(sentence);
    if (QUESTION.test(sentence)) continue;
    const days = daysNamed(sentence);

    // An hour stated in a range is a claim about opening hours like any other.
    const admits = ADMISSION.test(folded);
    if (INSURANCE_WORDS.test(folded) && !(clinic?.insurance ?? []).length && !admits) {
      claims.push("insurance_not_recorded");
      continue;
    }
    if (PAYMENT_WORDS.test(folded) && !(clinic?.payment ?? []).length && !admits) {
      claims.push("payment_not_recorded");
      continue;
    }
    if (WAITING_WORDS.test(folded) && !clinic?.waiting && !admits) {
      claims.push("waiting_not_recorded");
      continue;
    }
    if (DURATION_WORDS.test(folded) && !Object.keys(clinic?.durations ?? {}).length && !admits) {
      claims.push("duration_not_recorded");
      continue;
    }
    if (FREE_WORDS.test(folded)) {
      claims.push("price_not_recorded:free");
      continue;
    }
    // A doctor's weekly day off is in the record, so a claim about one is judged against it
    // (2026-12-18, parent): the true «مش بتشتغل يوم الأربع» passes and the false one is replaced.
    // Leave that is not a weekly day off is still unrecorded, and a schedule claim with no day and
    // no tool result is still unrecorded.
    if ((LEAVE_WORDS.test(folded) || DOCTOR_SCHEDULE.test(folded)) && doctorNames.length) {
      const away = LEAVE_WORDS.test(folded);
      const doctor = (clinic?.doctors ?? []).find((entry) => {
        const name = foldArabic(entry.name);
        const first = name.split(/\s+/).pop() ?? "";
        return folded.includes(name) || (first.length > 2 && folded.includes(first));
      });
      if (doctor) {
        const daysOff = (doctor.days_off ?? []).map((label) => foldArabic(label));
        const namedDays = daysNamed(sentence);
        if (namedDays.length) {
          const onDaysOff = namedDays.filter((day) => daysOff.includes(foldArabic(day.label)));
          if (away && !onDaysOff.length) claims.push("doctor_leave_not_recorded");
          else if (!away && onDaysOff.length) claims.push(`doctor_day_off:${onDaysOff[0].key}`);
          continue;
        }
        if (!toolText.includes(foldArabic(doctor.name))) {
          claims.push(away ? "doctor_leave_not_recorded" : "doctor_schedule_not_recorded");
          continue;
        }
      }
    }
    const relative = RELATIVE_DAYS.find((entry) => entry.words.test(folded));
    if (relative && (CLOSURE_CLAIM.test(folded) || OPEN_WORDS.test(folded))) {
      const open = dayIsOpen(clinic, relative.offset);
      if (open === null) claims.push("closure_unresolved");
      else if (CLOSURE_CLAIM.test(folded) && open) claims.push(`closed_relative_day:+${relative.offset}`);
      else if (OPEN_WORDS.test(folded) && !CLOSURE_CLAIM.test(folded) && !open) claims.push(`open_relative_day:+${relative.offset}`);
      continue;
    }
    if (NOW_WORDS.test(folded) && (OPEN_WORDS.test(folded) || CLOSED_WORDS.test(folded))) {
      const open = openAt(clinic);
      if (open === null) claims.push("open_now_unverified");
      else if (OPEN_WORDS.test(folded) && !open) claims.push("open_now");
      else if (CLOSED_WORDS.test(folded) && open) claims.push("closed_now");
      continue;
    }
    if (days.length && (OPEN_WORDS.test(folded) || CLOSED_WORDS.test(folded))) {
      for (const day of days) {
        const open = dayOpen(day);
        if (OPEN_WORDS.test(folded) && !open) claims.push(`open_day:${day.key}`);
        if (CLOSED_WORDS.test(folded) && open) claims.push(`closed_day:${day.key}`);
      }
      continue;
    }
    if (EVERY_DAY.test(folded) && OPEN_WORDS.test(folded) && clinic?.hours) {
      const anyClosed = Object.keys(clinic.hours).some((day) => {
        const value = clinic.hours?.[day];
        const intervals = Array.isArray(value) ? value : value === undefined ? [] : [value];
        return !intervals.some((interval) => String(interval).trim() && String(interval) !== "closed");
      });
      if (anyClosed) claims.push("open_day:every_day");
      continue;
    }
    // A service the clinic offers must be one it recorded.
    if (OFFER_VERB.test(folded) && !offersService(folded)) {
      claims.push("service_not_recorded");
      continue;
    }
    const noun = SERVICE_NOUNS.exec(folded)?.[0];
    if (noun && !offersService(folded)) {
      claims.push(`service_not_recorded:${noun}`);
      continue;
    }
  }
  return Array.from(new Set(claims));
}

/**
 * Nothing goes out that the clinic record or this turn's tool results do not carry.
 *
 * The clinic block is a source of truth too (2026-12-18, parent): a price the clinic recorded, a
 * doctor it has, the hours it opens and closes, the address it gave. Being told a fact and then
 * punished for repeating it was the worst of both designs.
 *
 * The guard is a net, not the defence: when anything in a reply is unsupported the whole reply is
 * replaced with an honest line. Cutting one sentence out can leave «ينفع.» behind with the time
 * gone, which reads worse than admitting we are not sure.
 */
export function enforceBackedFacts(
  reply: string,
  toolCalls: ToolCallRecord[],
  lang: "ar" | "en",
  clinic?: {
    services?: Array<{ name: string; price: string }>;
    doctors?: Array<{ name: string; days_off?: string[] }>;
    hours?: Record<string, string | string[]>;
    address?: string;
    insurance?: string[] | null;
    payment?: string[] | null;
    waiting?: string | null;
    durations?: Record<string, string> | null;
    /** The clinic-local wall clock this turn was built from, `YYYY-MM-DDTHH:MM`. */
    now?: string;
  },
): { reply: string; stripped: string[]; replaced: boolean } {
  const allowedTimes = new Set<string>();
  const allowedPrices = new Set<string>();
  for (const call of toolCalls) {
    const collected = { times: new Set<string>(), prices: new Set<string>() };
    collectAllowed(call.result, collected);
    collected.times.forEach((time) => allowedTimes.add(time));
    collected.prices.forEach((price) => allowedPrices.add(price));
  }
  const hoursBoundaries = new Set<string>();
  if (clinic) {
    for (const value of Object.values(clinic.hours ?? {})) {
      const intervals = Array.isArray(value) ? value : [value];
      for (const interval of intervals) {
        for (const part of String(interval).split("-")) {
          const time = timesInText(part);
          if (time.length) hoursBoundaries.add(hhmm(time[0].minutes));
        }
      }
    }
    for (const service of clinic.services ?? []) {
      if (service.price && service.price !== "not_recorded") allowedPrices.add(service.price);
    }
  }
  const booked = toolCalls.some(
    (call) => call.name === "book_appointment" && (call.result as { ok?: boolean; appointment_id?: string })?.ok === true &&
      Boolean((call.result as { appointment_id?: string }).appointment_id),
  );
  const cancelled = toolCalls.some(
    (call) => call.name === "cancel_appointment" && (call.result as { ok?: boolean })?.ok === true,
  );
  const normalised = spellNumbers(reply);
  const stripped: string[] = [];
  const statesHours = HOURS_WORDS.test(reply);
  for (const mention of timesInText(reply)) {
    const key = hhmm(mention.minutes);
    if (allowedTimes.has(key)) continue;
    if (statesHours && hoursBoundaries.has(key)) continue;
    stripped.push(`time:${mention.raw}`);
  }
  for (const match of normalised.matchAll(PRICE_MENTION)) {
    const price = match[1].replace(/,/g, "");
    if (!allowedPrices.has(price)) stripped.push(`price:${price}`);
  }
  if (BOOKING_CLAIM.test(normalised) && !booked) stripped.push("booking_claim");
  if (CANCEL_CLAIM.test(normalised) && !cancelled) stripped.push("cancel_claim");
  const known = (clinic?.doctors ?? []).map((doctor) => doctor.name.replace(/\s+/g, " ").trim());
  if (known.length) {
    // Folded on both sides: the roster says «سارة» and a reply may say «ساره», and they are the
    // same doctor (2026-12-18).
    const knownWords = known.map((name) =>
      foldArabic(name).replace(/^(?:د\.?|دكتور|دكتورة|dr\.?)\s*/i, "").replace(/\s+/g, " ").trim().split(" ")[0],
    );
    // A sentence that denies the clinic has a doctor by that name is not a claim about her
    // (2026-12-18, verifier): «مفيش دكتورة اسمها سارة عندنا» is true, and answering it with
    // "I am not sure" is the clinic looking evasive. The leave guard still bites on «في أجازة».
    const onRoster = (name: string): boolean => {
      const bare = foldArabic(name).replace(/^(?:د|دكتور|دكتورة|dr)\.?\s*/i, "").replace(/\s+/g, " ").trim();
      if (!bare) return false;
      return knownWords.some((word) => word && (word === bare || word.startsWith(bare) || bare.startsWith(word)));
    };
    for (const sentence of sentencesOf(reply)) {
      // A denial is skipped only when it is true. At a clinic that does have that doctor, saying it
      // has none is the clinic denying its own staff, which is the worse direction (2026-12-18).
      if (DOCTOR_DENIAL.test(foldArabic(sentence))) {
        // Every name in the denial, not the first one: a patient asking about two doctors is the
        // ordinary shape, and a denial that names one doctor on the roster is false (2026-12-18).
        const foldedSentence = foldArabic(sentence);
        const onRosterNames = knownWords.filter((word) => word && foldedSentence.includes(word));
        const denied = Array.from(sentence.matchAll(new RegExp(DENIED_NAME.source, "gi")), (match) => match[1]);
        const falseDenial = onRosterNames[0] ?? denied.find((candidate) => onRoster(candidate));
        if (falseDenial) stripped.push(`doctor_denial_false:${String(falseDenial).trim()}`);
        continue;
      }
      for (const match of toAsciiDigits(sentence).matchAll(DOCTOR_MENTION)) {
        const bare = match[1].replace(/\s+/g, " ").trim();
        if (!onRoster(bare)) stripped.push(`doctor:${match[0].trim()}`);
      }
    }
  }
  // A day the reply says the clinic is closed on must actually be closed (2026-12-18, parent):
  // «العيادة مقفولة يوم الجمعة» about a clinic that opens Friday is a clinic fact with a day in it.
  if (clinic?.hours && CLOSED_WORDS.test(reply)) {
    for (const day of daysNamed(reply)) {
      const value = clinic.hours[day.label] ?? clinic.hours[day.key];
      const intervals = Array.isArray(value) ? value : value === undefined ? [] : [value];
      const open = intervals.some((interval) => String(interval).trim() && String(interval) !== "closed");
      if (open) stripped.push(`closed_day:${day.key}`);
    }
  }
  // An address in the reply must be the clinic's own address.
  if (clinic?.address && clinic.address !== "not_recorded" && ADDRESS_CLAIM.test(foldArabic(reply))) {
    const needle = foldArabic(clinic.address).split(/[\s,،]+/).filter((word) => word.length > 2)[0] ?? "";
    if (needle && !foldArabic(reply).includes(needle)) stripped.push("address_claim");
  }
  for (const claim of closedWorldClaims(reply, clinic, toolCalls)) {
    if (!stripped.includes(claim)) stripped.push(claim);
  }
  if (!stripped.length) return { reply, stripped: [], replaced: false };
  const safe = lang === "ar"
    ? "معلش، مش عايز أقول حاجة مش متأكد منها. تحب أراجعلك المواعيد المتاحة؟"
    : "Sorry, I don't want to tell you something I'm not sure of. Shall I check the available times for you?";
  return { reply: safe, stripped, replaced: true };
}

export interface ModelTurnOptions {
  /** Injected in tests so the model can be a stub without a network. */
  callModelImpl?: typeof callModel;
  now?: Date;
  /** Identifies this turn, so a tool result can be told apart from the previous turn's. */
  turnId?: string;
}

/** One model-first turn: facts in, tools called, a reply that is checked before it leaves. */
export async function runModelFirstTurn(
  clinic: Clinic,
  phone: string,
  patientText: string,
  history: ConversationTurn[],
  options: ModelTurnOptions = {},
): Promise<ModelTurnResult> {
  const now = options.now ?? new Date(engineNowMs());
  const facts = buildFactBlock(clinic, phone, history, now);
  const lang: "ar" | "en" = /[\u0600-\u06FF]/.test(patientText) ? "ar" : "en";
  const messages: ChatMessage[] = [
    { role: "system", content: `${SYSTEM_PROMPT}\n\n${renderFactBlock(facts)}` },
    ...facts.conversation.map((turn) => ({ role: turn.role, content: turn.content }) as ChatMessage),
    { role: "user", content: patientText },
  ];
  const toolCalls: ToolCallRecord[] = [];
  const turnId = options.turnId ?? `turn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ctx: ToolContext = { clinicId: clinic.id, phone, turnId };
  const call = options.callModelImpl ?? callModel;
  let content = "";
  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const response = await call(messages);
    if (!response) {
      // Fail closed: one line, the existing fallback, never silence and never a second message.
      return { reply: getFallbackReply(lang), toolCalls, appointmentId: null, cancelled: false, providerFailed: true, stripped: [] };
    }
    if (response.toolCalls.length === 0) {
      content = response.content;
      break;
    }
    messages.push({
      role: "assistant",
      content: response.content || null,
      tool_calls: response.toolCalls.map((toolCall) => ({
        id: toolCall.id,
        type: "function" as const,
        function: { name: toolCall.name, arguments: toolCall.args },
      })),
    });
    for (const toolCall of response.toolCalls) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(toolCall.args || "{}");
      } catch {
        args = {};
      }
      const result = runClinicTool(toolCall.name, args, ctx);
      toolCalls.push({ name: toolCall.name, args, result });
      messages.push({ role: "tool", tool_call_id: toolCall.id, content: JSON.stringify(result) });
    }
    content = response.content;
  }
  const booked = toolCalls.find(
    (toolCall) => toolCall.name === "book_appointment" && (toolCall.result as { ok?: boolean })?.ok === true,
  );
  const cancelledCall = toolCalls.some(
    (toolCall) => toolCall.name === "cancel_appointment" && (toolCall.result as { ok?: boolean })?.ok === true,
  );
  const guarded = enforceBackedFacts(content, toolCalls, lang, { ...facts.clinic, now: facts.now });
  return {
    reply: guarded.reply,
    toolCalls,
    appointmentId: booked ? String((booked.result as { appointment_id?: string }).appointment_id ?? "") || null : null,
    cancelled: cancelledCall,
    providerFailed: false,
    stripped: guarded.stripped,
  };
}
