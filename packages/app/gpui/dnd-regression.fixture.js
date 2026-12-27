/* oxlint-disable import/no-unassigned-import -- Install runtime globals before app modules evaluate. */
import "./bootstrap";
import "../src/styles/unistyles";
import { PortalProvider } from "@gorhom/portal";
import React, { memo, useCallback, useEffect, useRef, useState } from "react";
import { AppRegistry, Pressable, ScrollView, Text, View } from "react-native";
import { StyleSheet, UnistylesRuntime } from "react-native-unistyles";
import { UnistylesProvider } from "./adapters/unistyles";
import {
  Draggable,
  DragHandle,
  DragProvider,
  DropZone,
  SortableList,
  useDragScrollContainer,
} from "../src/dnd";
import { KeyboardRoot, subscribeHardwareKeyboard } from "../src/keyboard";

UnistylesRuntime.setAdaptiveThemes(false);
UnistylesRuntime.setTheme("dark");

const FILE_PAYLOAD = {
  kind: "workspace-file",
  serverId: "srv-gpui",
  workspaceId: "ws-1",
  path: "src/dnd/pointer-driver.gpui.tsx",
  selection: { kind: "whole_file" },
};

const TAB_PAYLOAD = {
  kind: "workspace-tab",
  paneId: "pane-left",
  tabId: "tab-42",
};

const ACCEPTS_FILE = ["workspace-file"];
const ACCEPTS_TAB = ["workspace-tab"];

let previewRenders = 0;
let siblingRenders = 0;

function FilePreview({ path }) {
  previewRenders += 1;
  return (
    <View style={styles.preview} testID="dnd-file-preview">
      <Text style={styles.label}>{path}</Text>
    </View>
  );
}

const SiblingView = memo(function SiblingView() {
  siblingRenders += 1;
  return (
    <View style={styles.sibling} testID="dnd-sibling">
      <Text style={styles.label}>Sibling</Text>
    </View>
  );
});

const renderFilePreview = (payload) => <FilePreview path={payload.path} />;
const renderTabPreview = (payload) => (
  <View style={styles.preview} testID="dnd-tab-preview">
    <Text style={styles.label}>{payload.tabId}</Text>
  </View>
);

function ScrolledZones({ onZoneDrop }) {
  const scrollRef = useRef(null);
  const { scrollProps, ScrollScope } = useDragScrollContainer({
    scrollRef,
    axis: "vertical",
  });
  const onVisibleDrop = useCallback((ctx) => onZoneDrop("scroll-visible", ctx), [onZoneDrop]);
  const onClippedDrop = useCallback((ctx) => onZoneDrop("scroll-clipped", ctx), [onZoneDrop]);

  return (
    <ScrollView
      ref={scrollRef}
      {...scrollProps}
      style={styles.scroller}
      testID="dnd-scroll-container"
    >
      <ScrollScope>
        <DropZone
          id="scroll-visible"
          accepts={ACCEPTS_TAB}
          onDrop={onVisibleDrop}
          style={styles.scrollZone}
          testID="dnd-scroll-visible"
        >
          <Text style={styles.label}>Visible scroll zone</Text>
        </DropZone>
        <View style={styles.scrollSpacer} />
        <DropZone
          id="scroll-clipped"
          accepts={ACCEPTS_TAB}
          onDrop={onClippedDrop}
          style={styles.scrollZone}
          testID="dnd-scroll-clipped"
        >
          <Text style={styles.label}>Clipped scroll zone</Text>
        </DropZone>
      </ScrollScope>
    </ScrollView>
  );
}

const INITIAL_SORTABLE = [
  { id: "s1", label: "One" },
  { id: "s2", label: "Two" },
  { id: "s3", label: "Three" },
];
const INITIAL_SIDEBAR_ROWS = [
  { id: "sb1", label: "Project Alpha" },
  { id: "sb2", label: "Project Beta" },
  { id: "sb3", label: "Project Gamma" },
];
const sortableKey = (item) => item.id;

function SidebarFixtureRow({ item, isDragging, onPressRow }) {
  const handlePress = useCallback(() => onPressRow(item.id), [item.id, onPressRow]);
  return (
    <DragHandle variant="container" testID={`sidebar-handle-${item.id}`}>
      <Pressable onPress={handlePress} style={styles.sortableRow} testID={`sidebar-row-${item.id}`}>
        <Text style={styles.label}>{`${item.id}:${isDragging ? "dragging" : "idle"}`}</Text>
      </Pressable>
    </DragHandle>
  );
}

