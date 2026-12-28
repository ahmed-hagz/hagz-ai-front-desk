/**
 * ENGINE_MODE (2026-12-18, model-first plan section 7): both engines live in one build, the flag
 * chooses, and the default is the old one so the switch is a decision rather than an accident.
 *
 * This file proves the flag actually routes: the same message gets the rule engine's canned answer
 * with the flag off and the model's answer with it on, from one build and one clinic record.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import path from "node:path";
import request from "supertest";

const work = mkdtempSync(path.join(tmpdir(), "afd-mode-"));
process.env.DB_PATH = path.join(work, "mode.db");
process.env.INTERNAL_API_TOKEN = "mode-token";

import { createAppointment, getActiveAppointmentByPhone } from "../src/db/appointment.js";
import { getConversationStateAnyForm, upsertConversationState } from "../src/db/conversationState.js";
import { getDbInstance } from "../src/db.js";
import { createClinic, type Clinic } from "../src/db/clinic.js";
import { createApp } from "../src/server.js";
import { setEngineNow } from "@ai-front-desk/contracts";

let llm: Server;
let clinic: Clinic;
let app: ReturnType<typeof createApp>;
let pendingTestArgs: Record<string, string> | null = null;
let escalateTestArgs: Record<string, string> | null = null;
let escalateRounds = 0;
let availabilityTestArgs: Record<string, string> | null = null;
let suppliedProviderReply: string | null = null;
let providerCalls = 0;
const MODEL_SENTENCE = "أهلاً بيك، أقدر أساعدك في حجز كشف عند د. كريم.";

before(async () => {
  setEngineNow(new Date("2026-12-15T07:00:00Z"));
  llm = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      providerCalls++;
      res.setHeader("Content-Type", "application/json");
      if (availabilityTestArgs) {
        res.end(JSON.stringify({ choices: [{ message: { content: "", tool_calls: [{ id: "offer-test", type: "function", function: { name: "check_availability", arguments: JSON.stringify(availabilityTestArgs) } }] } }] }));
        return;
      }
      if (escalateTestArgs && escalateRounds++ === 0) {
        res.end(JSON.stringify({ choices: [{ message: { content: "", tool_calls: [{ id: "escalate-test", type: "function", function: { name: "escalate_to_staff", arguments: JSON.stringify(escalateTestArgs) } }] } }] }));
        return;
      }
      if (pendingTestArgs) {
        res.end(JSON.stringify({ choices: [{ message: { content: "", tool_calls: [{ id: "hold-test", type: "function", function: { name: "book_appointment", arguments: JSON.stringify(pendingTestArgs) } }] } }] }));
        return;
      }
      // No tool calls: the model answers in words, and every fact in those words would have to be
      // backed by a tool result, which is why this sentence states none.
      res.end(JSON.stringify({ choices: [{ message: { content: suppliedProviderReply ?? MODEL_SENTENCE } }] }));
    });
  });
  await new Promise<void>((resolve) =>
    llm.listen(0, "127.0.0.1", () => {
      process.env.LLM_BASE_URL = `http://127.0.0.1:${(llm.address() as { port: number }).port}`;
      process.env.LLM_PROVIDER = "custom";
      process.env.LLM_MODEL = "wiring-test-model";
      process.env.LLM_API_KEY = "test-key";
      resolve();
    }),
  );
  getDbInstance();
  app = createApp();
  const hours: Record<string, string[][]> = {};
  for (const day of ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]) hours[day] = [["09:00", "21:00"]];
  hours.sat = [["10:00", "14:00"], ["17:00", "21:00"]];
  clinic = createClinic({
    name: "عيادة الوضع",
    address: "3 شارع القصر، القاهرة",
    phone: "+201000000555",
    working_hours: hours,
    slot_minutes: 30,
    tz: "Africa/Cairo",
    doctors: [{ name: "د. كريم", specialty: "أسنان" }],
    services: [{ name: "كشف", price: 300 }, { name: "تنظيف", price: 450 }, { name: "تبييض" }],
    price_list: [{ service: "كشف", price: 300, currency: "EGP" }, { service: "تنظيف", price: 450, currency: "EGP" }],
  } as never) as Clinic;
});

after(() => {
  llm.close();
  delete process.env.ENGINE_MODE;
  rmSync(work, { recursive: true, force: true });
});

async function say(phone: string, text: string, clinicId = clinic.id): Promise<string> {
  const res = await request(app)
    .post("/internal/event")
    .set("x-internal-token", "mode-token")
    .send({ type: "message.created", payload: { clinic_id: clinicId, phone, msgText: text, isMedia: false, kind: "text", ts: new Date().toISOString() } });
  assert.equal(res.status, 200);
  return String((res.body as { reply?: string }).reply ?? "");
}

test("with the flag off, the rule engine answers and the model's sentence does not appear", async () => {
  delete process.env.ENGINE_MODE;
  const reply = await say("201001640001", "بكام الكشف؟");
  assert.doesNotMatch(reply, new RegExp(MODEL_SENTENCE));
  assert.match(reply, /300/, `the rule engine's price answer was: ${reply}`);
});

test("with the flag on, the model-first turn answers", async () => {
  process.env.ENGINE_MODE = "model";
  const reply = await say("201001640002", "عايز أحجز كشف");
  assert.equal(reply, MODEL_SENTENCE);
});

test("the flag is read per turn: switching back is one variable, not a revert", async () => {
  process.env.ENGINE_MODE = "model";
  const modelReply = await say("201001640003", "ممكن تساعدني؟");
  assert.equal(modelReply, MODEL_SENTENCE);
  delete process.env.ENGINE_MODE;
  const rulesReply = await say("201001640004", "بكام الكشف؟");
  assert.match(rulesReply, /300/);
  assert.doesNotMatch(rulesReply, new RegExp(MODEL_SENTENCE));
});


test("the HTTP route persists the name and slot together; changed tool fields never write a row", async () => {
  process.env.ENGINE_MODE = "model";
  const phone = "201001640099";
  const original = { name: "نور محمد", day: "2026-12-20", time: "14:30", doctor: "د. كريم" };
  pendingTestArgs = { ...original, name: "اسمي نور محمد واحجزلي" };
  try {
    assert.match(await say(phone, "اسمي نور محمد واحجزلي"), /نور محمد/);
    const saved = getConversationStateAnyForm(phone, clinic.id)?.context.pendingModelBooking as Record<string, unknown>;
    assert.equal(saved.phase, "name_confirmation");
    for (const [key, val] of Object.entries(original)) assert.equal(saved[key], val);
    pendingTestArgs = { ...original, time: "18:30" };
    const ask = await say(phone, "أيوه");
    // 12-hour everywhere since 2026-12-20.
    for (const field of ["الأحد 20 ديسمبر 2026", "2:30 م", "د. كريم", "نور محمد"]) assert.ok(ask.includes(field), ask);
    assert.doesNotMatch(ask, /\*\*\*\*/);
    assert.match(await say(phone, "أيوه"), /اسم حضرتك الكامل/);
    assert.match(await say(phone, "أيوه، بسمة"), /اسم حضرتك الكامل/);
    assert.equal(getActiveAppointmentByPhone(phone, clinic.id), null);
    for (const changed of [{ time: "18:30" }, { day: "2026-12-19" }, { doctor: "" }, { name: "اسم مختلف" }]) {
      pendingTestArgs = { ...original, ...changed } as Record<string, string>;
      assert.match(await say(phone, "أيوه، نور محمد"), /ما حجزتش/);
      assert.equal(getActiveAppointmentByPhone(phone, clinic.id), null);
    }
    pendingTestArgs = original;
    const receipt = await say(phone, "أيوه، نور محمد");
    for (const field of ["الأحد 20 ديسمبر 2026", "2:30 م", "د. كريم", "نور محمد"]) assert.ok(receipt.includes(field), receipt);
    assert.doesNotMatch(receipt, /\*\*\*\*/);
    const row = getActiveAppointmentByPhone(phone, clinic.id);
    assert.equal(row?.name, original.name);
    assert.equal(row?.doctor_name, original.doctor);
    assert.equal(row?.start_at, "2026-12-20T14:30:00");
    assert.equal(getConversationStateAnyForm(phone, clinic.id)?.context.pendingModelBooking, null);
  } finally {
    pendingTestArgs = null;
  }
});


