import { describe, expect, it } from "vitest";
import type { PluginThemeContribution } from "@getpaseo/plugin";
import { buildPluginTheme } from "@/plugins/themes/palette";
import { contrastRatio, mixHexColors, paintHexOver } from "@/utils/color";
import { darkPureBlackTheme, THEME_OPTIONS, type Theme } from "./theme";

// Palettes of the plugin themes users run into: Catppuccin (the e2e fixture) and
// @mousebomb/paseo-solarized 0.1.1, the palette behind issue #7471.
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

const SOLARIZED_LIGHT: PluginThemeContribution = {
  id: "solarized-light",
  name: "Solarized Light",
  appearance: "light",
  colors: {
    background: "#fdf6e3",
    foreground: "#657b83",
    raised: "#eee8d5",
    control: "#eee8d5",
    border: "#e6e0cd",
    accent: "#cb4b16",
    mutedForeground: "#839496",
    ring: "#586e75",
  },
};

const SOLARIZED_DARK: PluginThemeContribution = {
  id: "solarized-dark",
  name: "Solarized Dark",
  appearance: "dark",
  colors: {
    background: "#002b36",
    foreground: "#839496",
    raised: "#073642",
    control: "#073642",
    border: "#073642",
    accent: "#268bd2",
    mutedForeground: "#586e75",
    ring: "#93a1a1",
  },
};

const TRANSLUCENT_DARK: PluginThemeContribution = {
  id: "translucent-dark",
  name: "Translucent Dark",
  appearance: "dark",
  colors: {
    background: "#101010",
    foreground: "#fafafa",
    raised: "#161616",
    control: "#222222",
    border: "#ffffff20",
    mutedForeground: "#a1a1aa",
    ring: "#52525b",
  },
};

const TRANSLUCENT_LIGHT: PluginThemeContribution = {
  id: "translucent-light",
  name: "Translucent Light",
  appearance: "light",
  colors: {
    background: "#ffffff",
    foreground: "#1a1a1e",
    raised: "#fafafa",
    control: "#f4f4f5",
    border: "#00000018",
    mutedForeground: "#71717a",
    ring: "#a1a1aa",
  },
};

const TRANSLUCENT_HIGH_CONTRAST_CONTROL: PluginThemeContribution = {
  id: "translucent-high-contrast-control",
  name: "Translucent High-Contrast Control",
  appearance: "dark",
  colors: {
    background: "#101010",
    foreground: "#fafafa",
    raised: "#161616",
    control: "#444444",
    border: "#ffffff20",
    mutedForeground: "#a1a1aa",
    ring: "#52525b",
  },
};

const OPAQUE_HIGH_CONTRAST_CONTROL: PluginThemeContribution = {
  id: "opaque-high-contrast-control",
  name: "Opaque High-Contrast Control",
  appearance: "dark",
  colors: {
    background: "#101010",
    foreground: "#fafafa",
    raised: "#161616",
    control: "#444444",
    border: "#333333",
    mutedForeground: "#a1a1aa",
    ring: "#52525b",
  },
};

const themes: Array<{ name: string; theme: Theme }> = [
  ...THEME_OPTIONS.flatMap((option) =>
    "theme" in option ? [{ name: option.name, theme: option.theme as Theme }] : [],
  ),
  ...[
    LATTE,
    MOCHA,
    SOLARIZED_LIGHT,
    SOLARIZED_DARK,
    TRANSLUCENT_DARK,
    TRANSLUCENT_LIGHT,
    TRANSLUCENT_HIGH_CONTRAST_CONTROL,
    OPAQUE_HIGH_CONTRAST_CONTROL,
  ].map((contribution) => ({
    name: `plugin ${contribution.name}`,
    theme: buildPluginTheme(contribution),
  })),
];

