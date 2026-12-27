import { describe, expect, it, vi } from "vitest";
import {
  darkNikusTheme,
  darkPureBlackTheme,
  darkTheme,
  FONT_SIZE,
  getNextThemePreference,
  lightTheme,
  THEME_OPTIONS,
} from "./theme";

describe("Typography scale", () => {
  it("names 14px as the default interface tier", () => {
    expect(FONT_SIZE).toEqual({
      code: 12,
      content: 15,
      sm: 12,
      base: 14,
      lg: 16,
      xl: 18,
      "2xl": 20,
      "3xl": 22,
      "4xl": 26,
    });
  });
});

describe("Theme catalog", () => {
  it("pairs warm white with pure black in the iOS system appearance", async () => {
    vi.resetModules();
    vi.doMock("@/constants/platform", () => ({ isIOS: true, isWeb: false }));
    try {
      const ios = await import("./theme");
      expect(ios.lightTheme.colors.surface0).toBe("#faf9f6");
      expect(ios.SYSTEM_DARK_THEMES.system).toBe(ios.darkPureBlackTheme);
      expect(ios.darkPureBlackTheme.colors.surface0).toBe("#000000");
    } finally {
      vi.doUnmock("@/constants/platform");
      vi.resetModules();
    }
  });

  it("owns the picker and shortcut order", () => {
    expect(THEME_OPTIONS.map((option) => option.name)).toEqual([
      "light",
      "dark",
      "system",
      "zinc",
      "midnight",
      "claude",
      "ghostty",
      "nikus",
      "pureBlack",
    ]);
    expect(getNextThemePreference("dark")).toBe("system");
    expect(getNextThemePreference("system")).toBe("zinc");
    expect(getNextThemePreference("pureBlack")).toBe("light");
  });

  it("cycles on from the older System look as it does from System", () => {
    expect(getNextThemePreference("auto")).toBe("zinc");
  });
});

describe("Pure black theme", () => {
  it("uses a pure black application and terminal background", () => {
    expect(darkPureBlackTheme.colors.surface0).toBe("#000000");
    expect(darkPureBlackTheme.colors.background).toBe("#000000");
    expect(darkPureBlackTheme.colors.terminal.background).toBe("#000000");
  });

  it("uses Paseo's muted green accent", () => {
    expect(darkPureBlackTheme.colors.accent).toBe("#20744A");
    expect(darkPureBlackTheme.colors.accentBright).toBe("#7ccba0");
  });

  it("steps its sidebar and page hover/selection off black and lifts surface3/surface4", () => {
    expect(darkPureBlackTheme.colors.surface1).toBe("#0a0a0a");
    expect(darkPureBlackTheme.colors.surface3).toBe("#303030");
    expect(darkPureBlackTheme.colors.surface4).toBe("#454545");
    expect(darkPureBlackTheme.colors.surfaceHover).toBe("#111111");
    expect(darkPureBlackTheme.colors.surfaceSelected).toBe("#1d1d1d");
    expect(darkPureBlackTheme.colors.surfaceSidebar).toBe("#000000");
    expect(darkPureBlackTheme.colors.surfaceSidebarHover).toBe("#111111");
    expect(darkPureBlackTheme.colors.surfaceSidebarSelected).toBe("#1d1d1d");
  });

  it("keeps ANSI black output readable on its zero-luminance terminal background", () => {
    expect(darkPureBlackTheme.colors.terminal.black).toBe("#595959");
    expect(darkPureBlackTheme.colors.terminal.brightBlack).toBe("#8a8a8a");
  });
});

describe("Nikus theme", () => {
  it("uses warm charcoal surfaces, warm cream text, and muted gold accent with dark foreground", () => {
    expect(darkNikusTheme.colors.surface0).toBe("#222222");
    expect(darkNikusTheme.colors.surface1).toBe("#262626");
    expect(darkNikusTheme.colors.surfaceSidebar).toBe("#222222");
    expect(darkNikusTheme.colors.foreground).toBe("#dad7cb");
    expect(darkNikusTheme.colors.foregroundMuted).toBe("#9b968c");
    expect(darkNikusTheme.colors.border).toMatch(/^rgba\(/);
    expect(darkNikusTheme.colors.accent).toBe("#e1cd81");
    expect(darkNikusTheme.colors.accentForeground).toBe("#1e1d1b");
  });
});

// Hover and selected are derived from the sidebar color. The values the default themes had when
// they were picked by eye are the reference: derivation lands within a few RGB units of them.
describe("Sidebar interaction surfaces", () => {
  function expectWithin(actual: string, expected: string, units: number) {
    const channels = (hex: string) =>
      [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
    const expectedChannels = channels(expected);
    channels(actual).forEach((channel, index) => {
      expect(Math.abs(channel - expectedChannels[index])).toBeLessThanOrEqual(units);
    });
  }

  it("keeps Light hover and selection where they were", () => {
    expectWithin(lightTheme.colors.surfaceSidebarHover, "#e4e4e7", 3);
    expectWithin(lightTheme.colors.surfaceSidebarSelected, "#d4d4d8", 3);
  });

  it("keeps Dark hover and selection where they were", () => {
    expectWithin(darkTheme.colors.surfaceSidebarHover, "#1e2120", 2);
    expectWithin(darkTheme.colors.surfaceSidebarSelected, "#272a29", 2);
  });

  it("derives Light and Dark page hover and selection states", () => {
    expectWithin(lightTheme.colors.surfaceHover, "#f3f3f4", 2);
    expectWithin(lightTheme.colors.surfaceSelected, "#e9e9eb", 2);
    expectWithin(darkTheme.colors.surfaceHover, "#222423", 1);
    expectWithin(darkTheme.colors.surfaceSelected, "#2b2d2c", 1);
  });
});

describe("Built-in light theme", () => {
  it("preserves its authored aliases and terminal contrast through the semantic builder", () => {
    expect(lightTheme.colors).toMatchObject({
      primary: "#18181b",
      primaryForeground: "#fafafa",
      destructiveForeground: "#ffffff",
      terminal: {
        black: "#1a1a1e",
        brightBlack: "#3f3f46",
      },
    });
  });
});
