import React, {
  act,
  createRef,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { FlatList, ScrollView, StyleSheet as RNStyleSheet, Text, View } from "react-native";
import { PortalHost, PortalProvider } from "@gorhom/portal";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  useViewportWindowHold,
  ViewportWindow,
  ViewportWindowCell,
} from "@/components/viewport-window";
import { dispatchTopOverlayKeyDown, useOverlayKeyHandler } from "@/keyboard";
import { OVERLAY_Z } from "@/lib/overlay-root";
import {
  DragHandle,
  DragProvider,
  DropZone,
  SortableList,
  useDragScrollContainer,
  type DragPayload,
  type DropContext,
  type SortableExternalDrop,
  type SortableItemLayout,
  type SortableListCellInfo,
  type SortableListRenderItemInfo,
} from "./index";

vi.stubGlobal("React", React);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

interface RowItem {
  id: string;
  label: string;
  size: number;
}

const keyOf = (item: RowItem) => item.id;
const noop = () => {};
const invert = (prev: boolean) => !prev;

const styles = RNStyleSheet.create({
  stage: { position: "relative", width: 600, height: 420 },
  verticalList: { width: 240 },
  flexHost: { display: "flex", flexDirection: "column", width: 320, height: 260 },
  flexList: { flex: 1, marginTop: -1, marginBottom: -12 },
  rowContent: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 8,
    gap: 8,
    backgroundColor: "#f4f4f5",
  },
  nestedHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 8,
    gap: 8,
    backgroundColor: "#f4f4f5",
    height: 32,
  },
  nestedWorkspaceRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 8,
    gap: 8,
    backgroundColor: "#f4f4f5",
    height: 36,
  },
  virtualizedRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 8,
    gap: 8,
    backgroundColor: "#f4f4f5",
    height: 40,
  },
  handle: { width: 24, height: 24 },
  tabContent: {
    height: 36,
    justifyContent: "center",
    alignItems: "center",
    paddingHorizontal: 8,
    backgroundColor: "#e4e4e7",
  },
  scroller: { width: 280, height: 120 },
  nestedScroller: { width: 280, height: 160 },
  windowedScroller: { width: 280, height: 200 },
  spacer: { height: 60 },
  customIndicator: { width: 3, height: 36, backgroundColor: "#2563eb" },
  crossPaneRow: { flexDirection: "row", gap: 40 },
  splitBodyZone: { marginTop: 24, width: 320, height: 140 },
});

type TabPayload = Extract<DragPayload, { kind: "workspace-tab" }>;
const getPaneAPayload = (item: RowItem): TabPayload => ({
  kind: "workspace-tab",
  paneId: "pane-a",
  tabId: item.id,
});
const getPaneBPayload = (item: RowItem): TabPayload => ({
  kind: "workspace-tab",
  paneId: "pane-b",
  tabId: item.id,
});
const acceptsForPaneB = (payload: DragPayload): payload is TabPayload =>
  payload.kind === "workspace-tab" && payload.paneId !== "pane-b";
const removeItemById = (items: RowItem[], id: string) => items.filter((item) => item.id !== id);
const insertTabAt = (items: RowItem[], index: number, id: string): RowItem[] => {
  const next = items.slice();
  next.splice(index, 0, { id, label: id.toUpperCase(), size: 80 });
  return next;
};

interface CrossPaneDropRecord {
  target: string;
  tabId: string;
  paneId: string;
  index?: number;
}

