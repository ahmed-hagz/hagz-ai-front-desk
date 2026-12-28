/**
 * Robust Patient Name Validation & Anti-Hallucination Filter
 *
 * Prevents questions, clinical inquiries, dates, or greetings
 * from ever being captured or stored as a patient's personal name.
 */
const FORBIDDEN_WORDS = new Set([
    // English questions & inquiries
    "what", "where", "when", "why", "who", "how", "which",
    "address", "location", "phone", "number", "contact", "email",
    "price", "cost", "fee", "fees", "howmuch", "rate", "rates",
    "clinic", "doctor", "dr", "hospital", "center", "centre", "desk", "reception",
    "appointment", "book", "booking", "reserve", "reservation",
    "cancel", "cancellation", "reschedule", "change", "delay",
    "hour", "hours", "time", "times", "slot", "slots", "schedule",
    "open", "close", "opening", "closing", "available", "availability",
    "morning", "evening", "night", "day", "days", "date",
    "tomorrow", "today", "yesterday", "tonight",
    "hello", "hi", "hey", "welcome", "greetings",
    "thanks", "thank", "thankyou", "please", "help", "info", "information",
    "details", "service", "services", "test", "tests", "exam", "exams",
    "consultation", "checkup", "check", "review", "status",
    "confirm", "confirmation", "ok", "okay", "yes", "no", "sure", "maybe",
    "urgent", "emergency", "patient", "name", "customer",
    // Arabic questions & inquiries
    "ايه", "إيه", "فين", "متى", "ليه", "مين", "ازاي", "إزاي", "كيف", "كام", "بكام",
    "سعر", "اسعار", "أسعار", "تكلفة", "عنوان", "العنوان", "مكان", "المكان", "موقع", "الموقع",
    "عيادة", "العيادة", "مركز", "المركز", "دكتور", "دكتورة", "طبيب", "طبيبة",
    "ميعاد", "الميعاد", "موعد", "الموعد", "حجز", "الحجز", "احجز", "كشف", "كشوفات",
    "الغاء", "إلغاء", "الغي", "إلغي", "تاكيد", "تأكيد", "تعديل", "تأجيل", "تاجيل",
    "ساعات", "مواعيد", "وقت", "الوقت", "يوم", "اليوم", "ايام", "أيام",
    "بكره", "بكرة", "انهاردة", "النهاردة", "امس", "أمس", "غدا", "غداً",
    "سلام", "السلام", "عليكم", "مرحبا", "مرحباً", "اهلا", "أهلا", "أهلاً",
    "صباح", "مساء", "شكرا", "شكراً", "لو", "سمحت", "ممكن", "عايز", "عاوز", "محتاج", "تفاصيل", "فحص", "تحليل",
    "مريض", "المريض", "اسم", "اسمي", "انا", "أنا",
    // Every way an Egyptian patient writes "yes" (2026-12-11). «أيوه» was missing, and the engine's
    // own question — «اسم حضرتك إيه؟» — was answered with the «أيوه» its previous sentence asked for,
    // so a booking was written with the patient's name set to "أيوه".
    // Egyptian interrogatives (2026-12-11 live run): «اسمي ليه» was read as the patient's name
    // "ليه" and the engine wrote an appointment under it. A question word is never a name.
    "ليه", "ليە", "ازاي", "إزاي", "ايه", "إيه", "فين", "امتى", "إمتى", "كام", "مين", "هو", "هي",
    "why", "whats", "what's",
]);
/**
 * A bare yes is not a name, but a name that merely contains one is («تمام الدين», «حاضر محمد»).
 * These are matched against the whole message, never against a word inside it (2026-12-11 round 20).
 */
