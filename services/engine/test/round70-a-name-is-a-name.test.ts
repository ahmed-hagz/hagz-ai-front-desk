/**
 * Round 70 (2026-12-15 morning, verifier on final7): a name is a name.
 *
 * Live: an Arabic patient answered the name question with «أيوه احجزه برضه» and the appointment was
 * written with that sentence as the patient's name. The Arabic side of the validator was far weaker
 * than the English side: «مش عارف», «تمام كده» and «معلش» were accepted too.
 *
 * Both directions are pinned here, from the verifier's own list.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { isValidPatientName } from "../src/nameValidator.js";

const NOT_A_NAME = [
  "أيوه احجزه برضه",
  "مش عارف",
  "تمام كده",
  "معلش",
  "yes book it anyway",
  "مريض",
  "بكرة الساعة 5:30",
  "01012345678",
  "عايز أحجز",
  "بكرة الصبح",
  "لا شكرا",
  "أيوه",
];

const A_NAME = ["أحمد حسن", "محمد", "عبد الرحمن", "تمام الدين", "سارة علي", "Maya Smith"];

test("a sentence, a hedge, a yes or a time is never a patient's name", () => {
  for (const candidate of NOT_A_NAME) {
    assert.equal(isValidPatientName(candidate), false, `accepted as a name: ${candidate}`);
  }
});

test("a real name is still a name", () => {
  for (const candidate of A_NAME) {
    assert.equal(isValidPatientName(candidate), true, `refused a real name: ${candidate}`);
  }
});