test("a fresh bare name with a complete model proposal cannot write before the patient approves the visible tuple", async () => {
  process.env.ENGINE_MODE = "model";
  const phone = "201001640098";
  pendingTestArgs = { name: "سلمى", day: "2026-12-20", time: "16:30", doctor: "د. كريم" };
  try {
    const asked = await say(phone, "سلمى");
    for (const field of ["الأحد 20 ديسمبر 2026", "4:30 م", "د. كريم", "سلمى"]) assert.ok(asked.includes(field), asked);
    assert.equal(getActiveAppointmentByPhone(phone, clinic.id), null);
    const changedDay = await say(phone, "يوم الاثنين بدل الأحد");
    // Two days in this form express a contrast. The one after "instead of" is not requested.
    assert.match(changedDay, /الاثنين 21 ديسمبر 2026/);
    const changedTime = await say(phone, "أيوه بس الساعة 17:30");
    assert.match(changedTime, /الاثنين 21 ديسمبر 2026/);
    // 12-hour everywhere since 2026-12-20: 17:30 reads 5:30 م.
    assert.match(changedTime, /5:30 (?:م|PM)/);
    assert.equal(getActiveAppointmentByPhone(phone, clinic.id), null);
    pendingTestArgs = { ...pendingTestArgs, day: "2026-12-21", time: "17:30" };
    const booked = await say(phone, "أيوه، سلمى");
    assert.match(booked, /الاثنين 21 ديسمبر 2026/);
    assert.equal(getActiveAppointmentByPhone(phone, clinic.id)?.start_at, "2026-12-21T17:30:00");
  } finally { pendingTestArgs = null; }
});


test("the model-first HTTP route answers price questions and quoted prices without calling the model", async () => {
  process.env.ENGINE_MODE = "model";
  const before = providerCalls;
  for (const [i, input, checks] of [
    [0, "بكام الكشف والتنضيف والتبييض؟", [/كشف: 300 (?:EGP|جنيه)/, /تنظيف: 450 (?:EGP|جنيه)/, /تبييض: السعر مش مسجل/]],
    [1, "الكشف 900 صح؟", [/كشف: 300 (?:EGP|جنيه)/]],
    [2, "التبييض 300؟", [/تبييض: السعر مش مسجل/]],
    [3, "بكام الكشف والتنظيف وزرع؟", [/كشف: 300 (?:EGP|جنيه)/, /تنظيف: 450 (?:EGP|جنيه)/, /مش لاقي زرع في قائمة خدمات العيادة/]],
    [4, "How much are examination, cleaning and whitening?", [/كشف: 300 (?:EGP|جنيه)/, /تنظيف: 450 (?:EGP|جنيه)/, /تبييض: price not on file/]],
  ] as const) {
    const phone = `20100164008${i}`;
    const reply = await say(phone, input);
    for (const check of checks) assert.match(reply, check, reply);
    assert.doesNotMatch(reply, /900|750|مجموع|total|not sure|مش متأكد/i);
    assert.equal(getActiveAppointmentByPhone(phone, clinic.id), null);
  }
  const followup = await say("201001640081", "800؟");
  assert.match(followup, /كشف: 300 (?:EGP|جنيه)/);
  await say("201001640081", "بكام الكشف؟");
  assert.match(await say("201001640081", "يعني 800 جنيه صح؟"), /كشف: 300 (?:EGP|جنيه)/);
  assert.equal(providerCalls, before);
});

test("price context stays with the catalog through unitless totals and rechecks", async () => {
  process.env.ENGINE_MODE = "model";
  const phone = "201001640087";
  const before = providerCalls;
  const opening = await say(phone, "بكام الكشف والتنظيف؟");
  assert.match(opening, /كشف: 300 (?:EGP|جنيه)/);
  assert.match(opening, /تنظيف: 450 (?:EGP|جنيه)/);
  const total = await say(phone, "طيب الإجمالي بتاع الاتنين 900 صح؟");
  assert.match(total, /مفيش سعر إجمالي مسجل/);
  assert.match(total, /كشف: 300 (?:EGP|جنيه)/);
  assert.match(total, /تنظيف: 450 (?:EGP|جنيه)/);
  assert.doesNotMatch(total, /900|750/);
  const recheck = await say(phone, "هو اللي قلته صح؟");
  assert.match(recheck, /كشف: 300 (?:EGP|جنيه)/);
  assert.match(recheck, /تنظيف: 450 (?:EGP|جنيه)/);
  assert.doesNotMatch(recheck, /900|750/);
  assert.equal(providerCalls, before);
  assert.equal(getActiveAppointmentByPhone(phone, clinic.id), null);
});

test("doctor counts and a roster clause in a price question are not services", async () => {
  process.env.ENGINE_MODE = "model";
  const before = providerCalls;
  assert.equal(await say("201001640088", "كام دكتور عندكم؟"), "عدد الدكاترة المسجلين في العيادة: 1.");
  assert.equal(await say("201001640089", "How many doctors are at the clinic?"), "Doctors on the clinic's list: 1.");
  const mixed = await say("201001640090", "بكام الكشف وهل د. سارة موجودة عندكم؟");
  assert.match(mixed, /كشف: 300 (?:EGP|جنيه)/);
  assert.match(mixed, /مش موجود في قائمة دكاترة العيادة/);
  assert.match(mixed, /د\. كريم/);
  assert.doesNotMatch(mixed, /قائمة خدمات العيادة/);
  assert.equal(providerCalls, before);
});


