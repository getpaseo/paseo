import { forwardRef, useCallback, type ReactNode } from "react";
import type { PressableStateCallbackType, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { PressHighlight } from "@/components/ui/press-highlight";
import type { PressHighlightProps } from "@/components/ui/press-highlight.types";
import { isWeb } from "@/constants/platform";
import { densityIconProps } from "@/styles/density";
import type { Theme } from "@/styles/theme";

/** Pointer-only, so it is always the kebab's pointer size. */
const BUTTON_SIZE = 18;
/** Keeps a press aimed at the kebab from landing on the button beside it. */
const BUTTON_GAP = 8;
/** The width a button and its gap take up left of the kebab. */
export const SIDEBAR_WORKSPACE_ROW_BUTTON_FOOTPRINT = BUTTON_SIZE + BUTTON_GAP;

const iconProps = densityIconProps("sm", (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
}));
const iconHoveredProps = densityIconProps("sm", (theme: Theme) => ({
  color: theme.colors.foreground,
}));

export type SidebarWorkspaceRowButtonIconProps = typeof iconProps;

type SidebarWorkspaceRowButtonProps = Omit<
  PressHighlightProps,
  "style" | "highlightStyle" | "hitSlop" | "children" | "accessibilityRole"
> & {
  /** Draws the glyph with the `uniProps` that give it the button's size and color. */
  icon: (uniProps: SidebarWorkspaceRowButtonIconProps) => ReactNode;
  dimmed?: boolean;
};

/**
 * A one-click action beside a workspace row's kebab, for pointer rows that reveal it on hover.
 *
 * Never pass `disabled`: react-native-web lets a disabled pressable's click through to the row
 * behind it, which opens the workspace. Ignore the press instead, and pass `dimmed`.
 */
export const SidebarWorkspaceRowButton = forwardRef<View, SidebarWorkspaceRowButtonProps>(
  function SidebarWorkspaceRowButton({ icon, dimmed = false, ...props }, ref) {
    const style = useCallback(
      ({ hovered = false }: PressableStateCallbackType & { hovered?: boolean }) => [
        styles.button,
        hovered && !dimmed && styles.hovered,
        dimmed && styles.dimmed,
      ],
      [dimmed],
    );
    return (
      <PressHighlight
        {...props}
        ref={ref}
        hitSlop={4}
        style={style}
        accessibilityRole={isWeb ? undefined : "button"}
      >
        {({ hovered }: PressableStateCallbackType & { hovered?: boolean }) =>
          icon(hovered && !dimmed ? iconHoveredProps : iconProps)
        }
      </PressHighlight>
    );
  },
);

const styles = StyleSheet.create((theme) => ({
  // The kebab's box without its offsets: these glyphs fill their view box, so they need none of
  // the nudging the three dots do.
  button: {
    width: BUTTON_SIZE,
    height: BUTTON_SIZE,
    marginRight: BUTTON_GAP,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 4,
  },
  hovered: {
    backgroundColor: theme.colors.interactionHighlight,
  },
  dimmed: {
    opacity: theme.opacity[50],
  },
}));
