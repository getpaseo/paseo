import { createInstance, type BackendModule } from "i18next";
import { initReactI18next } from "react-i18next";
import { observeI18nInit } from "./init";
import type { SupportedLocale } from "./locales";
import { en } from "./resources/en";

// English is the bundled fallback. Every other locale sits behind a literal dynamic
// import so web downloads only the selected locale chunk, while native keeps all of them
// inside the single offline bundle and evaluates a locale only when it is selected.
const localeLoaders: Record<Exclude<SupportedLocale, "en">, () => Promise<object>> = {
  ar: async () => (await import("./resources/ar")).ar,
  es: async () => (await import("./resources/es")).es,
  fr: async () => (await import("./resources/fr")).fr,
  ja: async () => (await import("./resources/ja")).ja,
  ko: async () => (await import("./resources/ko")).ko,
  "pt-BR": async () => (await import("./resources/pt-BR")).ptBR,
  ru: async () => (await import("./resources/ru")).ru,
  "zh-CN": async () => (await import("./resources/zh-CN")).zhCN,
};

const bundledTranslations: BackendModule = {
  type: "backend",
  init() {},
  // Two parameters make i18next treat the returned promise as the resource result.
  async read(language, _namespace) {
    if (language === "en") {
      return en;
    }
    const load = localeLoaders[language as keyof typeof localeLoaders];
    return load ? load() : undefined;
  },
};

const i18n = createInstance();

observeI18nInit(
  i18n
    .use(bundledTranslations)
    .use(initReactI18next)
    .init({
      compatibilityJSON: "v4",
      fallbackLng: "en",
      lng: "en",
      partialBundledLanguages: true,
      resources: {
        en: { translation: en },
      },
      interpolation: {
        escapeValue: false,
      },
      react: {
        useSuspense: false,
      },
    }),
);

export { i18n };
