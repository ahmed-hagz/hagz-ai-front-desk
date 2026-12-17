import { test } from "node:test";
import assert from "node:assert/strict";
import { stripInventedReason } from "../src/doctorChoice.js";

const r = (reply: string) => ({ reply, intent: "book", action: "reply", slot: null }) as any;

test("cuts an invented reason from a taken-slot sentence (Arabic)", () => {
  const out = stripInventedReason(r("الساعة 9:00 مش متاحة لأن الدكتور في عملية. أقرب مواعيد: 9:20"));
  assert.ok(!out.reply.includes("لأن"));
  assert.ok(out.reply.includes("9:20"));
});
test("cuts an invented reason (English)", () => {
  const out = stripInventedReason(r("9:00 AM is already booked because the doctor is in surgery. Nearest: 9:20 AM."));
  assert.ok(!/because/.test(out.reply));
  assert.ok(out.reply.includes("9:20 AM"));
});
test("leaves unrelated 'because' alone", () => {
  const t = "Please bring your ID because the clinic needs it.";
  assert.equal(stripInventedReason(r(t)).reply, t);
});
test("never eats the offered times", () => {
  const out = stripInventedReason(r("الساعة 9:00 مش متاحة لأن الدكتور مشغول أقرب مواعيد 9:20 و 9:40"));
  assert.ok(out.reply.includes("9:20") && out.reply.includes("9:40"));
});
