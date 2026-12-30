import { useMemo, type ReactNode } from "react";
import {
  Text,
  View,
  type PressableProps,
  type StyleProp,
  type ViewProps,
  type ViewStyle,
} from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Shortcut } from "@/components/ui/shortcut";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { WORKSPACE_SECONDARY_HEADER_HEIGHT } from "@/constants/layout";
import type { ShortcutKey } from "@/utils/format-shortcut";
import {
  iconButtonChromeGlyphSize,
  iconButtonChromeStyle,
  useIconButtonChromeHitSlop,
  useIconButtonChromeStyle,
  smallIconButtonChromeFrameSize,
  type IconButtonChromeSize,
} from "@/components/ui/icon-button-chrome";
import { TOOLBAR_LABEL_PADDING } from "@/components/ui/control-geometry";
import { TOOLBAR_LABEL_TRIGGER_END_PADDING } from "@/components/ui/toolbar-label-trigger";
import {
  treeRowPaddingLeft,
  WORKSPACE_PANE_TRAILING_GLYPH_RAIL,
} from "@/components/tree-primitives";

/** Shared chrome at the boundary between a workspace pane's tabs and content. */
export function PaneContentToolbar({
  children,
  style,
  testID,
}: {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}) {
  return (
    <View style={[styles.toolbar, style]} testID={testID}>
      {children}
    </View>
  );
}

/** A consistently spaced group of controls within any workspace toolbar or tab track. */
export function ToolbarControls({
  children,
  style,
  ...props
}: ViewProps & { children: ReactNode }) {
  return (
    <View {...props} style={[styles.controls, style]}>
      {children}
    </View>
  );
}

interface ToolbarButtonCommonProps extends Omit<
  PressableProps,
  "accessibilityLabel" | "accessibilityRole" | "children" | "style"
> {
  children: ReactNode;
  label: string;
  /** What the tooltip says when it is not the label, e.g. a status. Defaults to the label. */
  tooltip?: ReactNode;
  selected?: boolean;
  compact?: boolean;
  /** `large` for a button beside full-size rows; pane toolbars keep the default. */
  size?: IconButtonChromeSize;
  /** A circular highlight, for buttons inside a pill-shaped container. */
  round?: boolean;
  shortcut?: ShortcutKey[][] | null;
  tooltipSide?: "left" | "right" | "top" | "bottom";
  style?: StyleProp<ViewStyle>;
}

type ToolbarButtonProps = ToolbarButtonCommonProps &
  (
    | { kind?: "action"; onPress: NonNullable<PressableProps["onPress"]> }
    | { kind: "menu"; onPress?: never }
  );

/**
 * The icon action used by pane toolbars and tab tracks. It owns the hitbox,
 * interaction states, tooltip, and action/menu trigger composition.
 */
export function ToolbarButton({
  children,
  label,
  tooltip: tooltipBody,
  selected = false,
  compact = false,
  size = "small",
  round = false,
  shortcut,
  tooltipSide = "bottom",
  style,
  kind = "action",
  onPress,
  disabled,
  hitSlop,
  testID,
  ...props
}: ToolbarButtonProps) {
  const buttonStyle = useIconButtonChromeStyle({
    size,
    compact,
    active: selected,
    disabled: Boolean(disabled),
    round,
    style,
  });
  const chromeHitSlop = useIconButtonChromeHitSlop(size);
  const resolvedHitSlop = hitSlop ?? chromeHitSlop;
  const accessibilityState = useMemo(
    () => ({ disabled: Boolean(disabled), selected }),
    [disabled, selected],
  );
  const tooltip = (
    <TooltipContent side={tooltipSide} align="center" offset={8}>
      <View style={styles.tooltipRow}>
        {tooltipBody ?? <Text style={styles.tooltipText}>{label}</Text>}
        {shortcut ? <Shortcut chord={shortcut} /> : null}
      </View>
    </TooltipContent>
  );

  if (kind === "menu") {
    return (
      <Tooltip delayDuration={300} enabledOnDesktop enabledOnMobile={false}>
        <TooltipTrigger asChild triggerRefProp="triggerRef">
          <DropdownMenuTrigger
            {...props}
            disabled={disabled}
            hitSlop={resolvedHitSlop}
            testID={testID}
            accessibilityRole="button"
            accessibilityLabel={label}
            accessibilityState={accessibilityState}
            style={buttonStyle}
          >
            {children}
          </DropdownMenuTrigger>
        </TooltipTrigger>
        {tooltip}
      </Tooltip>
    );
  }

  return (
    <Tooltip delayDuration={300} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger
        {...props}
        disabled={disabled}
        hitSlop={resolvedHitSlop}
        testID={testID}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={accessibilityState}
        onPress={onPress}
        style={buttonStyle}
      >
        {children}
      </TooltipTrigger>
      {tooltip}
    </Tooltip>
  );
}

