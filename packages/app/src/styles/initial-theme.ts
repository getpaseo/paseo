import { REGISTERED_THEMES } from "./theme";

export type InitialUnistylesSettings =
  | { adaptiveThemes: true }
  | { adaptiveThemes: false; initialTheme: keyof typeof REGISTERED_THEMES };

export interface InitialThemeResolution {
  /** Themes map passed to `StyleSheet.configure({ themes })`. */
  themes: typeof REGISTERED_THEMES;
  /** Settings object passed to `StyleSheet.configure({ settings })`. */
  unistylesSettings: InitialUnistylesSettings;
}

export function getInitialThemeResolution(): InitialThemeResolution {
  return {
    themes: REGISTERED_THEMES,
    unistylesSettings: { adaptiveThemes: true },
  };
}