function DndRegressionScene() {
  const [sortableItems, setSortableItems] = useState(INITIAL_SORTABLE);
  const [sidebarItems, setSidebarItems] = useState(INITIAL_SIDEBAR_ROWS);
  const [state, setState] = useState({
    drops: [],
    cancels: 0,
    handlePresses: 0,
    bodyPresses: 0,
    tabPresses: 0,
    sidebarPresses: [],
    previewRenders: 0,
    siblingRenders: 0,
    sortableReorders: 0,
    sidebarReorders: 0,
    unhandledEscapes: 0,
  });

  useEffect(() => {
    return subscribeHardwareKeyboard((input) => {
      if (input.phase !== "down" || input.key !== "Escape") return;
      setState((prev) => ({
        ...prev,
        unhandledEscapes: prev.unhandledEscapes + 1,
      }));
    });
  }, []);

  const onSortableReorder = useCallback((next) => {
    setSortableItems(next);
    setState((prev) => ({
      ...prev,
      sortableReorders: prev.sortableReorders + 1,
    }));
  }, []);

  const onSidebarReorder = useCallback((next) => {
    setSidebarItems(next);
    setState((prev) => ({
      ...prev,
      sidebarReorders: prev.sidebarReorders + 1,
    }));
  }, []);

  const onSidebarRowPress = useCallback((id) => {
    setState((prev) => ({
      ...prev,
      sidebarPresses: [...prev.sidebarPresses, id],
    }));
  }, []);

  const renderSidebarItem = useCallback(
    ({ item, isDragging }) => (
      <SidebarFixtureRow item={item} isDragging={isDragging} onPressRow={onSidebarRowPress} />
    ),
    [onSidebarRowPress],
  );

  const renderSortableItem = useCallback(
    ({ item, isDragging }) => (
      <View style={styles.sortableRow} testID={`sortable-row-${item.id}`}>
        <DragHandle
          accessibilityLabel={`Reorder ${item.label}`}
          style={styles.sortableHandle}
          testID={`sortable-handle-${item.id}`}
        >
          <Text style={styles.label}>{isDragging ? "*" : "::"}</Text>
        </DragHandle>
        <Text style={styles.label}>{`${item.id}:${isDragging ? "dragging" : "idle"}`}</Text>
      </View>
    ),
    [],
  );

  const recordDrop = useCallback((zone, ctx) => {
    setState((prev) => ({
      ...prev,
      drops: [
        ...prev.drops,
        {
          zone,
          payload: ctx.payload,
          localPoint: {
            x: Math.round(ctx.localPoint.x),
            y: Math.round(ctx.localPoint.y),
          },
        },
      ],
      previewRenders,
      siblingRenders,
    }));
  }, []);

  const onOuterDrop = useCallback((ctx) => recordDrop("outer-file", ctx), [recordDrop]);
  const onInnerDrop = useCallback((ctx) => recordDrop("inner-tab", ctx), [recordDrop]);

  const onDragEnd = useCallback((result) => {
    setState((prev) => ({
      ...prev,
      cancels: result.dropped ? prev.cancels : prev.cancels + 1,
      previewRenders,
      siblingRenders,
    }));
  }, []);

  const onHandlePress = useCallback(() => {
    setState((prev) => ({
      ...prev,
      handlePresses: prev.handlePresses + 1,
      previewRenders,
      siblingRenders,
    }));
  }, []);

  const onBodyPress = useCallback(() => {
    setState((prev) => ({
      ...prev,
      bodyPresses: prev.bodyPresses + 1,
      previewRenders,
      siblingRenders,
    }));
  }, []);

  const onTabPress = useCallback(() => {
    setState((prev) => ({
      ...prev,
      tabPresses: prev.tabPresses + 1,
      previewRenders,
      siblingRenders,
    }));
  }, []);

  return (
    <View style={styles.root} testID="dnd-scene">
      <SiblingView />
      <View style={styles.stage}>
        <Draggable
          id="file-source"
          payload={FILE_PAYLOAD}
          handleOnly
          renderPreview={renderFilePreview}
          onDragEnd={onDragEnd}
          style={styles.fileSource}
          testID="dnd-file-source"
        >
          <View style={styles.fileRow}>
            <DragHandle
              accessibilityLabel="Drag file handle"
              style={styles.handle}
              testID="dnd-file-handle"
            >
              <Pressable
                onPress={onHandlePress}
                style={styles.handlePressable}
                testID="dnd-file-handle-pressable"
              >
                <Text style={styles.label}>Grip</Text>
              </Pressable>
            </DragHandle>
            <Pressable onPress={onBodyPress} style={styles.fileBody} testID="dnd-file-body">
              <Text style={styles.label}>File Body</Text>
            </Pressable>
          </View>
        </Draggable>

        <Draggable
          id="tab-source"
          payload={TAB_PAYLOAD}
          renderPreview={renderTabPreview}
          onDragEnd={onDragEnd}
          style={styles.tabSource}
          testID="dnd-tab-source"
        >
          <Pressable onPress={onTabPress} style={styles.tabPressable} testID="dnd-tab-pressable">
            <Text style={styles.label}>Tab 42</Text>
          </Pressable>
        </Draggable>

        <DropZone
          id="outer-file"
          accepts={ACCEPTS_FILE}
          onDrop={onOuterDrop}
          style={styles.outerZone}
          testID="dnd-outer-drop"
        >
          <Text style={styles.label}>Outer File Drop</Text>
          <DropZone
            id="inner-tab"
            accepts={ACCEPTS_TAB}
            onDrop={onInnerDrop}
            style={styles.innerZone}
            testID="dnd-inner-drop"
          >
            <Text style={styles.label}>Inner Tab Drop</Text>
          </DropZone>
        </DropZone>

        <ScrolledZones onZoneDrop={recordDrop} />

        <View style={styles.sortableBox}>
          <SortableList
            data={sortableItems}
            keyExtractor={sortableKey}
            renderItem={renderSortableItem}
            onReorder={onSortableReorder}
            handleOnly
            testID="gpui-sortable"
          />
          <View focusable style={styles.blurTarget} testID="sortable-blur-target">
            <Text style={styles.label}>Blur Target</Text>
          </View>
        </View>

        <View style={styles.sidebarBox}>
          <SortableList
            data={sidebarItems}
            keyExtractor={sortableKey}
            renderItem={renderSidebarItem}
            onReorder={onSidebarReorder}
            handleOnly
            testID="gpui-sidebar-sortable"
          />
        </View>
      </View>
      <View style={styles.telemetryBox}>
        <Text testID="dnd-telemetry">
          {JSON.stringify({
            ...state,
            sortableOrder: sortableItems.map(sortableKey),
            sidebarOrder: sidebarItems.map(sortableKey),
          })}
        </Text>
      </View>
    </View>
  );
}

