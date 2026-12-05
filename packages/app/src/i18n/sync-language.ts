import type { SupportedLocale } from "./locales";

interface I18nLanguageController {
  changeLanguage: (language: SupportedLocale | "en") => Promise<unknown>;
  hasResourceBundle: (language: string, namespace: string) => boolean;
}

type I18nErrorReporter = (message: string, error: unknown) => void;

export const reportI18nError: I18nErrorReporter = (message, error) => {
  console.error(message, error);
};

// Non-English locales load asynchronously. i18next reports a failed load through its
// callback and still resolves changeLanguage with no resources, so a missing bundle is the
// failure signal. The app then returns to English, which keeps the selection retryable.
// Every selection is sent, even English, so it supersedes a locale that is still loading.
export async function applyI18nLanguage(
  locale: SupportedLocale,
  i18n: I18nLanguageController,
  reportError: I18nErrorReporter = reportI18nError,
): Promise<void> {
  try {
    await i18n.changeLanguage(locale);
    if (!i18n.hasResourceBundle(locale, "translation")) {
      throw new Error(`Translations for "${locale}" did not load`);
    }
  } catch (error) {
    reportError("[i18n] Failed to change language", error);
    await i18n.changeLanguage("en").catch(() => undefined);
  }
}
