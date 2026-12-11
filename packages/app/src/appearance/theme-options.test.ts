import { describe, expect, it } from "vitest";
import { darkTheme } from "@/styles/theme";
import { resolveThemeCatalog, resolveWindowChromeAppearance } from "./theme-catalog";
import type { PluginThemeOption } from "@/plugins/themes";

const PLUGIN_THEME: PluginThemeOption = {
  id: "catppuccin/theme/mocha",
  serverId: "host-a",
  name: "Catppuccin Mocha",
  swatch: "#1e1e2e",
  contribution: {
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
  },
  theme: darkTheme,
};

describe("resolveThemeCatalog", () => {
  it("leads with System followed by all built-in themes and plugin themes", () => {
    const selected: string[] = [];
    const options = resolveThemeCatalog({
      theme: "dark",
      pluginThemes: [PLUGIN_THEME],
      selectedPluginTheme: null,
      labelForBuiltIn: (name) => `label:${name}`,
      onSelectBuiltIn: (name) => selected.push(`built-in:${name}`),
      onSelectPlugin: (option) => selected.push(`plugin:${option.id}`),
    });

    expect(options.map((option) => option.id)).toEqual([
      "auto",
      "light",
      "dark",
      "zinc",
      "midnight",
      "claude",
      "ghostty",
      "nikus",
      "pureBlack",
      "catppuccin/theme/mocha",
    ]);
    expect(options.find((option) => option.selected)?.id).toBe("dark");
    options.find((option) => option.id === "pureBlack")?.select();
    options.find((option) => option.id === "catppuccin/theme/mocha")?.select();
    expect(selected).toEqual(["built-in:pureBlack", "plugin:catppuccin/theme/mocha"]);
  });

  it("marks the contributed plugin theme active when selected and falls back to System when missing", () => {
    const selected: string[] = [];
    const withPlugin = resolveThemeCatalog({
      theme: "plugin",
      pluginThemes: [PLUGIN_THEME],
      selectedPluginTheme: PLUGIN_THEME,
      labelForBuiltIn: (name) => name,
      onSelectBuiltIn: () => undefined,
      onSelectPlugin: () => undefined,
    });
    expect(withPlugin.filter((option) => option.selected).map((option) => option.id)).toEqual([
      "catppuccin/theme/mocha",
    ]);

    const missingPlugin = resolveThemeCatalog({
      theme: "plugin",
      pluginThemes: [],
      selectedPluginTheme: null,
      labelForBuiltIn: (name) => name,
      onSelectBuiltIn: (name) => selected.push(name),
      onSelectPlugin: () => undefined,
    });
    expect(missingPlugin.filter((option) => option.selected).map((option) => option.id)).toEqual([
      "auto",
    ]);
    missingPlugin.find((option) => option.id === "auto")?.select();
    expect(selected).toEqual(["auto"]);
  });

  it("maps auto and missing plugin fallback to system chrome appearance across Light -> Dark -> System", () => {
    expect(
      resolveWindowChromeAppearance({
        theme: "auto",
        hasContributedTheme: false,
        colorScheme: "light",
      }),
    ).toBe("system");
    expect(
      resolveWindowChromeAppearance({
        theme: "dark",
        hasContributedTheme: false,
        colorScheme: "dark",
      }),
    ).toBe("dark");
    // Switching back to System ("auto") while theme.colorScheme still reads "dark" must emit "system".
    expect(
      resolveWindowChromeAppearance({
        theme: "auto",
        hasContributedTheme: false,
        colorScheme: "dark",
      }),
    ).toBe("system");
    expect(
      resolveWindowChromeAppearance({
        theme: "plugin",
        hasContributedTheme: true,
        colorScheme: "dark",
      }),
    ).toBe("dark");
    expect(
      resolveWindowChromeAppearance({
        theme: "plugin",
        hasContributedTheme: false,
        colorScheme: "dark",
      }),
    ).toBe("system");
  });
});
