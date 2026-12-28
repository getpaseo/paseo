import type { TerminalTheme } from "../components/terminal-emulator-contract";

/** The theme colors of ANSI indices 0 to 15, in order. */
const ANSI_THEME_KEYS = [
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "brightBlack",
  "brightRed",
  "brightGreen",
  "brightYellow",
  "brightBlue",
  "brightMagenta",
  "brightCyan",
  "brightWhite",
] as const;

function argb(input: { alpha: number; red: number; green: number; blue: number }): number {
  const channel = (value: number) => Math.max(0, Math.min(255, Math.round(value)));
  return (
    ((channel(input.alpha) << 24) |
      (channel(input.red) << 16) |
      (channel(input.green) << 8) |
      channel(input.blue)) >>>
    0
  );
}

/** Parses the CSS color forms terminal themes use: `#rgb`, `#rrggbb`, `#rrggbbaa`, `rgb()`, `rgba()`. */
export function parseTerminalColor(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const color = value.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(color)?.[1];
  if (hex) {
    const digits = hex.length === 3 ? [...hex].map((digit) => digit + digit).join("") : hex;
    const channel = (offset: number) => Number.parseInt(digits.slice(offset, offset + 2), 16);
    return argb({
      alpha: digits.length === 8 ? channel(6) : 255,
      red: channel(0),
      green: channel(2),
      blue: channel(4),
    });
  }
  const functional = /^rgba?\(([^)]*)\)$/.exec(color)?.[1];
  if (functional) {
    const parts = functional
      .split(/[\s,/]+/)
      .filter(Boolean)
      .map(Number);
    if (parts.length >= 3 && parts.every((part) => Number.isFinite(part))) {
      return argb({
        alpha: parts.length >= 4 ? parts[3] * 255 : 255,
        red: parts[0],
        green: parts[1],
        blue: parts[2],
      });
    }
  }
  return fallback;
}

/** A theme's colors as ARGB, with a default for each one it cannot give. */
export function resolveTerminalThemeColors(theme: TerminalTheme) {
  const foreground = parseTerminalColor(theme.foreground, 0xfffafafa);
  return {
    foreground,
    background: parseTerminalColor(theme.background, 0xff181b1a),
    cursor: parseTerminalColor(theme.cursor, foreground),
    /** ANSI indices 0 to 15. */
    ansi: ANSI_THEME_KEYS.map((key) => parseTerminalColor(theme[key], 0xff000000)),
  };
}
