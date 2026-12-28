/**
 * The prompt must never instruct the model to choose a time or a doctor for the patient.
 *
 * 2026-12-15 (parent): rules 16 and 23 of the Arabic prompt told the model to propose the first
 * available time on a bare «أيوه/تمام/أي وقت», and to book the first doctor it had listed on a bare
 * «أي حد». That is exactly the behaviour the engine spent the night removing: a bare yes to a list
 * asks which time, and only the patient or the clinic chooses a doctor. Every turn where the model
 * did it looked like a model failure while the prompt was ordering it.
 *
 * A string test is crude, and it is the point: it fails the moment that instruction creeps back in.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

const here = path.dirname(new URL(import.meta.url).pathname);
const ar = readFileSync(path.join(here, "../src/prompts/ar.md"), "utf8");
const en = readFileSync(path.join(here, "../src/prompts/en.md"), "utf8");

/** Instructions that make the model pick for the patient. */
const AUTO_SELECT_AR = [
  "اقترح أول ميعاد",
  "اختار أول دكتور",
  "أول دكتور ذكرته",
  "احجز له (book-something)",
];
const AUTO_SELECT_EN = [
  "propose the first available",
  "first doctor you listed",
  "book the agreed time with the first doctor",
];

test("the Arabic prompt never tells the model to pick a time or a doctor", () => {
  for (const phrase of AUTO_SELECT_AR) {
    assert.equal(ar.includes(phrase), false, `the prompt must not instruct the model to pick for the patient: «${phrase}»`);
  }
});

test("the English prompt never tells the model to pick a time or a doctor", () => {
  for (const phrase of AUTO_SELECT_EN) {
    assert.equal(en.includes(phrase), false, `the prompt must not instruct the model to pick for the patient: «${phrase}»`);
  }
});

test("both prompts say a bare yes must ask which time", () => {
  assert.match(ar, /ممنوع تختار ساعة بنفسك/, "the Arabic prompt forbids choosing the hour");
  assert.match(ar, /الموافقة على قائمة أوقات معناها إنه هو اللي يختار منها/, "and says the patient picks from the list");
  assert.match(en, /never choose an hour yourself/i, "the English prompt forbids choosing the hour");
  assert.match(en, /they pick from it, not that you pick for them/i, "and says the patient picks from the list");
});

test("both prompts say the model never chooses a doctor", () => {
  assert.match(ar, /ممنوع تختار دكتور من عندك/, "the Arabic prompt forbids choosing a doctor");
  assert.match(ar, /سيبه للعيادة/, "and leaves the choice to the clinic");
  assert.match(en, /Never choose a doctor yourself/i, "the English prompt forbids choosing a doctor");
  assert.match(en, /leave the choice to the clinic/i, "and leaves the choice to the clinic");
});
