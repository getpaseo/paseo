import { useHydrated } from "@tanstack/react-router";
import { Moon, Sun } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ghostControlClass, MenuRowContent, menuRowClass } from "~/components/controls";
import { useTheme } from "~/theme";

interface ThemeToggleProps {
  /** `icon` for headers and sidebars, `row` for drawer lists. Defaults to `icon`. */
  variant?: "icon" | "row";
}

/**
 * Switches between light and dark. Both glyphs render and CSS (`theme-dark-only` /
 * `theme-light-only`) shows the matching one before hydration, so first paint never flashes or
 * mismatches SSR.
 *
 * The icon shows the theme a press switches to; the row shows the current theme as its value.
 */
export function ThemeToggle({ variant = "icon" }: ThemeToggleProps) {
  const hydrated = useHydrated();
  const { t } = useTranslation();
  const { theme, toggleTheme } = useTheme();

  let label = t("theme.toggle");
  if (hydrated) {
    label = theme === "dark" ? t("theme.switchToLight") : t("theme.switchToDark");
  }

  if (variant === "row") {
    return (
      <button type="button" onClick={toggleTheme} aria-label={label} className={menuRowClass()}>
        <MenuRowContent
          label={t("theme.label")}
          value={theme === "dark" ? t("theme.dark") : t("theme.light")}
        >
          <Moon size={16} strokeWidth={1.75} className="theme-dark-only" />
          <Sun size={16} strokeWidth={1.75} className="theme-light-only" />
        </MenuRowContent>
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={toggleTheme}
      aria-label={label}
      title={label}
      className={ghostControlClass()}
    >
      <Sun size={16} strokeWidth={1.75} aria-hidden="true" className="theme-dark-only" />
      <Moon size={16} strokeWidth={1.75} aria-hidden="true" className="theme-light-only" />
    </button>
  );
}