const YES_WORDS = new Set([
    "ايوه", "ايوا", "ايوه", "تمام", "ماشي", "طيب", "اوك", "اوكي", "حاضر", "اكيد", "موافق",
    "خلاص", "نعم", "اكيده", "yes", "yeah", "yep", "ok", "okay", "sure", "done", "fine",
    // A day word alone is a day, not a name (2026-12-11 round 22): «الجمعة» answered the name
    // question and booked as the patient's name. Inside a name it is left alone («سارة الجمعة»).
    "الجمعه", "جمعه", "السبت", "الاحد", "الاثنين", "الاتنين", "الثلاثاء", "الاربعاء", "الخميس",
    "بكره", "النهارده", "اليوم", "امس", "غدا", "today", "tomorrow", "sunday", "monday", "tuesday",
    "wednesday", "thursday", "friday", "saturday",
]);
/** Arabic spelling drift: hamza seats, ta marbuta, alef maqsura and diacritics do not change a word. */
function normalise(s) {
    return s
        .trim()
        .toLowerCase()
        .replace(/[\u064B-\u0652\u0670]/g, "")
        .replace(/[\u0623\u0625\u0622]/g, "\u0627")
        .replace(/\u0629/g, "\u0647")
        .replace(/\u0649/g, "\u064A")
        .replace(/\s+/g, " ");
}
/** «د. أحمد», «الدكتور أحمد», «أ. منى»: the title is not the patient's name. */
const TITLE = /^(?:د\s*\.?|الدكتوره?|دكتوره?|أ\s*\.|ا\s*\.|م\s*\.)\s+/u;
export function stripTitle(name) {
    return name.replace(TITLE, "").trim();
}
const FORBIDDEN_NORMALISED = new Set([...FORBIDDEN_WORDS].map(normalise));
/**
 * Filler and hedging words (2026-12-15 morning, verifier on final7): «مش عارف», «تمام كده», «معلش»
 * were all accepted as patient names, so the clinic's list showed "I don't know" as a patient. A
 * name does not contain any of these.
 */
