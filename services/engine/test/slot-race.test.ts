/**
 * Slot lost to someone else mid-booking (2026-12-09).
 *
 * The availability check happens when the patient picks a time; the write happens a turn later.
 * In between, another patient at the same clinic can take the slot. `createAppointment` is atomic
 * and refuses the second write, so the booking is safe — but before this test the refusal threw
 * out of the conversation and the patient got nothing, and the reply already composed said the
 * appointment was booked. What must happen instead: the patient is told plainly that the time went,
 * nothing claims a booking, and the flow stays open.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { Conversation } from "../src/conversation.js";
import type { LlmReply } from "../src/llm.js";

const SLOT = { start_at: "2026-12-10T09:00:00", end_at: "2026-12-10T09:30:00" };

function conflict(): Error {
  const err = new Error("slot 2026-12-10T09:00:00–09:30 overlaps an existing booking");
  err.name = "AppointmentConflictError";
  return err;
}

function llm(): (m: { role: string; content: string }[]) => Promise<LlmReply> {
  return async () => ({
    intent: "book",
    confidence: 0.95,
    action: "book-something",
    reply: "تم حجز موعدك يوم ١٠ ديسمبر الساعة ٩ الصبح.",
    slot: SLOT,
    reason: null,
    patient_name: "أحمد",
  });
}

test("a lost slot race says so, claims nothing, and keeps the flow open", async () => {
  const c = new Conversation({
    llm: llm(),
    validateSlot: () => true,
    commit: async () => {
      throw conflict();
    },
  });

  const reply = await c.handle("أحمد، عايز أحجز بكرة الصبح");

  assert.doesNotMatch(reply.reply, /تم حجز|تم تأكيد|your appointment is booked/i);
  assert.match(reply.reply, /مبقاش متاح/);
  assert.equal(reply.action, "reply");
  assert.equal(reply.slot, null);
  assert.equal(c.committedWrite, false, "nothing was written, so nothing may be reported as booked");
  assert.equal(c.state, "choosing_slot", "the patient can still pick another time");
});

test("an English patient gets the same honesty", async () => {
  const c = new Conversation({
    llm: llm(),
    validateSlot: () => true,
    commit: async () => {
      throw conflict();
    },
  });
  c.context.language = "en";
  await c.handle("hello");
  const reply = await c.handle("Ahmad, book me tomorrow morning");
  assert.match(reply.reply, /no longer available/i);
  assert.doesNotMatch(reply.reply, /is booked|confirmed/i);
});

test("a real failure is still a failure, not a lost race", async () => {
  const c = new Conversation({
    llm: llm(),
    validateSlot: () => true,
    commit: async () => {
      throw new Error("database is gone");
    },
  });
  await assert.rejects(() => c.handle("أحمد، عايز أحجز بكرة الصبح"), /database is gone/);
});
