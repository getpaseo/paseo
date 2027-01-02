/* oxlint-disable import/no-unassigned-import -- Install runtime globals before app modules evaluate. */
import "./bootstrap";
import "../src/styles/unistyles";
import React from "react";
import { AppRegistry, View } from "react-native";
import { Gesture, GestureHandlerRootView } from "react-native-gesture-handler";
import { StyleSheet, UnistylesRuntime } from "react-native-unistyles";
import { UnistylesProvider } from "./adapters/unistyles";
import { ResizeHandle } from "../src/components/resize-handle";
import { WorkspacePaneSurface } from "../src/components/workspace-pane-surface";

// The dark theme is where the launcher rows and the workspace colour are both `surface1`. Adaptive
// themes stay off so an appearance event cannot switch to light, where the workspace colour is
// already `surface0` and the scene could not tell whether the pane painted.
UnistylesRuntime.setAdaptiveThemes(false);
UnistylesRuntime.setTheme("dark");

// Daemon-free scene for the workspace pane page and the sidebar resize handle. The workspace
// colour behind the pane is the one the single-pane desktop layout paints, and the launcher row
// has the card colour, so the row only reads as a card against a pane page of another colour.
function PaneSurfaceRegression() {
  const resizeDrag = React.useMemo(() => ({ gesture: Gesture.Pan(), finePointer: true }), []);
  return (
    <GestureHandlerRootView testID="scene" style={styles.root}>
      <View style={styles.workspace}>
        <View testID="sidebar" style={styles.sidebar}>
          <ResizeHandle
            placement="right-edge"
            drag={resizeDrag}
            pressed={false}
            testID="sidebar-resize-handle"
          />
        </View>
        <WorkspacePaneSurface testID="pane-surface">
          <View testID="launcher-row" style={styles.launcherRow} />
        </WorkspacePaneSurface>
      </View>
      <View testID="surface0-reference" style={styles.surface0Reference} />
      <View testID="surface1-reference" style={styles.surface1Reference} />
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: { flex: 1 },
  workspace: {
    flex: 1,
    flexDirection: "row",
    backgroundColor: theme.colors.surfaceWorkspace,
  },
  sidebar: { width: 240, backgroundColor: theme.colors.surfaceSidebar },
  launcherRow: {
    margin: 16,
    height: 48,
    backgroundColor: theme.colors.surface1,
  },
  surface0Reference: {
    position: "absolute",
    top: 0,
    left: 0,
    width: 8,
    height: 8,
    backgroundColor: theme.colors.surface0,
  },
  surface1Reference: {
    position: "absolute",
    top: 0,
    left: 16,
    width: 8,
    height: 8,
    backgroundColor: theme.colors.surface1,
  },
}));

AppRegistry.registerComponent(
  "Paseo",
  () => () =>
    React.createElement(UnistylesProvider, null, React.createElement(PaneSurfaceRegression)),
);
