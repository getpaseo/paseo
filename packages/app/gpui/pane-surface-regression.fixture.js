/* oxlint-disable import/no-unassigned-import -- Install runtime globals before app modules evaluate. */
import "./bootstrap";
import "../src/styles/unistyles";
import { PortalProvider } from "@gorhom/portal";
import React from "react";
import { AppRegistry, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { StyleSheet, UnistylesRuntime } from "react-native-unistyles";
import { UnistylesProvider } from "./adapters/unistyles";
import { useEdgeResize } from "../src/components/resize-handle";
import { SplitLayout } from "../src/components/split-layout";
import { FloatingPanelPortalHost } from "../src/components/ui/floating-panel-portal";
import { WorkspacePaneSurface } from "../src/components/workspace-pane-surface";
import { ResizableDockFrame } from "../src/shell-layout/resizable-dock-frame";

// The dark theme is where the launcher rows and the workspace colour are both `surface1`. Adaptive
// themes stay off so an appearance event cannot switch to light, where the workspace colour is
// already `surface0` and the scene could not tell whether the pane painted.
UnistylesRuntime.setAdaptiveThemes(false);
UnistylesRuntime.setTheme("dark");

function clampWidth(width) {
  "worklet";
  return Math.max(120, Math.min(320, width));
}

function Dock({ id, edge }) {
  const [width, onResize] = React.useState(200);
  const resize = useEdgeResize({ edge, width, enabled: true, clampWidth, onResize });
  return (
    <View testID={id} style={styles.sidebar}>
      <ResizableDockFrame docked divider resize={resize} resizeHandleTestID={`${id}-resize-handle`}>
        <View style={styles.fill} />
      </ResizableDockFrame>
    </View>
  );
}

const root = {
  kind: "group",
  group: {
    id: "columns",
    direction: "horizontal",
    sizes: [0.5, 0.5],
    children: ["pane-surface", "second-pane"].map((id) => ({
      kind: "pane",
      pane: { id, tabIds: [], focusedTabId: null },
    })),
  },
};

function renderPane(id) {
  return (
    <WorkspacePaneSurface testID={id}>
      {id === "pane-surface" ? <View testID="launcher-row" style={styles.launcherRow} /> : null}
    </WorkspacePaneSurface>
  );
}

// Daemon-free scene for the workspace pane page and the sidebar resize handle. The workspace
// colour behind the pane is the one the single-pane desktop layout paints, and the launcher row
// has the card colour, so the row only reads as a card against a pane page of another colour.
function PaneSurfaceRegression() {
  const [width, setWidth] = React.useState(0);
  const [savedSizes, setSavedSizes] = React.useState();
  const measure = React.useCallback((event) => setWidth(event.nativeEvent.layout.width), []);
  const save = React.useCallback((id, sizes) => setSavedSizes({ [id]: sizes }), []);
  return (
    <GestureHandlerRootView testID="scene" style={styles.fill}>
      <PortalProvider shouldAddRootHost={false}>
        <View style={styles.workspace}>
          <Dock id="sidebar" edge="right" />
          <View style={styles.fill} onLayout={measure}>
            <SplitLayout
              root={root}
              savedSizes={savedSizes}
              maximizedPaneId={null}
              windowChromeCorners="none"
              availableWidth={width}
              renderPane={renderPane}
              onResize={save}
            />
          </View>
          <Dock id="explorer" edge="left" />
        </View>
        <View testID="surface0-reference" style={styles.surface0Reference} />
        <View testID="surface1-reference" style={styles.surface1Reference} />
        <FloatingPanelPortalHost />
      </PortalProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create((theme) => ({
  fill: { flex: 1 },
  workspace: {
    flex: 1,
    flexDirection: "row",
    backgroundColor: theme.colors.surfaceWorkspace,
  },
  sidebar: { backgroundColor: theme.colors.surfaceSidebar },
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
