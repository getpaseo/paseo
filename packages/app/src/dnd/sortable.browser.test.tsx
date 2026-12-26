import React, { act, useCallback, useState } from "react";
import { createRoot } from "react-dom/client";
import { StyleSheet as RNStyleSheet, Text, View } from "react-native";
import { PortalHost, PortalProvider } from "@gorhom/portal";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DragHandle, DragProvider, DropZone, SortableList } from "./index";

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
const ACCEPTS_SORTABLE = ["sortable-item"] as const;
const s = RNStyleSheet.create({
  stage: { width: 520, padding: 16 },
  row: { flexDirection: "row", alignItems: "center", width: 320, backgroundColor: "#222" },
  handle: { width: 28, height: 28, backgroundColor: "#444" },
  tab: { height: 36, justifyContent: "center", alignItems: "center", backgroundColor: "#222" },
  tabStrip: { gap: 4 },
  indicator: { width: 3, height: 36, backgroundColor: "#3b82f6" },
  previewChip: { width: 72, height: 28, backgroundColor: "#1d4ed8" },
});
const renderItemCalls = new Map<string, number>();
const reorderLog: Array<{ order: string[]; movedKey: string; from: number; to: number }> = [];
const paneDrops: string[] = [];

const keyOf = (item: RowItem) => item.id;
const noopReorder = () => {};
const onPaneDrop = (ctx: { payload: { itemId: string } }) =>
  void paneDrops.push(ctx.payload.itemId);
const renderTabPreview = (item: RowItem) => (
  <View style={s.previewChip} testID={`preview-${item.id}`}>
    <Text>{item.label}</Text>
  </View>
);
const renderSlot = (slot: number) => <View style={s.indicator} testID={`indicator-slot-${slot}`} />;
const renderSimple = ({ item }: { item: RowItem; index: number; isDragging: boolean }) => (
  <View style={[s.row, { height: item.size }]} testID={`grp-${item.label}`}>
    <Text>{item.label}</Text>
  </View>
);

// Count directly at the caller's renderItem boundary (no memo wrapper hiding re-renders).
const renderRow = ({ item, isDragging }: { item: RowItem; index: number; isDragging: boolean }) => {
  renderItemCalls.set(item.id, (renderItemCalls.get(item.id) ?? 0) + 1);
  return (
    <View style={[s.row, { height: item.size }]} testID={`body-${item.id}`}>
      <DragHandle
        accessibilityLabel={`Reorder ${item.label}`}
        style={s.handle}
        testID={`grip-${item.id}`}
      >
        <Text>::</Text>
      </DragHandle>
      <Text>{`${item.label}${isDragging ? "*" : ""}`}</Text>
      <input data-testid={`input-${item.id}`} defaultValue="" />
      <button type="button" data-testid={`btn-${item.id}`}>
        Act
      </button>
    </View>
  );
};
const renderTab = ({ item, isDragging }: { item: RowItem; index: number; isDragging: boolean }) => {
  renderItemCalls.set(item.id, (renderItemCalls.get(item.id) ?? 0) + 1);
  return (
    <View style={[s.tab, { width: item.size }]} testID={`tab-${item.id}`}>
      <Text>{`${item.label}${isDragging ? "*" : ""}`}</Text>
    </View>
  );
};

