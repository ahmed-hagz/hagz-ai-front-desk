/**
 * Central i18n translation system (Phase 1).
 * Supports Arabic (Egyptian dialect context) and English.
 */
import { createRequire } from "node:module";
import type {
  SupportedLanguage,
  LocaleDictionary,
  TranslationKey,
  TranslationParams,
} from "./types.js";
import { DEFAULT_LANGUAGE, SUPPORTED_LANGUAGES } from "./types.js";

export * from "./types.js";

const require = createRequire(import.meta.url);
const arDict: LocaleDictionary = require("./locales/ar.json");
const enDict: LocaleDictionary = require("./locales/en.json");

const locales: Record<SupportedLanguage, LocaleDictionary> = {
  ar: arDict,
  en: enDict,
};

let activeLanguage: SupportedLanguage = DEFAULT_LANGUAGE;

/**
 * Set the current runtime default language.
 */
export function setGlobalLanguage(lang: SupportedLanguage): void {
  if (SUPPORTED_LANGUAGES.includes(lang)) {
    activeLanguage = lang;
  }
}

/**
 * Get current runtime default language.
 */
export function getGlobalLanguage(): SupportedLanguage {
  return activeLanguage;
}

/**
 * Load dictionary for a specific language.
 */
export function loadLocale(lang: SupportedLanguage = activeLanguage): LocaleDictionary {
  return locales[lang] ?? locales[DEFAULT_LANGUAGE];
}

/**
 * Alias for loadLocale.
 */
export function getLocale(lang: SupportedLanguage = activeLanguage): LocaleDictionary {
  return loadLocale(lang);
}

/**
 * Resolve a dot-notated key in an object.
 */
function resolvePath(obj: unknown, path: string): string | null {
  if (!obj || typeof obj !== "object") return null;
  const parts = path.split(".");
  let current: any = obj;
  for (const part of parts) {
    if (current && typeof current === "object" && part in current) {
      current = current[part];
    } else {
      return null;
    }
  }
  return typeof current === "string" ? current : null;
}

/**
 * Replace {{variable}} tokens in a template string.
 */
export function interpolate(template: string, params?: TranslationParams): string {
  if (!params) return template;
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, varName) => {
    return varName in params ? String(params[varName]) : `{{${varName}}}`;
  });
}

/**
 * Translate a key with optional dynamic parameters and language override.
 * Type-safe against TranslationKey with fallback for dynamic strings.
 */
export function t(
  key: TranslationKey | string,
  params?: TranslationParams,
  lang: SupportedLanguage = activeLanguage
): string {
  const dict = loadLocale(lang);
  let resolved = resolvePath(dict, key);

  // Fallback to default language if missing in requested language
  if (resolved === null && lang !== DEFAULT_LANGUAGE) {
    resolved = resolvePath(loadLocale(DEFAULT_LANGUAGE), key);
  }

  // If still not found, return key as fallback
  if (resolved === null) {
    return key;
  }

  return interpolate(resolved, params);
}

/**
 * Automatically detect whether incoming text is Arabic or English.
 * Any Arabic characters (Unicode range \u0600-\u06FF) flags Arabic.
 * English Latin characters flag English. Neutral inputs (digits, punctuation) use fallback.
 */
export function detectLanguage(
  text: string,
  fallback: SupportedLanguage = DEFAULT_LANGUAGE
): SupportedLanguage {
  if (!text) return fallback;
  if (/[\u0600-\u06FF]/.test(text)) return "ar";
  if (/[a-zA-Z]/.test(text)) return "en";
  return fallback;
}

/**
 * Format date using Intl.DateTimeFormat per locale.
 */
export function formatDate(
  date: Date | string,
  lang: SupportedLanguage = activeLanguage,
  options?: Intl.DateTimeFormatOptions
): string {
  const d = typeof date === "string" ? new Date(date) : date;
  if (isNaN(d.getTime())) return String(date);
  const localeStr = lang === "ar" ? "ar-EG" : "en-US";
  const defaultOptions: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "long",
    ...options,
  };
  return new Intl.DateTimeFormat(localeStr, defaultOptions).format(d);
}

const AR_DIGITS = "٠١٢٣٤٥٦٧٨٩";
export function toArabicDigits(s: string): string {
  return s.replace(/\d/g, (d) => AR_DIGITS[Number(d)]);
}

/**
 * Format time string ("HH:MM" or "YYYY-MM-DDTHH:MM:SS") into localized 12-hour format.
 */
export function formatTime(
  timeStr: string,
  lang: SupportedLanguage = activeLanguage
): string {
  if (!timeStr) return "";
  const tStr = timeStr.includes("T") ? timeStr.slice(11, 16) : timeStr.slice(0, 5);
  const [hStr, mStr = "00"] = tStr.split(":");
  let h = parseInt(hStr, 10);
  if (isNaN(h)) return timeStr;

  if (lang === "ar") {
    const period = h >= 12 ? "مساءً" : "صباحاً";
    h = h % 12;
    if (h === 0) h = 12;
    return `${toArabicDigits(String(h))}:${toArabicDigits(mStr)} ${period}`;
  } else {
    const period = h >= 12 ? "PM" : "AM";
    h = h % 12;
    if (h === 0) h = 12;
    return `${h}:${mStr} ${period}`;
  }
}

/**
 * Format currency amount according to locale.
 */
export function formatCurrency(
  amount: number | string,
  lang: SupportedLanguage = activeLanguage,
  currencyName?: string
): string {
  const num = typeof amount === "string" ? parseFloat(amount) : amount;
  if (isNaN(num)) return String(amount);

  if (lang === "ar") {
    const curr = currencyName ?? t("portal.common.currency", undefined, "ar");
    return `${toArabicDigits(String(num))} ${curr}`;
  } else {
    const curr = currencyName ?? t("portal.common.currency", undefined, "en");
    return `${num} ${curr}`;
  }
}
