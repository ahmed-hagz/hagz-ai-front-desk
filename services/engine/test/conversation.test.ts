/**
 * T012 [US1] — booking conversation state machine (FR-03, FR-05)
 *
 * Contract-first (fail-first): imports `../src/conversation.js`, which does not exist
 * until T022. The import error here IS the intended RED state.
 *
 * Pure logic — no better-sqlite3, no network: the machine takes an injected fake LLM,
 * so once T026 lands this suite runs on the local typecheck-only Windows box (research.md R11).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { Conversation } from "../src/conversation.js";
import { type LlmReply } from "../src/llm.js";

type LlmFn = (messages: { role: string; content: string }[]) => Promise<LlmReply>;

/** Deterministic fake LLM keyed on the last user message. */
function fakeLlm(replies: Record<string, Partial<LlmReply>>): LlmFn {
  return async (messages) => {
    const last = [...messages].reverse().find((m) => m.role === "user");
    const canned = replies[last?.content ?? ""] ?? {};
    return {
      intent: "book",
      confidence: 0.95,
      action: "book-something",
      reply: "حاضر",
      slot: null,
      reason: null,
      ...canned,
    };
  };
}

test("welcome -> choosing_slot -> collecting_details -> confirming -> done (FR-05)", async () => {
  const c = new Conversation({
    llm: fakeLlm({
      "عايز اجبز كشف": { intent: "book", reply: "حاضر، تحب تحجز في وقت منين؟" },
      "الخميس الظهر": {
        intent: "book",
        slot: { start_at: "2026-08-08T12:00:00", end_at: "2026-08-08T12:20:00" },
      },
      "محمد، 01012345678": { intent: "book", reply: "تمام، هحجز ليك الخميس الساعة ١٢. نؤكد؟" },
      "تمام، احد": { intent: "book", reply: "تم الحجز" },
    }),
  });

  assert.equal(c.state, "welcome");

  await c.handle("عايز اجبز كشف");
  assert.equal(c.state, "choosing_slot");

  await c.handle("الخميس الظهر");
  assert.equal(c.state, "collecting_details");

  await c.handle("محمد، 01012345678");
  assert.equal(c.state, "confirming");

  assert.equal(c.committedWrite, false, "nothing is written before the final confirm");

  await c.handle("تمام، احد");
  assert.equal(c.state, "done");
  assert.equal(c.committedWrite, true);
});

test("refusal at confirming returns to a collecting step with NO write (FR-05)", async () => {
  const c = new Conversation({
    llm: fakeLlm({
      "عايز اجبز كشف": { intent: "book" },
      "الخميس الظهر": {
        intent: "book",
        slot: { start_at: "2026-08-08T12:00:00", end_at: "2026-08-08T12:20:00" },
      },
      "محمد، 01012345678": { intent: "book" },
      "لا، مش عايز": { intent: "book", reply: "ماشي، تحب وقت تاني؟" },
    }),
  });

  await c.handle("عايز اجبز كشف");
  await c.handle("الخميس الظهر");
  await c.handle("محمد، 01012345678");
  assert.equal(c.state, "confirming");

  await c.handle("لا، مش عايز");
  assert.ok(["collecting_details", "choosing_slot"].includes(c.state));
  assert.equal(c.committedWrite, false);
});

test("stale session (> timeout) resets to the initial state", async () => {
  const dawn = new Date("2026-08-08T09:00:00Z");
  const c = new Conversation({
    llm: fakeLlm({ "عايز اجبز كشف": { intent: "book" } }),
    now: () => dawn,
    staleAfterMs: 30 * 60_000,
  });

  await c.handle("عايز اجبز كشف");
  assert.equal(c.state, "choosing_slot");

  c.tick(new Date("2026-08-08T09:31:00Z"));
  assert.equal(c.state, "welcome");
});

test("low-confidence / LLM failure -> escalate, never guess (constitution II, FR-013)", async () => {
  const c = new Conversation({
    llm: async () => ({
      intent: "other",
      confidence: 0.2,
      action: "escalate",
      reply: "هحولك لموظف",
      slot: null,
      reason: "الثقة منخفضة",
    }),
  });

  await c.handle("كلمة غريبة");
  assert.equal(c.state, "escalate");
  assert.equal(c.committedWrite, false);
});

// ── Regression: the "stuck escalate" incident (2026-08-11) ─────────────────
// The LLM's action enum used to be {book-something, escalate}, so a confident
// greeting/question was FORCED to `escalate` → terminal → every later booking
// attempt was silently ignored (10 escalate audits, 0 appointments). The `reply`
// action lets a confidently-answered non-booking turn pass through WITHOUT
// killing the conversation.

