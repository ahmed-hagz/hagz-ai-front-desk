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
  return {
    ...reply,
    reply: cleaned || (lang === "en" ? FALLBACK_EN : FALLBACK_AR),
  };
}
