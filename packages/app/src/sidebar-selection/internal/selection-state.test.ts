import { describe, expect, it, vi } from "vitest";
import {
  enterWorkspaceSelection,
  exitWorkspaceSelection,
  INITIAL_WORKSPACE_SELECTION_STATE,
  reconcileWorkspaceSelection,
  selectWorkspaceRange,
  toggleWorkspaceSelection,
  type WorkspaceSelectionState,
} from "./selection-state";
import { useSidebarSelectionStore } from "./selection-store";

function baselineReconcileWorkspaceSelection(
  state: WorkspaceSelectionState,
  availableKeys: ReadonlySet<string>,
): WorkspaceSelectionState {
  if (!state.active) return state;
  const keep = (keys: ReadonlySet<string>): ReadonlySet<string> => {
    for (const key of keys) {
      if (!availableKeys.has(key)) {
        return new Set([...keys].filter((candidate) => availableKeys.has(candidate)));
      }
    }
    return keys;
  };
  const selectedKeys = keep(state.selectedKeys);
  const rangeBaseKeys = state.rangeBaseKeys ? keep(state.rangeBaseKeys) : null;
  const anchorKey = state.anchorKey && availableKeys.has(state.anchorKey) ? state.anchorKey : null;
  if (
    selectedKeys === state.selectedKeys &&
    rangeBaseKeys === state.rangeBaseKeys &&
    anchorKey === state.anchorKey
  ) {
    return state;
  }
  return { active: true, selectedKeys, anchorKey, rangeBaseKeys };
}

