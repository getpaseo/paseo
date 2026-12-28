import {
  IDENTITY_COLOR_NAMES,
  identityForeground,
  type IdentityColorName,
} from "@/styles/identity-colors";
import type { Theme } from "@/styles/theme";

export const foregroundIconColorMapping = (theme: Theme) => ({
  color: theme.colors.foreground,
});

export const mutedIconColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});

export const extraMutedIconColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundExtraMuted,
});

/**
 * One stable `uniProps` color mapping per identity color so `withUnistyles` glyphs repaint on
 * theme switches without React re-renders or per-render closure churn.
 */
const IDENTITY_ICON_COLOR_MAPPINGS: Record<IdentityColorName, (theme: Theme) => { color: string }> =
  Object.fromEntries(
    IDENTITY_COLOR_NAMES.map((color) => [
      color,
      (theme: Theme) => ({ color: identityForeground(color, theme.colorScheme) }),
    ]),
  ) as Record<IdentityColorName, (theme: Theme) => { color: string }>;

export function identityIconColorMapping(
  color: IdentityColorName | null,
): (theme: Theme) => { color: string } {
  return color ? IDENTITY_ICON_COLOR_MAPPINGS[color] : mutedIconColorMapping;
}
