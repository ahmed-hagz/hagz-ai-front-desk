import { test } from "node:test";
import assert from "node:assert/strict";
import { stripUnbackedPromise } from "../src/promiseGuard.js";
import type { LlmReply } from "../src/llm.js";

const base = (reply: string, action: LlmReply["action"] = "reply"): LlmReply => ({
  intent: "other",
  confidence: 0.9,
  action,
  patient_name: null,
  doctor_name: null,
  reply,
  slot: null,
  reason: null,
});

test("Arabic: a 'we will contact you' promise is cut and the clinic phone line stays", () => {
  const out = stripUnbackedPromise(
    base("أهلاً بك يا أستاذ محمد. تم تسجيل طلب حجزك لبكرة الصبح، وسيتم التواصل معك لتأكيد الطبيب والميعاد بدقة."),
    "ar",
  );
  assert.ok(!out.reply.includes("سيتم التواصل معك"), "promise removed");
  // "تم تسجيل طلب حجزك" is the same false claim: the clinic stores no requests, only bookings.
  assert.ok(!out.reply.includes("تم تسجيل طلب"), "false record claim removed");
  assert.ok(out.reply.length > 10, "the patient still gets a real answer");
});

test("Arabic: 'هسأل وأرد عليك' never reaches the patient", () => {
  const out = stripUnbackedPromise(base("هسأل وأرد عليك خلال شوية."), "ar");
  assert.ok(!out.reply.includes("هسأل"), "promise removed");
  assert.ok(out.reply.length > 10, "the patient still gets a real answer");
});

test("English: 'I will check and get back to you' is cut", () => {
  const out = stripUnbackedPromise(
    base("I will check with the doctor and get back to you shortly."),
    "en",
  );
  assert.ok(!/get back to you/i.test(out.reply), "promise removed");
  // The bot IS the clinic's number, so the fallback has to keep the handoff in the chat.
  assert.ok(!/call the clinic|contact the clinic/i.test(out.reply), "no phone dead end");
  assert.ok(/clinic team|reply to you here/i.test(out.reply), "in-chat handoff given");
});

test("a real handoff keeps the staff-contact wording", () => {
  const text = "I have transferred your chat to our clinic staff. A team member will contact you shortly.";
  const out = stripUnbackedPromise(base(text, "escalate"), "en");
  assert.equal(out.reply, text);
});

test("a reply with no promise is untouched", () => {
  const text = "كشف الأسنان 300 جنيه، تحب تحجز بكرة الصبح؟";
  assert.equal(stripUnbackedPromise(base(text), "ar").reply, text);
});

test("no space is lost when a clause is cut", () => {
  const out = stripUnbackedPromise(base("الميعاد متاح 9:20، وهنتواصل معاك لتأكيده"), "ar");
  assert.ok(!/هنتواصل/.test(out.reply));
  assert.ok(!/[\u0600-\u06FF]\d/.test(out.reply), "no digit glued to an Arabic letter");
});

test("'تم تسجيل طلب حجزك' is not a booking and must not stay in the reply", () => {
  const out = stripUnbackedPromise(base("تم تسجيل طلب حجزك لبكرة الصبح. تحب أحجزلك 9:20؟"), "ar");
  assert.ok(!/تم تسجيل طلب/.test(out.reply), "false record claim removed");
  assert.match(out.reply, /9:20/);
});

test("English 'your request has been noted' is cut too", () => {
  const out = stripUnbackedPromise(base("Your booking request has been recorded. Would 9:20 AM suit you?"), "en");
  assert.ok(!/has been recorded/i.test(out.reply));
});