test("a clinic question answered with action reply → acknowledged, stays welcome, never escalates", async () => {
  const c = new Conversation({
    llm: fakeLlm({
      "مواعيد العيادة ايه؟": {
        intent: "question",
        action: "reply",
        reply: "مواعيدنا من ١٠ الصبح لـ ٢ الظهر",
      },
    }),
  });

  const reply = await c.handle("مواعيد العيادة ايه؟");
  assert.equal(c.state, "welcome", "a confident answer must NOT kill the conversation");
  assert.equal(reply.action, "reply");
});

test("a question during collecting_details → answered, stays collecting_details", async () => {
  const c = new Conversation({
    llm: fakeLlm({
      "عايز اجبز كشف": { intent: "book" },
      "الخميس الظهر": {
        intent: "book",
        slot: { start_at: "2026-08-08T12:00:00", end_at: "2026-08-08T12:20:00" },
      },
      "الموقع فين؟": { intent: "question", action: "reply", reply: "في الدقي، شارع التحرير" },
      "محمد، 01012345678": { intent: "book" },
    }),
  });

  await c.handle("عايز اجبز كشف");
  await c.handle("الخميس الظهر");
  assert.equal(c.state, "collecting_details");

  const reply = await c.handle("الموقع فين؟");
  assert.equal(c.state, "collecting_details", "a mid-flow question must not escalate");
  assert.equal(reply.action, "reply");

  await c.handle("محمد، 01012345678");
  assert.equal(c.state, "confirming", "the flow still advances after the question");
});

test("a question during confirming → answered, stays confirming, NO write (the silent-commit bug)", async () => {
  const c = new Conversation({
    llm: fakeLlm({
      "عايز اجبز كشف": { intent: "book" },
      "الخميس الظهر": {
        intent: "book",
        slot: { start_at: "2026-08-08T12:00:00", end_at: "2026-08-08T12:20:00" },
      },
      "محمد، 01012345678": { intent: "book" },
      "بكام الكشف؟": { intent: "question", action: "reply", reply: "الكشف بـ ٤٥٠ جنيه" },
      "تمام": { intent: "book" },
    }),
  });

  await c.handle("عايز اجبز كشف");
  await c.handle("الخميس الظهر");
  await c.handle("محمد، 01012345678");
  assert.equal(c.state, "confirming");

  const reply = await c.handle("بكام الكشف؟");
  assert.equal(c.state, "confirming", "a mid-confirmation question must not advance");
  assert.equal(c.committedWrite, false, "asking a question is NOT a confirmation — no write");
  assert.equal(reply.action, "reply");

  await c.handle("تمام");
  assert.equal(c.state, "done");
  assert.equal(c.committedWrite, true, "the explicit confirmation still commits");
});

test("greeting then a booking request → the booking flow proceeds (the stuck-escalate journey)", async () => {
  const c = new Conversation({
    llm: fakeLlm({
      "السلام عليكم": { intent: "greeting", action: "reply", reply: "أهلاً بيك في العيادة" },
      "عايز أحجز كشف": { intent: "book", reply: "حاضر، تحب تحجز في وقت منين؟" },
    }),
  });

  await c.handle("السلام عليكم");
  assert.equal(c.state, "welcome");

  await c.handle("عايز أحجز كشف");
  assert.equal(c.state, "choosing_slot", "a greeting must not lock the user out of booking");
});

test("an escalated session that goes idle is recoverable — a later booking works (stale reset)", async () => {
  const dawn = new Date("2026-08-08T09:00:00Z");
  let now = dawn;
  const c = new Conversation({
    llm: async (messages) => {
      const last = [...messages].reverse().find((m) => m.role === "user")?.content;
      if (last === "كلمة غريبة") {
        return {
          intent: "other",
          confidence: 0.2,
          action: "escalate",
          reply: "هحولك لموظف",
          slot: null,
          reason: "الثقة منخفضة",
        };
      }
      return {
        intent: "book",
        confidence: 0.95,
        action: "book-something",
        reply: "حاضر",
        slot: null,
        reason: null,
      };
    },
    now: () => now,
    staleAfterMs: 30 * 60_000,
  });

  await c.handle("كلمة غريبة");
  assert.equal(c.state, "escalate");

  // 31 minutes pass with no interaction → the terminal state resets to welcome.
  now = new Date("2026-08-08T09:31:00Z");
  await c.handle("عايز أحجز كشف");
  assert.equal(c.state, "choosing_slot", "an escalated customer can still book after the reset");
});
test("a slot the model picked on the patient's behalf is shown before it is written", async () => {
  // Ahmed's call, 2026-12-10: the patient said only «الصبح» and gave a name, and the bot wrote a
  // 9:00 appointment the patient never chose. Show the slot, ask for a yes, then book.
  const slot = { start_at: "2026-08-08T09:00:00", end_at: "2026-08-08T09:20:00" };
  let commits = 0;
  const c = new Conversation({
    llm: fakeLlm({
      "عايز أحجز بكرة الصبح": { intent: "book", action: "book-something", slot, reply: "تمام" },
      "اسمي سامح": { intent: "book", action: "book-something", slot, patient_name: "سامح", reply: "تم حجز موعدك" },
      "أيوه": { intent: "book", action: "book-something", slot, reply: "تم حجز موعدك" },
    } as any),
    commit: () => {
      commits += 1;
    },
    patientNamedTime: (m) => /9|١٠|10/.test(m),
  });

  const first = await c.handle("عايز أحجز بكرة الصبح");
  assert.equal(commits, 0, "nothing is written on the first turn");
  assert.equal(c.state, "choosing_slot");

  const second = await c.handle("اسمي سامح");
  assert.equal(commits, 0, "a name is not a confirmation of the time");
  assert.equal(second.slot, null, "no slot is handed back as booked");
  assert.match(second.reply, /أحجزلك/, "the slot is shown and the patient is asked");
  assert.match(second.reply, /9:00/);
  assert.equal(c.state, "confirming");

  const third = await c.handle("أيوه");
  assert.equal(commits, 1, "the yes books it");
  assert.equal(c.state, "done");
  void third;
});

