/**
 * Round 57 (2026-12-13, second driver): two engine-side bugs that need no model to reproduce.
 *
 *  1. A list of openings plus a bare name booked the first listed time. After «أقرب مواعيد متاحة
 *     بكرة: 2:00 مساءً، 2:30 مساءً، 3:00 مساءً.» the patient said only «محمود» and an appointment
 *     was written at 14:00 — a time the patient never chose. A list is a question, not a hold.
 *
 *  2. The English bare-name shape did not book at all: after "6 pm" the conversation held nothing,
 *     while the Arabic «خليها 6 المغرب» held 18:00. The patient's own stated time is the same event
 *     in both languages.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-r57-"));
process.env.DB_PATH = path.join(work, "r57.db");
process.env.PORTAL_SESSION_SECRET = "r57-test-secret-0123456789abcdef0123456789ab";
const TOKEN = "r57-internal-token-0123456789abcdef";
process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.LLM_API_KEY = "test-key";
process.env.LLM_RETRY_MAX_MS = "100";

import { getDbInstance } from "../src/db.js";
import { createClinic, type Clinic } from "../src/db/clinic.js";
import { listAppointments } from "../src/db/appointment.js";
import { getConversationState } from "../src/db/conversationState.js";
import { nowNaiveInZone } from "../src/booking.js";
import { createApp } from "../src/server.js";
import type { Express } from "express";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WORKING = DAYS.reduce<Record<string, string[][]>>((acc, d) => {
  acc[d] = [["09:00", "22:00"]];
  return acc;
}, {});

let app: Express;
let clinic: Clinic;
let llm: Server | undefined;
let reply = "";
let providerDown = false;
/** "500" | "429" | "prose" — a real provider failing, not a well-formed stub reply. */
let failureMode: "500" | "429" | "prose" | "drop" = "500";

const tomorrow = () =>
  new Date(Date.parse(`${nowNaiveInZone("Africa/Cairo").slice(0, 10)}T00:00:00Z`) + 86_400_000)
    .toISOString()
    .slice(0, 10);

function startLlmStub(): Promise<void> {
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      if (providerDown) {
        if (failureMode === "drop") {
          req.socket.destroy();
          return;
        }
        if (failureMode === "prose") {
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ choices: [{ message: { content: "I'm sorry, something went wrong." } }] }));
          return;
        }
        res.statusCode = failureMode === "429" ? 429 : 500;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            error: {
              code: failureMode === "429" ? 429 : 500,
              message:
                failureMode === "429"
                  ? "You exceeded your current quota, please check your plan and billing details."
                  : "Internal error encountered.",
              status: failureMode === "429" ? "RESOURCE_EXHAUSTED" : "INTERNAL",
            },
          }),
        );
        return;
      }
      const content = JSON.stringify({
        intent: "book",
        confidence: 0.95,
        action: "reply",
        patient_name: null,
        doctor_name: null,
        slot: null,
        reason: null,
        reply,
      });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  return new Promise((resolve) => {
    llm!.listen(0, "127.0.0.1", () => {
      process.env.LLM_BASE_URL = `http://127.0.0.1:${(llm!.address() as { port: number }).port}`;
      resolve();
    });
  });
}

const say = async (clinicId: number, phone: string, text: string) => {
  const res = await request(app)
    .post("/internal/event")
    .set("x-internal-token", TOKEN)
    .send({
      type: "message.created",
      payload: { clinic_id: clinicId, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() },
    });
  assert.equal(res.status, 200, "the turn is served");
  return String(res.body?.reply ?? "");
};

before(async () => {
  await startLlmStub();
  getDbInstance();
  app = createApp();
  clinic = createClinic({
    name: "عيادة السبعة والخمسين",
    address: "شارع الجمهورية",
    phone: "+201000009057",
    slug: "r57",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي", specialty: "باطنة" }],
  });
});

after(() => {
  llm?.close();
  rmSync(work, { recursive: true, force: true });
});

