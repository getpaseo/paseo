import type { StyleProp, ViewStyle } from "react-native";
import { ICON_SIZE, ICON_STROKE_WIDTH, SPACING, type Theme } from "@/styles/theme";
import { FLOATING_CAPSULE_PITCH } from "./floating-control";
import {
  bySizing,
  controlSizingForLayout,
  mapLayout,
  TOUCH_TARGET,
  type ControlSizing,
  type LayoutValue,
  type SizingValue,
} from "./control-sizing";

/**
 * Controls come in two sizes. `md` is the default and the right size almost everywhere;
 * `sm` is for tight chrome such as toolbars and nested rows.
 */
export type ControlSize = "sm" | "md";
/** Alerts are containers, not controls, so they keep their own density scale. */
export type AlertSize = "xs" | "sm" | "md" | "lg";
export type ControlInteractionPhase = "rest" | "hover" | "active";

export interface ControlInteractionState {
  hovered?: boolean;
  focused?: boolean;
  pressed?: boolean;
  open?: boolean;
  active?: boolean;
  disabled?: boolean;
}

export interface ControlInteractionStyleMap {
  controlRest: StyleProp<ViewStyle>;
  controlHover: StyleProp<ViewStyle>;
  controlActive: StyleProp<ViewStyle>;
  controlDisabled?: StyleProp<ViewStyle>;
}

export {
  bySizing,
  controlSizingForLayout,
  mapLayout,
  resolveControlSizing,
  resolveLayoutValue,
  TOUCH_TARGET,
  type ControlSizing,
  type ControlSizingFacts,
  type LayoutValue,
  type SizingValue,
} from "./control-sizing";

// Touch `md` is the iOS HIG's 44pt default control; touch `sm` stays above its 28pt minimum.
const CONTROL_SIZES = {
  sm: { touch: 32, pointer: 28 },
  md: { touch: TOUCH_TARGET, pointer: 32 },
} satisfies Record<ControlSize, SizingValue>;

/**
 * A page title's line is as tall as the button beside it, so a title row is one height with or
 * without an action. It grows with a larger interface font, which a fixed line would clip.
 */
export function pageTitleLineHeight(fontSize: number): number {
  return Math.max(CONTROL_SIZES.md.pointer, Math.round(fontSize * 1.2));
}

/** Pointer-sized header controls run tighter than `sm` so they fit the 36pt header. */
const POINTER_HEADER_CONTROL_HEIGHT = 26;
const SEGMENTED_INSET = 2;

/**
 * What a title row puts between a name and what follows it, at row and sheet type sizes. A page
 * title is larger and takes `PAGE_TITLE_GAP`. A row with a gap of its own tells `TitleEditButton`,
 * whose touch target reaches back across it and stops at the name.
 */
export const TITLE_GAP = SPACING[2];
/** `TITLE_GAP` for the page title's larger type. */
export const PAGE_TITLE_GAP = SPACING[3];
/**
 * How far text sits inside the edge of the cards around it: the page title, the lines under it, and
 * the headings over cards all start on this rail.
 */
export const TEXT_RAIL_INSET = SPACING[1];
const CONTROL_FOCUS_RING_WIDTH = 2;
const CONTROL_FOCUS_RING_OFFSET = 1;
/**
 * How far the focus ring draws outside a control. A scroll view clips it on Android, so a
 * full-width control inside one needs this much padding around it.
 */
export const CONTROL_FOCUS_RING_EXTENT = CONTROL_FOCUS_RING_OFFSET + CONTROL_FOCUS_RING_WIDTH;
const FIELD_TEXT_LINE_HEIGHT_RATIO = 1.4;

/**
 * The height of every button, field, and segmented control of a size. Exported so a row that
 * hosts one of those controls can size itself from the same numbers instead of guessing a
 * height the control then outgrows. Breakpoint values, so they only work inside a Unistyles
 * stylesheet.
 */
export const CONTROL_HEIGHTS = {
  sm: bySizing(CONTROL_SIZES.sm),
  md: bySizing(CONTROL_SIZES.md),
} satisfies Record<ControlSize, LayoutValue>;

