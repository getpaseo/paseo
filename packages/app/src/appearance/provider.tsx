import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";
import { UnistylesRuntime } from "react-native-unistyles";
import { useAppSettings, type AppSettings } from "@/hooks/use-settings";
import { usePluginCatalogStatus } from "@/plugins/registry";
import {
  pluginThemeOption,
  rememberPluginThemeHost,
  resolveContributedTheme,
  snapshotPluginTheme,
  usePluginThemeCatalog,
  type PluginThemeOption,
} from "@/plugins/themes";
import { useHostRegistryLoaded, useHosts } from "@/runtime/host-runtime";
import { PLUGIN_THEME_PREFERENCE } from "@/styles/theme";
import { applyAppearance } from "./apply";
import { AppearanceSystemBars } from "./system-bars";
import { resolveThemeSelection, selectAppearanceInput } from "./theme-selection";

interface ContributedThemes {
  options: PluginThemeOption[];
  selected: PluginThemeOption | null;
  select: (option: PluginThemeOption) => void;
}

interface ApplyThemeInput {
  preference: AppSettings["theme"];
  contributedTheme: PluginThemeOption | null;
}

const ContributedThemesContext = createContext<ContributedThemes | null>(null);

function applyTheme({ preference, contributedTheme }: ApplyThemeInput): void {
  const selection = resolveThemeSelection({
    preference,
    contributedTheme: contributedTheme?.theme ?? null,
  });
  if (selection.mode === "plugin") {
    UnistylesRuntime.updateTheme(selection.themeName, () => selection.theme);
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme(selection.themeName);
    return;
  }
  if (selection.mode === "system") {
    UnistylesRuntime.updateTheme("dark", () => selection.darkTheme);
    UnistylesRuntime.setAdaptiveThemes(true);
    return;
  }

  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(selection.themeName);
}

export function AppearanceProvider({ children }: { children: ReactNode }) {
  const { settings, updateSettings, isLoading } = useAppSettings();
  const [hasAppliedAppearance, setHasAppliedAppearance] = useState(() => !isLoading);
  const usesPluginTheme = settings.theme === PLUGIN_THEME_PREFERENCE;
  const storedSnapshot = usesPluginTheme ? settings.pluginThemeSnapshot : null;
  const options = usePluginThemeCatalog(storedSnapshot);
  const storedCatalogStatus = usePluginCatalogStatus(storedSnapshot?.serverId ?? null);
  const hostRegistryLoaded = useHostRegistryLoaded();
  const hosts = useHosts();
  const storedHostRemoved =
    hostRegistryLoaded &&
    storedSnapshot !== null &&
    !hosts.some((host) => host.serverId === storedSnapshot.serverId);
  const { selected: live, snapshot } = useMemo(
    () =>
      usesPluginTheme
        ? resolveContributedTheme({
            pluginThemeId: settings.pluginThemeId,
            options,
            stored: settings.pluginThemeSnapshot,
            storedHostReady: storedCatalogStatus === "ready",
            storedHostRemoved,
          })
        : { selected: null, snapshot: null },
    [
      options,
      settings.pluginThemeId,
      settings.pluginThemeSnapshot,
      storedCatalogStatus,
      storedHostRemoved,
      usesPluginTheme,
    ],
  );
  // Until a host contributes the theme, the stored snapshot paints the app and names the picker.
  const selected = useMemo(() => {
    if (live) return live;
    return usesPluginTheme && snapshot ? pluginThemeOption(snapshot) : null;
  }, [live, snapshot, usesPluginTheme]);

  useEffect(() => {
    if (snapshot) rememberPluginThemeHost(snapshot);
  }, [snapshot]);

  useEffect(() => {
    if (isLoading || snapshot === settings.pluginThemeSnapshot) return;
    void updateSettings({ pluginThemeSnapshot: snapshot });
  }, [isLoading, snapshot, settings.pluginThemeSnapshot, updateSettings]);

  const {
    uiFontFamily,
    monoFontFamily,
    uiBaseFontSize,
    contentFontSize,
    codeFontSize,
    contentWidth,
    syntaxTheme,
  } = settings;
  const appearanceInput = useMemo(
    () =>
      selectAppearanceInput({
        uiFontFamily,
        monoFontFamily,
        uiBaseFontSize,
        contentFontSize,
        codeFontSize,
        contentWidth,
        syntaxTheme,
      }),
    [
      uiFontFamily,
      monoFontFamily,
      uiBaseFontSize,
      contentFontSize,
      codeFontSize,
      contentWidth,
      syntaxTheme,
    ],
  );
  useLayoutEffect(() => {
    if (isLoading) return;
    applyTheme({ preference: settings.theme, contributedTheme: selected });
    applyAppearance(appearanceInput);
    setHasAppliedAppearance(true);
  }, [isLoading, selected, settings.theme, appearanceInput]);

  const select = useCallback(
    (option: PluginThemeOption) => {
      rememberPluginThemeHost(option);
      void updateSettings({
        theme: PLUGIN_THEME_PREFERENCE,
        pluginThemeId: option.id,
        pluginThemeSnapshot: snapshotPluginTheme(option),
      });
    },
    [updateSettings],
  );
  const value = useMemo(() => ({ options, selected, select }), [options, selected, select]);

  // The first settings load changes appearance keys. Mount screens only after applying it
  // so startup does not destroy and recreate an already-visible workspace.
  if (!hasAppliedAppearance) return null;

  return (
    <ContributedThemesContext.Provider value={value}>
      <AppearanceSystemBars />
      {children}
    </ContributedThemesContext.Provider>
  );
}

export function useContributedThemes(): ContributedThemes {
  const themes = useContext(ContributedThemesContext);
  if (themes === null) throw new Error("useContributedThemes requires AppearanceProvider");
  return themes;
}