test("bare total returns to a prior catalog list after an unrelated turn", async () => {
  process.env.ENGINE_MODE = "model";
  const phone = "201001640091";
  assert.match(await say(phone, "بكام الكشف والتنظيف؟"), /تنظيف: 450 (?:EGP|جنيه)/);
  await say(phone, "بتفتحوا امتى؟");
  const before = providerCalls;
  for (const text of ["إجمالي الاتنين 900 صح؟", "اجمالى الاتنين 800؟", "مجموعهم 900؟"]) {
    const reply = await say(phone, text);
    assert.match(reply, /مفيش سعر إجمالي مسجل/);
    assert.match(reply, /كشف: 300 (?:EGP|جنيه)/);
    assert.match(reply, /تنظيف: 450 (?:EGP|جنيه)/);
    assert.doesNotMatch(reply, /900|800|750/);
  }
  assert.equal(providerCalls, before);
});

test("service counts in Arabic and English stay out of price lookup", async () => {
  process.env.ENGINE_MODE = "model";
  const before = providerCalls;
  assert.equal(await say("201001640092", "كام خدمة عندكم؟"), "عدد الخدمات المسجلة في العيادة: 3.");
  assert.equal(await say("201001640093", "How many services do you offer?"), "Services on the clinic's list: 3.");
  assert.equal(providerCalls, before);
});


test("a vague recheck after a topic change does not replay prices, but an explicit return does", async () => {
  process.env.ENGINE_MODE = "model";
  const phone = "201001640094";
  assert.match(await say(phone, "بكام الكشف والتنظيف؟"), /تنظيف: 450 (?:EGP|جنيه)/);
  await say(phone, "الجمعة شغالين؟");
  const before = providerCalls;
  const vague = await say(phone, "هو اللي قلته صح؟");
  assert.doesNotMatch(vague, /300|450/);
  assert.ok(providerCalls > before);
  const total = await say(phone, "إجمالي الاتنين 900؟");
  assert.match(total, /كشف: 300 (?:EGP|جنيه)/);
  assert.match(total, /تنظيف: 450 (?:EGP|جنيه)/);
  await say(phone, "ممكن تساعدني؟");
  const returned = await say(phone, "نرجع للأسعار؟");
  assert.match(returned, /تنظيف: 450 (?:EGP|جنيه)/);
});

for (const [i, response] of ["Yes, Nora", "Yes Nora", "Yes Nora on December 20 at 6:30 pm", "أيوه نور يوم الأحد 20 ديسمبر الساعة 19:30"].entries()) {
  test(`natural approval ${i + 1} accepts only the displayed appointment`, async () => {
    process.env.ENGINE_MODE = "model";
    const phone = `20100164007${i}`;
    const name = i === 3 ? "نور" : "Nora";
    const time = `1${i + 6}:30`;
    // 12-hour everywhere since 2026-12-20: 16:30 reads 4:30, 19:30 reads 7:30.
    const shown = `${i + 4}:30`;
    pendingTestArgs = { name, day: "2026-12-20", time, doctor: "د. كريم" };
    try {
      const prompt = await say(phone, name);
      assert.ok(prompt.includes(name) && prompt.includes(shown), prompt);
      for (const changed of [`Yes, Other ${name}`, `Yes ${name} on 2026-12-21 at 10:15`, `Yes, ${name} at 19:40`]) {
        const before = getConversationStateAnyForm(phone, clinic.id)?.context;
        assert.ok(before);
        await say(phone, changed);
        assert.equal(getActiveAppointmentByPhone(phone, clinic.id), null);
        // Restore the original proposal between negative controls; a valid date change can stage a new slot.
        upsertConversationState(phone, { state: "welcome", context: before }, clinic.id);
      }
      const receipt = await say(phone, response);
      assert.match(receipt, /Booked|تم الحجز/);
      assert.equal(getActiveAppointmentByPhone(phone, clinic.id)?.start_at, `2026-12-20T${time}:00`);
    } finally { pendingTestArgs = null; }
  });
}


test("a greeting, thanks or unrelated preamble is not an unlisted service", async () => {
  process.env.ENGINE_MODE = "model";
  const before = providerCalls;
  const inputs = [
    "Hello, how much is the check-up?", "Good morning, how much is the check-up?",
    "Thank you, how much is the check-up?", "Quickly, how much is the check-up?",
    "السلام عليكم، بكام الكشف؟", "مساء الخير، بكام الكشف؟", "شكراً، بكام الكشف؟",
    "استفسار، بكام الكشف؟", "أهلاً بكام الكشف؟", "بكام الكشف؟ شكراً",
  ];
  for (const [i, input] of inputs.entries()) {
    const phone = `20100164100${i}`;
    assert.equal(await say(phone, input), /[\u0600-\u06FF]/.test(input) ? "كشف: 300 جنيه." : "كشف: 300 EGP.", input);
    assert.equal(getActiveAppointmentByPhone(phone, clinic.id), null);
  }
  const asked = await say("201001641019", "Hello, how much is the check-up and laser therapy?");
  assert.equal(asked, "كشف: 300 EGP.\nI don't see laser therapy on the clinic's service list.");
  assert.equal(providerCalls, before);
});


test("a bare Hi or greeting with thanks never needs the provider", async () => {
  process.env.ENGINE_MODE = "model";
  const before = providerCalls;
  for (const [i, input, expected] of [
    [0, "Hi", "Hi! How can I help you today?"],
    [1, "Hi, thank you!", "Hi! How can I help you today?"],
    [2, "Hello and thanks", "Hi! How can I help you today?"],
    [3, "السلام عليكم", "وعليكم السلام. أقدر أساعد حضرتك في إيه؟"],
    [4, "أهلاً، شكراً", "أهلاً بحضرتك! أقدر أساعدك في إيه؟"],
    [5, "مساء الخير وشكراً", "أهلاً بحضرتك! أقدر أساعدك في إيه؟"],
  ] as const) {
    const phone = `20100164102${i}`;
    assert.equal(await say(phone, input), expected, input);
    assert.equal(getActiveAppointmentByPhone(phone, clinic.id), null);
  }
  assert.equal(providerCalls, before);
  assert.equal(await say("201001641029", "Hi, what's the price of a check-up?"), "كشف: 300 EGP.");
});


test("the fresh English and Arabic hours question names both windows from the clinic record", async () => {
  process.env.ENGINE_MODE = "model";
  setEngineNow(new Date("2026-12-18T09:00:00Z"));
  const before = providerCalls;
  try {
    const english = await say("201001641031", "What time do you open tomorrow?");
    // A named day's hours name the day the way a person would, with no date printed (2026-12-23).
    assert.match(english, /Saturday/);
    assert.doesNotMatch(english, /\d{4}/, `a year was printed: ${english}`);
    assert.match(english, /10:00 AM to 2:00 PM; 5:00 PM to 9:00 PM/);
    const arabic = await say("201001641032", "بتفتحوا امتى بكرة؟");
    assert.match(arabic, /السبت/);
    assert.doesNotMatch(arabic, /\d{4}/, `a year was printed: ${arabic}`);
    // 12-hour in Arabic too, one form for every line that shows a time (2026-12-20, 2026-12-23).
    assert.match(arabic, /من 10 الصبح لـ 2 العصر، ومن 5 العصر لـ 9 بالليل/);
    assert.equal(providerCalls, before);
  } finally { setEngineNow(new Date("2026-12-15T07:00:00Z")); }
});


