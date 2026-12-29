import type { PluginThemeOption } from "@/plugins/themes";
import {
  DEFAULT_THEME_PREFERENCE,
  isSystemThemePreference,
  lightTheme,
  PLUGIN_THEME_PREFERENCE,
  SYSTEM_DARK_THEMES,
  THEME_OPTIONS,
  type SystemThemePreference,
  type Theme,
  type ThemePreference,
} from "@/styles/theme";

export type BuiltInThemePreference = Exclude<ThemePreference, typeof PLUGIN_THEME_PREFERENCE>;
/** One label per tile: both System looks are "System". */
export type BuiltInThemeLabel = (typeof THEME_OPTIONS)[number]["name"];

/** System's tile shows what each OS appearance gets. */
export interface SystemThemePreview {
  light: Theme;
  dark: Theme;
}

export interface ThemeCatalogOption {
  key: string;
  id: string;
  label: string;
  swatch: string | null;
  colorScheme: "light" | "dark" | null;
  previewTheme: Theme | SystemThemePreview;
  selected: boolean;
  select: () => void;
}

export interface ResolveThemeCatalogInput {
  theme: ThemePreference;
  pluginThemes: readonly PluginThemeOption[];
  selectedPluginTheme: PluginThemeOption | null;
  labelForBuiltIn: (name: BuiltInThemeLabel) => string;
  onSelectBuiltIn: (name: BuiltInThemePreference) => void;
  onSelectPlugin: (option: PluginThemeOption) => void;
}

/**
 * Single owner of theme ordering, fallback semantics when a saved plugin theme disappears,
 * active-theme resolution, and selection callbacks. Shared by Settings -> Appearance and
 * Command Center.
 */
export function resolveThemeCatalog(input: ResolveThemeCatalogInput): ThemeCatalogOption[] {
  // A selected contribution that is no longer installed shows the fallback the app renders.
  const builtInValue =
    input.theme === PLUGIN_THEME_PREFERENCE ? DEFAULT_THEME_PREFERENCE : input.theme;
  // The one System tile stands for the look in use, so tapping it never changes that look.
  const systemPreference: SystemThemePreference = isSystemThemePreference(builtInValue)
    ? builtInValue
    : DEFAULT_THEME_PREFERENCE;

  const builtIn = THEME_OPTIONS.map((option): ThemeCatalogOption => {
    const preference = option.name === "system" ? systemPreference : option.name;
    return {
      key: `built-in:${option.name}`,
      id: option.name,
      label: input.labelForBuiltIn(option.name),
      swatch: "swatch" in option ? option.swatch : null,
      colorScheme: "theme" in option ? option.theme.colorScheme : null,
      previewTheme:
        "theme" in option
          ? option.theme
          : { light: lightTheme, dark: SYSTEM_DARK_THEMES[systemPreference] },
      selected: input.selectedPluginTheme === null && builtInValue === preference,
      select: () => input.onSelectBuiltIn(preference),
    };
  });
  // System leads the picker because it is the default.
  builtIn.sort((a, b) => Number(b.id === "system") - Number(a.id === "system"));

  const contributed: ThemeCatalogOption[] = input.pluginThemes.map((option) => ({
    key: `plugin:${option.id}`,
    id: option.id,
    label: option.name,
    swatch: option.swatch,
    colorScheme: option.theme.colorScheme,
    previewTheme: option.theme,
    selected: input.selectedPluginTheme?.id === option.id,
    select: () => input.onSelectPlugin(option),
  }));

  return [...builtIn, ...contributed];
}

/**
 * Resolves the native window chrome appearance from the user's theme preference.
 * Keeps `"system"` when following the OS (including missing-plugin fallback) so
 * desktop windows do not lock `NSWindow.appearance` to the current effective colorScheme.
 */
export function resolveWindowChromeAppearance(input: {
  theme: ThemePreference;
  hasContributedTheme: boolean;
  colorScheme: "light" | "dark";
}): "light" | "dark" | "system" {
  const effectiveTheme =
    input.theme === PLUGIN_THEME_PREFERENCE && !input.hasContributedTheme
      ? DEFAULT_THEME_PREFERENCE
      : input.theme;
  return isSystemThemePreference(effectiveTheme) ? "system" : input.colorScheme;
}

/**
 * Returns both OS-appearance background colors when the user's theme follows the
 * system (including missing-plugin fallback), or `null` for explicit themes.
 */
export function resolveWindowChromeSystemColors(input: {
  theme: ThemePreference;
  hasContributedTheme: boolean;
}): { darkBackgroundColor: string; lightBackgroundColor: string } | null {
  const effectiveTheme =
    input.theme === PLUGIN_THEME_PREFERENCE && !input.hasContributedTheme
      ? DEFAULT_THEME_PREFERENCE
      : input.theme;
  if (!isSystemThemePreference(effectiveTheme)) {
    return null;
  }
  return {
    darkBackgroundColor: SYSTEM_DARK_THEMES[effectiveTheme].colors.surface0,
    lightBackgroundColor: lightTheme.colors.surface0,
  };
}
