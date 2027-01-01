/* oxlint-disable import/no-unassigned-import -- Install runtime globals before app modules evaluate. */
import "./bootstrap";
import "../src/styles/unistyles";
import { PortalHost, PortalProvider } from "@gorhom/portal";
import { DevTools } from "@react-native-gpui/core/desktop";
import React, { useCallback, useState } from "react";
import { AppRegistry, Pressable, Text, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { StyleSheet, UnistylesRuntime } from "react-native-unistyles";
import { useEdgeResize } from "../src/components/resize-handle";
import { DEFAULT_FLOATING_PANEL_PORTAL_HOST } from "../src/components/ui/floating-panel-portal";
import { ResizableDockFrame } from "../src/shell-layout/resizable-dock-frame";
import { UnistylesProvider } from "./adapters/unistyles";

UnistylesRuntime.setAdaptiveThemes(false);
UnistylesRuntime.setTheme("dark");

const INITIAL_WIDTH = 240;
const MIN_WIDTH = 180;
const MAX_WIDTH = 480;
const TRACE_DURATION_MS =
  typeof globalThis.__PASEO_TRACE_DURATION_MS__ === "number"
    ? globalThis.__PASEO_TRACE_DURATION_MS__
    : 4000;
const ROW_INDICES = Array.from({ length: 40 }, (_, index) => index);

const clampSidebarWidth = (requestedWidth) => {
  "worklet";
  return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(requestedWidth)));
};

function SidebarRows() {
  return (
    <View testID="sidebar-content" style={styles.sidebar}>
      {ROW_INDICES.map((index) => (
        <View key={index} style={styles.sidebarRow}>
          <Text style={styles.rowText}>{`Workspace ${index + 1}`}</Text>
        </View>
      ))}
    </View>
  );
}

function WorkspaceRows() {
  return ROW_INDICES.map((index) => (
    <View key={index} style={styles.workspaceRow}>
      <Text style={styles.rowText}>{`Message row ${index + 1}`}</Text>
    </View>
  ));
}

// Daemon-free scene exercising the real ResizableDockFrame + useEdgeResize drag path
// alongside DevTools.capturePerfTrace for frame-rate and starvation regression checks.
function SidebarResizeRegression() {
  const [width, setWidth] = useState(INITIAL_WIDTH);
  const [traceResult, setTraceResult] = useState(() => JSON.stringify({ status: "idle" }));

  const resize = useEdgeResize({
    edge: "right",
    width,
    enabled: true,
    clampWidth: clampSidebarWidth,
    onResize: setWidth,
  });

  const handleCaptureTrace = useCallback(() => {
    setTraceResult(JSON.stringify({ status: "running" }));
    const run = async () => {
      try {
        const result = await DevTools.capturePerfTrace({ durationMs: TRACE_DURATION_MS });
        setTraceResult(
          JSON.stringify({
            status: "done",
            dir: result.dir,
            nativeFramesPath: result.nativeFramesPath,
            frameCount: result.frameCount,
            lateFrames: result.lateFrames,
            maxDrawMs: result.maxDrawMs,
            reloaded: result.reloaded,
          }),
        );
      } catch (error) {
        setTraceResult(JSON.stringify({ status: "error", error: String(error) }));
      }
    };
    void run();
  }, []);

  return (
    <PortalProvider>
      <GestureHandlerRootView testID="scene" style={styles.root}>
        <View style={styles.shell}>
          <View style={styles.sidebarSlot}>
            <ResizableDockFrame
              docked
              divider
              resize={resize}
              resizeHandleTestID="sidebar-resize-handle"
            >
              <SidebarRows />
            </ResizableDockFrame>
          </View>
          <View testID="workspace-pane" style={styles.workspacePane}>
            <View style={styles.controls}>
              <Pressable
                testID="capture-trace-start"
                onPress={handleCaptureTrace}
                style={styles.button}
              >
                <Text style={styles.rowText}>Capture Trace</Text>
              </Pressable>
              <Text testID="settled-width" style={styles.rowText}>
                {String(width)}
              </Text>
              <Text testID="dragging-state" style={styles.rowText}>
                {resize.dragging ? "dragging" : "idle"}
              </Text>
              <Text testID="trace-result" style={styles.rowText}>
                {traceResult}
              </Text>
            </View>
            <WorkspaceRows />
          </View>
        </View>
        <PortalHost name={DEFAULT_FLOATING_PANEL_PORTAL_HOST} />
      </GestureHandlerRootView>
    </PortalProvider>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: { flex: 1 },
  shell: {
    flex: 1,
    flexDirection: "row",
    backgroundColor: theme.colors.surfaceWorkspace,
  },
  sidebarSlot: {
    flexShrink: 0,
    alignSelf: "stretch",
  },
  sidebar: {
    flex: 1,
    backgroundColor: theme.colors.surfaceSidebar,
    padding: 8,
    gap: 4,
  },
  sidebarRow: {
    height: 24,
    justifyContent: "center",
    paddingHorizontal: 8,
    backgroundColor: theme.colors.surface1,
    borderRadius: 4,
  },
  workspacePane: {
    flex: 1,
    minWidth: 0,
    padding: 12,
    gap: 4,
    backgroundColor: theme.colors.surface0,
  },
  controls: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    marginBottom: 8,
  },
  button: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    backgroundColor: theme.colors.surface1,
    borderRadius: 4,
  },
  workspaceRow: {
    height: 22,
    justifyContent: "center",
    paddingHorizontal: 8,
    backgroundColor: theme.colors.surface1,
    borderRadius: 4,
  },
  rowText: {
    color: theme.colors.foreground,
    fontSize: 12,
  },
}));

AppRegistry.registerComponent(
  "Paseo",
  () => () =>
    React.createElement(UnistylesProvider, null, React.createElement(SidebarResizeRegression)),
);
