import type { PluginThemeContribution } from "@getpaseo/plugin";
import { describe, expect, it } from "vitest";
import { DEFAULT_CLIENT_SETTINGS } from "@/hooks/use-settings/storage";
import { resolveInitialThemeFromSettings } from "./initial-theme.gpui";
import { darkClaudeTheme, darkPureBlackTheme, darkTheme, lightTheme } from "./theme";

const MOCHA_CONTRIBUTION: PluginThemeContribution = {
  id: "mocha",
  name: "Catppuccin Mocha",
  appearance: "dark",
  colors: {
    background: "#1e1e2e",
    foreground: "#cdd6f4",
    raised: "#313244",
    control: "#45475a",
    border: "#45475a",
    accent: "#cba6f7",
    mutedForeground: "#a6adc8",
    ring: "#6c7086",
  },
};

const LATTE_CONTRIBUTION: PluginThemeContribution = {
  id: "latte",
  name: "Catppuccin Latte",
  appearance: "light",
  colors: {
    background: "#eff1f5",
    foreground: "#4c4f69",
    raised: "#e6e9ef",
    control: "#ccd0da",
    border: "#bcc0cc",
    accent: "#8839ef",
    mutedForeground: "#6c6f85",
    ring: "#9ca0b0",
  },
};

describe("initial-theme.gpui", () => {
  it("resolves system theme to adaptive dark #000000 / light #ffffff", () => {
    const result = resolveInitialThemeFromSettings(DEFAULT_CLIENT_SETTINGS);

    expect(result.unistylesSettings).toEqual({ adaptiveThemes: true });
    expect(result.themes.dark.colors.surface0).toBe(darkPureBlackTheme.colors.surface0);
    expect(result.themes.dark.colors.surface0).toBe("#000000");
    expect(result.themes.light.colors.surface0).toBe(lightTheme.colors.surface0);
    expect(result.themes.light.colors.surface0).toBe("#ffffff");
  });

  it("resolves light theme without adaptive switching", () => {
    const result = resolveInitialThemeFromSettings({
      ...DEFAULT_CLIENT_SETTINGS,
      theme: "light",
    });

    expect(result.unistylesSettings).toEqual({ adaptiveThemes: false, initialTheme: "light" });
    expect(result.themes.light.colors.surface0).toBe("#ffffff");
  });

  it("resolves claude theme to darkClaude", () => {
    const result = resolveInitialThemeFromSettings({
      ...DEFAULT_CLIENT_SETTINGS,
      theme: "claude",
    });

    expect(result.unistylesSettings).toEqual({
      adaptiveThemes: false,
      initialTheme: "darkClaude",
    });
    expect(result.themes.darkClaude.colors.surface0).toBe(darkClaudeTheme.colors.surface0);
    expect(result.themes.darkClaude.colors.surface0).toBe("#1f1f1e");
  });

  it("resolves legacy auto theme to adaptive with #181B1A dark side", () => {
    const result = resolveInitialThemeFromSettings({
      ...DEFAULT_CLIENT_SETTINGS,
      theme: "auto",
    });

    expect(result.unistylesSettings).toEqual({ adaptiveThemes: true });
    expect(result.themes.dark.colors.surface0).toBe(darkTheme.colors.surface0);
    expect(result.themes.dark.colors.surface0).toBe("#181B1A");
  });

  it("resolves dark and light plugin theme snapshots when snapshot id matches pluginThemeId", () => {
    const darkResult = resolveInitialThemeFromSettings({
      ...DEFAULT_CLIENT_SETTINGS,
      theme: "plugin",
      pluginThemeId: "catppuccin/theme/mocha",
      pluginThemeSnapshot: {
        id: "catppuccin/theme/mocha",
        serverId: "host-a",
        contribution: MOCHA_CONTRIBUTION,
      },
    });
    expect(darkResult.unistylesSettings).toEqual({
      adaptiveThemes: false,
      initialTheme: "pluginDark",
    });
    expect(darkResult.themes.pluginDark.colors.surface0).toBe("#1e1e2e");

    const lightResult = resolveInitialThemeFromSettings({
      ...DEFAULT_CLIENT_SETTINGS,
      theme: "plugin",
      pluginThemeId: "catppuccin/theme/latte",
      pluginThemeSnapshot: {
        id: "catppuccin/theme/latte",
        serverId: "host-a",
        contribution: LATTE_CONTRIBUTION,
      },
    });
    expect(lightResult.unistylesSettings).toEqual({
      adaptiveThemes: false,
      initialTheme: "pluginLight",
    });
    expect(lightResult.themes.pluginLight.colors.surface0).toBe("#eff1f5");
  });

  it("falls back to system when plugin theme snapshot is missing or stale", () => {
    const missing = resolveInitialThemeFromSettings({
      ...DEFAULT_CLIENT_SETTINGS,
      theme: "plugin",
      pluginThemeId: "missing/theme/one",
      pluginThemeSnapshot: null,
    });
    expect(missing.unistylesSettings).toEqual({ adaptiveThemes: true });
    expect(missing.themes.dark.colors.surface0).toBe("#000000");

    const stale = resolveInitialThemeFromSettings({
      ...DEFAULT_CLIENT_SETTINGS,
      theme: "plugin",
      pluginThemeId: "other/theme/two",
      pluginThemeSnapshot: {
        id: "catppuccin/theme/mocha",
        serverId: "host-a",
        contribution: MOCHA_CONTRIBUTION,
      },
    });
    expect(stale.unistylesSettings).toEqual({ adaptiveThemes: true });
    expect(stale.themes.dark.colors.surface0).toBe("#000000");
  });

  it("patches appearance tokens into the initial themes", () => {
    const result = resolveInitialThemeFromSettings({
      ...DEFAULT_CLIENT_SETTINGS,
      theme: "claude",
      uiBaseFontSize: 16,
      codeFontSize: 14,
    });

    expect(result.themes.darkClaude.fontSize.base).toBe(16);
    expect(result.themes.darkClaude.fontSize.code).toBe(14);
    expect(result.themes.darkClaude.lineHeight.diff).toBe(21);
  });
});