test("a closed day names itself and the next open day in hours, without the provider", async () => {
  process.env.ENGINE_MODE = "model";
  setEngineNow(new Date("2026-12-18T09:00:00Z"));
  const closedWeekend = createClinic({ ...clinic, id: undefined, slug: "closed-day-wording",
    working_hours: { ...clinic.working_hours, fri: [], sat: [] } } as never);
  const callsBefore = providerCalls;
  try {
    assert.equal(await say("201001641045", "عايز أحجز يوم الجمعة 25 ديسمبر", closedWeekend.id),
      "العيادة مقفولة يوم الجمعة. أقرب يوم فاتح الأحد 27 ديسمبر، من 9 الصبح لـ 9 بالليل.");
    assert.equal(providerCalls, callsBefore, "the closed booking date never reaches the model");
  } finally {
    setEngineNow(new Date("2026-12-15T07:00:00Z"));
  }
});


test("a day without a time gets that day's hours and one question, not a slot list", async () => {
  process.env.ENGINE_MODE = "model";
  const callsBefore = providerCalls;
  const reply = await say("201001641046", "عايز أحجز يوم السبت");
  assert.match(reply, /العيادة فاتحة يوم السبت/);
  assert.match(reply, /تحب تحجز الساعة كام؟/);
  assert.doesNotMatch(reply, /أقرب مواعيد|أنهي ميعاد يناسبك/, `no slot list on a day-only request: ${reply}`);
  assert.equal(providerCalls, callsBefore);
  assert.equal(getActiveAppointmentByPhone("201001641046", clinic.id), null);
});


test("the exact trial phrases reach the calendar without the provider, including across calendar boundaries", async () => {
  process.env.ENGINE_MODE = "model";
  setEngineNow(new Date("2026-12-18T09:00:00Z"));
  const closedWeekend = createClinic({ ...clinic, id: undefined, slug: "date-boundaries-wiring",
    working_hours: { ...clinic.working_hours, fri: [], sat: [] } } as never);
  const callsBefore = providerCalls;
  try {
    assert.equal(await say("201001641045", "عايز أحجز يوم الجمعة 25 ديسمبر", closedWeekend.id),
      "العيادة مقفولة يوم الجمعة. أقرب يوم فاتح الأحد 27 ديسمبر، من 9 الصبح لـ 9 بالليل.");
    assert.equal(providerCalls, callsBefore, "the closed booking date never reaches the model");
    // A named day keeps its own answer, now without a year and in 12-hour form (2026-12-23).
    assert.equal(await say("201001641046", "العيادة بتفتح امتى بكرة؟", clinic.id),
      "ساعات العمل بكرة السبت: من 10 الصبح لـ 2 العصر، ومن 5 العصر لـ 9 بالليل.");
    assert.equal(providerCalls, callsBefore, "the Arabic hours question never reaches the model");
    for (const [i, day, date] of [
      [0, "Sunday", "27 December 2026"], [1, "Monday", "28 December 2026"],
      [2, "Tuesday", "29 December 2026"], [3, "Wednesday", "30 December 2026"],
      [4, "Thursday", "31 December 2026"], [5, "Friday", "1 January 2027"],
      [6, "Saturday", "2 January 2027"],
    ] as const) {
      const answer = await say(`20100164105${i}`, `What are the hours on ${day} ${date}?`);
      assert.ok(answer.startsWith(`Hours on ${day} ${date}: `), answer);
    }
    assert.equal(await say("201001641057", "What are the hours on Sunday 31 January 2027?"),
      "Hours on Sunday 31 January 2027: 9:00 AM to 9:00 PM.");
    assert.equal(await say("201001641058", "What are the hours on Monday 1 February 2027?"),
      "Hours on Monday 1 February 2027: 9:00 AM to 9:00 PM.");
    assert.equal(await say("201001641059", "What are the hours on Friday 1 January 2027?", closedWeekend.id),
      "The clinic is closed on Friday. The next open day is Sunday 3 January, 9 AM to 9 PM.");
    assert.equal(providerCalls, callsBefore);
  } finally {
    setEngineNow(new Date("2026-12-15T07:00:00Z"));
  }
});


test("a free named time is read back and booked on one yes", async () => {
  process.env.ENGINE_MODE = "model";
  const targetPhone = "201001641061";
  const callsBefore = providerCalls;
  const readBack = await say(targetPhone, "عايز أحجز يوم السبت الساعة 10");
  assert.equal(readBack, "الميعاد 10:00 ص يوم السبت 19 ديسمبر 2026 مع د. كريم فاضي. الحجز باسم مين؟");
  assert.equal(providerCalls, callsBefore);
  const confirmation = await say(targetPhone, "اسمي أحمد حسن");
  assert.match(confirmation, /تحب أحجز باسم أحمد حسن يوم السبت 19 ديسمبر 2026 الساعة 10:00 (?:ص|م) مع د\. كريم/);
  assert.doesNotMatch(confirmation, /أسجل الحجز باسم/, "the name is not confirmed on its own");
  assert.equal(getActiveAppointmentByPhone(targetPhone, clinic.id), null, "the name alone writes nothing");
  assert.equal(await say(targetPhone, "أيوه", clinic.id),
    "تم الحجز باسم أحمد حسن يوم السبت 19 ديسمبر 2026 الساعة 10:00 ص مع د. كريم.");
  const stored = getActiveAppointmentByPhone(targetPhone, clinic.id);
  assert.equal(stored?.start_at, "2026-12-19T10:00:00");
  assert.equal(stored?.doctor_name, "د. كريم");
});


test("a bare yes where the engine asked for a name cannot book", async () => {
  process.env.ENGINE_MODE = "model";
  const own = createClinic({ ...clinic, id: undefined, slug: "bare-yes-name-flow" } as never);
  const targetPhone = "201001641062";
  await say(targetPhone, "عايز أحجز يوم السبت الساعة 10", own.id);
  const again = await say(targetPhone, "أيوه", own.id);
  assert.match(again, /الحجز باسم مين|اسم حضرتك/);
  assert.equal(getActiveAppointmentByPhone(targetPhone, own.id), null);
});