test("a bare name after a list of openings asks which time and books nothing", async () => {
  const phone = "+201000009057";
  const day = tomorrow();
  reply = "العيادة بكرة شغالة من 9:00 صباحاً لغاية 10:00 مساءً، تحب الفترة الصباحية ولا المسائية؟";
  await say(clinic.id, phone, "عايز أحجز بكرة");

  // A plain list of openings: no time was affirmed, and the patient chose none of them.
  reply = `أقرب مواعيد متاحة بكرة ${day}: 2:00 مساءً، 2:30 مساءً، 3:00 مساءً.`;
  await say(clinic.id, phone, "خليها بكرة");

  const held = (getConversationState(phone, clinic.id)?.context as { proposedSlot?: { start_at?: string } })?.proposedSlot;
  assert.equal(held, undefined, `a list is not a hold: ${JSON.stringify(held)}`);

  const named = await say(clinic.id, phone, "محمود");
  const appts = listAppointments({ clinicId: clinic.id }).filter((a) => a.phone === phone);
  assert.equal(appts.length, 0, `nothing is booked off a list: ${JSON.stringify(appts)}`);
  assert.match(named, /2:00|2:30|3:00|أنهي|أي وقت|يناسبك/, `the turn asks which time: ${named}`);
});

test("English: a time the patient states is held, and a bare name books it", async () => {
  const phone = "+201000009058";
  const day = tomorrow();
  reply = "I have 9:00 AM, 9:30 AM, 10:00 AM tomorrow. Which time suits you?";
  await say(clinic.id, phone, "I want to book tomorrow");

  reply = `Monday ${day} at 6:00 PM is available.`;
  await say(clinic.id, phone, "6 pm");

  const held = (getConversationState(phone, clinic.id)?.context as { proposedSlot?: { start_at?: string } })?.proposedSlot;
  assert.equal(held?.start_at, `${day}T18:00:00`, `the engine holds the time the patient named: ${JSON.stringify(held)}`);

  await say(clinic.id, phone, "Mona");
  const appts = listAppointments({ clinicId: clinic.id }).filter((a) => a.phone === phone);
  assert.equal(appts.length, 1, `the name books the held time: ${JSON.stringify(appts)}`);
  assert.equal(appts[0].start_at, `${day}T18:00:00`);
  assert.equal(appts[0].name, "Mona");
});

test("English: an offer that names a range still leaves a day, and the name books it", async () => {
  const phone = "+201000009060";
  const day = tomorrow();
  reply = "The clinic is open tomorrow from 9:00 AM to 10:00 PM. Morning or evening?";
  await say(clinic.id, phone, "what is free tomorrow");

  reply = "That slot is available.";
  // 7 pm, not 6: the test above books 18:00 at this clinic, and a taken slot is a different test.
  await say(clinic.id, phone, "7 pm");

  const held = (getConversationState(phone, clinic.id)?.context as { proposedSlot?: { start_at?: string } })?.proposedSlot;
  assert.equal(held?.start_at, `${day}T19:00:00`, `the day survives a range reply: ${JSON.stringify(held)}`);

  await say(clinic.id, phone, "Mona");
  const appts = listAppointments({ clinicId: clinic.id }).filter((a) => a.phone === phone);
  assert.equal(appts.length, 1, "the name books the held time");
  assert.equal(appts[0].start_at, `${day}T19:00:00`, "on the day the reply named, not today");
});

test("a booking request that names a time is served while the model is down", async () => {
  const phone = "+201000009061";
  const day = tomorrow();
  providerDown = true;
  try {
    const out = await say(clinic.id, phone, "I want to book tomorrow at 5:30 PM");
    assert.match(out, /What name|باسم مين/, `the engine asks for the name itself: ${out}`);
    const held = (getConversationState(phone, clinic.id)?.context as { proposedSlot?: { start_at?: string } })?.proposedSlot;
    assert.equal(held?.start_at, `${day}T17:30:00`, `the slot the patient named is held: ${JSON.stringify(held)}`);
    const appts = listAppointments({ clinicId: clinic.id }).filter((a) => a.phone === phone);
    assert.equal(appts.length, 0, "nothing is written before the name");

    await say(clinic.id, phone, "Mona");
    const after = listAppointments({ clinicId: clinic.id }).filter((a) => a.phone === phone);
    assert.equal(after.length, 1, "the name books the held time");
    assert.equal(after[0].start_at, `${day}T17:30:00`);
  } finally {
    providerDown = false;
  }
});

