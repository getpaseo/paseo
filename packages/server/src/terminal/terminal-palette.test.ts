import { describe, expect, it } from "vitest";
import {
  formatColorSchemeReport,
  resolveTerminalPalette,
  terminalPalettesEqual,
} from "./terminal-palette.js";

describe("terminal palette", () => {
  it("falls back to dark defaults when defaultColors is omitted", () => {
    const palette = resolveTerminalPalette();
    expect(palette.foreground).toEqual({ red: 0xe6, green: 0xe6, blue: 0xe6 });
    expect(palette.background).toEqual({ red: 0x0b, green: 0x0b, blue: 0x0b });
    expect(palette.cursor).toEqual({ red: 0xe6, green: 0xe6, blue: 0xe6 });
    expect(palette.colorScheme).toBe("dark");
    expect(palette.colorFgBg).toBe("15;0");
  });

  it("resolves light theme colors and light COLORFGBG", () => {
    const palette = resolveTerminalPalette({
      foreground: "#1a1a1e",
      background: "#ffffff",
      cursor: "#1a1a1e",
    });
    expect(palette.foreground).toEqual({ red: 0x1a, green: 0x1a, blue: 0x1e });
    expect(palette.background).toEqual({ red: 0xff, green: 0xff, blue: 0xff });
    expect(palette.cursor).toEqual({ red: 0x1a, green: 0x1a, blue: 0x1e });
    expect(palette.colorScheme).toBe("light");
    expect(palette.colorFgBg).toBe("0;15");
  });

  it("defaults cursor to foreground when cursor is omitted", () => {
    const palette = resolveTerminalPalette({
      foreground: "#112233",
      background: "#fafafa",
    });
    expect(palette.cursor).toEqual({ red: 0x11, green: 0x22, blue: 0x33 });
    expect(palette.colorScheme).toBe("light");
    expect(palette.colorFgBg).toBe("0;15");
  });

  it("composites translucent hex colors over the displayed background", () => {
    const palette = resolveTerminalPalette({
      foreground: "#33669980",
      background: "#112233cc",
      cursor: "#abcdef40",
    });
    expect(palette.foreground).toEqual({ red: 0x22, green: 0x42, blue: 0x62 });
    expect(palette.background).toEqual({ red: 0x10, green: 0x1d, blue: 0x2b });
    expect(palette.cursor).toEqual({ red: 0x37, green: 0x49, blue: 0x5c });
    expect(palette.colorScheme).toBe("dark");
    expect(palette.colorFgBg).toBe("15;0");
  });

  it("expands 3-digit and 4-digit hex shorthands", () => {
    const palette = resolveTerminalPalette({
      foreground: "#123",
      background: "#fff",
      cursor: "#f008",
    });
    expect(palette.foreground).toEqual({ red: 0x11, green: 0x22, blue: 0x33 });
    expect(palette.background).toEqual({ red: 0xff, green: 0xff, blue: 0xff });
    expect(palette.cursor).toEqual({ red: 0xff, green: 0x77, blue: 0x77 });
    expect(palette.colorScheme).toBe("light");
  });

  it("formats DSR 997 color-scheme reports for dark and light modes", () => {
    expect(formatColorSchemeReport("dark")).toBe("\x1b[?997;1n");
    expect(formatColorSchemeReport("light")).toBe("\x1b[?997;2n");
  });

  it("compares resolved palettes by displayed foreground, background, and cursor", () => {
    const lightA = resolveTerminalPalette({ foreground: "#1a1a1e", background: "#fff" });
    const lightB = resolveTerminalPalette({
      foreground: "#1A1A1E",
      background: "#ffffff",
      cursor: "#1a1a1e",
    });
    const dark = resolveTerminalPalette({ foreground: "#fafafa", background: "#181b1a" });

    expect(terminalPalettesEqual(lightA, lightB)).toBe(true);
    expect(terminalPalettesEqual(lightA, dark)).toBe(false);
  });
});
