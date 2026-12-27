import type { Theme } from "./theme";

/** One level above a page, keeping the reading canvas black or warm white. */
export function iosGroupColor(theme: Theme): string {
  return theme.colorScheme === "light" ? theme.colors.palette.white : theme.colors.surface2;
}