function CrossPaneScene({
  drops,
  layouts,
}: {
  drops: CrossPaneDropRecord[];
  layouts: Map<string, SortableItemLayout>;
}) {
  const [paneA, setPaneA] = useState<RowItem[]>([
    { id: "a1", label: "A1", size: 80 },
    { id: "a2", label: "A2", size: 80 },
  ]);
  const [paneB, setPaneB] = useState<RowItem[]>([{ id: "b1", label: "B1", size: 80 }]);

  const handleExternalDropB = useCallback(
    (payload: TabPayload, insertionIndex: number) => {
      drops.push({
        target: "pane-b-strip",
        tabId: payload.tabId,
        paneId: payload.paneId,
        index: insertionIndex,
      });
      setPaneA((prev) => removeItemById(prev, payload.tabId));
      setPaneB((prev) => insertTabAt(prev, insertionIndex, payload.tabId));
    },
    [drops],
  );

  const externalDropB = useMemo<SortableExternalDrop<"workspace-tab">>(
    () => ({
      accepts: acceptsForPaneB,
      onDrop: handleExternalDropB,
    }),
    [handleExternalDropB],
  );

  const handleReorderA = useCallback((next: RowItem[]) => setPaneA(next), []);
  const handleReorderB = useCallback((next: RowItem[]) => setPaneB(next), []);

  const renderTab = useCallback(
    ({ item }: SortableListRenderItemInfo<RowItem>) => (
      <View
        accessible
        accessibilityRole="button"
        tabIndex={0}
        testID={`xtab-${item.id}`}
        style={[styles.tabContent, { width: item.size }]}
      >
        <Text>{item.label}</Text>
      </View>
    ),
    [],
  );

  const handleSplitDrop = useCallback(
    (ctx: DropContext<TabPayload>) => {
      drops.push({
        target: "split-body",
        tabId: ctx.payload.tabId,
        paneId: ctx.payload.paneId,
      });
    },
    [drops],
  );

  const handleItemLayout = useCallback(
    (key: string, layout: SortableItemLayout) => {
      layouts.set(key, layout);
    },
    [layouts],
  );

  return (
    <View style={styles.stage}>
      <View style={styles.crossPaneRow}>
        <SortableList
          data={paneA}
          keyExtractor={keyOf}
          renderItem={renderTab}
          onReorder={handleReorderA}
          axis="horizontal"
          dragAxis="both"
          feedback="indicator"
          getItemPayload={getPaneAPayload}
          onItemLayout={handleItemLayout}
          testID="pane-a-list"
        />
        <SortableList
          data={paneB}
          keyExtractor={keyOf}
          renderItem={renderTab}
          onReorder={handleReorderB}
          axis="horizontal"
          dragAxis="both"
          feedback="indicator"
          getItemPayload={getPaneBPayload}
          externalDrop={externalDropB}
          testID="pane-b-list"
        />
      </View>
      <DropZone
        id="split-body"
        accepts={["workspace-tab"]}
        onDrop={handleSplitDrop}
        style={styles.splitBodyZone}
        testID="split-body-zone"
      >
        <Text>Pane body</Text>
      </DropZone>
    </View>
  );
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function mount(element: ReactElement) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <PortalProvider shouldAddRootHost={false}>
        <DragProvider>
          {element}
          <PortalHost name="root" />
        </DragProvider>
      </PortalProvider>,
    );
  });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function byId(testID: string): HTMLElement {
  const el = document.querySelector(`[data-testid="${testID}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`Missing data-testid="${testID}"`);
  return el;
}

function centerOf(el: Element): { x: number; y: number } {
  const rect = el.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

function firePointer(target: EventTarget, type: string, x: number, y: number, pointerId: number) {
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId,
      pointerType: "mouse",
      button: 0,
      clientX: x,
      clientY: y,
    }),
  );
}

function parseTranslateY(el: HTMLElement): number {
  const transform = getComputedStyle(el).transform;
  if (!transform || transform === "none") return 0;
  const matrix = new DOMMatrixReadOnly(transform);
  return Math.round(matrix.m42);
}

async function scrollElementUntil(
  el: HTMLElement,
  targetTop: number,
  isReady: () => boolean,
): Promise<void> {
  await expect
    .poll(
      () => {
        const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
        const nextTop = Math.min(targetTop, maxScrollTop);
        act(() => {
          el.scrollTop = nextTop;
          el.dispatchEvent(new Event("scroll"));
        });
        return el.scrollTop >= targetTop && isReady();
      },
      { timeout: 4000, interval: 40 },
    )
    .toBe(true);
}

// A row is in the DOM before a grown virtualized list has re-measured its drop rect, and releasing
// then misses the list. A sibling making room for the dragged row shows the drop slot is ready.
async function hoverUntilTranslateY(
  sibling: HTMLElement,
  translateY: number,
  point: { x: number; y: number },
  pointerId: number,
): Promise<void> {
  await expect
    .poll(
      () => {
        act(() => {
          firePointer(window, "pointermove", point.x, point.y, pointerId);
        });
        return parseTranslateY(sibling);
      },
      { timeout: 4000 },
    )
    .toBe(translateY);
}

interface NestedProjectBlock {
  id: string;
  rows: RowItem[];
}

const nestedProjectKey = (p: NestedProjectBlock) => p.id;

function NestedProjectBlockView({
  project,
  editingRowId,
  onReorderRows,
}: {
  project: NestedProjectBlock;
  editingRowId?: string;
  onReorderRows: (projectId: string, nextRows: RowItem[]) => void;
}) {
  const handleRowReorder = useCallback(
    (nextRows: RowItem[]) => onReorderRows(project.id, nextRows),
    [onReorderRows, project.id],
  );
  const renderRow = useCallback(
    ({ item: row }: SortableListRenderItemInfo<RowItem>) => (
      <DragHandle
        variant="container"
        disabled={row.id === editingRowId}
        testID={`ws-handle-${row.id}`}
      >
        <View testID={`ws-row-${row.id}`} style={styles.nestedWorkspaceRow}>
          <Text>{row.label}</Text>
        </View>
      </DragHandle>
    ),
    [editingRowId],
  );
  return (
    <View testID={`project-${project.id}`}>
      <DragHandle variant="container" testID={`project-handle-${project.id}`}>
        <View
          accessibilityRole="button"
          testID={`project-header-${project.id}`}
          style={styles.nestedHeaderRow}
        >
          <Text>{project.id}</Text>
        </View>
      </DragHandle>
      <SortableList
        data={project.rows}
        keyExtractor={keyOf}
        onReorder={handleRowReorder}
        handleOnly
        testID={`project-rows-${project.id}`}
        renderItem={renderRow}
      />
    </View>
  );
}

const INITIAL_NESTED_PROJECTS: NestedProjectBlock[] = [
  {
    id: "p1",
    rows: [
      { id: "w1", label: "W1", size: 36 },
      { id: "w2", label: "W2", size: 36 },
      { id: "w3", label: "W3", size: 36 },
    ],
  },
  {
    id: "p2",
    rows: [
      { id: "w4", label: "W4", size: 36 },
      { id: "w5", label: "W5", size: 36 },
    ],
  },
];

function NestedSidebarScene({
  editingRowId,
  projectReorders,
  workspaceReorders,
}: {
  editingRowId?: string;
  projectReorders: string[][];
  workspaceReorders: Array<{ projectId: string; order: string[] }>;
}) {
  const scrollRef = useRef<ScrollView>(null);
  const { scrollProps, ScrollScope } = useDragScrollContainer({
    scrollRef,
    axis: "vertical",
    edgePx: 28,
    maxSpeedPx: 12,
  });
  const [projects, setProjects] = useState<NestedProjectBlock[]>(INITIAL_NESTED_PROJECTS);

  const handleProjectReorder = useCallback(
    (next: NestedProjectBlock[]) => {
      projectReorders.push(next.map(nestedProjectKey));
      setProjects(next);
    },
    [projectReorders],
  );

  const handleReorderRows = useCallback(
    (projectId: string, nextRows: RowItem[]) => {
      workspaceReorders.push({ projectId, order: nextRows.map(keyOf) });
      setProjects((prev) =>
        prev.map((project) =>
          project.id === projectId ? { ...project, rows: nextRows } : project,
        ),
      );
    },
    [workspaceReorders],
  );

  const renderProject = useCallback(
    ({ item }: SortableListRenderItemInfo<NestedProjectBlock>) => (
      <NestedProjectBlockView
        project={item}
        editingRowId={editingRowId}
        onReorderRows={handleReorderRows}
      />
    ),
    [editingRowId, handleReorderRows],
  );

  return (
    <ScrollView
      ref={scrollRef}
      style={styles.nestedScroller}
      {...scrollProps}
      testID="nested-sidebar-scroll"
    >
      <ScrollScope>
        <SortableList
          data={projects}
          keyExtractor={nestedProjectKey}
          renderItem={renderProject}
          onReorder={handleProjectReorder}
          handleOnly
          testID="nested-projects"
        />
      </ScrollScope>
    </ScrollView>
  );
}

const INITIAL_VIRTUALIZED_ITEMS: RowItem[] = Array.from({ length: 45 }, (_, i) => ({
  id: `v${i}`,
  label: `Row ${i}`,
  size: 40,
}));
const ONE_CELL: readonly number[] = [0];
const oneCellKey = () => "content";

function VirtualizedSidebarScene({
  reorderLog,
  removeKeyRef,
}: {
  reorderLog: string[][];
  removeKeyRef: { current: ((id: string) => void) | null };
}) {
  const scrollRef = useRef<FlatList<number>>(null);
  const { scrollProps, ScrollScope } = useDragScrollContainer({
    scrollRef,
    axis: "vertical",
  });
  const [items, setItems] = useState<RowItem[]>(INITIAL_VIRTUALIZED_ITEMS);
  removeKeyRef.current = (id: string) => {
    setItems((prev) => removeItemById(prev, id));
  };

  const handleReorder = useCallback(
    (next: RowItem[]) => {
      reorderLog.push(next.map(keyOf));
      setItems(next);
    },
    [reorderLog],
  );

  const renderRow = useCallback(
    ({ item }: SortableListRenderItemInfo<RowItem>) => (
      <DragHandle variant="container" testID={`vhandle-${item.id}`}>
        <View testID={`vrow-${item.id}`} style={styles.virtualizedRow}>
          <Text>{item.label}</Text>
        </View>
      </DragHandle>
    ),
    [],
  );

  const renderContentCell = useCallback(
    () => (
      <ScrollScope>
        <SortableList
          data={items}
          keyExtractor={keyOf}
          renderItem={renderRow}
          onReorder={handleReorder}
          handleOnly
          virtualized
          testID="virtualized-sortable"
        />
      </ScrollScope>
    ),
    [ScrollScope, handleReorder, items, renderRow],
  );

  return (
    <FlatList
      ref={scrollRef}
      data={ONE_CELL}
      keyExtractor={oneCellKey}
      renderItem={renderContentCell}
      extraData={items}
      style={styles.scroller}
      {...scrollProps}
      testID="virtualized-outer-list"
    />
  );
}

describe("SortableList browser behavior", () => {
  it("reorders vertically with displace feedback, 0 sibling renderItem calls across 25 moves, accurate default preview anchoring across Drag 1 and Drag 2, and clean Escape / same-slot reset", async () => {
    const initial: RowItem[] = [
      { id: "a", label: "Alpha", size: 40 },
      { id: "b", label: "Beta", size: 60 },
      { id: "c", label: "Gamma", size: 40 },
    ];
    const renderCounts: Record<string, number> = { a: 0, b: 0, c: 0 };
    const reorderLog: Array<{ order: string[]; moved: string; from: number; to: number }> = [];

    function VerticalScene() {
      const [items, setItems] = useState(initial);
      const handleReorder = useCallback(
        (next: RowItem[], movedKey: string, fromIndex: number, toIndex: number) => {
          reorderLog.push({
            order: next.map(keyOf),
            moved: movedKey,
            from: fromIndex,
            to: toIndex,
          });
          setItems(next);
        },
        [],
      );
      const renderItem = useCallback(({ item }: SortableListRenderItemInfo<RowItem>) => {
        renderCounts[item.id] = (renderCounts[item.id] ?? 0) + 1;
        return (
          <View
            testID={`row-${item.id}`}
            style={[styles.rowContent, { height: item.size, width: 240 }]}
          >
            <DragHandle accessibilityLabel={`Move ${item.label}`} testID={`handle-${item.id}`}>
              <View style={styles.handle}>
                <Text>::</Text>
              </View>
            </DragHandle>
            <Text testID={`label-${item.id}`}>{item.label}</Text>
          </View>
        );
      }, []);

      return (
        <View style={styles.stage}>
          <SortableList
            data={items}
            keyExtractor={keyOf}
            renderItem={renderItem}
            onReorder={handleReorder}
            style={styles.verticalList}
            testID="vertical-list"
          />
        </View>
      );
    }

    mount(<VerticalScene />);

    // Outer Draggable wrapper when handleOnly={false} MUST NOT have tabIndex={0}
    const rowA = byId("row-a");
    const outerDraggable = rowA.parentElement;
    expect(outerDraggable?.getAttribute("tabindex")).toBeNull();
    expect(byId("handle-a").getAttribute("tabindex")).toBe("0");

    // Start Drag 1 on row A and verify default preview anchors under pointer
    const rowABoxBefore = rowA.getBoundingClientRect();
    const startPt = { x: rowABoxBefore.left + 20, y: rowABoxBefore.top + 12 };
    const targetC = centerOf(byId("row-c"));

    act(() => {
      firePointer(rowA, "pointerdown", startPt.x, startPt.y, 1);
      firePointer(window, "pointermove", startPt.x, startPt.y + 8, 1);
    });

    const previewEl = byId("dnd-overlay-preview");
    await expect
      .poll(() => Math.round(previewEl.firstElementChild?.getBoundingClientRect().left ?? 0))
      .toBe(Math.round(rowABoxBefore.left));
    expect(Math.round(previewEl.firstElementChild?.getBoundingClientRect().width ?? 0)).toBe(240);

    // Record sibling render counts right after drag activates, then perform 25 pointer moves
    const bBeforeMoves = renderCounts.b;
    const cBeforeMoves = renderCounts.c;
    act(() => {
      for (let i = 1; i <= 25; i += 1) {
        const t = i / 25;
        firePointer(
          window,
          "pointermove",
          startPt.x,
          startPt.y + 8 + (targetC.y - (startPt.y + 8)) * t,
          1,
        );
      }
    });
    expect(renderCounts.b).toBe(bBeforeMoves);
    expect(renderCounts.c).toBe(cBeforeMoves);

    // Sibling B's transform host should be displaced upward (-40px)
    const rowBTransformHost = byId("row-b").parentElement?.parentElement;
    if (!rowBTransformHost) throw new Error("Missing row B transform host");
    await expect.poll(() => parseTranslateY(rowBTransformHost)).toBe(-40);

    // Drop on C -> commits [b, c, a]
    act(() => {
      firePointer(window, "pointerup", startPt.x, targetC.y, 1);
    });
    expect(reorderLog).toEqual([{ order: ["b", "c", "a"], moved: "a", from: 0, to: 2 }]);
    await expect.poll(() => parseTranslateY(rowBTransformHost)).toBe(0);

    // Drag 2 after reorder: grab A (now at index 2), displace B, then press Escape -> cancels & resets
    const rowAAfterReorder = byId("row-a");
    const rowABox2 = rowAAfterReorder.getBoundingClientRect();
    const rowBBox2 = byId("row-b").getBoundingClientRect();
    const drag2Start = { x: rowABox2.left + 18, y: rowABox2.top + 15 };
    act(() => {
      firePointer(rowAAfterReorder, "pointerdown", drag2Start.x, drag2Start.y, 2);
      firePointer(window, "pointermove", drag2Start.x, drag2Start.y - 8, 2);
    });
    // Default preview on Drag 2 anchors cleanly to A's NEW post-reorder position (not stale Drag 1!)
    const previewEl2 = byId("dnd-overlay-preview");
    await expect
      .poll(() => Math.round(previewEl2.firstElementChild?.getBoundingClientRect().top ?? -1))
      .toBe(Math.round(rowABox2.top));
    act(() => {
      firePointer(window, "pointermove", drag2Start.x, drag2Start.y - 28, 2);
    });
    await expect
      .poll(() => Math.round(previewEl2.firstElementChild?.getBoundingClientRect().top ?? -1))
      .toBe(Math.round(rowABox2.top - 20));
    act(() => {
      firePointer(window, "pointermove", drag2Start.x, rowBBox2.top + 10, 2);
    });
    const rowBHost2 = byId("row-b").parentElement?.parentElement;
    if (!rowBHost2) throw new Error("Missing row B transform host");
    await expect.poll(() => parseTranslateY(rowBHost2)).toBe(40);
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await expect.poll(() => parseTranslateY(rowBHost2)).toBe(0);
    expect(reorderLog).toHaveLength(1);

    // Same-slot drop: move over sibling then return to own slot and release -> no onReorder
    const rowCBox = byId("row-c").getBoundingClientRect();
    const drag3Start = centerOf(byId("row-c"));
    act(() => {
      firePointer(byId("row-c"), "pointerdown", drag3Start.x, drag3Start.y, 3);
      firePointer(window, "pointermove", drag3Start.x, drag3Start.y - 8, 3);
      firePointer(window, "pointermove", drag3Start.x, rowBBox2.top + 10, 3);
      firePointer(window, "pointermove", drag3Start.x, rowCBox.top + rowCBox.height / 2, 3);
      firePointer(window, "pointerup", drag3Start.x, rowCBox.top + rowCBox.height / 2, 3);
    });
    await expect.poll(() => parseTranslateY(rowBHost2)).toBe(0);
    expect(reorderLog).toHaveLength(1);
  });

  it("reorders horizontally in indicator mode with custom renderInsertionIndicator and enforces handleOnly", () => {
    const initial: RowItem[] = [
      { id: "t1", label: "Tab 1", size: 80 },
      { id: "t2", label: "Tab 2", size: 100 },
      { id: "t3", label: "Tab 3", size: 80 },
    ];
    const reorderLog: string[][] = [];
    const indicatorIndices: number[] = [];

    function HorizontalScene() {
      const [items, setItems] = useState(initial);
      const handleReorder = useCallback((next: RowItem[]) => {
        reorderLog.push(next.map(keyOf));
        setItems(next);
      }, []);
      const renderItem = useCallback(
        ({ item }: SortableListRenderItemInfo<RowItem>) => (
          <View testID={`tab-${item.id}`} style={[styles.tabContent, { width: item.size }]}>
            <DragHandle
              accessibilityLabel={`Reorder ${item.label}`}
              testID={`tab-handle-${item.id}`}
            >
              <Text>{item.label}</Text>
            </DragHandle>
            <Text testID={`tab-body-${item.id}`}>body</Text>
          </View>
        ),
        [],
      );
      const renderIndicator = useCallback((index: number) => {
        indicatorIndices.push(index);
        return <View testID={`custom-ind-${index}`} style={styles.customIndicator} />;
      }, []);

      return (
        <View style={styles.stage}>
          <SortableList
            data={items}
            keyExtractor={keyOf}
            renderItem={renderItem}
            onReorder={handleReorder}
            axis="horizontal"
            feedback="indicator"
            handleOnly
            renderInsertionIndicator={renderIndicator}
            testID="tab-list"
          />
        </View>
      );
    }

    mount(<HorizontalScene />);

    // handleOnly: dragging tab-body does NOT start drag
    const body1 = centerOf(byId("tab-body-t1"));
    const tab3 = centerOf(byId("tab-t3"));
    act(() => {
      firePointer(byId("tab-body-t1"), "pointerdown", body1.x, body1.y, 10);
      firePointer(window, "pointermove", body1.x + 12, body1.y, 10);
      firePointer(window, "pointermove", tab3.x + 20, body1.y, 10);
      firePointer(window, "pointerup", tab3.x + 20, body1.y, 10);
    });
    expect(reorderLog).toEqual([]);

    // Dragging tab-handle-t1 past t3 midpoint shows indicator at index 3 and reorders [t2, t3, t1]
    const h1 = centerOf(byId("tab-handle-t1"));
    const t3Rect = byId("tab-t3").getBoundingClientRect();
    act(() => {
      firePointer(byId("tab-handle-t1"), "pointerdown", h1.x, h1.y, 11);
      firePointer(window, "pointermove", h1.x + 12, h1.y, 11);
      firePointer(window, "pointermove", t3Rect.right - 10, h1.y, 11);
    });
    expect(document.querySelector('[data-testid="custom-ind-3"]')).not.toBeNull();
    expect(indicatorIndices).toContain(3);

    act(() => {
      firePointer(window, "pointerup", t3Rect.right - 10, h1.y, 11);
    });
    expect(document.querySelector('[data-testid="custom-ind-3"]')).toBeNull();
    expect(reorderLog).toEqual([["t2", "t3", "t1"]]);
  });

  it("applies caller margins and flex: 1 directly to the single outer measured container and works inside useDragScrollContainer", () => {
    const initial: RowItem[] = [
      { id: "r1", label: "Row 1", size: 48 },
      { id: "r2", label: "Row 2", size: 48 },
      { id: "r3", label: "Row 3", size: 48 },
      { id: "r4", label: "Row 4", size: 48 },
    ];
    const reorderLog: string[][] = [];

    function ScrolledAndStyledScene() {
      const [items, setItems] = useState(initial);
      const scrollRef = useRef<ScrollView>(null);
      const { scrollProps, ScrollScope } = useDragScrollContainer({
        scrollRef,
        axis: "vertical",
      });
      const handleReorder = useCallback((next: RowItem[]) => {
        reorderLog.push(next.map(keyOf));
        setItems(next);
      }, []);
      const renderItem = useCallback(
        ({ item }: SortableListRenderItemInfo<RowItem>) => (
          <View testID={`srow-${item.id}`} style={[styles.rowContent, { height: item.size }]}>
            <Text>{item.label}</Text>
          </View>
        ),
        [],
      );

      return (
        <View>
          <View style={styles.flexHost} testID="flex-host">
            <SortableList
              data={items.slice(0, 2)}
              keyExtractor={keyOf}
              renderItem={renderItem}
              onReorder={noop}
              style={styles.flexList}
              testID="styled-list"
            />
          </View>
          <ScrollView ref={scrollRef} {...scrollProps} style={styles.scroller} testID="scroller">
            <ScrollScope>
              <View style={styles.spacer} />
              <SortableList
                data={items}
                keyExtractor={keyOf}
                renderItem={renderItem}
                onReorder={handleReorder}
                testID="scrolled-list"
              />
            </ScrollScope>
          </ScrollView>
        </View>
      );
    }

    mount(<ScrolledAndStyledScene />);

    // Verify caller flex: 1 and negative margins landed directly on the single outer container
    const flexHost = byId("flex-host");
    const styledList = byId("styled-list");
    expect(styledList.parentElement).toBe(flexHost);
    const computed = getComputedStyle(styledList);
    expect(computed.marginTop).toBe("-1px");
    expect(computed.marginBottom).toBe("-12px");
    // flex: 1 fills host (260px) minus negative margins (+1 +12 = 273px)
    expect(Math.round(styledList.getBoundingClientRect().height)).toBe(273);

    // Start drag at top of scroll container (r1), then scroll down mid-drag and drop onto r4
    const scrollerEl = byId("scroller");
    const scrolledRows = Array.from(
      byId("scrolled-list").querySelectorAll<HTMLElement>('[data-testid^="srow-"]'),
    );
    const r1El = scrolledRows[0];
    if (!r1El) throw new Error("Missing r1");
    const p1 = centerOf(r1El);
    const scrollerBox = scrollerEl.getBoundingClientRect();
    act(() => {
      firePointer(r1El, "pointerdown", p1.x, p1.y, 20);
      firePointer(window, "pointermove", p1.x, p1.y + 8, 20);
    });
    // Mid-drag scroll shifts the list upward inside ScrollScope; drop near bottom of viewport lands on r4
    scrollerEl.scrollTop = 132;
    act(() => {
      scrollerEl.dispatchEvent(new Event("scroll"));
      firePointer(window, "pointermove", p1.x, scrollerBox.bottom - 12, 20);
      firePointer(window, "pointerup", p1.x, scrollerBox.bottom - 12, 20);
    });
    expect(reorderLog).toEqual([["r2", "r3", "r4", "r1"]]);
  });

  it("supports keyboard reorder via DragHandle with live announcements, disabled cancel, and nested input/button pass-through", () => {
    const initial: RowItem[] = [
      { id: "k1", label: "First", size: 40 },
      { id: "k2", label: "Second", size: 40 },
      { id: "k3", label: "Third", size: 40 },
    ];
    const reorderLog: string[][] = [];

    function KeyboardScene() {
      const [items, setItems] = useState(initial);
      const [disabled, setDisabled] = useState(false);
      const toggleDisabled = useCallback(() => setDisabled(invert), []);
      const handleReorder = useCallback((next: RowItem[]) => {
        reorderLog.push(next.map(keyOf));
        setItems(next);
      }, []);
      const renderItem = useCallback(
        ({ item }: SortableListRenderItemInfo<RowItem>) => (
          <View testID={`krow-${item.id}`} style={[styles.rowContent, { height: item.size }]}>
            <DragHandle accessibilityLabel={`Reorder ${item.label}`} testID={`khandle-${item.id}`}>
              <Text>grip</Text>
              {item.id === "k1" ? <input data-testid="nested-input" type="text" /> : null}
            </DragHandle>
            <Text>{item.label}</Text>
          </View>
        ),
        [],
      );
      return (
        <View>
          <button data-testid="toggle-disabled" type="button" onClick={toggleDisabled}>
            toggle
          </button>
          <SortableList
            data={items}
            keyExtractor={keyOf}
            renderItem={renderItem}
            onReorder={handleReorder}
            disabled={disabled}
            handleOnly
            testID="kbd-list"
          />
        </View>
      );
    }

    mount(<KeyboardScene />);

    // Nested <input>, nested <button>, and a <span> inside that nested <button> inside the handle
    // must all pass cancelable Space/Enter events through unhandled without lifting the row.
    const liveRegion = byId("kbd-list-live-region");
    const nestedBtn = document.createElement("button");
    nestedBtn.type = "button";
    const nestedBtnSpan = document.createElement("span");
    nestedBtnSpan.textContent = "btn";
    nestedBtn.appendChild(nestedBtnSpan);
    byId("khandle-k2").appendChild(nestedBtn);

    const inputKey = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
    const btnKey = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    const spanKey = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
    act(() => {
      byId("nested-input").dispatchEvent(inputKey);
      nestedBtn.dispatchEvent(btnKey);
      nestedBtnSpan.dispatchEvent(spanKey);
    });
    expect([inputKey.defaultPrevented, btnKey.defaultPrevented, spanKey.defaultPrevented]).toEqual([
      false,
      false,
      false,
    ]);
    expect(liveRegion.textContent).toBe("");

    // Space lifts k1, ArrowDown twice moves to position 3, Enter drops and commits
    const handle1 = byId("khandle-k1");
    act(() => {
      handle1.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    });
    expect(liveRegion.textContent).toContain("Picked up");
    act(() => {
      handle1.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      handle1.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(liveRegion.textContent).toContain("position 3 of 3");
    act(() => {
      handle1.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(liveRegion.textContent).toContain("Dropped");
    expect(reorderLog).toEqual([["k2", "k3", "k1"]]);

    // Disabling the list mid-lift cancels cleanly without committing
    act(() => {
      byId("khandle-k2").dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
      byId("khandle-k2").dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
    });
    act(() => {
      byId("toggle-disabled").click();
    });
    expect(liveRegion.textContent.toLowerCase()).toContain("cancel");
    expect(reorderLog).toHaveLength(1);
  });

  it("supports cross-container horizontal transfer with custom workspace-tab payload, DropZone drop, Escape cancel, and non-handleOnly keyboard reorder", () => {
    const drops: CrossPaneDropRecord[] = [];
    const layouts = new Map<string, SortableItemLayout>();

    mount(<CrossPaneScene drops={drops} layouts={layouts} />);

    // 1. Drag a1 from pane-a into pane-b before b1 (index 0), verify indicator appears and drop transfers it
    const a1 = centerOf(byId("xtab-a1"));
    const b1Rect = byId("xtab-b1").getBoundingClientRect();
    act(() => {
      firePointer(byId("xtab-a1"), "pointerdown", a1.x, a1.y, 40);
      firePointer(window, "pointermove", a1.x + 10, a1.y, 40);
      firePointer(window, "pointermove", b1Rect.left + 10, b1Rect.top + 10, 40);
    });
    expect(
      document.querySelector('[data-testid="pane-b-list-insertion-indicator"]'),
    ).not.toBeNull();

    // Escape mid-drag cancels and hides pane-b indicator without dropping
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector('[data-testid="pane-b-list-insertion-indicator"]')).toBeNull();
    expect(drops).toEqual([]);

    // Now actually drop a1 into pane-b at index 0
    act(() => {
      firePointer(byId("xtab-a1"), "pointerdown", a1.x, a1.y, 41);
      firePointer(window, "pointermove", a1.x + 10, a1.y, 41);
      firePointer(window, "pointermove", b1Rect.left + 10, b1Rect.top + 10, 41);
      firePointer(window, "pointerup", b1Rect.left + 10, b1Rect.top + 10, 41);
    });
    expect(drops).toEqual([{ target: "pane-b-strip", tabId: "a1", paneId: "pane-a", index: 0 }]);

    // 2. Drag a2 downward onto split-body DropZone (proves dragAxis="both" allows vertical movement!)
    const a2 = centerOf(byId("xtab-a2"));
    const splitCenter = centerOf(byId("split-body-zone"));
    act(() => {
      firePointer(byId("xtab-a2"), "pointerdown", a2.x, a2.y, 42);
      firePointer(window, "pointermove", a2.x, a2.y + 10, 42);
      firePointer(window, "pointermove", splitCenter.x, splitCenter.y, 42);
      firePointer(window, "pointerup", splitCenter.x, splitCenter.y, 42);
    });
    expect(drops.at(-1)).toEqual({ target: "split-body", tabId: "a2", paneId: "pane-a" });

    // 3. Keyboard reorder on non-handleOnly pane-b (now [a1, b1]): focus a1, Space -> ArrowRight -> Enter -> [b1, a1]
    const bTabA1 = byId("xtab-a1");
    act(() => {
      bTabA1.focus();
      bTabA1.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
      bTabA1.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(
      document.querySelector('[data-testid="pane-b-list-insertion-indicator"]'),
    ).not.toBeNull();
    act(() => {
      bTabA1.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    const bOrder = Array.from(
      byId("pane-b-list").querySelectorAll<HTMLElement>('[data-testid^="xtab-"]'),
    ).map((el) => el.getAttribute("data-testid"));
    expect(bOrder).toEqual(["xtab-b1", "xtab-a1"]);
  });

  it("cancels keyboard reorder and pointer drag on Escape before closing an enclosing modal or window-capture Settings handler, then closes on the second Escape", () => {
    const initial: RowItem[] = [
      { id: "e1", label: "First", size: 40 },
      { id: "e2", label: "Second", size: 40 },
    ];
    const reorderLog: string[][] = [];
    const modalCloses: number[] = [];
    const settingsCloses: number[] = [];
    let rowClicks = 0;

    // Simulates Desktop Settings' window-capture shortcut listener (`dom.web.ts` ->
    // `pipeline.keyDown`): overlays get first refusal; unhandled Escape closes Settings.
    const onWindowCaptureKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const handledByOverlay = dispatchTopOverlayKeyDown({
        key: event.key,
        code: event.code,
        altKey: event.altKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        shiftKey: event.shiftKey,
        repeat: event.repeat,
        isComposing: event.isComposing,
        preventDefault: () => event.preventDefault(),
        stopPropagation: () => event.stopImmediatePropagation(),
      });
      if (handledByOverlay) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      settingsCloses.push(settingsCloses.length + 1);
    };

    function EscapeCoordinationScene({ withModal }: { withModal: boolean }) {
      const [items, setItems] = useState(initial);
      const handleReorder = useCallback((next: RowItem[]) => {
        reorderLog.push(next.map(keyOf));
        setItems(next);
      }, []);
      useOverlayKeyHandler({
        name: "paseo.dialog",
        keys: ["Escape"],
        active: withModal,
        layer: OVERLAY_Z.modal,
        onKeyDown: (event) => {
          if (event.key !== "Escape") return false;
          event.preventDefault();
          event.stopPropagation();
          modalCloses.push(modalCloses.length + 1);
          return true;
        },
      });
      const renderItem = useCallback(
        ({ item }: SortableListRenderItemInfo<RowItem>) => (
          <View testID={`erow-${item.id}`} style={[styles.rowContent, { height: item.size }]}>
            <DragHandle accessibilityLabel={`Reorder ${item.label}`} testID={`ehandle-${item.id}`}>
              <Text>grip</Text>
            </DragHandle>
            <Text>{item.label}</Text>
          </View>
        ),
        [],
      );
      return (
        <View style={styles.stage}>
          <SortableList
            data={items}
            keyExtractor={keyOf}
            renderItem={renderItem}
            onReorder={handleReorder}
            handleOnly
            testID="escape-list"
          />
        </View>
      );
    }

    window.addEventListener("keydown", onWindowCaptureKeyDown, true);
    try {
      // 1) Desktop Settings mode (no modal overlay, window-capture Escape closes Settings)
      mount(<EscapeCoordinationScene withModal={false} />);
      const handle1 = byId("ehandle-e1");
      const handleStyle = getComputedStyle(handle1);
      expect(handleStyle.cursor).toBe("grab");
      expect(handleStyle.touchAction).toBe("none");

      // Keyboard lift -> first Escape cancels lift and leaves Settings open; second Escape closes Settings.
      act(() => {
        handle1.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
      });
      expect(handle1.getAttribute("aria-pressed")).toBe("true");
      act(() => {
        handle1.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      });
      act(() => {
        handle1.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      expect(handle1.getAttribute("aria-pressed")).toBeNull();
      expect(settingsCloses).toEqual([]);
      expect(reorderLog).toEqual([]);

      act(() => {
        handle1.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      expect(settingsCloses).toEqual([1]);

      // Pointer drag -> first Escape cancels drag, suppresses trailing click, leaves Settings open; second Escape closes Settings.
      const row1 = byId("erow-e1");
      const onRowClick = () => {
        rowClicks += 1;
      };
      row1.addEventListener("click", onRowClick);
      const h1 = centerOf(handle1);
      act(() => {
        firePointer(handle1, "pointerdown", h1.x, h1.y, 41);
        firePointer(window, "pointermove", h1.x, h1.y + 10, 41);
      });
      expect(handle1.getAttribute("aria-pressed")).toBe("true");
      expect(document.querySelector('[data-testid="dnd-overlay-preview"]')).not.toBeNull();
      act(() => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      expect(handle1.getAttribute("aria-pressed")).toBeNull();
      expect(document.querySelector('[data-testid="dnd-overlay-preview"]')).toBeNull();
      expect(settingsCloses).toEqual([1]);
      act(() => {
        firePointer(window, "pointerup", h1.x, h1.y + 10, 41);
        row1.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
      });
      expect(rowClicks).toBe(0);
      row1.removeEventListener("click", onRowClick);

      act(() => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      expect(settingsCloses).toEqual([1, 2]);

      // 2) Modal mode (AdaptiveModalSheet overlay at OVERLAY_Z.modal): Escape cancels reorder before closing modal.
      act(() => root?.unmount());
      container?.remove();
      mount(<EscapeCoordinationScene withModal />);
      const modalHandle = byId("ehandle-e1");
      act(() => {
        modalHandle.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
      });
      expect(modalHandle.getAttribute("aria-pressed")).toBe("true");
      act(() => {
        modalHandle.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      expect(modalHandle.getAttribute("aria-pressed")).toBeNull();
      expect(modalCloses).toEqual([]);
      act(() => {
        modalHandle.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      expect(modalCloses).toEqual([1]);
    } finally {
      window.removeEventListener("keydown", onWindowCaptureKeyDown, true);
    }
  });

  it("supports nested SortableLists with container handles, disabled handles, Escape cancel, and outer ScrollScope auto-scroll", async () => {
    const projectReorders: string[][] = [];
    const workspaceReorders: Array<{ projectId: string; order: string[] }> = [];

    mount(
      <NestedSidebarScene
        editingRowId="w1"
        projectReorders={projectReorders}
        workspaceReorders={workspaceReorders}
      />,
    );

    // Container handle must not add button role, tabIndex, grab cursor, or touch-action: none.
    const projectHandle1 = byId("project-handle-p1");
    expect(projectHandle1.getAttribute("role")).toBeNull();
    expect(projectHandle1.getAttribute("tabindex")).toBeNull();
    expect(getComputedStyle(projectHandle1).cursor).not.toBe("grab");
    expect(getComputedStyle(projectHandle1).touchAction).not.toBe("none");

    // Disabled handle (inline rename) must not activate drag.
    const w1Pt = centerOf(byId("ws-handle-w1"));
    act(() => {
      firePointer(byId("ws-handle-w1"), "pointerdown", w1Pt.x, w1Pt.y, 101);
      firePointer(window, "pointermove", w1Pt.x, w1Pt.y + 40, 101);
      firePointer(window, "pointerup", w1Pt.x, w1Pt.y + 40, 101);
    });
    expect(workspaceReorders).toEqual([]);
    expect(projectReorders).toEqual([]);

    // Dragging an inner workspace row reorders ONLY the inner project rows, never outer projects.
    const w2Pt = centerOf(byId("ws-handle-w2"));
    const w3Pt = centerOf(byId("ws-handle-w3"));
    act(() => {
      firePointer(byId("ws-handle-w2"), "pointerdown", w2Pt.x, w2Pt.y, 102);
      firePointer(window, "pointermove", w2Pt.x, w2Pt.y + 8, 102);
      firePointer(window, "pointermove", w3Pt.x, w3Pt.y + 4, 102);
      firePointer(window, "pointerup", w3Pt.x, w3Pt.y + 4, 102);
    });
    expect(workspaceReorders).toEqual([{ projectId: "p1", order: ["w1", "w3", "w2"] }]);
    expect(projectReorders).toEqual([]);

    // Escape mid-drag in nested sidebar cancels cleanly and leaves order unchanged.
    const p1Pt = centerOf(byId("project-header-p1"));
    const p2Pt = centerOf(byId("project-header-p2"));
    act(() => {
      firePointer(byId("project-header-p1"), "pointerdown", p1Pt.x, p1Pt.y, 103);
      firePointer(window, "pointermove", p1Pt.x, p1Pt.y + 10, 103);
      firePointer(window, "pointermove", p2Pt.x, p2Pt.y, 103);
    });
    expect(document.querySelector('[data-testid="dnd-overlay-preview"]')).not.toBeNull();
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      firePointer(window, "pointerup", p2Pt.x, p2Pt.y, 103);
    });
    expect(document.querySelector('[data-testid="dnd-overlay-preview"]')).toBeNull();
    expect(projectReorders).toEqual([]);

    // Dragging near the bottom edge of the enclosing ScrollScope auto-scrolls from the current offset.
    const scrollerEl = byId("nested-sidebar-scroll");
    const scrollerRect = scrollerEl.getBoundingClientRect();
    act(() => {
      firePointer(byId("ws-handle-w3"), "pointerdown", w2Pt.x, w2Pt.y, 104);
      firePointer(window, "pointermove", w2Pt.x, w2Pt.y + 8, 104);
      firePointer(window, "pointermove", scrollerRect.left + 40, scrollerRect.bottom - 4, 104);
    });
    await expect.poll(() => scrollerEl.scrollTop).toBeGreaterThan(0);
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      firePointer(window, "pointerup", scrollerRect.left + 40, scrollerRect.bottom - 4, 104);
    });
  });

  it("preserves an active virtualized SortableList drag across source row unmount and cancels when the dragged key is removed", async () => {
    const reorderLog: string[][] = [];
    const removeKeyRef = createRef<((id: string) => void) | null>();

    mount(<VirtualizedSidebarScene reorderLog={reorderLog} removeKeyRef={removeKeyRef} />);

    // Confirm initial window mounts top items and virtualizes far-off rows.
    expect(document.querySelector('[data-testid="vrow-v0"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="vrow-v35"]')).toBeNull();

    // Wait for ResizeObserver to report initial layout, then advance scrollTop only as the
    // virtualized list grows its measured scroll range instead of relying on fixed delays.
    const outerList = byId("virtualized-outer-list");
    const sortableEl = byId("virtualized-sortable");
    await expect
      .poll(() => outerList.clientHeight > 0 && outerList.scrollHeight >= 400, { timeout: 4000 })
      .toBe(true);

    // Scroll down until a mid-list window mounts past initialNumToRender (10).
    await scrollElementUntil(
      outerList,
      480,
      () => sortableEl.querySelector('[data-testid="vrow-v20"]') !== null,
    );

    // Start dragging v20 downward (v20 is outside initialNumToRender=10 so VirtualizedList unmounts it when scrolled past).
    const v20Handle = sortableEl.querySelector<HTMLElement>('[data-testid="vhandle-v20"]');
    if (!v20Handle) throw new Error("Missing vhandle-v20");
    const startPt = centerOf(v20Handle);
    act(() => {
      firePointer(v20Handle, "pointerdown", startPt.x, startPt.y, 201);
      firePointer(window, "pointermove", startPt.x, startPt.y + 8, 201);
    });
    expect(document.querySelector('[data-testid="dnd-overlay-preview"]')).not.toBeNull();

    // Scroll far enough down that v20's source row unmounts from the virtualized list while v43 is visible inside the viewport.
    await scrollElementUntil(
      outerList,
      1680,
      () =>
        sortableEl.querySelector('[data-testid="vrow-v20"]') === null &&
        sortableEl.querySelector('[data-testid="vrow-v43"]') !== null,
    );

    // Active drag stayed alive across v20's unmount; releasing over visible v43 commits exactly one reorder moving v20 to index 43.
    expect(document.querySelector('[data-testid="dnd-overlay-preview"]')).not.toBeNull();
    const v43El = sortableEl.querySelector<HTMLElement>('[data-testid="vrow-v43"]');
    const v43Host = v43El?.parentElement?.parentElement?.parentElement;
    if (!v43El || !v43Host) throw new Error("Missing vrow-v43");
    const v43Pt = centerOf(v43El);
    await hoverUntilTranslateY(v43Host, -40, { x: v43Pt.x, y: v43Pt.y + 4 }, 201);
    act(() => {
      firePointer(window, "pointerup", v43Pt.x, v43Pt.y + 4, 201);
    });
    expect(reorderLog).toHaveLength(1);
    expect(reorderLog[0]?.indexOf("v20")).toBe(43);
    expect(reorderLog[0]).toHaveLength(45);

    // Starting another drag and removing its key from data cancels cleanly with no reorder.
    const v42Handle = sortableEl.querySelector<HTMLElement>('[data-testid="vhandle-v42"]');
    if (!v42Handle) throw new Error("Missing vhandle-v42");
    const v42Pt = centerOf(v42Handle);
    act(() => {
      firePointer(v42Handle, "pointerdown", v42Pt.x, v42Pt.y, 202);
      firePointer(window, "pointermove", v42Pt.x, v42Pt.y + 8, 202);
    });
    expect(document.querySelector('[data-testid="dnd-overlay-preview"]')).not.toBeNull();
    act(() => {
      removeKeyRef.current?.("v42");
    });
    expect(document.querySelector('[data-testid="dnd-overlay-preview"]')).toBeNull();
    act(() => {
      firePointer(window, "pointerup", v42Pt.x, v42Pt.y + 20, 202);
    });
    expect(reorderLog).toHaveLength(1);
  });

  it("defers offscreen SortableRow and SortableTransformHost mounting with renderCell while preserving drag and reorder", async () => {
    const reorderLog: string[][] = [];
    const committedHosts = new Set<string>();

    mount(<WindowedSortableScene reorderLog={reorderLog} committedHosts={committedHosts} />);

    const scroller = byId("windowed-sortable-scroll");
    const sortableEl = byId("windowed-sortable");

    // Commit 1 mounts only visible + overscan SortableRow/SortableTransformHost trees, leaving
    // far offscreen items uncommitted until they scroll into reach.
    expect(sortableEl.querySelector('[data-testid="wrow-w0"]')).not.toBeNull();
    expect(sortableEl.querySelector('[data-testid="wrow-w62"]')).toBeNull();
    expect(committedHosts.has("w0")).toBe(true);
    expect(committedHosts.has("w62")).toBe(false);
    expect(committedHosts.size).toBeLessThan(20);

    // Start dragging visible w2.
    const w2Handle = sortableEl.querySelector<HTMLElement>('[data-testid="whandle-w2"]');
    if (!w2Handle) throw new Error("Missing whandle-w2");
    const startPt = centerOf(w2Handle);
    act(() => {
      firePointer(w2Handle, "pointerdown", startPt.x, startPt.y, 301);
      firePointer(window, "pointermove", startPt.x, startPt.y + 8, 301);
    });
    expect(document.querySelector('[data-testid="dnd-overlay-preview"]')).not.toBeNull();

    // Scroll far down so w40 enters the lower half of the viewport (undisplaced) while w2 stays held
    // mounted and w0 unmounts.
    await scrollElementUntil(
      scroller,
      37 * 40,
      () =>
        sortableEl.querySelector('[data-testid="wrow-w40"]') !== null &&
        sortableEl.querySelector('[data-testid="wrow-w0"]') === null,
    );
    expect(sortableEl.querySelector('[data-testid="wrow-w2"]')).not.toBeNull();
    expect(committedHosts.has("w40")).toBe(true);

    // Hover over newly mounted w40, verify sibling displacement, and drop to reorder.
    const w40El = sortableEl.querySelector<HTMLElement>('[data-testid="wrow-w40"]');
    const w40Host = w40El?.parentElement?.parentElement;
    if (!w40El || !w40Host) throw new Error("Missing wrow-w40");
    const w40Pt = centerOf(w40El);
    await hoverUntilTranslateY(w40Host, -40, { x: w40Pt.x, y: w40Pt.y + 4 }, 301);
    act(() => {
      firePointer(window, "pointerup", w40Pt.x, w40Pt.y + 4, 301);
    });

    expect(reorderLog).toHaveLength(1);
    expect(reorderLog[0]?.indexOf("w2")).toBe(40);
    expect(reorderLog[0]).toHaveLength(63);
  });
});

function createWindowedItems(): RowItem[] {
  return Array.from({ length: 63 }, (_, i) => ({ id: `w${i}`, label: `Project ${i}`, size: 40 }));
}

function WindowedLiftedHold() {
  useViewportWindowHold(true);
  return null;
}

function CommittedHostProbe({
  id,
  committedHosts,
  children,
}: {
  id: string;
  committedHosts: Set<string>;
  children: ReactElement;
}) {
  useLayoutEffect(() => {
    committedHosts.add(id);
  }, [committedHosts, id]);
  return children;
}

function WindowedRowContent({ item, isDragging }: { item: RowItem; isDragging: boolean }) {
  return (
    <>
      {isDragging ? <WindowedLiftedHold /> : null}
      <View testID={`wrow-${item.id}`} style={styles.virtualizedRow}>
        <DragHandle
          accessibilityLabel={`Reorder ${item.label}`}
          testID={`whandle-${item.id}`}
          style={styles.handle}
        >
          <Text>≡</Text>
        </DragHandle>
        <Text>{item.label}</Text>
      </View>
    </>
  );
}

function WindowedSortableBody({
  reorderLog,
  committedHosts,
}: {
  reorderLog: string[][];
  committedHosts: Set<string>;
}) {
  const scrollRef = useRef<ScrollView>(null);
  const { scrollProps, ScrollScope } = useDragScrollContainer({
    scrollRef: scrollRef as unknown as React.RefObject<import("./index").ScrollableRef | null>,
    axis: "vertical",
    edgePx: 24,
    maxSpeedPx: 20,
  });
  const [items, setItems] = useState<RowItem[]>(createWindowedItems);
  const renderItem = useCallback(
    ({ item, isDragging }: SortableListRenderItemInfo<RowItem>) => (
      <WindowedRowContent item={item} isDragging={isDragging} />
    ),
    [],
  );
  const renderCell = useCallback(
    ({ item, children }: SortableListCellInfo<RowItem>) => (
      <ViewportWindowCell estimatedHeight={item.size}>
        <CommittedHostProbe id={item.id} committedHosts={committedHosts}>
          {children}
        </CommittedHostProbe>
      </ViewportWindowCell>
    ),
    [committedHosts],
  );
  const handleReorder = useCallback(
    (next: RowItem[]) => {
      setItems(next);
      reorderLog.push(next.map(keyOf));
    },
    [reorderLog],
  );
  return (
    <ViewportWindow scrollRef={scrollRef} scrollProps={scrollProps}>
      {({ scrollProps: windowScrollProps, onContentLayout }) => (
        <ScrollView
          ref={scrollRef}
          style={styles.windowedScroller}
          testID="windowed-sortable-scroll"
          {...windowScrollProps}
        >
          <ScrollScope>
            <View onLayout={onContentLayout}>
              <SortableList
                data={items}
                keyExtractor={keyOf}
                renderItem={renderItem}
                renderCell={renderCell}
                onReorder={handleReorder}
                handleOnly
                testID="windowed-sortable"
              />
            </View>
          </ScrollScope>
        </ScrollView>
      )}
    </ViewportWindow>
  );
}

function WindowedSortableScene({
  reorderLog,
  committedHosts,
}: {
  reorderLog: string[][];
  committedHosts: Set<string>;
}) {
  return (
    <DragProvider>
      <WindowedSortableBody reorderLog={reorderLog} committedHosts={committedHosts} />
    </DragProvider>
  );
}