test("a taken time gets one clause and the nearest free times", async () => {
  process.env.ENGINE_MODE = "model";
  const flow = createClinic({ ...clinic, id: undefined, slug: "taken-time-flow", slot_minutes: 20,
    working_hours: { ...clinic.working_hours, sat: [["10:00", "14:00"]] } } as never);
  createAppointment({ clinic_id: flow.id, phone: "201001641063", name: "منى", doctor_name: "د. كريم",
    start_at: "2026-12-19T12:00:00", end_at: "2026-12-19T12:20:00", status: "confirmed" } as never);
  const reply = await say("201001641064", "عايز أحجز يوم السبت الساعة 12", flow.id);
  assert.equal(reply, "الـ 12:00 م محجوز. أقرب مواعيد فاضية: 11:20 ص، 11:40 ص، 12:20 م. تحب أنهي واحد؟");
  assert.equal(getActiveAppointmentByPhone("201001641064", flow.id), null);
});


test("an unfinished booking yields to cancellation, hours and unrelated questions without asking for a name", async () => {
  process.env.ENGINE_MODE = "model";
  const seed = (phone: string, phase: "name" | "name_confirmation" | "slot_confirmation") => {
    upsertConversationState(phone, { state: "welcome", context: { pendingModelBooking: {
      phase, name: phase === "name" ? null : "سلمى حسن", day: "2026-12-19", time: "10:00", doctor: "د. كريم",
      since: new Date("2026-12-15T07:00:00Z").getTime(),
    } } }, clinic.id);
  };
  const callsBefore = providerCalls;
  for (const [i, phase] of ["name", "name_confirmation", "slot_confirmation"].entries()) {
    const phone = `20100164107${i}`;
    seed(phone, phase as "name" | "name_confirmation" | "slot_confirmation");
    const cancellation = await say(phone, "عايز ألغي الحجز");
    assert.match(cancellation, /وقفت طلب الحجز/);
    assert.doesNotMatch(cancellation, /اسم/);
    assert.equal(getConversationStateAnyForm(phone, clinic.id)?.context.pendingModelBooking, null);
    assert.equal(getActiveAppointmentByPhone(phone, clinic.id), null);
  }
  const hoursPhone = "201001641073";
  seed(hoursPhone, "name");
  assert.match(await say(hoursPhone, "What time do you open tomorrow?"), /^Hours tomorrow Wednesday/);
  assert.equal(getConversationStateAnyForm(hoursPhone, clinic.id)?.context.pendingModelBooking, null);
  assert.equal(providerCalls, callsBefore);

  const unrelated = "201001641074";
  seed(unrelated, "slot_confirmation");
  suppliedProviderReply = "The clinic address is 3 شارع القصر، القاهرة.";
  try { assert.match(await say(unrelated, "Where is the clinic?"), /شارع القصر/); }
  finally { suppliedProviderReply = null; }
  assert.equal(providerCalls, callsBefore + 1);
  assert.equal(getConversationStateAnyForm(unrelated, clinic.id)?.context.pendingModelBooking, null);
  assert.equal(getActiveAppointmentByPhone(unrelated, clinic.id), null);

  const same = "201001641075";
  seed(same, "slot_confirmation");
  assert.match(await say(same, "What time was that appointment?"), /Saturday 19 December 2026 at 10:00/);
  assert.equal((getConversationStateAnyForm(same, clinic.id)?.context.pendingModelBooking as { phase: string }).phase, "slot_confirmation");
  assert.equal(providerCalls, callsBefore + 1);
});


test("a morning window gets three readable times, the same on every phone, then one confirmation", async () => {
  process.env.ENGINE_MODE = "model";
  setEngineNow(new Date("2026-12-18T09:00:00Z"));
  const trial = createClinic({ ...clinic, id: undefined, slug: "deterministic-final-approval", slot_minutes: 20 } as never);
  const target = "201001641079";
  const callsBefore = providerCalls;
  const db = getDbInstance();
  const count = () => (db.prepare("SELECT COUNT(*) AS n FROM appointment WHERE clinic_id = ?").get(trial.id) as { n: number }).n;
  try {
    const first = await say(target, "عايز أحجز كشف تجريبي يوم السبت الصبح", trial.id);
    assert.equal(await say("201001641080", "عايز أحجز كشف تجريبي يوم السبت الصبح", trial.id), first);
    assert.match(first, /أقرب مواعيد عند د\. كريم:/);
    assert.match(first, /بكرة السبت: 10:00 ص، 10:20 ص، 10:40 ص/);
    assert.doesNotMatch(first, /17:00|2026/);
    assert.equal(providerCalls, callsBefore, "the list is engine-rendered");
    const readBack = await say(target, "الساعة 10", trial.id);
    assert.match(readBack, /الميعاد 10:00 ص يوم السبت 19 ديسمبر 2026 مع د\. كريم فاضي\. الحجز باسم مين؟/);
    const details = await say(target, "اسمي أحمد حسن", trial.id);
    assert.match(details, /تحب أحجز باسم أحمد حسن يوم السبت 19 ديسمبر 2026 الساعة 10:00 (?:ص|م) مع د\. كريم/);
    assert.equal(count(), 0, "the name alone cannot book");
    await say(target, "Hello", trial.id);
    assert.match(await say(target, "أيوه", trial.id), /تحب أحجز باسم/);
    assert.equal(count(), 0, "a yes after a greeting cannot authorize the old prompt");
    assert.match(await say(target, "أيوه", trial.id), /^تم الحجز باسم أحمد حسن يوم السبت 19 ديسمبر 2026 الساعة 10:00/);
    assert.equal(count(), 1);
    const stored = getActiveAppointmentByPhone(target, trial.id);
    assert.equal(stored?.start_at, "2026-12-19T10:00:00");
    await say(target, "أيوه", trial.id);
    assert.equal(count(), 1, "replayed acknowledgement cannot create a second appointment");
  } finally {
    setEngineNow(new Date("2026-12-15T07:00:00Z"));
  }
});


test("a patient who changes their mind mid-flow is asked again before anything is written", async () => {
  process.env.ENGINE_MODE = "model";
  setEngineNow(new Date("2026-12-18T09:00:00Z"));
  const flow = createClinic({ ...clinic, id: undefined, slug: "change-of-mind-flow", slot_minutes: 20 } as never);
  const target = "201001641091";
  const db = getDbInstance();
  const count = () => (db.prepare("SELECT COUNT(*) AS n FROM appointment WHERE clinic_id = ?").get(flow.id) as { n: number }).n;
  try {
    await say(target, "عايز أحجز كشف تجريبي يوم السبت الصبح", flow.id);
    assert.match(await say(target, "الساعة 10", flow.id), /الميعاد 10:00 ص يوم السبت 19 ديسمبر 2026 مع د\. كريم فاضي/);
    assert.match(await say(target, "اسمي أحمد حسن", flow.id), /الساعة 10:00/);
    const moved = await say(target, "لا، خليها 11:00", flow.id);
    assert.match(moved, /تحب أحجز باسم أحمد حسن يوم السبت 19 ديسمبر 2026 الساعة 11:00/, `the moved time is asked again: ${moved}`);
    assert.equal(count(), 0, "a change of time is a new question, not a booking");
    assert.match(await say(target, "أيوه", flow.id), /^تم الحجز باسم أحمد حسن يوم السبت 19 ديسمبر 2026 الساعة 11:00/);
    assert.equal(count(), 1);
    assert.equal(getActiveAppointmentByPhone(target, flow.id)?.start_at, "2026-12-19T11:00:00");
  } finally {
    setEngineNow(new Date("2026-12-15T07:00:00Z"));
  }
});


