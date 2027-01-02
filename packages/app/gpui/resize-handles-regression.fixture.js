/* oxlint-disable import/no-unassigned-import -- Install runtime globals before app modules evaluate. */
import "./bootstrap";
import "../src/styles/unistyles";
import { PortalProvider } from "@gorhom/portal";
import React from "react";
import { AppRegistry, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { StyleSheet, UnistylesRuntime } from "react-native-unistyles";
import { useEdgeResize } from "../src/components/resize-handle";
import { SplitLayout } from "../src/components/split-layout";
import { FloatingPanelPortalHost } from "../src/components/ui/floating-panel-portal";
import { WorkspacePaneSurface } from "../src/components/workspace-pane-surface";
import { ResizableDockFrame } from "../src/shell-layout/resizable-dock-frame";
import { UnistylesProvider } from "./adapters/unistyles";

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
  return <WorkspacePaneSurface testID={id} />;
}

// Daemon-free scene exercising both docked sidebars and a horizontal split divider together so
// native GPUI drag tests can verify full-height resizing on every edge.
function ResizeHandlesRegression() {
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
}));

AppRegistry.registerComponent(
  "Paseo",
  () => () =>
    React.createElement(UnistylesProvider, null, React.createElement(ResizeHandlesRegression)),
);
