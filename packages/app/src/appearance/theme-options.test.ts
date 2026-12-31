import { describe, expect, it } from "vitest";
import { darkPureBlackTheme, darkTheme, lightTheme } from "@/styles/theme";
import {
  resolveThemeCatalog,
  resolveWindowChrome,
  resolveWindowChromeAppearance,
} from "./theme-catalog";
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
      "system",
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
      "system",
    ]);
    missingPlugin.find((option) => option.id === "system")?.select();
    expect(selected).toEqual(["system"]);
  });

  it.each([
    { theme: "system", selected: true, picks: "system", darkSide: darkPureBlackTheme },
    { theme: "light", selected: false, picks: "system", darkSide: darkPureBlackTheme },
    { theme: "auto", selected: true, picks: "auto", darkSide: darkTheme },
  ] as const)(
    "offers one System tile that picks $picks while $theme is saved",
    ({ theme, selected, picks, darkSide }) => {
      const picked: string[] = [];
      const systemTiles = resolveThemeCatalog({
        theme,
        pluginThemes: [],
        selectedPluginTheme: null,
        labelForBuiltIn: (name) => `label:${name}`,
        onSelectBuiltIn: (name) => picked.push(name),
        onSelectPlugin: () => undefined,
      }).filter((option) => option.colorScheme === null);

      expect(systemTiles).toHaveLength(1);
      expect(systemTiles[0]).toMatchObject({ id: "system", label: "label:system", selected });
      expect(systemTiles[0]?.previewTheme).toEqual({ light: lightTheme, dark: darkSide });
      systemTiles[0]?.select();
      expect(picked).toEqual([picks]);
    },
  );

  it("maps System and missing plugin fallback to system chrome appearance across Light -> Dark -> System", () => {
    expect(
      resolveWindowChromeAppearance({
        theme: "system",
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
    // Switching back to System while theme.colorScheme still reads "dark" must emit "system".
    for (const theme of ["system", "auto"] as const) {
      expect(
        resolveWindowChromeAppearance({ theme, hasContributedTheme: false, colorScheme: "dark" }),
      ).toBe("system");
    }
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

  it("resolves system dark/light background colors together with appearance", () => {
    expect(
      resolveWindowChrome({ theme: "system", hasContributedTheme: false, colorScheme: "light" }),
    ).toEqual({
      appearance: "system",
      darkBackgroundColor: "#000000",
      lightBackgroundColor: "#ffffff",
    });
    expect(
      resolveWindowChrome({ theme: "auto", hasContributedTheme: false, colorScheme: "dark" }),
    ).toEqual({
      appearance: "system",
      darkBackgroundColor: "#181B1A",
      lightBackgroundColor: "#ffffff",
    });
    expect(
      resolveWindowChrome({ theme: "plugin", hasContributedTheme: false, colorScheme: "dark" }),
    ).toEqual({
      appearance: "system",
      darkBackgroundColor: "#000000",
      lightBackgroundColor: "#ffffff",
    });
    expect(
      resolveWindowChrome({ theme: "light", hasContributedTheme: false, colorScheme: "light" }),
    ).toEqual({ appearance: "light" });
    expect(
      resolveWindowChrome({ theme: "claude", hasContributedTheme: false, colorScheme: "dark" }),
    ).toEqual({ appearance: "dark" });
    expect(
      resolveWindowChrome({ theme: "plugin", hasContributedTheme: true, colorScheme: "dark" }),
    ).toEqual({ appearance: "dark" });
  });
});
