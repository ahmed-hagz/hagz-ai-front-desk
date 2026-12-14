/**
 * The clock parser against how Egyptian patients actually type a time (2026-12-13 overnight hunt).
 *
 * Two defects, both found by probing the parser directly:
 *  - «الساعة ٦ المغرب» lost its period word: with «الساعة» in front of the hour the strict form
 *    matched and the period alternation did not include «المغرب», so an evening time came back as
 *    6:00 with no period and the patient's own time was dropped. Without «الساعة» the loose form
 *    caught it, which is why the same sentence in Latin digits worked and hid the fault.
 *  - "10.30", "10 30" and «1030» lost their minutes and read as 10:00, booking a patient early.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { appointmentTime } from "../src/flows.js";

const cases: Array<[string, { hour: number; minute: number; period: "am" | "pm" | null } | null]> = [
  // The two defects.
  ["بكرة الساعة ٦ المغرب", { hour: 6, minute: 0, period: "pm" }],
  ["الساعة ١٠ مساءً", { hour: 10, minute: 0, period: "pm" }],
  ["بكرة الساعة 10.30", { hour: 10, minute: 30, period: null }],
  ["بكرة الساعة 10 30", { hour: 10, minute: 30, period: null }],
  ["بكرة الساعة 1030", { hour: 10, minute: 30, period: null }],
  ["1030", { hour: 10, minute: 30, period: null }],
  // Already worked, must keep working.
  ["بكرة 6 المغرب", { hour: 6, minute: 0, period: "pm" }],
  ["6 pm", { hour: 6, minute: 0, period: "pm" }],
  ["الساعة ٣ العصر", { hour: 3, minute: 0, period: "pm" }],
  ["بكرة الساعة 10:30", { hour: 10, minute: 30, period: null }],
  ["بكرة الساعة ١٠:٣٠", { hour: 10, minute: 30, period: null }],
  ["الساعة ١٠:٣٠ صباحاً", { hour: 10, minute: 30, period: "am" }],
  ["بكرة الساعة 10 ونص", { hour: 10, minute: 30, period: null }],
  ["الساعة ١٠", { hour: 10, minute: 0, period: null }],
  // Must stay ambiguous: no period word means the flow asks instead of guessing.
  ["٦", null],
  ["at 6", { hour: 6, minute: 0, period: null }],
];

for (const [text, expected] of cases) {
  test(`appointmentTime(${JSON.stringify(text)})`, () => {
    assert.deepEqual(appointmentTime(text), expected);
  });
}

// A date is not a clock. «2026-12-15» was parsed as 20:26 by the four-digit rule and the flow
// thought the patient had named an evening time (2026-12-13).
for (const dateText of ["2026-12-15", "عايز أحجز مع د. هدى 2026-12-15", "15/12/2026"]) {
  test(`a date is not read as a time: ${JSON.stringify(dateText)}`, () => {
    assert.equal(appointmentTime(dateText), null);
  });
}
