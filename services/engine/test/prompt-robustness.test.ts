/**
 * Prompt rendering robustness (2026-12-09).
 *
 * Found by the tone audit: a price list shaped `{name, price}` instead of `{service, price}`
 * threw inside the English prompt and took the whole engine process down on the first
 * English message. A malformed clinic row must degrade to a minimal prompt, never a crash.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { buildRequestBody, buildSystemPrompt, toEnglishClinicName, toEnglishDoctor } from "../src/llm.js";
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

test("a price list with `name` instead of `service` does not throw (the audit crash)", () => {
  const clinic = clinicWith({
    price_list: [{ name: "كشف أسنان", price: 400 } as any],
    services: [{ name: "كشف أسنان", price: 400 } as any],
  });
  assert.doesNotThrow(() => buildSystemPrompt(clinic, [], "", "en"));
  assert.doesNotThrow(() => buildSystemPrompt(clinic, [], "", "ar"));
  const body = buildRequestBody([{ role: "user", content: "hello" }], clinic, [], "", "en");
  assert.ok(body.messages[0].content.includes("Al Noor") || body.messages[0].content.length > 20);
});

test("entries with no name at all are skipped, not printed as undefined", () => {
  const clinic = clinicWith({
    price_list: [{ price: 400 } as any],
    services: [{ price: 100 } as any],
  });
  const prompt = buildSystemPrompt(clinic, [], "", "en");
  assert.ok(!prompt.includes("undefined"), "the prompt leaked the word undefined");
});

test("a clinic with nothing filled in still produces a prompt", () => {
  const clinic = clinicWith({ doctors: [], services: [], price_list: [], working_hours: {} });
  const prompt = buildSystemPrompt(clinic, [], "", "ar");
  assert.ok(prompt.length > 50);
});


test("translates the specialties a clinic actually uses", () => {
  assert.equal(toEnglishDoctor("د. كريم فؤاد", "تقويم أسنان"), "Dr. كريم فؤاد (Orthodontics)");
  assert.equal(toEnglishDoctor("د. منى عبد الرحمن", "أسنان"), "Dr. منى عبد الرحمن (Dentistry)");
});
test("never leaves an Arabic specialty inside an English sentence", () => {
  assert.equal(toEnglishDoctor("د. سامي", "تخصص غريب"), "Dr. سامي");
});
test("uses an English clinic name, or the clinic, never Arabic script", () => {
  assert.equal(toEnglishClinicName("عيادة النور للأسنان", null), "the clinic");
  assert.equal(toEnglishClinicName("عيادة النور للأسنان", { name_en: "Al Nour Dental" } as never), "Al Nour Dental");
  assert.equal(toEnglishClinicName("Smile Care", null), "Smile Care");
});

