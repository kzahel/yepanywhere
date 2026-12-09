import {
  type ReactNode,
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import enMessages from "./i18n/en.json";
import { UI_KEYS } from "./lib/storageKeys";

export const SUPPORTED_LOCALES = [
  "en",
  "zh-CN",
  "es",
  "fr",
  "de",
  "ja",
] as const;
export type Locale = (typeof SUPPORTED_LOCALES)[number];

const DEFAULT_LOCALE: Locale = "en";

const defaultMessages = enMessages;
type Messages = typeof defaultMessages;
type LocaleMessages = Partial<Messages>;
/** A key of the en catalog — the compile-checked namespace of `t`. */
export type MessageKey = keyof Messages;
/**
 * The `t` function's type, for components that receive it as a prop. Using it
 * (rather than a loose `(key: string) => string`) keeps every literal key a
 * component passes compile-checked against the en catalog.
 */
export type TranslationFn = (
  key: MessageKey,
  vars?: Record<string, string | number>,
) => string;

const localeLoaders: Record<Locale, () => Promise<LocaleMessages>> = {
  en: async () => defaultMessages,
  "zh-CN": async () => (await import("./i18n/zh-CN.json")).default,
  es: async () => (await import("./i18n/es.json")).default,
  fr: async () => (await import("./i18n/fr.json")).default,
  de: async () => (await import("./i18n/de.json")).default,
  ja: async () => (await import("./i18n/ja.json")).default,
};

interface I18nContextValue {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

function isLocale(value: string | null): value is Locale {
  return value !== null && SUPPORTED_LOCALES.includes(value as Locale);
}

function detectLocale(): Locale {
  const stored =
    typeof localStorage !== "undefined" &&
    typeof localStorage.getItem === "function"
      ? localStorage.getItem(UI_KEYS.locale)
      : null;
  if (isLocale(stored)) return stored;
  if (navigator.language.toLowerCase().startsWith("zh")) return "zh-CN";
  if (navigator.language.toLowerCase().startsWith("es")) return "es";
  if (navigator.language.toLowerCase().startsWith("fr")) return "fr";
  if (navigator.language.toLowerCase().startsWith("de")) return "de";
  if (navigator.language.toLowerCase().startsWith("ja")) return "ja";
  return DEFAULT_LOCALE;
}

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(detectLocale);
  const [messages, setMessages] = useState<
    Partial<Record<Locale, LocaleMessages>>
  >({
    en: defaultMessages,
  });

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  useEffect(() => {
    if (messages[locale]) return;

    let cancelled = false;

    void localeLoaders[locale]().then((loadedMessages) => {
      if (cancelled) return;
      setMessages((current) => ({ ...current, [locale]: loadedMessages }));
    });

    return () => {
      cancelled = true;
    };
  }, [locale, messages]);

  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      setLocale: (next) => {
        if (
          typeof localStorage !== "undefined" &&
          typeof localStorage.setItem === "function"
        ) {
          localStorage.setItem(UI_KEYS.locale, next);
        }
        setLocaleState(next);
      },
      t: (key, vars) => {
        const activeMessages = messages[locale] ?? defaultMessages;
        let text = String(activeMessages[key] ?? defaultMessages[key]);
        if (!vars) return text;
        for (const [name, value] of Object.entries(vars)) {
          text = text.replaceAll(`{${name}}`, String(value));
        }
        return text;
      },
    }),
    [locale, messages],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n() {
  const context = useContext(I18nContext);
  if (!context) {
    throw new Error("useI18n must be used within I18nProvider");
  }
  return context;
}
