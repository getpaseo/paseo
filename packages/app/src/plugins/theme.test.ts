import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { QueryClient } from "@tanstack/react-query";
import type { PluginThemeContribution } from "@getpaseo/plugin";
import { describe, expect, it, vi } from "vitest";
import { darkTheme, lightTheme } from "@/styles/theme";
import { contrastRatio } from "@/utils/color";
import { collectPluginThemes, rememberPluginThemeHost, resolveContributedTheme } from "./themes";
import { buildPluginTheme, parsePluginThemeContribution } from "./themes/palette";
import { toPluginTheme } from "./theme";
import type { InstalledPlugin } from "./types";

const MOCHA: PluginThemeContribution = {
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

const MOCHA_FORK: PluginThemeContribution = {
  ...MOCHA,
  colors: { ...MOCHA.colors, background: "#11111b", accent: "#f5c2e7" },
};

const LATTE: PluginThemeContribution = {
  id: "latte",
  name: "Catppuccin Latte",
  appearance: "light",
  colors: {
    background: "#eff1f5",
    foreground: "#4c4f69",
    raised: "#e6e9ef",
    control: "#dce0e8",
    border: "#ccd0da",
    accent: "#8839ef",
    mutedForeground: "#6c6f85",
    ring: "#9ca0b0",
  },
};

function installed(serverId: string, themes: PluginThemeContribution[]): InstalledPlugin {
  return {
    id: "catppuccin",
    cleanup: () => undefined,
    serverId,
    clientBundle: serverId,
    lifetime: new AbortController(),
    locale: "en",
    i18n: new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} }),
    queryClient: new QueryClient(),
    paseo: {} as InstalledPlugin["paseo"],
    invoke: async () => undefined,
    subscribe: () => {
      throw new Error("Subscriptions are not used here");
    },
    settingsScreens: [],
    surfaces: [],
    sidebarViews: [],
    sidebarItems: { header: [], footer: [] },
    legacySidebarItems: [],
    workspaceRowBadgeItems: [],
    filePanels: [],
    composerItems: [],
    composerPillItems: [],
    newWorkspaceItems: [],
    workspacePanels: [],
    actions: [],
    keybindings: [],
    commandCenterItems: [],
    clientSlashCommands: [],
    assistantSelectionActions: [],
    attachmentSources: [],
    themes,
    timelineTransformers: [],
    timelineRenderers: [],
    notificationOpenHandlers: [],
    chatFooterItems: [],
  };
}

describe("toPluginTheme", () => {
  it("maps the app theme into the plugin color and fontSize tokens", () => {
    expect(toPluginTheme(lightTheme)).toEqual({
      colors: {
        surface0: lightTheme.colors.surface0,
        surface1: lightTheme.colors.surface1,
        surface2: lightTheme.colors.surface2,
        border: lightTheme.colors.border,
        foreground: lightTheme.colors.foreground,
        foregroundMuted: lightTheme.colors.foregroundMuted,
        accent: lightTheme.colors.accent,
        accentForeground: lightTheme.colors.accentForeground,
        statusSuccess: lightTheme.colors.statusSuccess,
        statusWarning: lightTheme.colors.statusWarning,
        statusDanger: lightTheme.colors.statusDanger,
      },
      fontSize: {
        sm: lightTheme.fontSize.sm,
        base: lightTheme.fontSize.base,
        lg: lightTheme.fontSize.lg,
        xl: lightTheme.fontSize.xl,
        "2xl": lightTheme.fontSize["2xl"],
        "3xl": lightTheme.fontSize["3xl"],
        "4xl": lightTheme.fontSize["4xl"],
        content: lightTheme.fontSize.content,
        code: lightTheme.fontSize.code,
      },
    });
  });

  it("preserves scaled interface, content, and code font sizes", () => {
    const scaled = {
      ...lightTheme,
      fontSize: {
        ...lightTheme.fontSize,
        sm: 15,
        base: 18,
        lg: 21,
        xl: 23,
        "2xl": 26,
        "3xl": 28,
        "4xl": 33,
        content: 20,
        code: 16,
      },
    };
    expect(toPluginTheme(scaled).fontSize).toEqual({
      sm: 15,
      base: 18,
      lg: 21,
      xl: 23,
      "2xl": 26,
      "3xl": 28,
      "4xl": 33,
      content: 20,
      code: 16,
    });
  });
});