const FILLER_WORDS = new Set([
    // A yes word on its own is handled by YES_WORDS; these are the hedges that turn an answer into a
    // sentence («مش عارف», «تمام كده», «معلش»), and a booking verb does the same («أيوه احجزه برضه»).
    "مش", "معلش", "كده", "كدا", "برضه", "برضو", "عارف", "معرفش", "ماعرفش", "معلهش", "مهو", "بص",
]);
/** A verb of booking or confirming is never a name: «أيوه احجزه برضه» was written as a patient. */
const BOOKING_VERB = /^(?:احجز|احجزه|احجزها|احجزلي|احجزلى|احجزوه|حجز|حجزه|حجزها|اكد|اكده|اكدها|سجل|سجله|سجلها)$/u;
// Words used to accept a slot or tell the front desk to book it. Classify the whole phrase,
// not any one word: a real name can contain or begin with an acknowledgement.
const BOOKING_CHAT_WORDS = new Set([
    "please", "book", "booking", "reserve", "confirm", "it", "that", "the", "one", "slot", "appointment",
    "go", "ahead", "and", "me", "for", "do", "so", "thanks", "thank", "you", "would", "could", "can",
    "برضه", "برضو", "برده", "كده", "كدا", "ده", "دي", "هو", "هي", "لي", "ليا", "لو", "سمحت", "من", "فضلك",
    "عايز", "عاوزه", "عايزه", "عاوز", "احجز", "احجزه", "احجزها", "احجزلي", "احجزلى", "احجزي", "احجزيلي",
    "ميعاد", "المعاد", "الميعاد", "موعد", "الموعد", "الحجز", "نفس", "شكرا",
].map(normalise));
export function isBookingConversationNotName(candidate) {
    const words = normalise(stripTitle(candidate)).match(/[\p{L}\p{M}]+/gu) ?? [];
    return words.length > 0 && words.every((word) => YES_WORDS.has(word) || BOOKING_CHAT_WORDS.has(word) || BOOKING_VERB.test(word));
}
const NAME_INTRO = /^(?:(?:اسمي (?:الكامل|بالكامل)(?: هو)?|الاسم الكامل(?: هو)?|الاسم بالكامل(?: هو)?|اسمي(?: هو)?|انا اسمي|انا|my full name is|the full name is|full name is|my name is|i am|i['’]m)\s+)/iu;
const NAME_ACK = /^(?:تمام|ايوه|ايوا|ماشي|حاضر|yes|yeah|okay|ok)(?:[،,]\s*|\s+)/iu;
const NAME_BOOKING_TAIL = /(?:[،,;]\s*|\s+)(?:(?:و\s*)?(?:احجز|احجزلي|احجزلى|احجزي|احجزيلي|سجل|سجللي|عايز احجز)(?=$|[^\p{L}\p{M}])|(?:and\s+)?(?:please\s+)?(?:book|reserve|confirm)(?=$|[^\p{L}\p{M}])).*$/iu;
/** Recover a candidate from a sentence without treating the whole sentence as a name. */
export function nameFromBookingSentence(text) {
    const line = text.trim();
    const matchLine = line.replace(/[أإآ]/g, "ا");
    const ack = NAME_ACK.exec(matchLine);
    const afterAck = ack ? line.slice(ack[0].length) : line;
    const intro = NAME_INTRO.exec(afterAck.replace(/[أإآ]/g, "ا"));
    const body = intro ? afterAck.slice(intro[0].length) : afterAck;
    const tail = NAME_BOOKING_TAIL.exec(body.replace(/[أإآ]/g, "ا"));
    // A bare compound like «تمام الدين» is not an acknowledgement plus a sentence.
    const alternatives = /\s+(?:او|ولا|or)\s+|\s*[/|]\s*/iu;
    const replyLead = ack && (/[،,]/u.test(ack[0]) || /^(?:yes|yeah|okay|ok|ايوه|ايوا|ماشي)\s+$/iu.test(ack[0]));
    // A booking sentence alone does not hand over a name (2026-12-23, live): «I want to book a
    // consultation tomorrow at 5 pm» produced the candidate «I want to» and the confirmation said
    // «Should I book for I want to». A name needs an introduction or an answer to the name question.
    if (!intro && !replyLead) {
        const parts = normalise(body).split(alternatives);
        return parts.length > 1 && parts.every(isValidPatientName) ? { candidate: null } : null;
    }
    const candidate = (tail ? body.slice(0, tail.index) : body).replace(/[.،,!؟?؛;\s]+$/u, "").trim();
    const choice = /(?:^|[^\p{L}\p{M}])(?:او|ولا|or)(?=$|[^\p{L}\p{M}])|[\/|]/iu.test(normalise(candidate));
    return { candidate: !choice && isValidPatientName(candidate) ? candidate : null };
}
export function isNameConfirmation(text) {
    return /^(?:ايوه|ايوا|نعم|تمام|اكيد|صح|بالضبط|ماشي|yes|yeah|yep|correct|that['’]s right|ok|okay)$/iu.test(normalise(text).replace(/[.!?؟،,]+$/u, "").trim());
}
export function isValidPatientName(candidate) {
    if (!candidate || typeof candidate !== "string")
        return false;
    // A title in front of the name is not part of it (2026-12-11 round 21): «د. أحمد» answered the
    // name question and was read as a doctor request, so the patient got the clinic's doctor list.
    const trimmed = stripTitle(candidate.trim());
    if (trimmed.length < 2 || trimmed.length > 40)
        return false;
    // Letters, spaces and the hyphen people write inside a name («عبد-الرحمن»); no digits, no other
    // punctuation (2026-12-11 round 21).
    if (!/^[ء-يa-zA-Z\s]+(?:-[ء-يa-zA-Z\s]+)*$/.test(trimmed))
        return false;
    // Normalize words
    const words = trimmed.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length < 1 || words.length > 4)
        return false;
    // A message that is only a yes is not a name (2026-12-11): «أيوه» answered the sentence before
    // the name question. A yes word inside a real name is left alone («تمام الدين»).
    if (isBookingConversationNotName(trimmed))
        return false;
    // A filler, a hedge or a booking verb anywhere in the message makes the whole thing a sentence,
    // not a name (2026-12-15). A yes word is allowed only at the front of a compound name that
    // continues with a definite noun («تمام الدين»), which is how those names are written.
    for (let i = 0; i < words.length; i += 1) {
        const w = normalise(words[i]);
        if (FILLER_WORDS.has(w) || BOOKING_VERB.test(w))
            return false;
    }
    // If ANY word is in the forbidden inquiries list, reject immediately
    for (const w of words) {
        const cleanWord = w.replace(/^ال/, ""); // Strip Arabic definite article
        if (FORBIDDEN_NORMALISED.has(normalise(w)) || FORBIDDEN_NORMALISED.has(normalise(cleanWord))) {
            return false;
        }
    }
    return true;
}
