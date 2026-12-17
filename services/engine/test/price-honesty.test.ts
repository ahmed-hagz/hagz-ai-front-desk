/**
 * Price and service facts, both languages (2026-12-09, pass 2).
 *
 * Found while rotating bug classes 2 and 5 (portal/engine shape drift, money honesty):
 *  - a price left blank saves as 0, and the prompt and the clinic's own price FAQ then told
 *    every patient the visit costs nothing;
 *  - a missing price rendered "undefined EGP" in Arabic;
 *  - a price row keyed `name` instead of `service` rendered "undefined: 300" in Arabic;
 *  - services stored as plain strings rendered as "، " in Arabic (empty);
 *  - one null row in price_list made renderClinicFacts throw, and the engine fell back to a
 *    prompt with no clinic facts at all (no hours, no prices, no doctors).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { buildSystemPrompt, renderClinicFacts } from "../src/llm.js";
import type { Clinic } from "../src/db/clinic.js";

function clinicWith(patch: Partial<Clinic>): Clinic {
  return {
    id: 1,
    name: "عيادة النور",
    name_en: "Al Noor Clinic",
    address: "١٢ شارع الجيش",
    address_en: "12 El Geish Street",
    phone: "+20227355555",
    slug: "alnoor",
    status: "active",
    plan: null,
    working_hours: { sat: [["09:00", "14:00"]] },
    slot_minutes: 30,
    tz: "Africa/Cairo",
    reminder_leads: [86400],
    services: [],
    doctors: [],
    price_list: [],
    holidays: [],
    breaks: [],
    min_lead_minutes: 0,
    booking_horizon_days: 0,
    ...patch,
  } as Clinic;
}

test("a blank price (saved as 0) is never quoted as free, in either language", () => {
  const clinic = clinicWith({ price_list: [{ service: "كشف أسنان", price: 0, currency: "EGP" } as any] });
  const ar = renderClinicFacts(clinic, "ar");
  const en = renderClinicFacts(clinic, "en");
  assert.ok(ar.includes("السعر مش محدد"), "Arabic facts should say the price is not set");
  const priceLine = ar.split("\n").find((l) => l.startsWith("الأسعار:")) ?? "";
  assert.ok(!/٠|0/.test(priceLine), `Arabic price line quoted a zero price: ${priceLine}`);
  assert.ok(en.includes("price not set"), "English facts should say the price is not set");
  assert.ok(!/:\s*0\s*EGP/.test(en), "English facts quoted a zero price");
  // And the model is told what to do with it.
  assert.ok(ar.includes("ممنوع تقول إن الخدمة مجانية"), "Arabic rule about free services missing");
  assert.ok(en.includes("never say a service is free"), "English rule about free services missing");
});

test("a missing price never renders the word undefined", () => {
  const clinic = clinicWith({ price_list: [{ service: "كشف أسنان" } as any] });
  for (const lang of ["ar", "en"] as const) {
    const prompt = renderClinicFacts(clinic, lang);
    assert.ok(!prompt.includes("undefined"), `${lang} prompt leaked undefined`);
    assert.ok(!prompt.includes("NaN"), `${lang} prompt leaked NaN`);
  }
});

test("a price row keyed `name` is rendered with its real label in Arabic", () => {
  const clinic = clinicWith({ price_list: [{ name: "كشف أسنان", price: 300 } as any] });
  const ar = renderClinicFacts(clinic, "ar");
  assert.ok(ar.includes("كشف أسنان: ٣٠٠ جنيه"), `Arabic facts lost the label: ${ar.split("\n").find((l) => l.includes("الأسعار"))}`);
  assert.ok(!ar.includes("undefined"));
});

test("services stored as plain strings still reach the prompt", () => {
  const clinic = clinicWith({ services: ["كشف أسنان", "تنظيف"] as any });
  assert.ok(renderClinicFacts(clinic, "ar").includes("الخدمات: كشف أسنان، تنظيف"));
  // The English facts carry the English service name now that dental services are mapped
  // (2026-12-13); the point of the test is that a plain-string service reaches the prompt at all.
  assert.ok(renderClinicFacts(clinic, "en").includes("Services: Dental checkup"));
});

test("one null price row cannot blank the whole facts block", () => {
  const clinic = clinicWith({
    price_list: [null, { service: "كشف", price: 100 }] as any,
    doctors: [null, { name: "د. منى", specialty: "أسنان" }] as any,
    holidays: [null, { date: "2026-12-25", reason: "عيد" }] as any,
    breaks: [null, { start: "13:00", end: "14:00" }] as any,
  });
  assert.doesNotThrow(() => renderClinicFacts(clinic, "ar"));
  assert.doesNotThrow(() => renderClinicFacts(clinic, "en"));
  const ar = renderClinicFacts(clinic, "ar");
  assert.ok(ar.includes("كشف: ١٠٠ جنيه"), "the valid price row should survive");
  assert.ok(ar.includes("د. منى"), "the valid doctor should survive");
  assert.ok(ar.includes("2026-12-25"), "the valid holiday should survive");
  const prompt = buildSystemPrompt(clinic, [], "", "ar");
  assert.ok(prompt.includes("بيانات العيادة"), "the facts block must still be in the prompt");
});

test("a clinic with no prices at all says so instead of leaving a dangling label", () => {
  const clinic = clinicWith({ price_list: [] });
  assert.ok(renderClinicFacts(clinic, "ar").includes("مفيش أسعار مسجلة"));
  assert.ok(renderClinicFacts(clinic, "en").includes("Prices: none on file"));
});

test("a non-EGP currency is quoted in its own currency", () => {
  const clinic = clinicWith({ price_list: [{ service: "Consultation", price: 20, currency: "USD" } as any] });
  assert.ok(renderClinicFacts(clinic, "en").includes("Consultation: 20 USD"));
  assert.ok(renderClinicFacts(clinic, "ar").includes("٢٠ دولار"));
});
