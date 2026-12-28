/**
 * Promise guard: the bot may never promise a follow-up it cannot perform.
 *
 * "سيتم التواصل معك" / "I will check and get back to you" is a promise only a human can
 * keep. When the reply is not an actual handoff (`action: "escalate"`), such a sentence is
 * cut, and the patient is told the question goes to the clinic team, who answer here. Never the
 * clinic's phone number: this chat is that number (2026-12-09).
 */
import type { LlmReply } from "./llm.js";

const PROMISE_AR =
  /(سيتم التواصل معك|سيتم التواصل مع حضرتك|هنتواصل معاك|هنتواصل معك|هنكلمك|هنتصل بيك|هنتصل بك|سنتواصل|هنبلغك|هنبلغ حضرتك|سيتم إبلاغك|هرد عليك|هسأل وأرد|هسال وارد|هستفسر وأرد|هنرد عليك|سيتم الرد عليك|هستأذن وأرد|هشوف وأرد|هستفسر لك|تم تسجيل طلب|تم تسجيل حجزك|تم تأكيد طلب|تم استلام طلب|طلب حجزك مسجل|تم حجز طلب)/u;
const PROMISE_EN =
  /\b(?:we(?:'ll| will) (?:contact|call|get back to|reach out to|let you know|check)|i(?:'ll| will) (?:check|ask|confirm and get back|get back|find out|let you know|look into)|someone (?:from the clinic )?will (?:contact|call|get back)|staff will (?:contact|call|get back)|(?:booking )?request (?:has been|is|was) (?:noted|recorded|received|confirmed)|i(?:'ve| have) (?:noted|recorded) your (?:booking )?request)\b/iu;

const FALLBACK_AR =
  "المعلومة دي مش متاحة عندي دلوقتي، بس أقدر أوصّلها لفريق العيادة وهما هيرجعوا لك هنا.";
const FALLBACK_EN =
  "I do not have that information right now, but I can pass it to the clinic team and they will reply to you here.";

/** Cut one clause/sentence from the promise word onward, keeping the rest readable. */
function cutClause(sentence: string, matchIndex: number): string {
  const before = sentence.slice(0, matchIndex);
  const cutAt = Math.max(
    before.lastIndexOf("،"),
    before.lastIndexOf(","),
    before.lastIndexOf("؛"),
    before.lastIndexOf(";"),
  );
  if (cutAt > 0) return before.slice(0, cutAt).trim();
  return before.trim();
}

export function stripUnbackedPromise(reply: LlmReply, lang: "ar" | "en" = "ar"): LlmReply {
  const text = reply.reply ?? "";
  // A real handoff does mean staff will reach out: keep the wording there.
  if (!text || reply.action === "escalate") return reply;

  const pattern = lang === "en" ? PROMISE_EN : new RegExp(`${PROMISE_AR.source}|${PROMISE_EN.source}`, "iu");
  const sentences = text.split(/(?<=[.؟?!\n])/u);
  let changed = false;
  const kept: string[] = [];
  for (const sentence of sentences) {
    const m = pattern.exec(sentence);
    if (!m) {
      kept.push(sentence);
      continue;
    }
    changed = true;
    const rest = cutClause(sentence, m.index);
    if (rest) kept.push(rest.replace(/\s+$/u, "") + (/[.؟!]$/u.test(rest) ? " " : ". "));
  }
  if (!changed) return reply;
  const cleaned = kept
    .join("")
    .replace(/\s{2,}/gu, " ")
    .replace(/([\u0600-\u06FF])(\d)/gu, "$1 $2")
    .replace(/(\d)([\u0600-\u06FF])/gu, "$1 $2")
    .trim();
  // A cut that leaves a dangling connector is not a sentence ("Ill let the clinic know and."). The
  // patient gets the whole honest line instead of a fragment (2026-12-15, verifier).
  const fragment = /(?:\b(?:and|or|but|so)|[،,]|\bو|\bأو|\bلكن)[\s.،]*$/u.test(cleaned) || cleaned.length < 12;
  return {
    ...reply,
    reply: cleaned && !fragment ? cleaned : lang === "en" ? FALLBACK_EN : FALLBACK_AR,
  };
}

/**
 * A reply may not tell the patient they named or chose a time the record does not hold (2026-12-15).
 *
 * Live Arabic: «إنت طلبت 5:00 مساءً. أأكدهولك؟» for a time the model had proposed and the patient never
 * named. A held time is not a choice, and a clinic reading that transcript would believe the patient
 * picked it. When the reply claims a patient choice, the claim is checked against the record; a claim
 * the record cannot back is dropped with the whole reply, because the rest of it was written on top
 * of that claim.
 */
const CLAIM_AR =
  /(?:(?:إنت|انت|حضرتك|أنت)\s*(?:طلبت|اخترت|حجزت|حددت)|طلبت\s*(?:الساعة|ميعاد|الوقت)|اخترت\s*(?:الساعة|ميعاد|الوقت))/u;
const CLAIM_EN = /\byou\s+(?:asked for|chose|requested|picked|selected)\b/iu;

export function claimsPatientChoice(text: string): boolean {
  return CLAIM_AR.test(text ?? "") || CLAIM_EN.test(text ?? "");
}

/** The clock time the reply says the patient asked for, as HH:MM, or null. */
function claimedClock(text: string): string | null {
  const m = /(\d{1,2})\s*[:.]\s*(\d{2})/.exec(text ?? "") ?? /(\d{1,2})\s*(?:am|pm|ص|م)\b/i.exec(text ?? "");
  if (!m) return null;
  const h = Number(m[1]);
  const min = m[2] && m[2].length === 2 ? Number(m[2]) : 0;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

export function stripUnclaimedChoice(
  reply: LlmReply,
  record: { start_at?: string } | null | undefined,
  askFallback: string,
): LlmReply {
  const text = reply.reply ?? "";
  if (!text || reply.action === "escalate") return reply;
  if (!claimsPatientChoice(text)) return reply;
  const claimed = claimedClock(text);
  const recorded = String(record?.start_at ?? "").slice(11, 16);
  if (claimed && recorded && claimed === recorded) return reply;
  return { ...reply, action: "reply", slot: null, reply: askFallback } as LlmReply;
}

/**
 * A relative day word in the model's own sentence must match the slot it is talking about
 * (2026-12-15, parent). Live: «موعد الساعة 10:00 صباحاً متاح اليوم بكل سرور» was sent for a slot on
 * 16 December. Same class as the «النهاردة» bug the engine already fixed in its own lines, but here
 * it is the model's prose, so the sentence is corrected against the record rather than trusted.
 *
 * `label` is what to say when the slot is neither today nor tomorrow (a formatted date).
 */
// Arabic needs a Unicode-aware boundary: \b is ASCII-only and never matches around Arabic letters.
const TODAY_WORDS_AR = /(?<![\p{L}])(النهاردة|النهارده|اليوم)(?![\p{L}])/gu;
const TOMORROW_WORDS_AR = /(?<![\p{L}])(بكرة|بكره|غدا|غداً)(?![\p{L}])/gu;
const TODAY_WORDS_EN = /(?<![A-Za-z])(today)(?![A-Za-z])/gi;
const TOMORROW_WORDS_EN = /(?<![A-Za-z])(tomorrow)(?![A-Za-z])/gi;

export function fixRelativeDayWords(
  text: string,
  slotDay: string,
  today: string,
  lang: "ar" | "en",
  label: string,
): string {
  const said = String(text ?? "");
  if (!said || !slotDay || !today) return said;
  const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const correct = slotDay === today ? "today" : slotDay === tomorrow ? "tomorrow" : "other";
  const todayWord = lang === "en" ? "today" : "النهاردة";
  const tomorrowWord = lang === "en" ? "tomorrow" : "بكرة";
  const replacement = correct === "today" ? todayWord : correct === "tomorrow" ? tomorrowWord : label;
  if (correct === "today") {
    // «بكرة» about a slot that is today is the dangerous direction: it moves the patient's day.
    return said
      .replace(TOMORROW_WORDS_AR, replacement)
      .replace(TOMORROW_WORDS_EN, replacement);
  }
  if (correct === "tomorrow") {
    return said.replace(TODAY_WORDS_AR, replacement).replace(TODAY_WORDS_EN, replacement);
  }
  return said
    .replace(TODAY_WORDS_AR, replacement)
    .replace(TOMORROW_WORDS_AR, replacement)
    .replace(TODAY_WORDS_EN, replacement)
    .replace(TOMORROW_WORDS_EN, replacement);
}
