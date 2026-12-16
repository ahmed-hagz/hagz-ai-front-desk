/**
 * Round 32 (2026-12-11): the reply is written by a second, focused call. Everything the engine
 * guarantees has to survive that rewrite, so the guards are pure and tested here: a rewrite can
 * only reword, never introduce a name, a number, a fake internal action or a repeated closing.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { acceptPolishedReply } from "../src/llm.js";

const ctx = {
  patientText: "بكام الكشف؟",
  patientName: null,
  recent: [
    { role: "user" as const, content: "السلام عليكم" },
    { role: "assistant" as const, content: "وعليكم السلام، أهلاً بيك في عيادة النور. تحب أحجز موعد؟" },
    { role: "user" as const, content: "بكام الكشف؟" },
  ],
};

test("a natural rewrite that answers the question is accepted", () => {
  const draft = "سعر الكشف العام هو 200 جنيه. تحب أحجز موعد؟";
  const candidate = "الكشف العام بـ200 جنيه، والدفع في العيادة.";
  assert.equal(acceptPolishedReply(draft, candidate, ctx), candidate);
});

test("a rewrite that invents a patient name is refused", () => {
  const draft = "سعر الكشف العام هو 200 جنيه. تحب أحجز موعد؟";
  const candidate = "أهلاً بحضرتك يا أستاذة هبة، الكشف بـ200 جنيه.";
  assert.equal(acceptPolishedReply(draft, candidate, ctx), draft);
});

test("a name the patient actually gave is allowed", () => {
  const named = { ...ctx, patientName: "محمود" };
  const draft = "تمام يا محمود، الكشف 200 جنيه.";
  const candidate = "تمام يا أستاذ محمود، الكشف 200 جنيه.";
  assert.equal(acceptPolishedReply(draft, candidate, named), candidate);
});

test("a rewrite that introduces a number the decision did not carry is refused", () => {
  const draft = "العيادة شغالة بكرة من 9:00 صباحاً.";
  const candidate = "العيادة شغالة بكرة من 9:00 صباحاً لغاية 10:00 بالليل.";
  assert.equal(acceptPolishedReply(draft, candidate, ctx), draft);
});

test("a rewrite that claims an internal action or a booking is refused", () => {
  const draft = "سعر الكشف العام هو 200 جنيه.";
  assert.equal(acceptPolishedReply(draft, "تمام، سجلت شكوتك وبلغت الفريق.", ctx), draft);
  assert.equal(acceptPolishedReply(draft, "تم الحجز يا فندم، الكشف 200 جنيه.", ctx), draft);
});

test("a rewrite that repeats the previous bot line word for word is refused", () => {
  const last = "وعليكم السلام، أهلاً بيك في عيادة النور. تحب أحجز موعد؟";
  assert.equal(acceptPolishedReply("الكشف 200 جنيه.", last, ctx), "الكشف 200 جنيه.");
});

test("an empty, JSON-shaped or oversized rewrite falls back to the decided reply", () => {
  const draft = "الكشف 200 جنيه.";
  assert.equal(acceptPolishedReply(draft, "", ctx), draft);
  assert.equal(acceptPolishedReply(draft, '{"reply":"الكشف 200 جنيه."}', ctx), draft);
  assert.equal(acceptPolishedReply(draft, "ا".repeat(401), ctx), draft);
});

// ── the name guard (round 32, first item) ──────────────────────────────────
import { stripUnbackedName } from "../src/llm.js";

test("a name nobody gave is removed from the sentence", () => {
  const text = "أهلاً بحضرتك يا أستاذة هبة، تحب نأكد حجزك بكرة الساعة 6:00 مساءً؟";
  const cleaned = stripUnbackedName(text, ctx);
  assert.doesNotMatch(cleaned, /هبة/);
  assert.match(cleaned, /تحب نأكد حجزك/, "the rest of the sentence survives");
});

test("a name the patient gave stays", () => {
  const named = { ...ctx, patientName: "محمود" };
  const text = "تمام يا أستاذ محمود، الكشف 200 جنيه.";
  assert.match(stripUnbackedName(text, named), /يا أستاذ محمود/);
});

test("a name from another thread cannot leak in", () => {
  const other = {
    patientText: "اسمي ليه",
    patientName: null,
    recent: [
      { role: "user" as const, content: "اسمي ليه" },
      { role: "assistant" as const, content: "أهلاً بحضرتك يا أستاذة هبة، تحب نأكد حجزك؟" },
    ],
  };
  assert.doesNotMatch(stripUnbackedName("أهلاً بحضرتك يا أستاذة هبة، تحب نأكد حجزك؟", other), /هبة/);
});

// ── the name gap behind the live booking (round 32) ───────────────────────
import { isValidPatientName } from "../src/nameValidator.js";

test("a question word is never accepted as the patient's name", () => {
  // «اسمي ليه» booked an appointment under the name "ليه" in the 2026-12-11 live replay.
  for (const bad of ["ليه", "ازاي", "فين", "امتى", "كام", "مين"]) {
    assert.equal(isValidPatientName(bad), false, `${bad} is a question, not a name`);
  }
  assert.equal(isValidPatientName("محمود"), true, "a real name still passes");
});

// ── first-three wording (round 32) ─────────────────────────────────────────
import { buildSystemPrompt } from "../src/llm.js";

test("the first-three offer must not read as if the day ends there", () => {
  const prompt = buildSystemPrompt();
  assert.match(prompt, /لو طلب ساعة داخل العمل: أكد توفرها/, "a named time inside working hours is confirmed");
});

// ── number words and one-question rule (round 32) ──────────────────────────
test("a time in words the decision did not carry is refused", () => {
  const draft = "أهلاً بيك في عيادة النور، تحب الفترة الصباحية ولا المسائية؟";
  assert.equal(acceptPolishedReply(draft, "مافيش مشكلة، تحبي أسجلهالك بكرة الساعة عشرة؟", ctx), draft);
});

test("a clock the decision did carry is allowed", () => {
  const draft = "أقرب مواعيد بكرة: 9:00 صباحاً، 9:20 صباحاً، أو 9:40 صباحاً. تحب أنهي واحد؟";
  const candidate = "بكرة عندنا 9:00 صباحاً و9:20 صباحاً و9:40 صباحاً، تحب أنهي واحد؟";
  assert.equal(acceptPolishedReply(draft, candidate, ctx), candidate);
});

test("a rewrite that adds a second question is refused", () => {
  const draft = "تحب الفترة الصباحية ولا المسائية؟";
  const candidate = "تحب الفترة الصباحية ولا المسائية؟ ومن فضلك ما اسمك الكريم؟";
  assert.equal(acceptPolishedReply(draft, candidate, ctx), draft);
});

// ── his exact phrasing (round 32) ──────────────────────────────────────────
import { appointmentTime } from "../src/flows.js";

test("«6 المغرب» is a clock time the booking flow can see", () => {
  assert.deepEqual(appointmentTime("6 المغرب"), { hour: 6, minute: 0, period: "pm" });
  assert.deepEqual(appointmentTime("3 العصر"), { hour: 3, minute: 0, period: "pm" });
  assert.deepEqual(appointmentTime("9 الصبح"), { hour: 9, minute: 0, period: "am" });
  assert.deepEqual(appointmentTime("الساعة 6 مساءً"), { hour: 6, minute: 0, period: "pm" });
});

// ── the taken clause (round 32, last item) ─────────────────────────────────
import { ensureTakenClause } from "../src/llm.js";

test("a reply that offers alternatives without saying taken gets the clause", () => {
  const reply = "أقرب مواعيد متاحة يوم السبت 12 ديسمبر: 9:00 صباحاً، 9:20 صباحاً، 9:40 صباحاً. تحب أحجزلك في أنهي واحد؟";
  const out = ensureTakenClause(reply, "6:00 مساءً");
  assert.match(out, /^الساعة 6:00 مساءً محجوزة\./);
  assert.match(out, /9:00 صباحاً/, "the alternatives survive");
});

test("a reply that already says taken is left alone", () => {
  const reply = "الساعة 6:00 مساءً محجوزة. أقرب مواعيد: 9:00 صباحاً.";
  assert.equal(ensureTakenClause(reply, "6:00 مساءً"), reply);
  const other = "معلش، الوقت ده مش متاح. أقرب مواعيد: 9:00 صباحاً.";
  assert.equal(ensureTakenClause(other, "6:00 مساءً"), other);
});

// ── price only when asked (round 32, his style note) ───────────────────────
import { stripUnaskedPrice } from "../src/llm.js";

test("a symptom is never answered with a price", () => {
  const reply = "الدكتور يرد على ده في الكشف. تحب تحجز كشف عام بـ200 جنيه؟";
  const out = stripUnaskedPrice(reply, "عندي ضرس واجعني آخد إيه؟", "reply");
  assert.doesNotMatch(out, /جنيه/);
  assert.match(out, /الدكتور يرد على ده في الكشف/);
});

test("a price the patient asked for stays", () => {
  const reply = "سعر الكشف العام 200 جنيه.";
  assert.equal(stripUnaskedPrice(reply, "بكام الكشف؟", "reply"), reply);
});

test("a booking confirmation keeps its price", () => {
  const reply = "تم حجز موعدك. السعر: 200 جنيه";
  assert.equal(stripUnaskedPrice(reply, "أيوه", "book-something"), reply);
});

// ── no booking question bolted onto a factual answer (round 32) ────────────
import { stripTrailingBookingAsk } from "../src/llm.js";

test("a booking question is removed after a factual answer", () => {
  const cases: Array<[string, string]> = [
    ["عنوان عيادة النور: شارع الجمهورية، أسيوط. تحب أحجز لك موعد؟", "العنوان فين"],
    ["مواعيد العمل من 9:00 صباحاً حتى 10:00 مساءً. تحب أحجز لك موعد؟", "مواعيدكم لحد امتى"],
    ["أهلاً بيك، أنا بخير. تحب أحجز موعد في عيادة النور؟", "عامل ايه"],
    ["العفو، تحت أمرك. تحب أحجز لك موعد؟", "شكرا"],
  ];
  for (const [reply, asked] of cases) {
    const out = stripTrailingBookingAsk(reply, asked);
    assert.doesNotMatch(out, /تحب أحجز|تحب أحجزلك/, `${asked} must not end with a booking ask: ${out}`);
    assert.ok(out.length > 5, "the answer itself survives");
  }
});

test("booking intent keeps the question only on a real booking turn", () => {
  const reply = "أقرب مواعيد بكرة: 9:00 صباحاً، 9:20 صباحاً. تحب أحجز لك في أنهي واحد؟";
  assert.equal(stripTrailingBookingAsk(reply, "عايز احجز بكرة"), reply);
  assert.equal(stripTrailingBookingAsk(reply, "تمام", "reply", [], true), reply, "inside the flow");
  // A booking word from an earlier turn must NOT keep the question on a bare greeting (2026-12-12).
  const greeting = "Hello, welcome to Nour Clinic. How can I help you today? Would you like to book an appointment?";
  const out = stripTrailingBookingAsk(greeting, "Hi", "reply", [{ role: "user", content: "I want to book" }]);
  assert.equal(out, "Hello, welcome to Nour Clinic. How can I help you today?", "the greeting survives whole");
});

test("an English reply with a question mark in the middle is not cut in half", () => {
  const reply = "Hello, welcome to Nour Clinic. How can I help you today? Would you like to book an appointment?";
  assert.equal(stripTrailingBookingAsk(reply, "Hi"), "Hello, welcome to Nour Clinic. How can I help you today?");
});

// ── no claimed history (round 32) ──────────────────────────────────────────
import { stripClaimedHistory } from "../src/llm.js";

test("a fresh thread cannot claim it asked before", () => {
  const reply = "عشان سألتك قبل كده، سيبك من ده وقولي الساعة كام بالظبط تناسبك بكرة عشان أسجلهالك.";
  const out = stripClaimedHistory(reply, [
    { role: "user", content: "عايز احجز بكرة" },
    { role: "assistant", content: reply },
  ]);
  assert.doesNotMatch(out, /سألتك قبل كده|سيبك من ده/);
  assert.match(out, /الساعة كام/);
});

test("a thread that really did ask keeps the reference", () => {
  const reply = "زي ما قلتلك، أقرب ميعاد 9:00 صباحاً، تحب أحجزهولك؟";
  const out = stripClaimedHistory(reply, [
    { role: "user", content: "عايز احجز" },
    { role: "assistant", content: "تحب الفترة الصباحية ولا المسائية؟" },
    { role: "user", content: "الصبح" },
  ]);
  assert.match(out, /زي ما قلتلك/);
});

test("dismissive register is never spoken", () => {
  for (const bad of ["سيبك من ده، قولي الساعة كام؟", "خلاص بلاش، تحب نحجز بكرة؟", "ماله، تحب ميعاد تاني؟"]) {
    const out = stripClaimedHistory(bad, [{ role: "user", content: "عايز احجز" }]);
    assert.doesNotMatch(out, /سيبك من ده|خلاص بلاش|ماله/, `dismissive removed: ${out}`);
  }
});

test("the softer booking nudge is removed from a factual answer too", () => {
  const cases: Array<[string, string]> = [
    ["الحمد لله تمام، أقدر أساعدك بحاجة في حجز المواعيد؟", "عامل ايه"],
    ["تحت أمرك، لو محتاج تحجز ميعاد في عيادة النور عرفني.", "شكرا"],
  ];
  for (const [reply, asked] of cases) {
    const out = stripTrailingBookingAsk(reply, asked);
    assert.doesNotMatch(out, /حجز|ميعاد|موعد/, `${asked} must not end with a booking nudge: ${out}`);
  }
});

// ── a greeting gets a greeting (round 32, his tact note) ───────────────────
import { stripUnsolicitedClinicFacts } from "../src/llm.js";

test("a greeting-only turn never volunteers closure or hours", () => {
  const reply = "وعليكم السلام، أهلاً بيك في عيادة النور. العيادة مغلقة النهاردة إجازة، وساعات العمل من 9:00 صباحاً حتى 10:00 مساءً. تحب أحجزلك موعد؟";
  const out = stripUnsolicitedClinicFacts(reply, "السلام عليكم");
  assert.doesNotMatch(out, /مغلقة|إجازة|ساعات|9:00/);
  assert.match(out, /السلام/);
});

test("a question about today still gets the closed answer", () => {
  const reply = "العيادة مغلقة النهاردة إجازة، وأقرب يوم شغل بكرة السبت.";
  assert.equal(stripUnsolicitedClinicFacts(reply, "النهاردة فاتحين؟"), reply);
  assert.equal(stripUnsolicitedClinicFacts(reply, "عايز احجز النهاردة"), reply);
});

// ── per-kind media notice (round 32) ───────────────────────────────────────
import { mediaNotice } from "../src/server.js";

test("the media notice names what actually arrived", () => {
  assert.match(mediaNotice("voice"), /رسالة صوتية/);
  assert.doesNotMatch(mediaNotice("voice"), /صورة، موقع/);
  assert.match(mediaNotice("image"), /صورة/);
  assert.match(mediaNotice("text", "application/pdf"), /ملف/);
  assert.match(mediaNotice("voice"), /I can't listen/);
});

// ── a booked thread is never contradicted (round 32, his live defect) ──────
import { guardBookedThread } from "../src/llm.js";

const APPT = { label: "الأحد 13 ديسمبر الساعة 4:00 مساءً", hhmm: "16:00" };

test("an invented time on a booked thread is replaced with the real booking", () => {
  const out = guardBookedThread("تمام، أحجزلك 10:00 مساءً مع د. سامي؟", "تمام", APPT);
  assert.doesNotMatch(out, /10:00/);
  assert.match(out, /4:00 مساءً/);
});

test("a denial is replaced with the truth", () => {
  const out = guardBookedThread("معلش، أنا لسه ماحجزتش لك لأنك لسه ما اخترتش ميعاد.", "انت مش حجزتلي؟", APPT);
  assert.doesNotMatch(out, /ماحجزتش/);
  assert.match(out, /موعدك محفوظ/);
});

test("a reply that names the real time is left alone", () => {
  const reply = "موعدك الأحد 13 ديسمبر الساعة 4:00 مساءً، تحب نأكده؟";
  assert.equal(guardBookedThread(reply, "تمام", APPT), reply);
});

test("a thread with no booking is untouched", () => {
  assert.equal(guardBookedThread("أحجزلك 10:00 مساءً؟", "تمام", null), "أحجزلك 10:00 مساءً؟");
});

// ── a bare acknowledgement after a booking (round 32) ──────────────────────
import { isBareAcknowledgement } from "../src/llm.js";

test("acknowledgements are recognised and nothing else is", () => {
  for (const ok of ["تمام", "شكرا", "ماشي", "أوكي", "حاضر", "خلاص"]) assert.equal(isBareAcknowledgement(ok), true, ok);
  for (const no of ["تمام عايز بكرة", "عايز احجز", "ليه", "انت مش حجزتلي؟"]) assert.equal(isBareAcknowledgement(no), false, no);
});