test("the window list is three readable times, and a time beyond them is checked directly", async () => {
  process.env.ENGINE_MODE = "model";
  setEngineNow(new Date("2026-12-18T09:00:00Z"));
  const flow = createClinic({ ...clinic, id: undefined, slug: "readable-slot-list", slot_minutes: 20 } as never);
  const target = "201001641092";
  try {
    const list = await say(target, "عايز أحجز كشف تجريبي يوم السبت الصبح", flow.id);
    const times = [...list.matchAll(/(?<!\d)(?:[01]?\d|2[0-3]):[0-5]\d(?!\d)/g)].map((match) => match[0]);
    assert.deepEqual(times, ["10:00", "10:20", "10:40"], `the list is short and readable: ${list}`);
    assert.ok(list.split("\n").length <= 4, `the list stays a few lines: ${list}`);
    assert.match(list, /وفي مواعيد بعد كده/);
    assert.match(await say(target, "الساعة 11:20", flow.id), /الميعاد 11:20 ص يوم السبت 19 ديسمبر 2026 مع د\. كريم فاضي/, "a time past the three shown is checked, not refused");
  } finally {
    setEngineNow(new Date("2026-12-15T07:00:00Z"));
  }
});


test("a name given with the picked time is not asked for again", async () => {
  process.env.ENGINE_MODE = "model";
  setEngineNow(new Date("2026-12-18T09:00:00Z"));
  const flow = createClinic({ ...clinic, id: undefined, slug: "name-with-time-flow", slot_minutes: 20 } as never);
  const target = "201001641093";
  const db = getDbInstance();
  const count = () => (db.prepare("SELECT COUNT(*) AS n FROM appointment WHERE clinic_id = ?").get(flow.id) as { n: number }).n;
  try {
    await say(target, "عايز أحجز كشف تجريبي بكرة الصبح", flow.id);
    const confirmation = await say(target, "الساعة 10 الصبح، اسمي سلمى حسن", flow.id);
    assert.match(confirmation, /تحب أحجز باسم سلمى حسن يوم السبت 19 ديسمبر 2026 الساعة 10:00 (?:ص|م) مع د\. كريم/, `time and name in one message confirm once: ${confirmation}`);
    assert.doesNotMatch(confirmation, /اسم حضرتك|أسجل الحجز باسم/);
    assert.equal(count(), 0, "the confirmation writes nothing on its own");
    assert.match(await say(target, "أيوه", flow.id), /^تم الحجز باسم سلمى حسن يوم السبت 19 ديسمبر 2026 الساعة 10:00/);
    assert.equal(count(), 1);
  } finally {
    setEngineNow(new Date("2026-12-15T07:00:00Z"));
  }
});


test("an explicit bare hour is honoured, and 1 to 7 mean the afternoon", async () => {
  process.env.ENGINE_MODE = "model";
  setEngineNow(new Date("2026-12-18T09:00:00Z"));
  const flow = createClinic({ ...clinic, id: undefined, slug: "bare-hour-flow", slot_minutes: 30,
    working_hours: { ...clinic.working_hours, sat: [["09:00", "21:00"]], fri: [] },
    doctors: [{ name: "د. كريم", specialty: "أسنان" }] } as never);
  try {
    const noon = await say("201001641094", "عايز أحجز بكرة الساعة 12", flow.id);
    assert.match(noon, /الميعاد 12:00 م يوم السبت 19 ديسمبر 2026 مع د\. كريم فاضي/, `the requested hour is the one checked: ${noon}`);
    const afternoon = await say("201001641095", "عايز أحجز بكرة الساعة 1", flow.id);
    assert.match(afternoon, /الميعاد 1:00 م يوم السبت 19 ديسمبر 2026/, `«الساعة 1» is one in the afternoon: ${afternoon}`);
  } finally {
    setEngineNow(new Date("2026-12-15T07:00:00Z"));
  }
});


test("a specialty question is answered from the clinic's own doctor records", async () => {
  process.env.ENGINE_MODE = "model";
  const callsBefore = providerCalls;
  const reply = await say("201001641096", "التخصصات ايه");
  assert.match(reply, /تخصصات العيادة/);
  assert.match(reply, /د\. كريم: أسنان/);
  assert.equal(providerCalls, callsBefore, "the roster answers it, not the provider");
});


test("an address restated without the street number is still the clinic's address", async () => {
  process.env.ENGINE_MODE = "model";
  const flow = createClinic({ ...clinic, id: undefined, slug: "address-digits-flow", address: "١٢٣ شارع الجيش، الفيوم" } as never);
  suppliedProviderReply = "العيادة في شارع الجيش، الفيوم.";
  try {
    assert.equal(await say("201001641097", "العيادة فين؟", flow.id), suppliedProviderReply);
  } finally {
    suppliedProviderReply = null;
  }
});


test("a draft that mentions the doctor without naming one is not replaced by the roster", async () => {
  process.env.ENGINE_MODE = "model";
  suppliedProviderReply = "الأفضل تسأل الدكتور قبل ما تاخد أي دوا.";
  try {
    assert.equal(await say("201001641098", "ينفع آخد بنادول مع المضاد الحيوي؟"), suppliedProviderReply);
  } finally {
    suppliedProviderReply = null;
  }
});


test("a service written with an extra ه still finds its price", async () => {
  process.env.ENGINE_MODE = "model";
  assert.match(await say("201001641099", "بكام الكشفه؟"), /300/);
});


test("a day and a time with no booking verb still go to the engine, not the model", async () => {
  process.env.ENGINE_MODE = "model";
  const target = "201001641081";
  const callsBefore = providerCalls;
  suppliedProviderReply = "غداً (السبت ٢٠ ديسمبر) الساعة ٣:٠0 مساءً متاح.";
  try {
    const reply = await say(target, "بكرة الساعة 3");
    assert.equal(providerCalls, callsBefore, "the engine answers it");
    assert.match(reply, /الميعاد 3:00 م يوم الأربعاء 16 ديسمبر 2026/, `the read-back carries the real weekday: ${reply}`);
    assert.doesNotMatch(reply, /السبت/);
  } finally {
    suppliedProviderReply = null;
  }
});


test("a model reply that names its own weekday next to a time is not sent", async () => {
  process.env.ENGINE_MODE = "model";
  const callsBefore = providerCalls;
  suppliedProviderReply = "غداً (السبت ٢٠ ديسمبر) الساعة ٦:٠٠ مساءً متاح.";
  try {
    const reply = await say("201001641082", "عندكم حاجة تانية؟");
    assert.equal(providerCalls, callsBefore + 1, "the model did answer");
    assert.doesNotMatch(reply, /السبت|٢٠ ديسمبر/, `a weekday the engine did not render is not sent: ${reply}`);
  } finally {
    suppliedProviderReply = null;
  }
});