test("while a name is awaited and a slot is held, the held slot is not recomputed", async () => {
  const phone = "+201000009062";
  const day = tomorrow();
  reply = "I have 9:00 AM and 9:30 AM tomorrow. Which time suits you?";
  await say(clinic.id, phone, "I want to book tomorrow");

  reply = "Monday at 8:00 PM is available.";
  await say(clinic.id, phone, "8 pm");
  const heldFirst = (getConversationState(phone, clinic.id)?.context as { proposedSlot?: { start_at?: string } })?.proposedSlot;
  assert.equal(heldFirst?.start_at, `${day}T20:00:00`, `the engine holds the time it affirmed: ${JSON.stringify(heldFirst)}`);

  reply = "Monday at 9:00 PM is available too.";
  await say(clinic.id, phone, "تمام");
  const heldAfter = (getConversationState(phone, clinic.id)?.context as { proposedSlot?: { start_at?: string } })?.proposedSlot;
  assert.equal(heldAfter?.start_at, `${day}T20:00:00`, `the held slot stays put: ${JSON.stringify(heldAfter)}`);
});

test("an affirmation that also asks for the name is still the hold (verifier shapes)", async () => {
  const day = tomorrow();
  // A clinic per shape: each one books 18:00 tomorrow, and a taken slot is a different test.
  let n = 0;
  const clinicForShape = () => {
    n += 1;
    return createClinic({
      name: `عيادة السبعة والخمسين ${n}`,
      address: "شارع الجمهورية",
      phone: `+201000009058${n}`,
      slug: `r57b${n}`,
      working_hours: WORKING,
      slot_minutes: 30,
      tz: "Africa/Cairo",
      doctors: [{ name: "د. سامي", specialty: "باطنة" }],
    });
  };
  const shapes: Array<{ phone: string; first: string; second?: string }> = [
    { phone: "+201000009071", first: "Mona" },
    { phone: "+201000009072", first: "Mona, 4 pm" },
    { phone: "+201000009073", first: "yes", second: "Mona" },
  ];
  for (const shape of shapes) {
    const own = clinicForShape();
    reply = "I have 9:00 AM and 9:30 AM tomorrow. Which time suits you?";
    await say(own.id, shape.phone, "I want to book tomorrow");

    reply = "That slot is available. May I have your name to confirm the booking?";
    await say(own.id, shape.phone, "6 pm");

    const held = (getConversationState(shape.phone, own.id)?.context as { proposedSlot?: { start_at?: string } })
      ?.proposedSlot;
    assert.equal(held?.start_at, `${day}T18:00:00`, `the affirmation is the hold (${shape.first}): ${JSON.stringify(held)}`);

    if (shape.second) await say(own.id, shape.phone, shape.second);
    const out = await say(own.id, shape.phone, shape.first);
    const mine = listAppointments({ clinicId: own.id }).filter((a) => a.phone === shape.phone);
    assert.equal(mine.length, 1, `the name books it (${shape.first}): ${out}`);
    // "Mona, 4 pm" moves the time to 4 pm: the patient's own time wins over the held 6 pm.
    assert.equal(mine[0].start_at, shape.first.includes("4 pm") ? `${day}T16:00:00` : `${day}T18:00:00`);
  }
});

test("the model-down hold survives a real 429 and a prose reply, not just a 500", async () => {
  const day = tomorrow();
  const modes: Array<"429" | "prose" | "drop"> = ["429", "prose", "drop"];
  for (const mode of modes) {
    const phone = mode === "429" ? "+201000009081" : mode === "prose" ? "+201000009082" : "+201000009083";
    failureMode = mode;
    providerDown = true;
    try {
      const said = mode === "429" ? "6:30 PM" : mode === "prose" ? "7:30 PM" : "8:30 PM";
      const out = await say(clinic.id, phone, `I want to book tomorrow at ${said}`);
      assert.match(out, /What name|باسم مين/, `the engine asks for the name itself (${mode}): ${out}`);
      const held = (getConversationState(phone, clinic.id)?.context as { proposedSlot?: { start_at?: string } })?.proposedSlot;
      const want = `${day}T${mode === "429" ? "18:30" : mode === "prose" ? "19:30" : "20:30"}:00`;
      assert.equal(held?.start_at, want, `the slot the patient named is held (${mode}): ${JSON.stringify(held)}`);
    } finally {
      providerDown = false;
      failureMode = "500";
    }
  }
});

