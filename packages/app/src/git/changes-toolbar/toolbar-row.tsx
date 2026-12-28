import type { ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useSidebarSurfaceStyles } from "@/components/sidebar-surface";
import {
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
}: {
  children?: ReactNode;
  controls?: ReactNode;
  compact: boolean;
  testID: string;
  /** What the row's last control paints, so it can pad to the shared trailing rail. */
  trailing: ToolbarTrailingControl;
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
      <View style={styles.leading}>{children}</View>
      <ToolbarControls style={styles.controls}>{controls}</ToolbarControls>
    </PaneContentToolbar>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingLeft: theme.spacing[2],
  },
  leading: {
    flexGrow: 1,
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  controls: {
    minWidth: 0,
    flexShrink: 1,
    justifyContent: "flex-end",
  },
}));