function VerticalScene({
  deferOwnerCommit = false,
  handleOnly = true,
}: {
  deferOwnerCommit?: boolean;
  handleOnly?: boolean;
}) {
  const [rows, setRows] = useState(INITIAL_ROWS);
  const [disabled, setDisabled] = useState(false);
  const prepend = useCallback(
    () => setRows((cur) => [{ id: "x", label: "Row X", size: 44 }, ...cur]),
    [],
  );
  const toggleDisable = useCallback(() => setDisabled((d) => !d), []);
  const removeB = useCallback(() => setRows((cur) => cur.filter((r) => r.id !== "b")), []);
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
          <button type="button" data-testid="prepend-btn" onClick={prepend}>
            Prepend
          </button>
          <button type="button" data-testid="toggle-disable" onClick={toggleDisable}>
            Toggle
          </button>
          <button type="button" data-testid="remove-b" onClick={removeB}>
            RemoveB
          </button>
          <SortableList
            data={rows}
            keyExtractor={keyOf}
            renderItem={renderRow}
            onReorder={onReorder}
            handleOnly={handleOnly}
            disabled={disabled}
            testID="v-list"
          />
        </View>
        <PortalHost name="root" />
      </DragProvider>
    </PortalProvider>
  );
}

const LEFT_ONLY: RowItem[] = [{ id: "a", label: "L-A", size: 44 }];
const RIGHT_ONLY: RowItem[] = [{ id: "a", label: "R-A", size: 44 }];

