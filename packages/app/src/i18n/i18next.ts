import { createInstance, type BackendModule } from "i18next";
import { initReactI18next } from "react-i18next";
import { observeI18nInit } from "./init";
import type { SupportedLocale } from "./locales";
import { addProjectEn } from "./resources/add-project";
import { browserToolsEn } from "./resources/browser-tools";
import { en } from "./resources/en";
import { terminalSettingsEn } from "./resources/terminal-settings";
import { workspaceSettingsEn } from "./resources/workspace-settings";

// English is the bundled fallback. Every other locale sits behind a literal dynamic
// import so web downloads only the selected locale chunk, while native keeps all of them
// inside the single offline bundle and evaluates a locale only when it is selected.
const localeLoaders: Record<Exclude<SupportedLocale, "en">, () => Promise<object>> = {
  ar: async () => (await import("./resources/ar")).ar,
  es: async () => (await import("./resources/es")).es,
  fr: async () => (await import("./resources/fr")).fr,
  it: async () => (await import("./resources/it")).it,
  ja: async () => (await import("./resources/ja")).ja,
  ko: async () => (await import("./resources/ko")).ko,
  "pt-BR": async () => (await import("./resources/pt-BR")).ptBR,
  ru: async () => (await import("./resources/ru")).ru,
  "zh-CN": async () => (await import("./resources/zh-CN")).zhCN,
};

const englishResources: Record<string, object> = {
  translation: en,
  addProject: addProjectEn,
  browserTools: browserToolsEn,
  terminalSettings: terminalSettingsEn,
  workspaceSettings: workspaceSettingsEn,
};

const italianSupplementalLoaders: Record<string, () => Promise<object>> = {
  addProject: async () => (await import("./resources/add-project")).addProjectIt,
  browserTools: async () => (await import("./resources/browser-tools")).browserToolsIt,
  providerDescriptions: async () =>
    (await import("./resources/provider-descriptions")).providerDescriptionsIt,
  terminalSettings: async () => (await import("./resources/terminal-settings")).terminalSettingsIt,
  workspaceSettings: async () =>
    (await import("./resources/workspace-settings")).workspaceSettingsIt,
};

const bundledTranslations: BackendModule = {
  type: "backend",
  init() {},
  // Two parameters make i18next treat the returned promise as the resource result.
  async read(language, namespace) {
    if (language === "en") {
      return Object.hasOwn(englishResources, namespace) ? englishResources[namespace] : undefined;
    }
    if (namespace !== "translation") {
      if (language === "it" && Object.hasOwn(italianSupplementalLoaders, namespace)) {
        return italianSupplementalLoaders[namespace]();
      }
      return undefined;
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
        en: englishResources,
      },
      interpolation: {
        escapeValue: false,
      },
      react: {
        useSuspense: false,
      },
    }),
);

// The app loads a locale itself before selecting it. i18next remembers a failed backend read for
// the life of the page, so going through it would make one dropped download permanent. A bundle
// already in the store is never read through the backend. The backend still serves callers that
// select a language directly, such as tests.
export async function loadLocale(locale: SupportedLocale): Promise<void> {
  if (locale === "en") {
    return;
  }
  const loaders =
    locale === "it"
      ? { translation: localeLoaders.it, ...italianSupplementalLoaders }
      : { translation: localeLoaders[locale] };
  await Promise.all(
    Object.entries(loaders).map(async ([namespace, load]) => {
      if (!i18n.hasResourceBundle(locale, namespace)) {
        const resources = await load();
        i18n.addResourceBundle(locale, namespace, resources, true, true);
      }
    }),
  );
}

export { i18n };
