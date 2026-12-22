import { describe, expect, it } from "vitest";
import { contrastRatio, mixHexColors, paintHexOver } from "@/utils/color";
import { INSERT_FOCUS_STEP, deriveBorderFocus } from "./derive-colors";
import { THEME_OPTIONS, type Theme } from "./theme";

// `borderFocusStrong` is the focus border one step further toward the foreground, in every theme:
// a bit more present than a plain focused composer, which is what vim's Insert mode needs.

const themes: Array<{ name: string; theme: Theme }> = THEME_OPTIONS.flatMap((option) =>
  "theme" in option ? [{ name: option.name, theme: option.theme as Theme }] : [],
);

/** The color a translucent `rgba()` or hex token shows once painted over `surface`. */
function paintedOver(surface: string, token: string): string {
  if (token.startsWith("#")) return paintHexOver(surface, token);
  const [r, g, b, alpha] = (token.match(/[\d.]+/g) ?? []).map(Number);
  const ink = `#${[r, g, b].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
  return mixHexColors(surface, ink, alpha);
}

describe("borderFocusStrong", () => {
  it("sits one step past the focus border on the composer's surface, in every built-in theme", () => {
    expect(themes.length).toBeGreaterThan(1);
    for (const { name, theme } of themes) {
      const { colors } = theme;
      const focus = contrastRatio(
        colors.surface1,
        paintedOver(colors.surface1, colors.borderFocus),
      );
      const strong = contrastRatio(
        colors.surface1,
        paintedOver(colors.surface1, colors.borderFocusStrong),
      );
      expect(strong / focus, name).toBeGreaterThan(INSERT_FOCUS_STEP - 0.02);
      expect(strong / focus, name).toBeLessThan(INSERT_FOCUS_STEP + 0.02);
    }
  });

  it("stays translucent, as the focus border is", () => {
    for (const { name, theme } of themes) {
      expect(theme.colors.borderFocusStrong, name).toMatch(
        /^rgba\([\d.]+, [\d.]+, [\d.]+, [\d.]+\)$/,
      );
    }
  });

  it("steps an opaque focus border too, as a plugin theme supplies", () => {
    const opaqueFocus = "#9ca0b0";
    const stepped = deriveBorderFocus(
      opaqueFocus,
      "#4c4f69",
      "#e6e9ef",
      "#dce0e8",
      INSERT_FOCUS_STEP,
    );
    // Toward the foreground is away from the surface behind it, so it stands out more from there.
    expect(contrastRatio(stepped, "#e6e9ef")).toBeGreaterThan(
      contrastRatio(opaqueFocus, "#e6e9ef"),
    );
  });
});
