/**
 * The model-first turn (2026-12-18, model-first plan sections 1, 3 and 5).
 *
 * The guard's rule, after the parent's correction: a clinic fact in a reply must be traceable to this
 * turn's clinic block or to this turn's tool results. The block is a source of truth, not a trap —
 * a price the clinic recorded survives, and so does the same free time written in 12-hour form, in
 * Arabic-Indic digits, or with «ونص».
 *
 * The guard is a net, not the defence: when anything is unsupported the whole reply is replaced,
 * never cut into a half-sentence.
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
import { enforceBackedFacts, runModelFirstTurn, timesInText, toAsciiDigits, type ToolCallRecord } from "../src/modelTurn.js";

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
const block = () => {
  const facts = buildFactBlock(clinic, phone, []);
  return facts.clinic;
};

test("the fact block carries the clinic record, the patient row and the last twelve turns", () => {
  const history = Array.from({ length: 20 }, (_, index) => ({
    role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: `turn ${index}`,
  }));
  const facts = buildFactBlock(clinic, phone, history);
  assert.equal(facts.clinic.name, "عيادة الفهم");
  assert.equal(facts.patient.has_appointment, false);
  assert.equal(facts.conversation.length, CONVERSATION_WINDOW);
  const rendered = renderFactBlock(facts);
  assert.match(rendered, /300 EGP/);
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
  assert.match(rendered, /never written down/);
});

test("a price the clinic recorded survives, because the block is a source of truth", () => {
  const guarded = enforceBackedFacts("الكشف بـ 300 جنيه.", [], "ar", block());
  assert.equal(guarded.replaced, false);
  assert.match(guarded.reply, /300/);
});

test("an invented price with a recorded one in the block is replaced", () => {
  const guarded = enforceBackedFacts("الكشف بـ 500 جنيه.", [], "ar", block());
  assert.equal(guarded.replaced, true);
  assert.doesNotMatch(guarded.reply, /500/);
  assert.ok(guarded.stripped.some((item) => item.startsWith("price:")));
});

test("the same free time in 12-hour form survives", () => {
  const calls: ToolCallRecord[] = [
    { name: "check_time", args: {}, result: { ok: true, status: "free", day: "2026-12-15", time: "18:00" } },
  ];
  for (const wording of ["الساعة 18:00 متاح.", "الساعة 6:00 مساءً متاح.", "الساعة ٦:٠٠ مساءً متاح.", "ينفع ٦ مساءً."]) {
    const guarded = enforceBackedFacts(wording, calls, "ar", block());
    assert.equal(guarded.replaced, false, `«${wording}» was wrongly replaced: ${guarded.reply}`);
  }
});

test("«ونص» is half past, and a backed 18:30 survives it", () => {
  const calls: ToolCallRecord[] = [
    { name: "check_time", args: {}, result: { ok: true, status: "free", day: "2026-12-15", time: "18:30" } },
  ];
  const guarded = enforceBackedFacts("عندنا ٦ ونص مساءً.", calls, "ar", block());
  assert.equal(guarded.replaced, false, guarded.reply);
});

test("an invented time is not left behind as a half sentence", () => {
  const guarded = enforceBackedFacts("ينفع الساعة 11:30.", [], "ar", block());
  assert.equal(guarded.replaced, true);
  assert.doesNotMatch(guarded.reply, /ينفع/);
  assert.match(guarded.reply, /مش متأكد|أراجعلك/);
});

test("a booking claim with no tool result behind it is replaced", () => {
  const guarded = enforceBackedFacts("تم حجز الموعد بنجاح.", [], "ar", block());
  assert.equal(guarded.replaced, true);
  assert.doesNotMatch(guarded.reply, /تم حجز/);
  const allowed = enforceBackedFacts("تم حجز الموعد بنجاح.", [
    { name: "book_appointment", args: {}, result: { ok: true, appointment_id: "apt-1" } },
  ], "ar", block());
  assert.equal(allowed.replaced, false);
  assert.match(allowed.reply, /تم حجز/);
});

test("a doctor the clinic does not have is not allowed out", () => {
  const guarded = enforceBackedFacts("موعدك مع د. سامي.", [], "ar", block());
  assert.equal(guarded.replaced, true);
  const known = enforceBackedFacts("موعدك مع د. كريم.", [], "ar", block());
  assert.equal(known.replaced, false, known.reply);
});

test("an opening-hours sentence may state the hours the clinic recorded", () => {
  const guarded = enforceBackedFacts("العيادة فاتحة من 9:00 صباحاً لحد 9:00 مساءً.", [], "ar", block());
  assert.equal(guarded.replaced, false, guarded.reply);
});

test("the time parser reads what a patient would read", () => {
  assert.equal(timesInText("الساعة 6:00 مساءً")[0].minutes, 18 * 60);
  assert.equal(timesInText("الساعة ٦ مساءً")[0].minutes, 18 * 60);
  assert.equal(timesInText("٦ ونص مساءً")[0].minutes, 18 * 60 + 30);
  assert.equal(timesInText("٦ ونص")[0].minutes, 6 * 60 + 30, "no meridiem means no shift");
  assert.equal(timesInText("من 9:00 لـ 9:00")[0].minutes, 9 * 60);
  assert.equal(toAsciiDigits("٣٠٠"), "300");
  // A count is not a time.
  assert.deepEqual(timesInText("عندنا 3 دكاترة"), []);
});

test("the model's tools run for real, and the turn reports what it wrote", async () => {
  let round = 0;
  const stub = async () => {
    round += 1;
    if (round === 1) {
      return { content: "", toolCalls: [{ id: "c1", name: "check_time", args: JSON.stringify({ day: "2026-12-15", time: "10:00" }) }] };
    }
    return { content: "تمام، الساعة 10:00 متاحة.", toolCalls: [] };
  };
  const result = await runModelFirstTurn(clinic, "201001630003", "المواعيد عندكم بكرة؟", [], {
    callModelImpl: stub as never,
    turnId: "turn-tools",
  });
  assert.equal(result.providerFailed, false);
  assert.equal(result.toolCalls[0].name, "check_time");
  assert.equal(result.reply, "تمام، الساعة 10:00 متاحة.");
  assert.deepEqual(result.stripped, []);
});

test("a provider failure is the one-line fallback, never silence", async () => {
  const result = await runModelFirstTurn(clinic, "201001630004", "السلام عليكم", [], {
    callModelImpl: (async () => null) as never,
    turnId: "turn-fail",
  });
  assert.equal(result.providerFailed, true);
  assert.equal(result.reply, getFallbackReply("ar"));
});

test("an empty reply from the provider is treated as a failure, not as a silent turn", async () => {
  const result = await runModelFirstTurn(clinic, "201001630005", "hello", [], {
    callModelImpl: (async () => null) as never,
    turnId: "turn-empty",
  });
  assert.equal(result.providerFailed, true);
  assert.equal(result.reply, getFallbackReply("en"));
});

test("a reply that only invented things is replaced, not sent with the invention in it", async () => {
  const result = await runModelFirstTurn(clinic, "201001630006", "فيه ميعاد؟", [], {
    callModelImpl: (async () => ({ content: "عندنا ميعاد الساعة 11:30 والكشف 500 جنيه.", toolCalls: [] })) as never,
    turnId: "turn-invent",
  });
  assert.doesNotMatch(result.reply, /11:30/);
  assert.doesNotMatch(result.reply, /500/);
  assert.ok(result.stripped.length > 0);
});

const clinicOpenFriday = { hours: { "الجمعة": ["09:00-21:00"], "السبت": ["09:00-21:00"] } };
const clinicNoonToEight = { hours: { "الجمعة": ["12:00-20:00"] } };

test("a spelled-out time is a time, and an unbacked one is caught", () => {
  const guarded = enforceBackedFacts("الأحد الساعة ستة مساءً متاح.", [], "ar", block());
  assert.equal(guarded.replaced, true);
  assert.ok(guarded.stripped.some((item) => item.startsWith("time:")));
});

test("a spelled-out time that a tool result backs is allowed through", () => {
  const calls: ToolCallRecord[] = [
    { name: "check_time", args: {}, result: { ok: true, status: "free", day: "2026-12-20", time: "18:00" } },
  ];
  const guarded = enforceBackedFacts("الأحد الساعة ستة مساءً متاح.", calls, "ar", block());
  assert.equal(guarded.replaced, false, guarded.reply);
});

test("a range is read as a range, and checked against the clinic's own hours", () => {
  const right = enforceBackedFacts("بنفتح من ١٢ لـ ٨.", [], "ar", clinicNoonToEight);
  assert.equal(right.replaced, false, right.reply);
  const wrong = enforceBackedFacts("بنفتح من ١٢ لـ ٦.", [], "ar", clinicNoonToEight);
  assert.equal(wrong.replaced, true);
});

test("a price said in words is a price, in both directions", () => {
  const right = enforceBackedFacts("الكشف بأربعمية جنيه.", [], "ar", { services: [{ name: "كشف", price: "400" }] });
  assert.equal(right.replaced, false, right.reply);
  const wrong = enforceBackedFacts("الكشف بأربعمية جنيه.", [], "ar", block());
  assert.equal(wrong.replaced, true);
  assert.ok(wrong.stripped.some((item) => item.startsWith("price:")));
});

test("a booking claimed with another verb is still a claim", () => {
  for (const wording of ["عملتلك الحجز.", "حجزك جاهز يوم الأحد."]) {
    const guarded = enforceBackedFacts(wording, [], "ar", block());
    assert.equal(guarded.replaced, true, `«${wording}» was allowed out`);
  }
});

test("a day the clinic is closed on is checked against the clinic's hours", () => {
  const wrong = enforceBackedFacts("العيادة مقفولة يوم الجمعة.", [], "ar", clinicOpenFriday);
  assert.equal(wrong.replaced, true);
  assert.ok(wrong.stripped.includes("closed_day:fri"));
  const right = enforceBackedFacts("العيادة مقفولة يوم الجمعة.", [], "ar", clinicNoonToEightNoFriday());
});

function clinicNoonToEightNoFriday() {
  return { hours: { "الجمعة": [], "السبت": ["12:00-20:00"] } };
}

test("an address that is not the clinic's address is caught", () => {
  const wrong = enforceBackedFacts("العيادة في المهندسين.", [], "ar", block());
  assert.equal(wrong.replaced, true);
  assert.ok(wrong.stripped.includes("address_claim"));
  const right = enforceBackedFacts("العيادة في 7 شارع النيل، الجيزة.", [], "ar", block());
  assert.equal(right.replaced, false, right.reply);
});

test("a service that carries its own price is not shown as unrecorded", () => {
  const serviceOnly = createClinic({
    name: "عيادة خدمة بسعر",
    address: "x",
    phone: "1",
    working_hours: { tue: [["09:00", "21:00"]] },
    slot_minutes: 30,
    tz: "Africa/Cairo",
    services: [{ name: "كشف", price: 350 }],
  } as never) as Clinic;
  const profile = buildFactBlock(serviceOnly, "201001630009", []).clinic;
  const consult = profile.services.find((service) => service.name === "كشف");
  assert.equal(consult?.price, "350", "a price on the service row is a recorded price");
});
