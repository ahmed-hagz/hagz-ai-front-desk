/**
 * Every greeting-only opening is recognised as a greeting (2026-12-13).
 *
 * The verifier found «سلام» and "good morning" both answered with a greeting and no question, 3 of 3
 * each: neither was on the greeting list, so both went to the model, which volunteered a hello and
 * stopped. The greeting branch is what guarantees a question, and its copy ends with «أقدر أساعدك في
 * إيه؟» / "How can I help?".
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { isGreetingOnly } from "../src/server.js";

const AR = ["السلام عليكم", "سلام", "سلام عليكم", "أهلاً وسهلاً", "أهلين", "هلا", "صباح الخير", "صباح النور", "صباحو", "مساء الخير", "مساء النور", "هاي", "مرحبا", "وعليكم السلام", "ازيك"];
const EN = ["hi", "hello", "hey", "hey there", "hiya", "good morning", "good afternoon", "good evening", "good day", "salam", "salaam"];

test("every greeting-only opening is recognised, with or without punctuation", () => {
  for (const phrase of [...AR, ...EN]) {
    assert.equal(isGreetingOnly(phrase), true, `not recognised: ${phrase}`);
    assert.equal(isGreetingOnly(`${phrase}?`), true, `punctuation defeats it: ${phrase}?`);
    assert.equal(isGreetingOnly(` ${phrase} `), true, `spacing defeats it: ${phrase}`);
  }
});

test("a compound opening is still a greeting", () => {
  for (const phrase of ["Hi, good morning", "hello, good evening", "salam, good morning", "hi, hey there"]) {
    assert.equal(isGreetingOnly(phrase), true, `compound opening missed: ${phrase}`);
  }
});

test("a real request is never mistaken for a greeting", () => {
  for (const phrase of ["عايز أحجز", "سلام، عايز أحجز بكرة", "good morning, I want to book", "بكام الكشف؟", "hello I need an appointment", ""]) {
    assert.equal(isGreetingOnly(phrase), false, `wrongly a greeting: ${phrase}`);
  }
});