/** A framed control in a header row, such as a split button. Touch-sized it is an `sm` control. */
export const HEADER_CONTROL_HEIGHT = bySizing({
  touch: CONTROL_SIZES.sm.touch,
  pointer: POINTER_HEADER_CONTROL_HEIGHT,
});

/** How far a touch-sized header control's target reaches past its frame, above and below. */
export const HEADER_CONTROL_TOUCH_REACH = (TOUCH_TARGET - CONTROL_SIZES.sm.touch) / 2;

/**
 * Square icon-only buttons. Touch-sized, every icon button is one touch target; pointer-sized,
 * header buttons are larger than toolbar buttons. A floating button is one floating capsule pitch
 * square (`40×40`), centred inside the capsule's `46px` interior with a `3px` concentric inset.
 */
export const ICON_BUTTON_SIZES = {
  large: { touch: TOUCH_TARGET, pointer: POINTER_HEADER_CONTROL_HEIGHT },
  small: { touch: TOUCH_TARGET, pointer: 20 },
  floating: { touch: FLOATING_CAPSULE_PITCH, pointer: FLOATING_CAPSULE_PITCH },
} satisfies Record<"large" | "small" | "floating", SizingValue>;

/**
 * The height of a dense toolbar row, such as the composer's. Touch-sized it is one touch target;
 * its controls are disc-sized and centre in it.
 */
export const TOOLBAR_CONTROL_SIZES = { touch: TOUCH_TARGET, pointer: 28 } satisfies SizingValue;
export const TOOLBAR_CONTROL_HEIGHT = bySizing(TOOLBAR_CONTROL_SIZES);

/**
 * The disc of a filled toolbar control, such as the composer's send and stop, and the frame and
 * highlight of every other toolbar control (`toolbarSlot`). Pointer-sized it fills the row.
 */
export const TOOLBAR_DISC_SIZES = { touch: 36, pointer: 28 } satisfies SizingValue;
export const TOOLBAR_DISC_SIZE = bySizing(TOOLBAR_DISC_SIZES);

/**
 * The space between adjacent toolbar controls. Touch-sized there is none: each control lays out at
 * its fully rounded highlight, so neighbouring highlights touch and never overlap.
 */
export const TOOLBAR_CONTROL_GAPS = { touch: 0, pointer: 4 } satisfies SizingValue;
export const TOOLBAR_CONTROL_GAP = bySizing(TOOLBAR_CONTROL_GAPS);

/** A labelled toolbar control's padding on each side of its content. */
export const TOOLBAR_LABEL_PADDING = 8;

/** An icon-only toolbar control's frame: a disc-sized circle, which is also its highlight. */
export function toolbarSlot(): { width: LayoutValue; height: LayoutValue } {
  return { width: TOOLBAR_DISC_SIZE, height: TOOLBAR_DISC_SIZE };
}

/** A toolbar control as wide as its content, such as a labelled picker: a disc-tall pill. */
export function toolbarContentSlot(): { height: LayoutValue; paddingHorizontal: number } {
  return { height: TOOLBAR_DISC_SIZE, paddingHorizontal: TOOLBAR_LABEL_PADDING };
}

/**
 * Glyph sizes. Pointer glyphs sit beside 13-14pt text; touch glyphs sit beside iOS's 17pt body
 * text, so each step is larger.
 */
export type IconSize = keyof typeof ICON_SIZE;
export const TOUCH_ICON_SIZE: Record<IconSize, number> = { xs: 14, sm: 18, md: 20, lg: 24 };

export function iconSizeFor(size: IconSize): SizingValue {
  return { touch: TOUCH_ICON_SIZE[size], pointer: ICON_SIZE[size] };
}

/**
 * Glyph stroke, in Lucide's 24-unit space. Touch glyphs are larger and seen from further away, so
 * their stroke is heavier: 1.75 matches the weight of the 16pt labels beside them, where 1.5 reads
 * lighter and 2 reads heavier. Self-drawn marks such as the tab count badge take it from
 * `useIconStrokeWidth()`.
 */
export const ICON_STROKE_WIDTHS = {
  touch: 1.75,
  pointer: ICON_STROKE_WIDTH,
} satisfies SizingValue;

