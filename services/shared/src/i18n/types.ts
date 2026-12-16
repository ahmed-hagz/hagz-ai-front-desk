/**
 * Type-safe keys and definitions for the central i18n system.
 */
import type arJson from "./locales/ar.json";

export type SupportedLanguage = "ar" | "en";
export const SUPPORTED_LANGUAGES: readonly SupportedLanguage[] = ["ar", "en"] as const;
export const DEFAULT_LANGUAGE: SupportedLanguage = "ar";

export type LocaleDictionary = typeof arJson;

type Join<K, P> = K extends string | number
  ? P extends string | number
    ? `${K}${"" extends P ? "" : "."}${P}`
    : never
  : never;

type Prev = [never, 0, 1, 2, 3, 4, 5, 6, 7, 8, ...0[]];

export type NestedKeyOf<T, Depth extends number = 6> = [Depth] extends [never]
  ? never
  : T extends object
    ? {
        [K in keyof T & (string | number)]: T[K] extends object
          ? Join<K, NestedKeyOf<T[K], Prev[Depth]>>
          : K;
      }[keyof T & (string | number)]
    : "";

export type TranslationKey = NestedKeyOf<LocaleDictionary>;

export type TranslationParams = Record<string, string | number>;
