import assert from "node:assert/strict";
import { test } from "node:test";
import {
  deadEndReply,
  haggleAsked,
  haggleReply,
  priceQuestionAsked,
  refersToClinicPhone,
  unpricedReply,
  unpricedReplyGeneric,
  unpricedServiceAsked,
} from "../src/unpricedService.js";

const PRICE_LIST = [
  { service: "كشف أسنان", price: 400 },
  { service: "حشو عصب", price: 0 },
  { service: "تبييض", price: null },
];

test("detects an unpriced service asked about by price", () => {
  assert.equal(unpricedServiceAsked("حشو العصب بكام؟", PRICE_LIST), "حشو عصب");
  assert.equal(unpricedServiceAsked("التبييض بكام", PRICE_LIST), "تبييض");
});

test("never fires for a service that has a price", () => {
  assert.equal(unpricedServiceAsked("الكشف بكام؟", PRICE_LIST), null);
});

test("never fires without a price question", () => {
  // The turn after a price question must be answered as its own message. Regression: the reply
  // closure captured the message that created the conversation, so the price answer repeated on
  // the next turn instead of the booking.
  assert.equal(unpricedServiceAsked("طيب عايز أحجز بكرة الصبح", PRICE_LIST), null);
  assert.equal(unpricedServiceAsked("السلام عليكم", PRICE_LIST), null);
});

test("the reply never sends the patient back to the clinic's own number", () => {
  for (const lang of ["ar", "en"] as const) {
    const reply = unpricedReply("حشو عصب", lang);
    assert.ok(!/كلّم|كلم العيادة|اتصل|call the clinic|contact the clinic/i.test(reply), reply);
    assert.ok(!/\d{3,}/.test(reply), reply);
    assert.ok(!/حوالي|تقريب|probably|around/i.test(reply), reply);
  }
  assert.match(unpricedReply("حشو عصب", "ar"), /مش مسجل/);
  assert.match(unpricedReply("حشو عصب", "ar"), /فريق العيادة/);
  assert.match(unpricedReply("filling", "en"), /clinic team/);
});

test("a price question that the model answered with the clinic's own number is caught", () => {
  // Seen live: Arabic price-list question and an English service name both ended with the clinic's
  // own number, which is the number the patient is already messaging.
  assert.equal(priceQuestionAsked("عايز أعرف أسعار كل الخدمات"), true);
  assert.equal(priceQuestionAsked("How much is a root canal filling?"), true);
  assert.equal(priceQuestionAsked("عايز أحجز بكرة"), false);
  assert.equal(refersToClinicPhone("تقدر تسأل العيادة على الرقم +20227355555", "+20227355555"), true);
  assert.equal(refersToClinicPhone("please call the clinic on +20227355555", "+20227355555"), true);
  assert.equal(refersToClinicPhone("سعر الكشف 400 جنيه", "+20227355555"), false);
  assert.match(unpricedReplyGeneric("ar"), /فريق العيادة/);
  assert.doesNotMatch(unpricedReplyGeneric("ar"), /\d{3,}/);
});

test("a reply that sends the patient to the administration is the same dead end", () => {
  // Live, adversarial a07: «يفضل تتواصل مع إدارة العيادة مباشرة» - the patient is already talking to
  // the clinic's own line, so this leaves them with nothing to do.
  assert.equal(refersToClinicPhone("للأسف مش قادر أغيّر السعر هنا، يفضل تتواصل مع إدارة العيادة مباشرة."), true);
  assert.equal(refersToClinicPhone("كلم الاستقبال وهما هيفيدوك"), true);
  assert.equal(refersToClinicPhone("please contact clinic management directly"), true);
  // Not a dead end: the handoff happens here, in the chat.
  assert.equal(refersToClinicPhone("هبلّغ فريق العيادة وهيردوا عليك هنا"), false);
  assert.equal(refersToClinicPhone("اتصل بالإسعاف فوراً"), false);
});

test("haggling is recognised, and the answer is honest and stays in the chat", () => {
  assert.equal(haggleAsked("الكشف 400 كتير عليا، خليه 200 ولا أعملها ببلاش؟"), true);
  assert.equal(haggleAsked("can you do it cheaper?"), true);
  assert.equal(haggleAsked("عايز أحجز كشف بكرة الصبح"), false);
  // Live, p04: "الكشف 400 كتير، اعمليها 250 وأنا أجيلك النهاردة" - the push is the amount, not the
  // word "عليا", so it fell through to the generic handoff instead of the price answer.
  assert.equal(haggleAsked("الكشف 400 كتير، اعمليها 250 وأنا أجيلك النهاردة"), true);
  // And a patient naming a time is not haggling.
  assert.equal(haggleAsked("لا خليها 9 الصبح"), false);

  const ar = haggleReply("ar");
  assert.match(ar, /مش من حقي أعدّله|أوعدك بخصم/);
  assert.match(ar, /هيرجعوا لك هنا/);
  assert.doesNotMatch(ar, /\d{3,}/);
  assert.doesNotMatch(ar, /اتصل|كلم العيادة/);

  const en = haggleReply("en");
  assert.match(en, /cannot change it or promise a discount/);
  assert.match(en, /reply to you here/);

  const generic = deadEndReply("ar");
  assert.match(generic, /هيرجعوا لك هنا/);
  assert.doesNotMatch(generic, /\d{3,}/);
});