/** The stroke every glyph in a layout takes unless it sets its own. */
export function iconStrokeWidthForLayout(compactLayout: boolean): number {
  return ICON_STROKE_WIDTHS[controlSizingForLayout(compactLayout)];
}

/**
 * The glyph a toolbar control paints. Touch-sized every toolbar glyph is 20pt at the touch
 * stroke. An icon-only control's glyph matches the header icons and rests at `foreground`; a glyph
 * paired with a label rests muted so the control reads as one quiet unit with its label.
 * Pointer-sized it is the `md` glyph at the pointer stroke and rests muted until hovered.
 */
export type ToolbarGlyphTone = "foreground" | "muted";

export interface ToolbarGlyph {
  size: number;
  strokeWidth: number;
  /** The tone at rest; a hovering pointer brightens it to `foreground`. */
  tone: ToolbarGlyphTone;
}

/** `icon` is an icon-only control's glyph; `label` is a glyph paired with a label. */
export interface ToolbarGlyphs {
  icon: ToolbarGlyph;
  label: ToolbarGlyph;
}

const POINTER_TOOLBAR_GLYPH: ToolbarGlyph = {
  size: ICON_SIZE.md,
  strokeWidth: ICON_STROKE_WIDTHS.pointer,
  tone: "muted",
};

const TOOLBAR_GLYPHS: Record<ControlSizing, ToolbarGlyphs> = {
  touch: {
    icon: { size: TOUCH_ICON_SIZE.md, strokeWidth: ICON_STROKE_WIDTHS.touch, tone: "foreground" },
    label: { size: TOUCH_ICON_SIZE.md, strokeWidth: ICON_STROKE_WIDTHS.touch, tone: "muted" },
  },
  pointer: { icon: POINTER_TOOLBAR_GLYPH, label: POINTER_TOOLBAR_GLYPH },
};

export function toolbarGlyphsFor(sizing: ControlSizing): ToolbarGlyphs {
  return TOOLBAR_GLYPHS[sizing];
}

/** The slot each toolbar glyph sits in, as stylesheet values. */
export const TOOLBAR_GLYPH_SIZES = {
  icon: bySizing({ touch: TOOLBAR_GLYPHS.touch.icon.size, pointer: POINTER_TOOLBAR_GLYPH.size }),
  label: bySizing({ touch: TOOLBAR_GLYPHS.touch.label.size, pointer: POINTER_TOOLBAR_GLYPH.size }),
} satisfies Record<keyof ToolbarGlyphs, LayoutValue>;

/**
 * The context ring in a toolbar row. A full circle fills its box while an outline glyph's ink
 * sits inset, so touch-sized the ring is 18pt, the height of a 20pt glyph's ink. Its stroke is 2,
 * so the thin circle does not read lighter than the glyphs beside it.
 * Pointer-sized it is the `md` glyph.
 */
export interface ToolbarRing {
  size: number;
  strokeWidth: number;
}

export const TOOLBAR_RINGS = {
  touch: { size: 18, strokeWidth: 2 },
  pointer: { size: ICON_SIZE.md, strokeWidth: 2 },
} satisfies Record<ControlSizing, ToolbarRing>;

export function toolbarGlyphTone(glyph: ToolbarGlyph, hovered: boolean): ToolbarGlyphTone {
  return hovered ? "foreground" : glyph.tone;
}

export function toolbarGlyphColor(theme: Theme, tone: ToolbarGlyphTone): string {
  return tone === "foreground" ? theme.colors.foreground : theme.colors.foregroundMuted;
}

/**
 * The solid glyph inside a toolbar disc, such as the stop square. It stays at the `md` glyph
 * size: at the toolbar glyph size the square would fill half its disc. Send's outline arrow
 * takes the toolbar glyph.
 */
export const TOOLBAR_DISC_GLYPH_SIZES = iconSizeFor("md");

/** The height of a control of `size`, for code that has to compute with it outside a stylesheet. */
export function controlHeightForLayout(size: ControlSize, isCompact: boolean): number {
  return CONTROL_SIZES[size][controlSizingForLayout(isCompact)];
}

