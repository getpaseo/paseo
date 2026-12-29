import type { AppSettings } from "@/hooks/use-settings/storage";
import { REGISTERED_THEMES } from "./theme";

export type InitialUnistylesSettings =
  | { adaptiveThemes: true }
  | { adaptiveThemes: false; initialTheme: keyof typeof REGISTERED_THEMES };

export interface InitialThemeResolution {
  /** Themes map passed to `StyleSheet.configure({ themes })`. */
  themes: typeof REGISTERED_THEMES;
  /** Settings object passed to `StyleSheet.configure({ settings })`. */
  unistylesSettings: InitialUnistylesSettings;
  /**
   * Synchronously hydrated app settings when the platform can read storage before first paint
   * (GPUI). `null` on platforms that load settings asynchronously (web, iOS, Android).
   */
  initialSettings: AppSettings | null;
}

export function getInitialThemeResolution(): InitialThemeResolution {
  return {
    themes: REGISTERED_THEMES,
    unistylesSettings: { adaptiveThemes: true },
    initialSettings: null,
  };
}
