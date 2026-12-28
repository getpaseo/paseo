import type { TerminalTheme } from "../../components/terminal-emulator-contract";
import type { TerminalPalette } from "../../../../paseo-ghostty-terminal/src";
import { parseTerminalColor, resolveTerminalThemeColors } from "../terminal-colors";

/**
 * The theme as the colors the native terminal takes: 0xRRGGBB, but for the
 * selection tint, which is 0xAARRGGBB.
 */
export function toTerminalPalette(theme: TerminalTheme): TerminalPalette {
  const colors = resolveTerminalThemeColors(theme);
  const rgb = (argb: number) => argb & 0xffffff;
  return {
    foreground: rgb(colors.foreground),
    background: rgb(colors.background),
    cursor: rgb(colors.cursor),
    ansi: colors.ansi.map(rgb),
    selectionBackground: parseTerminalColor(theme.selectionBackground, 0x4dffffff),
    selectionForeground: rgb(parseTerminalColor(theme.selectionForeground, colors.foreground)),
  };
}
