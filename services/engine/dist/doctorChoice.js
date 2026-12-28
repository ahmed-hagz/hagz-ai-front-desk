/**
 * When a clinic has more than one doctor, a booking must not silently pick one for the
 * patient. If the model proposes a booking with a doctor the patient never named (by name
 * or specialty) and never said "any doctor is fine", turn the reply into one short question.
 */
import { toEnglishDoctor } from "./llm.js";
const norm = (t) => t
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0640]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه");
const TITLES = new Set(["د", "dr", "doctor", "دكتور", "دكتوره", "الدكتور", "الدكتوره"]);
const SPECIALTY_ALIASES = [
    [/اسنان|dent/, ["dent", "teeth", "tooth", "اسنان", "سنان", "ضرس"]],
    [/باطن|internal/, ["internal", "باطن", "باطنه"]],
    [/جلد|derm/, ["derm", "skin", "جلد", "جلديه"]],
    [/اطفال|pediat/, ["pediat", "child", "kid", "اطفال", "طفل"]],
    [/عيون|eye|ophth/, ["eye", "ophth", "عيون", "عين"]],
    [/عظام|ortho/, ["ortho", "bone", "عظام"]],
    [/نساء|gyn/, ["gyn", "women", "نساء", "ولاده"]],
];
const ANY_DOCTOR = /(اي دكتور|اي حد|اي واحد|اي دكتوره|مفرقش|مش فارق|مش فرق|اي طبيب|لاي دكتور|any ?(doctor|one|body)|whoever|whichever|no preference|don'?t mind|doesn'?t matter|first available|earliest)/;
function tokens(s) {
    return norm(s)
        .split(/[^a-z0-9\u0600-\u06FF]+/)
        .filter((w) => w.length >= 3 && !TITLES.has(w));
}
export function needsDoctorChoice(reply, msgs, clinic) {
    const doctors = clinic.doctors ?? [];
    if (doctors.length < 2)
        return false;
    if (reply.action !== "book-something" || !reply.slot)
        return false;
    const said = norm(msgs.filter((m) => m.role === "user").map((m) => m.content).join(" \n "));
    if (ANY_DOCTOR.test(said))
        return false;
    // Ask once. If the patient already saw the doctor options and answered without choosing
    // ("yes", "confirm"), stop asking: the booking confirmation names the doctor.
    const lastUserIdx = msgs.map((m) => m.role).lastIndexOf("user");
    const earlierBot = msgs.slice(0, lastUserIdx).filter((m) => m.role === "assistant").map((m) => norm(m.content));
    const offered = earlierBot.some((t) => {
        if (/اي دكتور|any doctor/.test(t))
            return true;
        let hits = 0;
        for (const d of doctors) {
            const spec = norm(d.specialty ?? "");
            const byName = tokens(d.name).some((x) => t.includes(x));
            const bySpec = SPECIALTY_ALIASES.some(([re, al]) => re.test(spec) && al.some((a) => t.includes(a)));
            if (byName || bySpec)
                hits++;
        }
        return hits >= 2;
    });
    if (offered)
        return false;
    for (const d of doctors) {
        if (tokens(d.name).some((t) => said.includes(t)))
            return false;
        const spec = norm(d.specialty ?? "");
        if (spec && tokens(spec).some((t) => said.includes(t)))
            return false;
        for (const [re, aliases] of SPECIALTY_ALIASES) {
            if (re.test(spec) && aliases.some((a) => said.includes(a)))
                return false;
        }
    }
    return true;
}
/** Fixed fallback question, used only if the model still tries to book after being re-asked. */
export function doctorChoiceQuestion(reply, clinic, lang) {
    const doctors = clinic.doctors ?? [];
    const list = doctors.map((d) => (lang === "en" ? toEnglishDoctor(d.name, d.specialty) : d.specialty ? `${d.name} (${d.specialty})` : d.name)).join(lang === "en" ? " or " : " ولا ");
    return {
        ...reply,
        action: "reply",
        slot: null,
        doctor_name: null,
        reply: lang === "en"
            ? `Which doctor would you like to see: ${list}? Or tell me "any doctor" and I will book the first one available at your time.`
            : `تحب تكشف عند مين: ${list}؟ ولو مش فارق قولي "أي دكتور" وأحجزلك عند أول واحد متاح في ميعادك.`,
    };
}
const CANCEL_CLAIM_AR = /(?:تم|اتم)\s*(?:ال)?(?:الغاء|إلغاء)|اتلغ[تى]|لغيت\s*(?:لك|موعدك)|موعدك\s*(?:اتلغى|ملغي)/i;
const CANCEL_CLAIM_EN = /\b(?:(?:has|have) (?:now )?been (?:\w+ )?(?:cancel+ed|processed)|(?:is|was) (?:now )?(?:\w+ )?cancel+ed|i(?:'ve| have) (?:\w+ )?cancel+ed|cancellation[\w ]{0,20}(?:has been|was|is) (?:processed|completed|confirmed))\b/i;
const MENTIONS_CANCEL = /cancel|الغ|إلغ|لغ[يى]/i;
const AFFIRMATIVE = /^\s*(?:yes|yeah|yep|yup|sure|ok(?:ay)?|please|confirm|do it|go ahead|cancel it|اه+|آه|[اأ]?يوه|ايوة|أيوة|نعم|تمام|اكيد|أكيد|الغ[يى]ه|الغيه|الغي|ماشي|اوكي)(?![\p{L}])/iu;
/**
 * A cancellation only happens when the patient was asked and said yes. The model must use
 * action "cancel-booking" for it; it may never claim a cancellation under another action, and
 * may not cancel on the first mention. Anything else becomes a confirmation question.
 */
export function enforceCancelFlow(reply, msgs, lang) {
    const text = reply.reply ?? "";
    const claims = lang === "en" ? CANCEL_CLAIM_EN.test(text) : CANCEL_CLAIM_AR.test(text) || CANCEL_CLAIM_EN.test(text);
    if (reply.action !== "cancel-booking" && !claims)
        return reply;
    if (reply.action !== "cancel-booking" && reply.intent !== "cancel" && !claims)
        return reply;
    const lastUser = [...msgs].reverse().find((m) => m.role === "user")?.content ?? "";
    const lastBot = [...msgs].reverse().find((m) => m.role === "assistant")?.content ?? "";
    const confirmed = MENTIONS_CANCEL.test(lastBot) && !CANCEL_CLAIM_EN.test(lastBot) && AFFIRMATIVE.test(lastUser);
    if (confirmed) {
        return reply.action === "cancel-booking" ? reply : { ...reply, action: "cancel-booking", slot: null };
    }
    return {
        ...reply,
        action: "reply",
        slot: null,
        reply: lang === "en"
            ? "Just to be sure: do you want me to cancel your upcoming appointment? Reply \"yes\" and I will cancel it."
            : "للتأكيد: تحب ألغي موعدك الجاي؟ رد بـ \"أيوه\" وأنا ألغيه.",
    };
}
const REASON_AR = /\s*(?:[،,]\s*)?(?:لأن|لان|بسبب|عشان|علشان|حيث إن|بس|لكن|إلا إن)\s[^.،؟!\n\d]*/u;
const REASON_EN = /\s*(?:[,;]\s*)?(?:because|since|as the|due to|owing to|but)\s[^.,;?!\n\d]*/i;
const SLOT_TAKEN_AR = /(?:مش متاح|مش متاحة|غير متاح|غير متاحة|محجوز|محجوزة)/u;
const SLOT_TAKEN_EN = /(?:not available|unavailable|already booked|is booked|fully booked|taken)/i;
/**
 * When a requested time is unavailable the clinic data holds no reason, so the reply may only
 * say it is booked. Any "because ..." clause attached to that sentence is invented and is cut.
 */
export function stripInventedReason(reply) {
    const text = reply.reply ?? "";
    if (!text)
        return reply;
    const parts = text.split(/(?<=[.؟?!\n])/u);
    let changed = false;
    const kept = [];
    for (const part of parts) {
        const arReason = SLOT_TAKEN_AR.test(part) && REASON_AR.test(part);
        const enReason = SLOT_TAKEN_EN.test(part) && REASON_EN.test(part);
        if (!arReason && !enReason) {
            kept.push(part);
            continue;
        }
        changed = true;
        // Cut the invented "because ..." clause. The old version left the rest of the
        // sentence glued together ("مش متاحة9:20"), so re-close the sentence cleanly.
        const cut = (arReason ? part.replace(REASON_AR, "") : part.replace(REASON_EN, "")).trim();
        if (!cut)
            continue;
        kept.push(/[.؟!\n]$/u.test(cut) ? `${cut} ` : `${cut.replace(/[،,;؛]$/u, "")}. `);
    }
    if (!changed)
        return reply;
    const cleaned = kept
        .join("")
        .replace(/([\u0600-\u06FF])(\d)/gu, "$1 $2")
        .replace(/(\d)([\u0600-\u06FF])/gu, "$1 $2")
        .replace(/\s{2,}/gu, " ")
        .trim();
    return { ...reply, reply: cleaned };
}