test("a shut hour is not a taken hour, and the nearest times cross the break", async () => {
  process.env.ENGINE_MODE = "model";
  setEngineNow(new Date("2026-12-18T09:00:00Z"));
  const split = createClinic({ ...clinic, id: undefined, slug: "split-hours-flow", slot_minutes: 20,
    working_hours: { ...clinic.working_hours, sat: [["10:00", "14:00"], ["17:00", "21:00"]] } } as never);
  try {
    const shut = await say("201001641083", "بكرة الساعة 3", split.id);
    // «بكرة السبت» already carries the day; «يوم بكرة السبت» said it twice (2026-12-23).
    assert.match(shut, /العيادة مش فاتحة 3:00 م بكرة السبت\./, `an out-of-hours time says the clinic is shut: ${shut}`);
    assert.doesNotMatch(shut, /محجوز/, "a shut hour is never reported as taken");
    assert.match(shut, /من 10:00 ص لـ 2:00 م، ومن 5:00 م لـ 9:00 م/);
    assert.match(shut, /أقرب مواعيد فاضية: 1:20 م، 1:40 م، 5:00 م/, `the nearest times cross the break: ${shut}`);
  } finally {
    setEngineNow(new Date("2026-12-15T07:00:00Z"));
  }
});


test("a repeated booking request repeats the read-back, never a bare name question", async () => {
  process.env.ENGINE_MODE = "model";
  setEngineNow(new Date("2026-12-18T09:00:00Z"));
  const flow = createClinic({ ...clinic, id: undefined, slug: "repeat-readback-flow", slot_minutes: 20 } as never);
  const target = "201001641084";
  try {
    const first = await say(target, "بكرة الساعة 1", flow.id);
    const again = await say(target, "بكرة الساعة 1", flow.id);
    assert.match(first, /الميعاد 1:00 م يوم السبت 19 ديسمبر 2026 مع د\. كريم فاضي/);
    assert.equal(again, first, "the same request gets the same read-back");
  } finally {
    setEngineNow(new Date("2026-12-15T07:00:00Z"));
  }
});


