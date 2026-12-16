/**
 * The patient's own time must be visible to the invented-slot guard (2026-12-13).
 *
 * appointmentTime parsed «بكرة الساعة ٦ المغرب» to 18:00 and "tomorrow at 10.30" to 10:30, while
 * namesClockTime — the check that decides "the patient stated this time themselves" — did not
 * recognise either, so the guard refused the patient's own booking and printed the time it had
 * just parsed. Two normalisations of the same sentence disagreed; now there is one.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { namesClockTime, appointmentTime } from "../src/flows.js";
import { judgeProposedSlot } from "../src/slotOffer.js";

const STATED: Array<[string, string]> = [
  ["بكرة الساعة ٦ المغرب", "18:00"],
  ["بكرة الساعة ١٠:٣٠", "10:30"],
  ["بكرة الساعة ٦ مساءً", "18:00"],
  ["بكرة الساعة 1030", "10:30"],
  ["خليها 3 العصر", "15:00"],
  ["9 الصبح", "09:00"],
  ["tomorrow at 10.30", "10:30"],
  ["tomorrow at 6 pm", "18:00"],
  ["at 9:15", "09:15"],
];

test("every time the parser understands is a time the patient stated", () => {
  for (const [text, expected] of STATED) {
    const parsed = appointmentTime(text);
    assert.ok(parsed, `the parser lost it: ${text}`);
    const hour24 =
      parsed!.period === "pm" && parsed!.hour < 12 ? parsed!.hour + 12
      : parsed!.period === "am" && parsed!.hour === 12 ? 0
      : parsed!.hour;
    assert.equal(
      `${String(hour24).padStart(2, "0")}:${String(parsed!.minute).padStart(2, "0")}`,
      expected,
      `wrong time for ${text}`,
    );
    assert.equal(namesClockTime(text), true, `the guard cannot see the patient's own time: ${text}`);
  }
});

test("a message that names no time is still not a stated time", () => {
  for (const text of ["بكرة", "عايز أحجز", "الساعة كام؟", "what time do you open?", "فين العيادة؟"]) {
    assert.equal(namesClockTime(text), false, `wrongly read as a stated time: ${text}`);
  }
});

test("the invented-slot gate accepts the patient's own time instead of refusing it", () => {
  const day = "2026-12-14";
  for (const text of ["بكرة الساعة ٦ المغرب", "بكرة الساعة ١٠:٣٠", "بكرة الساعة ٦ مساءً", "tomorrow at 10.30"]) {
    const verdict = judgeProposedSlot({
      startAt: `${day}T10:30:00`,
      offered: { day, times: ["09:00", "09:20", "09:40"] },
      patientStatedTime: namesClockTime(text),
      heldByEngine: null,
    });
    assert.equal(verdict, "patient-stated", `the gate refused the patient's own time: ${text} -> ${verdict}`);
  }
  // And a time nobody stated is still refused when the engine had offered something else.
  assert.equal(
    judgeProposedSlot({
      startAt: `${day}T10:30:00`,
      offered: { day, times: ["09:00", "09:20"] },
      patientStatedTime: namesClockTime("بكرة"),
      heldByEngine: null,
    }),
    "invented",
  );
});
