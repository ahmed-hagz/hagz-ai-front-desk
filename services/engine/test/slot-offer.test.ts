/**
 * The bot may follow the patient anywhere and may never invent a slot (2026-12-10).
 *
 * Live: the engine offered Saturday 12 December at 9:00, 9:30 and 10:00. The model then proposed
 * «12:30 مساءً اليوم» — a real slot, a different time, the wrong day. This decides what happens to
 * that proposal.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { judgeProposedSlot } from "../src/slotOffer.js";

const offered = { day: "2026-12-12", times: ["09:00", "09:30", "10:00"] };

test("a time the patient states is a normal booking, offered or not", () => {
  assert.equal(
    judgeProposedSlot({ startAt: "2026-12-14T13:00:00", offered, patientStatedTime: true }),
    "patient-stated",
  );
  assert.equal(
    judgeProposedSlot({ startAt: "2026-12-12T09:00:00", offered, patientStatedTime: true }),
    "patient-stated",
  );
});

test("a time the engine offered is bookable", () => {
  assert.equal(judgeProposedSlot({ startAt: "2026-12-12T09:30:00", offered, patientStatedTime: false }), "offered");
  assert.equal(judgeProposedSlot({ startAt: "2026-12-12T10:00:00", offered, patientStatedTime: false }), "offered");
});

test("a time the model invented is refused, and so is an offered time on the wrong day", () => {
  // The live case: 12:30 on the day that was offered, but 12:30 was never offered.
  assert.equal(judgeProposedSlot({ startAt: "2026-12-12T12:30:00", offered, patientStatedTime: false }), "invented");
  // The offered time, but a different day.
  assert.equal(judgeProposedSlot({ startAt: "2026-12-13T09:00:00", offered, patientStatedTime: false }), "invented");
  // Nothing was offered: nothing to hold the model to, so revalidation alone decides.
  assert.equal(judgeProposedSlot({ startAt: "2026-12-12T12:30:00", offered: null, patientStatedTime: false }), "offered");
});
