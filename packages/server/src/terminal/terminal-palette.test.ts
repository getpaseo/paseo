import { describe, expect, it } from "vitest";
import {
  formatColorSchemeChangeReport,
  formatColorSchemeReport,
  resolveTerminalPalette,
  terminalPalettesEqual,
} from "./terminal-palette.js";

describe("terminal palette", () => {
  it("returns undefined when defaultColors is omitted", () => {
    expect(resolveTerminalPalette()).toBeUndefined();
    expect(resolveTerminalPalette(undefined)).toBeUndefined();
  });

  it("resolves light theme colors", () => {
    const palette = resolveTerminalPalette({
      foreground: "#1a1a1e",
      background: "#ffffff",
      cursor: "#1a1a1e",
    });
    expect(palette).toEqual({
      foreground: { red: 0x1a, green: 0x1a, blue: 0x1e },
      background: { red: 0xff, green: 0xff, blue: 0xff },
      cursor: { red: 0x1a, green: 0x1a, blue: 0x1e },
      colorScheme: "light",
    });
  });

  it("defaults cursor to foreground when cursor is omitted", () => {
    const palette = resolveTerminalPalette({
      foreground: "#112233",
      background: "#fafafa",
    });
    expect(palette?.cursor).toEqual({ red: 0x11, green: 0x22, blue: 0x33 });
    expect(palette?.colorScheme).toBe("light");
  });

  it("composites translucent hex colors over the displayed background", () => {
    const palette = resolveTerminalPalette({
      foreground: "#33669980",
      background: "#112233cc",
      cursor: "#abcdef40",
    });
    expect(palette?.foreground).toEqual({ red: 0x22, green: 0x42, blue: 0x62 });
    expect(palette?.background).toEqual({ red: 0x10, green: 0x1d, blue: 0x2b });
    expect(palette?.cursor).toEqual({ red: 0x37, green: 0x49, blue: 0x5c });
    expect(palette?.colorScheme).toBe("dark");
  });

  it("expands 3-digit and 4-digit hex shorthands", () => {
    const palette = resolveTerminalPalette({
      foreground: "#123",
      background: "#fff",
      cursor: "#f008",
    });
    expect(palette?.foreground).toEqual({ red: 0x11, green: 0x22, blue: 0x33 });
    expect(palette?.background).toEqual({ red: 0xff, green: 0xff, blue: 0xff });
    expect(palette?.cursor).toEqual({ red: 0xff, green: 0x77, blue: 0x77 });
    expect(palette?.colorScheme).toBe("light");
  });

  it("formats DSR 997 color-scheme reports for dark and light modes", () => {
    expect(formatColorSchemeReport("dark")).toBe("\x1b[?997;1n");
    expect(formatColorSchemeReport("light")).toBe("\x1b[?997;2n");
  });

  it("emits a DEC 2031 report when transitioning from unknown palette to a known scheme", () => {
    const light = resolveTerminalPalette({ foreground: "#1a1a1e", background: "#ffffff" })!;
    expect(
      formatColorSchemeChangeReport({ previous: undefined, next: light, reportingEnabled: true }),
    ).toBe("\x1b[?997;2n");
    expect(
      formatColorSchemeChangeReport({ previous: undefined, next: light, reportingEnabled: false }),
    ).toBeUndefined();
  });

  it("compares resolved palettes including undefined", () => {
    const lightA = resolveTerminalPalette({ foreground: "#1a1a1e", background: "#fff" });
    const lightB = resolveTerminalPalette({
      foreground: "#1A1A1E",
      background: "#ffffff",
      cursor: "#1a1a1e",
    });
    const dark = resolveTerminalPalette({ foreground: "#fafafa", background: "#181b1a" });

    expect(terminalPalettesEqual(undefined, undefined)).toBe(true);
    expect(terminalPalettesEqual(undefined, dark)).toBe(false);
    expect(terminalPalettesEqual(lightA, lightB)).toBe(true);
    expect(terminalPalettesEqual(lightA, dark)).toBe(false);
  });
});