describe("plugin theme palettes", () => {
  it("expands a contributed palette onto the semantic and terminal tokens", () => {
    const option = collectPluginThemes([installed("host-a", [MOCHA])], new Set(["host-a"]))[0];
    const theme = option.theme;

    expect(theme.colorScheme).toBe("dark");
    expect(theme.colors).toMatchObject({
      surface0: "#1e1e2e",
      surface1: "#313244",
      surface2: "#45475a",
      surfaceSidebar: "#1e1e2e",
      foreground: "#cdd6f4",
      foregroundMuted: "#a6adc8",
      border: "#45475a",
      accent: "#cba6f7",
      accentBright: "#cba6f7",
      accentForeground: "#1e1e2e",
      ring: "#6c7086",
      terminal: {
        background: "#1e1e2e",
        foreground: "#cdd6f4",
        cursor: "#cdd6f4",
        cursorAccent: "#1e1e2e",
        black: "#45475a",
        brightBlack: "#6c7086",
      },
    });
  });

  it("carries the accent on the foreground when no accent is given", () => {
    const { accent: _accent, ...colors } = MOCHA.colors;
    const contribution = { ...MOCHA, colors };
    const theme = collectPluginThemes([installed("host-a", [contribution])], new Set(["host-a"]))[0]
      .theme;

    expect(theme.colors.accent).toBe("#cdd6f4");
    expect(theme.colors.accentBright).toBe("#cdd6f4");
  });

  it("keeps the status and syntax tokens the built-in dark themes use", () => {
    const theme = collectPluginThemes([installed("host-a", [MOCHA])], new Set(["host-a"]))[0].theme;

    expect(theme.colors.statusDanger).toBe(darkTheme.colors.statusDanger);
    expect(theme.colors.syntax).toEqual(darkTheme.colors.syntax);
  });

  it("derives a complete light theme from the same palette contract", () => {
    const theme = collectPluginThemes([installed("host-a", [LATTE])], new Set(["host-a"]))[0].theme;

    expect(theme.colorScheme).toBe("light");
    expect(theme.colors).toMatchObject({
      surface0: "#eff1f5",
      surface1: "#e6e9ef",
      surface2: "#dce0e8",
      surfaceSidebar: "#dce0e8",
      foreground: "#4c4f69",
      border: "#ccd0da",
      accent: "#8839ef",
      ring: "#9ca0b0",
      terminal: {
        background: "#eff1f5",
        foreground: "#4c4f69",
        black: "#4c4f69",
      },
    });
    expect(theme.colors.statusDanger).toBe(lightTheme.colors.statusDanger);
    expect(theme.colors.syntax).toEqual(lightTheme.colors.syntax);
  });
});

function withColors(
  contribution: PluginThemeContribution,
  colors: Partial<PluginThemeContribution["colors"]>,
): PluginThemeContribution {
  return { ...contribution, colors: { ...contribution.colors, ...colors } };
}

