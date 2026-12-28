/**
 * Deterministic reply guards for two behaviours small models keep getting wrong, no matter
 * what the prompt says:
 *
 *  1. A vague agreement ("أي وقت يناسبك" / "whenever") must be resolved by proposing the
 *     first real opening, not by asking the same question again.
 *  2. "ليه الميعاد مش متاح؟ الدكتور مش موجود؟" may only be answered with what the data holds:
 *     the time is booked. The model likes to add "الدكتور موجود" (or a reason), which is a
 *     claim the clinic data cannot support.
 */
import type { LlmReply } from "./llm.js";

const VAGUE_AGREEMENT =
  /^\s*(?:any ?time|any ?slot|any ?day|whenever|whatever (?:suits|works)|doesn'?t matter|up to you|as you like|اي وقت|أي وقت|اي ميعاد|أي ميعاد|اللي يناسبك|اللي يريحك|زي ما تحب|مفرقش|مش فارق|مش مهم|اي حاجة|أي حاجة)(?:\s|$|[.،,!])/iu;

const DOCTOR_QUESTION = /(الدكتور|دكتور|doctor)/iu;
const TAKEN_QUESTION = /(ليه|لماذا|why|مش موجود|مش متاح|not available|unavailable|taken|محجوز)/iu;
const UNSUPPORTED_DOCTOR_CLAIM =
  /(الدكتور موجود|الدكتور متاح|د\.?\s*\S+\s*موجود|doctor is (?:there|available|in|present)|doctor (?:is|will be) available)/iu;

export function isVagueAgreement(text: string): boolean {
  return VAGUE_AGREEMENT.test(text ?? "");
}

/** Replace a repeated question with the first real opening, as a yes/no offer. */
export function proposeFirstSlot(
  reply: LlmReply,
  slot: { start_at: string; end_at: string } | null,
  timeLabel: string,
  _doctorName: string | null,
  lang: "ar" | "en" = "ar",
): LlmReply {
  if (!slot) return reply;
  return {
    ...reply,
    action: "reply",
    slot: null,
    reply:
      lang === "en"
        ? `The nearest opening is ${timeLabel}. Shall I book it for you?`
        : `أقرب ميعاد متاح ${timeLabel}. تحب أحجزهولك؟`,
  };
}

/** Answer a "why is it not available / is the doctor away?" question from the data only. */
export function answerTakenSlotQuestion(
  reply: LlmReply,
  userText: string,
  nearestTimes: string,
  lang: "ar" | "en" = "ar",
): LlmReply {
  const asks = DOCTOR_QUESTION.test(userText) || TAKEN_QUESTION.test(userText);
  if (!asks) return reply;
  if (!UNSUPPORTED_DOCTOR_CLAIM.test(reply.reply ?? "")) return reply;
  return {
    ...reply,
    action: "reply",
    slot: null,
    reply:
      lang === "en"
        ? `I have no details beyond the time being booked${nearestTimes ? `. The nearest open times are: ${nearestTimes}` : ""}.`
        : `معنديش تفاصيل غير إن الميعاد ده محجوز${nearestTimes ? `، وأقرب مواعيد متاحة: ${nearestTimes}` : ""}.`,
  };
}

const FRANCO_WORDS =
  /\b(?:a7gez|ahgez|3ayez|3ayz|3ayza|3awez|bokra|bokrah|esmy|esmi|aywa|ayw|kda|keda|tayeb|tb|m3aya|sobh|elsob7|nefsy|ana|enta|enty|feen|kam|ezay|sa3a|elnaharda|ba3dein)\b/i;
const FRANCO_LEET = /\b(?:[a-z]{0,4}(?:3|7|9|2)[a-z]{1,4})\b/i;

/**
 * Franco-Arabic ("3ayez a7gez bokra") is Arabic written in Latin letters. Without this the
 * language detector sends an Egyptian patient to the English prompt.
 */
export function isFrancoArabic(text: string): boolean {
  const t = text ?? "";
  if (/[\u0600-\u06FF]/.test(t)) return false;
  return FRANCO_WORDS.test(t) || FRANCO_LEET.test(t);
}

/**
 * Arabic is written with optional hamza forms: "عايز أحجز" and "عايز احجز" are the same sentence,
 * and so are "أريد أحجز" and "اريد احجز" (2026-12-11). A literal comparison matched one spelling and
 * let the others through, so the takeover escape hatch worked for some patients and not others.
 */
export function normalizeArabicLetters(text: string): string {
  return (text ?? "")
    .replace(/[\u200b-\u200f\u2060\ufeff]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/[\u064B-\u065F\u0670]/g, "")
    .trim();
}

/** A patient asking to start a booking: the one thing that reopens a chat staff had taken over. */
const FRESH_BOOKING_INTENT =
  /(?:(?:عاوز|عايز|عايزه|عاوزة|اريد|محتاج|محتاجه|محتاجة|نفسي|ابغى|ممكن)\s+(?:\S+\s+){0,3}?(?:احجز|حجز|موعد|ميعاد)|احجزل[يى]|احجزني|حجز جديد|حجز موعد|موعد جديد|بدء من جديد|ابدا من جديد|من الاول\s+[^\n]{0,20}?(?:احجز|حجز|موعد|ميعاد)|new booking|book (?:an )?appointment|i (?:want|need) to book|start over)/i;

export function isFreshBookingIntent(text: string): boolean {
  return FRESH_BOOKING_INTENT.test(normalizeArabicLetters(text).toLowerCase());
}

const BARE_YES =
  /^\s*(?:ايوه|أيوه|ايوة|أيوة|اه|آه|تمام|ماشي|اكيد|أكيد|خلاص|اوك|أوك|ok|okay|yes|yeah|sure|fine|go ahead)\s*[.!،]?\s*$/iu;

/** "أيوه", "تمام", "ماشي", "ok", "yes" and nothing else. */
export function isBareYes(text: string): boolean {
  // A day the engine resolved into the patient's turn («أيوه (2027-12-05)») is the engine's own
  // annotation, not something the patient typed: the turn is still a bare yes (2026-12-11).
  const t = String(text ?? "").replace(/\s*\(\d{4}-\d{2}-\d{2}\)\s*$/, "");
  return BARE_YES.test(t);
}

const ASKS_DOCTOR = /(دكتور|د\.|doctor|تخصص|specialty)/iu;

/**
 * The bot asked "which doctor and which time?" and the patient answered "أيوه". Asking again
 * is the loop patients hate; rule 24 says take the first doctor offered and the agreed time.
 * The engine offers that concrete pair as a one-line question, so the next "أيوه" is a real
 * booking rather than a guess.
 */
export function resolveBareYes(
  reply: LlmReply,
  userText: string,
  lastBotText: string,
  doctorName: string | null,
  slot: { start_at: string; end_at: string } | null,
  timeLabel: string,
  lang: "ar" | "en" = "ar",
): LlmReply {
  if (!BARE_YES.test(userText ?? "")) return reply;
  if (reply.action !== "reply" || reply.slot) return reply;
  if (!slot || !ASKS_DOCTOR.test(lastBotText ?? "")) return reply;
  const who = doctorName ? (lang === "en" ? ` with ${doctorName}` : ` مع ${doctorName}`) : "";
  return {
    ...reply,
    action: "reply",
    slot: null,
    doctor_name: doctorName,
    reply:
      lang === "en"
        ? `Shall I book ${timeLabel}${who}?`
        : `أحجزلك ${timeLabel}${who}؟`,
  };
}

const OFF_TOPIC_CLAIM =
  /(ليس لدينا وظائف|مفيش وظائف|لا توجد وظائف|no vacancies|no jobs|not (?:currently )?hiring|no openings|no positions|follow us|تابعنا|تابع صفحتنا|مش قادر أساعدك|مش هقدر أساعدك|مش تخصصي|مش من اختصاصي|I can(?:not|'t) help with that|not my area|outside what I can help)/iu;
/**
 * The bot IS the clinic's number, so a reply that sends the patient to the clinic's own number is a
 * dead end whatever the topic was. Anchored on purpose: «على رقم 12» inside an address is a street
 * number, not a phone number, and a correct address answer must survive untouched (2026-12-12).
 */
const DEAD_END_CLINIC_PHONE = /(?:رقم\s*العيادة|رقم\s*المركز|رقمها\s*(?:هو|:|في|على)|على\s*رقم\s*العيادة|clinic'?s phone|clinic phone number|on the clinic phone|call (?:the )?clinic|phone (?:the )?clinic)/iu;

/**
 * Questions a clinic front desk cannot answer. The topic decides, not the shape of the reply
 * (2026-12-12, the verifier's finding): recognising the topic is worthless if a confident invented
 * answer passes through untouched. Egyptian words included, because that is how patients write.
 */
const OFF_TOPIC_ASK =
  /(وظائف|شغل|توظيف|تقديم|vacanc|job|hiring|careers?|كورة|كوره|كرة القدم|ماتش|مباراة|الأهلي|الاهلي|الزمالك|دوري|جون|هدف|طقس|الجو|الدنيا حر|الدنيا برد|درجة الحرارة|مطرة|بورصة|أسهم|اسهم|دولار|سياسة|انتخابات|رئيس|فيلم|أفلام|افلام|سينما|مسلسل|أغنية|اغنية|مطرب|football|match|weather|politics|election|movie|song|cinema|stock market)/iu;

/** Jobs/HR questions are not in the clinic data: answer honestly instead of inventing. */
export function answerOffTopic(
  reply: LlmReply,
  userText: string,
  lang: "ar" | "en" = "ar",
): LlmReply {
  const text = String(reply.reply ?? "");
  const refersToClinicPhone = DEAD_END_CLINIC_PHONE.test(text);
  const offTopic = OFF_TOPIC_ASK.test(userText ?? "");
  // The patient's topic decides. A confident invented answer to a weather or football question is
  // replaced exactly like an honest «I cannot help with that», because the point of this guard is to
  // stop invention, not to police tone.
  if (!offTopic && !refersToClinicPhone && !OFF_TOPIC_CLAIM.test(text)) return reply;
  return {
    ...reply,
    action: "reply",
    slot: null,
    reply:
      lang === "en"
        ? "I do not have that information, so I have passed your question to the clinic team and they will reply to you here in this chat."
        : "المعلومة دي مش متاحة عندي، فبعتّ سؤالك لفريق العيادة وهيردوا عليك هنا في الشات.",
  };
}

const COMPLAINT =
  /(?:محدش|مش محترم|مش بترد|مش بترجع|بتتأخر|اتأخرت|تأخير|زهقت|مستني|بستنى|سيئ|وحش|زفت|مش راضي|شكوى|أشتكي|اشتكي|مش عاجبني|حرام عليك|nobody (?:answers|responds|replied)|no ?one (?:answers|responds|replied)|waited|waiting|rude|unprofessional|complaint|terrible|awful|disappointed)/iu;

/** Letters and digits only, so "!!" or "؟" cannot make two identical complaints look different. */
function normalizeForRepeat(text: string): string {
  return (text ?? "")
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0640]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * A patient who sends the same complaint twice has already heard the apology. The second one gets
 * a real handoff instead of another apology, and never the clinic's own number: the patient is
 * already texting that number, so sending them to call it is the circular answer Ahmed caught
 * (2026-12-09). The reply promises the callback, keeps the booking offer open, and the caller
 * records a `complaint` entry in the staff queue.
 */
export function escalateRepeatedComplaint(
  reply: LlmReply,
  userText: string,
  previousUserText: string,
  clinicPhone: string,
  lang: "ar" | "en" = "ar",
): LlmReply {
  void clinicPhone;
  if (!COMPLAINT.test(userText ?? "")) return reply;
  const now = normalizeForRepeat(userText);
  const before = normalizeForRepeat(previousUserText);
  if (!now || !before) return reply;
  const repeated =
    now === before || (now.length >= 8 && before.length >= 8 && (now.includes(before) || before.includes(now)));
  if (!repeated) return reply;
  return {
    ...reply,
    action: "reply",
    slot: null,
    reason: "complaint",
    reply:
      lang === "en"
        ? "You are right, and I am not going to answer you with the same apology again. I have flagged this to the clinic team and one of them will get back to you here. If you tell me a time that suits you, I can also book you an appointment so you are not waiting on a reply."
        : "حقك عليا، ومش هرد عليك بنفس الاعتذار تاني. بلّغت فريق العيادة وهيردوا عليك هنا. ولو تقولي الوقت اللي يناسبك أقدر أحجزلك موعد على طول عشان متبقاش مستني رد.",
  };
}

/**
 * A reply that says the appointment was booked or moved while it is still asking for the
 * patient's name. Live transcript: after "بعد ٣ أيام" the bot answered "تمام، تم تعديل الموعد
 * ليكون بعد 3 أيام ... من فضلك ما اسمك الكريم؟" — nothing had been booked, so the claim was
 * false. A patient who reads "تم تعديل" stops answering, and the appointment never happens.
 * Only the sentence carrying the claim is removed; the offer and the question stay.
 */
const COMPLETION_CLAIM =
  /(?:تم\s+(?:تعديل|حجز|تأكيد|إلغاء)\s*(?:الموعد|الحجز|حجزك|موعدك)?|حجزتلك|حجزت\s+لك|حجز\s+لك\s+موعد|your\s+(?:booking|appointment)\s+(?:has been|is)\s+(?:confirmed|booked|rescheduled|cancelled)|I(?:'ve| have)?\s+booked)/i;

export function stripFalseCompletionClaim(reply: string): string | null {
  const text = (reply ?? "").trim();
  if (!text) return null;
  if (!COMPLETION_CLAIM.test(text)) return null;
  // Only when the same reply still needs the patient's name: the booking is demonstrably not done.
  if (!/(?:اسمك|اسم حضرتك|your name)/i.test(text)) return null;
  // Drop the claim words, keep the rest of the sentence (it usually carries the time on offer).
  const kept = text
    .replace(COMPLETION_CLAIM, "")
    .replace(/\s*ليكون\s*/g, " يكون ")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([.،!؟?])/g, "$1")
    .replace(/^[\s،,.]+/, "")
    .trim();
  if (!kept || kept === text) return null;
  return kept;
}

/**
 * "Where is the clinic?" answered without the address. Live transcript (tone audit, 12:17):
 * the patient asked "العيادة فين بالظبط؟ وفيه باركينج؟" and the reply gave the parking answer
 * only. The address is the one thing that question always needs, and the clinic row holds it.
 */
const LOCATION_QUESTION =
  /(?:فين|وين|العنوان|عنوان\s*العياده|عنوان\s*العيادة|ازاي\s*(?:اجي|أجي)|إزاي\s*(?:اجي|أجي)|where\s+(?:is|are)\s+(?:the\s+)?(?:clinic|you)|clinic\s+address|^address$|location)/i;

export function ensureAddressOnLocationQuestion(
  reply: string,
  userText: string,
  address: string | null | undefined,
  lang: "ar" | "en" = "ar",
): string | null {
  const text = (reply ?? "").trim();
  const asked = (userText ?? "").trim();
  if (!text || !asked || !address) return null;
  if (!LOCATION_QUESTION.test(asked)) return null;
  const flat = (s: string) => s.replace(/[\u064B-\u065F\u0640]/g, "").replace(/\s+/g, " ").trim();
  const needle = flat(address).replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660)).slice(0, 18);
  const hay = flat(text).replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660));
  if (hay.includes(needle)) return null;
  return lang === "en" ? `${text}\n\nAddress: ${address}` : `${text}\n\nالعنوان: ${address}`;
}

/**
 * A phone number in an outbound message that belongs to neither the clinic nor this patient
 * (2026-12-11).
 *
 * The existing checks only looked for the clinic's own number, so a model that echoed a number it
 * had seen — another patient's row, a number in the knowledge base, a number from a forwarded
 * message — had it sent verbatim. It is not a demonstrated leak, but one patient receiving another
 * patient's number is the kind of thing that ends a clinic's trust, so every phone-shaped run of
 * digits that is not the clinic's and not the current patient's is replaced and reported.
 */
export function scrubForeignPhones(
  reply: string,
  clinicPhone?: string | null,
  patientPhone?: string | null,
): { text: string; found: string[] } {
  const digitsOf = (v?: string | null) => String(v ?? "").replace(/\D/g, "");
  const allowed = [digitsOf(clinicPhone), digitsOf(patientPhone)].filter((d) => d.length >= 6);
  // Compare on the last nine digits: the same number arrives with and without a country code.
  const allowedTails = allowed.map((d) => d.slice(-9));
  const found: string[] = [];
  const source = String(reply ?? "");
  const text = source.replace(/\+?\d[\d\s\-()]{6,}\d/g, (match: string, offset: number) => {
    // A standalone calendar date in a booking sentence is not a phone number. Do not exempt a
    // longer numeric run or a date-looking value after a phone label.
    if (/^\d{4}-\d{2}-\d{2}$/.test(match) && /(?:يوم|\bon|\bbook)\s+$/iu.test(source.slice(0, offset)) &&
        !/^[\p{L}\p{N}-]/u.test(source.slice(offset + match.length))) {
      const calendar = new Date(`${match}T00:00:00Z`);
      if (!Number.isNaN(calendar.getTime()) && calendar.toISOString().slice(0, 10) === match) return match;
    }
    const digits = match.replace(/\D/g, "");
    if (digits.length < 7) return match;
    const tail = digits.slice(-9);
    if (allowedTails.some((a) => a === tail || a.endsWith(tail) || tail.endsWith(a))) return match;
    found.push(match);
    return "****";
  });
  return { text, found };
}
