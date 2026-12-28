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
import { isBookingConversationNotName, nameFromBookingSentence, isNameConfirmation, isValidPatientName } from "./nameValidator.js";
import { dayPlan, listAvailableSlots, nowNaiveInZone, resolveDoctorName } from "./booking.js";
import { getActiveAppointmentByPhone } from "./db/appointment.js";
import { aheadOf, estimateClock, issueTicket, queueNow, queueOpenNow, ticketForPhone } from "./queue.js";
import { isCancelIntent, isRescheduleIntent, parseTargetDate, requestedPeriod } from "./flows.js";
import { dateLabel } from "./dateLabel.js";
import { getFallbackReply, resolveModelTurnProvider } from "./llm.js";
import { logger } from "./logging.js";
import { CLINIC_TOOLS, checkAvailability, checkTime, runClinicTool } from "./modelTools.js";
import { buildFactBlock, renderFactBlock } from "./factLayer.js";
import { engineNowMs } from "@ai-front-desk/contracts";
export function readPendingModelBooking(value) {
    if (!value || typeof value !== "object")
        return null;
    const item = value;
    if (!item.phase || !["name", "name_confirmation", "slot_confirmation", "replace_or_second"].includes(item.phase))
        return null;
    if (typeof item.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(item.day) ||
        typeof item.time !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(item.time) ||
        (item.doctor !== null && typeof item.doctor !== "string") || typeof item.since !== "number" || !Number.isFinite(item.since))
        return null;
    if (item.phase === "name" ? item.name !== null : !isValidPatientName(item.name))
        return null;
    if (item.phase === "replace_or_second" && typeof item.existingStart !== "string")
        return null;
    if (item.source !== undefined && item.source !== "engine_offer")
        return null;
    if (item.rescheduleOf !== undefined && (typeof item.rescheduleOf !== "string" || !item.rescheduleOf))
        return null;
    if (item.originalStart !== undefined && typeof item.originalStart !== "string")
        return null;
    return item;
}
export function readModelSlotOffer(value) {
    if (!value || typeof value !== "object")
        return null;
    const offer = value;
    if (typeof offer.since !== "number" || !Number.isFinite(offer.since) || !Array.isArray(offer.slots) || !offer.slots.length)
        return null;
    const slots = offer.slots.filter((slot) => slot && readPendingModelBooking({ ...slot, phase: "name", name: null, since: offer.since }));
    if (slots.length !== offer.slots.length)
        return null;
    return { slots, since: offer.since, ...(isValidPatientName(offer.candidateName) ? { candidateName: offer.candidateName } : {}) };
}
const MAX_TOOL_ROUNDS = 4;
const SYSTEM_PROMPT = [
    "You are the front desk of a clinic, answering patients on WhatsApp in their own language.",
    "Arabic patients get Arabic, English patients get English, and you match the register they use.",
    "",
    "THE FACTS: everything you may say about this clinic is in the block below or comes back from a tool call.",
    "- A field marked not_recorded was never written down. Say you do not know, and call escalate_to_staff so the team answers.",
    "- Never state a time, a price, a doctor's name or a booking that did not come from a tool result in this turn.",
    "- Never quote or confirm a price. The engine handles price answers from the clinic catalog.",
    "- not available (busy or closed) and not recorded (nobody wrote it down) are different answers. Treat them differently.",
    "- For a service listed without a price, say its price is not on file. For a service absent from the list, say it is not on the clinic's list and name the listed options. Never quote a price for a service absent from the list.",
    "",
    "BOOKINGS: you cannot write one yourself. To book, call book_appointment and only tell the patient they are booked once it returns ok with an appointment_id. To cancel or move one, call the tool. If a tool fails, say what actually happened.",
    "",
    "STYLE: short, warm, concrete. Answer the question that was asked before anything else. One question at a time when you need something. Never invent, never pad, never ask for information you already have.",
].join("\n");
async function callModel(messages) {
    const target = resolveModelTurnProvider();
    if (!target.ok) {
        logger.error({ provider: target.provider, reason: target.reason }, "model-first provider configuration is invalid; no request made");
        return null;
    }
    const { url, key, model, provider } = target;
    // One retry on a 5xx (2026-12-25, parent: a Gemini 503 reached a patient as the glitch line twice in
    // eight calls). The request is retried once, after a short pause, before the turn gives up - and the
    // turn's own fallback line is the friendly one, never a system error.
    const attempt = async () => {
        try {
            return await fetch(url, {
                method: "POST",
                redirect: "error",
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
        }
        catch {
            logger.warn({ provider }, "model-first provider request failed");
            return null;
        }
    };
    let response = await attempt();
    if (response && response.status >= 500) {
        logger.info({ provider, status: response.status }, "model-first provider returned a server error; retrying once");
        await new Promise((resolve) => setTimeout(resolve, 400));
        response = await attempt();
    }
    if (!response)
        return null;
    if (!response.ok) {
        logger.warn({ provider, status: response.status }, "model-first provider returned an error");
        return null;
    }
    let payload;
    try {
        payload = await response.json();
    }
    catch {
        return null;
    }
    const message = payload?.choices?.[0]?.message;
    if (!message)
        return null;
    const toolCalls = Array.isArray(message.tool_calls)
        ? message.tool_calls
            .filter((call) => call?.function?.name)
            .map((call) => ({
            id: String(call.id ?? ""),
            name: String(call.function.name),
            args: String(call.function.arguments ?? "{}"),
            extra_content: call.extra_content,
        }))
        : [];
    const content = typeof message.content === "string" ? message.content : "";
    if (!content.trim() && toolCalls.length === 0)
        return null;
    return { content, toolCalls };
}
function collectAllowed(result, into) {
    const walk = (value) => {
        if (value === null || value === undefined)
            return;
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
            for (const [key, inner] of Object.entries(value)) {
                if (/price|amount/i.test(key) && (typeof inner === "string" || typeof inner === "number")) {
                    into.prices.add(String(inner));
                }
                walk(inner);
            }
        }
    };
    walk(result);
}
const BOOKING_CLAIM = /(?:تم\s+(?:حجز|تأكيد|تثبيت|عمل)\s*(?:الموعد|الحجز|حجزك|موعدك)?|حجزتلك|حجزت\s+لك|اتحجز|عملتلك\s+(?:الحجز|حجز|موعد)|حجزك\s+(?:جاهز|اتأكد|تم)|your\s+(?:booking|appointment)\s+(?:is|has been)?\s*(?:confirmed|booked|ready)|I(?:'ve| have)?\s+(?:booked|made)\s+(?:you\s+)?(?:a\s+)?(?:booking|appointment|reservation))/i;
const CANCEL_CLAIM = /(?:تم\s+إلغاء|اتلغى|لغيت\s+الحجز|إلغاء\s+الموعد|your\s+appointment\s+(?:is|has been)\s+cancelled|I(?:'ve| have)?\s+cancelled)/i;
const PRICE_MENTION = /(?<![\p{L}\p{N}])([0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?)\s*(جنيه(?:ات)?|ج\.م|EGP|E£|LE|pounds?|USD)(?![\p{L}\p{M}])/giu;
const HOURS_WORDS = /(?:فاتحة|فاتحين|مقفولة|مقفول|مغلق|بنفتح|بنقفل|بيفتح|مواعيد العمل|ساعات العمل|opening hours|working hours|\bopen\b|\bclosed\b)/i;
const CLOSED_WORDS = /(?:مقفول|مقفولة|مغلق|مغلقة|إجازة|اجازة|closed|off)/i;
const ADDRESS_CLAIM = /(?:العيادة\s+في|العياده\s+في|عنواننا|مكاننا|the clinic is in|we are (?:in|at)|our address is)/i;
/** «we have no doctor by that name»: a denial of existence, not a claim about her. */
export const DOCTOR_DENIAL = /(?:مفيش|مافيش|مش\s*عندنا|لا\s*يوجد|there\s+is\s+no|we\s+(?:don'?t|do\s+not)\s+have|we\s+have\s+no|no\s+(?:doctor|dentist))/i;
/** The name a denial is about: «اسمها سارة», «called Sara». */
const DENIED_NAME = /(?:اسمها|اسمه|باسم|called|named)\s+([\u0600-\u06FFA-Za-z]{2,20})/i;
// «د.» and «دكتور» as a title, never a bare «د» inside a word.
const AR_DOCTOR_CLITICS = "[وف]?(?:[بك]?(?:ال)?|ل(?:ال|ل)?)";
const LEXICAL_EDGE = "[\\p{L}\\p{M}]";
/**
 * Words that follow a doctor title without naming anyone: «اسأل الدكتور قبل»، «راح للدكتور قاله».
 * Without this, an unrelated answer that merely mentions the doctor was replaced by the clinic's
 * roster (2026-12-19 sweep: a joke and a medicine question both answered with a doctor list).
 */
const NOT_A_DOCTOR_NAME_AR = new Set([
    "قبل", "بعد", "قال", "قاله", "قالت", "بيقول", "تقول", "يقول", "المسؤول", "المسئول", "المختص",
    "المعالج", "بتاع", "بتاعك", "بتاعنا", "العياده", "هنا", "هناك", "ده", "دي", "دا", "اللي", "عن",
    "مع", "في", "على", "لو", "ممكن", "مش", "ما", "يشوف", "يكشف", "يكلم", "يرد", "يتابع", "كمان",
    "برضه", "برضو", "تاني", "الصبح", "بكره", "النهارده", "دلوقتي", "الاسبوع", "الشهر", "امبارح",
    "حالا", "الاول", "التالي", "الحاله", "حالتك", "الجديد", "بنفسه", "بنفسها", "المسجل", "المسجله",
].map((word) => foldArabic(word)));
const DOCTOR_MENTION = new RegExp(`(?<!${LEXICAL_EDGE})(?:${AR_DOCTOR_CLITICS}(?:د\\.\\s*|دكتور[ةه]?\\s+)|(?:Dr\\.\\s*|Dr\\s+))([\\p{L}\\p{M}]{2,30})(?!${LEXICAL_EDGE})`, "giu");
/** Arabic-Indic and Persian digits become ASCII, so ٦:٣٠ and 6:30 are the same fact. */
export function toAsciiDigits(text) {
    return String(text ?? "")
        .replace(/[\u0660-\u0669]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
        .replace(/[\u06f0-\u06f9]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0));
}
/** Letters unified and diacritics dropped, so «ستّة» and «سته» are the same word. */
function foldArabic(text) {
    return toAsciiDigits(String(text ?? ""))
        .replace(/[\u064b-\u0652\u0670\u0640]/g, "")
        .replace(/[أإآٱ]/g, "ا")
        .replace(/ى/g, "ي")
        .replace(/ة/g, "ه")
        .toLowerCase();
}
const NUMBER_WORDS = {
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
export function spellNumbers(text) {
    let out = foldArabic(text);
    // A hundred with a unit after it: «مية وخمسين» is 150.
    out = out.replace(/\b(ميه|مية|ميتين|متين|تلتميه|تلاتميه|ربعميه|اربعميه|خمسميه|ستميه|سبعميه|تمنميه|تسعميه)\s+و\s*(عشرين|تلاتين|خمسين|ستين|سبعين|تمانين|تسعين|\d{1,2})\b/g, (whole, hundred, rest) => {
        const base = NUMBER_WORDS[hundred] ?? 0;
        const tail = NUMBER_WORDS[rest] ?? Number(rest) ?? 0;
        return String(base + tail);
    });
    out = out.replace(/(?<![\u0600-\u06FF])([A-Za-z\u0600-\u06FF]+)(?![\u0600-\u06FF])/g, (word) => {
        const direct = NUMBER_WORDS[word];
        if (direct !== undefined)
            return String(direct);
        // A price is said with a preposition stuck to it: «بأربعمية», «بمية». The ب is not part of the
        // number, and leaving it attached is how a word price stayed invisible (2026-12-18).
        if (/^ب./.test(word)) {
            const stripped = word.slice(1);
            const value = NUMBER_WORDS[stripped];
            if (value !== undefined)
                return String(value);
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
const MERIDIEM_SOURCE = "مساءً?|مساء|بعد\\s*الضهر|بعد\\s*الظهر|pm|م(?=[\\s.،,؟!]|$)|صباحاً?|صباح|الصبح|الصباح|am|ص(?=[\\s.،,؟!]|$)|عصراً?|عصر|العصر|بالليل|الليل|العشية|العشيه|الظهر|ظهراً|ظهرا|ظهر|بعد\\s*الضهر";
function bareMarker(word) {
    return String(word ?? "").toLowerCase().replace(/[\s\u064b-\u0652\u0670\u0640]/g, "").replace(/[أإآٱ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه");
}
function isPmMarker(word) {
    return /^(?:مساء|مساءا|بعدالضهر|بعدالظهر|pm|م|عصر|عصرا|العصر|بالليل|الليل|العشيه|الظهر|ظهرا|ظهر)$/.test(bareMarker(word));
}
function isAmMarker(word) {
    return /^(?:صباح|صباحا|الصبح|الصباح|am|ص)$/.test(bareMarker(word));
}
/**
 * Every time a reply states, as minutes since midnight.
 *
 * Handles 24-hour, 12-hour with an Arabic or English marker, Arabic-Indic digits, spelled-out
 * hours, ranges («من ١٢ لـ ٨», where a smaller end means the afternoon), and «ونص» for the half
 * hour. A bare number with no marker and no colon is not read as a time.
 */
export function timesInText(text) {
    const normalised = spellNumbers(text);
    const found = [];
    const base = /(\d{1,2})(?:[:.](\d{2}))?/g;
    for (const match of normalised.matchAll(base)) {
        const hour = Number(match[1]);
        const minute = match[2] === undefined ? null : Number(match[2]);
        const tailStart = (match.index ?? 0) + match[0].length;
        const tail = normalised.slice(tailStart, tailStart + 16);
        const half = /^\s*(?:ونص|و\s*نص)/.test(tail);
        const afterHalf = half ? tail.replace(/^\s*(?:ونص|و\s*نص)/, "") : tail;
        const meridiem = new RegExp(`^\\s*(${MERIDIEM_SOURCE})`, "i").exec(afterHalf)?.[1] ?? "";
        // A bare hour after a clock word is a time: «الساعة 12» and «الساعة 10» are how people say noon
        // and ten, and reading them as no time at all sent an explicit 12:00 booking request back to the
        // whole day's list (2026-12-19 sweep). «عندنا 3 دكاترة» still has no clock word, so it stays out.
        const clockLead = /(?:الساعه|الساعة|ساعه|ساعة|\bat\b|@)\s*$/u.test(normalised.slice(0, match.index ?? 0));
        const bareHour = clockLead && minute === null && !half && !meridiem && hour >= 1 && hour <= 23;
        if (minute === null && !half && !meridiem && !bareHour)
            continue;
        if (hour > 23)
            continue;
        let total = hour * 60 + (minute ?? 0) + (half ? 30 : 0);
        // «الساعة 1» at a clinic is one in the afternoon, not one in the morning (2026-12-19 sweep: a
        // 1 PM request was answered "nothing available at 01:00"). Only the small bare hours, and only
        // with no am/pm marker of their own.
        if (bareHour && hour >= 1 && hour <= 7)
            total += 12 * 60;
        const isPm = isPmMarker(meridiem);
        const isAm = isAmMarker(meridiem);
        if (isPm && hour < 12)
            total += 12 * 60;
        if (isAm && hour === 12)
            total -= 12 * 60;
        if (total < 0 || total >= 24 * 60)
            continue;
        found.push({ minutes: total, raw: (match[0] + (half ? " ونص" : "") + (meridiem ? ` ${meridiem}` : "")).trim() });
    }
    // A range whose end is smaller than its start means the afternoon: «من ١٢ لـ ٨» is 12:00-20:00.
    // Both ends are facts the reply states, so both are checked: «من ٩ الصبح لـ ٥» against a clinic
    // open 12:00-20:00 is wrong at the opening hour as well as at the closing one (2026-12-18).
    const range = new RegExp(`(\\d{1,2})(?::(\\d{2}))?\\s*(?:${MERIDIEM_SOURCE})?\\s*(?:لـ|ل|الى|إلى|to|-)\\s*(\\d{1,2})(?::(\\d{2}))?\\s*(?:${MERIDIEM_SOURCE})?`, "i").exec(normalised);
    if (range) {
        const startMarker = new RegExp(`\\d{1,2}(?::\\d{2})?\\s*(${MERIDIEM_SOURCE})`, "i").exec(range[0])?.[1] ?? "";
        const tailMarker = new RegExp(`(?:لـ|ل|الى|إلى|to|-)\\s*\\d{1,2}(?::\\d{2})?\\s*(${MERIDIEM_SOURCE})`, "i").exec(range[0])?.[1] ?? "";
        let from = Number(range[1]) * 60 + Number(range[2] ?? 0);
        let to = Number(range[3]) * 60 + Number(range[4] ?? 0);
        if (isPmMarker(startMarker) && from < 12 * 60)
            from += 12 * 60;
        if (isPmMarker(tailMarker) && to < 12 * 60)
            to += 12 * 60;
        if (to < from && to < 12 * 60)
            to += 12 * 60;
        if (!found.some((entry) => entry.minutes === from))
            found.push({ minutes: from, raw: `${range[1]} in a range` });
        if (!found.some((entry) => entry.minutes === to))
            found.push({ minutes: to, raw: `${range[3]} in a range` });
    }
    return found;
}
function hhmm(minutes) {
    return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}
const DAY_KEYS = {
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
function daysNamed(text) {
    const folded = foldArabic(text);
    const out = [];
    for (const [word, info] of Object.entries(DAY_KEYS)) {
        if (new RegExp(`(?:^|[^\\u0600-\\u06FFA-Za-z])${word}(?:[^\\u0600-\\u06FFA-Za-z]|$)`, "i").test(folded))
            out.push(info);
    }
    return out;
}
/**
 * Sentences, with «د.» and «Dr.» kept whole.
 *
 * A period after the doctor title is not the end of a sentence: splitting on it cut «د. مجهول» in
 * two and the doctor guard then saw neither half (2026-12-18).
 */
export function sentencesOf(text) {
    const protectedText = String(text ?? "")
        .replace(new RegExp(`(?<!${LEXICAL_EDGE})(${AR_DOCTOR_CLITICS})د\\.\\s*(?=${LEXICAL_EDGE})`, "gu"), "$1دكتور ")
        .replace(/(?<![\p{L}\p{M}])Dr\.\s*(?=[\p{L}\p{M}])/giu, "Dr ");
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
const RELATIVE_DAYS = [
    { words: /بعد\s*بكره|بعد\s*غد|day\s+after\s+tomorrow/i, offset: 2 },
    { words: /بكره|بكره|غدا|tomorrow/i, offset: 1 },
    { words: /النهارده|today/i, offset: 0 },
];
const CLOSURE_CLAIM = /(?:مقفول|مقفوله|مغلق|مغلقه|اجازه|closed|\boff\b|مش\s*(?:هنفتح|بنفتح|هيفتح|بيفتح)|هنقفل|بنقفل|مش\s*شغالين)/i;
function dayKeyOf(now, offsetDays) {
    const parts = /^(\d{4})-(\d{2})-(\d{2})/.exec(now);
    if (!parts)
        return null;
    const date = new Date(Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]) + offsetDays));
    const key = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][date.getUTCDay()];
    const label = Object.values(DAY_KEYS).find((info) => info.key === key)?.label ?? "";
    return { key, label };
}
function dayIsOpen(clinic, offsetDays) {
    if (!clinic?.now)
        return null;
    const day = dayKeyOf(clinic.now, offsetDays);
    if (!day)
        return null;
    const value = clinic?.hours?.[day.label] ?? clinic?.hours?.[day.key];
    const intervals = Array.isArray(value) ? value : value === undefined ? [] : [value];
    return intervals.some((interval) => String(interval).trim() && String(interval) !== "closed");
}
function openAt(clinic) {
    const now = clinic?.now;
    if (!now)
        return null;
    const parts = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(now);
    if (!parts)
        return null;
    const minutes = Number(parts[4]) * 60 + Number(parts[5]);
    const weekday = new Date(Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]))).getUTCDay();
    const key = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][weekday];
    const label = Object.values(DAY_KEYS).find((info) => info.key === key)?.label;
    const value = clinic?.hours?.[label ?? ""] ?? clinic?.hours?.[key];
    const intervals = Array.isArray(value) ? value : value === undefined ? [] : [value];
    return intervals.some((interval) => {
        const range = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(String(interval).trim());
        if (!range)
            return false;
        const start = Number(range[1]) * 60 + Number(range[2]);
        const end = Number(range[3]) * 60 + Number(range[4]);
        return minutes >= start && minutes < end;
    });
}
/**
 * The name a service is called in this reply. English replies use the clinic's own English name when
 * it recorded one; otherwise the name as recorded, never a translation the clinic did not write
 * (2026-12-19, Main: a wrong translation of a medical service is worse than an untranslated one).
 */
function serviceLabel(clinic, name, lang) {
    if (lang !== "en")
        return name;
    const key = serviceFold(name);
    const priced = (clinic.price_list ?? []).find((entry) => entry?.service && serviceFold(entry.service) === key);
    const listed = (clinic.services ?? []).find((service) => service?.name && serviceFold(service.name) === key);
    return priced?.service_en?.trim() || listed?.name_en?.trim() || name;
}
/**
 * One money form for every engine reply, chosen in one place: an Arabic sentence says «300 جنيه»,
 * an English one «300 EGP». Egyptian pounds are written the way the clinic writes them; any other
 * currency keeps its code (2026-12-19, Main).
 */
function money(amount, currency, lang) {
    const unit = (currency ?? "EGP").trim() || "EGP";
    if (/^(?:egp|e£|le|جنيه(?:ات)?|ج\.م)$/iu.test(unit))
        return lang === "ar" ? `${amount} جنيه` : `${amount} EGP`;
    return `${amount} ${unit.toUpperCase()}`;
}
// The lexical merge is for service lookup only. Never apply it to doctor's names, and never
// choose between two catalog labels that collapse to the same spelling.
function serviceFold(value) {
    return foldArabic(value).replace(/[ضظ]/gu, "د");
}
function serviceMentions(text, services) {
    text = serviceFold(text);
    const matches = [];
    const aliases = [
        ["كشف", "checkup", "check-up", "examination", "consultation"],
        ["تنظيف", "cleaning"], ["تبييض", "whitening"],
    ];
    const token = (word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    for (const entry of services) {
        const label = serviceFold(entry.name);
        const first = label.split(/\s+/u)[0];
        const names = new Set([label, ...(aliases.find((group) => group.map(serviceFold).includes(first)) ?? []).map(serviceFold)]);
        const key = foldArabic(entry.name);
        for (const name of names) {
            if (!name)
                continue;
            const prefix = /\p{Script=Arabic}/u.test(name) ? "(?:[وف]?(?:ال)?)" : "";
            // «الكشفه» carries the same ه patients add to any word: allow one trailing ه/ة on an Arabic
            // service word, or the typo reads as a service the clinic does not list (2026-12-19 sweep).
            const suffix = /\p{Script=Arabic}/u.test(name) ? "(?:[هة])?" : "";
            for (const match of text.matchAll(new RegExp(`(?<![\\p{L}\\p{M}])${prefix}(${token(name)})${suffix}(?![\\p{L}\\p{M}])`, "giu"))) {
                matches.push({ index: match.index, end: match.index + match[0].length, key, entry });
            }
        }
    }
    for (const match of text.matchAll(new RegExp(SERVICE_NOUNS.source.replace(/[ضظ]/gu, "د"), "giu"))) {
        if (matches.some((hit) => hit.index <= match.index && hit.end >= match.index + match[0].length))
            continue;
        matches.push({ index: match.index, end: match.index + match[0].length, key: match[0] });
    }
    // Prefer complete catalog labels to aliases beginning at the same place. Identical labels with
    // different prices stay ambiguous rather than letting catalog order choose a number.
    return matches.filter((hit) => !matches.some((other) => other.index <= hit.index && other.end >= hit.end &&
        other.end - other.index > hit.end - hit.index));
}
// Bare «كام» is not a price word: «الدور الكام» asks which number, not how much (2026-12-20, live).
// It counts as a price question only in front of a service the clinic lists, handled below.
const PRICE_TOPIC = /(?<![\p{L}\p{M}])(?:(?:[وف]?(?:ال)?)?(?:بكام|سعر|اسعار|تكلفه|تكاليف|ثمن|بتكلف|بيكلف)|how\s+much|(?:the\s+)?prices?|costs?|pricing|charges?)(?![\p{L}\p{M}])/iu;
const BARE_KAM = /(?<![\p{L}\p{M}])كام(?![\p{L}\p{M}])/iu;
const PRICE_TIME = /(?:الساعه|ميعاد|موعد|\b(?:at|am|pm|appointment)\b|\d{1,2}:\d{2})/iu;
const BARE_PRICE = /(?<![\p{L}\p{N}:])(?:ب?\s*)[0-9]+(?:[.,][0-9]+)?(?![\p{L}\p{N}:])/u;
export function isCatalogPriceTurn(text, services) {
    const folded = spellNumbers(text);
    if (PRICE_TOPIC.test(folded) || [...folded.matchAll(PRICE_MENTION)].length)
        return true;
    // «كام الكشف؟» is a price question; «هكون الدور الكام؟» is not, because no service is named.
    if (BARE_KAM.test(folded) && serviceMentions(folded, services).length > 0)
        return true;
    return !PRICE_TIME.test(folded) && BARE_PRICE.test(folded) && serviceMentions(folded, services).length > 0;
}
const PRICE_TOTAL = /(?:\b(?:total|altogether|combined(?: price)?)\b|(?<![\p{L}\p{M}])(?:[وفب]?(?:ال)?(?:اجمال(?:ي|ه)?(?:هم|ها)?|مجموع(?:هم|ها|ه)?|توتال))(?![\p{L}\p{M}])|الحساب\s+كله|سعر\s+الاتنين|الاتنين\s+(?:مع بعض|ب[0-9]))/iu;
const PRICE_RECHECK = /(?:كلامي\s*(?:صح|صحيح)|اللي\s*قلته\s*(?:صح|صحيح)|قصدي\s*صح|صح\s*كده|(?:انا|انا كنت)\s*(?:صح|صحيح)|\b(?:was i right|am i right|was what i said (?:right|correct)|is (?:that|what i said) (?:right|correct)|did i get (?:that|it) right)\b)/iu;
const DOCTOR_COUNT = /(?:كام\s+(?:دكتور|دكاتره|اطباء)|كم\s+(?:طبيب|دكتور|عدد)|عدد\s+(?:الدكاتره|الاطباء)|\bhow many\s+(?:doctors|dentists|physicians)\b|\bnumber of doctors\b)/iu;
const SERVICE_COUNT = /(?:كام\s+(?:خدمه|خدمات)|كم\s+(?:عدد\s+)?(?:خدمه|خدمات|الخدمات)|عدد\s+(?:الخدمات|خدمات)|\bhow many\s+(?:services|treatments)\b|\bnumber of (?:services|treatments)\b)/iu;
// A Latin name is never inferred from an Arabic roster entry. Bare English "Doctor" is only
// a title here when followed by a name-like token, not an ordinary noun or auxiliary verb.
const ENGLISH_DOCTOR = /(?<![\p{L}\p{M}])(?:dr(?:\.\s*|\s+)|doctor\s+)(?:(?:named|called)\s+)?([A-Za-z][A-Za-z'’-]{1,29})(?![\p{L}\p{M}])/giu;
const NOT_A_DOCTOR_NAME = /^(?:is|are|was|will|would|can|could|should|may|might|has|have|for|from|or|and|in|at|on|with|who|what|when|available|works?|working|here|there|today|tomorrow|please|appointment|about|before|after|if|as|you|the|to|office|appointments)$/i;
const ENGLISH_DOCTOR_UNKNOWN = "I can't verify that doctor's name from the clinic's records.";
function unknownEnglishDoctor(text, roster) {
    const latin = roster.map((name) => name.trim().replace(/^(?:Dr\.?|Doctor)\s+/iu, "")).filter((name) => /^[A-Za-z][A-Za-z'’ -]+$/u.test(name));
    for (const [, candidate] of text.matchAll(ENGLISH_DOCTOR)) {
        if (NOT_A_DOCTOR_NAME.test(candidate))
            continue;
        const matched = latin.filter((name) => name.split(/\s+/u)[0].toLowerCase() === candidate.toLowerCase());
        if (matched.length !== 1)
            return true;
    }
    return false;
}
const ROSTER_TITLE = /(?<![\p{L}\p{M}])(?:[وف]?(?:د\.|دكتوره?|طبيبه?)|dr\.?|doctor)\s+([\p{L}\p{M}]{2,30})(?![\p{L}\p{M}])/iu;
const ROSTER_ASK = /(?:هل|فيه|عندكم|عندكوا|معاكم|موجود|بتشتغل|بيشتغل|\b(?:is|does|do you have|at the clinic|work|there)\b)/iu;
function splitCatalogAndRoster(text, clinic, lang) {
    const pieces = text.split(/[,،;؛؟?!]|\s+and\s+(?=(?:is|does|do you have|how many|dr\.)\b)|\s+[وف](?=(?:هل|فيه|عندكم|(?:كام|كم)\s+(?:دكتور|خدمه|خدمة)|د\.|دكتور[هة]?\s+))/iu);
    const price = [];
    const roster = [];
    const names = clinic.doctors.map(({ name }) => name).filter(Boolean);
    const list = names.length ? (lang === "ar" ? ` الدكاترة المسجلين: ${names.join("، ")}.` : ` Doctors on the list: ${names.join(", ")}.`) : "";
    for (const piece of pieces) {
        const folded = foldArabic(piece);
        if (SERVICE_COUNT.test(folded)) {
            const count = (clinic.services ?? []).filter(({ name }) => name?.trim()).length;
            roster.push(lang === "ar" ? `عدد الخدمات المسجلة في العيادة: ${count}.` : `Services on the clinic's list: ${count}.`);
            continue;
        }
        if (DOCTOR_COUNT.test(folded)) {
            roster.push(lang === "ar" ? `عدد الدكاترة المسجلين في العيادة: ${names.length}.` : `Doctors on the clinic's list: ${names.length}.`);
            continue;
        }
        if (unknownEnglishDoctor(piece, names) && ROSTER_ASK.test(folded) && !PRICE_TOPIC.test(folded)) {
            roster.push(ENGLISH_DOCTOR_UNKNOWN);
            continue;
        }
        const title = ROSTER_TITLE.exec(folded);
        if (title && ROSTER_ASK.test(folded) && !PRICE_TOPIC.test(folded)) {
            const found = resolveDoctorName(clinic, title[1]);
            const answer = found ? (lang === "ar" ? `${found} موجود في قائمة العيادة.` : `${found} is on the clinic's list.`)
                : (lang === "ar" ? `الاسم ده مش موجود في قائمة دكاترة العيادة.${list}` : `That name isn't on the clinic's doctor list.${list}`);
            roster.push(answer);
            continue;
        }
        if (piece.trim())
            price.push(piece);
    }
    return { price: price.join("، ").trim(), roster };
}
const GREETING_START = /^(?:hi|hey|hello|good\s+(?:morning|afternoon|evening)|اهلا(?:\s+وسهلا|\s+بيك)?|اهلين|مرحبا|هلا|هاي|السلام\s+عليكم(?:\s+ورحمه\s+الله(?:\s+وبركاته)?)?|سلام\s+عليكم|صباح\s+(?:الخير|النور|الفل)|مساء\s+(?:الخير|النور|الفل))(?=$|[\s\p{P}])/iu;
const GREETING_THANKS = /^(?:thanks?(?:\s+so\s+much)?|thank\s+you(?:\s+very\s+much)?|شكرا(?:\s+جزيلا)?|متشكر[هه]?|تسلم[ي]?)$/iu;
const CLINIC_HOURS_ASK = /(?:\b(?:opening hours|business hours|working hours|clinic hours|when (?:do you|does (?:the )?clinic)|what time (?:do you|does (?:the )?clinic))\b|\b(?:are you|is (?:the )?clinic)\s+(?:open|closed)\b|\b(?:what are (?:your|the) hours|when (?:are you|is (?:the )?clinic) open)\b|(?:مواعيد|ساعات)\s*(?:العمل|العياده)|(?:امتي|امتى|الساعة كام)\s*(?:بتفتحوا|بتقفلوا|العياده)|(?:بتفتحوا|بتقفلوا|شغالين)\s*(?:امتي|امتى|بكره|النهارده|يوم)|(?:العياده|انتوا)\s*(?:فاتحه|مفتوحه|مقفوله|شغاله)|(?:فاتحين|مقفولين|شغالين)\s*(?:دلوقتي|بكره|النهارده|يوم|الجمعه))/iu;
/**
 * A patient cannot read a wall of times (2026-12-19, Ahmed on real WhatsApp: six times in one run-on
 * line). Each day shows the three times nearest what the patient asked for and says more are there.
 * `shown` is what the offer remembers, so a time the patient never saw cannot be read back as a
 * choice later.
 */
const TIMES_SHOWN_PER_DAY = 3;
function nearestSlots(slots, anchor) {
    if (slots.length <= TIMES_SHOWN_PER_DAY)
        return slots;
    const clock = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
    const at = anchor && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(anchor) ? clock(anchor) : null;
    const ranked = [...slots].sort((a, b) => at === null ? a.time.localeCompare(b.time)
        : Math.abs(clock(a.time) - at) - Math.abs(clock(b.time) - at) || a.time.localeCompare(b.time));
    return ranked.slice(0, TIMES_SHOWN_PER_DAY).sort((a, b) => a.time.localeCompare(b.time));
}
/** 12-hour clock with ص/م for Arabic, AM/PM for English (2026-12-19, Ahmed on the live list). */
function clock12(time, lang) {
    const [h, m] = time.split(":");
    const hour = Number(h);
    const shown = hour % 12 || 12;
    return lang === "ar" ? `${shown}:${m} ${hour < 12 ? "ص" : "م"}` : `${shown}:${m} ${hour < 12 ? "AM" : "PM"}`;
}
/**
 * How a whole hour is said out loud: «من 10 الصبح لـ 8 بالليل» for hours, «6:20 م» for a slot.
 * The wording lives here and in the three lines below it, so a change is one place (2026-12-19).
 */
function hourPhrase(time, lang) {
    const [h, m] = time.split(":");
    const hour = Number(h);
    const shown = hour % 12 || 12;
    if (lang === "en")
        return m === "00" ? `${shown} ${hour < 12 ? "AM" : "PM"}` : `${shown}:${m} ${hour < 12 ? "AM" : "PM"}`;
    if (hour === 12)
        return m === "00" ? "12 الضهر" : `12:${m} م`;
    if (hour >= 13 && hour <= 17)
        return m === "00" ? `${shown} العصر` : `${shown}:${m} م`;
    if (m === "00")
        return `${shown} ${hour < 12 ? "الصبح" : "بالليل"}`;
    return `${shown}:${m} ${hour < 12 ? "ص" : "م"}`;
}
/** Today, tomorrow, or the weekday alone: no year and no date number in a slot list. */
function listDayLabel(day, today, lang) {
    const weekday = dateLabel(day, lang).replace(/\s+\d{1,2}.*$/u, "").trim();
    if (!today)
        return weekday;
    const offset = Math.round((new Date(`${day}T00:00:00Z`).getTime() - new Date(`${today}T00:00:00Z`).getTime()) / 86_400_000);
    if (lang === "ar")
        return offset === 0 ? `النهاردة ${weekday}` : offset === 1 ? `بكرة ${weekday}` : weekday;
    return offset === 0 ? `today ${weekday}` : offset === 1 ? `tomorrow ${weekday}` : weekday;
}
/**
 * The slot list a patient reads (2026-12-19, Ahmed twice on the live path): three days at most,
 * nearest first; the day name once with no year; the doctor's name once above the times instead of
 * on every line; times as 12-hour with ص/م; and one short line when more days exist.
 */
/**
 * Nearest free times on both sides of a gap: a request at 3:00 when the clinic breaks between 2 and 5
 * must see times before the break and after it, not only the morning side (2026-12-19, live probe).
 */
function acrossGap(slots, clock, max = 3) {
    const before = slots.filter((slot) => slot.time < clock).sort((a, b) => b.time.localeCompare(a.time)).slice(0, 2);
    const after = slots.filter((slot) => slot.time > clock).sort((a, b) => a.time.localeCompare(b.time)).slice(0, 2);
    const picked = [...before, ...after];
    if (picked.length < max)
        picked.push(...nearestSlots(slots, clock).filter((slot) => !picked.some((kept) => kept.time === slot.time && kept.doctor === slot.doctor)));
    return picked.slice(0, max).sort((a, b) => a.time.localeCompare(b.time));
}
function renderAvailability(result, lang, anchor, today) {
    const open = result.days.filter((day) => day.slots.length);
    const kept = open.slice(0, 3);
    const moreDays = open.length > kept.length;
    let trimmed = false;
    const perDay = kept.map((row) => {
        const keep = nearestSlots(row.slots.map((slot) => ({ day: row.day, time: slot.time, doctor: slot.doctor })), anchor);
        if (keep.length < row.slots.length)
            trimmed = true;
        return { day: row.day, slots: keep };
    });
    const lines = [];
    const doctors = [...new Set(perDay.flatMap((row) => row.slots.map((slot) => slot.doctor)))];
    const single = doctors.length === 1 ? doctors[0] : null;
    const head = lang === "ar" ? "أقرب مواعيد" : "The nearest times";
    if (single)
        lines.push(lang === "ar" ? `${head} عند ${single}:` : `${head} with ${single}:`);
    else
        lines.push(`${head}:`);
    const dayLine = (row) => `${listDayLabel(row.day, today, lang)}: ${row.slots.map((slot) => clock12(slot.time, lang)).join(lang === "ar" ? "، " : ", ")}`;
    if (single || !doctors.some(Boolean)) {
        for (const row of perDay)
            lines.push(dayLine(row));
    }
    else {
        // Several doctors: each name once, its days and times under it.
        for (const doctor of doctors) {
            lines.push(`${doctor ?? (lang === "ar" ? "من غير تحديد دكتور" : "no specific doctor")}:`);
            for (const row of perDay) {
                const slots = row.slots.filter((slot) => slot.doctor === doctor);
                if (slots.length)
                    lines.push(`  ${dayLine({ day: row.day, slots })}`);
            }
        }
    }
    if (moreDays || trimmed) {
        lines.push(lang === "ar" ? "وفي مواعيد بعد كده لو حب يبص على يوم معين."
            : "There are more times after that if you want a specific day.");
    }
    lines.push(lang === "ar" ? "أنهي ميعاد يناسب حضرتك؟" : "Which time works for you?");
    return lines.join("\n");
}
const BOOKING_DATE_INTENT = /(?:\b(?:appointment|appointments|book|booking|reserve|slots?)\b|احجز|حجز|ميعاد|موعد|مواعيد متاحه)/iu;
const MULTI_DATE_WINDOW = /(?:\b(?:week|between|this month|next month|weekend)\b|اسبوع|الشهر الجاي|بين|الى يوم|لحد يوم)/iu;
function clinicHoursAnswer(text, clinic, localNow, now, lang, bookingDay, 
// The next open day, when the answer is a closed-day redirect: the caller needs it to hold the slot
// the redirect offers, so the patient's yes books instead of asking again (2026-12-24, live).
out) {
    if (isCancelIntent(text) || isRescheduleIntent(text))
        return null;
    const folded = foldArabic(text);
    const namedDays = daysNamed(text);
    const asksDayStatus = namedDays.length > 0 &&
        /(?:\b(?:open|closed|day off)\b|فاتحين|فاتحه|مفتوح|مقفول|اجازه)/iu.test(folded) &&
        !/(?:\b(?:dr|doctor|appointments?|slots?)\b|دكتور|ميعاد|مواعيد حجز)/iu.test(folded);
    const arClinicHours = /(?:العياده|انتوا)\s+(?:بتفتح|بتقفل|بتشتغل)\s*(?:امتي|النهارده|بكره|الساعه كام|يوم)|(?:امتي|الساعه كام)\s+(?:العياده\s+)?(?:بتفتح|بتقفل|بتشتغل)/iu;
    const asksHours = asksDayStatus || CLINIC_HOURS_ASK.test(folded) || arClinicHours.test(folded);
    if (!asksHours && !bookingDay)
        return null;
    const parsed = parseTargetDate(toAsciiDigits(text), clinic.tz || "Africa/Cairo", now);
    if ((parsed?.rolledYear && !parsed.yearWritten) || namedDays.length > 1)
        return lang === "ar" ? "تقصد أنهي تاريخ بالضبط؟" : "Which date do you mean?";
    const today = localNow.slice(0, 10);
    // A question about the week is not a question about today (2026-12-23): it used to print today's
    // date and hours in 24-hour form. One hours answer in the codebase: the grouped week renderer.
    const asksGeneralWeek = asksHours && !bookingDay && namedDays.length === 0 &&
        !/(?:النهارده|النهاردة|بكره|بكرة|اليوم|today|tomorrow)/iu.test(folded);
    if (asksGeneralWeek) {
        // Only the hours. A booking question stapled to an hours answer is what he asked me to stop
        // (2026-12-23); the vague-week booking request asks its own day question elsewhere.
        return weekHoursText(clinic, lang, today);
    }
    const day = bookingDay ?? parsed?.date ?? today;
    const label = (date) => {
        const rendered = dateLabel(date, lang);
        return rendered.endsWith(date.slice(0, 4)) ? rendered : `${rendered} ${date.slice(0, 4)}`;
    };
    const clock = (value) => {
        if (lang === "ar")
            return value;
        const [h, m] = value.split(":");
        const hour = Number(h);
        return `${hour % 12 || 12}:${m} ${hour < 12 ? "AM" : "PM"}`;
    };
    const windows = (intervals) => intervals.map(([start, end]) => lang === "ar" ? `من ${hourPhrase(start, lang)} لـ ${hourPhrase(end, lang)}` : `${clock(start)} to ${clock(end)}`).join(lang === "ar" ? "، و" : "; ");
    // No year and no 24-hour time in a day's hours line (2026-12-23): «ساعات العمل يوم السبت 19
    // ديسمبر 2026: من 10:00 لـ 14:00» is a shape no receptionist uses.
    // A date the patient wrote himself is echoed; one he did not ask for is never printed.
    const dateWasAsked = /(?:\b(?:January|February|March|April|May|June|July|August|September|October|November|December)\b|\d{1,2}\s*(?:يناير|فبراير|مارس|ابريل|أبريل|مايو|يونيو|يوليو|اغسطس|أغسطس|سبتمبر|اكتوبر|أكتوبر|نوفمبر|ديسمبر)|\d{4})/iu.test(text);
    const dayLabelFor = (date) => dateWasAsked ? label(date) : listDayLabel(date, today, lang);
    const hoursLine = (date, intervals) => lang === "ar"
        ? `ساعات العمل ${dayLabelFor(date)}: ${windows(intervals)}.`
        : `Hours ${dateWasAsked ? "on " : ""}${dayLabelFor(date)}: ${windows(intervals)}.`;
    const plan = dayPlan(clinic, day);
    if (!asksHours && !plan.closed)
        return null;
    if (plan.closed === "hours_unusable")
        return lang === "ar" ? `ساعات العمل يوم ${label(day)} مش مؤكدة في سجل العيادة.`
            : `The clinic doesn't have usable hours on file for ${label(day)}.`;
    if (plan.closed) {
        // No date with a year for a shut day: the day it is, then the next day it opens, in hours
        // (2026-12-19, Ahmed: no dates on the engine's own initiative).
        // «بكرة الجمعة» already carries the day, and English does not say "on tomorrow Friday"
        // (2026-12-24, live). The relative label stands on its own; a plain date gets its preposition.
        const closedLabel = listDayLabel(day, today, lang);
        const relative = /^(?:بكرة|النهارده|النهاردة|بعد بكرة|اليوم|today|tomorrow)/iu.test(closedLabel);
        // English keeps the day, in brackets, when the label carries both a relative word and a weekday:
        // "The clinic is closed tomorrow (Friday)." (2026-12-24, live: "closed tomorrow Friday").
        const enLabel = (() => {
            const m = /^(today|tomorrow|the day after tomorrow)\s+(.+)$/iu.exec(closedLabel);
            return m ? `${m[1]} (${m[2]})` : closedLabel;
        })();
        const closed = lang === "ar"
            ? `العيادة مقفولة ${relative ? "" : "يوم "}${closedLabel}.`
            : `The clinic is closed ${relative ? "" : "on "}${enLabel}.`;
        const date = new Date(`${day}T00:00:00Z`);
        // Walk the clinic calendar, including holidays, rather than assuming tomorrow is open.
        for (let ahead = 1; ahead <= 366; ahead++) {
            date.setUTCDate(date.getUTCDate() + 1);
            const next = date.toISOString().slice(0, 10);
            const nextPlan = dayPlan(clinic, next);
            if (nextPlan.closed === "hours_unusable")
                break;
            if (nextPlan.intervals.length) {
                const windows = nextPlan.intervals.map(([start, end]) => lang === "ar"
                    ? `من ${hourPhrase(start, lang)} لـ ${hourPhrase(end, lang)}` : `${hourPhrase(start, lang)} to ${hourPhrase(end, lang)}`)
                    .join(lang === "ar" ? "، و" : "; ");
                // A weekday alone reads as today when the next open day is a week away.
                const offset = Math.round((new Date(`${next}T00:00:00Z`).getTime() - new Date(`${today}T00:00:00Z`).getTime()) / 86_400_000);
                const nextLabel = offset === 1 ? listDayLabel(next, today, lang) : dateLabel(next, lang).replace(/\s+\d{4}$/u, "");
                if (out)
                    out.nextOpenDay = next;
                return lang === "ar" ? `${closed} أقرب يوم فاتح ${nextLabel}، ${windows}.`
                    : `${closed} The next open day is ${nextLabel}, ${windows}.`;
            }
        }
        return closed;
    }
    const asksNow = day === today && /(?:دلوقتي|دلوقت|الان|\bnow\b)/iu.test(folded);
    const localTime = localNow.slice(11, 16);
    const nowIsOpen = plan.intervals.some(([start, end]) => localTime >= start && localTime < end);
    const status = asksNow ? (lang === "ar" ? (nowIsOpen ? "العيادة فاتحة دلوقتي. " : "العيادة مقفولة دلوقتي. ")
        : (nowIsOpen ? "The clinic is open now. " : "The clinic is closed right now. ")) : "";
    return status + hoursLine(day, plan.intervals);
}
const SPECIALTY_ASK = /(?:تخصص|تخصصات|التخصصات|متخصص|specialt|specializ)/iu;
/** What the clinic's doctors do, from the doctor records — never from the model (2026-12-19 live). */
function specialtyAnswer(text, clinic, lang) {
    if (!SPECIALTY_ASK.test(foldArabic(text)) || PRICE_TIME.test(foldArabic(text)))
        return null;
    const doctors = (clinic.doctors ?? []).filter(({ name }) => name?.trim());
    if (!doctors.length)
        return null;
    const rows = doctors.map((doctor) => {
        const specialty = doctor.specialty?.trim();
        const known = specialty && specialty !== "not_recorded";
        return lang === "ar" ? `- ${doctor.name}: ${known ? specialty : "التخصص مش مسجل عندنا."}`
            : `- ${doctor.name}: ${known ? specialty : "no specialty on file."}`;
    });
    const head = lang === "ar" ? "تخصصات العيادة:" : "The clinic's specialties:";
    const tail = lang === "ar" ? "تحب تحجز مع دكتور معين؟" : "Would you like to book with one of them?";
    return [head, ...rows, tail].join("\n");
}
const AVAILABILITY_ASK = /(?:(?:ال)?مواعيد\s+(?:ال)?(?:متاحه|فاضيه)|(?:ال)?مواعيد\s+(?:ال)?متوفره|امتى\s+فاضي|امتى\s+فاضيين|فيه\s+مواعيد|عندكم\s+مواعيد|فاضل\s+مواعيد|\bavailable\s+(?:appointments|slots|times)\b|\bwhat\s+(?:appointments|slots|times)\b|\bwhen\s+are\s+you\s+(?:free|available)\b)/iu;
/**
 * The answer to «المواعيد المتاحة» is the clinic's own week, not a dump of dates (2026-12-19,
 * Ahmed on the live path): working days and hours, read from the clinic record. A slot list only
 * ever comes back as the answer to one time the patient named.
 */
function weekHoursText(clinic, lang, today) {
    const days = [];
    // A week reads from its own first day (Saturday here), not from whenever the patient happened to
    // ask: «من الأربعاء للخميس ... ومن الأحد للثلاثاء» split one week into two confusing halves.
    const todayDow = new Date(`${today}T00:00:00Z`).getUTCDay();
    const startOffset = -((todayDow - 6 + 7) % 7);
    for (let offset = startOffset; offset < startOffset + 7; offset += 1) {
        const date = new Date(`${today}T00:00:00Z`);
        date.setUTCDate(date.getUTCDate() + offset);
        const key = date.toISOString().slice(0, 10);
        const plan = dayPlan(clinic, key);
        const intervals = plan.closed ? "" : plan.intervals.map(([start, end]) => `${start}-${end}`).join("|");
        const label = dateLabel(key, lang).replace(/\s+\d{1,2}.*$/u, "").trim();
        days.push({ date: key, label, intervals });
    }
    if (!days.some((day) => day.intervals)) {
        return lang === "ar" ? "مواعيد العمل مش مسجلة عندنا." : "The clinic's hours are not on file.";
    }
    const runs = [];
    for (const day of days) {
        if (!day.intervals)
            continue;
        const last = runs.at(-1);
        if (last && last.intervals === day.intervals && days.indexOf(day) === days.findIndex((entry) => entry.label === last.to) + 1)
            last.to = day.label;
        else
            runs.push({ from: day.label, to: day.label, intervals: day.intervals });
    }
    const window = (intervals) => intervals.split("|").map((interval) => {
        const [start, end] = interval.split("-");
        return lang === "ar" ? `من ${hourPhrase(start, lang)} لـ ${hourPhrase(end, lang)}` : `${hourPhrase(start, lang)} to ${hourPhrase(end, lang)}`;
    }).join(lang === "ar" ? "، و" : "; ");
    const openRuns = runs.filter((run) => run.intervals);
    const closed = days.filter((day) => !day.intervals).map((day) => day.label);
    const span = (run) => run.from === run.to ? run.from
        : (lang === "ar" ? `من ${run.from} لل${run.to.replace(/^ال/u, "")}` : `${run.from} to ${run.to}`);
    // Group the days by the hours they actually share (2026-12-23, live): one sentence carrying every
    // day and a separate list of every window read as if Saturday had the week's hours. Each group now
    // names its own days and its own hours, and a week where every open day shares one window says so
    // once, with no day listed on its own.
    const distinct = [...new Set(openRuns.map((run) => run.intervals))];
    const sameEverywhere = distinct.length === 1;
    let head;
    if (sameEverywhere) {
        const hours = window(distinct[0]);
        const scope = lang === "ar"
            ? (closed.length ? `كل يوم ما عدا ${closed.join(" و")}` : "كل يوم")
            : (closed.length ? `every day except ${closed.join(" and ")}` : "every day");
        head = lang === "ar" ? `العيادة فاتحة ${scope}، ${hours}.` : `The clinic is open ${scope}: ${hours}.`;
    }
    else {
        const clauses = openRuns.map((run) => {
            const days = span(run);
            const hours = window(run.intervals);
            return lang === "ar"
                ? (run.from === run.to ? `${days} ${hours}` : `${days}، ${hours}`)
                : `${days} (${hours})`;
        });
        head = lang === "ar"
            ? `العيادة فاتحة ${clauses[0]}${clauses.slice(1).map((clause) => `، و${clause}`).join("")}.`
            : `The clinic is open ${clauses.join("; ")}.`;
    }
    const shut = sameEverywhere && closed.length
        ? ""
        : (closed.length ? (lang === "ar" ? ` ومقفولة يوم ${closed.join(" و")}.` : ` Closed on ${closed.join(" and ")}.`) : "");
    return `${head}${shut}`.trim();
}
function weeklyHoursAnswer(text, clinic, lang, today) {
    const folded = foldArabic(text);
    if (!AVAILABILITY_ASK.test(folded) || PRICE_TIME.test(folded) || isCancelIntent(text) || isRescheduleIntent(text))
        return null;
    // A named day is a specific request, not the general question: it goes to the day's own answer.
    if (daysNamed(text).length)
        return null;
    const week = weekHoursText(clinic, lang, today);
    if (!week)
        return null;
    return `${week} ${lang === "ar" ? "تحب أحجزلك يوم إيه؟" : "Which day would you like me to book?"}`;
}
/**
 * «تفاصيل العيادة» is a real question (2026-12-19, live loop): name, address, services with their
 * prices, and the week's hours, all from the clinic record.
 */
const QUEUE_ASK = /(?:هكون\s+الدور|الدور\s+الكام|الدور\s+كام|رقم\s+الدور|دوري\s+كام|الطابور|\bqueue\b|\bmy\s+turn\b|\bwaiting\s+number\b)/iu;
const ADDRESS_ASK = /(?:العنوان|عنوانكم|عنوان العياده|فين العياده|مكان العياده|\baddress\b|\bwhere are you\b|\blocation\b)/iu;
const DETAILS_ASK = /(?:تفاصيل\s+(?:ال)?عياده|معلومات\s+(?:ال)?عياده|كل\s+حاجه\s+عن\s+(?:ال)?عياده|\b(?:clinic|practice)\s+(?:details|info|information)\b)/iu;
function clinicDetailsAnswer(text, clinic, lang, today) {
    const folded = foldArabic(text);
    if (!DETAILS_ASK.test(folded) || isCancelIntent(text) || isRescheduleIntent(text))
        return null;
    const lines = [];
    const address = clinic.address && clinic.address !== "not_recorded" ? clinic.address.trim() : null;
    const name = clinic.name?.trim();
    lines.push(lang === "ar"
        ? `${name ? `${name}` : "العيادة"}${address ? `، ${address}` : "، العنوان مش مسجل عندنا"}.`
        : `${name ?? "The clinic"}${address ? `, ${address}` : ", no address on file"}.`);
    const priced = new Map();
    for (const entry of clinic.price_list ?? []) {
        if (entry?.service)
            priced.set(serviceFold(entry.service), { price: Number(entry.price), currency: entry.currency });
    }
    const services = (clinic.services ?? []).filter((service) => service?.name?.trim()).map((service) => {
        const listed = priced.get(serviceFold(service.name));
        const amount = Number(listed?.price ?? service.price);
        const currency = listed?.currency ?? "EGP";
        const label = serviceLabel(clinic, service.name, lang);
        return amount > 0 ? `${label}: ${money(amount, currency, lang)}` : (lang === "ar" ? `${label}: السعر مش مسجل` : `${label}: price not on file`);
    });
    if (services.length)
        lines.push(`${lang === "ar" ? "الخدمات" : "Services"}: ${services.join(lang === "ar" ? "، " : "; ")}.`);
    const week = weekHoursText(clinic, lang, today);
    if (week)
        lines.push(week);
    return lines.join("\n");
}
function greetingReply(text, lang) {
    const content = foldArabic(text).trim();
    const greeting = GREETING_START.exec(content);
    if (!greeting)
        return null;
    const rest = content.slice(greeting[0].length).replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, "")
        .replace(/^(?:and\s+|و\s*)/iu, "");
    if (rest && !GREETING_THANKS.test(rest))
        return null;
    if (lang === "en")
        return "Hi! How can I help you today?";
    return /سلام\s+عليكم/u.test(greeting[0]) ? "وعليكم السلام. أقدر أساعد حضرتك في إيه؟" : "أهلاً بحضرتك! أقدر أساعدك في إيه؟";
}
const SMALL_TALK_FRAGMENT = /^(?:hi|hey|hello|good (?:morning|afternoon|evening)|thanks?(?: you)?(?: so much)?|thank you(?: very much)?|okay|ok|sure|yes|please|اهلا(?: وسهلا)?|اهلين|هلا|مرحبا|السلام عليكم(?: ورحمه الله)?|صباح (?:الخير|النور)|مساء (?:الخير|النور)|شكرا(?: جزيلا)?|متشكر[هه]?|تسلم[ي]?|تمام|طيب|ماشي|معلش|لو سمحت|من فضلك)[.!؟?\s]*$/iu;
function catalogPriceReply(text, services, lang, priorQuery, priorWasPrice = false, labelOf = (name) => name) {
    const direct = isCatalogPriceTurn(text, services);
    const folded = spellNumbers(text).trim();
    const shortFollowup = !PRICE_TIME.test(folded) && /^(?:(?:يعني|هو|is it|is that|so it is|so)\s+)?[0-9.,]+\s*(?:جنيه(?:ات)?|ج\.م|egp|e£|le|pounds?|usd)?\s*(?:صح|تمام|right|correct)?[؟?.!]*$/iu.test(folded);
    const total = PRICE_TOTAL.test(folded);
    const explicitReturn = /(?:نرجع\s+(?:ل|لل)?(?:ال)?(?:سعر|اسعار)|بخصوص\s+(?:ال)?(?:سعر|اسعار)|\b(?:back to|return to|about)\s+(?:the\s+)?(?:prices?|pricing)\b)/iu.test(folded);
    const usePrior = priorQuery && ((priorWasPrice && (shortFollowup || PRICE_RECHECK.test(folded))) ||
        ((total || explicitReturn) && !serviceMentions(folded, services).length));
    if (!direct && !usePrior && !total)
        return null;
    const query = usePrior ? priorQuery : text;
    const topics = new Map();
    const add = (label, entry) => topics.set(entry ? foldArabic(entry.name) : serviceFold(label), { label, entry });
    // Delimit the list before matching so a known service and an unrecognized sibling both survive.
    const fragments = foldArabic(query).split(/[,،;؛]|\s+and\s+|\s+و(?=[\p{Script=Arabic}])/iu);
    let priceScopeStarted = false;
    for (const rawFragment of fragments) {
        const fragment = rawFragment.trim();
        if (!fragment || SMALL_TALK_FRAGMENT.test(fragment))
            continue;
        const anchored = PRICE_TOPIC.test(fragment) || [...spellNumbers(fragment).matchAll(PRICE_MENTION)].length > 0;
        const hits = serviceMentions(fragment, services);
        if (anchored || hits.length)
            priceScopeStarted = true;
        if (hits.length) {
            const collided = new Set(hits.filter((hit) => hits.some((other) => other.index === hit.index &&
                other.end === hit.end && other.key !== hit.key)).map((hit) => hit.index));
            for (const hit of hits) {
                if (!collided.has(hit.index))
                    add(hit.entry?.name ?? fragment.slice(hit.index, hit.end), hit.entry);
                else {
                    const label = fragment.slice(hit.index, hit.end);
                    topics.set(serviceFold(label), { label, ambiguous: true });
                }
            }
            continue;
        }
        // A bare preamble is not part of the requested service list. An unrecognized phrase only
        // counts once the question has supplied a price cue or named a service.
        if (!priceScopeStarted)
            continue;
        const label = fragment.replace(PRICE_TOPIC, " ")
            .replace(/^(?:(?:ممكن|عايز اعرف|عايزه اعرف|لو سمحت|من فضلك|what is|what are|what does|the|for|for the|is|are)\s+)+/iu, "")
            .replace(/\s+(?:صح|تمام|right|correct)[؟?.!\s]*$/iu, "")
            .replace(/[؟?.!\s]+$/u, "").trim();
        if (/^[\p{L}\p{M}][\p{L}\p{M}\s-]{1,43}$/u.test(label) && label.split(/\s+/u).length <= 4 &&
            !SMALL_TALK_FRAGMENT.test(label) && !/^(?:الحجز|الموعد|it|that|العياده)$/iu.test(label))
            add(label);
    }
    const totalNote = total ? (lang === "ar" ? "مفيش سعر إجمالي مسجل للخدمات دي." : "There isn't a combined price on file for these services.") : "";
    if (!topics.size)
        return { query, reply: [totalNote, lang === "ar" ? "تحب تعرف سعر أنهي خدمة؟" : "Which service would you like the price for?"].filter(Boolean).join(" ") };
    const lines = [...topics.values()].map(({ label, entry, ambiguous }) => {
        if (ambiguous)
            return lang === "ar" ? `${label}: أنهي خدمة بالضبط تقصد؟` : `${label}: which service exactly do you mean?`;
        if (!entry)
            return lang === "ar" ? `مش لاقي ${label} في قائمة خدمات العيادة.` : `I don't see ${label} on the clinic's service list.`;
        if (!(Number(entry.price) > 0) || !entry.currency || entry.currency === "not_recorded") {
            return lang === "ar" ? `${labelOf(entry.name)}: السعر مش مسجل عندنا.` : `${labelOf(entry.name)}: price not on file.`;
        }
        return `${labelOf(entry.name)}: ${money(entry.price, entry.currency, lang)}.`;
    });
    return { query, reply: [totalNote, ...lines].filter(Boolean).join("\n") };
}
function pricePairs(reply, services) {
    const pairs = [];
    for (const sentence of sentencesOf(reply)) {
        const text = spellNumbers(sentence);
        const mentions = [...text.matchAll(PRICE_MENTION)];
        const subjects = serviceMentions(text, services);
        for (let i = 0; i < mentions.length; i++) {
            const quote = mentions[i];
            const amount = quote[1].replace(/,/g, "");
            const from = i ? mentions[i - 1].index + mentions[i - 1][0].length : 0;
            const end = quote.index + quote[0].length;
            const before = text.slice(from, quote.index);
            const after = text.slice(end, mentions[i + 1]?.index ?? text.length);
            const following = /^\s*(?:for\b|مقابل\s|ل(?:[\s]|(?=ال)))/iu.test(after);
            const total = /(?:\b(?:total|combined|altogether|together)\b|اجمالي|المجموع|الاتنين\s+مع)/iu;
            const candidates = subjects.filter((subject) => following
                ? subject.index >= end && subject.end <= end + after.length
                : subject.index >= from && subject.end <= quote.index);
            const keys = new Map(candidates.map((candidate) => [candidate.key, candidate.entry]));
            const entry = keys.size === 1 ? [...keys.values()][0] : undefined;
            const sameCatalogPrice = entry && Number(entry.price) > 0 && Number(entry.price) === Number(amount);
            const equivalentCurrency = /^(?:جنيه(?:ات)?|ج\.م|egp|e£|le|pounds?)$/iu.test(quote[2]) ? "EGP" : quote[2].toUpperCase();
            const valid = Boolean(sameCatalogPrice) && (!entry?.currency || entry.currency.toUpperCase() === equivalentCurrency) &&
                !total.test(following ? after : before) && !/^\s*(?:total\b|combined\b|اجمالي)/iu.test(after);
            pairs.push({ amount, subject: entry, valid });
        }
    }
    return pairs;
}
// A missing price and a missing service are different facts. Use the clinic list, not the model's
// words, to rebuild this particular answer when it conflates the two.
function catalogCorrection(reply, services, lang) {
    const price = /(?:سعر|تكلفه|\bprice\b|\bcost\b)/i;
    const missing = /(?:مش\s*(?:مسجل|متسجل|موجود)|غير\s*مسجل|not\s+(?:recorded|on file|listed)|no\s+(?:recorded\s+)?price)/i;
    const notOffered = /(?:مش\s*(?:بنقدم|بنعمل|متاح|موجود|ضمن|علي القايمه)|not\s+(?:on (?:the |our )?list|offered|listed)|(?:do not|don['’]t)\s+offer)/i;
    const aliases = (value) => /^(?:تنظيف|cleaning)$/i.test(value) ? ["تنظيف", "cleaning"] : [value];
    const listed = (noun) => services.find(({ name }) => aliases(noun).some((word) => foldArabic(name).includes(word)));
    const relevant = sentencesOf(reply).flatMap((sentence) => sentence.split(/[،,;؛]/u));
    for (const clause of relevant) {
        const folded = foldArabic(clause);
        if (!((price.test(folded) && missing.test(folded)) || notOffered.test(folded)))
            continue;
        const noun = SERVICE_NOUNS.exec(folded)?.[0];
        if (!noun)
            continue;
        const onList = listed(noun);
        const hasPrice = (entry) => /^[0-9]+(?:\.[0-9]+)?$/.test(entry.price) && Number(entry.price) > 0;
        if (onList && !hasPrice(onList) && !notOffered.test(folded))
            continue;
        // The English name when the catalog has one (2026-12-24, parent: «كشف تجريبي: 100 EGP» inside an
        // English answer).
        const label = (entry) => (lang === "en" ? (entry.name_en?.trim() || entry.name) : entry.name);
        const sayPrice = (entry) => hasPrice(entry) && entry.currency
            ? `${label(entry)}: ${money(entry.price, entry.currency, lang)}`
            : `${label(entry)}${hasPrice(entry) ? "" : (lang === "ar" ? " (السعر مش مسجل)" : " (price not on file)")}`;
        const list = services.map(sayPrice).join(lang === "ar" ? "، " : "; ");
        const intro = onList ? (lang === "ar" ? "الخدمة دي موجودة في قائمة العيادة." : "That service is on the clinic's list.")
            : lang === "ar" ? `${noun} مش موجود في قائمة خدمات العيادة.` : `${noun} is not on the clinic's service list.`;
        return list ? `${intro} ${lang === "ar" ? "القائمة المسجلة:" : "Services on file:"} ${list}.` : intro;
    }
    return null;
}
export function closedWorldClaims(reply, clinic, toolCalls) {
    const claims = [];
    const toolText = foldArabic(JSON.stringify(toolCalls ?? []));
    const serviceNames = (clinic?.services ?? []).map((service) => foldArabic(service.name)).filter(Boolean);
    const doctorNames = (clinic?.doctors ?? []).map((doctor) => foldArabic(doctor.name)).filter(Boolean);
    const sentences = sentencesOf(reply);
    const offersService = (folded) => {
        if (!serviceNames.length)
            return false;
        if (serviceMentions(folded, clinic?.services ?? []).some((hit) => hit.entry))
            return true;
        return serviceNames.some((name) => folded.includes(name) || name.split(/\s+/).some((word) => word.length > 2 && folded.includes(word)));
    };
    const dayOpen = (info) => {
        const value = clinic?.hours?.[info.label] ?? clinic?.hours?.[info.key];
        const intervals = Array.isArray(value) ? value : value === undefined ? [] : [value];
        return intervals.some((interval) => String(interval).trim() && String(interval) !== "closed");
    };
    for (const sentence of sentences) {
        const folded = foldArabic(sentence);
        if (QUESTION.test(sentence))
            continue;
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
                    if (away && !onDaysOff.length)
                        claims.push("doctor_leave_not_recorded");
                    else if (!away && onDaysOff.length)
                        claims.push(`doctor_day_off:${onDaysOff[0].key}`);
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
            if (open === null)
                claims.push("closure_unresolved");
            else if (CLOSURE_CLAIM.test(folded) && open)
                claims.push(`closed_relative_day:+${relative.offset}`);
            else if (OPEN_WORDS.test(folded) && !CLOSURE_CLAIM.test(folded) && !open)
                claims.push(`open_relative_day:+${relative.offset}`);
            continue;
        }
        if (NOW_WORDS.test(folded) && (OPEN_WORDS.test(folded) || CLOSED_WORDS.test(folded))) {
            const open = openAt(clinic);
            if (open === null)
                claims.push("open_now_unverified");
            else if (OPEN_WORDS.test(folded) && !open)
                claims.push("open_now");
            else if (CLOSED_WORDS.test(folded) && open)
                claims.push("closed_now");
            continue;
        }
        if (days.length && (OPEN_WORDS.test(folded) || CLOSED_WORDS.test(folded))) {
            for (const day of days) {
                const open = dayOpen(day);
                if (OPEN_WORDS.test(folded) && !open)
                    claims.push(`open_day:${day.key}`);
                if (CLOSED_WORDS.test(folded) && open)
                    claims.push(`closed_day:${day.key}`);
            }
            continue;
        }
        if (EVERY_DAY.test(folded) && OPEN_WORDS.test(folded) && clinic?.hours) {
            const anyClosed = Object.keys(clinic.hours).some((day) => {
                const value = clinic.hours?.[day];
                const intervals = Array.isArray(value) ? value : value === undefined ? [] : [value];
                return !intervals.some((interval) => String(interval).trim() && String(interval) !== "closed");
            });
            if (anyClosed)
                claims.push("open_day:every_day");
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
export function enforceBackedFacts(reply, toolCalls, lang, clinic, options) {
    const allowedTimes = new Set();
    for (const call of toolCalls) {
        const collected = { times: new Set(), prices: new Set() };
        collectAllowed(call.result, collected);
        collected.times.forEach((time) => allowedTimes.add(time));
    }
    const hoursBoundaries = new Set();
    if (clinic) {
        for (const value of Object.values(clinic.hours ?? {})) {
            const intervals = Array.isArray(value) ? value : [value];
            for (const interval of intervals) {
                for (const part of String(interval).split("-")) {
                    const time = timesInText(part);
                    if (time.length)
                        hoursBoundaries.add(hhmm(time[0].minutes));
                }
            }
        }
    }
    const booked = toolCalls.some((call) => call.name === "book_appointment" && call.result?.ok === true &&
        Boolean(call.result.appointment_id));
    const cancelled = toolCalls.some((call) => call.name === "cancel_appointment" && call.result?.ok === true);
    const normalised = spellNumbers(reply);
    const stripped = [];
    const statesHours = HOURS_WORDS.test(reply);
    for (const mention of timesInText(reply)) {
        const key = hhmm(mention.minutes);
        if (allowedTimes.has(key))
            continue;
        if (statesHours && hoursBoundaries.has(key))
            continue;
        stripped.push(`time:${mention.raw}`);
    }
    const quotedPrices = pricePairs(reply, clinic?.services ?? []);
    const unverifiedPrices = quotedPrices.filter((item) => !item.valid);
    for (const issue of unverifiedPrices)
        stripped.push(`price:${issue.amount}`);
    if (BOOKING_CLAIM.test(normalised) && !booked)
        stripped.push("booking_claim");
    if (CANCEL_CLAIM.test(normalised) && !cancelled)
        stripped.push("cancel_claim");
    const known = (clinic?.doctors ?? []).map((doctor) => doctor.name.replace(/\s+/g, " ").trim());
    if (known.length) {
        // Folded on both sides: the roster says «سارة» and a reply may say «ساره», and they are the
        // same doctor (2026-12-18).
        const knownWords = known.map((name) => foldArabic(name).replace(/^(?:د\.?|دكتور|دكتورة|dr\.?)\s*/i, "").replace(/\s+/g, " ").trim().split(" ")[0]);
        // A sentence that denies the clinic has a doctor by that name is not a claim about her
        // (2026-12-18, verifier): «مفيش دكتورة اسمها سارة عندنا» is true, and answering it with
        // "I am not sure" is the clinic looking evasive. The leave guard still bites on «في أجازة».
        const onRoster = (name) => {
            const bare = foldArabic(name).replace(/^(?:د|دكتور|دكتورة|dr)\.?\s*/i, "").replace(/\s+/g, " ").trim();
            if (!bare)
                return false;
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
                if (falseDenial)
                    stripped.push(`doctor_denial_false:${String(falseDenial).trim()}`);
                continue;
            }
            for (const match of toAsciiDigits(sentence).matchAll(DOCTOR_MENTION)) {
                const bare = match[1].replace(/\s+/g, " ").trim();
                if (NOT_A_DOCTOR_NAME_AR.has(foldArabic(bare)))
                    continue;
                if (!onRoster(bare))
                    stripped.push(`doctor:${match[0].trim()}`);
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
            if (open)
                stripped.push(`closed_day:${day.key}`);
        }
    }
    // An address in the reply must be the clinic's own address.
    if (clinic?.address && clinic.address !== "not_recorded" && ADDRESS_CLAIM.test(foldArabic(reply))) {
        // Digits on both sides before the comparison: the clinic's address may be written ١٢٣ and the
        // reply 123, and a correct answer was discarded for that alone (2026-12-19, live window).
        // Any distinctive word of the address is enough: «شارع» and «street» are not distinctive, and a
        // reply about a different street shares none of the real ones.
        const generic = new Set(["شارع", "street", "road", "st", "the", "clinic", "العياده", "في", "at", "in"]);
        const words = toAsciiDigits(foldArabic(clinic.address)).split(/[\s,،]+/)
            .filter((word) => word.length >= 3 && /[\p{L}]/u.test(word) && !generic.has(word));
        const said = toAsciiDigits(foldArabic(reply));
        if (words.length && !words.some((word) => said.includes(word)))
            stripped.push("address_claim");
    }
    // A booking sentence the engine did not render may not name its own weekday or date: the live
    // build printed «غداً (السبت ٢٠ ديسمبر)» for Sunday 20 December (2026-12-19). Days the engine
    // itself rendered this turn (tool results, today) are the only ones allowed.
    if (!booked && !cancelled && timesInText(reply).length) {
        const allowedDays = new Set();
        for (const call of toolCalls) {
            const result = call.result;
            if (typeof result?.day === "string")
                allowedDays.add(result.day.slice(0, 10));
            for (const day of result?.days ?? [])
                if (typeof day?.day === "string")
                    allowedDays.add(day.day.slice(0, 10));
        }
        const allowedWeekdays = new Set([...allowedDays].flatMap((day) => [dateLabel(day, "ar"), dateLabel(day, "en")]));
        for (const named of daysNamed(reply)) {
            if (![...allowedWeekdays].some((label) => foldArabic(label).includes(foldArabic(named.label)))) {
                stripped.push(`day:${named.label}`);
            }
        }
    }
    for (const claim of closedWorldClaims(reply, clinic, toolCalls)) {
        if (!stripped.includes(claim))
            stripped.push(claim);
    }
    const catalogReply = !booked && !cancelled && options?.allowCatalogCorrection !== false &&
        clinic?.services && catalogCorrection(reply, clinic.services, lang);
    if (catalogReply)
        return { reply: catalogReply, stripped: [...stripped, "service_catalog_corrected"], replaced: true };
    if (!booked && !cancelled && unknownEnglishDoctor(reply, known)) {
        return { reply: ENGLISH_DOCTOR_UNKNOWN, stripped: [...stripped, "doctor_name_not_recorded"], replaced: true };
    }
    if (!booked && !cancelled && stripped.some((item) => item.startsWith("doctor:"))) {
        const list = known.join(lang === "ar" ? "، " : ", ");
        const note = lang === "ar" ? `الاسم ده مش موجود في قائمة دكاترة العيادة.${list ? ` الدكاترة المسجلين: ${list}.` : ""}`
            : `That name isn't on the clinic's doctor list.${list ? ` Doctors on the list: ${list}.` : ""}`;
        return { reply: note, stripped, replaced: true };
    }
    const missingPrice = unverifiedPrices.find(({ subject }) => subject?.price === "not_recorded")?.subject;
    if (!booked && !cancelled && missingPrice && stripped.every((item) => item.startsWith("price:"))) {
        const verified = [...new Map(quotedPrices.filter((item) => item.valid && item.subject?.currency)
                .map((item) => [item.subject.name, item.subject])).values()];
        const lines = verified.map((service) => `${lang === "en" ? (service.name_en?.trim() || service.name) : service.name}: ${money(service.price, service.currency, lang)}.`);
        const note = lang === "ar" ? `سعر ${missingPrice.name} مش مسجل عندنا.` : `We don't have a price on file for ${missingPrice.name}.`;
        return { reply: [...lines, note].join(" "), stripped, replaced: true };
    }
    if (!stripped.length)
        return { reply, stripped: [], replaced: false };
    const safe = lang === "ar"
        ? "معلش، مش عايز أقول حاجة مش متأكد منها. تحب أراجعلك المواعيد المتاحة؟"
        : "Sorry, I don't want to tell you something I'm not sure of. Shall I check the available times for you?";
    return { reply: safe, stripped, replaced: true };
}
/** One model-first turn: facts in, tools called, a reply that is checked before it leaves. */
function sameTypedPatient(text, hold, today) {
    if (!hold.name)
        return false;
    const normal = foldArabic(text).trim();
    const lead = /^(ايوه|ايوا|نعم|تمام|اكيد|صح|بالضبط|ماشي|yes|yeah|yep|correct|ok(?:ay)?)(?=$|[\s,،;؛])/iu.exec(normal);
    if (!lead || !isNameConfirmation(lead[1]))
        return false;
    let body = normal.slice(lead[0].length).replace(/^[\s,،;؛]+/u, "");
    const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const literal = (s) => new RegExp(`(?<![\\p{L}\\p{M}])${escape(s).replace(/\s+/g, "\\s+")}(?![\\p{L}\\p{M}])`, "iu");
    const ownName = literal(foldArabic(hold.name));
    if (!ownName.test(body))
        return false;
    body = body.replace(ownName, " ");
    body = body.replace(/(?<![\p{L}\p{M}])(?:اسمي|انا|my name is|i am|i['’]m)(?![\p{L}\p{M}])/iu, " ");
    if (!/[\p{L}\p{N}]/u.test(body))
        return true;
    // Strip only dates that resolve to the displayed day. A different or unrecognized date is not consent.
    const year = hold.day.slice(0, 4);
    const clock = hold.time;
    const arabic = /[\u0600-\u06FF]/u.test(normal);
    const date = new Date(`${hold.day}T00:00:00Z`);
    const label = foldArabic(dateLabel(hold.day, arabic ? "ar" : "en")).replace(/\s+\d{4}$/u, "");
    const rowDay = date.getUTCDate();
    const rowMonth = date.getUTCMonth() + 1;
    const monthName = label.split(/\s+/u).at(-1);
    const shortMonth = arabic ? monthName : monthName.slice(0, 3);
    const candidates = [hold.day, label, `${label} ${year}`, `${rowDay} ${monthName}`, `${rowDay} ${monthName} ${year}`,
        `${rowDay} ${shortMonth}`, `${rowDay} ${shortMonth} ${year}`];
    if (!arabic)
        candidates.push(`${monthName} ${rowDay}`, `${monthName} ${rowDay} ${year}`, `${shortMonth} ${rowDay}`, `${shortMonth} ${rowDay} ${year}`);
    // When both components fit both conventions, don't guess how the patient meant the slash date.
    if (arabic || rowDay > 12)
        candidates.push(`${rowDay}/${rowMonth}`, `${rowDay}/${rowMonth}/${year}`, `${rowDay}/${String(rowMonth).padStart(2, "0")}/${year}`);
    if (!arabic && rowDay > 12)
        candidates.push(`${rowMonth}/${rowDay}`, `${rowMonth}/${rowDay}/${year}`);
    for (const dateForm of [...new Set(candidates)].sort((a, b) => b.length - a.length)) {
        body = body.replace(literal(dateForm), " ");
    }
    for (const relative of RELATIVE_DAYS) {
        if (relative.words.test(body)) {
            const date = new Date(`${today}T00:00:00Z`);
            date.setUTCDate(date.getUTCDate() + relative.offset);
            if (date.toISOString().slice(0, 10) !== hold.day)
                return false;
            body = body.replace(relative.words, " ");
        }
    }
    // Numeric times and normal am/pm or Arabic time markers must normalize to the held clock.
    const stated = timesInText(body);
    if (stated.some(({ minutes }) => hhmm(minutes) !== clock) || stated.length > 1)
        return false;
    if (stated.length) {
        const raw = stated[0].raw;
        body = spellNumbers(body).replace(literal(raw), " ");
    }
    body = body.replace(/(?<![\p{L}\p{M}])(?:يوم|الساعه|ساعه|الميعاد|on|at)(?![\p{L}\p{M}])/giu, " ");
    return !/[\p{L}\p{N}]/u.test(body);
}
/** A name introduced anywhere in the message: «الساعة 10 الصبح، اسمي سلمى حسن». */
function introducedName(text) {
    const match = /(?:^|[\s،,؛;.])(?:اسمي|انا|my name is|i am|i['’]m)\s+([^،,؛;.؟?!]+)/iu.exec(text);
    const candidate = match?.[1]?.trim();
    return candidate && isValidPatientName(candidate) ? candidate : null;
}
/**
 * A bare hour is the clinic's clock, not a default (2026-12-23). «بكرة الساعة 5» and «بكرة الساعة
 * 5:20» at a clinic open 10-14 and 17-21 are the afternoon; reading them as AM put the patient on a
 * shut hour and made him repeat himself. The candidates are the hour and the hour plus twelve: the
 * ones that fall inside an open window of that day win, and when both do, the nearer to now wins.
 * The parsed value stands only when neither fits.
 */
function resolveBareHour(clinic, day, mention, now) {
    const marked = /(?:\d\s*(?:ص|م|صباح|مساء)|الصبح|العصر|بالليل|بليل|am|pm|morning|evening|afternoon|noon|midnight)/iu.test(mention.raw);
    if (marked)
        return mention.minutes;
    // An hour already past noon is a 24-hour clock the patient wrote himself («22:00»): never wrapped.
    if (mention.minutes >= 12 * 60)
        return mention.minutes;
    const plan = dayPlan(clinic, day);
    if (plan.closed || !plan.intervals.length)
        return mention.minutes;
    const toMin = (clock) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));
    const openAt = (m) => plan.intervals.some(([start, end]) => m >= toMin(start) && m < toMin(end));
    const base = mention.minutes % (12 * 60);
    const candidates = [base, base + 12 * 60].filter((m) => m < 24 * 60 && openAt(m));
    if (!candidates.length)
        return mention.minutes;
    if (candidates.length === 1)
        return candidates[0];
    const local = nowNaiveInZone(clinic.tz || "Africa/Cairo", now).slice(11, 16);
    const nowMinutes = toMin(local);
    return candidates.sort((a, b) => Math.abs(a - nowMinutes) - Math.abs(b - nowMinutes))[0];
}
function requestedSlotChange(text, today, original, resolveClock) {
    const wanted = text.split(/\s+(?:بدل(?:\s+من)?|instead of|rather than)\s+/iu)[0];
    const ascii = toAsciiDigits(wanted);
    const explicit = [...new Set(ascii.match(/(?<!\d)\d{4}-\d{2}-\d{2}(?!\d)/g) ?? [])];
    const weekdays = [...new Set(daysNamed(wanted).map(({ key }) => key))];
    const rel = RELATIVE_DAYS.find(({ words }) => words.test(foldArabic(wanted)));
    const mentions = timesInText(ascii.replace(/\d{4}-\d{2}-\d{2}/g, ""));
    const clocks = [...new Set(mentions.map((mention) => hhmm(mention.minutes)))];
    if (explicit.length > 1 || weekdays.length > 1 || clocks.length > 1)
        return "ambiguous";
    let day = explicit[0];
    if (day) {
        const date = new Date(`${day}T00:00:00Z`);
        if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day)
            return "ambiguous";
    }
    else if (rel || weekdays.length) {
        const date = new Date(`${today}T00:00:00Z`);
        if (rel)
            date.setUTCDate(date.getUTCDate() + rel.offset);
        else {
            const order = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
            date.setUTCDate(date.getUTCDate() + (order.indexOf(weekdays[0]) - date.getUTCDay() + 7) % 7);
        }
        day = date.toISOString().slice(0, 10);
    }
    const time = (resolveClock && mentions[0] ? hhmm(resolveClock(day ?? today, mentions[0])) : clocks[0]) ?? original.time;
    if ((day && day !== original.day) || time !== original.time)
        return { day: day ?? original.day, time };
    return null;
}
// Identify answers to the engine's own question before considering fresh intents.
const BOOKING_QUESTION = /(?:\b(?:which time|which day|what time|what day|what date)\b.*\b(?:booking|appointment|slot|was it|is it)\b|\b(?:this|that|my)\s+(?:appointment|booking|slot)\b|(?:الساعه كام|انهي يوم|امتي).*?(?:الموعد|الميعاد|الحجز)|(?:الميعاد|الموعد|الحجز)\s+(?:امتي|الساعه كام|يوم ايه))/iu;
const CLINIC_INFO_TOPIC = /(?:\b(?:address|insurance|parking|pay|payment|wheelchair|services?|walk-ins?|directions|contact|cancellation policy)\b|عنوان|تامين|باركنج|ركنه|الدفع|وسايل الدفع|خدمات|سياسه الالغاء)/iu;
const CANCEL_POLICY_ASK = /(?:\b(?:policy|fee|fees|penalty|how do i|what if|can i cancel anytime)\b|سياسه|رسوم|ازاي|طريقه|لو لغيت)/iu;
const ALREADY_BOOKED = /(?:\b(?:existing|already booked|confirmed)\b|(?:الحجز|ميعادي|موعدي)\s*(?:الموكد|المسجل|اللي اتحجز)|اللي\s*حجزته)/iu;
/**
 * Queue mode (2026-12-21): a clinic that runs on turns answers a patient who wants to come with a
 * number and an approximate arrival time, and answers "how many ahead of me" from the queue itself.
 * The estimate is position ahead times the clinic's own measured service time; when the clinic's
 * data cannot support one, the patient is told that in words rather than given an invented hour.
 */
function queueModeAnswer(args) {
    const { clinic, phone, folded, lang, now } = args;
    const show = (t) => args.clock12(t, lang);
    // An emergency never takes a queue number (2026-12-25, parent: «والدي بيتنزف» opened a walk-in
    // ticket in the same turn that sent him to A&E - a patient holding a number has been told to wait).
    if (/(?:نازف|نزيف|بينزف|بيتنزف|بتنزف|حادثة|مغمى|إغماء|اغماء|مكسور|كسر|حرق|اتحرق|وقع|طاح|دماغه|راسه|اتعور|اتعورت|بلع|شرق|كتمة|مش قادر (?:أ|ا|ي)تنفس|ضيق نفس|فقد الوعي|bleeding|blood|accident|fell|fallen|fainted|unconscious|injured|burn|burned|swallowed|choking|head injury|hit (?:his|her|their) head|can't breathe|cannot breathe|trouble breathing)/iu.test(folded)) {
        return null;
    }
    const wantsNumber = QUEUE_ASK.test(folded) || /(?:فاضل|باقي|بعد\s+كام|رقمي|دوري\s+وصل|وصل\s+دوري)/u.test(folded);
    const wantsToCome = BOOKING_DATE_INTENT.test(folded) || /(?:عايز|عاوز|أحب|محتاج|هيجي|هاجي|أجي|اجي|أحجز|احجز|ميعاد|دور|تذكرة|تذكره)/u.test(folded);
    const open = queueOpenNow(clinic, now);
    const { day } = queueNow(clinic, now);
    if (wantsNumber && !wantsToCome) {
        const ticket = ticketForPhone(clinic, phone, day);
        if (!ticket) {
            return lang === "ar"
                ? "مفيش لك رقم النهاردة. لو حابب تاخد دور قولّي «عايز أجي» وأنا أسجّلك رقم."
                : "You have no number today. Say \"I want to come\" and I will give you one.";
        }
        const ahead = aheadOf(ticket);
        const estimate = estimateClock(clinic, ticket, now);
        if (lang === "ar") {
            const count = ahead === 0 ? "مفيش حد قبلك في الطابور." : `فاضل قبلك ${ahead}.`;
            const when = estimate ? ` التقريب إن دورك ييجي الساعة ${show(estimate)}.` : " مش قادر أحدد وقت تقريبي دلوقتي، لكن هيتحسن كل ما الطابور يتحرك.";
            return `حضرتك رقم ${ticket.number}. ${count}${when}`;
        }
        const count = ahead === 0 ? "Nobody is ahead of you." : `${ahead} ahead of you.`;
        const when = estimate ? ` Your turn should be around ${show(estimate)}.` : " I cannot give an approximate time yet, but it improves as the queue moves.";
        return `You are number ${ticket.number}. ${count}${when}`;
    }
    if (!wantsToCome)
        return null;
    if (!open.open) {
        const hours = dayPlan(clinic, day).intervals.map(([start, end]) => lang === "ar"
            ? `من ${show(start)} لـ ${show(end)}` : `${show(start)} to ${show(end)}`).join(lang === "ar" ? "، و" : "; ");
        if (lang === "ar") {
            const when = open.opensAt ? `العيادة بتفتح الساعة ${show(open.opensAt)}.` : "العيادة مقفولة النهاردة.";
            return `${when}${hours ? ` مواعيد العمل: ${hours}.` : ""} أقدر أسجّل لك رقم أول ما تفتح، قولّي «عايز أجي» وقتها.`;
        }
        const when = open.opensAt ? `The clinic opens at ${show(open.opensAt)}.` : "The clinic is closed today.";
        return `${when}${hours ? ` Opening hours: ${hours}.` : ""} I can give you a number as soon as it opens.`;
    }
    const { ticket, created } = issueTicket(clinic, phone, null);
    const ahead = aheadOf(ticket);
    const estimate = estimateClock(clinic, ticket, now);
    const closing = open.closesAt;
    if (lang === "ar") {
        const lead = created ? `تمام، حضرتك رقم ${ticket.number}.` : `حضرتك مسجّل برقم ${ticket.number} خلاص.`;
        const count = ahead === 0 ? "مفيش حد قبلك." : `فاضل قبلك ${ahead}.`;
        const when = estimate
            ? ` التقريب إن دورك ييجي الساعة ${show(estimate)}.`
            : " مش قادر أحدد وقت تقريبي دلوقتي، لكن هيتحسن كل ما الطابور يتحرك.";
        const shut = closing ? ` العيادة بتقفل ${show(closing)}، والرقم بتاع النهاردة بس.` : "";
        return `${lead} ${count}${when}${shut} لو حبيت تعرف فاضل كام، اسألني «فاضل كام؟».`;
    }
    const lead = created ? `Done, you are number ${ticket.number}.` : `You already have number ${ticket.number}.`;
    const count = ahead === 0 ? "Nobody is ahead of you." : `${ahead} ahead of you.`;
    const when = estimate
        ? ` Your turn should be around ${show(estimate)}.`
        : " I cannot give an approximate time yet, but it improves as the queue moves.";
    const shut = closing ? ` The clinic closes at ${show(closing)}, and the number is for today only.` : "";
    return `${lead} ${count}${when}${shut} Ask me "how many ahead?" any time.`;
}
/**
 * The reply's language is the conversation's language, not one message's characters (2026-12-23,
 * live: a digits-only «5:20» flipped an Arabic conversation into English, so the confirmation read
 * «Move your appointment ... reply "Yes"» with an Arabic doctor name inside it). A message that
 * carries a language sets it; a message that carries none - digits, a bare time, an emoji, a single
 * letter - leaves it exactly where it was.
 */
function messageLanguage(text) {
    const arabic = (text.match(/[\u0600-\u06FF]/gu) ?? []).length;
    const latin = (text.match(/[A-Za-z]/gu) ?? []).length;
    if (arabic >= 2 && arabic >= latin)
        return "ar";
    if (latin >= 2)
        return "en";
    return null;
}
/**
 * A name comes from an answer to the name question or from an explicit self-introduction - never from
 * the words of the request sentence (2026-12-23, live: «I want to book a consultation tomorrow at 5
 * pm» became «Should I book for I want to ...», and the patient could not get out of it).
 */
const SELF_INTRO = /^\s*(?:(?:تمام|ايوه|أيوه|ايوا|ماشي|حاضر|yes|ok|okay)[،,]\s*)?(?:الاسم\s+الكامل\s+هو|الاسم\s+بالكامل|اسمي|أنا\s+اسمي|انا\s+اسمي|أنا|انا|my\s+full\s+name\s+is|my\s+name\s+is|my\s+name'?s|i\s+am|i['’]m)\s+(.+)$/iu;
function nameFromSelfIntro(text) {
    const match = SELF_INTRO.exec(text.trim());
    if (!match)
        return null;
    // «My name is Sarah and please book it» introduces Sarah, not the sentence around her.
    const afterIntro = match[1]
        .split(/(?:[،,;]\s*|\s+)(?:(?:and|so|then)\s+)?(?:(?:please|pls)\s+)?(?:book|reserve|confirm|schedule|احجز|احجزلي|احجزيلي|واحجزلي)(?=$|[^\p{L}\p{M}])/iu)[0];
    const candidate = afterIntro.replace(/[.،,!؟?؛;\s]+$/u, "").trim();
    // «اسمي سلمى أو نور» offers a choice, not a name: the patient is asked which.
    const offersChoice = /(?:^|[^\p{L}\p{M}])(?:أو|او|ولا|or)(?=$|[^\p{L}\p{M}])|[\/|]/iu.test(candidate);
    if (offersChoice)
        return null;
    return isValidPatientName(candidate) && !isBookingConversationNotName(candidate) ? candidate : null;
}
/** True only when the message reads as an answer to the name question, not as another request. */
function looksLikeNameAnswer(text, lastAssistant) {
    const intro = nameFromSelfIntro(text);
    if (intro)
        return true;
    const askedForName = /(?:اسم حضرتك|الحجز باسم مين|اسمك|name|whose name|under what name)/iu.test(lastAssistant);
    const clean = text.trim();
    return askedForName && isValidPatientName(clean) && !isBookingConversationNotName(clean) &&
        !/\b(?:book|reserve|appointment|consultation|tomorrow|today)\b|احجز|ميعاد|موعد|بكرة|النهارده/iu.test(clean);
}
export function conversationLanguage(text, history) {
    const own = messageLanguage(text);
    if (own)
        return own;
    for (let i = history.length - 1; i >= 0; i -= 1) {
        const seen = messageLanguage(String(history[i]?.content ?? ""));
        if (seen)
            return seen;
    }
    return "ar";
}
export async function runModelFirstTurn(clinic, phone, patientText, history, options = {}) {
    const now = options.now ?? new Date(engineNowMs());
    const facts = buildFactBlock(clinic, phone, history, now);
    const lang = conversationLanguage(patientText, history);
    const messages = [
        // The conversation's language, said plainly to the model: the templates already follow it, and a
        // free-written answer must too (2026-12-24, parent).
        { role: "system", content: `${SYSTEM_PROMPT}\n\n${renderFactBlock(facts)}\n\n${lang === "ar" ? "اكتب ردك بالعربي." : "Write your reply in English."}` },
        ...facts.conversation.map((turn) => ({ role: turn.role, content: turn.content })),
        { role: "user", content: patientText },
    ];
    const toolCalls = [];
    const turnId = options.turnId ?? `turn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const ctx = { clinicId: clinic.id, phone, turnId };
    const call = options.callModelImpl ?? callModel;
    let pending = readPendingModelBooking(options.pendingBooking);
    const candidateFromPatient = nameFromBookingSentence(patientText);
    const lastAsked = [...history].reverse().find((turn) => turn.role === "assistant")?.content ?? "";
    const introName = nameFromSelfIntro(patientText);
    const confirmName = (name) => lang === "ar" ? `أسجل الحجز باسم 「${name}」؟` : `Should I put the booking under 「${name}」?`;
    const nameRequest = lang === "ar" ? "ممكن اسم حضرتك عشان أكمل الحجز؟" : "Could I have your name to complete the booking?";
    const shownDate = (day, locale = lang) => {
        const label = dateLabel(day, locale);
        return label.endsWith(day.slice(0, 4)) ? label : `${label} ${day.slice(0, 4)}`;
    };
    const shownDoctor = (doctor, locale = lang) => locale === "ar"
        ? (doctor ? ` مع ${doctor}` : " من غير تحديد دكتور")
        : (doctor ? ` with ${doctor}` : " with no specific doctor");
    const confirmSlot = (hold, locale = lang) => {
        // The name is asked once, in one question (2026-12-24, live: «reply "Yes," followed by your full
        // name» after the name was already given). A hold that already carries a valid name confirms
        // with the plain yes.
        const simple = hold.source === "engine_offer" || Boolean(hold.name && isValidPatientName(hold.name));
        const day = shownDate(hold.day, locale);
        const doctor = shownDoctor(hold.doctor, locale);
        return locale === "ar"
            ? `تحب أحجز باسم ${hold.name} يوم ${day} الساعة ${clock12(hold.time, locale)}${doctor}؟ ${simple ? "لو مناسب، رد بـ «أيوه»." : "لو مناسب، رد بـ «أيوه،» وبعدها اسم حضرتك الكامل."}`
            : `Should I book for ${hold.name} on ${day} at ${clock12(hold.time, locale)}${doctor}? ${simple ? 'If so, reply "Yes."' : 'If so, reply "Yes," followed by your full name.'}`;
    };
    /**
     * The confirmation for a *move* of an existing booking (2026-12-23): both ends are named, and the
     * patient's yes moves that row. A reschedule is answered by the engine, never handed to the team.
     */
    const confirmMove = (hold, locale = lang) => {
        const from = hold.originalStart
            ? `${shownDate(hold.originalStart.slice(0, 10), locale)} ${clock12(hold.originalStart.slice(11, 16), locale)}`
            : (locale === "ar" ? "موعدك الحالي" : "your current appointment");
        const to = `${shownDate(hold.day, locale)} ${clock12(hold.time, locale)}${shownDoctor(hold.doctor, locale)}`;
        return locale === "ar"
            ? `أحوّل موعدك من ${from} لـ ${to}؟ موعدك الحالي زي ما هو لحد ما تأكد، رد بـ «أيوه».`
            : `Move your appointment from ${from} to ${to}? Your current appointment stays as it is until you confirm - reply "Yes".`;
    };
    const confirmationFor = (hold, locale = lang) => hold.rescheduleOf ? confirmMove(hold, locale) : confirmSlot(hold, locale);
    const stop = (reply, hold) => ({ reply, toolCalls, pendingBooking: hold, appointmentId: null, cancelled: false, providerFailed: false, engineAuthored: true, stripped: [] });
    /**
     * One answer for a time that cannot be booked as asked: shut (outside every open window, before the
     * first, between two, or after the last) or taken (inside a window, someone has it). Shared by the
     * engine route and the offered-slot route so the two can never disagree again (2026-12-19).
     */
    const notFree = (day, clock, slots) => {
        const plan = dayPlan(clinic, day);
        const inside = !plan.closed && plan.intervals.some(([start, end]) => clock >= start && clock < end);
        const near = inside ? nearestSlots(slots, clock) : acrossGap(slots, clock);
        const times = near.map((slot) => clock12(slot.time, lang));
        const label = listDayLabel(day, facts.today, lang);
        if (!inside) {
            const windows = plan.closed ? "" : plan.intervals.map(([start, end]) => lang === "ar"
                ? `من ${clock12(start, lang)} لـ ${clock12(end, lang)}` : `${clock12(start, lang)} to ${clock12(end, lang)}`)
                .join(lang === "ar" ? "، و" : "; ");
            // «بكرة الخميس» already carries the day, so «يوم» in front of it said the day twice
            // (2026-12-23, live probe: «العيادة مش فاتحة 3:00 م يوم بكرة الخميس»).
            const dayWord = /^(?:بكرة|النهارده|النهاردة|بعد بكرة|اليوم)/u.test(label) ? "" : "يوم ";
            const shut = lang === "ar"
                ? (plan.closed ? `العيادة مقفولة ${dayWord}${label}.` : `العيادة مش فاتحة ${clock12(clock, lang)} ${dayWord}${label}. مواعيد العمل: ${windows}.`)
                : (plan.closed ? `The clinic is closed on ${label}.` : `The clinic isn't open at ${clock12(clock, lang)} on ${label}. Opening hours: ${windows}.`);
            const offer = times.length ? (lang === "ar" ? ` أقرب مواعيد فاضية: ${times.join("، ")}. تحب أنهي واحد؟`
                : ` The nearest free times: ${times.join(", ")}. Which one would you like?`) : "";
            return { reply: shut + offer, ...(near.length ? { slots: near } : {}) };
        }
        if (!near.length) {
            return { reply: lang === "ar" ? `مفيش مواعيد فاضية يوم ${label}. تحب أراجع يوم تاني؟`
                    : `No free times are left on ${label}. Would you like another day?` };
        }
        return {
            reply: lang === "ar" ? `الـ ${clock12(clock, lang)} محجوز. أقرب مواعيد فاضية: ${times.join("، ")}. تحب أنهي واحد؟`
                : `${clock12(clock, lang)} is taken. The nearest free times: ${times.join(", ")}. Which one would you like?`,
            slots: near,
        };
    };
    const hello = greetingReply(patientText, lang);
    if (hello)
        return stop(hello, pending);
    // A patient closing the conversation gets a closing line, never an offer of times (2026-12-24,
    // parent: «thanks, that's all for now» three times out of three came back as "Sorry, I don't want to
    // tell you something I'm not sure of. Shall I check the available times for you?").
    const closing = /^(?:(?:thanks|thank\s+you|many\s+thanks|ok(?:ay)?|تمام|طيب|شكرا(?:\s+جزيلا)?)[\s,.!،…\p{M}]*)?(?:that'?s\s+(?:all|it)(?:\s+for\s+now)?|nothing\s+else|no\s+that'?s\s+all|all\s+for\s+now|bye|goodbye|see\s+you|كده\s+تمام|كدة\s+تمام|خلاص\s+كده|مش\s+محتاج\s+(?:حاجة|حاجه)|تحت\s+أمرك|سلام)[\s.!،…?]*$/iu.test(patientText.trim());
    if (closing && !pending) {
        return stop(lang === "ar" ? "العفو، تحت أمرك في أي وقت." : "You're welcome - take care. Message me any time.", null);
    }
    const folded = foldArabic(patientText);
    const offered = readModelSlotOffer(options.slotOffer);
    const unfinished = Boolean(pending || offered);
    const cancelRequest = isCancelIntent(patientText) && !CANCEL_POLICY_ASK.test(folded);
    const mayCancelExisting = cancelRequest && ALREADY_BOOKED.test(folded);
    if (unfinished && cancelRequest && !mayCancelExisting) {
        return stop(lang === "ar" ? "تمام، وقفت طلب الحجز. ما حجزتش أي موعد للطلب ده."
            : "I've dropped this booking request. No appointment was booked for it.", null);
    }
    // «بكرة الساعة 3» is a booking request on its own: without a booking verb it used to fall to the
    // model, which then wrote the weekday itself and got it wrong (2026-12-19, live build).
    const dayAndClock = (daysNamed(patientText).length === 1 || RELATIVE_DAYS.some(({ words }) => words.test(folded))) &&
        timesInText(patientText.replace(/\d{4}-\d{2}-\d{2}/g, "")).length === 1;
    const bookingRequest = (BOOKING_DATE_INTENT.test(folded) || dayAndClock) && !isCancelIntent(patientText) && !isRescheduleIntent(patientText);
    const dateCandidate = bookingRequest && !MULTI_DATE_WINDOW.test(folded) && daysNamed(patientText).length <= 1
        ? parseTargetDate(toAsciiDigits(patientText), clinic.tz || "Africa/Cairo", now) : null;
    const askedBookingDay = dateCandidate && (!dateCandidate.rolledYear || dateCandidate.yearWritten) && (dateCandidate.candidates?.length ?? 0) <= 1
        ? dateCandidate.date : undefined;
    // A booking request from a phone that already holds a confirmed future appointment asks first,
    // before any read-back or name, whether to move it or book a second one (2026-12-23): the words
    // promised a new booking while the act was a move, and the patient learned it afterwards.
    if (!clinic.queue_mode && bookingRequest && facts.patient.has_appointment && !pending?.rescheduleOf) {
        const heldRow = getActiveAppointmentByPhone(phone, clinic.id);
        const requestMention = timesInText(patientText.replace(/\d{4}-\d{2}-\d{2}/g, ""))[0];
        if (heldRow && askedBookingDay && requestMention) {
            const wanted = hhmm(resolveBareHour(clinic, askedBookingDay, requestMention, now));
            const heldText = `${shownDate(String(heldRow.start_at).slice(0, 10), lang)} ${clock12(String(heldRow.start_at).slice(11, 16), lang)}`;
            const wantedText = `${shownDate(askedBookingDay, lang)} ${clock12(wanted, lang)}`;
            const asked = {
                phase: "replace_or_second", name: heldRow.name, day: askedBookingDay, time: wanted,
                doctor: heldRow.doctor_name ?? null, since: now.getTime(), source: "engine_offer",
                existingStart: String(heldRow.start_at), originalStart: String(heldRow.start_at),
                rescheduleOf: heldRow.id,
            };
            return stop(lang === "ar"
                ? `عندك حجز ${heldText}. تحب أغيّره لـ ${wantedText}، ولا أحجزلك ميعاد تاني؟`
                : `You already have an appointment on ${heldText}. Should I move it to ${wantedText}, or book you a second one?`, asked);
        }
    }
    // A reply that would repeat the last one while the patient's message changed is a defect signal,
    // not an answer: fall through to the model instead of sending it twice (2026-12-19, live loop).
    const lastAssistant = [...history].reverse().find((turn) => turn.role === "assistant")?.content ?? "";
    const lastUser = [...history].reverse().find((turn) => turn.role === "user")?.content ?? "";
    // Never the same words twice in a row, except a booking read-back or list that carries a clock
    // time: repeating that is how a patient re-reads what they are agreeing to. Everything else that
    // would repeat falls through to the model, because a patient repeating himself is stuck, not served
    // (2026-12-19, live loop: three turns, one sentence).
    // Only a repeated *question* is a loop: an answer that restates the catalog is allowed to repeat,
    // and a booking read-back carries a clock and is how the patient re-reads what they agreed to.
    const repeatsLast = (reply) => reply.trim() !== "" && reply === lastAssistant &&
        /[؟?]\s*$/u.test(reply) && !/\d{1,2}:\d{2}/u.test(reply);
    // A reschedule is a booking request, so it is answered by the engine and never handed to the team
    // (2026-12-23, live: moving a booking onto a taken 19:00 was answered «فريق العيادة هيرد عليك»).
    // The same function that answers a taken or shut booking answers this, and the current row is
    // untouched until the patient confirms the move.
    if (!clinic.queue_mode && isRescheduleIntent(patientText) && !isCancelIntent(patientText) &&
        facts.patient.has_appointment && facts.patient.appointment) {
        const active = getActiveAppointmentByPhone(phone, clinic.id);
        const clockMention = timesInText(patientText.replace(/\d{4}-\d{2}-\d{2}/g, ""))[0];
        const moveDayParsed = parseTargetDate(toAsciiDigits(patientText), clinic.tz || "Africa/Cairo", now);
        const clockMinutes = clockMention && moveDayParsed
            ? resolveBareHour(clinic, moveDayParsed.date, clockMention, now) : clockMention?.minutes;
        const clock = clockMinutes === undefined ? undefined : { minutes: clockMinutes };
        // The booking branch excludes reschedules, so this route reads the day itself.
        const parsedMove = parseTargetDate(toAsciiDigits(patientText), clinic.tz || "Africa/Cairo", now);
        const moveDay = parsedMove && (!parsedMove.rolledYear || parsedMove.yearWritten) && (parsedMove.candidates?.length ?? 0) <= 1
            ? parsedMove.date : null;
        if (active && moveDay && clock) {
            const day = moveDay;
            const time = hhmm(clock.minutes);
            const slots = listAvailableSlots(day, clinic, active.doctor_name ?? null);
            const free = slots.some((slot) => slot.start_at.slice(11, 16) === time);
            // The move stays pending through a shut or taken answer (2026-12-23, live): a patient who
            // names another time after «مش فاتحة» must still be moving her booking, not starting a new one.
            const carried = {
                phase: "slot_confirmation", name: active.name, day, time,
                doctor: active.doctor_name ?? null, since: now.getTime(), source: "engine_offer",
                rescheduleOf: active.id, originalStart: active.start_at,
            };
            if (!free) {
                const offered = slots.map((slot) => ({ day, time: slot.start_at.slice(11, 16), doctor: active.doctor_name ?? null }));
                return stop(notFree(day, time, offered).reply, carried);
            }
            const hold = {
                phase: "slot_confirmation", name: active.name, day, time,
                doctor: active.doctor_name ?? null, since: now.getTime(), source: "engine_offer",
                rescheduleOf: active.id, originalStart: active.start_at,
            };
            return stop(confirmMove(hold), hold);
        }
        const hours = weekHoursText(clinic, lang, facts.today);
        const carried = {
            phase: "slot_confirmation", name: active?.name ?? "", day: facts.today,
            time: active ? String(active.start_at).slice(11, 16) : "00:00",
            doctor: active?.doctor_name ?? null, since: now.getTime(), source: "engine_offer",
            rescheduleOf: active?.id, originalStart: active ? String(active.start_at) : undefined,
        };
        return stop([hours, lang === "ar" ? "تحب تنقل موعدك لأنهي يوم وساعة؟" : "Which day and time would you like to move it to?"]
            .filter(Boolean).join("\n"), active ? carried : null);
    }
    // A vague week is not a slot list (2026-12-23, live: «عايز أحجز الأسبوع الجاي» printed three days
    // with three times each). A general request gets the working hours and one question about the day.
    const VAGUE_WEEK = /(?:الاسبوع|الأسبوع|اسبوع|الشهر الجاي|الشهر القادم|\bnext week\b|\bthis week\b|\bnext month\b)/iu;
    // A bare «عايز أحجز» - the whole message, nothing else - starts a booking (2026-12-24, live: it hit
    // the "not sure" guard and the patient had to say it twice). Deliberately narrow: anything that
    // carries a day, a time, a name or a second request never reaches this line.
    const bareBookingAsk = /^\s*(?:لو\s+سمحت[،,]?\s*)?(?:(?:أنا\s+)?(?:عايز|عاوز|عايزة|عاوزة|محتاج|محتاجة|ممكن|أقدر|اقدر)\s+)?(?:أحجز|احجز|أحجزلي|احجزلي|أحجز\s+عندكم|book|i\s+want\s+to\s+book|can\s+i\s+book)\s*[.!؟?]*\s*$/iu.test(patientText) &&
        !timesInText(patientText).length && !daysNamed(patientText).length && !askedBookingDay && !introName && !candidateFromPatient;
    if (!clinic.queue_mode && bareBookingAsk) {
        const hours = weekHoursText(clinic, lang, facts.today);
        return stop([hours, lang === "ar" ? "تحب أنهي يوم؟" : "Which day would you like?"].filter(Boolean).join("\n"), null);
    }
    if (!clinic.queue_mode && VAGUE_WEEK.test(folded) && !timesInText(patientText).length && !askedBookingDay &&
        (BOOKING_DATE_INTENT.test(folded) || /(?:أحجز|احجز|موعد|ميعاد|book)/iu.test(folded))) {
        const hours = weekHoursText(clinic, lang, facts.today);
        return stop([hours, lang === "ar" ? "تحب أنهي يوم؟" : "Which day would you like?"].filter(Boolean).join("\n"), null);
    }
    if (clinic.queue_mode) {
        // A queue clinic answers a patient who wants to come with a number and an approximate time, and
        // answers his position from the queue. It never sees slots, read-backs or confirmations.
        const queueReply = queueModeAnswer({ clinic, phone, text: patientText, folded, lang, now, clock12 });
        if (queueReply)
            return stop(queueReply, null);
    }
    if (!clinic.queue_mode && QUEUE_ASK.test(folded)) {
        // No queue number exists to read, so say that plainly and offer the two real options. Never a
        // staff handoff for a question the patient asked about his own place in line (2026-12-20).
        return stop(lang === "ar"
            ? "مفيش أرقام دور على الواتساب. لو حضرتك حاجز عندنا أقدر أقولك ميعادك، ولو محتاج حد من الفريق قولّي وأنا أوصّل رسالتك."
            : "There are no queue numbers on WhatsApp. If you have a booking I can tell you its time, and if you need the team I can pass your message on.", null);
    }
    const details = clinicDetailsAnswer(patientText, clinic, lang, facts.today);
    if (details && !repeatsLast(details))
        return stop(details, null);
    const week = weeklyHoursAnswer(patientText, clinic, lang, facts.today);
    if (week)
        return stop(week, null);
    const hoursOut = {};
    const hours = clinicHoursAnswer(patientText, clinic, facts.now, now, lang, askedBookingDay, hoursOut);
    if (hours) {
        // A closed day is not a dead end. The redirect already asks whether to book the next open day, so
        // it carries the same pending structure a normal booking creates - the next open day at the hour
        // asked, with the resolved doctor - and the ordinary approval branch completes it on a bare yes
        // (2026-12-24, live: the English flow asked twice and only "Yes, Sara" worked).
        const askedDay = askedBookingDay ?? facts.today;
        const askedClock = [...new Set(timesInText(patientText.replace(/\d{4}-\d{2}-\d{2}/g, ""))
                .map((mention) => hhmm(resolveBareHour(clinic, askedDay, mention, now))))][0];
        if (hoursOut.nextOpenDay && askedClock && !isRescheduleIntent(patientText)) {
            const known = candidateFromPatient?.candidate ?? introducedName(patientText) ?? null;
            const soleDoctor = clinic.doctors?.length === 1 ? clinic.doctors[0].name : null;
            const hold = { day: hoursOut.nextOpenDay, time: askedClock, doctor: soleDoctor,
                phase: known ? "slot_confirmation" : "name", name: known, since: now.getTime(), source: "engine_offer" };
            return stop(hours, hold);
        }
        return stop(hours, null);
    }
    const specialties = specialtyAnswer(patientText, clinic, lang);
    if (specialties)
        return stop(specialties, null);
    const isPendingAnswer = Boolean(pending && (candidateFromPatient || isNameConfirmation(patientText) ||
        sameTypedPatient(patientText, pending, facts.today)));
    const unrelated = unfinished && !isPendingAnswer && !isRescheduleIntent(patientText) &&
        (CLINIC_INFO_TOPIC.test(folded) || isCatalogPriceTurn(patientText, facts.clinic.services) && !PRICE_TIME.test(folded) ||
            (QUESTION.test(patientText) && !BOOKING_QUESTION.test(folded) && !bookingRequest && !timesInText(patientText).length));
    const leftBooking = unrelated || unfinished && mayCancelExisting;
    if (leftBooking) {
        pending = null;
        messages.splice(1, 0, { role: "system", content: "The unfinished booking was dropped. Address the latest request only; do not resume the draft." });
    }
    if (!leftBooking && !pending && offered && now.getTime() >= offered.since && now.getTime() - offered.since <= 15 * 60_000 &&
        !isCancelIntent(patientText) && !isRescheduleIntent(patientText)) {
        const dates = new Set(offered.slots.map((slot) => slot.day));
        const saidYes = isNameConfirmation(patientText);
        const date = parseTargetDate(toAsciiDigits(patientText), clinic.tz || "Africa/Cairo", now);
        const oneDate = date && (!date.rolledYear || date.yearWritten) && daysNamed(patientText).length <= 1 &&
            (date.candidates?.length ?? 0) <= 1 ? date.date : null;
        // A time the patient repeats from the list has no marker of its own: «5:40» is the 5:40 PM the
        // bot just printed, resolved against that day's own windows (2026-12-23, live).
        const clockDay = oneDate ?? (dates.size === 1 ? [...dates][0] : facts.today);
        const clocks = [...new Set(timesInText(patientText.replace(/\d{4}-\d{2}-\d{2}/g, ""))
                .map((mention) => hhmm(resolveBareHour(clinic, clockDay, mention, now))))];
        const name = candidateFromPatient?.candidate ?? introducedName(patientText) ?? offered.candidateName;
        const matchingDoctors = [...new Set(offered.slots.map((slot) => slot.doctor).filter((name) => name && folded.includes(foldArabic(name))))];
        // A clock the patient names beats a bare yes or a name in the same message: "10:00، اسمي سلمى"
        // has already picked the time, and asking which time again is the extra question Ahmed flagged.
        const clockChoice = clocks.length === 1 && (oneDate || dates.size === 1)
            ? offered.slots.filter((slot) => slot.time === clocks[0] && (!oneDate || slot.day === oneDate) &&
                (!matchingDoctors.length || matchingDoctors.includes(slot.doctor))) : [];
        const choices = clockChoice.length ? clockChoice : saidYes || candidateFromPatient ? offered.slots : [];
        // A time the patient names that was not in the short list is checked, not refused (2026-12-19:
        // free means read it back and ask the name, taken means say so and show the nearest free ones).
        if (!choices.length && clocks.length === 1 && !isNameConfirmation(patientText)) {
            const day = oneDate ?? [...dates][0];
            const doctorsToTry = matchingDoctors.length ? matchingDoctors
                : [...new Set(offered.slots.filter((slot) => slot.day === day).map((slot) => slot.doctor))];
            for (const doctor of doctorsToTry.length ? doctorsToTry : [null]) {
                const live = checkTime(clinic, day, clocks[0], doctor, turnId, now);
                if (!live.ok)
                    continue;
                const known = candidateFromPatient?.candidate ?? introducedName(patientText) ?? offered.candidateName ?? null;
                const hold = { day, time: clocks[0], doctor, phase: known ? "slot_confirmation" : "name",
                    name: known, since: now.getTime(), source: "engine_offer" };
                const readBack = lang === "ar" ? `الميعاد ${clock12(clocks[0], lang)} يوم ${shownDate(day)}${shownDoctor(doctor)} فاضي.`
                    : `The appointment ${clock12(clocks[0], lang)} on ${shownDate(day, "en")}${shownDoctor(doctor, "en")} is free.`;
                return stop(known ? confirmSlot(hold) : `${readBack} ${lang === "ar" ? "الحجز باسم مين؟" : "Whose name should the booking be under?"}`, hold);
            }
            // The same decision as the engine route: shut hours are never reported as taken.
            const decided = notFree(day, clocks[0], offered.slots.filter((slot) => slot.day === day));
            if (decided.slots)
                return { ...stop(decided.reply, null), slotOffer: { ...offered, slots: decided.slots } };
            if (decided.reply)
                return stop(decided.reply, null);
        }
        if (saidYes || candidateFromPatient || choices.length) {
            if (choices.length === 1) {
                const slot = choices[0];
                const live = checkTime(clinic, slot.day, slot.time, slot.doctor, turnId, now);
                if (!live.ok)
                    return stop(lang === "ar" ? "الموعد ده مبقاش متاح. تحب أراجع مواعيد تانية؟"
                        : "That time is no longer available. Would you like me to check other times?", null);
                // The patient picked this time from the list the engine itself showed, so the tuple is
                // already theirs: their name goes straight into the one confirmation, and one yes writes it
                // (2026-12-19, Ahmed: three questions where one is needed).
                const hold = { ...slot, phase: name ? "slot_confirmation" : "name", name: name ?? null, since: now.getTime(), source: "engine_offer" };
                // The chosen time is read back before the name is asked for, the same as a time the patient
                // named directly: one sentence saying what will be booked.
                const readBack = lang === "ar" ? `الميعاد ${clock12(slot.time, lang)} يوم ${shownDate(slot.day)}${shownDoctor(slot.doctor)} فاضي.`
                    : `The appointment ${clock12(slot.time, lang)} on ${shownDate(slot.day, "en")}${shownDoctor(slot.doctor, "en")} is free.`;
                return stop(name ? confirmSlot(hold) : `${readBack} ${lang === "ar" ? "الحجز باسم مين؟" : "Whose name should the booking be under?"}`, hold);
            }
            const chooseDoctor = !saidYes && !candidateFromPatient && choices.length > 1 && clocks.length === 1;
            const question = chooseDoctor ? (lang === "ar" ? `الساعة ${clocks[0]} متاحة مع أكتر من دكتور. اكتب الساعة واسم الدكتور اللي يناسبك.`
                : `More than one doctor is available at ${clocks[0]}. Please reply with the time and the doctor's name.`) : dates.size === 1
                ? (lang === "ar" ? "أنهي ساعة من المواعيد اللي فوق تناسب حضرتك؟" : "Which time from the list works for you?")
                : (lang === "ar" ? "أنهي يوم وساعة من المواعيد اللي فوق يناسبوك؟" : "Which day and time from the list works for you?");
            const ack = candidateFromPatient?.candidate ? (lang === "ar" ? "شكراً. " : "Thanks. ") : "";
            const prior = facts.conversation.at(-1)?.content;
            const instructions = saidYes && prior?.includes(question)
                ? (lang === "ar" ? ` اختار الساعة واكتبها، مثلاً «${offered.slots[0].time}».` : ` Please type the time, for example ${offered.slots[0].time}.`)
                : "";
            return { ...stop(ack + question + instructions, null), slotOffer: { ...offered, ...(name ? { candidateName: name } : {}) } };
        }
    }
    if (pending && now.getTime() - pending.since > 15 * 60_000) {
        // An old draft does not swallow a fresh request: «بكرة الساعة 6» after a stale pending must be
        // read as the new time it is, not answered with "tell me the day and time again" (2026-12-19).
        if (!dayAndClock && !BOOKING_DATE_INTENT.test(folded)) {
            return stop(lang === "ar" ? "ممكن تقولّي اليوم والساعة اللي تحب تحجز فيهم من جديد؟" : "What day and time would you like to book?", null);
        }
        pending = null;
    }
    if (pending && QUESTION.test(patientText) && BOOKING_QUESTION.test(folded) && !isRescheduleIntent(patientText) &&
        !requestedSlotChange(patientText, facts.today, pending)) {
        const where = shownDoctor(pending.doctor);
        return stop(lang === "ar" ? `الموعد المقترح يوم ${shownDate(pending.day)} الساعة ${pending.time}${where}. لسه ما اتحجزش.`
            : `The proposed time is ${shownDate(pending.day)} at ${pending.time}${where}. It hasn't been booked yet.`, pending);
    }
    if (pending && /^(?:no|لا|لأ|مش صح)[.!؟?]?$/iu.test(patientText.trim())) {
        return pending.phase === "slot_confirmation"
            ? stop(lang === "ar" ? "تمام، ما حجزتش الموعد." : "Okay, I haven't booked it.", null)
            : stop(nameRequest, { ...pending, phase: "name", name: null });
    }
    if (pending?.phase === "name_confirmation" && isNameConfirmation(patientText)) {
        // This yes confirms only the name. The tool proposal is not patient approval of the slot.
        return stop(confirmSlot(pending), { ...pending, phase: "slot_confirmation" });
    }
    // The engine asked whether to move the held booking or book a second one; only the patient's own
    // answer decides, and neither happens before it (2026-12-23).
    if (pending?.phase === "replace_or_second") {
        const p = pending;
        // «أيوه» is the word this build teaches for "go ahead", so it resolves the question as a move
        // (2026-12-23, probe: it re-asked the same question forever and the row never moved).
        const wantsMove = /(?:غيّر|غير|أغيّر|اغير|حوّل|حول|change|move|^(?:أيوه|ايوه|أيوة|ايوة|أيوا|ايوا|نعم|تمام|موافق|yes|yep|yeah|ok|okay)[!.،,\s]*$)/iu.test(folded.trim());
        const wantsSecond = /(?:تاني|تانية|جديد|جديدة|كمان|second|another|new one|new)/iu.test(folded);
        const target = { day: p.day, time: p.time, doctor: p.doctor };
        if (wantsSecond && !wantsMove) {
            const args = { name: p.name, ...target, allow_existing: true };
            const booked = runClinicTool("book_appointment", args, ctx);
            toolCalls.push({ name: "book_appointment", args, result: booked });
            if (booked.ok && booked.appointment_id) {
                const receipt = lang === "ar"
                    ? `تم الحجز باسم ${p.name} يوم ${shownDate(booked.day)} الساعة ${clock12(booked.time, lang)}${shownDoctor(booked.doctor)}.`
                    : `Booked for ${p.name} on ${shownDate(booked.day, "en")} at ${clock12(booked.time, lang)}${shownDoctor(booked.doctor, "en")}.`;
                return { ...stop(receipt, null), appointmentId: booked.appointment_id };
            }
            return stop(lang === "ar" ? "الموعد التاني ما اتحجزش. تحب نراجع المواعيد المتاحة؟" : "The second appointment wasn't booked. Would you like to check other times?", null);
        }
        if (wantsMove) {
            const args = { appointment_id: p.rescheduleOf ?? "", day: p.day, time: p.time };
            const moved = runClinicTool("reschedule_appointment", args, ctx);
            toolCalls.push({ name: "reschedule_appointment", args, result: moved });
            if (moved.ok) {
                const mDay = moved.day ?? p.day;
                const mTime = moved.time ?? p.time;
                const mDoctor = moved.doctor ?? p.doctor ?? null;
                const receipt = lang === "ar"
                    ? `تم تغيير الموعد لـ ${shownDate(mDay)} الساعة ${clock12(mTime, lang)}${shownDoctor(mDoctor)}.`
                    : `Moved your appointment to ${shownDate(mDay, "en")} at ${clock12(mTime, lang)}${shownDoctor(mDoctor, "en")}.`;
                return { ...stop(receipt, null), appointmentId: moved.appointment_id ?? p.rescheduleOf ?? null };
            }
            return stop(lang === "ar" ? "الموعد ما اتغيرش. تحب نراجع المواعيد المتاحة؟" : "The appointment wasn't moved. Would you like to check other times?", null);
        }
        const held = p.existingStart ? `${shownDate(p.existingStart.slice(0, 10), lang)} ${clock12(p.existingStart.slice(11, 16), lang)}` : "";
        return stop(lang === "ar"
            ? `عندك حجز ${held}. تحب أغيّره للساعة ${clock12(p.time, lang)}، ولا أحجزلك ميعاد تاني؟`
            : `You already have an appointment on ${held}. Should I move it to ${clock12(p.time, lang)}, or book you a second one?`, p);
    }
    // A list of offered times is a question, so «أيوه» cannot pick one (2026-12-23): the patient is
    // asked which, and only a named or numbered time confirms a slot.
    const lastWasOfferList = /(?:أقرب مواعيد فاضية|nearest free times|تحب أنهي واحد|Which one would you like)/iu.test([...history].reverse().find((turn) => turn.role === "assistant")?.content ?? "");
    const bareYes = /^(?:أيوه|ايوه|أيوة|ايوة|أيوا|ايوا|نعم|تمام|موافق|yes|yep|yeah|ok|okay)[!.،,\s]*$/iu.test(patientText.trim());
    if (pending?.phase === "slot_confirmation" && lastWasOfferList && bareYes) {
        const offered = readModelSlotOffer(options.slotOffer)?.slots ?? [];
        const times = offered.map((slot) => clock12(slot.time, lang)).join(lang === "ar" ? "، " : ", ");
        return stop(lang === "ar"
            ? `أنهي ميعاد تحب${times ? `: ${times}` : ""}؟ اكتب الساعة اللي تناسبك وأنا أظبطها.`
            : `Which time would you like${times ? `: ${times}` : ""}? Tell me the hour and I'll set it.`, pending);
    }
    // A confirmation is only ever built for a slot this turn's own check says is free (2026-12-23).
    // Only an approval is re-checked here: a patient naming a different time is changing the slot, not
    // confirming the stored one.
    const heldForApproval = pending;
    const approving = heldForApproval?.phase === "slot_confirmation" &&
        (bareYes || sameTypedPatient(patientText, heldForApproval, facts.today));
    if (approving && pending) {
        const held = pending;
        const live = checkTime(clinic, held.day, held.time, held.doctor, turnId, now);
        if (!live.ok) {
            const slots = listAvailableSlots(held.day, clinic, held.doctor ?? null)
                .map((slot) => ({ day: held.day, time: slot.start_at.slice(11, 16), doctor: held.doctor ?? null }));
            const verdict = notFree(held.day, held.time, slots);
            return stop(verdict.reply, { ...held, since: now.getTime() });
        }
    }
    // A correction replaces (2026-12-23): «My name is Sara» after a wrong value overwrites it and the
    // confirmation is read again with the new name.
    if (pending?.phase === "slot_confirmation" && introName && introName !== pending.name) {
        const corrected = { ...pending, name: introName, since: now.getTime() };
        return stop(confirmationFor(corrected), corrected);
    }
    const typedApproval = pending?.phase === "slot_confirmation" && sameTypedPatient(patientText, pending, facts.today);
    if (pending?.phase === "slot_confirmation" && pending.source === "engine_offer" &&
        (typedApproval || /^(?:yes|yep|yeah|ايوه|ايوا|نعم|موافق)[!.،,\s]*$/iu.test(folded.trim()))) {
        if (!pending.name || !isValidPatientName(pending.name) || isBookingConversationNotName(pending.name)) {
            return stop(nameRequest, { ...pending, phase: "name", name: null });
        }
        const previous = facts.conversation.at(-1);
        if (previous?.role !== "assistant" || ![confirmationFor(pending, "ar"), confirmationFor(pending, "en")].includes(previous.content)) {
            return stop(confirmationFor(pending), { ...pending, since: now.getTime() });
        }
        if (pending.rescheduleOf) {
            // A move is the same decision as a booking: the engine checks the slot, then moves the row.
            const args = { appointment_id: pending.rescheduleOf, day: pending.day, time: pending.time };
            const moved = runClinicTool("reschedule_appointment", args, ctx);
            toolCalls.push({ name: "reschedule_appointment", args, result: moved });
            if (!moved.ok) {
                return stop(lang === "ar" ? "الموعد ما اتغيرش. تحب نراجع المواعيد المتاحة؟" : "The appointment wasn't moved. Would you like to check other times?", null);
            }
            const day = shownDate(moved.day ?? pending.day);
            const receipt = lang === "ar"
                ? `تم تغيير الموعد لـ ${day} الساعة ${clock12(moved.time ?? pending.time, lang)}${shownDoctor(moved.doctor ?? pending.doctor)}.`
                : `Moved your appointment to ${shownDate(moved.day ?? pending.day, "en")} at ${clock12(moved.time ?? pending.time, lang)}${shownDoctor(moved.doctor ?? pending.doctor, "en")}.`;
            return { ...stop(receipt, null), appointmentId: moved.appointment_id ?? pending.rescheduleOf };
        }
        // One confirmed future appointment per phone (2026-12-23), but never a silent move: a patient who
        // asks to book again may want a second appointment (another service, a child, a follow-up). So the
        // engine asks once, naming both options, and neither happens until he answers.
        const held = pending.rescheduleOf ? null : getActiveAppointmentByPhone(phone, clinic.id);
        if (held) {
            const p = pending;
            const heldText = `${shownDate(String(held.start_at).slice(0, 10), lang)} ${clock12(String(held.start_at).slice(11, 16), lang)}`;
            const asked = {
                ...p, phase: "replace_or_second", existingStart: String(held.start_at),
                originalStart: String(held.start_at), rescheduleOf: p.rescheduleOf,
            };
            return stop(lang === "ar"
                ? `عندك حجز ${heldText}. تحب أغيّره للساعة ${clock12(p.time, lang)}، ولا أحجزلك ميعاد تاني؟`
                : `You already have an appointment on ${heldText}. Should I move it to ${clock12(p.time, lang)}, or book you a second one?`, asked);
        }
        const args = { name: pending.name, day: pending.day, time: pending.time, doctor: pending.doctor };
        const outcome = runClinicTool("book_appointment", args, ctx);
        toolCalls.push({ name: "book_appointment", args, result: outcome });
        if (!outcome.ok || !outcome.appointment_id) {
            return stop(lang === "ar" ? "الموعد ما اتحجزش. تحب نراجع المواعيد المتاحة؟" : "That appointment wasn't booked. Would you like to check other times?", null);
        }
        const day = shownDate(outcome.day);
        const doctor = shownDoctor(outcome.doctor);
        const receipt = lang === "ar" ? `تم الحجز باسم ${pending.name} يوم ${day} الساعة ${clock12(outcome.time, lang)}${doctor}.`
            : `Booked for ${pending.name} on ${day} at ${clock12(outcome.time, lang)}${doctor}.`;
        return { ...stop(receipt, null), appointmentId: outcome.appointment_id };
    }
    const provided = pending && pending.phase !== "slot_confirmation"
        ? (introName ?? (candidateFromPatient?.candidate && looksLikeNameAnswer(patientText, lastAsked) ? candidateFromPatient.candidate
            : looksLikeNameAnswer(patientText, lastAsked) ? patientText.trim() : null))
        : null;
    if (pending && provided) {
        // A time chosen from the engine's own list is already the patient's choice, so their name goes
        // into the single confirmation instead of a separate "record it under this name?" question.
        const next = pending.source === "engine_offer"
            ? { ...pending, phase: "slot_confirmation", name: provided, since: now.getTime() }
            : { ...pending, phase: "name_confirmation", name: provided };
        return stop(next.phase === "slot_confirmation" ? confirmSlot(next) : confirmName(provided), next);
    }
    // Price answers, including confirmations of the patient's quote, are owned by the catalog.
    // Do not run the provider (or its booking tools) on this path.
    const split = splitCatalogAndRoster(patientText, clinic, lang);
    const previousPrice = options.catalogPriceContext;
    // The price answer follows the conversation's language, like every other line (2026-12-23, live:
    // «How much is the consultation?» in an English thread answered «كشف تجريبي: 100 EGP»).
    const priceLang = lang;
    const catalog = split.price
        ? catalogPriceReply(split.price, facts.clinic.services, priceLang, previousPrice, options.previousReplyWasPrice, (name) => serviceLabel(clinic, name, priceLang))
        : null;
    // A message that reports someone in trouble now is not answered with the roster or the price list
    // (2026-12-25, parent: "my son hit his head and needs a doctor" was answered with the doctors on
    // the clinic's list). It goes to the emergency path instead.
    const emergencyWords = /(?:نازف|نزيف|بينزف|بيتنزف|بتنزف|حادثة|مغمى|إغماء|اغماء|مكسور|كسر|حرق|اتحرق|وقع|طاح|دماغه|راسه|اتعور|اتعورت|بلع|شرق|كتمة|مش قادر يتنفس|أتنفس|اتنفس|أخذ نفسي|اخد نفسي|أخد نفسي|مش قادر أخد نفس|مش قادر اخد نفس|نفسي واقف|نفسى واقف|ضيق نفس|فقد الوعي|bleeding|blood|accident|fell|fallen|fainted|unconscious|injured|burn|burned|swallowed|choking|head injury|can't breathe|cannot breathe|trouble breathing)/iu.test(patientText);
    if ((catalog || split.roster.length) && !typedApproval && !emergencyWords) {
        // A message that asks for two things gets both: a price question with no service named is
        // answered with the address and hours it also asked for, then the one question
        // (2026-12-19, live loop: «العنوان والاسعار» was answered with the price question alone).
        const namedService = split.price ? serviceMentions(serviceFold(split.price), facts.clinic.services).length > 0 : false;
        const alsoAsks = ADDRESS_ASK.test(folded) || CLINIC_HOURS_ASK.test(folded);
        let reply = [catalog?.reply, ...split.roster].filter(Boolean).join("\n");
        if (catalog && !namedService && alsoAsks) {
            const address = clinic.address && clinic.address !== "not_recorded" ? clinic.address.trim() : null;
            const addressLine = address ? (lang === "ar" ? `العيادة في ${address}.` : `The clinic is at ${address}.`) : null;
            const week = weekHoursText(clinic, lang, facts.today);
            reply = [addressLine, week, catalog.reply].filter(Boolean).join("\n");
        }
        if (!repeatsLast(reply)) {
            return { ...stop(reply, pending), catalogPriceReply: true, catalogPriceContext: catalog?.query };
        }
    }
    if (pending?.phase === "slot_confirmation" && !typedApproval) {
        const change = requestedSlotChange(patientText, facts.today, pending, (day, mention) => resolveBareHour(clinic, day, mention, now));
        if (change === "ambiguous")
            return stop(lang === "ar" ? "أنهي يوم وساعة تحب أحجزهم؟" : "Which day and time should I check?", pending);
        if (change) {
            const next = { ...pending, ...change, since: now.getTime() };
            const availability = checkTime(clinic, next.day, next.time, next.doctor, turnId, now);
            if (!availability.ok)
                return stop(lang === "ar" ? "الموعد الجديد مش متاح للحجز. تحب أراجع وقت تاني؟" : "That new time can't be booked. Would you like me to check another time?", pending);
            return stop(confirmationFor(next), next);
        }
        if (pending.source === "engine_offer") {
            return stop(lang === "ar" ? "ما حجزتش الموعد. للتأكيد، رد بـ «أيوه»، أو قولّي لو تحب تغيّر الموعد."
                : 'I have not booked the appointment. Reply "Yes" to confirm, or tell me what you want to change.', pending);
        }
        // A legacy model proposal still requires the patient to type their own name.
        return stop(lang === "ar" ? "ممكن تأكد وتقول اسم حضرتك الكامل قبل الحجز؟" : "Could you confirm and give your own full name before I book?", pending);
    }
    if (pending && pending.phase !== "slot_confirmation") {
        // The patient's own words win over the time the hold carries (2026-12-24, live twice: after a
        // closed-day redirect, «السبت الساعة 6:20 مساءً» was answered with the window's opening 5:00). If
        // the reply names a day and a time, that is the request; the hours just printed are not.
        const hold = pending;
        if (hold.source === "engine_offer") {
            const change = requestedSlotChange(patientText, facts.today, hold, (day, mention) => resolveBareHour(clinic, day, mention, now));
            if (change === "ambiguous") {
                return stop(lang === "ar" ? "أنهي يوم وساعة تحب أحجزهم؟" : "Which day and time should I check?", hold);
            }
            if (change)
                pending = { ...hold, ...change, since: now.getTime() };
        }
        // A repeated or unclear answer still shows what is being booked: the read-back carries day,
        // date, weekday, time and doctor, never a bare "what is your name?" (2026-12-19, probe).
        const readBack = lang === "ar"
            ? `الميعاد ${clock12(pending.time, lang)} يوم ${shownDate(pending.day)}${shownDoctor(pending.doctor)} فاضي.`
            : `The appointment ${clock12(pending.time, lang)} on ${shownDate(pending.day, "en")}${shownDoctor(pending.doctor, "en")} is free.`;
        const ask = lang === "ar" ? "الحجز باسم مين؟" : "Whose name should the booking be under?";
        const needsName = pending.source === "engine_offer"
            ? (isNameConfirmation(patientText) ? (lang === "ar" ? `${readBack} لسه محتاج اسم حضرتك. ${ask}` : `${readBack} I still need your name. ${ask}`)
                : `${readBack} ${ask}`)
            : nameRequest;
        return stop(needsName, { ...pending, phase: "name", name: null });
    }
    if (askedBookingDay && !pending && !leftBooking) {
        const doctorWords = /(?:\b(?:doctor|dr\.)\s+|(?:دكتور(?:ه)?|د\.)\s+)([^،,؟?]+)/iu.exec(folded);
        const roster = (clinic.doctors ?? []).filter(({ name }) => name?.trim());
        const matchingDoctors = roster.filter(({ name }) => folded.includes(foldArabic(name)));
        // Do not substitute a different doctor or claim to have resolved one we could not recognize.
        if (!doctorWords || matchingDoctors.length === 1) {
            const doctors = matchingDoctors.length ? matchingDoctors.map(({ name }) => name)
                : roster.length ? roster.map(({ name }) => name) : [null];
            const days = doctors.flatMap((doctor) => {
                const result = checkAvailability(clinic, askedBookingDay, askedBookingDay, doctor);
                return result.ok ? result.days : [];
            });
            const period = requestedPeriod(patientText);
            const clocks = [...new Set(timesInText(patientText.replace(/\d{4}-\d{2}-\d{2}/g, ""))
                    .map((mention) => hhmm(resolveBareHour(clinic, askedBookingDay, mention, now))))];
            const inPeriod = ({ time }) => {
                const hour = Number(time.slice(0, 2));
                return !period || (period === "morning" ? hour < 12 : period === "afternoon" ? hour >= 12 && hour < 17 : hour >= 17);
            };
            const free = days.flatMap((row) => row.slots.map((slot) => ({ day: askedBookingDay, ...slot })));
            const dayLabel = listDayLabel(askedBookingDay, facts.today, lang);
            const dayHours = () => {
                const plan = dayPlan(clinic, askedBookingDay);
                if (plan.closed)
                    return lang === "ar" ? `العيادة مقفولة يوم ${dayLabel}.` : `The clinic is closed on ${dayLabel}.`;
                const windows = plan.intervals.map(([start, end]) => lang === "ar" ? `من ${clock12(start, lang)} لـ ${clock12(end, lang)}`
                    : `${clock12(start, lang)} to ${clock12(end, lang)}`).join(lang === "ar" ? "، و" : "; ");
                return lang === "ar" ? `العيادة فاتحة يوم ${dayLabel} ${windows}.` : `The clinic is open ${dayLabel} from ${windows}.`;
            };
            // A named time is checked, not listed (2026-12-19, Ahmed): free means the name is the only
            // thing left, taken means say so and show the nearest free times around it.
            if (clocks.length === 1) {
                const exact = free.filter((slot) => slot.time === clocks[0]);
                if (exact.length) {
                    const known = candidateFromPatient?.candidate ?? introducedName(patientText) ?? null;
                    const slot = exact[0];
                    const hold = { ...slot, phase: known ? "slot_confirmation" : "name", name: known,
                        since: now.getTime(), source: "engine_offer" };
                    const readBack = lang === "ar" ? `الميعاد ${clock12(slot.time, lang)} يوم ${shownDate(slot.day)}${shownDoctor(slot.doctor)} فاضي.`
                        : `The appointment ${clock12(slot.time, lang)} on ${shownDate(slot.day, "en")}${shownDoctor(slot.doctor, "en")} is free.`;
                    const askName = lang === "ar" ? "الحجز باسم مين؟" : "Whose name should the booking be under?";
                    return stop(known ? confirmSlot(hold) : `${readBack} ${askName}`, hold);
                }
                // A shut hour is not a taken hour: saying "someone else has it" sends the patient back to try
                // again at a time the clinic never works (2026-12-19, live probe).
                const decided = notFree(askedBookingDay, clocks[0], free);
                return decided.slots
                    ? { ...stop(decided.reply, null), slotOffer: { slots: decided.slots, since: now.getTime() } }
                    : stop(decided.reply, null);
            }
            // A window without a clock («بكرة الصبح») gets the nearest few inside it, still one day.
            if (period) {
                const inWindow = free.filter(inPeriod);
                const near = nearestSlots(inWindow, undefined);
                if (near.length) {
                    // The renderer trims and says more exist; the offer holds the times it showed.
                    const list = renderAvailability({ ok: true, days: [{ ...days[0], slots: inWindow }] }, lang, undefined, facts.today);
                    return { ...stop(list, null), slotOffer: { slots: near, since: now.getTime() } };
                }
            }
            // No time at all: the day's own hours, and one question.
            return stop(`${dayHours()} ${lang === "ar" ? "تحب تحجز الساعة كام؟" : "What time would you like to book?"}`, null);
        }
    }
    let content = "";
    let languageFallback = false;
    for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
        const response = await call(messages);
        if (!response) {
            // Fail closed: one line, the existing fallback, never silence and never a second message.
            return { reply: getFallbackReply(lang), toolCalls, appointmentId: null, cancelled: false, providerFailed: true, stripped: [], pendingBooking: pending };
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
                type: "function",
                function: { name: toolCall.name, arguments: toolCall.args },
                // Provider metadata is opaque and stays on this assistant call, not on the tool result.
                // Gemini requires the original thought signature when the assistant turn is replayed.
                ...(toolCall.extra_content !== undefined ? { extra_content: toolCall.extra_content } : {}),
            })),
        });
        for (const toolCall of response.toolCalls) {
            let args = {};
            try {
                args = JSON.parse(toolCall.args || "{}");
            }
            catch {
                args = {};
            }
            if (leftBooking && (toolCall.name === "book_appointment" || toolCall.name === "reschedule_appointment" ||
                (toolCall.name === "cancel_appointment" && !mayCancelExisting))) {
                const result = { ok: false, reason: "unrelated_to_current_request", turn_id: turnId };
                toolCalls.push({ name: toolCall.name, args, result });
                messages.push({ role: "tool", tool_call_id: toolCall.id, content: JSON.stringify(result) });
                continue;
            }
            if (toolCall.name === "book_appointment") {
                const proposed = typeof args.name === "string" ? args.name.trim() : "";
                const rawDoctor = typeof args.doctor === "string" ? args.doctor.trim() : "";
                const doctor = rawDoctor ? resolveDoctorName(clinic, rawDoctor) : null;
                if (pending) {
                    if (toolCalls.some((call) => call.name === "book_appointment" && call.result?.ok))
                        continue;
                    if (pending.phase !== "slot_confirmation" || !typedApproval ||
                        args.day !== pending.day || args.time !== pending.time || proposed !== pending.name ||
                        (rawDoctor && !doctor) || doctor !== pending.doctor) {
                        toolCalls.push({ name: toolCall.name, args, result: { ok: false, reason: "booking_details_changed", turn_id: turnId } });
                        return stop(lang === "ar" ? `ما حجزتش أي موعد. ${confirmSlot(pending)}` : `I haven't booked anything. ${confirmSlot(pending)}`, pending);
                    }
                    args = { ...args, name: pending.name, day: pending.day, time: pending.time, doctor: pending.doctor };
                }
                else {
                    // Every model booking call is a proposal, even when the arguments look clean. Only the
                    // persisted slot-confirmation phase above has a path to the write tool.
                    // A name the model lifted out of the request sentence («I want to», «Can I») is not a name.
                    const liftedFromSentence = Boolean(proposed) && proposed.trim().length > 0 &&
                        foldArabic(patientText).includes(foldArabic(proposed.trim())) &&
                        foldArabic(patientText).trim() !== foldArabic(proposed.trim());
                    const proposedOk = isValidPatientName(proposed) && !isBookingConversationNotName(proposed) && !liftedFromSentence;
                    // A sentence the model turned into a name falls back to what the patient actually introduced
                    // («اسمي سلمى واحجزلي» -> «سلمى»); with nothing to fall back to, the name is asked for again.
                    const proposedName = proposedOk ? proposed : (introName ?? null);
                    if (!proposedName) {
                        return stop(nameRequest, readPendingModelBooking({ phase: "name", name: null, day: args.day, time: args.time,
                            doctor, since: now.getTime() }) ?? pending);
                    }
                    const simple = !candidateFromPatient && isValidPatientName(patientText) &&
                        foldArabic(patientText.trim()) === foldArabic(proposedName) ? patientText.trim() : null;
                    const candidate = candidateFromPatient?.candidate ?? proposedName;
                    const next = readPendingModelBooking({ phase: simple ? "slot_confirmation" : candidate ? "name_confirmation" : "name",
                        name: candidate, day: args.day, time: args.time, doctor, since: now.getTime() });
                    if (rawDoctor && !doctor) {
                        return stop(lang === "ar" ? "الدكتور ده مش موجود في قائمة العيادة. تحب تختار دكتور تاني؟" : "That doctor isn't on the clinic's list. Would you like to choose another doctor?", null);
                    }
                    toolCalls.push({ name: toolCall.name, args, result: { ok: false,
                            reason: simple ? "slot_confirmation_required" : candidate ? "name_confirmation_required" : "invalid_name", turn_id: turnId } });
                    if (!next)
                        return stop(lang === "ar" ? "ممكن تحدد اليوم والساعة اللي تحب تحجز فيهم؟" : "What day and time would you like to book?", null);
                    return stop(simple ? confirmSlot(next) : candidate ? confirmName(candidate) : nameRequest, next);
                }
            }
            const result = runClinicTool(toolCall.name, args, ctx);
            toolCalls.push({ name: toolCall.name, args, result });
            if (toolCall.name === "check_availability" && result.ok) {
                const availability = result;
                const slots = availability.days.flatMap((row) => row.slots.map((slot) => ({ day: row.day, ...slot })));
                return { ...stop(renderAvailability(availability, lang, undefined, facts.today), pending),
                    ...(slots.length ? { slotOffer: { slots, since: now.getTime() } } : {}) };
            }
            if (pending && toolCall.name === "book_appointment") {
                const outcome = result;
                if (outcome.ok && outcome.appointment_id) {
                    const where = shownDoctor(pending.doctor);
                    const reply = lang === "ar" ? `تم الحجز باسم ${pending.name} يوم ${shownDate(pending.day)} الساعة ${clock12(pending.time, lang)}${where}.`
                        : `Booked for ${pending.name} on ${shownDate(pending.day)} at ${clock12(pending.time, lang)}${where}.`;
                    return { ...stop(reply, null), appointmentId: outcome.appointment_id };
                }
                return stop(lang === "ar" ? "الموعد ما اتحجزش. تحب نراجع المواعيد المتاحة؟" : "That appointment wasn't booked. Would you like to check other times?", null);
            }
            messages.push({ role: "tool", tool_call_id: toolCall.id, content: JSON.stringify(result) });
        }
        content = response.content;
    }
    // The output is checked against the conversation's language: one re-ask with the instruction
    // restated, then the engine's own neutral line in the right language. A patient who writes English
    // must not get Arabic (2026-12-24, live: five of five).
    // Names of places, doctors and services are Arabic inside an English sentence, so the check weighs
    // the letters instead of looking for any Arabic at all (2026-12-24, wiring test: an English answer
    // carrying the clinic's Arabic address is correct).
    const arabicLetters = (text) => (text.match(/[\u0600-\u06FF]/gu) ?? []).length;
    const latinLetters = (text) => (text.match(/[A-Za-z]/g) ?? []).length;
    const wrongLanguage = (text) => {
        if (!text.trim())
            return false;
        return lang === "ar" ? arabicLetters(text) === 0 && latinLetters(text) > 0 : arabicLetters(text) > latinLetters(text);
    };
    if (wrongLanguage(content)) {
        const nudge = lang === "ar" ? "اكتب ردك بالعربي فقط." : "Write your reply in English only.";
        const retry = await call([...messages, { role: "assistant", content }, { role: "user", content: nudge }]);
        const retried = String(retry?.content ?? "");
        if (retried.trim() && !wrongLanguage(retried)) {
            content = retried;
        }
        else {
            content = lang === "ar"
                ? "أنا هنا أساعدك. قولّي تحب تعمل إيه."
                : "I'm here to help. Tell me what you'd like to do.";
            languageFallback = true;
        }
    }
    const booked = toolCalls.find((toolCall) => toolCall.name === "book_appointment" && toolCall.result?.ok === true);
    const cancelledCall = toolCalls.some((toolCall) => toolCall.name === "cancel_appointment" && toolCall.result?.ok === true);
    // A draft that quotes the clinic's own catalog price is not a defect to be thrown away: only a
    // draft with no verifiable price in it is replaced (2026-12-19, live loop).
    const quotedByModel = pricePairs(content, facts.clinic.services);
    // A bare number only counts as a price next to a currency word: «I can book one» is not a quote
    // (2026-12-24, live: a reassuring sentence about a child was answered with "which service would you
    // like the price for?" because "one" became 1).
    // A price answer needs price intent in the patient's own message (2026-12-24, parent): the model
    // sometimes decides to answer a warm sentence with a price template, which flips the language too.
    const patientFolded = spellNumbers(patientText);
    const patientPriceIntent = PRICE_TOPIC.test(patientFolded) ||
        [...patientFolded.matchAll(PRICE_MENTION)].length > 0 || BARE_KAM.test(patientFolded);
    const contentFolded = spellNumbers(content);
    const currencyNearby = /(?:جنيه|ج\.م|EGP|LE|pounds?|ريال|درهم|دينار|\$|USD|EUR|€|£)/iu.test(contentFolded);
    // A bare number counts as a quoted price when it is a price-sized amount or carries the Arabic
    // price marker; «I can book one» became 1 and was answered as a price question (2026-12-24, live).
    const bareAmount = (() => {
        const match = BARE_PRICE.exec(contentFolded);
        if (!match)
            return false;
        const value = Number(match[0].replace(/[^\d.]/g, ""));
        const arabicPriceMarker = /(?:^|\s)ب\s*\d/u.test(contentFolded);
        return currencyNearby || arabicPriceMarker || (Number.isFinite(value) && value >= 2);
    })();
    const modelPrice = isCatalogPriceTurn(content, facts.clinic.services) &&
        ([...contentFolded.matchAll(PRICE_MENTION)].length > 0 || bareAmount) &&
        !quotedByModel.some((pair) => pair.valid);
    const backed = enforceBackedFacts(content, toolCalls, lang, { ...facts.clinic, now: facts.now }, { allowCatalogCorrection: patientPriceIntent });
    // A price answer on a message with no price intent is not an answer (2026-12-24, parent: three of
    // seven runs answered a warm sentence with a price question, in both languages). Whatever route
    // produced it, the turn keeps a conversational answer instead.
    const priceAnswerWithoutIntent = !patientPriceIntent && !booked && !cancelledCall &&
        (/(?:تحب تعرف سعر أنهي خدمة|Which service would you like the price)/iu.test(backed.reply) ||
            (PRICE_TOPIC.test(spellNumbers(backed.reply)) && /(?:جنيه|ج\.م|EGP|LE|\$|€|£)/iu.test(backed.reply)));
    const neutralLine = lang === "ar"
        ? "أنا هنا أساعدك. لو حابب تحجز كشف أو تسأل عن أي حاجة تانية، قولّي."
        : "I'm here to help. If you'd like to book a check-up or ask anything else, just tell me.";
    if (languageFallback)
        backed.stripped.push("language_mismatch");
    const guarded = modelPrice
        ? {
            reply: patientPriceIntent
                ? (lang === "ar" ? "تحب تعرف سعر أنهي خدمة؟" : "Which service would you like the price for?")
                : neutralLine,
            stripped: ["model_price"],
        }
        : priceAnswerWithoutIntent
            ? { reply: neutralLine, stripped: [...backed.stripped, "model_price", "price_without_intent"] }
            : backed;
    const lastCall = toolCalls.at(-1);
    // A cancel that wrote is reported as a cancel, whatever the model wrote (2026-12-24, live: two of
    // five cancels answered with a name question or the provider-failure line after the row was already
    // cancelled). The reply describes what happened; nothing else is appended to it.
    if (cancelledCall) {
        return {
            reply: lang === "ar" ? "تم إلغاء الحجز. لو حبيت تحجز تاني قلت لي." : "Your appointment is cancelled. Tell me if you'd like to book again.",
            toolCalls,
            appointmentId: null,
            cancelled: true,
            providerFailed: false,
            engineAuthored: true,
            pendingBooking: null,
            stripped: [],
        };
    }
    const needsPatientName = !booked && !cancelledCall && lastCall?.name === "book_appointment" &&
        lastCall.result?.reason === "invalid_name";
    return {
        // One digit form for the whole reply: the engine renders ASCII, so model text is normalised to
        // it before it leaves (2026-12-19, live build showed «٥:٠0» in one token).
        reply: needsPatientName ? nameRequest : toAsciiDigits(guarded.reply),
        toolCalls,
        appointmentId: booked ? String(booked.result.appointment_id ?? "") || null : null,
        cancelled: cancelledCall,
        providerFailed: false,
        pendingBooking: booked ? null : pending,
        stripped: guarded.stripped,
    };
}