// Contrast floors. A state is a fixed step from the surface it sits on; the built-in Paseo dark
// and Light themes sit at about 1.11/1.25 and 1.15/1.35.
const HOVER_STEP = 1.08;
const SELECTED_STEP = 1.2;
const SELECTED_OVER_HOVER_STEP = 1.04;
// Text on a selected row may cost at most 40% of the legibility the theme gives its own text, and
// never drops below the floor for large UI text.
const SELECTED_TEXT_KEEPS = 0.6;
const SELECTED_TEXT_FLOOR = 2.5;
const NEUTRAL_FILL_STEP = 1.2;
const NEUTRAL_FILL_TEXT_FLOOR = 3;
const TERTIARY_TEXT_FLOOR = 2.5;
// A tree guide is one quiet line in every theme. Trees also sit on the page, a workspace pane and
// a hovered row, and the line has to stay a line on all of them.
const TREE_GUIDE_STEP = { dark: 1.35, light: 1.47 };
const TREE_GUIDE_FLOOR = 1.18;
// The bright hues are dim on a cream or white background by design; the floor only has to catch a
// color that disappears.
const TERMINAL_COLOR_FLOOR = 1.5;
// Plugin themes supply an explicit `borderAccent` and step `borderFocus` 1.30x toward `foreground`;
// 8-bit rounding lands around 1.29x. Built-in themes derive all 3 translucent rungs directly.
const PLUGIN_BORDER_FOCUS_STEP_FLOOR = 1.28;
const BUILTIN_BORDER_FOCUS_OVER_ACCENT_FLOOR = 1.15;
const BORDER_BAND = { min: 1.075, max: 1.135 } as const;
const BORDER_ACCENT_BAND = { min: 1.14, max: 1.24 } as const;
const BORDER_FOCUS_BAND = { min: 1.3, max: 1.55 } as const;

