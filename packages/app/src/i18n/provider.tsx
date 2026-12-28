import * as Localization from "expo-localization";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { I18nextProvider } from "react-i18next";
import { isWeb } from "@/constants/platform";
import { useAppSettings } from "@/hooks/use-settings";
import { i18n, loadLocale } from "./i18next";
import { type AppLanguage, resolveSupportedLocale } from "./locales";
import { createLanguageSwitcher } from "./sync-language";

const switchLanguage = createLanguageSwitcher({
  loadLocale,
  changeLanguage: (locale) => i18n.changeLanguage(locale),
});

interface I18nProviderProps {
  children: ReactNode;
}

function getSystemLocales(): string[] {
  if (isWeb && typeof navigator !== "undefined" && navigator.languages.length > 0) {
    return [...navigator.languages];
  }

  return Localization.getLocales().map((locale) => locale.languageTag);
}

// Selecting the language that is already saved changes no setting, so the provider's effect does
// not run again. Settings calls this to download the locale again after a failed download.
export function retryLanguage(language: AppLanguage): void {
  void switchLanguage(resolveSupportedLocale(language, getSystemLocales()));
}

export function I18nProvider({ children }: I18nProviderProps) {
  const { settings, isLoading: isSettingsLoading } = useAppSettings();
  const systemLocales = useMemo(() => getSystemLocales(), []);
  const locale = resolveSupportedLocale(settings.language, systemLocales);
  const [isInitialLocaleReady, setIsInitialLocaleReady] = useState(false);

  useEffect(() => {
    // Until storage answers, the locale is only the default setting, not the saved choice.
    if (isSettingsLoading) {
      return;
    }
    void switchLanguage(locale).then(() => setIsInitialLocaleReady(true));
  }, [isSettingsLoading, locale]);

  // Hold the first render until the saved locale is loaded so a non-English user never
  // sees English first. Later language changes keep the tree mounted and swap in place.
  if (!isInitialLocaleReady) {
    return null;
  }

  return <I18nextProvider i18n={i18n}>{children}</I18nextProvider>;
}