// A role only drives what it is named for. `ring` once filled the neutral fill, tertiary text and
// the light selected row, and `border` once filled the neutral fill, so a theme tuning either for
// its own purpose repainted unrelated surfaces.
describe("plugin theme roles", () => {
  it("derives selected text against an overridden selected surface", () => {
    const colors = buildPluginTheme(withColors(MOCHA, { sidebarSelected: "#68687c" })).colors;
    expect(colors.surfaceSidebarSelected).toBe("#68687c");
    expect(
      contrastRatio(colors.foregroundSidebarSelected, colors.surfaceSidebarSelected),
    ).toBeGreaterThanOrEqual(2.5);
  });

  it("uses an explicit tertiary color unchanged on sidebar states", () => {
    const colors = buildPluginTheme(withColors(MOCHA, { foregroundExtraMuted: "#123456" })).colors;
    expect(colors.foregroundSidebarHover).toBe("#123456");
    expect(colors.foregroundSidebarSelected).toBe("#123456");
  });

  it("keeps explicit semantic colors independent of ring and border", () => {
    const overrides = {
      sidebarHover: "#111111",
      sidebarSelected: "#222222",
      surface3: "#333333",
      surface4: "#444444",
      foregroundExtraMuted: "#aaaaaa",
    };
    const before = buildPluginTheme(withColors(MOCHA, overrides)).colors;
    const after = buildPluginTheme(
      withColors(MOCHA, { ...overrides, ring: "#ff0000", border: "#00ff00" }),
    ).colors;
    for (const role of [
      "surfaceSidebarHover",
      "surfaceSidebarSelected",
      "surface3",
      "surface4",
      "foregroundExtraMuted",
      "foregroundSidebarHover",
      "foregroundSidebarSelected",
    ] as const) {
      expect(after[role]).toBe(before[role]);
    }
  });
  it.each([
    ["sidebarHover", "surfaceSidebarHover"],
    ["sidebarSelected", "surfaceSidebarSelected"],
    ["surface3", "surface3"],
    ["surface4", "surface4"],
    ["foregroundExtraMuted", "foregroundExtraMuted"],
  ] as const)("accepts and applies %s independently", (input, output) => {
    const contribution = withColors(MOCHA, { [input]: "#123456" });
    const parsed = parsePluginThemeContribution(contribution);
    const colors = buildPluginTheme({ ...contribution, colors: parsed.colors }).colors;
    expect(colors[output]).toBe("#123456");
    expect(() => parsePluginThemeContribution(withColors(MOCHA, { [input]: "no" }))).toThrow();
    const baseline = buildPluginTheme(MOCHA).colors;
    for (const other of [
      "surfaceSidebarHover",
      "surfaceSidebarSelected",
      "surface3",
      "surface4",
      "foregroundExtraMuted",
    ] as const) {
      if (other !== output) expect(colors[other]).toBe(baseline[other]);
    }
  });
  it.each([LATTE, MOCHA])("keeps `ring` out of surfaces and text in $name", (contribution) => {
    const base = buildPluginTheme(contribution).colors;
    const changed = buildPluginTheme(withColors(contribution, { ring: "#ff0000" })).colors;

    expect(changed.ring).toBe("#ff0000");
    expect(changed.terminal.brightBlack).toBe("#ff0000");
    for (const token of [
      "surface3",
      "surface4",
      "foregroundExtraMuted",
      "foregroundSidebarHover",
      "foregroundSidebarSelected",
      "surfaceSidebar",
      "surfaceSidebarHover",
      "surfaceSidebarSelected",
    ] as const) {
      expect(changed[token], token).toBe(base[token]);
    }
  });

  it.each([LATTE, MOCHA])("keeps `border` out of the neutral fill in $name", (contribution) => {
    const base = buildPluginTheme(contribution).colors;
    const changed = buildPluginTheme(withColors(contribution, { border: "#ff0000" })).colors;

    expect(changed.border).toBe("#ff0000");
    expect(changed.surface3).toBe(base.surface3);
    expect(changed.surface4).toBe(base.surface4);
  });

  it("builds a theme from colors that carry an alpha channel", () => {
    const theme = buildPluginTheme(
      withColors(MOCHA, {
        background: "#1e1e2eff",
        foreground: "#cdd6f4ff",
        mutedForeground: "#a6adc8ff",
      }),
    );

    expect(theme.colors.surface3).toBe(buildPluginTheme(MOCHA).colors.surface3);
  });

  it("paints the sidebar with `sidebar` when the theme gives one", () => {
    const withSidebar = buildPluginTheme(withColors(MOCHA, { sidebar: "#11111b" })).colors;

    expect(withSidebar.surfaceSidebar).toBe("#11111b");
    expect(withSidebar.surfaceSidebarHover).not.toBe("#11111b");
    expect(withSidebar.surfaceSidebarSelected).not.toBe(withSidebar.surfaceSidebarHover);
  });

  it("leaves the sidebar where it was when the theme gives none", () => {
    expect(buildPluginTheme(MOCHA).colors.surfaceSidebar).toBe(MOCHA.colors.background);
    expect(buildPluginTheme(LATTE).colors.surfaceSidebar).toBe(LATTE.colors.control);
  });

  it("accepts an optional hex `sidebar`, rejects invalid colors, and warns/strips unknown keys", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(parsePluginThemeContribution(withColors(MOCHA, { sidebar: "#11111b" }))).toMatchObject(
        {
          colors: { sidebar: "#11111b" },
        },
      );
      expect(() =>
        parsePluginThemeContribution(withColors(MOCHA, { sidebar: "darker" })),
      ).toThrow();
      const parsed = parsePluginThemeContribution({
        ...MOCHA,
        futureField: "ignored",
        colors: { ...MOCHA.colors, unknownColor: "#000000" },
      });
      expect(parsed).toEqual(MOCHA);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });
});

