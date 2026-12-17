/**
 * A service the clinic never priced (2026-12-09, Ahmed's finding).
 *
 * The bot IS the clinic's WhatsApp number, so "call the clinic" is circular. When a patient asks
 * about a service whose price was never recorded, the honest answer is that the price is not
 * recorded, that the question goes to the clinic team, and then it has to actually go there: the
 * conversation is marked for human attention so it appears in the portal's waiting queue.
 *
 * Deterministic on purpose. This is a promise to the patient that staff will come back to them, so
 * it cannot depend on the model choosing the right words.
 */
export interface PriceEntry {
  service: string;
  price?: number | null;
}

/** Fold Arabic spelling variants so «حشو العصب» matches «حشو عصب». */
export function normalizePriceText(text: string): string {
  return (text ?? "")
    .replace(/[\u064B-\u0652\u0670\u0640]/g, "") // diacritics and tatweel
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

const PRICE_ASK =
  /(كام|بكام|بكم|سعر|اسعار|تكلفه|price|pricing|how much|cost|charge)/i;

/**
 * The unpriced service the patient asked the price of, or null. Returns the clinic's own spelling so
 * the reply can name the service the way the clinic names it.
 */
export function unpricedServiceAsked(patientText: string, priceList: PriceEntry[] | undefined | null): string | null {
  const text = normalizePriceText(patientText);
  if (!text || !PRICE_ASK.test(text)) return null;
  for (const entry of priceList ?? []) {
    const name = String(entry?.service ?? "");
    if (!name) continue;
    const priced = Number(entry?.price ?? 0);
    if (Number.isFinite(priced) && priced > 0) continue;
    const key = normalizePriceText(name);
    if (!key) continue;
    // Match the full name, or all of its words, so "حشو العصب" and "حشو عصب" both hit.
    const words = key.split(" ").filter(Boolean);
    const hit = text.includes(key) || (words.length > 1 && words.every((w) => text.includes(w)));
    if (hit) return name;
  }
  return null;
}

/** Is this message asking what something costs, in either language? */
export function priceQuestionAsked(patientText: string): boolean {
  return PRICE_ASK.test(normalizePriceText(patientText));
}

/**
 * Does the reply send the patient to a phone number, or tell them to call the clinic? The bot IS the
 * clinic's number, so for a price question that answer is a dead end (Ahmed's finding). Matched on
 * the clinic's own number and on the ordinary ways of saying "call us".
 *
 * The phrase patterns below are kept for the exact shapes they already covered, but they are not what
 * this function relies on any more: a phrase list is always narrower than the language. Live on
 * 2026-12-14 a reply escaped with an adverb between the verb and the noun — «يرجى التواصل مباشرة مع
 * العيادة للحصول على التفاصيل» — which the adjacency patterns could not see. The structural rule at
 * the end catches that class: a contact verb ANYWHERE plus the clinic as the thing to contact.
 */
export function refersToClinicPhone(reply: string, clinicPhone?: string | null): boolean {
  const text = String(reply ?? "");
  if (
    /(?:تتواصل|تواصل|يتواصل|التواصل|كلّم|كلم|اتصل|اتصلي|رن على|اتصال)\s*(?:مع|على|ب|علي)?\s*(?:إدارة\s*|ادارة\s*)?(?:العيادة|المركز|الاستقبال|الادارة|الإدارة|شؤون المرضى)|call (?:the )?clinic|contact (?:the )?(?:clinic|clinic management|management|reception|front desk)|give us a call|phone (?:the )?clinic|reach out to (?:the )?clinic|(?:تسأل|اسأل|إسأل|تكلم|تكلمي)\s*(?:فريق\s*)?(?:العيادة|الاستقبال)?\s*(?:على|علي)\s*رقم(?:ها| العيادة| المركز)|رقم\s*العيادة|رقم\s*المركز|رقمها\s*(?:هو|:|في|على)|على\s*رقم\s*العيادة|clinic'?s phone|clinic phone number|on the clinic phone/i.test(text)
  ) {
    return true;
  }
  const digits = String(clinicPhone ?? "").replace(/\D/g, "");
  if (digits.length >= 8) {
    const tail = digits.slice(-8);
    const replyDigits = text.replace(/\D/g, "");
    if (replyDigits.includes(tail)) return true;
  }
  return sendsPatientToContactTheClinic(text);
}

/** A verb of contacting, wherever it sits in the sentence (any inflection the language uses). */
const CONTACT_VERB =
  /(?:تواصل|يتواصل|تتواصل|اتواصل|اتصل|يتصل|تتصلى|كلم|يكلم|كلمى|تكلم|راسل|يراسل|زور|يزور|تعال|روح|اسأل|يسأل|تسأل|نسأل|اسال|تسال|رن|contact|call|phone|message|whatsapp|visit|reach|email|ask)/i;
/** The clinic as the thing to be contacted. */
const CLINIC_OBJECT =
  /(?:العياده|العيادة|عياده|عيادة|المركز|مركز|الاستقبال|استقبال|الاداره|الإدارة|ادارة|إدارة|فريق\s*العياده|فريق\s*العيادة|الطبيب|الدكتور|clinic|reception|front\s*desk|management|the\s*team|staff)/i;
/** "contact us" is the same dead end without naming the clinic. */
const CONTACT_US = /(?:اتصل|تواصل|كلم|راسل)\s*(?:بنا|علينا|فينا)|contact\s*us|call\s*us|message\s*us|reach\s*us/i;

/**
 * A structural test, not a phrase list: does this reply tell the patient to contact the clinic?
 * The verb and the clinic may sit anywhere in the sentence, in any order, with anything between
 * them — which is exactly the escape that got through live.
 */
export function sendsPatientToContactTheClinic(reply: string): boolean {
  const text = normalizePriceText(String(reply ?? ""));
  if (!text) return false;
  if (CONTACT_US.test(text)) return true;
  return CONTACT_VERB.test(text) && CLINIC_OBJECT.test(text);
}

/**
 * The same promise without naming a service, for a price question we cannot tie to one entry: a
 * price list question, or a service named in another language.
 */
export function unpricedReplyGeneric(lang: "ar" | "en"): string {
  if (lang === "en") {
    return "I do not have a price recorded for that, so I am passing your question to the clinic team and they will get back to you with it. Would you like me to book you an appointment in the meantime?";
  }
  return "السعر ده مش مسجل عندنا دلوقتي، وهوصّل سؤالك لفريق العيادة وهما هيرجعوا لك بالتفاصيل. تحب أحجزلك موعد في الوقت ده؟";
}

/** What the patient is told when the price is not recorded. Never the clinic's own number. */
export function unpricedReply(service: string, lang: "ar" | "en"): string {
  if (lang === "en") {
    return `We do not have a price recorded for ${service}. I am passing your question to the clinic team and they will get back to you with it. Would you like me to book you an appointment in the meantime?`;
  }
  return `سعر ${service} مش مسجل عندنا دلوقتي، وهوصّل سؤالك لفريق العيادة وهما هيرجعوا لك بالتفاصيل. تحب أحجزلك موعد في الوقت ده؟`;
}

const HAGGLE_ASK =
  /(خصم|ببلاش|بلاش|مجان|ارخص|رخيص|غالي|كتير عليا|كتر عليا|نزل السعر|قلل السعر|\d+\s*(?:كتير|اوفر|أوفر)|اعمليها\s*\d|اعملهالي|discount|cheaper|too expensive|for free|free of charge)/i;

/** Is the patient pushing on what the visit costs, rather than asking a price we could look up? */
export function haggleAsked(patientText: string): boolean {
  return HAGGLE_ASK.test(normalizePriceText(patientText));
}

/**
 * The price is the clinic's to set. Saying so is honest; sending the patient to "contact the
 * administration directly" is not an answer, because this chat is the clinic's line (live, a07:
 * «يفضل تتواصل مع إدارة العيادة مباشرة»). This states the limit, then leaves the patient with two
 * things they can actually do here: book, or have their note carried to the team.
 */
export function haggleReply(lang: "ar" | "en"): string {
  if (lang === "en") {
    return "The price is set by the clinic, and I cannot change it or promise a discount. What I can do is book you the nearest open appointment, and pass your note to the clinic team, who will reply to you here.";
  }
  return "السعر متحدد من العيادة ومش من حقي أعدّله أو أوعدك بخصم. اللي أقدر أعمله إني أحجزلك أقرب موعد متاح، وأوصّل ملاحظتك للإدارة وهما هيرجعوا لك هنا.";
}

/** Any other reply whose only route is "contact the clinic": same dead end, without the price frame. */
export function deadEndReply(lang: "ar" | "en"): string {
  if (lang === "en") {
    return "That one needs someone from the clinic team to answer, so I am passing it to them and they will reply to you here. If you would like, I can also book you the nearest open appointment.";
  }
  return "معلش، الحاجة دي محتاجة حد من فريق العيادة يرد عليك فيها، فهوصّلها لهم وهما هيرجعوا لك هنا. ولو تحب أحجزلك موعد في أقرب وقت متاح، قولي وأنا أظبطه.";
}


/** An admission of missing information is not a complete answer or a staff handoff. */
export function isBareInformationDeadEnd(reply: string): boolean {
  const text = normalizePriceText(reply);
  if (!text) return false;
  // A reply with an actual staff next step is already covered. This is not a synonym for
  // inability to book, diagnose, show media, or confirm a payment.
  if (/(?:فريق العياده|الاستقبال|الموظف|حد هيرد|هنرد عليك|هيوصل|هيوصلك)|\b(?:clinic team|clinic staff|front desk|reception(?:ist)?|get back to you)\b/i.test(text)) return false;
  // Structural, not a phrase list (2026-12-14 live): «المعلومة دي مش متاحة عندي، هبعث سؤالك.» said the
  // information was missing without the exact words the old pattern knew, and reached the patient as
  // a two-clause dead end. What makes it a dead end is an unavailability marker applied to
  // INFORMATION (not to a slot), with no staff next step in the same reply.
  const unavailableAboutInformation =
    /(?:مش|غير|لا)\s*(?:متاح[هة]?|متوفر[هة]?|مسجل[هة]?|موجود[هة]?|متوفره)/i.test(text) &&
    /(?:معلوم[هةات]|معلومات|تفاصيل|بيانات|سعر|السعر|سجلات|record)/i.test(text);
  if (unavailableAboutInformation) return true;
  const unavailableInEnglish =
    /(?:do not|don t|does not|doesn t|no)\s+(?:have|has)\s+(?:that|this|the|any)?\s*(?:information|details|data|record|price)/i.test(text);
  if (unavailableInEnglish) return true;
  return /^(?:(?:sorry|unfortunately|i m sorry|i am sorry)\s+)?(?:i|we) (?:do not|don t|don t currently|currently do not|did not) (?:have|know) (?:that|this|the|any|enough|confirmed)?\s*(?:information|details|answer|data)|^(?:(?:sorry|unfortunately)\s+)?(?:i|we) (?:can t|cannot|am unable to|are unable to) (?:answer that|confirm (?:that|this|whether)|find (?:that|this) information)|^(?:(?:معلش|اسف|للاسف)\s+)?(?:(?:انا |احنا )?(?:مش عارف[ه]?|معنديش|ماعندناش|مافيش|مفيش|ما عنديش|ما عندناش)(?=\s|$)|(?:المعلومه|المعلومات|التفاصيل) (?:دي )?مش متوفره)\s*(?:المعلومه|معلومات|تفاصيل|الاجابه|المعلومات|التفاصيل|عن|بخصوص|$)(?=\s|$)/i.test(text);
}

/**
 * Does this reply promise the patient that a person will follow up (2026-12-14, verifier)?
 *
 * Two shapes reached patients with nothing queued behind them: "بعتّ سؤالك لفريق العيادة" with no
 * row, and "Dr. Mona will answer your medical questions at your visit", which defers the question
 * instead of answering it. A promise in the text with no row is a promise nobody keeps, so the
 * caller must write the row before this message is sent.
 */
/**
 * The class, not the phrase (2026-12-15, verifier): a promise of a human is a NOTIFYING verb plus a
 * CONTACTING verb aimed at the patient — "I have notified the dentist and they will call you back",
 * «سأخبر الطبيب وسيتواصل معك». A list of sentences caught 2 of 12 natural phrasings; the class
 * catches them all, and it does not fire on an ordinary answer like "you can call us and tell us
 * your name", because the contact there is aimed at the clinic, not at the patient.
 */
const NOTIFY_VERB =
  /(?:notif(?:y|ied|ying)|inform(?:ed|ing)?|tell|told|letting\s+[a-z\s]{0,15}know|let\s+[a-z\s]{0,15}know|let\s+(?:the\s+)?(?:team|clinic|doctor|dentist|staff)\s+know|arrang(?:e|ed|ing)|flag(?:ged|ging)?|pass(?:ed|ing)?|forward(?:ed|ing)?|shar(?:e|ed|ing)|messag(?:e|ed|ing)|alert(?:ed|ing)?|brief(?:ed|ing)?|ask(?:ed|ing)?|will\s+have\s+(?:one|someone|a\s+member|our|the)|someone|somebody|a\s+member\s+of|one\s+of\s+our|our\s+(?:team|staff)|the\s+(?:clinic\s+)?team|حد\s+من|واحد\s+من|سأخبر|ساخبر|اخبر|أخبر|ابلغ|أبلغ|بلّغ|بلغت|هبلّغ|هبلغ|هخبر|خبرت|هقول|قولت|وصلت|هوصل|حولت|تحويل|سجلت|هسجل|نبهت|نبّهت|كلمت)/iu;

/**
 * Contact aimed at the patient, not at the clinic.
 *
 * Egyptian Arabic attaches the pronoun to the verb («هيكلمك», «هيبعتلك», «هيرد عليك»), which is how a
 * model actually writes it — a preposition after the verb was the wrong test (2026-12-15, verifier).
 */
const CONTACT_PATIENT =
  /(?:call\s+you|call\s+you\s+back|get\s+back\s+to\s+you|contact\s+you|reply\s+to\s+you|reply\s+here|follow\s+up\s+with\s+you|reach\s+out\s+to\s+you|ring\s+you|phone\s+you|answer\s+you|(?:هيتواصل|يتواصل|هيتصل|يتصل|هيكلم|يكلم|هكلم|هيرد|يرد|هيجاوب|يجاوب|هيرجع|يرجع|هيبعت|يبعت|هيبلغ|هيجيب)(?:ك|ه|ها|كم|هم)?\s*(?:معاك|معك|عليك|بيك|لك)?)/iu;

/**
 * A promise with no contact verb at all: the model says the team was told, and nothing else.
 * "I have flagged this for the team", "the dentist has been informed", «هبعت الرسالة للدكتور».
 */
const NOTIFY_ONLY =
  /(?:(?:flag(?:ged)?|inform(?:ed)?|not(?:ed)?|told|pass(?:ed)?|forward(?:ed)?|shar(?:ed)?|alert(?:ed)?|brief(?:ed)?)\s+(?:this|it|that|your\s+\w+)\s*(?:on\s*)?(?:to|for|with)?\s*(?:the\s+)?(?:team|clinic|doctor|dentist|staff))|(?:the\s+(?:team|clinic|doctor|dentist|staff)\s+(?:has\s+been\s+|have\s+been\s+)?(?:informed|notified|told|alerted|flagged))|(?:هبعت\s+(?:الرسال[هة]|رسالتك|الطلب|طلبك))|(?:هحولك|هحوّلك|تحويلك)|(?:هخلي\s+حد)|(?:(?:هيتم|سيتم|يتم)\s+(?:التواصل|الاتصال)\s*(?:معاك|معك|بيك))|(?:(?:الرسال[هة]|رسالتك|طلبك)\s+(?:وصلت|وصل))|(?:هجيبلك\s+(?:رد|كلام|خبر))|(?:(?:we(?:'ll|ll|\s+(?:ll|will))|well)\s+(?:follow\s+up|get\s+back|call\s+you|contact\s+you|reply|ring\s+you))|(?:هبلغ|هنبلغ|هكلم|هكلمه)\s+(?:ال)?(?:دكتور|طبيب|فريق|عياد[هة])/iu;

/**
 * A notifying verb aimed at the team, the doctor, the clinic or the reception — sufficient on its own.
 * The normalizer writes «ة» as «ه», so both spellings are here.
 */
const NOTIFY_TO_CLINIC =
  /(?:(?:notif(?:y|ied)|inform(?:ed)?|tell|told|let\s+[a-z\s]{0,15}know|flag(?:ged)?|pass(?:ed)?|forward(?:ed)?|alert(?:ed)?|message[d]?)\s+(?:it\s+|this\s+|that\s+)?(?:to\s+|for\s+)?(?:the\s+)?(?:team|clinic|doctor|dentist|staff|reception|receptionist))|(?:let\s+(?:the\s+)?(?:team|clinic|doctor|dentist|staff)\s+know)|(?:هبعت|هبلغ|سأبلغ|سابلغ|أبلغ|ابلغ|بلغت|هخبر|سأخبر|ساخبر|أخبر|اخبر|هقول|هكلم|كلمت|حولت|هحول|هوصل|وصلت|سجلت)\s+(?:ال|لل|ل|لـ)?(?:دكتور|طبيب|فريق|عياد[هة]|استقبال|استقبال[هة])/iu;

/** A sentence that promises the patient a human will come back to them. */
export function claimsHumanFollowUp(text: string): boolean {
  const t = normalizePriceText(String(text ?? ""));
  if (!t) return false;
  if (NOTIFY_VERB.test(t) && CONTACT_PATIENT.test(t)) return true;
  if (NOTIFY_ONLY.test(t)) return true;
  // A notifying verb aimed at the clinic is enough on its own (2026-12-15, verifier): «سأبلغ الطبيب»,
  // «هبعت للدكتور», "I will let the team know" all tell the patient the clinic was told, and whether
  // a contact verb happens to follow is not the patient's business.
  if (NOTIFY_TO_CLINIC.test(t)) return true;
  // "The doctor will call you": the subject itself is the clinic, and the contact is aimed at the
  // patient.
  if (/(?:the\s+)?(?:doctor|dentist|clinic|team|staff|receptionist|front\s+desk|secretary)\b/i.test(t) && CONTACT_PATIENT.test(t)) return true;
  // The patient's own message was handed to the clinic: a promise even when no contact verb follows.
  return /(?:تم\s*)?(?:تحويل|ارسال|إرسال|تمرير|تسجيل|تبليغ)\s*(?:سؤالك|رسالتك|طلبك|ملاحظتك)/u.test(t) ||
    /\b(?:passed|forwarded|sent|shared)\s+(?:your\s+)?(?:question|message|request|note)\b/i.test(t);
}

export function promisesStaffFollowUp(reply: string): boolean {
  const text = normalizePriceText(String(reply ?? ""));
  if (!text) return false;
  const arabic =
    /(?:بعتّ|بعت|وصلّت|وصلت|هوصّل|هوصل|بلّغت|بلغت|سجلت|حولت)\s*(?:سؤالك|رسالتك|ملاحظتك|طلبك|كلامك)/.test(text) ||
    /فريق\s*العياد[هة]\s*(?:هيرد|هيتواصل|هيرجع|هيبعت)/.test(text) ||
    /هيرد\s*عليك\s*(?:حد|فريق|الدكتور|الطبيب)/.test(text) ||
    /(?:الدكتور|الطبيب|د\.)\s*[^.؟\n]{0,40}(?:هيرد|هيجاوب|يرد)\s*(?:عليك)?\s*(?:في\s*(?:الزيارة|العيادة|وقت\s*الزيارة)|عند\s*الزيارة)/.test(text) ||
    // The same promise the other way round, and the shapes the model actually writes (2026-12-15,
    // verifier): «هبلغ الدكتور», «هيتواصل معاك حد من العيادة», «هنرد عليك في أقرب وقت»,
    // «تم تحويل سؤالك للعيادة», «اسأل الدكتور في الزيارة وهيجاوبك».
    /(?:هبلغ|هبلّغ|بلغت|بلّغت|هوصل|هوصّل|وصلت|وصلّت|حولت|هحول)\s*(?:ال)?(?:دكتور|طبيب|عيادة|فريق)/.test(text) ||
    /(?:هيتواصل|هيتواصلوا|هيكلمك|هيكلموا|هيتصلوا|هيتصل)\s*(?:معاك|معك|بيك)/.test(text) ||
    /(?:هنرد|هيردوا|هيرد|هنجاوب|هيجاوبوا)\s*عليك/.test(text) ||
    /تم\s*(?:تحويل|ارسال|إرسال|تمرير)\s*(?:سؤالك|رسالتك|طلبك)/.test(text) ||
    // normalizePriceText writes «ة» as «ه», so every word that carries one is spelled both ways.
    /(?:في|عند)\s*(?:الزيار[هة]|العياد[هة])[^.\n]{0,40}(?:هيجاوب|هيرد|هيوضح)/.test(text);
  const english =
    /\b(?:passed|sent|forwarded|shared)\s+(?:your\s+)?(?:question|message|note|request)\b/i.test(text) ||
    /\b(?:clinic\s+)?team\s+will\s+(?:reply|get\s+back|follow\s+up|contact)/i.test(text) ||
    /\b(?:will|can)\s+answer\s+(?:your|any)\s+(?:medical\s+)?questions?\s+(?:at|during)\s+(?:your|the)\s+visit/i.test(text) ||
    /\b(?:answer|discuss|address)\s+(?:that|this|it|your\s+questions?)\s+(?:at|during)\s+(?:your|the)\s+visit/i.test(text) ||
    /\b(?:someone|a\s+member\s+of\s+(?:the\s+)?(?:clinic\s+)?team|a\s+colleague)\s+(?:from\s+(?:the\s+)?clinic\s+)?(?:will|is\s+going\s+to)\s+(?:contact|call|reply\s+to|get\s+back\s+to)\s+you/i.test(text);
  return arabic || english || claimsHumanFollowUp(reply);
}
