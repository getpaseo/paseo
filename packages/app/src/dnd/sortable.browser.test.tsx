import React, { act, memo, useCallback, useState } from "react";
import { createRoot } from "react-dom/client";
import { StyleSheet as RNStyleSheet, Text, View } from "react-native";
import { PortalHost, PortalProvider } from "@gorhom/portal";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DragHandle, DragProvider, SortableList } from "./index";

vi.stubGlobal("React", React);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

interface RowItem {
  id: string;
  label: string;
  size: number;
}
const INITIAL_ROWS: RowItem[] = [
  { id: "a", label: "Row A", size: 40 },
  { id: "b", label: "Row B", size: 96 },
  { id: "c", label: "Row C", size: 52 },
  { id: "d", label: "Row D", size: 72 },
];
const INITIAL_TABS: RowItem[] = [
  { id: "t1", label: "Tab 1", size: 80 },
  { id: "t2", label: "Tab 2", size: 120 },
  { id: "t3", label: "Tab 3", size: 90 },
];
const s = RNStyleSheet.create({
  stage: { width: 520, padding: 16 },
  row: { flexDirection: "row", alignItems: "center", width: 320, backgroundColor: "#222" },
  handle: { width: 28, height: 28, backgroundColor: "#444" },
  tab: { height: 36, justifyContent: "center", alignItems: "center", backgroundColor: "#222" },
  tabStrip: { gap: 4 },
  indicator: { width: 3, height: 36, backgroundColor: "#3b82f6" },
  previewChip: { width: 72, height: 28, backgroundColor: "#1d4ed8" },
});
const renderCounts = new Map<string, number>();
const reorderLog: Array<{ order: string[]; movedKey: string; from: number; to: number }> = [];

const RowContent = memo(
  ({ item, isDragging }: { item: RowItem; isDragging: boolean }) => (
    renderCounts.set(item.id, (renderCounts.get(item.id) ?? 0) + 1),
    (
      <View style={[s.row, { height: item.size }]} testID={`body-${item.id}`}>
        <DragHandle
          accessibilityLabel={`Reorder ${item.label}`}
          style={s.handle}
          testID={`grip-${item.id}`}
        >
          <Text>::</Text>
        </DragHandle>
        <Text>{`${item.label}${isDragging ? "*" : ""}`}</Text>
      </View>
    )
  ),
);
const TabContent = memo(
  ({ item, isDragging }: { item: RowItem; isDragging: boolean }) => (
    renderCounts.set(item.id, (renderCounts.get(item.id) ?? 0) + 1),
    (
      <View style={[s.tab, { width: item.size }]} testID={`tab-${item.id}`}>
        <Text>{`${item.label}${isDragging ? "*" : ""}`}</Text>
      </View>
    )
  ),
);
const keyOf = (item: RowItem) => item.id;
const renderRow = ({ item, isDragging }: { item: RowItem; index: number; isDragging: boolean }) => (
  <RowContent item={item} isDragging={isDragging} />
);
const renderTab = ({ item, isDragging }: { item: RowItem; index: number; isDragging: boolean }) => (
  <TabContent item={item} isDragging={isDragging} />
);
const renderTabPreview = (item: RowItem) => (
  <View style={s.previewChip} testID={`preview-${item.id}`}>
    <Text>{item.label}</Text>
  </View>
);
const renderSlot = (slot: number) => <View style={s.indicator} testID={`indicator-slot-${slot}`} />;

function VerticalScene({ deferOwnerCommit = false }: { deferOwnerCommit?: boolean }) {
  const [rows, setRows] = useState(INITIAL_ROWS);
  const onReorder = useCallback(
    (next: RowItem[], movedKey: string, from: number, to: number) => {
      reorderLog.push({ order: next.map(keyOf), movedKey, from, to });
      if (!deferOwnerCommit) setRows(next);
    },
    [deferOwnerCommit],
  );
  return (
    <PortalProvider shouldAddRootHost={false}>
      <DragProvider>
        <View style={s.stage}>
          <SortableList
            data={rows}
            keyExtractor={keyOf}
            renderItem={renderRow}
            onReorder={onReorder}
            handleOnly
            testID="v-list"
          />
        </View>
        <PortalHost name="root" />
      </DragProvider>
    </PortalProvider>
  );
}