/** The height of one segment of a segmented control of `size`, inset inside the control. */
export function segmentHeightForLayout(size: ControlSize, isCompact: boolean): number {
  return controlHeightForLayout(size, isCompact) - SEGMENTED_INSET * 2;
}

export const controlIconSize: Record<ControlSize, number> = {
  sm: ICON_SIZE.xs,
  md: ICON_SIZE.sm,
};

export interface SwitchGeometry {
  trackWidth: number;
  trackHeight: number;
  thumbSize: number;
  /** How far the thumb slides between off and on. */
  thumbTravel: number;
  /**
   * The height of the area that takes the press: the control height of the switch's size. The
   * switch itself is only as tall as its track, so it never makes a row taller.
   */
  hitHeight: number;
}

function switchSize(trackWidth: number, trackHeight: number, thumbSize: number) {
  const inset = (trackHeight - thumbSize) / 2;
  return { trackWidth, trackHeight, thumbSize, thumbTravel: trackWidth - thumbSize - inset * 2 };
}

const SWITCH_POINTER = switchSize(34, 20, 16);
const SWITCH_TOUCH = switchSize(44, 26, 22);

/**
 * The height of a default switch. Exported so a row can be as tall as one holding a switch whether
 * or not it holds one. A breakpoint value, so it only works inside a Unistyles stylesheet.
 */
export const SWITCH_HEIGHT = bySizing({
  touch: SWITCH_TOUCH.trackHeight,
  pointer: SWITCH_POINTER.trackHeight,
});

/** What a card's row leaves between the card's border and the row's content. */
export const CARD_ROW_PADDING = SPACING[4];

/**
 * Standard card-row rail geometry (padding + switch-matched minHeight) shared by settings rows
 * and non-settings card list/skeleton rows so their rails and heights stay in lockstep.
 */
export function createCardRowGeometry(theme: Theme) {
  return {
    flexDirection: "row" as const,
    alignItems: "center" as const,
    justifyContent: "space-between" as const,
    paddingVertical: theme.spacing[4],
    paddingHorizontal: CARD_ROW_PADDING,
    // As tall as a row holding a switch, so rows with and without one line up.
    minHeight: mapLayout(SWITCH_HEIGHT, (height) => height + theme.spacing[4] * 2),
  };
}

/**
 * A switch follows the same two sizes as every other control. Its thumb travel feeds an
 * animation, so the size is resolved to plain numbers here instead of a stylesheet breakpoint.
 */
export function switchGeometryForLayout(size: ControlSize, isCompact: boolean): SwitchGeometry {
  const touchSized = controlSizingForLayout(isCompact) === "touch";
  const track = size === "md" && touchSized ? SWITCH_TOUCH : SWITCH_POINTER;
  return { ...track, hitHeight: controlHeightForLayout(size, isCompact) };
}

function fieldLineHeight(fontSize: number): number {
  return Math.round(fontSize * FIELD_TEXT_LINE_HEIGHT_RATIO);
}

function fieldVerticalPadding(
  controlHeight: number,
  lineHeight: number,
  borderWidth: number,
): number {
  return (controlHeight - lineHeight - borderWidth * 2) / 2;
}

/**
 * Alert density steps. Each step's icon matches the text it leads.
 * The icon and the first text sit in one centered lead row; everything below is indented
 * by the icon slot plus its gap so it starts at the lead text's left edge. Title and
 * description use one font size; only the container gap separates them.
 */
export const ALERT_ICON_SIZE: Record<AlertSize, number> = {
  xs: ICON_SIZE.xs,
  sm: ICON_SIZE.sm,
  md: ICON_SIZE.md,
  lg: ICON_SIZE.lg,
};

