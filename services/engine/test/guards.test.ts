import { test } from "node:test";
import assert from "node:assert/strict";
import {
  answerOffTopic,
  answerTakenSlotQuestion,
  escalateRepeatedComplaint,
  isFrancoArabic,
  isVagueAgreement,
  proposeFirstSlot,
  resolveBareYes,
  stripFalseCompletionClaim,
  ensureAddressOnLocationQuestion,
} from "../src/guards.js";
import type { LlmReply } from "../src/llm.js";
import { clipInboundText } from "../src/server.js";

const base = (reply: string): LlmReply => ({
  intent: "book",
  confidence: 0.9,
  action: "reply",
  patient_name: null,
  doctor_name: null,
  reply,
  slot: null,
  reason: null,
});

test("vague agreement is recognised in Arabic, Egyptian and English", () => {
  for (const t of ["أي وقت يناسبك", "اي وقت", "اللي يناسبك", "مفرقش", "whenever", "any time", "whatever suits you"]) {
    assert.equal(isVagueAgreement(t), true, t);
  }
  for (const t of ["الساعة 9", "بكرة الصبح", "اسمي محمد", "book me at 10"]) {
    assert.equal(isVagueAgreement(t), false, t);
  }
});

test("a repeated question becomes a concrete offer", () => {
  const out = proposeFirstSlot(
    base("لسه محتاج تحدد الساعة اللي تناسبك"),
    { start_at: "2026-12-09T09:20:00", end_at: "2026-12-09T09:40:00" },
    "9:20 صباحاً",
    "د. منى عبد الرحمن",
    "ar",
  );
  assert.match(out.reply, /9:20 صباحاً/);
  assert.match(out.reply, /تحب أحجزهولك/);
  assert.ok(!/محتاج تحدد/.test(out.reply), "the old question is gone");
});

test("no slot available → the guard leaves the reply alone", () => {
  const original = base("لسه محتاج تحدد الساعة");
  assert.equal(proposeFirstSlot(original, null, "9:20", null, "ar").reply, original.reply);
});

test("an unsupported 'the doctor is there' answer is replaced with the data-only line", () => {
  const out = answerTakenSlotQuestion(
    base("الدكتور موجود. تحب أحجزلك 9:20؟"),
    "ليه الميعاد مش متاح؟ الدكتور مش موجود؟",
    "9:20 صباحاً، 9:40 صباحاً",
    "ar",
  );
  assert.ok(!/الدكتور موجود/.test(out.reply), "the claim is gone");
  assert.match(out.reply, /معنديش تفاصيل/);
  assert.match(out.reply, /9:20 صباحاً/);
});

test("a normal answer to the same question is untouched", () => {
  const original = base("ميعاد 9:00 محجوز، وأقرب مواعيد: 9:20 و9:40.");
  assert.equal(answerTakenSlotQuestion(original, "ليه الميعاد مش متاح؟", "9:20", "ar").reply, original.reply);
});

test("Franco-Arabic is Arabic, not English", () => {
  assert.equal(isFrancoArabic("3ayez a7gez bokra el sob7"), true);
  assert.equal(isFrancoArabic("esmy Mohamed"), true);
  assert.equal(isFrancoArabic("hello i want to book"), false);
  assert.equal(isFrancoArabic("عايز أحجز بكرة"), false);
});

test("a bare 'أيوه' after a doctor+time question becomes a concrete one-line offer", () => {
  const out = resolveBareYes(
    base("عذراً يا أستاذ محمد، لم تحدد الدكتور ولا الميعاد."),
    "أيوه",
    "تحب تحجز مع د. منى عبد الرحمن ولا د. كريم فؤاد، وأنهي ميعاد؟",
    "د. منى عبد الرحمن",
    { start_at: "2026-12-09T09:20:00", end_at: "2026-12-09T09:40:00" },
    "9:20 صباحاً",
    "ar",
  );
  assert.match(out.reply, /أحجزلك 9:20 صباحاً مع د\. منى عبد الرحمن/);
});

test("a bare 'أيوه' with no doctor question in the last reply is left alone", () => {
  const original = base("لسه محتاج تحدد الساعة");
  assert.equal(resolveBareYes(original, "أيوه", "تحب الساعة كام؟", null, null, "9:20", "ar").reply, original.reply);
});

test("an invented 'no vacancies / follow us' answer is replaced with the honest line", () => {
  const out = answerOffTopic(base("حالياً ليس لدينا وظائف شاغرة، تابعنا لمعرفة المستجدات."), "عندكم شغل؟", "ar");
  assert.ok(!/تابعنا/.test(out.reply), "invented claim removed");
  assert.match(out.reply, /مش متاحة عندي/);
});

test("a normal reply to an unrelated question is untouched", () => {
  const original = base("كشف الأسنان 300 جنيه.");
  assert.equal(answerOffTopic(original, "الكشف بكام؟", "ar").reply, original.reply);
});

