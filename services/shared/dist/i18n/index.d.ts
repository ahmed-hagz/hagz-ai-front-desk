import type { SupportedLanguage, LocaleDictionary, TranslationKey, TranslationParams } from "./types.js";
export * from "./types.js";
/**
 * Set the current runtime default language.
 */
export declare function setGlobalLanguage(lang: SupportedLanguage): void;
/**
 * Get current runtime default language.
 */
export declare function getGlobalLanguage(): SupportedLanguage;
/**
 * Load dictionary for a specific language.
 */
export declare function loadLocale(lang?: SupportedLanguage): LocaleDictionary;
/**
 * Alias for loadLocale.
 */
export declare function getLocale(lang?: SupportedLanguage): LocaleDictionary;
/**
 * Replace {{variable}} tokens in a template string.
 */
export declare function interpolate(template: string, params?: TranslationParams): string;
/**
 * Translate a key with optional dynamic parameters and language override.
 * Type-safe against TranslationKey with fallback for dynamic strings.
 */
export declare function t(key: TranslationKey | string, params?: TranslationParams, lang?: SupportedLanguage): string;
/**
 * Automatically detect whether incoming text is Arabic or English.
 * Any Arabic characters (Unicode range \u0600-\u06FF) flags Arabic.
 * English Latin characters flag English. Neutral inputs (digits, punctuation) use fallback.
 */
export declare function detectLanguage(text: string, fallback?: SupportedLanguage): SupportedLanguage;
/**
 * Format date using Intl.DateTimeFormat per locale.
 */
export declare function formatDate(date: Date | string, lang?: SupportedLanguage, options?: Intl.DateTimeFormatOptions): string;
export declare function toArabicDigits(s: string): string;
/**
 * Format time string ("HH:MM" or "YYYY-MM-DDTHH:MM:SS") into localized 12-hour format.
 */
export declare function formatTime(timeStr: string, lang?: SupportedLanguage): string;
/**
 * Format currency amount according to locale.
 */
export declare function formatCurrency(amount: number | string, lang?: SupportedLanguage, currencyName?: string): string;
