import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
  t,
  loadLocale,
  getLocale,
  interpolate,
  detectLanguage,
  formatDate,
  formatTime,
  formatCurrency,
  setGlobalLanguage,
  getGlobalLanguage,
  DEFAULT_LANGUAGE,
} from "../src/i18n/index.js";

const require = createRequire(import.meta.url);
const arJson = require("../src/i18n/locales/ar.json");
const enJson = require("../src/i18n/locales/en.json");

/**
 * Recursively extract all dotted leaf key paths from a nested object.
 */
function getAllKeyPaths(obj: Record<string, any>, prefix = ""): string[] {
  const paths: string[] = [];
  for (const [key, value] of Object.entries(obj)) {
    const fullPath = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      paths.push(...getAllKeyPaths(value, fullPath));
    } else {
      paths.push(fullPath);
    }
  }
  return paths.sort();
}

test("100% key parity between ar.json and en.json", () => {
  const arPaths = getAllKeyPaths(arJson);
  const enPaths = getAllKeyPaths(enJson);

  const missingInEn = arPaths.filter((p) => !enPaths.includes(p));
  const missingInAr = enPaths.filter((p) => !arPaths.includes(p));

  assert.deepEqual(
    missingInEn,
    [],
    `Keys present in ar.json but missing in en.json: ${missingInEn.join(", ")}`
  );

  assert.deepEqual(
    missingInAr,
    [],
    `Keys present in en.json but missing in ar.json: ${missingInAr.join(", ")}`
  );

  assert.equal(arPaths.length, enPaths.length);
  assert.ok(arPaths.length > 20, "Should have a comprehensive set of keys");
});

test("t() resolves nested keys correctly in both languages", () => {
  assert.equal(t("portal.login.title", undefined, "ar"), "تسجيل الدخول");
  assert.equal(t("portal.login.title", undefined, "en"), "Log In");
  assert.equal(t("portal.nav.appointments", undefined, "ar"), "المواعيد");
  assert.equal(t("portal.nav.appointments", undefined, "en"), "Appointments");
});

test("t() and interpolate() replace {{variable}} placeholders", () => {
  const arWelcome = t("bot.welcome", { clinicName: "عيادة النور" }, "ar");
  assert.ok(arWelcome.includes("عيادة النور"));
  assert.ok(!arWelcome.includes("{{clinicName}}"));

  const enWelcome = t("bot.welcome", { clinicName: "Al-Nour Clinic" }, "en");
  assert.ok(enWelcome.includes("Al-Nour Clinic"));
  assert.ok(!enWelcome.includes("{{clinicName}}"));

  const bookingConfirmAr = t(
    "bot.booking.confirm",
    {
      name: "أحمد",
      time: "4:00 مساءً",
      date: "12 أكتوبر",
      doctorName: "محمد",
      price: "500 جنيه",
      address: "فيصل",
    },
    "ar"
  );
  assert.ok(bookingConfirmAr.includes("أحمد"));
  assert.ok(bookingConfirmAr.includes("د. محمد"));
  assert.ok(bookingConfirmAr.includes("فيصل"));
});

test("t() returns fallback key if key does not exist", () => {
  const unknown = t("non.existent.key" as any);
  assert.equal(unknown, "non.existent.key");
});

test("detectLanguage() accurately differentiates Arabic from English", () => {
  assert.equal(detectLanguage("السلام عليكم"), "ar");
  assert.equal(detectLanguage("صباح الخير يا فندم"), "ar");
  assert.equal(detectLanguage("عاوز احجز موعد بكره"), "ar");
  assert.equal(detectLanguage("Hello, I need an appointment"), "en");
  assert.equal(detectLanguage("Good morning, doctor"), "en");
  assert.equal(detectLanguage("cancel my booking please"), "en");
});

test("formatDate() formats according to Arabic and English locales", () => {
  const testDate = new Date("2026-10-12T10:00:00Z");
  const arDate = formatDate(testDate, "ar");
  const enDate = formatDate(testDate, "en");

  assert.ok(typeof arDate === "string" && arDate.length > 5);
  assert.ok(typeof enDate === "string" && enDate.length > 5);
  assert.ok(enDate.includes("2026") || enDate.includes("October") || enDate.includes("Monday"));
});

test("formatTime() localizes 12-hour times", () => {
  const arTime = formatTime("16:30", "ar");
  const enTime = formatTime("16:30", "en");

  assert.ok(arTime.includes("مساءً"));
  assert.ok(enTime.includes("4:30 PM"));
});

test("formatCurrency() formats currency correctly", () => {
  const arPrice = formatCurrency(500, "ar");
  const enPrice = formatCurrency(500, "en");

  assert.ok(arPrice.includes("جنيه"));
  assert.ok(enPrice.includes("500 EGP"));
});

test("global language configuration get/set works", () => {
  setGlobalLanguage("ar");
  assert.equal(getGlobalLanguage(), "ar");
  setGlobalLanguage("en");
  assert.equal(getGlobalLanguage(), "en");
  // Reset back to default
  setGlobalLanguage(DEFAULT_LANGUAGE);
});
