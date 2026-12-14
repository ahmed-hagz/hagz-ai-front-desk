import test from "node:test";
import assert from "node:assert/strict";
import {
  stripDanglingName,
  stripPhoneNumberAsk,
  isConfusedPatient,
  stripPrematureNameAsk,
  isComplaint,
  stripBookingOffer,
} from "../src/llm.js";

// Failures found in the 2026-12-11 adversarial conversational pass, pinned here so they stay fixed
// even when the model behaves differently on the night.
test("a stray doctor name with a question mark is not left hanging", () => {
  assert.equal(
    stripDanglingName("وعليكم السلام، أهلاً بيك في عيادة النور. سامي؟", ["د. سامي"]),
    "وعليكم السلام، أهلاً بيك في عيادة النور.",
  );
  const clean = "أهلاً بيك في عيادة النور. تحب تحجز مع د. سامي؟";
  assert.equal(stripDanglingName(clean, ["د. سامي"]), clean);
});

test("the bot never asks for a phone number it already has", () => {
  assert.equal(
    stripPhoneNumberAsk("ممكن تقول لي اسمك الكريم ورقم الموبايل لتأكيد الحجز؟"),
    "ممكن تقول لي اسمك الكريم لتأكيد الحجز؟",
  );
});

test("the name is not asked before a time is on the table", () => {
  const reply =
    "بكرة الأحد أقرب مواعيد متاحة الصبح: 9:00 صباحاً. تحب أنسبهم لك إيه؟ ومن فضلك ما اسمك الكريم لتأكيد الحجز؟";
  assert.equal(stripPrematureNameAsk(reply, false).includes("اسمك"), false);
  assert.equal(stripPrematureNameAsk(reply, true), reply);
});

test("confusion is recognised, and a complaint is not a booking request", () => {
  for (const t of ["مش فاهم", "مش فاهمة", "I don't understand"]) assert.equal(isConfusedPatient(t), true, t);
  assert.equal(isConfusedPatient("مش فاهم يعني ايه الكشف"), false);
  assert.equal(isComplaint("انا مستني من امبارح ومحدش رد عليا!"), true);
  assert.equal(
    stripBookingOffer("اعتذار لحضرتك على التأخير، أنا معاك أهو. تحب أحجز لك موعد مع د. سامي في عيادة النور؟"),
    "اعتذار لحضرتك على التأخير، أنا معاك أهو.",
  );
});
