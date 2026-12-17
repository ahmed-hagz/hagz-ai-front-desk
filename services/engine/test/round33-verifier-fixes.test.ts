import test from "node:test";
import assert from "node:assert/strict";
import { answerOffTopic } from "../src/guards.js";
import { refersToClinicPhone } from "../src/unpricedService.js";
import { clinicCannotBookYet, noShowAcknowledgement } from "../src/handoff.js";
import { stripTrailingBookingAsk, stripUnsolicitedClinicFacts } from "../src/llm.js";
import type { LlmReply } from "../src/llm.js";

// The independent verifier's findings, 2026-12-12, pinned so they cannot come back.

const reply = (text: string): LlmReply =>
  ({
    intent: "other",
    confidence: 1,
    action: "reply",
    patient_name: null,
    doctor_name: null,
    reply: text,
    slot: null,
    reason: null,
  }) as LlmReply;

test("a correct address answer survives, even with a street number in it", () => {
  const address = "العيادة في شارع الجيش، على رقم 12.";
  assert.equal(refersToClinicPhone(address), false, "a street number is not the clinic's phone");
  const kept = answerOffTopic(reply(address), "فين العيادة؟", "ar");
  assert.equal(kept.reply, address, "a correct answer is never replaced");
  const hours = "ساعات العمل من 9:00 صباحاً حتى 10:00 مساءً عدا الجمعة.";
  assert.equal(answerOffTopic(reply(hours), "انتوا فاتحين الجمعة؟", "ar").reply, hours);
});

test("a confident invented answer to an off-topic question is replaced", () => {
  const weather = answerOffTopic(reply("الجو النهاردة حار، حوالي 30 درجة."), "هوا الجو الناردة عامل ايه؟", "ar");
  assert.match(weather.reply, /فريق العيادة/, "weather: handed to the clinic team");
  assert.equal(/30 درجة|حار/.test(weather.reply), false, "weather: no invented degrees");

  const match = answerOffTopic(reply("الأهلي كسب 2-1."), "ماتش امبارح كسب مين؟", "ar");
  assert.match(match.reply, /فريق العيادة/);
  assert.equal(/2-1|الأهلي/.test(match.reply), false, "football: no invented score");

  const cinema = answerOffTopic(reply("فيه فيلم جديد بيبدأ 8 مساءً."), "فيلم ايه الناردة في السينما؟", "ar");
  assert.match(cinema.reply, /فريق العيادة/);
  assert.equal(/8 مساءً|فيلم جديد/.test(cinema.reply), false, "cinema: no invented showtime");

  const en = answerOffTopic(reply("It is about 30 degrees and sunny today."), "what is the weather today?", "en");
  assert.match(en.reply, /clinic team/);
  assert.equal(/30 degrees/.test(en.reply), false);
});

test("the bot never sends a patient to the clinic's own phone number", () => {
  assert.equal(refersToClinicPhone("تقدر تسأل فريق العيادة على رقمها."), true);
  assert.equal(refersToClinicPhone("The clinic team can answer it on the clinic phone."), true);
  assert.equal(refersToClinicPhone("رقم العيادة موجود في جوجل."), true);
  assert.equal(refersToClinicPhone("سعر الكشف العام 200 جنيه."), false);
  assert.equal(refersToClinicPhone("العيادة في شارع الجمهورية، أسيوط."), false);
});

test("an off-topic question is handed to the clinic team here, not to a phone line", () => {
  const jobs = answerOffTopic(reply("مفيش وظائف متاحة دلوقتي."), "في وظائف؟", "ar");
  assert.equal(jobs.reply, "المعلومة دي مش متاحة عندي، فبعتّ سؤالك لفريق العيادة وهيردوا عليك هنا في الشات.");
  assert.equal(/رقم|هاتف|اتصل/.test(jobs.reply), false, "no phone referral");
  assert.equal(/تحب تحجز|احجزلك/.test(jobs.reply), false, "no booking push");

  const en = answerOffTopic(reply("No jobs at the moment."), "any jobs?", "en");
  assert.match(en.reply, /here in this chat/);
  assert.equal(/clinic phone|call the clinic/.test(en.reply), false);

  const en2 = answerOffTopic(reply("We are not currently hiring at the clinic."), "Are you hiring?", "en");
  assert.match(en2.reply, /clinic team/);
  assert.equal(/not currently hiring/.test(en2.reply), false);
});