function DndRegressionRoot() {
  return (
    <UnistylesProvider>
      <KeyboardRoot>
        <PortalProvider>
          <DragProvider>
            <DndRegressionScene />
          </DragProvider>
        </PortalProvider>
      </KeyboardRoot>
    </UnistylesProvider>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: {
    flex: 1,
    padding: 20,
    backgroundColor: theme.colors.surface0,
  },
  stage: {
    flex: 1,
    position: "relative",
    marginTop: 12,
  },
  sibling: {
    width: 120,
    height: 28,
    justifyContent: "center",
  },
  fileSource: {
    position: "absolute",
    left: 20,
    top: 20,
    width: 200,
    height: 48,
    backgroundColor: theme.colors.surface2,
  },
  fileRow: {
    flex: 1,
    flexDirection: "row",
  },
  handle: {
    width: 56,
    height: 48,
    backgroundColor: theme.colors.surface3,
  },
  handlePressable: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  fileBody: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  tabSource: {
    position: "absolute",
    left: 20,
    top: 96,
    width: 160,
    height: 48,
    backgroundColor: theme.colors.surface2,
  },
  tabPressable: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  outerZone: {
    position: "absolute",
    left: 280,
    top: 20,
    width: 240,
    height: 180,
    padding: 16,
    backgroundColor: theme.colors.surface1,
  },
  innerZone: {
    marginTop: 16,
    width: 160,
    height: 96,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.colors.surface2,
  },
  scroller: {
    position: "absolute",
    left: 280,
    top: 224,
    width: 240,
    height: 96,
    backgroundColor: theme.colors.surface1,
  },
  scrollZone: {
    height: 56,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.colors.surface2,
  },
  scrollSpacer: {
    height: 180,
  },
  preview: {
    width: 140,
    height: 36,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.colors.surface3,
  },
  label: {
    color: theme.colors.foreground,
    fontSize: 13,
  },
  telemetryBox: {
    height: 40,
    overflow: "hidden",
  },
  sortableBox: {
    position: "absolute",
    left: 20,
    top: 170,
    width: 220,
  },
  sidebarBox: {
    position: "absolute",
    left: 280,
    top: 340,
    width: 240,
  },
  sortableRow: {
    height: 40,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: theme.colors.surface2,
    marginBottom: 4,
  },
  sortableHandle: {
    width: 44,
    height: 40,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.colors.surface3,
  },
  blurTarget: {
    marginTop: 8,
    height: 32,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.colors.surface1,
  },
}));

AppRegistry.registerComponent("Paseo", () => DndRegressionRoot);
