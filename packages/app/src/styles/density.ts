import {
  bySizing,
  iconSizeFor,
  TOOLBAR_CONTROL_HEIGHT,
  TOUCH_TARGET,
  type IconSize,
  type SizingValue,
} from "@/components/ui/control-geometry";
import { isIOS } from "@/constants/platform";
import { isCompactBreakpoint } from "@/constants/layout";
import type { Theme } from "@/styles/theme";

/**
 * Density sizes for surfaces that opt into touch sizing: rows and icons take their touch sizes
 * where controls do (see `resolveControlSizing`) and their pointer sizes elsewhere. Plain theme
 * tokens stay pointer-sized everywhere, so a surface migrates by swapping its sizes for these.
 *
 * Style values are Unistyles breakpoint values, resolved inside `StyleSheet.create`. Icon sizes
 * are props, so icons take them through `DensityIcon` or a `densityIconProps` mapping.
 */

export type DensityIconSize = IconSize;

/** A glyph that takes a different named size per sizing, such as a row icon. */
export type DensityIconSizes =
  | DensityIconSize
  | { touch: DensityIconSize; pointer: DensityIconSize };

/** A list row such as a sidebar entry, for code that adds row heights up outside a stylesheet. */
export const ROW_HEIGHTS = { touch: TOUCH_TARGET, pointer: 36 } satisfies SizingValue;
/** A row in a tight group, for code that adds row heights up outside a stylesheet. */
export const TIGHT_ROW_HEIGHTS = { touch: TOUCH_TARGET, pointer: 28 } satisfies SizingValue;

/**
 * The space between two blocks of rich text, such as Markdown paragraphs, code and images.
 * Reading rhythm, not a touch target, so it follows the layout alone.
 */
export const MARKDOWN_BLOCK_GAP = { compact: isIOS ? 16 : 12, wide: 16 } as const;

export function markdownBlockGapForLayout(isCompact: boolean): number {
  return isCompact ? MARKDOWN_BLOCK_GAP.compact : MARKDOWN_BLOCK_GAP.wide;
}

export const density = {
  /** A list row such as a sidebar entry. */
  rowHeight: bySizing(ROW_HEIGHTS),
  /** A row in a tight group, such as the sidebar's navigation rows. Touch-sized it is a full row. */
  tightRowHeight: bySizing(TIGHT_ROW_HEIGHTS),
  /** A square icon-only button that sits in a row or toolbar. */
  iconButton: TOOLBAR_CONTROL_HEIGHT,
};

/** Resolves a density value for a prop, reading `rt.breakpoint` only when `value` is responsive. */
export function resolveDensity<T>(rt: { breakpoint?: string }, value: T | { xs: T; md: T }): T {
  if (typeof value === "object" && value !== null && "xs" in value && "md" in value) {
    return isCompactBreakpoint(rt.breakpoint) ? value.xs : value.md;
  }
  return value;
}

/** The width or height of a slot that holds an icon of `size`. */
export function densityIconBox(size: DensityIconSizes) {
  if (typeof size === "string") return bySizing(iconSizeFor(size));
  return bySizing({
    touch: iconSizeFor(size.touch).touch,
    pointer: iconSizeFor(size.pointer).pointer,
  });
}

export function densityIconSize(rt: { breakpoint?: string }, size: DensityIconSizes): number {
  return resolveDensity(rt, densityIconBox(size));
}

/** Extends a `withUnistyles` icon mapping so the icon also takes its density size. */
export function densityIconProps<P extends object>(
  size: DensityIconSize,
  mapping: (theme: Theme) => P,
) {
  return (theme: Theme, rt: { breakpoint?: string }) => ({
    ...mapping(theme),
    size: densityIconSize(rt, size),
  });
}
