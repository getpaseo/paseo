import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { DEFAULT_THEME_PREFERENCE, useAppSettings, type AppSettings } from "@/hooks/use-settings";
import type { PluginThemeOption } from "@/plugins/themes";
import { PLUGIN_THEME_PREFERENCE, THEME_OPTIONS, type Theme } from "@/styles/theme";
import { useContributedThemes } from "./provider";

export type BuiltInThemePreference = Exclude<AppSettings["theme"], typeof PLUGIN_THEME_PREFERENCE>;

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
  theme: AppSettings["theme"];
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
    input.theme === PLUGIN_THEME_PREFERENCE ? DEFAULT_THEME_PREFERENCE : input.theme;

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

export function useThemeOptions(): readonly ThemeCatalogOption[] {
  const { t } = useTranslation();
  const { settings, updateSettings } = useAppSettings();
  const { options: pluginThemes, selected: selectedPluginTheme, select } = useContributedThemes();

  const onSelectBuiltIn = useCallback(
    (theme: BuiltInThemePreference) => {
      void updateSettings({ theme });
    },
    [updateSettings],
  );

  const labelForBuiltIn = useCallback(
    (name: BuiltInThemePreference) => t(`settings.appearance.theme.options.${name}`),
    [t],
  );

  return useMemo(
    () =>
      resolveThemeCatalog({
        theme: settings.theme,
        pluginThemes,
        selectedPluginTheme,
        labelForBuiltIn,
        onSelectBuiltIn,
        onSelectPlugin: select,
      }),
    [labelForBuiltIn, onSelectBuiltIn, pluginThemes, select, selectedPluginTheme, settings.theme],
  );
}
