import type { TerminalTheme } from "../../components/terminal-emulator-contract";
import type { TerminalPalette } from "../../../../paseo-ghostty-terminal/src";
import { parseTerminalColor } from "../parse-terminal-color";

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

/** The theme as the 0xRRGGBB colors the native terminal takes. */
export function toTerminalPalette(theme: TerminalTheme): TerminalPalette {
  const rgb = (value: string, fallback: number) => parseTerminalColor(value, fallback) & 0xffffff;
  const foreground = rgb(theme.foreground, 0xfafafa);
  return {
    foreground,
    background: rgb(theme.background, 0x181b1a),
    cursor: rgb(theme.cursor, foreground),
    ansi: ANSI_THEME_KEYS.map((key) => rgb(theme[key], 0x000000)),
  };
}