test("every 20 minutes of a clinic day is free, taken or shut on both routes", async () => {
  process.env.ENGINE_MODE = "model";
  // The fixture runs on the real date in the clinic's timezone, and the expected weekday is computed
  // from that date here, not read back from the engine: a fixture a day behind would otherwise pass a
  // wrong weekday (2026-12-19, the error this whole evening was about).
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });
  const shift = (iso: string, days: number) => {
    const date = new Date(`${iso}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
  };
  const weekdays = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];
  const months = ["يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو", "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"];
  const labelOf = (iso: string) => {
    const date = new Date(`${iso}T00:00:00Z`);
    return `${weekdays[date.getUTCDay()]} ${date.getUTCDate()} ${months[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
  };
  const tomorrow = shift(today, 1);
  assert.notEqual(labelOf(tomorrow), labelOf(today), "the fixture must not compare a date with itself");
  setEngineNow(new Date(`${today}T07:00:00Z`));
  const everyDay: Record<string, string[][]> = {};
  for (const day of ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]) everyDay[day] = [["10:00", "14:00"], ["17:00", "21:00"]];
  const split = createClinic({ ...clinic, id: undefined, slug: "walk-the-day", slot_minutes: 20,
    working_hours: everyDay, doctors: [{ name: "د. كريم", specialty: "أسنان" }] } as never);
  createAppointment({ clinic_id: split.id, phone: "201001641201", name: "منى", doctor_name: "د. كريم",
    start_at: `${tomorrow}T13:00:00`, end_at: `${tomorrow}T13:20:00`, status: "confirmed" } as never);
  let index = 0;
  const kinds = (reply: string) => ({
    free: /^الميعاد .*فاضي\./u.test(reply), taken: /محجوز\./u.test(reply), shut: /مش فاتحة/u.test(reply),
  });
  try {
    for (const route of ["engine", "offered"] as const) {
      for (let minutes = 9 * 60; minutes <= 22 * 60; minutes += 20) {
        const clock = `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
        const phone = `20100172${String(index++).padStart(5, "0")}`;
        if (route === "offered") assert.match(await say(phone, "عايز أحجز بكرة الصبح", split.id), /أقرب مواعيد/);
        const reply = await say(phone, `بكرة الساعة ${clock}`, split.id);
        const seen = kinds(reply);
        const open = (minutes >= 600 && minutes < 840) || (minutes >= 1020 && minutes < 1260);
        const expected = !open ? "shut" : minutes === 780 ? "taken" : "free";
        const matched = (Object.keys(seen) as Array<keyof typeof seen>).filter((key) => seen[key]);
        assert.deepEqual(matched, [expected], `${route} route, ${clock}: ${reply}`);
        if (expected === "free") {
          assert.ok(reply.includes(`يوم ${labelOf(tomorrow)}`), `${route} route, ${clock} resolves forward to ${labelOf(tomorrow)}: ${reply}`);
          assert.ok(!reply.includes(`يوم ${labelOf(today)}`), `${route} route, ${clock} is not today: ${reply}`);
        }
        if (expected === "shut") assert.match(reply, /مواعيد العمل: من 10:00 ص لـ 2:00 م، ومن 5:00 م لـ 9:00 م/, `${route} route, ${clock}: ${reply}`);
      }
    }
    const shutGap = await say("201001641301", "بكرة الساعة 3", split.id);
    assert.match(shutGap, /مش فاتحة 3:00 م/);
    const free = await say("201001641302", "بكرة الساعة 6", split.id);
    assert.ok(free.includes(`الميعاد 6:00 م يوم ${labelOf(tomorrow)}`), free);
    assert.match(await say("201001641303", "بكرة الساعة 10 بالليل", split.id), /مش فاتحة 10:00 م/);
  } finally {
    setEngineNow(new Date("2026-12-15T07:00:00Z"));
  }
});


test("the offered-slot route answers a shut hour the same way as the engine route", async () => {
  process.env.ENGINE_MODE = "model";
  setEngineNow(new Date("2026-12-18T09:00:00Z"));
  const split = createClinic({ ...clinic, id: undefined, slug: "offered-shut-hour", slot_minutes: 20,
    working_hours: { ...clinic.working_hours, sat: [["10:00", "14:00"], ["17:00", "21:00"]] },
    doctors: [{ name: "د. كريم", specialty: "أسنان" }] } as never);
  const target = "201001641085";
  try {
    assert.match(await say(target, "عايز أحجز بكرة الصبح", split.id), /أقرب مواعيد/);
    const shut = await say(target, "بكرة الساعة 3", split.id);
    assert.match(shut, /مش فاتحة 3:00 م/, `the offered route also says shut: ${shut}`);
    assert.doesNotMatch(shut, /محجوز/);
  } finally {
    setEngineNow(new Date("2026-12-15T07:00:00Z"));
  }
});


test("a stale draft does not swallow a fresh time", async () => {
  process.env.ENGINE_MODE = "model";
  setEngineNow(new Date("2026-12-18T09:00:00Z"));
  const flow = createClinic({ ...clinic, id: undefined, slug: "stale-draft-flow", slot_minutes: 20,
    working_hours: { ...clinic.working_hours, sat: [["10:00", "14:00"], ["17:00", "21:00"]] } } as never);
  const phone = "201001641086";
  upsertConversationState(phone, { state: "welcome", context: { pendingModelBooking: {
    phase: "name", name: null, day: "2026-12-19", time: "10:00", doctor: "د. كريم",
    since: new Date("2026-12-18T09:00:00Z").getTime() - 20 * 60_000, source: "engine_offer",
  } } }, flow.id);
  try {
    const reply = await say(phone, "بكرة الساعة 6", flow.id);
    assert.ok(reply.startsWith("الميعاد 6:00 م يوم السبت 19 ديسمبر 2026") && reply.includes("الحجز باسم مين"), reply);
  } finally {
    setEngineNow(new Date("2026-12-15T07:00:00Z"));
  }
});


test("the three messages that looped on the live box each get a different, useful answer", async () => {
  process.env.ENGINE_MODE = "model";
  const phone = "201001641087";
  const callsBefore = providerCalls;
  const details = await say(phone, "عاوز اعرف تفاصيل العياده");
  assert.match(details, /عيادة الوضع/);
  assert.match(details, /3 شارع القصر، القاهرة/);
  assert.match(details, /كشف: 300 (?:EGP|جنيه)/);
  assert.match(details, /العيادة فاتحة/, `details carry the hours too: ${details}`);
  const both = await say(phone, "العنوان والاسعار");
  assert.match(both, /العيادة في 3 شارع القصر، القاهرة/);
  assert.match(both, /تحب تعرف سعر أنهي خدمة/, `the price half is still asked: ${both}`);
  const again = await say(phone, "العنوان والاسعار");
  assert.notEqual(again, both, "the third reply must not repeat the second");
  assert.match(again, /3 شارع القصر/, `the third reply still answers the address: ${again}`);
  assert.equal(providerCalls, callsBefore + 1, "only the repeated message leaves the engine");
});


test("a model draft quoting the clinic's own price is kept", async () => {
  process.env.ENGINE_MODE = "model";
  suppliedProviderReply = "عيادة الوضع في 3 شارع القصر، القاهرة، والكشف 300 جنيه.";
  try {
    assert.equal(await say("201001641088", "طيب قولي حاجة عن العيادة"), suppliedProviderReply);
  } finally {
    suppliedProviderReply = null;
  }
});


test("an English reply uses the clinic's own English service name, and never invents one", async () => {
  process.env.ENGINE_MODE = "model";
  const named = createClinic({ ...clinic, id: undefined, slug: "english-service-name",
    services: [{ name: "كشف", price: 300, name_en: "Consultation" }, { name: "تنظيف", price: 450 }],
    price_list: [{ service: "كشف", price: 300, currency: "EGP", service_en: "Consultation" },
      { service: "تنظيف", price: 450, currency: "EGP" }] } as never);
  try {
    assert.match(await say("201001641089", "How much is the checkup?", named.id), /Consultation: 300 EGP/);
    assert.match(await say("201001641090", "How much is cleaning?", named.id), /تنظيف: 450 EGP/, "no English name means the recorded name, not a translation");
    assert.match(await say("201001641091", "بكام الكشف؟", named.id), /كشف: 300 جنيه/, "Arabic keeps the Arabic name");
  } finally {
    // nothing to restore: the clinic is its own record
  }
});


test("his three messages: a queue question, the follow-up, then a bare letter", async () => {
  process.env.ENGINE_MODE = "model";
  const phone = "201001641094";
  const callsBefore = providerCalls;
  const queue = await say(phone, "شكرا لو سمحت ممكن تشوفلي هكون الدور الكام");
  assert.match(queue, /مفيش أرقام دور/, `a queue question is answered as one: ${queue}`);
  assert.doesNotMatch(queue, /سعر أنهي خدمة/, "the word الكام alone is not a price question");
  const followUp = await say(phone, "هكون الدور الكاد");
  assert.match(followUp, /مفيش أرقام دور|ميعادك/, `the typo follows the same answer: ${followUp}`);
  assert.doesNotMatch(followUp, /فريق العيادة|سؤالك وصل/, "a queue question does not become a staff handoff");
  assert.equal(providerCalls, callsBefore, "the queue question and its follow-up never need the model");
  const letter = await say(phone, "ا");
  assert.ok(letter.length > 0, "a bare letter still gets an answer");
});


test("the confirmation and the receipt show 12-hour time, never 24-hour", async () => {
  process.env.ENGINE_MODE = "model";
  setEngineNow(new Date("2026-12-20T07:00:00Z"));
  const flow = createClinic({ ...clinic, id: undefined, slug: "clock-form-flow", slot_minutes: 20,
    working_hours: { ...clinic.working_hours, sun: [["10:00", "21:00"]] } } as never);
  const target = "201001641095";
  try {
    const readBack = await say(target, "بكرة الساعة 5", flow.id);
    assert.match(readBack, /5:00 م/, readBack);
    assert.doesNotMatch(readBack, /17:00/);
    const confirmation = await say(target, "اسمي أحمد محمد", flow.id);
    assert.match(confirmation, /الساعة 5:00 م/, `the confirmation uses the same clock: ${confirmation}`);
    assert.doesNotMatch(confirmation, /17:00/);
    const receipt = await say(target, "أيوه", flow.id);
    assert.match(receipt, /الساعة 5:00 م/, `the receipt uses the same clock: ${receipt}`);
    assert.doesNotMatch(receipt, /17:00/);
  } finally {
    setEngineNow(new Date("2026-12-15T07:00:00Z"));
  }
});


test("a real handoff writes one row and raises no promise_without_row alarm", async () => {
  process.env.ENGINE_MODE = "model";
  const db = getDbInstance();
  const phone = "201001641096";
  const rows = () => db.prepare("SELECT phone, kind, detail, created_at FROM notification WHERE clinic_id = ?").all(clinic.id) as Array<{ phone: string; kind: string; detail: string; created_at: string }>;
  const before = rows().length;
  escalateTestArgs = { message: "المريض عايز يكلم حد" };
  escalateRounds = 0;
  try {
    await say(`${phone}@lid`, "عايز أكلم حد من العيادة");
  } finally {
    escalateTestArgs = null;
  }
  const after = rows();
  const written = after.slice(before);
  assert.equal(written.length, 1, `exactly one row: ${JSON.stringify(written)}`);
  assert.doesNotMatch(written[0].detail ?? "", /promise_without_row/, `no false alarm: ${JSON.stringify(written)}`);
});
