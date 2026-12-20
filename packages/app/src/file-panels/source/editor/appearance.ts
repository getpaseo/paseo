import type { Theme } from "@/styles/theme";
import type { EditorVisualTheme } from "./extensions.web";

/** The editor's colors and type, from the app theme. */
export function editorVisualTheme(theme: Theme): EditorVisualTheme {
  return {
    colorScheme: theme.colorScheme,
    background: theme.colors.surface0,
    foreground: theme.colors.foreground,
    cursor: theme.colors.terminal.cursor,
    cursorBlock: theme.colors.cursorBlock,
    cursorBlockDim: theme.colors.cursorBlockDim,
    foregroundMuted: theme.colors.foregroundMuted,
    border: theme.colors.border,
    selection: theme.colors.terminal.selectionBackground,
    monoFont: theme.fontFamily.mono,
    codeFontSize: theme.fontSize.code,
    syntax: theme.colors.syntax,
  };
}