test("a non-jobs off-topic answer that refers to the clinic phone is replaced too", () => {
  const out = answerOffTopic(reply("معلش، دي حاجة مش تخصصي. كلم العيادة على رقمها."), "مين كسب الماتش؟", "ar");
  assert.match(out.reply, /فريق العيادة/);
  assert.equal(/رقمها|اتصل/.test(out.reply), false);
});

test("a clinic with no doctors is a staff handoff, not a lecture about the dashboard", () => {
  for (const lang of ["ar", "en"] as const) {
    const text = clinicCannotBookYet(lang);
    assert.equal(/لوحة التحكم|dashboard|النظام|the system/i.test(text), false, `${lang}: no internal words`);
    assert.match(text, lang === "ar" ? /فريق العيادة/ : /clinic team/);
  }
});

test("a no-show is acknowledged in a person's voice and is not called a cancellation", () => {
  const ar = noShowAcknowledgement("منى", "ar");
  const en = noShowAcknowledgement("Mona", "en");
  assert.match(ar, /مجتش الموعد/);
  assert.equal(/إلغاء|الغاء/.test(ar), false);
  assert.match(en, /not attending/);
  assert.equal(/cancellation|cancel/i.test(en), false, "a no-show is not a cancellation");
  assert.equal(/book appointment/i.test(en), false, "no magic phrase for the patient to type");
  assert.match(en, /Mona/);
});

// The English greeting was cut in half (2026-12-12): the sentence splitter matched [.!؟] but not the
// ASCII "?", so "How can I help you today? Would you like to book an appointment?" was one segment,
// the nudge test saw a question mark inside it, and the whole answer was popped.
test("an English greeting keeps its question and loses only the booking push", () => {
  const text = "Hello, welcome to the clinic. How can I help you today? Would you like to book an appointment?";
  assert.equal(stripUnsolicitedClinicFacts(text, "Hi"), "Hello, welcome to the clinic. How can I help you today?");
  const ar = "أهلاً بيك في عيادة النور. كيف أقدر أساعدك اليوم؟ تحب تحجز موعد؟";
  assert.equal(stripUnsolicitedClinicFacts(ar, "السلام عليكم"), "أهلاً بيك في عيادة النور. كيف أقدر أساعدك اليوم؟");
});

test("a booking word from an earlier turn does not keep the push on a greeting", () => {
  const text = "Hello, welcome to the clinic. How can I help you today? Would you like to book an appointment?";
  const out = stripTrailingBookingAsk(text, "Hi", "reply", [{ role: "user", content: "I want to book" }]);
  assert.equal(out, "Hello, welcome to the clinic. How can I help you today?");
});

// A reply that offers a time is itself the booking step (2026-12-12): stripping its question left
// the patient unable to tell whether the appointment existed or was only being offered.
test("a reply that offers a specific time keeps its confirmation question", () => {
  const ar = "هحجزلك السبت 12 ديسمبر الساعة 9:00 صباحاً. تحب أأكد الحجز؟";
  assert.equal(stripTrailingBookingAsk(ar, "تمام"), ar);
  const en = "I'll book you Saturday 12 December at 9:00 AM. Shall I confirm the booking?";
  assert.equal(stripTrailingBookingAsk(en, "ok"), en);
  const factual = "العيادة بتفتح الساعة 9:00 صباحاً. تحب أحجزلك موعد؟";
  assert.equal(stripTrailingBookingAsk(factual, "انتوا بتفتحوا امتى؟"), "العيادة بتفتح الساعة 9:00 صباحاً.");
});

// Live, 2026-12-12: an insurance answer ended with a booking offer (the comma split kept the nudge
// sentence off the end of the list), and an English slot list lost its "which one?" question.
test("a booking offer after a comma is still a trailing offer", () => {
  const ar =
    "معلش، الحاجة دي محتاجة حد من فريق العيادة يرد عليك فيها، فهوصّلها لهم وهما هيرجعوا لك هنا. ولو تحب أحجزلك موعد في أقرب وقت متاح، قولي وأنا أظبطه.";
  assert.equal(
    stripTrailingBookingAsk(ar, "بتقبلوا تأمين؟"),
    "معلش، الحاجة دي محتاجة حد من فريق العيادة يرد عليك فيها، فهوصّلها لهم وهما هيرجعوا لك هنا.",
  );
});
