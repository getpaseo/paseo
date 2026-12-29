import { applyAppearanceToTheme } from "@/appearance/apply";
import {
  resolveStoredPluginTheme,
  resolveThemeSelection,
  selectAppearanceInput,
} from "@/appearance/theme-selection";
import { getInitialAppSettings } from "@/hooks/use-settings/initial-settings";
import { DEFAULT_CLIENT_SETTINGS, type AppSettings } from "@/hooks/use-settings/storage";
import type { InitialThemeResolution, InitialUnistylesSettings } from "./initial-theme";
import { REGISTERED_THEMES, type Theme } from "./theme";

export type { InitialThemeResolution, InitialUnistylesSettings } from "./initial-theme";

export function resolveInitialThemeFromSettings(settings: AppSettings): InitialThemeResolution {
  const mutableThemes: Record<keyof typeof REGISTERED_THEMES, Theme> = { ...REGISTERED_THEMES };
  const selection = resolveThemeSelection({
    preference: settings.theme,
    contributedTheme: resolveStoredPluginTheme(settings),
  });

  let unistylesSettings: InitialUnistylesSettings;
  if (selection.mode === "plugin") {
    mutableThemes[selection.themeName] = selection.theme;
    unistylesSettings = { adaptiveThemes: false, initialTheme: selection.themeName };
  } else if (selection.mode === "system") {
    mutableThemes.dark = selection.darkTheme;
    unistylesSettings = { adaptiveThemes: true };
  } else {
    unistylesSettings = { adaptiveThemes: false, initialTheme: selection.themeName };
  }

  const appearanceInput = selectAppearanceInput(settings);
  const themes = Object.fromEntries(
    Object.entries(mutableThemes).map(([key, theme]) => [
      key,
      applyAppearanceToTheme(theme, appearanceInput),
    ]),
  ) as typeof REGISTERED_THEMES;

  return { themes, unistylesSettings };
}

let cachedResolution: InitialThemeResolution | null = null;

export function getInitialThemeResolution(): InitialThemeResolution {
  if (cachedResolution === null) {
    cachedResolution = resolveInitialThemeFromSettings(
      getInitialAppSettings() ?? DEFAULT_CLIENT_SETTINGS,
    );
  }
  return cachedResolution;
}
