import type { Theme } from "@/styles/theme";

/** Height of one line of composer text. */
export function composerLineHeight(theme: Theme): number {
  return theme.fontSize.content * 1.4;
}