test("a time in the name turn overrides the held slot, and a filler word is never a name", async () => {
  const day = tomorrow();
  let n = 0;
  const freshClinic = () => {
    n += 1;
    return createClinic({
      name: `عيادة السبعة والخمسين ج ${n}`,
      address: "شارع الجمهورية",
      phone: `+201000009059${n}`,
      slug: `r57c${n}`,
      working_hours: WORKING,
      slot_minutes: 30,
      tz: "Africa/Cairo",
      doctors: [{ name: "د. سامي", specialty: "باطنة" }],
    });
  };
  const bookTo3pm = async (c: { id: number }, phone: string) => {
    reply = "I have 3:00 PM tomorrow. Which time suits you?";
    await say(c.id, phone, "I want to book tomorrow");
    reply = "That slot is available. May I have your name to confirm the booking?";
    await say(c.id, phone, "3 pm");
    const held = (getConversationState(phone, c.id)?.context as { proposedSlot?: { start_at?: string } })?.proposedSlot;
    assert.equal(held?.start_at, `${day}T15:00:00`, `3 pm is held: ${JSON.stringify(held)}`);
  };
  const rows = (c: { id: number }, phone: string) =>
    listAppointments({ clinicId: c.id }).filter((a) => a.phone === phone);

  {
    const c = freshClinic();
    const phone = "+201000009091";
    await bookTo3pm(c, phone);
    await say(c.id, phone, "Mona");
    assert.equal(rows(c, phone).length, 1, "the plain name books");
    assert.equal(rows(c, phone)[0].start_at, `${day}T15:00:00`);
  }

  {
    const c = freshClinic();
    const phone = "+201000009092";
    await bookTo3pm(c, phone);
    await say(c.id, phone, "Mona, 4 pm");
    assert.equal(rows(c, phone).length, 1, "the name and time book together");
    assert.equal(rows(c, phone)[0].start_at, `${day}T16:00:00`, "the patient's new time wins");
    assert.equal(rows(c, phone)[0].name, "Mona");
  }

  {
    const c = freshClinic();
    const phone = "+201000009093";
    await bookTo3pm(c, phone);
    const out = await say(c.id, phone, "actually 4 pm");
    const booked = rows(c, phone);
    assert.equal(booked.length, 0, `no name yet, so nothing is written: ${out}`);
    const held = (getConversationState(phone, c.id)?.context as { proposedSlot?: { start_at?: string } })?.proposedSlot;
    assert.equal(held?.start_at, `${day}T16:00:00`, `the time still moved: ${JSON.stringify(held)}`);
    const stored = (getConversationState(phone, c.id)?.context as { name?: string })?.name;
    assert.notEqual(stored, "actually", `a filler word is not a name: ${stored}`);
    assert.match(out, /name|اسم/i, `the turn asks for the name again: ${out}`);
  }

  {
    const c = freshClinic();
    const phone = "+201000009094";
    await bookTo3pm(c, phone);
    await say(c.id, phone, "yes");
    await say(c.id, phone, "Mona");
    assert.equal(rows(c, phone).length, 1, "yes then the name books");
    assert.equal(rows(c, phone)[0].start_at, `${day}T15:00:00`);
  }
});

test("after the chat is handed to staff, a name writes nothing", async () => {
  const c = createClinic({
    name: "عيادة السبعة والخمسين د",
    address: "شارع الجمهورية",
    phone: "+201000009095",
    slug: "r57d",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي", specialty: "باطنة" }],
  });
  const phone = "+201000009095";
  reply = "I have 3:00 PM tomorrow. Which time suits you?";
  await say(c.id, phone, "I want to book tomorrow");
  reply = "That slot is available. May I have your name to confirm the booking?";
  await say(c.id, phone, "3 pm");

  // Four bare yeses: the name loop gives up and hands the chat to staff.
  let last = "";
  for (let i = 0; i < 5; i += 1) last = await say(c.id, phone, "yes");
  assert.match(last, /clinic team|فريق العيادة|passed your/i, `the chat is handed to staff: ${last}`);

  // The promise releases the hold: the chat is inert, not merely unable to commit.
  const held = getConversationState(phone, c.id);
  const ctxHeld = held?.context as { proposedSlot?: unknown; awaitingNameForSlot?: boolean } | undefined;
  assert.equal(ctxHeld?.proposedSlot, undefined, `no time stays held after the handoff: ${JSON.stringify(ctxHeld)}`);
  assert.notEqual(held?.state, "collecting_details", "the chat is not left mid-booking");

  // A name after that promise must not also book: one conversation, one story.
  const after = await say(c.id, phone, "Mona");
  const rows = listAppointments({ clinicId: c.id }).filter((a) => a.phone === phone);
  assert.equal(rows.length, 0, `nothing is written after the handoff: ${JSON.stringify(rows)} / ${after}`);

  // And nothing a later message types may write either — except an explicit request to book.
  // 2026-12-14 (parent): «a request to book is a booking, whatever words it arrives in, and it may
  // never end in «وصلت رسالتك، وفريق العيادة هيرد عليك»». A bare name stays inert above; a stated
  // wish to book reopens the chat, and staff are told it did.
  const later = await say(c.id, phone, "طيب تمام، احجزني");
  const rowsLater = listAppointments({ clinicId: c.id }).filter((a) => a.phone === phone);
  assert.equal(rowsLater.length, 0, `one request to book still writes nothing on its own: ${JSON.stringify(rowsLater)} / ${later}`);
  assert.doesNotMatch(later, /وصلت رسالتك|فريق العيادة|clinic team/i, `a booking request is never the holding line: ${later}`);
  assert.match(later, /[0-9٠-٩]|يناسبك|أنهي|مين|اسم/, `it moves the booking forward: ${later}`);
});

