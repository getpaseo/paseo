import type { TerminalTheme } from "../../components/terminal-emulator-contract";
import type { TerminalPalette } from "../../../../paseo-ghostty-terminal/src";
import { resolveTerminalThemeColors } from "../terminal-colors";

/** The theme as the 0xRRGGBB colors the native terminal takes. */
export function toTerminalPalette(theme: TerminalTheme): TerminalPalette {
  const colors = resolveTerminalThemeColors(theme);
  const rgb = (argb: number) => argb & 0xffffff;
  return {
    foreground: rgb(colors.foreground),
    background: rgb(colors.background),
    cursor: rgb(colors.cursor),
    ansi: colors.ansi.map(rgb),
  };
}