const SUPPORTED = new Set(["host-a", "host-b", "host-z"]);

describe("collectPluginThemes", () => {
  it("coalesces the same contribution across hosts", () => {
    const options = collectPluginThemes(
      [installed("host-a", [MOCHA]), installed("host-b", [MOCHA])],
      new Set(["host-a", "host-b"]),
    );

    expect(options.map((option) => option.id)).toEqual(["catppuccin/theme/mocha"]);
  });

  // COMPAT(pluginThemes): a daemon without the capability keeps `addTheme` in the server bundle
  // it compiles, so its themes are not offered at all.
  it("drops themes from a host that predates the pluginThemes capability", () => {
    expect(collectPluginThemes([installed("old-host", [MOCHA])], new Set())).toEqual([]);
  });

  it("keeps themes from the supported host when one peer is too old", () => {
    const options = collectPluginThemes(
      [installed("new-host", [MOCHA]), installed("old-host", [MOCHA])],
      new Set(["new-host"]),
    );

    expect(options.map((option) => option.id)).toEqual(["catppuccin/theme/mocha"]);
  });

  // Two hosts, same plugin and theme id, different palettes. The picked host has to survive a peer
  // connecting or dropping, or the app repaints with no settings change. The remembered host is
  // module state, so this runs the whole sequence in one test rather than leaning on test order.
  it("pins the palette to the picked host across peer connect and disconnect", () => {
    const bothHosts = () =>
      collectPluginThemes(
        [installed("host-a", [MOCHA]), installed("host-z", [MOCHA_FORK])],
        SUPPORTED,
      );

    const beforePick = bothHosts();
    expect(beforePick).toHaveLength(1);
    expect(beforePick[0]?.serverId).toBe("host-a");
    expect(beforePick[0]?.theme.colors.surface0).toBe("#1e1e2e");

    const onlyHostZ = collectPluginThemes([installed("host-z", [MOCHA_FORK])], SUPPORTED);
    expect(onlyHostZ[0]).toBeDefined();
    rememberPluginThemeHost(onlyHostZ[0]);

    const afterPick = bothHosts();
    expect(afterPick).toHaveLength(1);
    expect(afterPick[0]?.serverId).toBe("host-z");
    expect(afterPick[0]?.theme.colors.surface0).toBe("#11111b");

    const withoutHostZ = collectPluginThemes([installed("host-a", [MOCHA])], SUPPORTED);
    expect(withoutHostZ[0]?.serverId).toBe("host-a");
    expect(withoutHostZ[0]?.theme.colors.surface0).toBe("#1e1e2e");
  });

  it("prefers an explicit preferredHost synchronously over an earlier peer host", () => {
    const options = collectPluginThemes(
      [installed("host-a", [MOCHA]), installed("host-z", [MOCHA_FORK])],
      SUPPORTED,
      { id: "catppuccin/theme/mocha", serverId: "host-z" },
    );

    expect(options).toHaveLength(1);
    expect(options[0]?.serverId).toBe("host-z");
    expect(options[0]?.theme.colors.surface0).toBe("#11111b");
  });
});

const MOCHA_ID = "catppuccin/theme/mocha";
const STORED_MOCHA = { id: MOCHA_ID, serverId: "host-a", contribution: MOCHA };

