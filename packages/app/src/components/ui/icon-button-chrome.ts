import { createContext, useCallback, useContext } from "react";
import type { Insets, StyleProp, ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  bySizing,
  controlSizingForLayout,
  ICON_BUTTON_SIZES,
  iconSizeFor,
  TOUCH_ICON_SIZE,
  type SizingValue,
} from "@/components/ui/control-geometry";
import type { LayoutValue } from "@/components/ui/control-sizing";
import {
  FLOATING_CAPSULE_BUTTON_HIT_SLOP,
  FLOATING_CAPSULE_VERTICAL_BUTTON_HIT_SLOP,
} from "@/components/ui/floating-control";
import { isWeb } from "@/constants/platform";
import { ICON_SIZE } from "@/styles/theme";

export { extraMutedIconColorMapping, mutedIconColorMapping } from "@/components/ui/icon-color";

/** `floating` is a button inside floating chrome, such as the phone sidebar's capsule. */
export type IconButtonChromeSize = "large" | "small" | "floating";

// Touch-sized, every icon button in a row is one target with one glyph size. Floating buttons are
// larger and carry the `lg` glyph.
const GLYPH_SIZES = {
  large: { touch: TOUCH_ICON_SIZE.md, pointer: ICON_SIZE.md },
  small: { touch: TOUCH_ICON_SIZE.md, pointer: ICON_SIZE.sm },
  floating: iconSizeFor("lg"),
} satisfies Record<IconButtonChromeSize, SizingValue>;

export interface IconButtonChromeState {
  hovered?: boolean;
  pressed?: boolean;
  open?: boolean;
  active?: boolean;
}

function resolveIconButtonFrame(size: IconButtonChromeSize, compact: boolean) {
  if (size === "large") return styles.large;
  if (size === "floating") return styles.floating;
  return controlSizingForLayout(compact) === "touch" ? styles.smallTouch : styles.small;
}

interface IconButtonChromeOptions {
  size: IconButtonChromeSize;
  state?: IconButtonChromeState;
  compact?: boolean;
  disabled?: boolean;
  /** A circular hitbox and highlight, for buttons inside a pill-shaped container. */
  round?: boolean;
  style?: StyleProp<ViewStyle>;
}

export type IconButtonChromeScope = "default" | "header-island" | "pill";
export type IconButtonChromeOrientation = "horizontal" | "vertical";

const IconButtonChromeContext = createContext<IconButtonChromeScope>("default");
const IconButtonChromeOrientationContext = createContext<IconButtonChromeOrientation>("horizontal");

/** A container owns the chrome of its icon actions, including custom menu and badge triggers. */
export const IconButtonChromeProvider = IconButtonChromeContext.Provider;

/** Reads the enclosing icon-button chrome scope (`"default" | "header-island" | "pill"`). */
export function useIconButtonChromeScope(): IconButtonChromeScope {
  return useContext(IconButtonChromeContext);
}

/** Published by `FloatingCapsule` so nested triggers receive axis-aligned concentric hitSlop. */
export const IconButtonChromeOrientationProvider = IconButtonChromeOrientationContext.Provider;

/** Resolves an icon button's effective chrome size inside the active container scope. */
export function resolveIconButtonChromeSize(
  scope: IconButtonChromeScope,
  size: IconButtonChromeSize,
): IconButtonChromeSize {
  if (scope === "pill") return "floating";
  if (scope === "header-island") return "large";
  return size;
}

/** The same state callback works with Pressable, TooltipTrigger, and DropdownMenuTrigger. */
export function useIconButtonChromeStyle({
  size,
  compact,
  disabled,
  round,
  style,
  active,
}: Omit<IconButtonChromeOptions, "state"> & { active?: boolean }) {
  const scope = useContext(IconButtonChromeContext);
  const resolvedSize = resolveIconButtonChromeSize(scope, size);
  const resolvedRound = scope === "pill" || scope === "header-island" || round;
  return useCallback(
    (state: IconButtonChromeState) =>
      iconButtonChromeStyle({
        size: resolvedSize,
        compact,
        disabled,
        round: resolvedRound,
        style,
        state: { ...state, active: active || state.active },
      }),
    [resolvedSize, resolvedRound, compact, disabled, style, active],
  );
}

/** Shared hitbox and interaction chrome for icon-only header and toolbar controls. */
export function iconButtonChromeStyle({
  size,
  state,
  compact = false,
  disabled = false,
  round = false,
  style,
}: IconButtonChromeOptions): StyleProp<ViewStyle> {
  const highlighted =
    state?.active || (!disabled && Boolean(state?.hovered || state?.pressed || state?.open));
  return [
    resolveIconButtonFrame(size, compact),
    round ? styles.round : null,
    style,
    highlighted ? styles.highlighted : null,
    disabled ? styles.disabled : null,
  ];
}

