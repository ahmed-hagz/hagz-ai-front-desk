/**
 * The bot must not ask for a name it was just given (2026-12-10, midnight pass).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { dropRepeatedNameRequest } from "../src/nameGuard.js";

test("the name request is dropped and the real question stays", () => {
  // Live, n04: the patient wrote «اسمي رامي» and got asked for their name again.
  const reply = "تحب تحجز الساعة 5:00 مساءً، 5:30 مساءً أو 6:00 مساءً يوم السبت؟ من فضلك قول اسمك الكريم لتأكيد الحجز.";
  const out = dropRepeatedNameRequest(reply, "ar");
  assert.ok(!/اسمك/.test(out), out);
  assert.match(out, /5:00/, "the slot question survives");
});

test("English name asks are dropped the same way", () => {
  const out = dropRepeatedNameRequest("Which time works for you? May I have your name?", "en");
  assert.ok(!/your name/i.test(out), out);
  assert.match(out, /Which time/);
});

test("a reply that was only the name request asks for the time instead", () => {
  const out = dropRepeatedNameRequest("من فضلك قول اسمك الكريم لتأكيد الحجز.", "ar");
  assert.ok(!/اسمك/.test(out));
  assert.match(out, /ميعاد/);
});

test("a reply that does not ask for a name is untouched", () => {
  const reply = "تم حجز موعدك يا أستاذ رامي. الموعد: 5:00 مساءً يوم السبت.";
  assert.equal(dropRepeatedNameRequest(reply, "ar"), reply);
});
