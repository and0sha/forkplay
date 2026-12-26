import { en, type I18nDictionary } from "./en.js";
import { ja } from "./ja.js";
import { ru } from "./ru.js";

export const SUPPORTED_LOCALES = ["en", "ru", "ja"] as const;
export type Locale = (typeof SUPPORTED_LOCALES)[number];

export type { I18nDictionary };

export const dictionaries: Record<Locale, I18nDictionary> = {
  en,
  ru,
  ja,
};

export function isSupportedLocale(value: unknown): value is Locale {
  return value === "en" || value === "ru" || value === "ja";
}

export function getDictionary(locale: Locale | string | null | undefined): I18nDictionary {
  if (isSupportedLocale(locale)) {
    return dictionaries[locale];
  }
  return dictionaries.en;
}

export function translate(locale: Locale | string | null | undefined, key: string): string {
  const dict = getDictionary(locale);
  const parts = key.split(".");
  let current: unknown = dict;
  for (const part of parts) {
    if (current && typeof current === "object" && part in current) {
      current = (current as Record<string, unknown>)[part];
    } else {
      current = undefined;
      break;
    }
  }
  if (typeof current === "string") {
    return current;
  }

  // Fallback to English dictionary
  let enCurrent: unknown = dictionaries.en;
  for (const part of parts) {
    if (enCurrent && typeof enCurrent === "object" && part in enCurrent) {
      enCurrent = (enCurrent as Record<string, unknown>)[part];
    } else {
      return key;
    }
  }
  return typeof enCurrent === "string" ? enCurrent : key;
}
