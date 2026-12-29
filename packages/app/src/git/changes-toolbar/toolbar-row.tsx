import type { ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useSidebarSurfaceStyles } from "@/components/sidebar-surface";
import {
  PANE_TOOLBAR_LEADING_PADDING,
  PaneContentToolbar,
  paneContentToolbarTrailingStyle,
  ToolbarControls,
  type ToolbarTrailingControl,
} from "@/components/ui/pane-content-toolbar";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";

/** One row of the Changes toolbar: what it is about on the left, its controls on the right. */
export function ChangesToolbarRow({
  children,
  controls,
  compact,
  testID,
  trailing,
  yields = "controls",
}: {
  children?: ReactNode;
  controls?: ReactNode;
  compact: boolean;
  testID: string;
  /** What the row's last control paints, so it can pad to the shared trailing rail. */
  trailing: ToolbarTrailingControl;
  /** The side that truncates when the row is too narrow for both. */
  yields?: "leading" | "controls";
}) {
  const surface = useSidebarSurfaceStyles();
  return (
    <PaneContentToolbar
      style={[
        styles.row,
        inlineUnistylesStyle(paneContentToolbarTrailingStyle(compact, trailing)),
        surface.base,
      ]}
      testID={testID}
    >
      <View style={[styles.leading, yields === "leading" ? styles.yielding : styles.rigid]}>
        {children}
      </View>
      <ToolbarControls
        style={[styles.controls, yields === "controls" ? styles.yielding : styles.rigid]}
      >
        {controls}
      </ToolbarControls>
    </PaneContentToolbar>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingLeft: PANE_TOOLBAR_LEADING_PADDING,
  },
  leading: {
    flexGrow: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  controls: {
    justifyContent: "flex-end",
  },
  yielding: {
    minWidth: 0,
    flexShrink: 1,
  },
  rigid: {
    flexShrink: 0,
  },
}));
