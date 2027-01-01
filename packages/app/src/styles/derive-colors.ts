/**
 * The relationships between theme colors, stated once.
 *
 * A theme supplies places (a background, a sidebar) and identity (foreground, accent). What sits
 * on top of a place — its hover, its selected state, the neutral fill of a chip, the text one
 * notch quieter than muted — is a relationship, and is derived here so that no theme has to pick
 * it by eye and no plugin has to borrow another role's color to fill it.
 *
 * Every step is a WCAG contrast ratio from the color it starts at, moving toward the foreground.
 * A ratio keeps the step equally visible on every base; a lightness delta disappears near black.
 * The numbers come from the default themes: Paseo dark and Light.
 */
import {
  contrastRatio,
  isTranslucentHexColor,
  mixHexColors,
  paintHexOver,
  stepContrast,
  stepOklabContrast,
  translucentStep,
} from "@/utils/color";

export type ColorScheme = "light" | "dark";

const SURFACE_STATE_STEPS = {
  dark: { hover: 1.11, selected: 1.245 },
  light: { hover: 1.15, selected: 1.35 },
} as const;

// Light `surface0` sits at max luminance (`#ffffff`) and `surface3` sits at 1.27:1 (`#e4e4e7`).
// Stepping `surfaceSelected` to 1.35 would cross past `surface3` and invert match highlights and
// keycaps inside active rows; 1.11 / 1.21 keeps `surface0 < surfaceHover < surfaceSelected < surface3`.
const PAGE_SURFACE_STATE_STEPS = {
  dark: SURFACE_STATE_STEPS.dark,
  light: { hover: 1.11, selected: 1.21 },
} as const;

// The 1px line under each open folder in a tree, measured on the sidebar. It starts above the
// selected fill so a hovered row does not swallow it. Light needs the larger step to read as the
// same weight.
const TREE_GUIDE_STEPS = { dark: 1.35, light: 1.47 } as const;

// Fills for chips, bubbles, tracks and secondary buttons, as `surface3` and `surface4`.
const NEUTRAL_FILL_STEPS = {
  dark: { surface3: 1.8, surface4: 2.5 },
  light: { surface3: 1.27, surface4: 1.48 },
} as const;

// `surface3` carries text (message bubbles, secondary buttons, badges), so its step is bounded by
// the contrast the theme gives its own text: foreground stays at least this readable on it. The
// margin over 3:1 absorbs the rounding of the fill to 8-bit channels.
const NEUTRAL_FILL_TEXT_FLOOR = 3.05;
// The fill never steps less than this, so it stays visible against the page. A theme whose body
// text is under about 3.8:1 (3.05 x 1.25) cannot have both: the fill keeps this step and text on
// it falls under 3:1.
const NEUTRAL_FILL_MIN_STEP = 1.25;

// Tertiary text: muted text, that fraction of the way toward the background, but never quieter
// than this contrast against it (or than the muted text itself, when that is already quieter). The
// margin over 2.5:1 absorbs the rounding to 8-bit channels.
const TERTIARY_TEXT_FADE = 0.35;
const TERTIARY_TEXT_FLOOR = 2.55;

// Focused input borders for themes that supply an explicit `borderAccent` (e.g. plugin themes)
// step from that border toward the foreground so focus stays legible without borrowing `surface4`.
const BORDER_FOCUS_STEP = 1.3;

// 3-rung translucent border ladder calibrated against `surface0` so seams, interactive/floating
// control edges, and focused frames keep a consistent calm weight across the sidebar, page, and
// raised surfaces without per-theme hex overrides.
const BORDER_STEPS = {
  dark: { border: 1.09, borderAccent: 1.16, borderFocus: 1.36 },
  light: { border: 1.12, borderAccent: 1.2, borderFocus: 1.44 },
} as const;

export interface BorderLadder {
  border: string;
  borderAccent: string;
  borderFocus: string;
}

function deriveStates({
  surface,
  foreground,
  steps,
}: {
  surface: string;
  foreground: string;
  steps: { hover: number; selected: number };
}): { hover: string; selected: string } {
  return {
    hover: stepContrast(surface, foreground, steps.hover),
    selected: stepContrast(surface, foreground, steps.selected),
  };
}

/** Hover and selected fills for a row that sits on `surfaceSidebar`. */
export function deriveSurfaceStates(
  surface: string,
  foreground: string,
  scheme: ColorScheme,
): { hover: string; selected: string } {
  return deriveStates({ surface, foreground, steps: SURFACE_STATE_STEPS[scheme] });
}

/** Hover and selected fills for a row or chip that sits on `surface0`. */
export function derivePageSurfaceStates({
  surface,
  foreground,
  scheme,
}: {
  surface: string;
  foreground: string;
  scheme: ColorScheme;
}): { hover: string; selected: string } {
  return deriveStates({ surface, foreground, steps: PAGE_SURFACE_STATE_STEPS[scheme] });
}

/**
 * Translucent, because trees also sit on the page, workspace panes and sheets. A solid color picked
 * for the sidebar fades on those.
 */
export function deriveTreeGuide(sidebar: string, foreground: string, scheme: ColorScheme): string {
  return translucentStep(sidebar, foreground, TREE_GUIDE_STEPS[scheme]);
}

/**
 * Translucent hairline border calibrated against `surface0` so seams keep consistent quiet
 * weight across the sidebar, page and `surface1`.
 */
export function deriveBorder(surface0: string, foreground: string, scheme: ColorScheme): string {
  return translucentStep(surface0, foreground, BORDER_STEPS[scheme].border);
}

/**
 * Translucent interactive/floating border calibrated against `surface0` for pills, outline
 * buttons, hovered controls, and floating overlays.
 */