test("Arabic: a stated time in one message is honoured, not replaced by the offer list", async () => {
  const c = createClinic({
    name: "عيادة السبعة والخمسين هـ",
    address: "شارع الجمهورية",
    phone: "+201000009096",
    slug: "r57e",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي", specialty: "باطنة" }],
  });
  const phone = "+201000009096";
  const day = tomorrow();
  reply = "أهلاً بيك. تحب تحجز أنهي يوم؟";
  const out = await say(c.id, phone, "عايز أحجز بكرة الساعة 3 العصر");
  const held = (getConversationState(phone, c.id)?.context as { proposedSlot?: { start_at?: string } })?.proposedSlot;
  const offered = (getConversationState(phone, c.id)?.context as { offeredSlots?: { times: string[] } })?.offeredSlots;
  assert.equal(held?.start_at, `${day}T15:00:00`, `the stated 3 PM is held, not the first offered time: ${JSON.stringify({ held, offered, out })}`);
});

test("Arabic: after the handoff, a name writes nothing", async () => {
  const c = createClinic({
    name: "عيادة السبعة والخمسين و",
    address: "شارع الجمهورية",
    phone: "+201000009097",
    slug: "r57f",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي", specialty: "باطنة" }],
  });
  const phone = "+201000009097";
  reply = "الموعد ده متاح. من فضلك ما اسمك؟";
  await say(c.id, phone, "عايز أحجز بكرة الساعة 3 العصر");
  const held = (getConversationState(phone, c.id)?.context as { proposedSlot?: { start_at?: string } })?.proposedSlot;
  assert.equal(held?.start_at, `${tomorrow()}T15:00:00`, `3 PM is held: ${JSON.stringify(held)}`);

  let last = "";
  for (let i = 0; i < 5; i += 1) last = await say(c.id, phone, "أيوه");
  assert.match(last, /فريق العيادة|clinic team|passed your/i, `the chat is handed to staff: ${last}`);

  const heldAfter = getConversationState(phone, c.id);
  const ctxHeld = heldAfter?.context as { proposedSlot?: unknown } | undefined;
  assert.equal(ctxHeld?.proposedSlot, undefined, `no time stays held after the Arabic handoff: ${JSON.stringify(ctxHeld)}`);
  assert.notEqual(heldAfter?.state, "collecting_details", "the Arabic chat is not left mid-booking");

  const after = await say(c.id, phone, "محمود");
  const rows = listAppointments({ clinicId: c.id }).filter((a) => a.phone === phone);
  assert.equal(rows.length, 0, `nothing is written after the Arabic handoff: ${JSON.stringify(rows)} / ${after}`);

  const later = await say(c.id, phone, "طيب احجزني بكرة");
  const rowsLater = listAppointments({ clinicId: c.id }).filter((a) => a.phone === phone);
  assert.equal(rowsLater.length, 0, `still nothing after a later Arabic message: ${JSON.stringify(rowsLater)} / ${later}`);
});

test("Arabic: an affirming reply is not replaced by the offer list", async () => {
  const c = createClinic({
    name: "عيادة السبعة والخمسين ز",
    address: "شارع الجمهورية",
    phone: "+201000009098",
    slug: "r57g",
    working_hours: WORKING,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. سامي", specialty: "باطنة" }],
  });
  const phone = "+201000009098";
  reply = "الموعد ده متاح. من فضلك ما اسمك؟";
  const out = await say(c.id, phone, "عايز أحجز بكرة الساعة 3 العصر");
  assert.match(out, /3:00|متاح/, `the patient is told about the time they asked for: ${out}`);
  assert.doesNotMatch(out, /9:00|9:30|10:00/, `the affirmation is not replaced by the offer list: ${out}`);
});