test("the same complaint twice gets a real handoff, never the clinic's own number", () => {
  const first = escalateRepeatedComplaint(
    { intent: "other", confidence: 0.9, action: "reply", reply: "معلش حقك عليا", slot: null, reason: null } as any,
    "محدش بيرد عليا خالص",
    "عايز أحجز بكرة",
    "+20227355555",
    "ar",
  );
  assert.ok(!first.reply.includes("+20227355555"), "the first complaint is not a repeat");

  const second = escalateRepeatedComplaint(
    { intent: "other", confidence: 0.9, action: "reply", reply: "معلش حقك عليا", slot: null, reason: null } as any,
    "محدش بيرد عليا خالص!!",
    "محدش بيرد عليا خالص",
    "+20227355555",
    "ar",
  );
  assert.ok(!second.reply.includes("+20227355555"), "never send the patient to the number they are texting");
  assert.match(second.reply, /فريق العيادة/, "the repeat promises a callback");
  assert.match(second.reply, /أحجزلك/, "the booking offer stays open");
  assert.equal(second.reason, "complaint", "the caller records a complaint entry in the staff queue");
  assert.equal(second.action, "reply");
  assert.equal(second.slot, null);
});

test("a repeated message that is not a complaint is left alone", () => {
  const reply = { intent: "book", confidence: 0.9, action: "reply", reply: "بكرة الصبح 9:00", slot: null, reason: null } as any;
  const out = escalateRepeatedComplaint(reply, "بكرة", "بكرة", "+20227355555", "ar");
  assert.equal(out.reply, "بكرة الصبح 9:00");
});

test("an English repeat complaint gets the same route out", () => {
  const out = escalateRepeatedComplaint(
    { intent: "other", confidence: 0.9, action: "reply", reply: "Sorry about that", slot: null, reason: null } as any,
    "Nobody answers me at all",
    "Nobody answers me at all!!",
    "+20227355555",
    "en",
  );
  assert.ok(!out.reply.includes("+20227355555"));
  assert.match(out.reply, /clinic team/);
  assert.match(out.reply, /book you an appointment/);
});

test("a clinic with no phone number never produces an empty route", () => {
  const out = escalateRepeatedComplaint(
    { intent: "other", confidence: 0.9, action: "reply", reply: "معلش", slot: null, reason: null } as any,
    "محدش بيرد عليا خالص",
    "محدش بيرد عليا خالص",
    "",
    "ar",
  );
  assert.match(out.reply, /فريق العيادة/, "the handoff does not depend on a phone number");
});

test("a very long patient message is clipped before it reaches the model, keeping the ask", () => {
  const long = `${"بص أنا عندي مشكلة في الضرس ومحتاج أحجز بسرعة ".repeat(100)}اسمي هدى ورقمي 01000000000`;
  const clipped = clipInboundText(long);
  assert.ok(clipped.length <= 1000, `not clipped: ${clipped.length} chars`);
  assert.ok(clipped.includes("اسمي هدى"), "the end of the message (the ask) must survive");
  assert.ok(clipped.includes("بص أنا"), "the beginning must survive");
  assert.equal(clipInboundText("عايز أحجز بكرة"), "عايز أحجز بكرة", "short messages are untouched");
});

test("a reply that claims the appointment was moved while still asking for the name is corrected", () => {
  const live =
    "تمام، تم تعديل الموعد ليكون بعد 3 أيام الساعة 10:00 صباحاً. من فضلك ما اسمك الكريم لتأكيد الحجز؟";
  const out = stripFalseCompletionClaim(live);
  assert.ok(out, "the false claim must be caught");
  assert.ok(!/تم تعديل/.test(out!), "no claim of a change that did not happen");
  assert.ok(/10:00/.test(out!), "the time on offer survives");
  assert.ok(/اسمك/.test(out!), "the question survives");

  // A real confirmation, or a reply that is not asking for a name, is left alone.
  assert.equal(stripFalseCompletionClaim("تم حجز موعدك يا أستاذ محمد. تفاصيل الحجز: 10:00 صباحاً"), null);
  assert.equal(stripFalseCompletionClaim("تحب أحجزلك بكرة 10:00 صباحاً؟"), null);
});

test("a 'where is the clinic' question always gets the address", () => {
  const address = "١٢ شارع الجيش، وسط البلد، القاهرة";
  const live = "أقرب ركنة للعيادة في جراج التحرير، على بعد دقيقتين مشي.";
  const out = ensureAddressOnLocationQuestion(live, "العيادة فين بالظبط؟ وفيه باركينج؟", address);
  assert.ok(out, "the address must be added");
  assert.ok(out!.includes(address), "the clinic's own address is used");
  assert.ok(out!.includes("جراج التحرير"), "the useful parking answer survives");

  assert.equal(ensureAddressOnLocationQuestion(`العنوان: ${address}`, "العيادة فين؟", address), null);
  assert.equal(ensureAddressOnLocationQuestion(live, "الكشف بكام؟", address), null);
});