function OverlappingGroupScene() {
  return (
    <PortalProvider shouldAddRootHost={false}>
      <DragProvider>
        <View style={s.stage}>
          <SortableList
            data={LEFT_ONLY}
            keyExtractor={keyOf}
            renderItem={renderSimple}
            onReorder={noopReorder}
            groupId="shared"
            testID="left-list"
          />
          <DropZone id="pane" accepts={ACCEPTS_SORTABLE} onDrop={onPaneDrop} testID="pane-zone">
            <SortableList
              data={RIGHT_ONLY}
              keyExtractor={keyOf}
              renderItem={renderSimple}
              onReorder={noopReorder}
              groupId="shared"
              testID="right-list"
            />
          </DropZone>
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
  renderItemCalls.clear();
  reorderLog.length = 0;
  paneDrops.length = 0;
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
const pressKey = (t: EventTarget, key: string) => {
  const evt = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  t.dispatchEvent(evt);
  return evt;
};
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
  it("reorders variable-height vertical rows with handleOnly, 0 sibling renderItem calls across 25 flushed moves, preserved sibling state, Escape cancel, and keyboard reorder", () => {
    act(() => root.render(<VerticalScene />));
    (byId("input-b") as HTMLInputElement).value = "draft-b";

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

    const siblingBefore = ["b", "c", "d"].map((k) => renderItemCalls.get(k));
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
    for (let i = 1; i <= 25; i += 1) {
      act(
        () => void fire(window, "pointermove", gs.x, gs.y + 10 + ((dropY - gs.y - 10) * i) / 25, 2),
      );
    }
    expect(["b", "c", "d"].map((k) => renderItemCalls.get(k))).toEqual(siblingBefore);
    act(() => fire(window, "pointerup", gs.x, dropY, 2));
    expect(reorderLog).toEqual([{ order: ["b", "c", "a", "d"], movedKey: "a", from: 0, to: 2 }]);
    expect(domOrder(["a", "b", "c", "d"], "vertical")).toEqual(["b", "c", "a", "d"]);
    expect((byId("input-b") as HTMLInputElement).value).toBe("draft-b");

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
      pressKey(window, "Escape");
    });
    expect(reorderLog).toHaveLength(1);

    const kbGrip = byId("grip-b");
    expect(kbGrip.tabIndex).toBe(0);
    act(() => (kbGrip.focus(), pressKey(kbGrip, " ")));
    expect(byId("sortable-live-region").textContent).toContain("Picked up");
    act(() => void pressKey(kbGrip, "ArrowDown"));
    act(() => void pressKey(kbGrip, " "));
    expect(reorderLog[1]).toEqual({ order: ["c", "b", "a", "d"], movedKey: "b", from: 0, to: 1 });
    expect(domOrder(["a", "b", "c", "d"], "vertical")).toEqual(["c", "b", "a", "d"]);
    expect(document.activeElement).toBe(kbGrip);
  });

  it("ignores child Space/Enter on whole-row draggables, cancels cleanly on owner refresh or disable, and never swallows sibling drops with overlapping keys", () => {
    act(() => root.render(<VerticalScene handleOnly={false} />));
    act(() => {
      byId("input-a").focus();
      expect(pressKey(byId("input-a"), " ").defaultPrevented).toBe(false);
      byId("btn-a").focus();
      expect(pressKey(byId("btn-a"), "Enter").defaultPrevented).toBe(false);
    });
    expect(byId("sortable-live-region").textContent).toBe("");

    const gripB = byId("grip-b");
    act(() => (gripB.focus(), pressKey(gripB, " ")));
    expect(byId("sortable-live-region").textContent).toContain("Picked up item at position 2 of 4");
    act(() => void pressKey(gripB, "ArrowDown"));
    expect(byId("sortable-live-region").textContent).toContain("Moved to position 3 of 4");
    act(() => byId("prepend-btn").click());
    expect(byId("sortable-live-region").textContent).toContain("Reorder cancelled");
    expect(reorderLog).toEqual([]);

    act(() => (gripB.focus(), pressKey(gripB, " ")));
    expect(byId("sortable-live-region").textContent).toContain("Picked up");
    act(() => byId("toggle-disable").click());
    expect(byId("sortable-live-region").textContent).toContain("Reorder cancelled");
    act(() => byId("remove-b").click());
    act(() => byId("toggle-disable").click());
    const gripX = byId("grip-x");
    act(
      () => (
        gripX.focus(), pressKey(gripX, " "), pressKey(gripX, "ArrowDown"), pressKey(gripX, " ")
      ),
    );
    expect(reorderLog).toEqual([{ order: ["a", "x", "c", "d"], movedKey: "x", from: 0, to: 1 }]);

    act(() => root.render(<OverlappingGroupScene />));
    const lPt = center(byId("grp-L-A"));
    const rPt = center(byId("grp-R-A"));
    act(() => {
      fire(byId("grp-L-A"), "pointerdown", lPt.x, lPt.y, 30);
      fire(window, "pointermove", lPt.x + 10, lPt.y, 30);
      fire(window, "pointermove", rPt.x, rPt.y, 30);
      fire(window, "pointerup", rPt.x, rPt.y, 30);
    });
    expect(paneDrops).toEqual(["a"]);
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

  it("reorders horizontal variable-width tabs with insertion indicator and 0 sibling renderItem calls across 25 flushed moves", () => {
    act(() => root.render(<HorizontalScene />));
    const siblingBefore = ["t2", "t3"].map((k) => renderItemCalls.get(k));
    const tab1 = byId("tab-t1");
    const start = center(tab1);
    const r3 = byId("sortable-row-t3").getBoundingClientRect();
    const dropX = r3.left + r3.width * 0.8;
    act(() => {
      fire(tab1, "pointerdown", start.x, start.y, 20);
      fire(window, "pointermove", start.x + 10, start.y, 20);
    });
    expect(document.querySelector('#overlay-root [data-testid="preview-t1"]')).not.toBeNull();
    for (let i = 1; i <= 25; i += 1) {
      act(
        () =>
          void fire(
            window,
            "pointermove",
            start.x + 10 + ((dropX - start.x - 10) * i) / 25,
            start.y,
            20,
          ),
      );
    }
    expect(document.querySelector('[data-testid="indicator-slot-3"]')).not.toBeNull();
    expect(["t2", "t3"].map((k) => renderItemCalls.get(k))).toEqual(siblingBefore);
    act(() => fire(window, "pointerup", dropX, start.y, 20));
    expect(document.querySelector('[data-testid="sortable-insertion-indicator"]')).toBeNull();
    expect(reorderLog).toEqual([{ order: ["t2", "t3", "t1"], movedKey: "t1", from: 0, to: 2 }]);
    expect(domOrder(["t1", "t2", "t3"], "horizontal")).toEqual(["t2", "t3", "t1"]);
  });
});
