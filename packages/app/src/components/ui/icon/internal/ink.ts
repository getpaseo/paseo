import { useMemo } from "react";
import {
  iconButtonChromeGlyphSize,
  useIconButtonChromeScope,
  type IconButtonChromeScope,
} from "@/components/ui/icon-button-chrome";
import { densityIconSize, type DensityIconSizes } from "@/styles/density";
import type { Theme } from "@/styles/theme";

export type IconSize = DensityIconSizes | number;

const TONES = {
  foreground: (theme: Theme) => theme.colors.foreground,
  muted: (theme: Theme) => theme.colors.foregroundMuted,
  extraMuted: (theme: Theme) => theme.colors.foregroundExtraMuted,
  accentForeground: (theme: Theme) => theme.colors.accentForeground,
  /** On a backdrop that is dark in every theme, such as the lightbox's. */
  onDarkBackdrop: (theme: Theme) => theme.colors.palette.zinc[300],
};

export type IconTone = keyof typeof TONES;

export interface IconInkOptions {
  /** Overrides the size the surrounding chrome gives. */
  size?: IconSize;
  /** Overrides the tone the surrounding chrome gives. */
  tone?: IconTone;
  /** The size outside a pill. Defaults to the header glyph's. */
  bareSize?: IconSize;
  /** The tone outside a pill. Defaults to `muted`. */
  bareTone?: IconTone;
}

/** Inside a pill every glyph is one size at full ink; bare chrome is smaller and quieter. */
export function iconInk(
  scope: IconButtonChromeScope,
  { size, tone, bareSize, bareTone = "muted" }: IconInkOptions,
): { size: IconSize; tone: IconTone } {
  if (scope === "pill") {
    return {
      // A pill's buttons are touch-sized on every device, so its glyphs are too.
      size: size ?? iconButtonChromeGlyphSize("floating", true),
      tone: tone ?? "foreground",
    };
  }
  return {
    size: size ?? bareSize ?? iconButtonChromeGlyphSize("large"),
    tone: tone ?? bareTone,
  };
}

/** The ink as a `withUnistyles` mapping, so a theme switch repaints only the glyph. */
export function useIconInkProps(options: IconInkOptions) {
  const { size, tone } = iconInk(useIconButtonChromeScope(), options);
  return useMemo(
    () => (theme: Theme, rt: { breakpoint?: string }) => ({
      size: typeof size === "number" ? size : densityIconSize(rt, size),
      color: TONES[tone](theme),
    }),
    [size, tone],
  );
}
