import type { AppearanceInput } from "@/appearance/apply";
import { resolveContentMaxWidth, type AppSettings } from "@/hooks/use-settings/storage";
import { buildPluginTheme, isStoredPluginThemeMatch } from "@/plugins/themes/palette";
import {
  DEFAULT_THEME_PREFERENCE,
  isSystemThemePreference,
  PLUGIN_THEME_NAMES,
  PLUGIN_THEME_PREFERENCE,
  SYSTEM_DARK_THEMES,
  THEME_TO_UNISTYLES,
  type Theme,
} from "@/styles/theme";

export type ResolvedThemeSelection =
  | {
      mode: "plugin";
      themeName: (typeof PLUGIN_THEME_NAMES)[keyof typeof PLUGIN_THEME_NAMES];
      theme: Theme;
    }
  | {
      mode: "system";
      darkTheme: (typeof SYSTEM_DARK_THEMES)[keyof typeof SYSTEM_DARK_THEMES];
    }
  | {
      mode: "fixed";
      themeName: (typeof THEME_TO_UNISTYLES)[keyof typeof THEME_TO_UNISTYLES];
    };

export type AppearanceSettingsSlice = Pick<
  AppSettings,
  | "uiFontFamily"
  | "monoFontFamily"
  | "uiBaseFontSize"
  | "contentFontSize"
  | "codeFontSize"
  | "contentWidth"
  | "syntaxTheme"
>;

export function selectAppearanceInput(settings: AppearanceSettingsSlice): AppearanceInput {
  return {
    uiFontFamily: settings.uiFontFamily,
    monoFontFamily: settings.monoFontFamily,
    uiBaseFontSize: settings.uiBaseFontSize,
    contentFontSize: settings.contentFontSize,
    codeFontSize: settings.codeFontSize,
    contentMaxWidth: resolveContentMaxWidth(settings),
    syntaxTheme: settings.syntaxTheme,
  };
}

/**
 * Matches `resolveContributedTheme`'s identity check (`stored.id === pluginThemeId`) so startup
 * never paints a stale plugin snapshot that the first runtime render will discard.
 */
export function resolveStoredPluginTheme(
  settings: Pick<AppSettings, "theme" | "pluginThemeId" | "pluginThemeSnapshot">,
): Theme | null {
  if (
    settings.theme !== PLUGIN_THEME_PREFERENCE ||
    !isStoredPluginThemeMatch(settings.pluginThemeSnapshot, settings.pluginThemeId)
  ) {
    return null;
  }
  return buildPluginTheme(settings.pluginThemeSnapshot.contribution);
}

export function resolveThemeSelection(input: {
  preference: AppSettings["theme"];
  contributedTheme: Theme | null;
}): ResolvedThemeSelection {
  if (input.contributedTheme) {
    return {
      mode: "plugin",
      themeName: PLUGIN_THEME_NAMES[input.contributedTheme.colorScheme],
      theme: input.contributedTheme,
    };
  }

  const builtInPreference =
    input.preference === PLUGIN_THEME_PREFERENCE ? DEFAULT_THEME_PREFERENCE : input.preference;
  if (isSystemThemePreference(builtInPreference)) {
    return { mode: "system", darkTheme: SYSTEM_DARK_THEMES[builtInPreference] };
  }

  return { mode: "fixed", themeName: THEME_TO_UNISTYLES[builtInPreference] };
}