test("a patient who names the time is booked without an extra question", async () => {
  const slot = { start_at: "2026-08-08T09:00:00", end_at: "2026-08-08T09:20:00" };
  let commits = 0;
  const c = new Conversation({
    llm: fakeLlm({
      "عايز أحجز بكرة 9 الصبح": { intent: "book", action: "book-something", slot, patient_name: "سامح", reply: "تم" },
    } as any),
    commit: () => {
      commits += 1;
    },
    patientNamedTime: (m) => /9|١٠|10/.test(m),
  });
  const out = await c.handle("عايز أحجز بكرة 9 الصبح");
  assert.equal(commits, 1, "a named time books straight away");
  assert.ok(!/أحجزلك/.test(out.reply), "no confirmation question when the time was named");
});

/**
 * A conflict the patient caused themselves is not a lost race (2026-12-10).
 *
 * The patient asked for a time they already hold. The write refuses, correctly. But the reply
 * used to say someone else had taken the time — a lie about their own booking. Both branches are
 * pinned here so they cannot drift into each other.
 */
function conflictError(): Error {
  const err = new Error("slot overlaps an existing booking");
  err.name = "AppointmentConflictError";
  return err;
}

const heldSlot = { start_at: "2026-08-08T09:00:00", end_at: "2026-08-08T09:20:00" };

test("the patient's own existing appointment is named, not blamed on someone else", async () => {
  const c = new Conversation({
    llm: fakeLlm({
      "عايز أحجز بكرة 9 الصبح": { intent: "book", action: "book-something", slot: heldSlot, patient_name: "سامح", reply: "تم" },
    } as any),
    commit: () => {
      throw conflictError();
    },
    patientNamedTime: () => true,
    existingAtSlot: () => "2026-08-08 الساعة 9:00 صباحاً مع د. منى",
  });

  const out = await c.handle("عايز أحجز بكرة 9 الصبح");

  assert.equal(c.committedWrite, false, "nothing was written");
  assert.match(out.reply, /عندك معاد في الوقت ده أصلاً/, "it names the appointment they already hold");
  assert.match(out.reply, /د\. منى/, "the doctor from their own booking is shown");
  assert.match(out.reply, /تلغيه/, "cancel is offered");
  assert.match(out.reply, /تحوّله/, "reschedule is offered");
  assert.match(out.reply, /تسيبه/, "keeping it is offered");
  assert.ok(!/اتحجز من حد تاني/.test(out.reply), "it never claims another patient took it");
  assert.ok(!/مبقاش متاح/.test(out.reply), "it never says the time is gone");
  assert.equal(out.slot, null, "no slot is handed back as booked");
  assert.equal(c.state, "welcome", "the next turn is read normally, so cancel/reschedule work");
});

test("a time another patient really took keeps the lost-race wording and stays open", async () => {
  const c = new Conversation({
    llm: fakeLlm({
      "عايز أحجز بكرة 9 الصبح": { intent: "book", action: "book-something", slot: heldSlot, patient_name: "سامح", reply: "تم" },
    } as any),
    commit: () => {
      throw conflictError();
    },
    patientNamedTime: () => true,
    existingAtSlot: () => null,
  });

  const out = await c.handle("عايز أحجز بكرة 9 الصبح");

  assert.equal(c.committedWrite, false, "nothing was written");
  assert.match(out.reply, /مبقاش متاح/, "the time is reported as gone");
  assert.match(out.reply, /تحب أشوفلك أقرب موعد تاني/, "a next step is offered");
  assert.ok(!/عندك معاد في الوقت ده أصلاً/.test(out.reply), "it does not claim they already hold it");
  assert.equal(c.state, "choosing_slot", "the flow stays open for another time");
});
