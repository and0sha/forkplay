"use client";

import { usePathname } from "next/navigation";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  getDictionary,
  isSupportedLocale,
  SUPPORTED_LOCALES,
  translate,
  type I18nDictionary,
  type Locale,
} from "@forkplay/shared/i18n";

const STORAGE_KEY = "forkplay_locale";

interface I18nContextValue {
  locale: Locale;
  setLocale: (next: Locale) => void;
  cycleLocale: () => void;
  dict: I18nDictionary;
  t: (key: string) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

function readInitialStoredLocale(): Locale | null {
  if (typeof window === "undefined") return null;
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (isSupportedLocale(stored)) return stored;
  } catch {
    // Ignore storage access errors in restricted frames
  }
  const cookieMatch = document.cookie.match(/(?:^|;\s*)forkplay_locale=(en|ru|ja)(?:;|$)/);
  if (cookieMatch && isSupportedLocale(cookieMatch[1])) {
    return cookieMatch[1];
  }
  return null;
}

function resolveDocumentTitle(pathname: string, dict: I18nDictionary): string {
  if (pathname === "/") return `${dict.deck.catalog} — ForkPlay`;
  if (pathname.startsWith("/bounties")) return `${dict.bounties.title} — ForkPlay`;
  if (pathname.startsWith("/curations")) return `${dict.curations.title} — ForkPlay`;
  if (pathname.startsWith("/governance/provenance")) return `${dict.provenance.title} — ForkPlay`;
  if (pathname.startsWith("/notifications")) return `${dict.notifications.title} — ForkPlay`;
  if (pathname.startsWith("/wallet")) return `${dict.wallet.title} — ForkPlay`;
  if (pathname.startsWith("/dashboard/payouts")) return `${dict.payouts.title} — ForkPlay`;
  if (pathname.startsWith("/publish")) return `${dict.publish.title} — ForkPlay`;
  if (pathname.startsWith("/checkout/cancel")) return `${dict.checkout.cancelTitle} — ForkPlay`;
  if (pathname.startsWith("/checkout/success")) return `${dict.checkout.sessionLabel} — ForkPlay`;
  return `ForkPlay — ${dict.footer.tagline}`;
}

export function I18nProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname() || "/";
  // Always initialize to "en" on SSR & first client paint for strict hydration parity
  const [locale, setLocaleState] = useState<Locale>("en");

  useEffect(() => {
    const saved = readInitialStoredLocale();
    if (saved && saved !== "en") {
      setLocaleState(saved);
      document.documentElement.lang = saved;
    } else {
      document.documentElement.lang = "en";
    }
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale;
    const dict = getDictionary(locale);
    if (
      !pathname.startsWith("/projects/") &&
      !pathname.startsWith("/creators/") &&
      !pathname.startsWith("/bounties/")
    ) {
      document.title = resolveDocumentTitle(pathname, dict);
    }
  }, [locale, pathname]);

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem(STORAGE_KEY, next);
      } catch {
        // Ignore storage write errors
      }
      document.cookie = `forkplay_locale=${next}; path=/; max-age=31536000; samesite=lax`;
      document.documentElement.lang = next;
    }
  }, []);

  const cycleLocale = useCallback(() => {
    const idx = SUPPORTED_LOCALES.indexOf(locale);
    const next = SUPPORTED_LOCALES[(idx + 1) % SUPPORTED_LOCALES.length] ?? "en";
    setLocale(next);
  }, [locale, setLocale]);

  const value = useMemo<I18nContextValue>(() => {
    const dict = getDictionary(locale);
    return {
      locale,
      setLocale,
      cycleLocale,
      dict,
      t: (key: string) => translate(locale, key),
    };
  }, [locale, setLocale, cycleLocale]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

const FALLBACK_CONTEXT: I18nContextValue = {
  locale: "en",
  setLocale: () => undefined,
  cycleLocale: () => undefined,
  dict: getDictionary("en"),
  t: (key: string) => translate("en", key),
};

export function useI18n(): I18nContextValue {
  return useContext(I18nContext) ?? FALLBACK_CONTEXT;
}

export function useT(): I18nContextValue {
  return useI18n();
}
