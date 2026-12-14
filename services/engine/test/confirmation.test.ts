import { test } from "node:test";
import assert from "node:assert/strict";
import { ensureConfirmationDetails, priceFor } from "../src/confirmation.js";
import type { Appointment } from "../src/db/appointment.js";
import type { Clinic } from "../src/db/clinic.js";

const clinic = {
  id: 1,
  name: "عيادة تجريبية",
  name_en: "Demo Clinic",
  address: "شارع تجريبي 1",
  address_en: "1 Test Street, Cairo",
  phone: "+201000000000",
  working_hours: {},
  slot_minutes: 20,
  tz: "Africa/Cairo",
  reminder_leads: [86400],
  services: [{ name: "كشف أسنان" }],
  doctors: [{ name: "د. منى عبد الرحمن", specialty: "أسنان" }],
  price_list: [{ service: "كشف أسنان", price: 300, currency: "EGP" }],
} as unknown as Clinic;

const appt = {
  id: "a1",
  clinic_id: 1,
  customer_id: null,
  phone: "01000000000",
  name: "محمد",
  reason: "كشف أسنان",
  doctor_name: "د. منى عبد الرحمن",
  start_at: "2026-12-09T09:20:00",
  end_at: "2026-12-09T09:40:00",
  status: "confirmed",
  source: "whatsapp",
  created_at: "2026-12-08T20:00:00Z",
  updated_at: "2026-12-08T20:00:00Z",
} as Appointment;

test("price comes from the clinic price list, matched by service or by the doctor's specialty", () => {
  assert.deepEqual(priceFor(appt, clinic), { amount: 300, currency: "EGP" });
  const bySpecialty = { ...appt, reason: null } as Appointment;
  assert.deepEqual(priceFor(bySpecialty, clinic), { amount: 300, currency: "EGP" });
});

test("price is omitted rather than guessed when the list cannot settle it", () => {
  const twoPrices = {
    ...clinic,
    price_list: [
      { service: "كشف أسنان", price: 300 },
      { service: "كشف باطنة", price: 400 },
    ],
  } as unknown as Clinic;
  const unknown = { ...appt, reason: "استشارة", doctor_name: "د. مجهول" } as Appointment;
  assert.equal(priceFor(unknown, twoPrices), null);
});

test("a thin English confirmation gets doctor, time, fee and address appended", () => {
  const out = ensureConfirmationDetails("Your appointment is booked, Mohamed.", appt, clinic, "en");
  assert.ok(out.includes("Dr. "), "doctor named");
  assert.ok(out.includes("9:20 AM"), "time named");
  assert.ok(out.includes("300 EGP"), "fee named");
  assert.ok(out.includes("1 Test Street"), "address named");
});

test("a complete confirmation is left untouched (no duplicated bullets)", () => {
  const full =
    "تم حجز موعدك يا أستاذ محمد.\n• مع: د. منى عبد الرحمن\n• الموعد: 9:20 صباحاً (الأربعاء 9 ديسمبر)\n• السعر: 300 جنيه\n• العنوان: شارع تجريبي 1";
  assert.equal(ensureConfirmationDetails(full, appt, clinic, "ar"), full);
});

test("Arabic block uses جنيه and the clinic's Arabic address", () => {
  const out = ensureConfirmationDetails("تم الحجز.", appt, clinic, "ar");
  assert.ok(out.includes("300 جنيه"), "Arabic price wording");
  assert.ok(out.includes("شارع تجريبي 1"), "Arabic address");
  assert.ok(!out.includes("EGP"), "no EGP inside an Arabic confirmation");
});

test("an address written with the other numeral form is not repeated (Arabic-Indic vs Latin digits)", () => {
  const arabicDigitsClinic = { ...clinic, address: "١٢ شارع الجيش، وسط البلد، القاهرة" } as Clinic;
  const latinInReply =
    "تم حجز موعدك يا أستاذ محمد.\n• مع: د. منى عبد الرحمن\n• الموعد: 9:20 صباحاً (الأربعاء 9 ديسمبر)\n• السعر: 300 جنيه\n• العنوان: 12 شارع الجيش، وسط البلد، القاهرة";
  assert.equal(
    ensureConfirmationDetails(latinInReply, appt, arabicDigitsClinic, "ar"),
    latinInReply,
    "the model already gave the address; it must not be appended a second time",
  );

  const latinClinic = { ...clinic, address: "12 شارع الجيش، وسط البلد، القاهرة" } as Clinic;
  const arabicInReply = latinInReply.replace("12 شارع", "١٢ شارع");
  assert.equal(ensureConfirmationDetails(arabicInReply, appt, latinClinic, "ar"), arabicInReply);
});
