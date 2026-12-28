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
import { dateLabel } from "../src/dateLabel.js";

const work = mkdtempSync(path.join(tmpdir(), "afd-mt-"));
process.env.DB_PATH = path.join(work, "mt.db");

import { getActiveAppointmentByPhone } from "../src/db/appointment.js";
import { getDbInstance } from "../src/db.js";
import { createClinic } from "../src/db/clinic.js";
import type { Clinic } from "../src/db/clinic.js";
import { setEngineNow } from "@ai-front-desk/contracts";
import { getFallbackReply } from "../src/llm.js";
import { isCatalogPriceTurn } from "../src/modelTurn.js";
import { backPromiseWithRow } from "../src/server.js";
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
  const result = await runModelFirstTurn(clinic, "201001630004", "ممكن تساعدني؟", [], {
    callModelImpl: (async () => null) as never,
    turnId: "turn-fail",
  });
  assert.equal(result.providerFailed, true);
  assert.equal(result.reply, getFallbackReply("ar"));
});

test("an empty reply from the provider is treated as a failure, not as a silent turn", async () => {
  const result = await runModelFirstTurn(clinic, "201001630005", "Can you help me?", [], {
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


test("an acknowledgement in place of a name cannot book, and the turn asks for the name again", async () => {
  const phone = "201001639997";
  let round = 0;
  const stub = async () => ++round === 1
    ? { content: "", toolCalls: [{ id: "bad-name", name: "book_appointment", args: JSON.stringify({ day: "2026-12-17", time: "15:00", name: "تمام" }) }] }
    : { content: "تم حجز الموعد.", toolCalls: [] };
  const result = await runModelFirstTurn(clinic, phone, "تمام", [
    { role: "assistant", content: "ممكن اسم حضرتك للحجز؟" },
  ], { callModelImpl: stub as never, turnId: "bad-name-turn" });
  assert.equal(result.appointmentId, null);
  assert.equal(getActiveAppointmentByPhone(phone, clinic.id), null);
  assert.equal(result.reply, "ممكن اسم حضرتك عشان أكمل الحجز؟");
});


for (const [index, text, expected, yes] of [
  [0, "اسمي سلمى واحجزلي", "سلمى", "أيوه"],
  [1, "My name is Sarah and please book it", "Sarah", "Yes"],
  [2, "تمام، اسمي نور واحجزلي", "نور", "تمام"],
] as const) {
  test(`name sentence ${index + 1} needs patient confirmation before a booking is written`, async () => {
    const phone = `20100163998${index}`;
    const stub = (name: string) => async () => ({ content: "", toolCalls: [{
      id: "booking", name: "book_appointment", args: JSON.stringify({ day: "2026-12-18", time: `1${index + 2}:00`, name }),
    }] });
    const first = await runModelFirstTurn(clinic, phone, text, [], {
      callModelImpl: stub(index === 1 ? expected : text) as never, turnId: `sentence-${index}`,
    });
    assert.equal(first.appointmentId, null);
    assert.equal(getActiveAppointmentByPhone(phone, clinic.id), null);
    assert.equal(first.reply, index === 1 ? `Should I put the booking under 「${expected}」?` : `أسجل الحجز باسم 「${expected}」؟`);
    const history = [{ role: "user" as const, content: text }, { role: "assistant" as const, content: first.reply }];
    const decline = await runModelFirstTurn(clinic, phone, index === 1 ? "No" : "لأ", history, { pendingBooking: first.pendingBooking,
      callModelImpl: stub(expected) as never, turnId: `declined-${index}`,
    });
    assert.equal(decline.appointmentId, null);
    assert.equal(getActiveAppointmentByPhone(phone, clinic.id), null);
    const slot = await runModelFirstTurn(clinic, phone, yes, history, {
      pendingBooking: first.pendingBooking, callModelImpl: stub("Wrong Name") as never, turnId: `name-confirmed-${index}`,
    });
    assert.equal(slot.appointmentId, null, "a yes to the name prompt alone is not a booking");
    assert.equal(slot.pendingBooking?.phase, "slot_confirmation");
    // 12-hour everywhere since 2026-12-20: 12:00 stays 12:00, 13:00 reads 1:00 م.
    const shownHour = index === 0 ? "12:00" : `${index}:00`;
    assert.match(slot.reply, new RegExp(`${shownHour} (?:م|PM)`));
    const typedYes = `${yes}, ${expected}`;
    const wrongName = await runModelFirstTurn(clinic, phone, typedYes, history, {
      pendingBooking: slot.pendingBooking, callModelImpl: stub("Wrong Name") as never, turnId: `wrong-name-${index}`,
    });
    assert.equal(wrongName.appointmentId, null);
    const accepted = await runModelFirstTurn(clinic, phone, typedYes, history, {
      pendingBooking: slot.pendingBooking, callModelImpl: stub(expected) as never, turnId: `confirmed-${index}`,
    });
    assert.ok(accepted.appointmentId);
    assert.equal(getActiveAppointmentByPhone(phone, clinic.id)?.name, expected);
  });
}


test("a patient offering two names is asked to choose; an acknowledgement cannot fill the empty name", async () => {
  const phone = "201001639990";
  const proposed = async () => ({ content: "", toolCalls: [{ id: "ambiguous", name: "book_appointment",
    args: JSON.stringify({ day: "2026-12-18", time: "15:00", name: "سلمى" }) }] });
  for (const text of ["اسمي سلمى أو نور", "سلمى أو نور"]) {
    const first = await runModelFirstTurn(clinic, phone, text, [], { callModelImpl: proposed as never });
    assert.equal(first.pendingBooking?.phase, "name");
    assert.equal(first.pendingBooking?.name, null);
    assert.equal(first.reply, "ممكن اسم حضرتك عشان أكمل الحجز؟");
    const repeat = await runModelFirstTurn(clinic, phone, "تمام", [], { pendingBooking: first.pendingBooking, callModelImpl: proposed as never });
    assert.equal(repeat.appointmentId, null);
    assert.equal(repeat.pendingBooking?.name, null);
    assert.equal(getActiveAppointmentByPhone(phone, clinic.id), null);
  }
});

test("the full-name introduction is parsed as a sentence rather than written verbatim", async () => {
  const proposed = "الاسم الكامل هو نور محمد";
  const turn = await runModelFirstTurn(clinic, "201001639991", proposed, [], {
    callModelImpl: (async () => ({ content: "", toolCalls: [{ id: "full-name", name: "book_appointment",
      args: JSON.stringify({ day: "2026-12-18", time: "15:00", name: proposed }) }] })) as never,
  });
  assert.equal(turn.pendingBooking?.name, "نور محمد");
  assert.equal(turn.appointmentId, null);
});


test("a model draft cannot quote an unsolicited price with or without currency", async () => {
  for (const content of ["الكشف بـ 500 جنيه.", "الكشف بـ 500."]) {
    const turn = await runModelFirstTurn(clinic, "201001639988", "ممكن تساعدني؟", [], {
      callModelImpl: (async () => ({ content, toolCalls: [] })) as never,
    });
    assert.doesNotMatch(turn.reply, /500/);
    assert.ok(turn.stripped.includes("model_price"));
  }
});


test("a leading Arabic conjunction or preposition does not hide a doctor title", () => {
  for (const reply of ["د. سارة موجودة.", "ود. سارة موجودة.", "فد. سارة موجودة.", "تقدر تروح للدكتورة سارة.", "وكلم بالدكتور سامي.", "ينفع أساعدك؟ ود. سارة موجودة."]) {
    const result = enforceBackedFacts(reply, [], "ar", block());
    assert.match(result.reply, /مش موجود في قائمة دكاترة العيادة/);
    assert.match(result.reply, /د\. كريم/);
    assert.doesNotMatch(result.reply, /سارة|سامي/);
  }
  assert.equal(enforceBackedFacts("ود. كريم في العيادة.", [], "ar", block()).replaced, false);
  assert.equal(enforceBackedFacts("Drinks are on the table.", [], "en", block()).replaced, false);
});


test("named English doctors need a recorded English name under either title", () => {
  for (const draft of ["Doctor Sara works here.", "Dr. Sara is available.", "Dr Sara works here.", "We do not have a doctor called Sara."]) {
    const result = enforceBackedFacts(draft, [], "en", { doctors: [{ name: "د. سارة" }] });
    assert.equal(result.reply, "I can't verify that doctor's name from the clinic's records.");
  }
  const generic = "Your doctor will discuss the results with you.";
  assert.equal(enforceBackedFacts(generic, [], "en", block()).reply, generic);
  const listed = "Doctor Sarah works here.";
  assert.equal(enforceBackedFacts(listed, [], "en", { doctors: [{ name: "Dr. Sarah" }] }).reply, listed);
});


test("a live-shaped model turn resolves Gemini without an OpenAI fallback or real network calls", async () => {
  const saved = { ...process.env };
  const fetch = globalThis.fetch;
  const seen: Array<{ url: string; model: string; auth: string | null }> = [];
  try {
    process.env.LLM_PROVIDER = "gemini";
    process.env.LLM_API_KEY = "synthetic-gemini-test-key";
    delete process.env.LLM_BASE_URL;
    delete process.env.LLM_MODEL;
    globalThis.fetch = async (url, init) => {
      seen.push({ url: String(url), model: JSON.parse(String(init?.body)).model, auth: new Headers(init?.headers).get("authorization") });
      return new Response(JSON.stringify({ choices: [{ message: { content: "أقدر أساعد حضرتك." } }] }));
    };
    const good = await runModelFirstTurn(clinic, "201001639980", "ممكن تساعدني؟", []);
    assert.equal(good.reply, "أقدر أساعد حضرتك.");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
    assert.match(seen[0].model, /^gemini-/);
    assert.equal(seen[0].auth, "Bearer synthetic-gemini-test-key");
    process.env.LLM_BASE_URL = "https://api.openai.com/v1";
    const wrongHost = await runModelFirstTurn(clinic, "201001639981", "ممكن تساعدني؟", []);
    assert.equal(wrongHost.providerFailed, true);
    delete process.env.LLM_BASE_URL;
    delete process.env.LLM_API_KEY;
    const missingKey = await runModelFirstTurn(clinic, "201001639982", "ممكن تساعدني؟", []);
    assert.equal(missingKey.providerFailed, true);
    process.env.LLM_API_KEY = "synthetic-unassigned-key";
    delete process.env.LLM_PROVIDER;
    const missingProvider = await runModelFirstTurn(clinic, "201001639983", "ممكن تساعدني؟", []);
    assert.equal(missingProvider.providerFailed, true);
    assert.equal(seen.length, 1, "invalid configuration must not send a request");
  } finally {
    globalThis.fetch = fetch;
    for (const key of ["LLM_PROVIDER", "LLM_MODEL", "LLM_API_KEY", "LLM_BASE_URL"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});


test("Gemini tool-turn replay keeps every call's extra_content in every round", async () => {
  const saved = { ...process.env };
  const originalFetch = globalThis.fetch;
  // Mirrors the observed OpenAI-compatible response envelope, with synthetic signature values.
  const toolCall = (id: string, name: string, args: object, signature?: string) => ({
    id, type: "function", function: { name, arguments: JSON.stringify(args) },
    ...(signature ? { extra_content: { google: { thought_signature: signature }, opaque_field: { keep: true } } } : {}),
  });
  const first = [
    toolCall("call_1", "check_time", { day: "2026-12-16", time: "16:00" }, "synthetic-signature-1"),
    toolCall("call_2", "check_time", { day: "2026-12-16", time: "16:30" }, "synthetic-signature-2"),
    toolCall("call_3", "get_clinic_profile", {}),
  ];
  const second = [toolCall("call_4", "check_time", { day: "2026-12-16", time: "17:00" }, "synthetic-signature-4")];
  const turns = [
    { role: "assistant", content: null, tool_calls: first },
    { role: "assistant", content: null, tool_calls: second },
    { role: "assistant", content: "الساعة 17:00 متاحة." },
  ];
  const requests: Array<Array<{ role: string; tool_calls?: unknown; tool_call_id?: string }>> = [];
  try {
    process.env.LLM_PROVIDER = "gemini";
    process.env.LLM_API_KEY = "synthetic-key";
    delete process.env.LLM_BASE_URL;
    globalThis.fetch = async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)).messages);
      return new Response(JSON.stringify({ choices: [{ message: turns[requests.length - 1] }] }));
    };
    // A neutral turn: booking requests are answered by the engine's own routes now (2026-12-24), and
    // this test is about the provider replay, not about any of those routes.
    const result = await runModelFirstTurn(clinic, "201001639987", "ممكن تساعدني؟", []);
    assert.equal(result.reply, "الساعة 17:00 متاحة.");
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[1].filter((m) => m.role === "assistant").map((m) => m.tool_calls), [first]);
    assert.deepEqual(requests[2].filter((m) => m.role === "assistant").map((m) => m.tool_calls), [first, second]);
    assert.deepEqual(requests[2].filter((m) => m.role === "tool").map((m) => m.tool_call_id), ["call_1", "call_2", "call_3", "call_4"]);
    assert.equal(JSON.stringify(result.toolCalls).includes("synthetic-signature"), false);
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of ["LLM_PROVIDER", "LLM_API_KEY", "LLM_BASE_URL"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});


test("general availability answers with the clinic's own week, and a tool result renders a short list", async () => {
  const weekClinic = createClinic({ ...clinic, id: undefined, slug: "model-week-test", name: "Week clinic",
    working_hours: { ...clinic.working_hours, fri: [] } } as never);
  for (const [lang, question] of [
    ["en", "What appointments are available next week?"],
    ["ar", "في مواعيد متاحة الأسبوع الجاي؟"],
  ] as const) {
    const turn = await runModelFirstTurn(weekClinic, "201001639987", question, [], { callModelImpl: async () => {
      throw new Error("the provider must not answer a general availability question");
    } });
    assert.doesNotMatch(turn.reply, /\d{4}/, `no dates in the availability answer: ${turn.reply}`);
    assert.doesNotMatch(turn.reply, /\d{1,2}:\d{2}/, `no slots in the availability answer: ${turn.reply}`);
    // A uniform week names the closed day once, inside the scope, and gives one range (2026-12-23):
    // a second "Closed on Friday." sentence would say the same thing twice.
    assert.match(turn.reply, lang === "ar" ? /^العيادة فاتحة كل يوم ما عدا الجمعة، من 9 الصبح لـ 9 بالليل\./ : /^The clinic is open every day except Friday: 9 AM to 9 PM\./);
    assert.equal((turn.reply.match(lang === "ar" ? /الجمعة/gu : /Friday/gu) ?? []).length, 1, `the closed day is named more than once: ${turn.reply}`);
  }
  const turn = await runModelFirstTurn(weekClinic, "201001639988", "check the whole week", [], { callModelImpl: async () => ({
    content: "", toolCalls: [{ id: "week", name: "check_availability", args: JSON.stringify({ day_from: "2026-12-19", day_to: "2026-12-25" }) }] }) });
  const lines = turn.reply.split("\n");
  assert.match(lines[0], /^The nearest times with /);
  assert.equal((turn.reply.match(/د\. كريم/g) ?? []).length, 1, `the doctor is named once: ${turn.reply}`);
  const times = [...turn.reply.matchAll(/\d{1,2}:\d{2}/g)].length;
  assert.ok(times <= 9, `three times a day at most: ${turn.reply}`);
});


test("every day of a year renders the weekday its date actually has", () => {
  const names = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const arabic = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];
  for (let offset = 0; offset < 366; offset += 1) {
    const date = new Date(Date.UTC(2026, 0, 1 + offset));
    const day = date.toISOString().slice(0, 10);
    const weekday = date.getUTCDay();
    const en = dateLabel(day, "en");
    const ar = dateLabel(day, "ar");
    assert.ok(en.startsWith(names[weekday]), `${day} should start with ${names[weekday]}, got ${en}`);
    assert.ok(ar.startsWith(arabic[weekday]), `${day} should start with ${arabic[weekday]}, got ${ar}`);
    assert.ok(en.includes(String(date.getUTCDate())), `${day} should carry its day number, got ${en}`);
  }
});


test("a weekday next to a time the engine did allow is still refused when the engine did not render it", () => {
  const calls = [{ name: "check_time", args: { day: "2026-12-16", time: "16:00" },
    result: { ok: true, day: "2026-12-16", time: "16:00", doctor: "د. كريم" } }];
  const wrong = enforceBackedFacts("السبت الساعة 16:00 متاح.", calls as never, "ar", block());
  assert.ok(wrong.stripped.some((item) => item.startsWith("day:")), JSON.stringify(wrong));
  const right = enforceBackedFacts("الأربعاء 16 ديسمبر الساعة 16:00 متاح.", calls as never, "ar", block());
  assert.equal(right.stripped.some((item) => item.startsWith("day:")), false, JSON.stringify(right));
});


test("a model reply with Arabic-Indic digits leaves in the engine's own digit form", async () => {
  const result = await runModelFirstTurn(clinic, "201001639986", "كلام عادي", [], {
    callModelImpl: (async () => ({ content: "تمام، ٥:٠٠ مساءً مناسب.", toolCalls: [] })) as never,
  });
  assert.doesNotMatch(result.reply, /[٠-٩]/, result.reply);
});


test("a price question is keyed on a price cue, not on the word كام", () => {
  const services = [{ name: "كشف", price: "300", currency: "EGP" }];
  assert.equal(isCatalogPriceTurn("هكون الدور الكام", services), false, "«الدور الكام» asks which number, not how much");
  assert.equal(isCatalogPriceTurn("شكرا لو سمحت ممكن تشوفلي هكون الدور الكام", services), false);
  assert.equal(isCatalogPriceTurn("كام الكشف؟", services), true, "a service with كام in front of it is a price question");
  assert.equal(isCatalogPriceTurn("بكام الكشف؟", services), true);
});


test("a promise check finds the row whatever spelling of the phone it stored", () => {
  const db = getDbInstance();
  const clinicId = clinic.id;
  db.prepare("INSERT INTO notification (clinic_id, kind, phone, message, created_at) VALUES (?, 'skipped', ?, 'x', ?)")
    .run(clinicId, "201001639985@lid", new Date().toISOString());
  const before = (db.prepare("SELECT COUNT(*) AS n FROM notification WHERE clinic_id = ?").get(clinicId) as { n: number }).n;
  const reply = "تم، وصلت رسالتك لفريق العيادة.";
  assert.equal(backPromiseWithRow(reply, { phone: "201001639985" }, clinicId, "عايز أكلم حد"), reply);
  const after = (db.prepare("SELECT COUNT(*) AS n FROM notification WHERE clinic_id = ?").get(clinicId) as { n: number }).n;
  assert.equal(after, before, "no second row for the same patient in the other phone form");
});