/** Frame-only form for non-interactive placeholders that must preserve header alignment. */
export function iconButtonChromeFrameStyle(
  size: IconButtonChromeSize,
  compact = false,
): StyleProp<ViewStyle> {
  return resolveIconButtonFrame(size, compact);
}

export function iconButtonChromeGlyphSize(size: IconButtonChromeSize, compact = false): number {
  return GLYPH_SIZES[size][controlSizingForLayout(compact)];
}

/** The glyph for an icon button, sized by its container's chrome the way its frame is. */
export function useIconButtonChromeGlyphSize(size: IconButtonChromeSize, compact = false): number {
  const scope = useContext(IconButtonChromeContext);
  return iconButtonChromeGlyphSize(resolveIconButtonChromeSize(scope, size), compact);
}

/**
 * The margin that pulls a button out by how far its frame reaches past its glyph. A row that hangs
 * its edge buttons by it keeps their glyphs, not their frames, on the row's content rail.
 * `inkInset` is how far a glyph's ink stops short of its box, so the ink reaches the rail too.
 */
export function iconButtonChromeHang(
  size: IconButtonChromeSize,
  inkInset: SizingValue = { touch: 0, pointer: 0 },
): LayoutValue {
  const frame = ICON_BUTTON_SIZES[size];
  const glyph = GLYPH_SIZES[size];
  return bySizing({
    touch: (glyph.touch - frame.touch) / 2 - inkInset.touch,
    pointer: (glyph.pointer - frame.pointer) / 2 - inkInset.pointer,
  });
}

export function smallIconButtonChromeFrameSize(compact = false): number {
  return ICON_BUTTON_SIZES.small[controlSizingForLayout(compact)];
}

/** Extra touch reach for icon buttons whose visual circle is inset inside taller chrome. */
export function iconButtonChromeHitSlop(
  size: IconButtonChromeSize,
  orientation: IconButtonChromeOrientation = "horizontal",
): Insets | undefined {
  if (size === "floating") {
    return orientation === "vertical"
      ? FLOATING_CAPSULE_VERTICAL_BUTTON_HIT_SLOP
      : FLOATING_CAPSULE_BUTTON_HIT_SLOP;
  }
  return undefined;
}

/** Reads container pill chrome and capsule orientation to supply matching concentric hitSlop. */
export function useIconButtonChromeHitSlop(size: IconButtonChromeSize): Insets | undefined {
  const scope = useContext(IconButtonChromeContext);
  const orientation = useContext(IconButtonChromeOrientationContext);
  return iconButtonChromeHitSlop(resolveIconButtonChromeSize(scope, size), orientation);
}

/** Exposes `aria-expanded` on web for toggle/menu triggers whose `accessibilityState` tracks it. */
export function webExpandedProps(expanded: boolean | undefined): Record<string, boolean> | null {
  return isWeb && typeof expanded === "boolean"
    ? ({ "aria-expanded": expanded } as Record<string, boolean>)
    : null;
}

// Toolbar controls sit in header and toolbar rows that clip overflow, so the keyboard focus ring
// from public/index.html is drawn inside the frame instead of around it.
export const FOCUS_RING_INSET = -2;

const styles = StyleSheet.create((theme) => ({
  large: {
    width: bySizing(ICON_BUTTON_SIZES.large),
    height: bySizing(ICON_BUTTON_SIZES.large),
    padding: 0,
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    outlineOffset: FOCUS_RING_INSET,
  },
  small: {
    width: ICON_BUTTON_SIZES.small.pointer,
    height: ICON_BUTTON_SIZES.small.pointer,
    padding: 0,
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    outlineOffset: FOCUS_RING_INSET,
  },
  smallTouch: {
    width: ICON_BUTTON_SIZES.small.touch,
    height: ICON_BUTTON_SIZES.small.touch,
    padding: 0,
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    outlineOffset: FOCUS_RING_INSET,
  },
  floating: {
    width: ICON_BUTTON_SIZES.floating.touch,
    height: ICON_BUTTON_SIZES.floating.touch,
    padding: 0,
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    outlineOffset: FOCUS_RING_INSET,
  },
  round: {
    borderRadius: theme.borderRadius.full,
  },
  highlighted: {
    backgroundColor: theme.colors.interactionHighlight,
  },
  disabled: {
    opacity: theme.opacity[50],
  },
}));