function createAlertGeometry(theme: Theme) {
  function alertSize(input: {
    size: AlertSize;
    fontSize: number;
    paddingVertical: number;
    paddingHorizontal: number;
    borderRadius: number;
    iconGap: number;
    textGap: number;
  }) {
    const iconSize = ALERT_ICON_SIZE[input.size];
    return {
      container: {
        paddingVertical: input.paddingVertical,
        paddingHorizontal: input.paddingHorizontal,
        borderRadius: input.borderRadius,
        gap: input.textGap,
      },
      lead: { gap: input.iconGap },
      iconSlot: { width: iconSize },
      indent: { marginLeft: iconSize + input.iconGap },
      message: { gap: input.textGap },
      text: { fontSize: input.fontSize },
    };
  }

  return {
    xs: alertSize({
      size: "xs",
      fontSize: theme.fontSize.sm,
      paddingVertical: theme.spacing[2],
      paddingHorizontal: theme.spacing[3],
      borderRadius: theme.borderRadius.xl,
      iconGap: theme.spacing[2],
      textGap: 0,
    }),
    sm: alertSize({
      size: "sm",
      fontSize: theme.fontSize.base,
      paddingVertical: theme.spacing[3],
      paddingHorizontal: theme.spacing[4],
      borderRadius: theme.borderRadius["2xl"],
      iconGap: theme.spacing[3],
      textGap: theme.spacing[0.5],
    }),
    md: alertSize({
      size: "md",
      fontSize: theme.fontSize.base,
      paddingVertical: theme.spacing[4],
      paddingHorizontal: theme.spacing[6],
      borderRadius: theme.borderRadius["2xl"],
      iconGap: theme.spacing[3],
      textGap: theme.spacing[0.5],
    }),
    lg: alertSize({
      size: "lg",
      fontSize: theme.fontSize.base,
      paddingVertical: theme.spacing[6],
      paddingHorizontal: theme.spacing[8],
      borderRadius: theme.borderRadius["2xl"],
      iconGap: theme.spacing[4],
      textGap: theme.spacing[1],
    }),
  } satisfies Record<AlertSize, unknown>;
}

export function getControlInteractionPhase(
  state: ControlInteractionState,
): ControlInteractionPhase {
  if (state.disabled) {
    return "rest";
  }
  if (state.active || state.focused || state.open || state.pressed) {
    return "active";
  }
  if (state.hovered) {
    return "hover";
  }
  return "rest";
}

export function resolveControlInteractionStyles(
  styles: ControlInteractionStyleMap,
  state: ControlInteractionState,
): StyleProp<ViewStyle> {
  const phase = getControlInteractionPhase(state);
  return [
    styles.controlRest,
    phase === "hover" ? styles.controlHover : null,
    phase === "active" ? styles.controlActive : null,
    state.disabled ? styles.controlDisabled : null,
  ];
}

