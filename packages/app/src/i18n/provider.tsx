import * as Localization from "expo-localization";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { I18nextProvider } from "react-i18next";
import { isWeb } from "@/constants/platform";
import { useAppSettings } from "@/hooks/use-settings";
import { i18n } from "./i18next";
import { resolveSupportedLocale } from "./locales";
import { applyI18nLanguage } from "./sync-language";

interface I18nProviderProps {
  children: ReactNode;
}

function getSystemLocales(): string[] {
  if (isWeb && typeof navigator !== "undefined" && navigator.languages.length > 0) {
    return [...navigator.languages];
  }

  return Localization.getLocales().map((locale) => locale.languageTag);
}

export function I18nProvider({ children }: I18nProviderProps) {
  const { settings } = useAppSettings();
  const systemLocales = useMemo(() => getSystemLocales(), []);
  const locale = resolveSupportedLocale(settings.language, systemLocales);
  const [isInitialLocaleReady, setIsInitialLocaleReady] = useState(i18n.language === locale);

  useEffect(() => {
    void applyI18nLanguage(locale, i18n).then(() => setIsInitialLocaleReady(true));
  }, [locale]);

  // Hold the first render until the starting locale is loaded so a non-English user never
  // sees English first. Later language changes keep the tree mounted and swap in place.
  if (!isInitialLocaleReady) {
    return null;
  }

  return <I18nextProvider i18n={i18n}>{children}</I18nextProvider>;
}