describe("sidebar workspace selection state", () => {
  it("enters selection with the clicked workspace as anchor", () => {
    const state = enterWorkspaceSelection("ws-2");
    expect({
      active: state.active,
      selected: [...state.selectedKeys],
      anchorKey: state.anchorKey,
    }).toEqual({
      active: true,
      selected: ["ws-2"],
      anchorKey: "ws-2",
    });
  });

  it("toggles workspaces on plain click without needing Shift", () => {
    let state = enterWorkspaceSelection("ws-1");
    state = toggleWorkspaceSelection(state, "ws-3");
    expect([...state.selectedKeys]).toEqual(["ws-1", "ws-3"]);
    expect(state.anchorKey).toBe("ws-3");

    state = toggleWorkspaceSelection(state, "ws-1");
    expect([...state.selectedKeys]).toEqual(["ws-3"]);
    expect(state.anchorKey).toBe("ws-1");

    state = toggleWorkspaceSelection(state, "ws-3");
    expect(state.active).toBe(true);
    expect([...state.selectedKeys]).toEqual([]);
  });

  it("selects an inclusive range on Shift+click in either direction while keeping prior picks", () => {
    const visible = ["ws-1", "ws-2", "ws-3", "ws-4", "ws-5"];
    let state = enterWorkspaceSelection("ws-1");
    state = toggleWorkspaceSelection(state, "ws-3");

    state = selectWorkspaceRange(state, "ws-5", visible);
    expect([...state.selectedKeys]).toEqual(["ws-1", "ws-3", "ws-4", "ws-5"]);
    expect(state.anchorKey).toBe("ws-3");

    const backward = selectWorkspaceRange(enterWorkspaceSelection("ws-4"), "ws-2", visible);
    expect([...backward.selectedKeys].sort()).toEqual(["ws-2", "ws-3", "ws-4"]);
  });

  it("replaces the previous Shift range so a closer Shift+click shrinks it, like Finder", () => {
    const visible = ["ws-1", "ws-2", "ws-3", "ws-4", "ws-5", "ws-6"];
    let state = enterWorkspaceSelection("ws-1");
    state = toggleWorkspaceSelection(state, "ws-3");

    state = selectWorkspaceRange(state, "ws-6", visible);
    expect([...state.selectedKeys].sort()).toEqual(["ws-1", "ws-3", "ws-4", "ws-5", "ws-6"]);

    state = selectWorkspaceRange(state, "ws-4", visible);
    expect([...state.selectedKeys].sort()).toEqual(["ws-1", "ws-3", "ws-4"]);

    // Crossing over the anchor flips the range without dropping the earlier pick.
    state = selectWorkspaceRange(state, "ws-2", visible);
    expect([...state.selectedKeys].sort()).toEqual(["ws-1", "ws-2", "ws-3"]);
    expect(state.anchorKey).toBe("ws-3");
  });

  it("commits the Shift range once a toggle moves the anchor", () => {
    const visible = ["ws-1", "ws-2", "ws-3", "ws-4", "ws-5", "ws-6"];
    let state = enterWorkspaceSelection("ws-1");
    state = selectWorkspaceRange(state, "ws-3", visible);
    state = toggleWorkspaceSelection(state, "ws-5");

    // The new anchor is ws-5; shrinking its range must keep ws-1..ws-3.
    state = selectWorkspaceRange(state, "ws-6", visible);
    state = selectWorkspaceRange(state, "ws-5", visible);
    expect([...state.selectedKeys].sort()).toEqual(["ws-1", "ws-2", "ws-3", "ws-5"]);
  });

  it("falls back to adding the target when the anchor is no longer in the visible list", () => {
    const state = selectWorkspaceRange(enterWorkspaceSelection("ws-hidden"), "ws-2", [
      "ws-1",
      "ws-2",
    ]);
    expect([...state.selectedKeys]).toEqual(["ws-hidden", "ws-2"]);
    expect(state.anchorKey).toBe("ws-2");
  });

  it("reconciles removed workspaces and clears a missing anchor", () => {
    let state = enterWorkspaceSelection("ws-1");
    state = toggleWorkspaceSelection(state, "ws-2");
    const reconciled = reconcileWorkspaceSelection(state, new Set(["ws-1"]));
    expect({
      active: reconciled.active,
      selected: [...reconciled.selectedKeys],
      anchorKey: reconciled.anchorKey,
    }).toEqual({
      active: true,
      selected: ["ws-1"],
      anchorKey: null,
    });
  });

  it("is an O(1) no-op without querying availableKeys when selection is inactive", () => {
    const has = vi.fn(() => true);
    const reconciled = reconcileWorkspaceSelection(INITIAL_WORKSPACE_SELECTION_STATE, { has });
    expect(reconciled).toBe(INITIAL_WORKSPACE_SELECTION_STATE);
    expect(has).not.toHaveBeenCalled();
  });

  it("reuses exact state and Set references when all selected, range-base, and anchor keys remain available", () => {
    const visible = ["ws-1", "ws-2", "ws-3", "ws-4"];
    let state = enterWorkspaceSelection("ws-1");
    state = selectWorkspaceRange(state, "ws-3", visible);
    const availableMap = new Map(visible.map((key) => [key, { key }]));

    const reconciled = reconcileWorkspaceSelection(state, availableMap);
    expect(reconciled).toBe(state);
    expect(reconciled.selectedKeys).toBe(state.selectedKeys);
    expect(reconciled.rangeBaseKeys).toBe(state.rangeBaseKeys);
  });

  it("reuses selectedKeys and rangeBaseKeys references when only anchorKey is removed", () => {
    let state = enterWorkspaceSelection("ws-1");
    state = toggleWorkspaceSelection(state, "ws-2");
    // Deselect ws-2 so ws-2 remains anchorKey while only ws-1 is in selectedKeys.
    state = toggleWorkspaceSelection(state, "ws-2");
    expect([...state.selectedKeys]).toEqual(["ws-1"]);
    expect(state.anchorKey).toBe("ws-2");

    const reconciled = reconcileWorkspaceSelection(state, new Map([["ws-1", true]]));
    expect(reconciled).not.toBe(state);
    expect(reconciled.selectedKeys).toBe(state.selectedKeys);
    expect(reconciled.rangeBaseKeys).toBeNull();
    expect(reconciled.anchorKey).toBeNull();
  });

  it("prunes partial keys while preserving insertion order and retaining a present anchor", () => {
    let state = enterWorkspaceSelection("ws-1");
    state = toggleWorkspaceSelection(state, "ws-2");
    state = toggleWorkspaceSelection(state, "ws-3");
    state = toggleWorkspaceSelection(state, "ws-4");
    state = toggleWorkspaceSelection(state, "ws-5");

    const available = new Map([
      ["ws-1", true],
      ["ws-2", true],
      ["ws-4", true],
      ["ws-5", true],
    ]);

    const reconciled = reconcileWorkspaceSelection(state, available);
    expect([...reconciled.selectedKeys]).toEqual(["ws-1", "ws-2", "ws-4", "ws-5"]);
    expect(reconciled.anchorKey).toBe("ws-5");
    expect(reconciled.rangeBaseKeys).toBeNull();
  });

  it("prunes first, middle, and all keys cleanly and reuses EMPTY_KEYS when none remain", () => {
    const visible = ["ws-1", "ws-2", "ws-3", "ws-4"];
    let state = enterWorkspaceSelection("ws-1");
    state = selectWorkspaceRange(state, "ws-4", visible);

    // First keys removed, only trailing key retained.
    const trailing = reconcileWorkspaceSelection(state, new Set(["ws-4"]));
    expect([...trailing.selectedKeys]).toEqual(["ws-4"]);
    expect([...(trailing.rangeBaseKeys ?? [])]).toEqual([]);
    expect(trailing.rangeBaseKeys).toBe(INITIAL_WORKSPACE_SELECTION_STATE.selectedKeys);
    expect(trailing.anchorKey).toBeNull();

    // No keys retained at all.
    const empty = reconcileWorkspaceSelection(state, new Set(["ws-other"]));
    expect(empty.active).toBe(true);
    expect(empty.selectedKeys.size).toBe(0);
    expect(empty.selectedKeys).toBe(INITIAL_WORKSPACE_SELECTION_STATE.selectedKeys);
    expect(empty.rangeBaseKeys).toBe(INITIAL_WORKSPACE_SELECTION_STATE.selectedKeys);
    expect(empty.anchorKey).toBeNull();
  });

  it("accepts ReadonlyMap directly on useSidebarSelectionStore.reconcile", () => {
    const store = useSidebarSelectionStore.getState();
    store.exit();
    store.enter("ws-1");
    store.pressWorkspace("ws-2", { range: false });

    const before = useSidebarSelectionStore.getState();
    before.reconcile(
      new Map([
        ["ws-1", { id: 1 }],
        ["ws-2", { id: 2 }],
      ]),
    );
    expect(useSidebarSelectionStore.getState().selectedKeys).toBe(before.selectedKeys);

    useSidebarSelectionStore.getState().reconcile(new Map([["ws-1", { id: 1 }]]));
    expect([...useSidebarSelectionStore.getState().selectedKeys]).toEqual(["ws-1"]);
    expect(useSidebarSelectionStore.getState().anchorKey).toBeNull();

    useSidebarSelectionStore.getState().exit();
  });

  it("matches baseline reconcileWorkspaceSelection across state and availability combinations", () => {
    const visible = ["ws-1", "ws-2", "ws-3", "ws-4", "ws-5", "ws-6"];
    const states: WorkspaceSelectionState[] = [
      INITIAL_WORKSPACE_SELECTION_STATE,
      enterWorkspaceSelection("ws-1"),
      toggleWorkspaceSelection(enterWorkspaceSelection("ws-1"), "ws-1"),
      selectWorkspaceRange(
        toggleWorkspaceSelection(enterWorkspaceSelection("ws-1"), "ws-3"),
        "ws-6",
        visible,
      ),
      {
        active: true,
        selectedKeys: new Set(["ws-2", "ws-4", "ws-6"]),
        anchorKey: "ws-4",
        rangeBaseKeys: new Set(["ws-1", "ws-2", "ws-4"]),
      },
    ];
    const availableSubsets = [
      [],
      ["ws-1"],
      ["ws-6"],
      ["ws-2", "ws-4", "ws-6"],
      ["ws-1", "ws-3", "ws-5"],
      ["ws-1", "ws-2", "ws-3", "ws-4", "ws-5", "ws-6"],
      ["ws-99"],
    ];

    for (const state of states) {
      for (const subset of availableSubsets) {
        const availableSet = new Set(subset);
        const availableMap = new Map(subset.map((key) => [key, true]));
        const expected = baselineReconcileWorkspaceSelection(state, availableSet);
        const actualFromSet = reconcileWorkspaceSelection(state, availableSet);
        const actualFromMap = reconcileWorkspaceSelection(state, availableMap);

        for (const actual of [actualFromSet, actualFromMap]) {
          expect(actual.active).toBe(expected.active);
          expect([...actual.selectedKeys]).toEqual([...expected.selectedKeys]);
          expect(actual.anchorKey).toBe(expected.anchorKey);
          expect(actual.rangeBaseKeys ? [...actual.rangeBaseKeys] : null).toEqual(
            expected.rangeBaseKeys ? [...expected.rangeBaseKeys] : null,
          );
          expect(actual === state).toBe(expected === state);
        }
      }
    }
  });

  it("resets completely on exit", () => {
    expect(exitWorkspaceSelection()).toBe(INITIAL_WORKSPACE_SELECTION_STATE);
  });
});
