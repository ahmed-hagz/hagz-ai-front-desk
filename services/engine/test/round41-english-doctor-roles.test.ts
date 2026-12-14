/**
 * Two doctors with no Latin name must still read as two people in English (2026-12-13).
 *
 * The list said "our doctor (Dentistry), our doctor (Orthodontics)" — the same phrase twice, which
 * tells an English-speaking patient nothing about who they are choosing between.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { englishDoctorName } from "../src/server.js";

test("two unnamed doctors read as their roles, not \"our doctor\" twice", () => {
  const a = englishDoctorName({ name: "د. النور", specialty: "أسنان" });
  const b = englishDoctorName({ name: "د. هاني", specialty: "تقويم" });
  assert.notEqual(a, b, `both doctors read the same: ${a}`);
  assert.doesNotMatch(a, /^our doctor$/i, `still the generic phrase: ${a}`);
  assert.doesNotMatch(b, /^our doctor$/i, `still the generic phrase: ${b}`);
});

test("a doctor who already has a Latin name keeps it", () => {
  assert.match(englishDoctorName({ name: "Dr. Salma Hassan", specialty: "Dentistry" }), /Salma/);
});
