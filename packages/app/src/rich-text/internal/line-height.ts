import type { Theme } from "@/styles/theme";

/** Height of one line of prompt text. A pill is sized to fit inside it. */
export function promptLineHeight(theme: Theme): number {
  return theme.fontSize.content * 1.4;
}
