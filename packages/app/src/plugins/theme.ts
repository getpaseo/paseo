import type { PluginTheme } from "@getpaseo/plugin";
import type { Theme } from "@/styles/theme";

export function toPluginTheme(theme: Theme): PluginTheme {
  return {
    appearance: theme.colorScheme,
    colors: {
      surface0: theme.colors.surface0,
      surface1: theme.colors.surface1,
      surface2: theme.colors.surface2,
      border: theme.colors.border,
      foreground: theme.colors.foreground,
      foregroundMuted: theme.colors.foregroundMuted,
      accent: theme.colors.accent,
      accentForeground: theme.colors.accentForeground,
      statusSuccess: theme.colors.statusSuccess,
      statusWarning: theme.colors.statusWarning,
      statusDanger: theme.colors.statusDanger,
    },
    fontSize: {
      sm: theme.fontSize.sm,
      base: theme.fontSize.base,
      lg: theme.fontSize.lg,
      xl: theme.fontSize.xl,
      "2xl": theme.fontSize["2xl"],
      "3xl": theme.fontSize["3xl"],
      "4xl": theme.fontSize["4xl"],
      content: theme.fontSize.content,
      code: theme.fontSize.code,
    },
  };
}
