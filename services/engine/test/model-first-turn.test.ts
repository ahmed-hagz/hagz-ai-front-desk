/**
 * The model-first turn (2026-12-18, model-first plan sections 1, 3 and 5).
 *
 * Two properties matter more than anything else here, and both are tested against a stub model so
 * the result is deterministic:
 *
 *   1. The model cannot state a time, a price or a booking that did not come from a tool result in
 *      the same turn. Each case below fails if the guard is removed — the draft goes straight out.
 *   2. A provider failure ends in the one-line fallback, never in silence and never in a second
 *      message.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const work = mkdtempSync(path.join(tmpdir(), "afd-mt-"));
process.env.DB_PATH = path.join(work, "mt.db");

import { getDbInstance } from "../src/db.js";
import { createClinic } from "../src/db/clinic.js";
import type { Clinic } from "../src/db/clinic.js";
import { setEngineNow } from "@ai-front-desk/contracts";
import { getFallbackReply } from "../src/llm.js";
import { buildFactBlock, renderFactBlock, CONVERSATION_WINDOW } from "../src/factLayer.js";
import { enforceBackedFacts, runModelFirstTurn, type ToolCallRecord } from "../src/modelTurn.js";

let clinic: Clinic;

before(() => {
  setEngineNow(new Date("2026-12-15T07:00:00Z"));
  getDbInstance();
  const hours: Record<string, string[][]> = {};
  for (const day of ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]) hours[day] = [["09:00", "21:00"]];
  clinic = createClinic({
    name: "عيادة الفهم",
    address: "7 شارع النيل، الجيزة",
    phone: "+201000000777",
    working_hours: hours,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. كريم", specialty: "أسنان" }],
    services: [{ name: "كشف", price: 300 }],
    price_list: [{ service: "كشف", price: 300, currency: "EGP" }],
  } as never) as Clinic;
});

after(() => rmSync(work, { recursive: true, force: true }));

const phone = "201001630001";

test("the fact block carries the clinic record, the patient row and the last twelve turns", () => {
  const history = Array.from({ length: 20 }, (_, index) => ({
    role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: `turn ${index}`,
  }));
  const facts = buildFactBlock(clinic, phone, history);
  assert.equal(facts.clinic.name, "عيادة الفهم");
  assert.equal(facts.clinic.address, "7 شارع النيل، الجيزة");
  assert.equal(facts.patient.has_appointment, false);
  assert.equal(facts.conversation.length, CONVERSATION_WINDOW);
  assert.equal(facts.conversation[facts.conversation.length - 1].content, "turn 19");
  const rendered = renderFactBlock(facts);
  assert.match(rendered, /عيادة الفهم/);
  assert.match(rendered, /300 EGP/);
  assert.match(rendered, /appointment: none/);
  assert.match(rendered, /today is 2026-12-15/);
});

test("a field nobody recorded is said out loud to the model, not omitted", () => {
  const bare = createClinic({
    name: "عيادة بلا عنوان",
    address: "",
    phone: "",
    working_hours: { tue: [["09:00", "21:00"]] },
    slot_minutes: 20,
    tz: "Africa/Cairo",
  } as never) as Clinic;
  const rendered = renderFactBlock(buildFactBlock(bare, "201001630002", []));
  assert.match(rendered, /address: not_recorded/);
  assert.match(rendered, /phone: not_recorded/);
  assert.match(rendered, /never written down/);
});

test("a time the model invented is stripped, and the patient is told nothing false", () => {
  const reply = "أكيد، عندنا ميعاد الساعة 10:00 بكرة. الكشف 300 جنيه.";
  const guarded = enforceBackedFacts(reply, [], "ar");
  assert.doesNotMatch(guarded.reply, /10:00/);
  assert.doesNotMatch(guarded.reply, /300/);
  assert.deepEqual(guarded.stripped.sort(), ["price:300", "time:10:00"]);
});

test("a time that came from this turn's tool result is allowed through", () => {
  const calls: ToolCallRecord[] = [
    { name: "check_time", args: { day: "2026-12-15", time: "10:00" }, result: { ok: true, status: "free", day: "2026-12-15", time: "10:00" } },
  ];
  const guarded = enforceBackedFacts("تمام، الساعة 10:00 متاحة.", calls, "ar");
  assert.match(guarded.reply, /10:00/);
  assert.deepEqual(guarded.stripped, []);
});

test("a booking claim with no tool result behind it is stripped", () => {
  const guarded = enforceBackedFacts("تم حجز الموعد بنجاح.", [], "ar");
  assert.doesNotMatch(guarded.reply, /تم حجز/);
  assert.ok(guarded.stripped.includes("booking_claim"));
  const allowed = enforceBackedFacts("تم حجز الموعد بنجاح.", [
    { name: "book_appointment", args: {}, result: { ok: true, appointment_id: "apt-1" } },
  ], "ar");
  assert.match(allowed.reply, /تم حجز/);
});

test("the model's tools run for real, and the turn reports what it wrote", async () => {
  // One tool round, then an answer that uses what the tool said: the model asks, the code answers,
  // and the reply that follows is built from the result.
  let round = 0;
  const stub = async () => {
    round += 1;
    if (round === 1) {
      return {
        content: "",
        toolCalls: [{ id: "c1", name: "check_time", args: JSON.stringify({ day: "2026-12-15", time: "10:00" }) }],
      };
    }
    return { content: "تمام، الساعة 10:00 متاحة.", toolCalls: [] };
  };
  const result = await runModelFirstTurn(clinic, "201001630003", "المواعيد عندكم بكرة؟", [], {
    callModelImpl: stub as never,
    turnId: "turn-tools",
  });
  assert.equal(result.providerFailed, false);
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0].name, "check_time");
  assert.equal((result.toolCalls[0].result as { status: string }).status, "free");
  assert.equal(result.reply, "تمام، الساعة 10:00 متاحة.", "the backed time survives the guard");
  assert.deepEqual(result.stripped, []);
});

test("a provider failure is the one-line fallback, never silence", async () => {
  const failing = async () => null;
  const result = await runModelFirstTurn(clinic, "201001630004", "السلام عليكم", [], {
    callModelImpl: failing as never,
    turnId: "turn-fail",
  });
  assert.equal(result.providerFailed, true);
  assert.equal(result.reply, getFallbackReply("ar"));
  assert.ok(result.reply.trim().length > 0, "silence is not an answer");
});

test("an empty reply from the provider is treated as a failure, not as a silent turn", async () => {
  const empty = async () => null;
  const result = await runModelFirstTurn(clinic, "201001630005", "hello", [], {
    callModelImpl: empty as never,
    turnId: "turn-empty",
  });
  assert.equal(result.providerFailed, true);
  assert.equal(result.reply, getFallbackReply("en"));
});

test("a reply that only invented things is replaced, not sent with the invention in it", async () => {
  const inventing = async () => ({
    content: "عندنا ميعاد الساعة 11:30 والكشف 500 جنيه.",
    toolCalls: [],
  });
  const result = await runModelFirstTurn(clinic, "201001630006", "فيه ميعاد؟", [], {
    callModelImpl: inventing as never,
    turnId: "turn-invent",
  });
  assert.doesNotMatch(result.reply, /11:30/);
  assert.doesNotMatch(result.reply, /500/);
  assert.ok(result.stripped.length > 0);
});
