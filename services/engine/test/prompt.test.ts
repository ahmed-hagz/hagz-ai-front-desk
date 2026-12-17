/**
 * US1 clinic-facts injection (plan Step 4) — the LLM system prompt must carry the clinic's
 * real identity when one is available and stay the generic contract otherwise, so the bot
 * never hallucinates address/phone/hours/prices/services. Pure — runs on the Windows box.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { buildSystemPrompt, renderClinicFacts, buildRequestBody } from "../src/llm.js";
import type { Clinic } from "../src/db/clinic.js";

const CLINIC: Clinic = {
  id: 1,
  name: "عيادة النور للتخصصات الطبية",
  address: "٢٤ شارع التحرير، الدقي، الجيزة",
  phone: "+201001234567",
  slot_minutes: 20,
  tz: "Africa/Cairo",
  reminder_leads: [153600, 7200],
  working_hours: {
    sun: [
      ["10:00", "14:00"],
      ["17:00", "21:00"],
    ],
    mon: [["10:00", "14:00"]],
    // tue + the rest: absent → must render as "مغلق"
  },
  services: [{ name: "كشف عام", description: "فحص عام" }],
  doctors: [{ name: "د. أحمد النور", specialty: "باطنة عامة" }],
  price_list: [{ service: "كشف عام", price: 450, currency: "EGP" }],
};

test("no clinic → the system prompt stays the generic contract (no facts)", () => {
  const prompt = buildSystemPrompt();
  assert.ok(prompt.includes("ارجع كائن JSON واحد"), "JSON contract always present");
  assert.ok(!prompt.includes("عيادة النور"), "no clinic name leaks in without a clinic");
  assert.ok(!prompt.includes("===="), "no facts block without a clinic");
});

test("renderClinicFacts(null) is empty", () => {
  assert.equal(renderClinicFacts(null), "");
});

test("with a clinic → real facts are injected into the system prompt", () => {
  const prompt = buildSystemPrompt(CLINIC);
  assert.ok(prompt.includes("ارجع كائن JSON واحد"), "JSON contract still present");
  assert.ok(prompt.includes("عيادة النور للتخصصات الطبية"), "name injected");
  assert.ok(prompt.includes("٢٤ شارع التحرير، الدقي، الجيزة"), "address injected");
  assert.ok(prompt.includes("+201001234567"), "phone injected");
  assert.ok(prompt.includes("الأسعار: كشف عام: ٤٥٠ جنيه"), "prices injected with Arabic-Indic digits and the currency word");
  assert.ok(prompt.includes("الأطباء: د. أحمد النور (باطنة عامة)"), "doctors injected");
  assert.ok(prompt.includes("الخدمات: كشف عام"), "services injected");
  assert.ok(prompt.includes("ممنوع توعد بمتابعة"), "no-promise rule injected instead of the old \"هسأل وأرد عليك\" line");
  assert.ok(!prompt.includes("قول: «هسأل"), "the bot is never instructed to promise a follow-up");
});

test("per-day hours render in Arabic, absent days as مغلق", () => {
  const prompt = buildSystemPrompt(CLINIC);
  assert.ok(prompt.includes("الأحد: من ١٠:٠٠ إلى ١٤:٠٠ و من ١٧:٠٠ إلى ٢١:٠٠"), "split shift rendered");
  assert.ok(prompt.includes("الاثنين: من ١٠:٠٠ إلى ١٤:٠٠"), "single shift rendered");
  assert.ok(prompt.includes("الثلاثاء: مغلق"), "absent day renders as closed");
});

test("buildRequestBody injects facts with a clinic, absent without", () => {
  const withClinic = buildRequestBody([{ role: "user", content: "السلام عليكم" }], CLINIC);
  const system = withClinic.messages.find((m) => m.role === "system")!;
  assert.ok(system.content.includes("عيادة النور للتخصصات الطبية"), "facts in body with clinic");
  assert.equal(withClinic.stream, false, "stream pin survives injection");

  const without = buildRequestBody([{ role: "user", content: "السلام عليكم" }]);
  const systemWithout = without.messages.find((m) => m.role === "system")!;
  assert.ok(!systemWithout.content.includes("عيادة النور"), "no facts without a clinic");
});

test("today's real free slots are injected and the LLM must pick one verbatim", () => {
  // Live regression (2026-08-11): with only the clinic facts in the prompt, gpt-4o-mini
  // proposed a hallucinated slot — "2023-10-02T11:00→12:00" — which the FR-003 gate
  // (20-min template) correctly rejected, leaving the flow stuck at choosing_slot while
  // the reply text claimed "هحجز لك". The LLM needs the day's ACTUAL free slots.
  const slots = [
    { start_at: "2026-08-11T10:00:00", end_at: "2026-08-11T10:20:00" },
    { start_at: "2026-08-11T10:20:00", end_at: "2026-08-11T10:40:00" },
    { start_at: "2026-08-11T11:00:00", end_at: "2026-08-11T11:20:00" },
  ];
  const prompt = buildSystemPrompt(CLINIC, slots);
  assert.ok(prompt.includes("المواعيد المتاحة"), "slots block present");
  assert.ok(prompt.includes("2026-08-11T10:00:00"), "slot start verbatim in prompt");
  assert.ok(prompt.includes("2026-08-11T11:20:00"), "slot end verbatim in prompt");
  // The LLM must NOT invent a time — it copies one of the listed slots exactly.
  assert.ok(/مطابق|بالضبط|حرفي|اختر.*من/.test(prompt), "verbatim-pick rule present");
});

test("no free slots today renders as such — the LLM must not invent a time", () => {
  const prompt = buildSystemPrompt(CLINIC, []);
  assert.ok(prompt.includes("لا توجد مواعيد"), "empty-grid message present");
  assert.ok(/لا توجد|غير متاح|مفيش/.test(prompt), "no-slot guidance present");
});

test("no slots argument (null/undefined) stays the facts-only prompt", () => {
  const withFacts = buildSystemPrompt(CLINIC);
  assert.ok(!withFacts.includes("المواعيد المتاحة"), "no slots block without slots passed");
  const body = buildRequestBody([{ role: "user", content: "السلام عليكم" }], CLINIC);
  const system = body.messages.find((m) => m.role === "system")!;
  assert.ok(!system.content.includes("المواعيد المتاحة"), "body without slots stays facts-only");
});

/**
 * Regression (2026-12-11, live WhatsApp run): the bot answered "عامل ايه" with the Salam
 * formula and re-greeted inside the same conversation, because the greeting rules were
 * unconditional. The Salam reply is now bound to the patient's CURRENT message, and the
 * greeting may happen only once per conversation.
 */
test("Salam reply only when the patient's current message says السلام عليكم, and only once", () => {
  const prompt = buildSystemPrompt(CLINIC);
  assert.ok(
    prompt.includes(
      "«وعليكم السلام» ممنوعة في أي رد إلا لو رسالة المريض الحالية نفسها فيها «السلام عليكم»",
    ),
    "Salam reply is conditioned on the patient's current message",
  );
  assert.ok(
    prompt.includes("التحية مرة واحدة في المحادثة"),
    "greeting happens once per conversation",
  );
  assert.ok(
    prompt.includes("«عامل ايه»"),
    "casual how-are-you messages are named and excluded from the Salam formula",
  );
});