export function deriveBorderAccent(
  surface0: string,
  foreground: string,
  scheme: ColorScheme,
): string {
  return translucentStep(surface0, foreground, BORDER_STEPS[scheme].borderAccent);
}

/**
 * Complete 3-rung border ladder for a theme. Built-in themes omit `border` and `borderAccent` to
 * derive all three translucent rungs from `(surface0, foreground, scheme)`. Themes that supply an
 * explicit `borderAccent` override (such as plugin themes) keep it and derive `borderFocus` above
 * it via `deriveBorderFocus`.
 */
export function deriveBorderLadder({
  surface0,
  surface1,
  surface2,
  foreground,
  scheme,
  border,
  borderAccent,
}: {
  surface0: string;
  surface1: string;
  surface2: string;
  foreground: string;
  scheme: ColorScheme;
  border?: string;
  borderAccent?: string;
}): BorderLadder {
  return {
    border: border ?? deriveBorder(surface0, foreground, scheme),
    borderAccent: borderAccent ?? deriveBorderAccent(surface0, foreground, scheme),
    borderFocus: borderAccent
      ? deriveBorderFocus(
          borderAccent,
          foreground,
          paintHexOver(surface0, surface1),
          paintHexOver(surface0, surface2),
        )
      : translucentStep(surface0, foreground, BORDER_STEPS[scheme].borderFocus),
  };
}

/** The neutral fills that sit on the page background. */
export function deriveNeutralFills(
  background: string,
  foreground: string,
  scheme: ColorScheme,
): { surface3: string; surface4: string } {
  const steps = NEUTRAL_FILL_STEPS[scheme];
  // Foreground on the fill is about (foreground on background) / step.
  const textBound = contrastRatio(background, foreground) / NEUTRAL_FILL_TEXT_FLOOR;
  return {
    surface3: stepContrast(
      background,
      foreground,
      Math.max(NEUTRAL_FILL_MIN_STEP, Math.min(steps.surface3, textBound)),
    ),
    surface4: stepContrast(background, foreground, steps.surface4),
  };
}

export function deriveTertiaryText(mutedForeground: string, background: string): string {
  const faded = mixHexColors(mutedForeground, background, TERTIARY_TEXT_FADE);
  const floor = Math.min(TERTIARY_TEXT_FLOOR, contrastRatio(background, mutedForeground));
  if (contrastRatio(background, faded) >= floor) return faded;
  return stepContrast(background, mutedForeground, floor);
}

/** Keep page tertiary text where it is readable; otherwise derive it against the row state. */
export function deriveSidebarStateText(
  tertiary: string,
  surface: string,
  foreground: string,
): string {
  if (contrastRatio(tertiary, surface) >= TERTIARY_TEXT_FLOOR) return tertiary;
  return stepContrast(surface, foreground, TERTIARY_TEXT_FLOOR);
}

function closestToForeground(candidates: readonly string[], foreground: string): string {
  return candidates.reduce((best, candidate) =>
    contrastRatio(candidate, foreground) < contrastRatio(best, foreground) ? candidate : best,
  );
}

// Hover fills for saturated controls (primary/destructive buttons, active switch tracks).
// Dark themes lift brighter and light themes press deeper in OKLab so hue and chroma hold;
// flipping direction only when near an edge or when the primary direction would pull text
// contrast below 3:1.
const FILLED_HOVER_STEP = 1.2;
const FILLED_HOVER_MIN_STEP = 1.15;
const FILLED_HOVER_TEXT_FLOOR = 3.0;

/**
 * Hover fill for a saturated control (`accent`, `destructive`), preserving hue and text contrast.
 * When `fill` is translucent (e.g. a plugin theme accent), measures contrast from its composited
 * appearance over `surface` so hover never lands back on the resting painted color.
 */
export function deriveFilledHover(
  fill: string,
  foreground: string,
  scheme: ColorScheme,
  surface?: string,
): string {
  const resting = surface ? paintHexOver(surface, fill) : fill;
  const paintedForeground = paintHexOver(resting, foreground);
  const primaryDirection = scheme === "dark" ? "lighter" : "darker";
  const fallbackDirection = scheme === "dark" ? "darker" : "lighter";
  const primary = stepOklabContrast(resting, primaryDirection, FILLED_HOVER_STEP);
  const textFloor = Math.min(FILLED_HOVER_TEXT_FLOOR, contrastRatio(resting, paintedForeground));
  if (
    contrastRatio(resting, primary) >= FILLED_HOVER_MIN_STEP &&
    contrastRatio(primary, paintedForeground) >= textFloor
  ) {
    return primary;
  }
  return stepOklabContrast(resting, fallbackDirection, FILLED_HOVER_STEP);
}

/**
 * Neutral focus border stepped from `borderAccent` toward `foreground`.
 *
 * When `borderAccent` is translucent, the focus border stays translucent (calibrated against
 * `surface1`) so it scales cleanly over both `surface1` (composer) and `surface2` (`SearchField`,
 * `MenuTextField`). When `borderAccent` is opaque, stepping starts from whichever of
 * `[borderAccent, surface1, surface2]` already sits closest to `foreground` so focus never lands
 * on `surface2`.
 */
export function deriveBorderFocus(
  borderAccent: string,
  foreground: string,
  surface1: string,
  surface2: string,
): string {
  if (isTranslucentHexColor(borderAccent)) {
    const painted = paintHexOver(surface1, borderAccent);
    const target = stepContrast(painted, foreground, BORDER_FOCUS_STEP);
    return translucentStep(surface1, foreground, contrastRatio(surface1, target));
  }
  const base = closestToForeground([borderAccent, surface1, surface2], foreground);
  return stepContrast(base, foreground, BORDER_FOCUS_STEP);
}
