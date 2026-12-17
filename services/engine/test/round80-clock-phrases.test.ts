/**
 * «3 بعد الضهر» and «3 العصر» are the same three o'clock (2026-12-16).
 *
 * The engine understood both for the reply but only recorded the second as the patient's choice: the
 * period word was allowed only immediately after the number, so «3 بعد الضهر» fell through to a bare
 * «3» (03:00) and the accepted time was forgotten on the name turn. round79 covers the conversation;
 * this covers the parse itself, in both directions, so the rule cannot regress silently.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { namesClockTime } from "../src/flows.js";
import { statedClockTime } from "../src/server.js";

test("«3 بعد الضهر» is 15:00, like «3 العصر»", () => {
  for (const phrase of ["3 بعد الضهر", "3 العصر", "الساعة 3 بعد الضهر", "الساعة 3 العصر"]) {
    assert.equal(statedClockTime(phrase), "15:00", `«${phrase}» is three in the afternoon, not three in the morning`);
    assert.equal(namesClockTime(phrase), true, `«${phrase}» names a clock`);
  }
});

test("the morning side is untouched: «3 الصبح» is 03:00", () => {
  assert.equal(statedClockTime("3 الصبح"), "03:00");
});
