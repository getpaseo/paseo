import type { SupportedLocale } from "./locales";

interface I18nLanguageController {
  loadLocale: (locale: SupportedLocale) => Promise<void>;
  changeLanguage: (locale: SupportedLocale) => Promise<unknown>;
}

type I18nErrorReporter = (message: string, error: unknown) => void;

export const reportI18nError: I18nErrorReporter = (message, error) => {
  console.error(message, error);
};

// Non-English locales download before they are selected. The newest request wins: a slower,
// older one neither changes the language nor reports its failure. A failed download leaves the
// current language in place and the same locale can be selected again to retry.
export function createLanguageSwitcher(
  controller: I18nLanguageController,
  reportError: I18nErrorReporter = reportI18nError,
) {
  let latestRequest = 0;

  return async function switchLanguage(locale: SupportedLocale): Promise<void> {
    const request = ++latestRequest;
    try {
      await controller.loadLocale(locale);
      if (request === latestRequest) {
        await controller.changeLanguage(locale);
      }
    } catch (error) {
      if (request === latestRequest) {
        reportError("[i18n] Failed to change language", error);
      }
    }
  };
}