function HorizontalScene() {
  const [tabs, setTabs] = useState(INITIAL_TABS);
  const onReorder = useCallback((next: RowItem[], movedKey: string, from: number, to: number) => {
    reorderLog.push({ order: next.map(keyOf), movedKey, from, to });
    setTabs(next);
  }, []);
  return (
    <PortalProvider shouldAddRootHost={false}>
      <DragProvider>
        <View style={s.stage}>
          <SortableList
            data={tabs}
            keyExtractor={keyOf}
            renderItem={renderTab}
            onReorder={onReorder}
            axis="horizontal"
            feedback="indicator"
            groupId="tabs"
            renderPreview={renderTabPreview}
            renderInsertionIndicator={renderSlot}
            style={s.tabStrip}
            testID="h-list"
          />
        </View>
        <PortalHost name="root" />
      </DragProvider>
    </PortalProvider>
  );
}

const host = document.createElement("div");
document.body.appendChild(host);
const root = createRoot(host);
afterEach(() => {
  act(() => root.render(null));
  renderCounts.clear();
  reorderLog.length = 0;
});

const fire = (t: EventTarget, type: string, x: number, y: number, pointerId: number) =>
  t.dispatchEvent(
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
const byId = (id: string) => {
  const el = document.querySelector(`[data-testid="${id}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`Missing data-testid="${id}"`);
  return el;
};
const center = (el: Element) => {
  const b = el.getBoundingClientRect();
  return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
};
const domOrder = (ids: string[], axis: "vertical" | "horizontal") =>
  [...ids].sort((a, b) => {
    const ra = byId(`sortable-row-${a}`).getBoundingClientRect();
    const rb = byId(`sortable-row-${b}`).getBoundingClientRect();
    return axis === "vertical" ? ra.top - rb.top : ra.left - rb.left;
  });

describe("SortableList browser", () => {
  it("reorders variable-height vertical rows with handleOnly, 0 sibling re-renders across 25 moves, same-slot drop, Escape cancel, and keyboard reorder", () => {
    act(() => root.render(<VerticalScene />));
    const bodyA = byId("body-a");
    const bs = center(bodyA);
    const bc = center(byId("body-c"));
    act(() => {
      fire(bodyA, "pointerdown", bs.x, bs.y, 1);
      fire(window, "pointermove", bs.x, bs.y + 12, 1);
      fire(window, "pointermove", bc.x, bc.y + 10, 1);
      fire(window, "pointerup", bc.x, bc.y + 10, 1);
    });
    expect(reorderLog).toEqual([]);

    const siblingBefore = ["b", "c", "d"].map((k) => renderCounts.get(k));
    const gripA = byId("grip-a");
    const gs = center(gripA);
    const rc = byId("sortable-row-c").getBoundingClientRect();
    const dropY = rc.top + rc.height * 0.75;
    act(() => {
      fire(gripA, "pointerdown", gs.x, gs.y, 2);
      fire(window, "pointermove", gs.x, gs.y + 10, 2);
    });
    expect(
      document.querySelector('#overlay-root [data-testid="dnd-overlay-preview"]'),
    ).not.toBeNull();
    act(() => {
      for (let i = 1; i <= 25; i += 1) {
        fire(window, "pointermove", gs.x, gs.y + 10 + ((dropY - gs.y - 10) * i) / 25, 2);
      }
    });
    expect(["b", "c", "d"].map((k) => renderCounts.get(k))).toEqual(siblingBefore);
    act(() => fire(window, "pointerup", gs.x, dropY, 2));
    expect(reorderLog).toEqual([{ order: ["b", "c", "a", "d"], movedKey: "a", from: 0, to: 2 }]);
    expect(domOrder(["a", "b", "c", "d"], "vertical")).toEqual(["b", "c", "a", "d"]);

    // Same-slot drop and Escape cancel do not call onReorder
    const gripB = byId("grip-b");
    const bPt = center(gripB);
    act(() => {
      fire(gripB, "pointerdown", bPt.x, bPt.y, 3);
      fire(window, "pointermove", bPt.x, bPt.y + 10, 3);
      fire(window, "pointerup", bPt.x, bPt.y + 10, 3);
    });
    const gripD = byId("grip-d");
    const dPt = center(gripD);
    act(() => {
      fire(gripD, "pointerdown", dPt.x, dPt.y, 4);
      fire(window, "pointermove", dPt.x, dPt.y - 10, 4);
      fire(window, "pointermove", dPt.x, byId("sortable-row-b").getBoundingClientRect().top + 5, 4);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(reorderLog).toHaveLength(1);

    // Keyboard reorder: Space -> ArrowDown -> Space
    const kbGrip = byId("grip-b");
    expect(kbGrip.tabIndex).toBe(0);
    act(
      () => (
        kbGrip.focus(),
        kbGrip.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }))
      ),
    );
    expect(byId("sortable-live-region").textContent).toContain("Picked up");
    act(() =>
      kbGrip.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })),
    );
    act(() => kbGrip.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true })));
    expect(reorderLog[1]).toEqual({ order: ["c", "b", "a", "d"], movedKey: "b", from: 0, to: 1 });
    expect(domOrder(["a", "b", "c", "d"], "vertical")).toEqual(["c", "b", "a", "d"]);
  });

  it("holds optimistic order immediately on drop even before owner updates data prop", () => {
    act(() => root.render(<VerticalScene deferOwnerCommit />));
    const gripA = byId("grip-a");
    const start = center(gripA);
    const rd = byId("sortable-row-d").getBoundingClientRect();
    const dropY = rd.top + rd.height * 0.8;
    act(() => {
      fire(gripA, "pointerdown", start.x, start.y, 10);
      fire(window, "pointermove", start.x, start.y + 10, 10);
      fire(window, "pointermove", start.x, dropY, 10);
      fire(window, "pointerup", start.x, dropY, 10);
    });
    expect(reorderLog).toEqual([{ order: ["b", "c", "d", "a"], movedKey: "a", from: 0, to: 3 }]);
    expect(domOrder(["a", "b", "c", "d"], "vertical")).toEqual(["b", "c", "d", "a"]);
  });

  it("reorders horizontal variable-width tabs with insertion indicator and 0 sibling re-renders across 25 moves", () => {
    act(() => root.render(<HorizontalScene />));
    const siblingBefore = ["t2", "t3"].map((k) => renderCounts.get(k));
    const tab1 = byId("tab-t1");
    const start = center(tab1);
    const r3 = byId("sortable-row-t3").getBoundingClientRect();
    const dropX = r3.left + r3.width * 0.8;
    act(() => {
      fire(tab1, "pointerdown", start.x, start.y, 20);
      fire(window, "pointermove", start.x + 10, start.y, 20);
    });
    expect(document.querySelector('#overlay-root [data-testid="preview-t1"]')).not.toBeNull();
    act(() => {
      for (let i = 1; i <= 25; i += 1) {
        fire(window, "pointermove", start.x + 10 + ((dropX - start.x - 10) * i) / 25, start.y, 20);
      }
    });
    expect(document.querySelector('[data-testid="indicator-slot-3"]')).not.toBeNull();
    expect(["t2", "t3"].map((k) => renderCounts.get(k))).toEqual(siblingBefore);
    act(() => fire(window, "pointerup", dropX, start.y, 20));
    expect(document.querySelector('[data-testid="sortable-insertion-indicator"]')).toBeNull();
    expect(reorderLog).toEqual([{ order: ["t2", "t3", "t1"], movedKey: "t1", from: 0, to: 2 }]);
    expect(domOrder(["t1", "t2", "t3"], "horizontal")).toEqual(["t2", "t3", "t1"]);
  });
});