export function paneContentToolbarIconSize(isCompact: boolean): number {
  return iconButtonChromeGlyphSize("small", isCompact);
}

/**
 * What a toolbar row pads by before a label trigger, so the label starts on the rail the pane's
 * tree rows start on and the trigger's highlight grows outward from there.
 */
export const PANE_TOOLBAR_LEADING_PADDING = treeRowPaddingLeft(0) - TOOLBAR_LABEL_PADDING;

/**
 * What the last control in a toolbar row ends with. A `glyph` control paints an icon
 * inside a larger invisible hitbox; a `label` control paints text or a chevron inside a label
 * trigger's highlight; a `framed` control (bordered trigger, split button) paints its own frame,
 * so the frame is the ink.
 */
export type ToolbarTrailingControl = "glyph" | "label" | "framed";

/**
 * Keeps the last control in a toolbar row on the same trailing rail as tree-row glyphs.
 * A bare glyph's hitbox overhangs its ink, so the row pads by less than the rail and lets
 * the hitbox run off the edge; a framed control's ink reaches its own edge, so it pads by
 * the full rail.
 */
export function paneContentToolbarTrailingPadding(
  isCompact: boolean,
  trailing: ToolbarTrailingControl,
): number {
  if (trailing === "framed") {
    return WORKSPACE_PANE_TRAILING_GLYPH_RAIL;
  }
  if (trailing === "label") {
    return WORKSPACE_PANE_TRAILING_GLYPH_RAIL - TOOLBAR_LABEL_TRIGGER_END_PADDING;
  }
  const buttonSize = smallIconButtonChromeFrameSize(isCompact);
  return (
    WORKSPACE_PANE_TRAILING_GLYPH_RAIL - (buttonSize - paneContentToolbarIconSize(isCompact)) / 2
  );
}

/**
 * The row style that puts its last control on the trailing rail. A touch hitbox overhangs by more
 * than the rail and padding cannot be negative, so there the row itself runs past the edge.
 */
export function paneContentToolbarTrailingStyle(
  isCompact: boolean,
  trailing: ToolbarTrailingControl,
): Pick<ViewStyle, "paddingRight" | "marginRight"> {
  const padding = paneContentToolbarTrailingPadding(isCompact, trailing);
  return { paddingRight: Math.max(padding, 0), marginRight: Math.min(padding, 0) };
}

/** @deprecated Use `ToolbarButton`; retained while remaining pane toolbars migrate. */
export function paneContentToolbarIconButtonStyle(
  { hovered, pressed }: { hovered?: boolean; pressed: boolean },
  selected = false,
  isCompact = false,
) {
  return [
    iconButtonChromeStyle({
      size: "small",
      compact: isCompact,
      state: { hovered, pressed, active: selected },
    }),
  ];
}

const styles = StyleSheet.create((theme) => ({
  toolbar: {
    height: WORKSPACE_SECONDARY_HEADER_HEIGHT,
    backgroundColor: theme.colors.surface0,
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
    flexShrink: 0,
  },
  controls: {
    flexDirection: "row",
    alignItems: "center",
    gap: 1,
  },
  tooltipRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  tooltipText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.popoverForeground,
  },
}));
