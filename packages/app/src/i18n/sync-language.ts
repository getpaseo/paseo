import type { SupportedLocale } from "./locales";

interface I18nLanguageController {
  language?: string;
  changeLanguage: (language: SupportedLocale) => Promise<unknown>;
}

type I18nErrorReporter = (message: string, error: unknown) => void;

export const reportI18nError: I18nErrorReporter = (message, error) => {
  console.error(message, error);
};

// Non-English locales load asynchronously, so the language only changes once its
// resources are in the store. Failures are reported and leave the current language.
export async function applyI18nLanguage(
  locale: SupportedLocale,
  i18n: I18nLanguageController,
  reportError: I18nErrorReporter = reportI18nError,
): Promise<void> {
  if (i18n.language === locale) {
    return;
  }

  try {
    await i18n.changeLanguage(locale);
  } catch (error) {
    reportError("[i18n] Failed to change language", error);
  }
}
