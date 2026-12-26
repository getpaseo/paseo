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
  FLOATING_CAPSULE_END_INSET,
} from "@/components/ui/floating-control";
import { foregroundIconColorMapping } from "@/components/ui/icon-color";
import { ICON_SIZE, type Theme } from "@/styles/theme";

export { extraMutedIconColorMapping, mutedIconColorMapping } from "@/components/ui/icon-color";

/** `floating` is a button inside floating chrome, such as the phone sidebar's capsule. */
export type IconButtonChromeSize = "large" | "small" | "floating";

/**
 * Container chrome scope inherited by icon buttons:
 * - `"default"`: standard inline/pane button sizing
 * - `"header"`: bare circular header/bar button on pointer devices
 * - `"pill"` / `"pill-vertical"`: 40×40 circular button centered inside a 48pt pill or capsule
 */
export type IconButtonChromeScope = "default" | "header" | "pill" | "pill-vertical";

const FLOATING_CAPSULE_VERTICAL_HIT_SLOP = {
  left: FLOATING_CAPSULE_END_INSET,
  right: FLOATING_CAPSULE_END_INSET,
} as const;

export function isPillIconButtonChrome(scope: IconButtonChromeScope): boolean {
  return scope === "pill" || scope === "pill-vertical";
}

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

const IconButtonChromeContext = createContext<IconButtonChromeScope>("default");

/** A container owns the chrome of its icon actions, including custom menu and badge triggers. */
export const IconButtonChromeProvider = IconButtonChromeContext.Provider;

/** Reads the enclosing icon-button chrome scope (`"default" | "header" | "pill" | "pill-vertical"`). */
export function useIconButtonChromeScope(): IconButtonChromeScope {
  return useContext(IconButtonChromeContext);
}

/**
 * Resolves the icon `uniProps` color mapping for a control inside the current chrome scope:
 * buttons inside a pill/capsule take high-contrast `foreground`, while bare controls keep `fallback`.
 */
export function useIconButtonChromeColorMapping(
  fallback: (theme: Theme) => { color: string },
): (theme: Theme) => { color: string } {
  const scope = useContext(IconButtonChromeContext);
  return isPillIconButtonChrome(scope) ? foregroundIconColorMapping : fallback;
}

function resolveScopedFrameSize(
  scope: IconButtonChromeScope,
  size: IconButtonChromeSize,
): IconButtonChromeSize {
  if (isPillIconButtonChrome(scope)) return "floating";
  if (scope === "header") return "large";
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
  const scopedSize = resolveScopedFrameSize(scope, size);
  const scopedRound = scope !== "default" || round;
  return useCallback(
    (state: IconButtonChromeState) =>
      iconButtonChromeStyle({
        size: scopedSize,
        compact,
        disabled,
        round: scopedRound,
        style,
        state: { ...state, active: active || state.active },
      }),
    [scopedSize, compact, disabled, scopedRound, style, active],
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
  const highlighted = state?.active || state?.hovered || state?.pressed || state?.open;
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
  const scopedSize = scope === "default" ? size : "large";
  return iconButtonChromeGlyphSize(scopedSize, compact);
}

/**
 * The margin that pulls a button out by how far its frame reaches past its glyph. A row that hangs
 * its edge buttons by it keeps their glyphs, not their frames, on the row's content rail.
 */
export function iconButtonChromeHang(size: IconButtonChromeSize): LayoutValue {
  const frame = ICON_BUTTON_SIZES[size];
  const glyph = GLYPH_SIZES[size];
  return bySizing({
    touch: (glyph.touch - frame.touch) / 2,
    pointer: (glyph.pointer - frame.pointer) / 2,
  });
}

export function smallIconButtonChromeFrameSize(compact = false): number {
  return ICON_BUTTON_SIZES.small[controlSizingForLayout(compact)];
}

/** Extra touch reach for icon buttons whose visual circle is inset inside taller chrome. */
export function iconButtonChromeHitSlop(size: IconButtonChromeSize): Insets | undefined {
  if (size === "floating") return FLOATING_CAPSULE_BUTTON_HIT_SLOP;
  return undefined;
}

/** Scope-aware hitSlop matching the enclosing capsule's cross-axis inset. */
export function useIconButtonChromeHitSlop(size: IconButtonChromeSize): Insets | undefined {
  const scope = useContext(IconButtonChromeContext);
  if (scope === "pill-vertical") return FLOATING_CAPSULE_VERTICAL_HIT_SLOP;
  if (scope === "pill") return FLOATING_CAPSULE_BUTTON_HIT_SLOP;
  return iconButtonChromeHitSlop(size);
}

// Icon buttons sit in header and toolbar rows that clip overflow, so the keyboard focus ring
// from public/index.html is drawn inside the frame instead of around it.
const FOCUS_RING_INSET = -2;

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
