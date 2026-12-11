import type { PluginThemeOption } from "@/plugins/themes";
import {
  PLUGIN_THEME_PREFERENCE,
  THEME_OPTIONS,
  type Theme,
  type ThemePreference,
} from "@/styles/theme";

export type BuiltInThemePreference = Exclude<ThemePreference, typeof PLUGIN_THEME_PREFERENCE>;

const FALLBACK_THEME_PREFERENCE: BuiltInThemePreference = "auto";

// System leads the theme catalog because it is the default.
export const ORDERED_THEME_OPTIONS = [
  ...THEME_OPTIONS.filter((option) => option.name === "auto"),
  ...THEME_OPTIONS.filter((option) => option.name !== "auto"),
] as const;

export interface ThemeCatalogOption {
  key: string;
  id: string;
  label: string;
  swatch: string | null;
  colorScheme: "light" | "dark" | null;
  previewTheme: Theme | "system";
  selected: boolean;
  select: () => void;
}

export interface ResolveThemeCatalogInput {
  theme: ThemePreference;
  pluginThemes: readonly PluginThemeOption[];
  selectedPluginTheme: PluginThemeOption | null;
  labelForBuiltIn: (name: BuiltInThemePreference) => string;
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
    input.theme === PLUGIN_THEME_PREFERENCE ? FALLBACK_THEME_PREFERENCE : input.theme;

  const builtIn: ThemeCatalogOption[] = ORDERED_THEME_OPTIONS.map((option) => ({
    key: `built-in:${option.name}`,
    id: option.name,
    label: input.labelForBuiltIn(option.name),
    swatch: "swatch" in option ? option.swatch : null,
    colorScheme: "theme" in option ? option.theme.colorScheme : null,
    previewTheme: "theme" in option ? option.theme : "system",
    selected: input.selectedPluginTheme === null && builtInValue === option.name,
    select: () => input.onSelectBuiltIn(option.name),
  }));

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
      ? FALLBACK_THEME_PREFERENCE
      : input.theme;
  return effectiveTheme === "auto" ? "system" : input.colorScheme;
}
