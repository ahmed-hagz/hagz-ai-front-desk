/**
 * Which part of the day a slot belongs to (2026-12-09, adversarial a10).
 *
 * The prompt told the model that everything from 13:00 was "evening", so a patient asking for
 * "Thursday evening" was offered 1:00 PM and 1:30 PM. These boundaries are the ones the reply
 * sanitizer enforces, so the prompt and the guard cannot disagree again.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { slotPeriod } from "../src/llm.js";

test("slots are grouped by the hour they start", () => {
  assert.equal(slotPeriod("2036-08-09T09:00:00"), "morning");
  assert.equal(slotPeriod("2036-08-09T11:40:00"), "morning");
  assert.equal(slotPeriod("2036-08-09T12:00:00"), "afternoon");
  assert.equal(slotPeriod("2036-08-09T13:00:00"), "afternoon");
  assert.equal(slotPeriod("2036-08-09T13:30:00"), "afternoon");
  assert.equal(slotPeriod("2036-08-09T16:40:00"), "afternoon");
  assert.equal(slotPeriod("2036-08-09T17:00:00"), "evening");
  assert.equal(slotPeriod("2036-08-09T20:30:00"), "evening");
});