/** The color a translucent `rgba()` or hex token shows once painted over `surface`. */
function paintedOver(surface: string, token: string): string {
  if (token.startsWith("#")) return paintHexOver(surface, token);
  const [r, g, b, alpha] = (token.match(/[\d.]+/g) ?? []).map(Number);
  const ink = `#${[r, g, b].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
  return mixHexColors(surface, ink, alpha);
}

it("keeps Solarized Dark's selected workspace timestamp readable", () => {
  const { colors } = buildPluginTheme(SOLARIZED_DARK);
  expect(
    contrastRatio(colors.foregroundSidebarSelected, colors.surfaceSidebarSelected),
  ).toBeGreaterThanOrEqual(2.5);
});

describe.each(themes)("$name", ({ theme }) => {
  const colors = theme.colors;

  it("separates a hovered and a selected sidebar row from the sidebar", () => {
    expect(contrastRatio(colors.surfaceSidebar, colors.surfaceSidebarHover)).toBeGreaterThanOrEqual(
      HOVER_STEP,
    );
    expect(
      contrastRatio(colors.surfaceSidebar, colors.surfaceSidebarSelected),
    ).toBeGreaterThanOrEqual(SELECTED_STEP);
    expect(
      contrastRatio(colors.surfaceSidebarHover, colors.surfaceSidebarSelected),
    ).toBeGreaterThanOrEqual(SELECTED_OVER_HOVER_STEP);
  });

  it("separates a hovered and a selected page row from the page", () => {
    expect(contrastRatio(colors.surface0, colors.surfaceHover)).toBeGreaterThanOrEqual(HOVER_STEP);
    expect(contrastRatio(colors.surface0, colors.surfaceSelected)).toBeGreaterThanOrEqual(
      SELECTED_STEP,
    );
    expect(contrastRatio(colors.surfaceHover, colors.surfaceSelected)).toBeGreaterThanOrEqual(
      SELECTED_OVER_HOVER_STEP,
    );
  });

  it.each(["surfaceSidebar", "surfaceSidebarHover", "surfaceSidebarSelected"] as const)(
    "keeps interactionHighlight visible on %s",
    (surface) => {
      const painted = paintedOver(colors[surface], colors.interactionHighlight);
      expect(contrastRatio(colors[surface], painted)).toBeGreaterThanOrEqual(1.1);
    },
  );

  it("draws tree guides at the same strength on the sidebar", () => {
    const painted = paintedOver(colors.surfaceSidebar, colors.treeGuide);
    expect(contrastRatio(colors.surfaceSidebar, painted)).toBeCloseTo(
      TREE_GUIDE_STEP[theme.colorScheme],
      1,
    );
  });

  it.each(["surfaceSidebarHover", "surface0", "surfaceWorkspace"] as const)(
    "keeps tree guides visible on %s",
    (surface) => {
      const painted = paintedOver(colors[surface], colors.treeGuide);
      expect(contrastRatio(colors[surface], painted)).toBeGreaterThanOrEqual(TREE_GUIDE_FLOOR);
    },
  );

  it("keeps the selected row's title readable", () => {
    const onSidebar = contrastRatio(colors.foreground, colors.surfaceSidebar);
    const onSelected = contrastRatio(colors.foreground, colors.surfaceSidebarSelected);
    expect(onSelected).toBeGreaterThanOrEqual(SELECTED_TEXT_FLOOR);
    expect(onSelected).toBeGreaterThanOrEqual(onSidebar * SELECTED_TEXT_KEEPS);
    const onPage = contrastRatio(colors.foreground, colors.surface0);
    const onPageSelected = contrastRatio(colors.foreground, colors.surfaceSelected);
    expect(onPageSelected).toBeGreaterThanOrEqual(SELECTED_TEXT_FLOOR);
    expect(onPageSelected).toBeGreaterThanOrEqual(onPage * SELECTED_TEXT_KEEPS);
  });

  it("keeps the neutral fill apart from the page and readable under text", () => {
    expect(contrastRatio(colors.surface0, colors.surface3)).toBeGreaterThanOrEqual(
      NEUTRAL_FILL_STEP,
    );
    expect(contrastRatio(colors.foreground, colors.surface3)).toBeGreaterThanOrEqual(
      NEUTRAL_FILL_TEXT_FLOOR,
    );
    expect(contrastRatio(colors.surface3, colors.surface4)).toBeGreaterThanOrEqual(1.15);
  });

  it("derives readable hover fills for accent and destructive controls", () => {
    expect(contrastRatio(colors.accent, colors.accentHover)).toBeGreaterThanOrEqual(1.15);
    expect(contrastRatio(colors.accentHover, colors.accentForeground)).toBeGreaterThanOrEqual(
      Math.min(3, contrastRatio(colors.accent, colors.accentForeground)),
    );

    expect(contrastRatio(colors.destructive, colors.destructiveHover)).toBeGreaterThanOrEqual(1.15);
    expect(
      contrastRatio(colors.destructiveHover, colors.destructiveForeground),
    ).toBeGreaterThanOrEqual(
      Math.min(3, contrastRatio(colors.destructive, colors.destructiveForeground)),
    );
  });

  it("steps focus borders cleanly above resting borders and field surfaces", () => {
    const fieldSurface = paintedOver(colors.surface0, colors.surface1);
    const controlSurface = paintedOver(colors.surface0, colors.surface2);
    const paintedBorderAccent = paintedOver(fieldSurface, colors.borderAccent);
    const paintedBorderOnControl = paintedOver(controlSurface, colors.border);
    const paintedFocusOnField = paintedOver(fieldSurface, colors.borderFocus);
    const paintedFocusOnControl = paintedOver(controlSurface, colors.borderFocus);
    const paintedFocusOnPage = paintedOver(colors.surface0, colors.borderFocus);

    expect(contrastRatio(paintedBorderAccent, paintedFocusOnField)).toBeGreaterThanOrEqual(
      BUILTIN_BORDER_FOCUS_OVER_ACCENT_FLOOR,
    );
    expect(contrastRatio(colors.surface0, paintedFocusOnPage)).toBeGreaterThan(
      contrastRatio(colors.surface0, paintedOver(colors.surface0, colors.borderAccent)),
    );
    expect(contrastRatio(colors.surface0, paintedFocusOnPage)).toBeGreaterThan(
      contrastRatio(colors.surface0, paintedOver(colors.surface0, colors.border)),
    );
    expect(contrastRatio(controlSurface, paintedFocusOnControl)).toBeGreaterThanOrEqual(
      PLUGIN_BORDER_FOCUS_STEP_FLOOR,
    );
    expect(contrastRatio(controlSurface, paintedFocusOnControl)).toBeGreaterThan(
      contrastRatio(controlSurface, paintedBorderOnControl),
    );
    expect(contrastRatio(fieldSurface, paintedFocusOnField)).toBeLessThanOrEqual(2.5);
  });

  it("keeps terminal text readable on the terminal background", () => {
    const terminal = colors.terminal;
    const { background, ...palette } = terminal;
    // The whites and black are fills as often as text, so only the hues are held to a floor.
    for (const key of [
      "red",
      "green",
      "yellow",
      "blue",
      "magenta",
      "cyan",
      "brightRed",
      "brightGreen",
      "brightYellow",
      "brightBlue",
      "brightMagenta",
      "brightCyan",
    ] as const) {
      expect(contrastRatio(background, palette[key]), key).toBeGreaterThanOrEqual(
        TERMINAL_COLOR_FLOOR,
      );
    }
  });
});

describe.each(themes.filter(({ name }) => name.startsWith("plugin ")))(
  "$name derived text",
  ({ theme }) => {
    it("keeps tertiary text readable on the page", () => {
      expect(
        contrastRatio(theme.colors.surface0, theme.colors.foregroundExtraMuted),
      ).toBeGreaterThanOrEqual(TERTIARY_TEXT_FLOOR);
    });
    it("keeps passive text readable on hovered and selected sidebar rows", () => {
      expect(
        contrastRatio(theme.colors.foregroundSidebarHover, theme.colors.surfaceSidebarHover),
      ).toBeGreaterThanOrEqual(TERTIARY_TEXT_FLOOR);
      expect(
        contrastRatio(theme.colors.foregroundSidebarSelected, theme.colors.surfaceSidebarSelected),
      ).toBeGreaterThanOrEqual(TERTIARY_TEXT_FLOOR);
      expect(contrastRatio(theme.colors.surface0, theme.colors.foregroundExtraMuted)).toBeLessThan(
        contrastRatio(theme.colors.surface0, theme.colors.foreground),
      );
    });
    it("steps focus borders cleanly above explicit plugin borderAccent", () => {
      const { colors } = theme;
      const fieldSurface = paintedOver(colors.surface0, colors.surface1);
      const paintedBorderAccent = paintedOver(fieldSurface, colors.borderAccent);
      const paintedFocusOnField = paintedOver(fieldSurface, colors.borderFocus);
      expect(contrastRatio(paintedBorderAccent, paintedFocusOnField)).toBeGreaterThanOrEqual(
        PLUGIN_BORDER_FOCUS_STEP_FLOOR,
      );
    });
  },
);

describe("a plugin theme whose own text is quiet", () => {
  it("still separates the neutral fill from the page", () => {
    const { colors } = buildPluginTheme({
      ...MOCHA,
      colors: { ...MOCHA.colors, background: "#202020", foreground: "#6a6a6a" },
    });
    expect(contrastRatio(colors.surface0, colors.surface3)).toBeGreaterThanOrEqual(
      NEUTRAL_FILL_STEP,
    );
  });
});

describe("a plugin theme with body text between 3:1 and 3.8:1", () => {
  it("keeps the fill visible and lets text on it fall under 3:1", () => {
    const { colors } = buildPluginTheme({
      ...MOCHA,
      colors: { ...MOCHA.colors, background: "#202020", foreground: "#757575" },
    });
    expect(contrastRatio(colors.surface0, colors.foreground)).toBeLessThan(3.8);
    expect(contrastRatio(colors.surface0, colors.surface3)).toBeGreaterThanOrEqual(
      NEUTRAL_FILL_STEP,
    );
    expect(contrastRatio(colors.foreground, colors.surface3)).toBeLessThan(NEUTRAL_FILL_TEXT_FLOOR);
  });
});

describe("edge-case plugin accent hover fills", () => {
  it("flips hover direction when a dark theme uses pure white accent or a light theme uses pure black accent", () => {
    const whiteAccentDark = buildPluginTheme({
      ...MOCHA,
      colors: { ...MOCHA.colors, accent: "#ffffff" },
    });
    expect(
      contrastRatio(whiteAccentDark.colors.accent, whiteAccentDark.colors.accentHover),
    ).toBeGreaterThanOrEqual(1.15);

    const blackAccentLight = buildPluginTheme({
      ...LATTE,
      colors: { ...LATTE.colors, accent: "#000000" },
    });
    expect(
      contrastRatio(blackAccentLight.colors.accent, blackAccentLight.colors.accentHover),
    ).toBeGreaterThanOrEqual(1.15);
  });

  it("keeps translucent plugin accents distinct from their composited resting fill on hover", () => {
    const translucentWhiteDark = buildPluginTheme({
      ...MOCHA,
      colors: { ...MOCHA.colors, background: "#000000", accent: "#ffffffea" },
    });
    const restingPainted = paintHexOver(
      translucentWhiteDark.colors.surface0,
      translucentWhiteDark.colors.accent,
    );
    const hoveredPainted = paintHexOver(
      translucentWhiteDark.colors.surface0,
      translucentWhiteDark.colors.accentHover,
    );
    expect(contrastRatio(restingPainted, hoveredPainted)).toBeGreaterThanOrEqual(1.15);
  });
});

describe("built-in themes", () => {
  it.each(themes.filter(({ name }) => !name.startsWith("plugin ")))(
    "$name keeps a control hover visible on the workspace surface",
    ({ theme }) => {
      expect(
        contrastRatio(theme.colors.surfaceWorkspace, theme.colors.surface2),
      ).toBeGreaterThanOrEqual(1.09);
    },
  );

  it("keeps Pure Black upper surface ramp separated for highlights, keycaps, and meters", () => {
    const pureBlack = darkPureBlackTheme.colors;
    expect(contrastRatio(pureBlack.surfaceSelected, pureBlack.surface3)).toBeGreaterThanOrEqual(
      1.25,
    );
    expect(
      contrastRatio(paintedOver(pureBlack.surface0, pureBlack.borderAccent), pureBlack.surface3),
    ).toBeGreaterThanOrEqual(1.15);
    expect(contrastRatio(pureBlack.surface3, pureBlack.surface4)).toBeGreaterThanOrEqual(1.35);
  });

  it.each(themes.filter(({ name }) => !name.startsWith("plugin ")))(
    "$name derives a strictly monotonic 3-rung translucent border ladder across surfaces",
    ({ theme }) => {
      const { colors } = theme;
      expect(colors.border).toMatch(/^rgba\(/);
      expect(colors.borderAccent).toMatch(/^rgba\(/);
      expect(colors.borderFocus).toMatch(/^rgba\(/);

      for (const surface of ["surfaceSidebar", "surface0", "surface1"] as const) {
        const borderRatio = contrastRatio(
          colors[surface],
          paintedOver(colors[surface], colors.border),
        );
        const accentRatio = contrastRatio(
          colors[surface],
          paintedOver(colors[surface], colors.borderAccent),
        );
        const focusRatio = contrastRatio(
          colors[surface],
          paintedOver(colors[surface], colors.borderFocus),
        );

        expect(borderRatio, `${surface} border`).toBeGreaterThanOrEqual(BORDER_BAND.min);
        expect(borderRatio, `${surface} border`).toBeLessThanOrEqual(BORDER_BAND.max);
        expect(accentRatio, `${surface} borderAccent`).toBeGreaterThanOrEqual(
          BORDER_ACCENT_BAND.min,
        );
        expect(accentRatio, `${surface} borderAccent`).toBeLessThanOrEqual(BORDER_ACCENT_BAND.max);
        expect(focusRatio, `${surface} borderFocus`).toBeGreaterThanOrEqual(BORDER_FOCUS_BAND.min);
        expect(focusRatio, `${surface} borderFocus`).toBeLessThanOrEqual(BORDER_FOCUS_BAND.max);
      }

      for (const surface of ["surfaceSidebar", "surface0", "surface1", "surface2"] as const) {
        const borderRatio = contrastRatio(
          colors[surface],
          paintedOver(colors[surface], colors.border),
        );
        const accentRatio = contrastRatio(
          colors[surface],
          paintedOver(colors[surface], colors.borderAccent),
        );
        const focusRatio = contrastRatio(
          colors[surface],
          paintedOver(colors[surface], colors.borderFocus),
        );
        expect(borderRatio, `${surface} border < borderAccent`).toBeLessThan(accentRatio);
        expect(accentRatio, `${surface} borderAccent < borderFocus`).toBeLessThan(focusRatio);
      }
    },
  );

  it("paints Pure Black 3-rung border ladder to #0f0f0f, #161616, and #252525", () => {
    const pureBlack = darkPureBlackTheme.colors;
    expect(paintedOver(pureBlack.surfaceSidebar, pureBlack.border)).toBe("#0f0f0f");
    expect(paintedOver(pureBlack.surface0, pureBlack.border)).toBe("#0f0f0f");
    expect(paintedOver(pureBlack.surface0, pureBlack.borderAccent)).toBe("#161616");
    expect(paintedOver(pureBlack.surface0, pureBlack.borderFocus)).toBe("#252525");
  });
});