describe("resolveContributedTheme", () => {
  // Plugin themes arrive with a host's plugin catalog, seconds after start on a slow connection.
  it("keeps the stored theme while its host catalog is loading", () => {
    expect(
      resolveContributedTheme({
        pluginThemeId: MOCHA_ID,
        options: [],
        stored: STORED_MOCHA,
        storedHostReady: false,
        storedHostRemoved: false,
      }),
    ).toEqual({ selected: null, snapshot: STORED_MOCHA });
  });

  // A disconnected host's plugins are removed until it reconnects and sends its catalog again.
  it("keeps the stored theme while its host reconnects even when another host is loaded", () => {
    expect(
      resolveContributedTheme({
        pluginThemeId: MOCHA_ID,
        options: [],
        stored: STORED_MOCHA,
        storedHostReady: false,
        storedHostRemoved: false,
      }),
    ).toEqual({ selected: null, snapshot: STORED_MOCHA });
  });

  it("drops the stored theme once its host catalog reaches ready without it", () => {
    expect(
      resolveContributedTheme({
        pluginThemeId: MOCHA_ID,
        options: [],
        stored: STORED_MOCHA,
        storedHostReady: true,
        storedHostRemoved: false,
      }),
    ).toEqual({ selected: null, snapshot: null });
  });

  it("drops the stored theme once the hydrated host list no longer includes its host", () => {
    expect(
      resolveContributedTheme({
        pluginThemeId: MOCHA_ID,
        options: [],
        stored: STORED_MOCHA,
        storedHostReady: false,
        storedHostRemoved: true,
      }),
    ).toEqual({ selected: null, snapshot: null });
  });

  it("drops a stored theme that belongs to another selection", () => {
    expect(
      resolveContributedTheme({
        pluginThemeId: "catppuccin/theme/latte",
        options: [],
        stored: STORED_MOCHA,
        storedHostReady: false,
        storedHostRemoved: false,
      }),
    ).toEqual({ selected: null, snapshot: null });
  });

  it("selects the live theme and keeps a stored snapshot that matches it", () => {
    const options = collectPluginThemes([installed("host-a", [MOCHA])], new Set(["host-a"]));
    const stored = structuredClone(STORED_MOCHA);

    const resolved = resolveContributedTheme({
      pluginThemeId: MOCHA_ID,
      options,
      stored,
      storedHostReady: true,
      storedHostRemoved: false,
    });

    expect(resolved.selected).toBe(options[0]);
    expect(resolved.snapshot).toBe(stored);
  });

  it("replaces the snapshot when the plugin changes the theme's palette", () => {
    const options = collectPluginThemes([installed("host-a", [MOCHA_FORK])], new Set(["host-a"]));

    const resolved = resolveContributedTheme({
      pluginThemeId: MOCHA_ID,
      options,
      stored: STORED_MOCHA,
      storedHostReady: true,
      storedHostRemoved: false,
    });

    expect(resolved.selected).toBe(options[0]);
    expect(resolved.snapshot).toEqual({
      id: MOCHA_ID,
      serverId: "host-a",
      contribution: MOCHA_FORK,
    });
  });

  // Two hosts can contribute the same theme id with different palettes; the one that answers
  // first must not repaint the app or overwrite the palette saved from the other.
  it("keeps the stored palette while its host loads and another host offers the same theme", () => {
    const options = collectPluginThemes([installed("host-z", [MOCHA_FORK])], SUPPORTED);

    expect(
      resolveContributedTheme({
        pluginThemeId: MOCHA_ID,
        options,
        stored: STORED_MOCHA,
        storedHostReady: false,
        storedHostRemoved: false,
      }),
    ).toEqual({ selected: null, snapshot: STORED_MOCHA });
  });

  // Synchronous host preference ensures the snapshot's host wins even if both hosts loaded before effects run.
  it("resolves to the stored snapshot's host once both hosts have loaded", () => {
    const stored = structuredClone(STORED_MOCHA);
    const options = collectPluginThemes(
      [installed("host-z", [MOCHA_FORK]), installed("host-a", [MOCHA])],
      SUPPORTED,
      stored,
    );

    const resolved = resolveContributedTheme({
      pluginThemeId: MOCHA_ID,
      options,
      stored,
      storedHostReady: true,
      storedHostRemoved: false,
    });

    expect(resolved.selected?.serverId).toBe("host-a");
    expect(resolved.snapshot).toBe(stored);
  });
});