export function createControlGeometry(theme: Theme) {
  const controlBorderWidth = theme.borderWidth[1];
  const fieldTextSmLineHeight = fieldLineHeight(theme.fontSize.sm);
  const fieldTextMdLineHeight = fieldLineHeight(theme.fontSize.base);
  const fieldControlSm = {
    minHeight: CONTROL_HEIGHTS.sm,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: mapLayout(CONTROL_HEIGHTS.sm, (height) =>
      fieldVerticalPadding(height, fieldTextSmLineHeight, controlBorderWidth),
    ),
    borderRadius: theme.borderRadius.md,
  };
  const fieldControlMd = {
    minHeight: CONTROL_HEIGHTS.md,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: mapLayout(CONTROL_HEIGHTS.md, (height) =>
      fieldVerticalPadding(height, fieldTextMdLineHeight, controlBorderWidth),
    ),
    borderRadius: theme.borderRadius.lg,
  };
  const fieldTextSm = {
    fontSize: theme.fontSize.sm,
    lineHeight: fieldTextSmLineHeight,
  };
  const fieldTextMd = {
    fontSize: theme.fontSize.base,
    lineHeight: fieldTextMdLineHeight,
  };
  // Inline field actions (clear, password reveal) keep the icon small while growing their touch
  // target to the control's full height and pulling vertical overhang into the field's padding so
  // the field height never changes (docs/design.md §8).
  const fieldInlineActionSmSize = bySizing({ touch: CONTROL_SIZES.sm.touch, pointer: 20 });
  const fieldInlineActionMdSize = bySizing({ touch: CONTROL_SIZES.md.touch, pointer: 24 });
  const fieldInlineActionSm = {
    width: fieldInlineActionSmSize,
    height: fieldInlineActionSmSize,
    marginVertical: mapLayout(
      fieldInlineActionSmSize,
      (target) => -(target - fieldTextSmLineHeight) / 2,
    ),
    marginRight: bySizing({ touch: -theme.spacing[2], pointer: -theme.spacing[0.5] }),
  };
  const fieldInlineActionMd = {
    width: fieldInlineActionMdSize,
    height: fieldInlineActionMdSize,
    marginVertical: mapLayout(
      fieldInlineActionMdSize,
      (target) => -(target - fieldTextMdLineHeight) / 2,
    ),
    marginRight: bySizing({ touch: -theme.spacing[3], pointer: -theme.spacing[1] }),
  };
  const alert = createAlertGeometry(theme);

  return {
    buttonSm: {
      minHeight: CONTROL_HEIGHTS.sm,
      paddingHorizontal: theme.spacing[3],
      borderRadius: theme.borderRadius.full,
    },
    buttonMd: {
      minHeight: CONTROL_HEIGHTS.md,
      paddingHorizontal: bySizing({ touch: theme.spacing[6], pointer: theme.spacing[4] }),
      borderRadius: theme.borderRadius.full,
    },
    // A button with only an icon is a circle of its size's height.
    buttonIconOnlySm: { width: CONTROL_HEIGHTS.sm, paddingHorizontal: 0 },
    buttonIconOnlyMd: { width: CONTROL_HEIGHTS.md, paddingHorizontal: 0 },
    buttonTextSm: {
      fontSize: theme.fontSize.sm,
    },
    buttonTextMd: {
      fontSize: theme.fontSize.base,
    },
    alert,
    formTextInputSm: {
      ...fieldControlSm,
      ...fieldTextSm,
    },
    formTextInputMd: {
      ...fieldControlMd,
      ...fieldTextMd,
    },
    fieldControlSm,
    fieldControlMd,
    fieldInlineActionSm,
    fieldInlineActionMd,
    fieldTextSm,
    fieldTextMd,
    controlRest: {
      borderWidth: controlBorderWidth,
      borderColor: "transparent",
      outlineWidth: 0,
      outlineColor: "transparent",
    },
    controlHover: {
      borderColor: theme.colors.borderAccent,
    },
    controlActive: {
      borderColor: theme.colors.borderFocus,
      outlineColor: theme.colors.accent,
      outlineOffset: CONTROL_FOCUS_RING_OFFSET,
      outlineStyle: "solid" as const,
      outlineWidth: CONTROL_FOCUS_RING_WIDTH,
    },
    controlFocusRingColor: {
      outlineColor: theme.colors.accent,
    },
    controlDisabled: {
      opacity: theme.opacity[50],
    },
    segmentedContainerSm: {
      minHeight: CONTROL_HEIGHTS.sm,
      padding: SEGMENTED_INSET,
      gap: SEGMENTED_INSET,
      borderRadius: theme.borderRadius.full,
    },
    segmentedContainerMd: {
      minHeight: CONTROL_HEIGHTS.md,
      padding: SEGMENTED_INSET,
      gap: SEGMENTED_INSET,
      borderRadius: theme.borderRadius.full,
    },
    segmentedPillsContainerSm: {
      minHeight: CONTROL_HEIGHTS.sm,
      paddingHorizontal: 0,
      paddingVertical: 0,
      gap: theme.spacing[1],
    },
    segmentedPillsContainerMd: {
      minHeight: CONTROL_HEIGHTS.md,
      paddingHorizontal: 0,
      paddingVertical: 0,
      gap: theme.spacing[1],
    },
    segmentedSegmentSm: {
      minHeight: mapLayout(CONTROL_HEIGHTS.sm, (height) => height - SEGMENTED_INSET * 2),
      paddingHorizontal: theme.spacing[2],
      borderRadius: theme.borderRadius.full,
    },
    segmentedSegmentMd: {
      minHeight: mapLayout(CONTROL_HEIGHTS.md, (height) => height - SEGMENTED_INSET * 2),
      paddingHorizontal: theme.spacing[3],
      borderRadius: theme.borderRadius.full,
    },
    segmentedLabelSm: {
      fontSize: theme.fontSize.sm,
    },
    segmentedLabelMd: {
      fontSize: theme.fontSize.base,
    },
  };
}
