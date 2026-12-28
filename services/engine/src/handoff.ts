/**
 * Handoff policy (US3): when a chat goes to clinic staff, and when the bot may take it back.
 *
 * Two distinct reasons used to share one path, which is what made the bot fragile:
 *   - a real escalation (patient asked for a human, emergency, genuinely unclear request);
 *   - a technical failure (provider 429/5xx/timeout/JSON) — the model never answered.
 * Only the first should silence the bot. A rate-limit blip must not park a patient in a
 * silent "human takeover" forever (observed live 2026-12-08 on a free-tier key).
 */

/** The `reason` strings `llm.escalateReply()` writes when the provider failed, not the patient. */
const TRANSIENT_REASONS = new Set(["فشل فني مؤقت", "system fallback"]);

/** True when this escalate came from the provider failing, not from the patient's request. */
export function isTransientEscalate(reason?: string | null): boolean {
  return Boolean(reason && TRANSIENT_REASONS.has(reason.trim()));
}

/**
 * Minutes of patient silence after which a chat parked with staff returns to the bot.
 * `HANDOFF_AUTO_RESUME_MINUTES` (default 120). `0` disables auto-resume entirely.
 */
export function autoResumeMinutes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.HANDOFF_AUTO_RESUME_MINUTES ?? 120);
  if (!Number.isFinite(raw) || raw < 0) return 120;
  return Math.floor(raw);
}

/** Auto-resume decision: the patient came back after a long enough silence. */
export function shouldAutoResume(
  lastInteractionIso: string | null | undefined,
  now: Date,
  minutes: number,
): boolean {
  if (minutes <= 0 || !lastInteractionIso) return false;
  const last = new Date(lastInteractionIso).getTime();
  if (!Number.isFinite(last)) return false;
  return now.getTime() - last >= minutes * 60_000;
}

/**
 * What the patient sees when the model could not answer (2026-12-12). A clinic patient must never
 * read «حصل تعطل» or be asked to send the same message again: the words say a person will pick it up
 * here, which is true because the caller writes a staff notification in the same turn.
 */
export function transientReply(lang: "ar" | "en"): string {
  // 2026-12-15 (parent): the line must be usable on its own — say the message is held, say the
  // clinic follows up here, and offer to carry the booking on. It still must not read like a
  // machine, so no technical wording and no "send it again" (see test/handoff.test.ts).
  return lang === "en"
    ? "I have your message and it is saved, so nothing is lost. The clinic team will get back to you here, and I will carry on with your booking as soon as I can."
    : "وصلتني رسالتك وسجلتها، ومش هتضيع. فريق العيادة هيرد عليك هنا، وأول ما الدنيا تظبط معايا هكمل معاك الحجز.";
}

/**
 * The patient reported they did not attend (2026-12-12). A no-show is not a cancellation, and the
 * English used to read like a hospital letter while the Arabic read like a person: both now say the
 * same short thing, and neither tells the patient to type a magic phrase.
 */
export function noShowAcknowledgement(name: string | null | undefined, lang: "ar" | "en"): string {
  const who = String(name ?? "").trim();
  if (lang === "en") {
    return `Thanks for letting us know${who ? `, ${who}` : ""}. I've marked you as not attending. If you'd like a new appointment, tell me and I'll set it up.`;
  }
  return `شكراً${who ? ` يا ${who}` : ""}، سجلت إنك مجتش الموعد. لو تحب نحجزلك ميعاد جديد قولّي وأنا أظبطه.`;
}

/**
 * The clinic has no doctors recorded, so no appointment can be booked (2026-12-12). The patient is
 * never told about «النظام» or «لوحة التحكم»: those are our words, not theirs, and they cannot act
 * on either. The question is handed to the clinic team, who reply here.
 */
export function clinicCannotBookYet(lang: "ar" | "en"): string {
  return lang === "en"
    ? "I can't set an appointment just now. I have flagged it to the clinic team and they will get back to you here."
    : "مش قادر أحجز دلوقتي، وبلّغت فريق العيادة وهما هيرجعوا لك هنا.";
}

/**
 * Was the last thing the patient saw the provider-glitch line? (2026-12-10)
 *
 * Live transcript: a 429 produced the glitch line, and on the next turn the model — reacting to our
 * own failure — chose `escalate` with a reason that did not look transient. That took the chat over
 * for good, and every later message from the patient got an empty reply at 2am with nobody awake.
 * One hiccup must never let the bot remove itself from the conversation.
 */
export function wasGlitchReply(text: string | null | undefined): boolean {
  const t = String(text ?? "").trim();
  return (
    t.length > 0 &&
    (t === transientReply("ar") ||
      t === transientReply("en") ||
      // A provider glitch now answers with the honest line rather than the handoff promise
      // (2026-12-15): both spellings are the glitch.
      /حدث خطأ مؤقت/.test(t) ||
      /Something went wrong on my side/.test(t))
  );
}
