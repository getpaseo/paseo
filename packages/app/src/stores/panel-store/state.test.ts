import { subscribeMobilePanelSelection } from "@/mobile-panels/selection";
import { workspaceRef } from "@/workspace/ref";
import { beforeEach, describe, expect, it } from "vitest";
import type { StateStorage } from "zustand/middleware";
import { createPanelStore, selectExpandedPathsForWorkspace, usePanelStore } from ".";
import {
  DEFAULT_TREE_RAIL_WIDTH,
  migratePanelState,
  selectIsAgentListOpen,
  selectIsCompactFileExplorerOpen,
  setMobilePanelTarget,
  type PanelCoreState,
} from "./state";

function makePanelState(overrides: Partial<PanelCoreState> = {}): PanelCoreState {
  return {
    mobilePanel: { target: "agent", revision: 0 },
    desktop: {
      agentListOpen: false,
      focusModeEnabled: false,
    },
    ...overrides,
  };
}

it("skips repeated workspace paths while saving real changes", () => {
  const panels = usePanelStore.getState();
  const workspace = workspaceRef("repeat-host", "repeat-path-fixture");
  panels.setExpandedPathsForWorkspace(workspace, [".", "src"]);
  panels.setDiffCollapsedFoldersForWorkspace(workspace.key, ["src"]);
  panels.setCollapsedFilePathsForWorkspace(workspace.key, ["file"]);
  const saved = usePanelStore.getState();
  panels.setExpandedPathsForWorkspace(workspace, (paths) => [...paths]);
  panels.setDiffCollapsedFoldersForWorkspace(workspace.key, ["src"]);
  panels.setCollapsedFilePathsForWorkspace(workspace.key, ["file"]);
  expect(usePanelStore.getState()).toBe(saved);
  panels.setExpandedPathsForWorkspace(workspace, ["."]);
  panels.setDiffCollapsedFoldersForWorkspace(workspace.key, ["lib"]);
  panels.setCollapsedFilePathsForWorkspace(workspace.key, ["other"]);
  const changed = usePanelStore.getState();
  expect(changed.diffCollapsedFoldersByWorkspace[workspace.key]).toEqual(["lib"]);
  expect(changed.collapsedFilePathsByWorkspace[workspace.key]).toEqual(["other"]);
  expect(usePanelStore.getState().expandedPathsByWorkspace[workspace.key]).toEqual(["."]);
});

it("drops the legacy expanded-paths key even when the paths are unchanged", () => {
  const workspace = workspaceRef("repeat-host", "legacy-path-fixture");
  const legacyKey = `workspace:${workspace.workspaceId}`;
  usePanelStore.setState({
    expandedPathsByWorkspace: { [workspace.key]: ["."], [legacyKey]: ["src"] },
  });
  usePanelStore.getState().setExpandedPathsForWorkspace(workspace, ["."]);
  expect(usePanelStore.getState().expandedPathsByWorkspace).toEqual({ [workspace.key]: ["."] });
});

describe("panel-store migration", () => {
  it("defaults hidden-file visibility to showing hidden files", () => {
    const state = migratePanelState({}, 10);

    expect(state.explorerShowHiddenFiles).toBe(true);
  });

  it("initializes diffCollapsedFoldersByWorkspace for pre-v12 state", () => {
    const state = migratePanelState({}, 11);

    expect(state.diffCollapsedFoldersByWorkspace).toEqual({});
  });

  it("preserves an existing diffCollapsedFoldersByWorkspace map", () => {
    const state = migratePanelState({ diffCollapsedFoldersByWorkspace: { ws: ["src/app"] } }, 12);

    expect(state.diffCollapsedFoldersByWorkspace).toEqual({ ws: ["src/app"] });
  });

  it("initializes and preserves collapsed diff file paths by workspace", () => {
    expect(migratePanelState({}, 14).collapsedFilePathsByWorkspace).toEqual({});
    expect(
      migratePanelState({ collapsedFilePathsByWorkspace: { ws: ["src/app.ts"] } }, 14)
        .collapsedFilePathsByWorkspace,
    ).toEqual({ ws: ["src/app.ts"] });
  });

  it("drops the retired per-file diff expansion state", () => {
    const state = migratePanelState({ diffExpandedPathsByWorkspace: { ws: ["src/app.ts"] } }, 13);

    expect(state.diffExpandedPathsByWorkspace).toBeUndefined();
  });

  it("replaces the dead explorer split ratio with the shared tree rail width", () => {
    const state = migratePanelState({ explorerFilesSplitRatio: 0.5 }, 12);

    expect(state.explorerFilesSplitRatio).toBeUndefined();
    expect(state.treeRailWidth).toBe(DEFAULT_TREE_RAIL_WIDTH);
  });

  it("narrows an existing install's tree rail to the new default width", () => {
    expect(DEFAULT_TREE_RAIL_WIDTH).toBeLessThan(320);
    expect(migratePanelState({ treeRailWidth: 320 }, 15).treeRailWidth).toBe(
      DEFAULT_TREE_RAIL_WIDTH,
    );
  });

  it("defaults the file panel tree to open and keeps it closed once closed", () => {
    expect(migratePanelState({}, 15).fileTreeVisible).toBe(true);
    expect(migratePanelState({ fileTreeVisible: false }, 16).fileTreeVisible).toBe(false);
  });

  it("drops persisted compact panel state so cold starts return to content", () => {
    const state = migratePanelState(
      { mobileView: "agent-list", mobilePanel: { target: "file-explorer", revision: 42 } },
      11,
    );

    expect(state.mobileView).toBeUndefined();
    expect(state.mobilePanel).toBeUndefined();
  });
});

describe("panel-store visibility selectors", () => {
  it("increments the mobile panel revision only when the target changes", () => {
    const initial = { target: "agent" as const, revision: 4 };

    expect(setMobilePanelTarget(initial, "agent")).toBe(initial);
    expect(setMobilePanelTarget(initial, "agent-list")).toEqual({
      target: "agent-list",
      revision: 5,
    });
  });

  it("uses the mobile panel target for compact layout visibility", () => {
    const state = makePanelState({
      mobilePanel: { target: "file-explorer", revision: 1 },
      desktop: { agentListOpen: true, focusModeEnabled: false },
    });

    expect(selectIsAgentListOpen(state, { isCompact: true })).toBe(false);
    expect(selectIsCompactFileExplorerOpen(state)).toBe(true);
  });

  it("uses the desktop flag for the expanded agent list", () => {
    const state = makePanelState({
      mobilePanel: { target: "file-explorer", revision: 1 },
      desktop: { agentListOpen: true, focusModeEnabled: false },
    });

    expect(selectIsAgentListOpen(state, { isCompact: false })).toBe(true);
  });
});

it("discards obsolete checkout selection while preserving other panel preferences", () => {
  const state = migratePanelState(
    { explorerTab: "files", explorerTabByCheckout: { checkout: "changes" }, sidebarWidth: 400 },
    16,
  );
  expect(state).not.toHaveProperty("explorerTab");
  expect(state).not.toHaveProperty("explorerTabByCheckout");
  expect(state.sidebarWidth).toBe(400);
});

describe("panel-store wide navigation overlay", () => {
  it("subscribes with the current selection and observes future commands until unsubscribe", () => {
    usePanelStore.getState().showMobileAgent();
    const published = usePanelStore.getState().mobilePanel;
    const received: (typeof published)[] = [];
    const unsubscribe = subscribeMobilePanelSelection((selection) => received.push(selection));
    try {
      expect(received).toEqual([published]);
      usePanelStore.getState().showMobileAgentList();
      expect(received).toEqual([published, usePanelStore.getState().mobilePanel]);
      unsubscribe();
      const before = [...received];
      usePanelStore.getState().showMobileAgent();
      expect(received).toEqual(before);
    } finally {
      unsubscribe();
    }
  });

  beforeEach(() => {
    const panels = usePanelStore.getState();
    panels.showMobileAgent();
    panels.closeDesktopAgentList();
  });

  it.each([
    ["openDesktopAgentList", () => usePanelStore.getState().openDesktopAgentList()],
    ["toggleDesktopAgentList", () => usePanelStore.getState().toggleDesktopAgentList()],
    [
      "openAgentListForLayout",
      () => usePanelStore.getState().openAgentListForLayout({ isCompact: false }),
    ],
    [
      "toggleAgentListForLayout",
      () => usePanelStore.getState().toggleAgentListForLayout({ isCompact: false }),
    ],
  ])("drops the overlay target immediately when %s docks the sidebar", (_name, dock) => {
    usePanelStore.getState().showMobileAgentList();

    dock();

    expect(usePanelStore.getState().desktop.agentListOpen).toBe(true);
    expect(usePanelStore.getState().mobilePanel.target).toBe("agent");
    expect(usePanelStore.getState().mobilePanel.immediate).toBe(true);
  });

  it("publishes panel commands across overlay open and close transitions", () => {
    const panels = usePanelStore.getState();
    panels.showMobileAgentList();
    const targets: string[] = [];
    const unsubscribe = subscribeMobilePanelSelection((selection) =>
      targets.push(selection.target),
    );
    panels.showMobileAgent();
    panels.showMobileAgentList();
    unsubscribe();
    expect(targets).toEqual(["agent-list", "agent", "agent-list"]);
  });

  it("reconciles leading overlay immediately and invalidates in-flight opening swipes", () => {
    const panels = usePanelStore.getState();
    panels.showMobileAgentList();
    const commands: { target: string; immediate: boolean }[] = [];
    const unsubscribe = subscribeMobilePanelSelection((selection) => {
      commands.push({ target: selection.target, immediate: Boolean(selection.immediate) });
    });
    panels.reconcileOverlayTarget({
      allowLeading: false,
      allowTrailing: false,
      invalidateLeadingGesture: true,
    });
    expect(usePanelStore.getState().mobilePanel.target).toBe("agent");
    expect(commands.at(-1)).toEqual({ target: "agent", immediate: true });

    // Even when an opening swipe has not committed agent-list yet, losing leading overlay
    // eligibility bumps revision so the worklet cancels the in-flight gesture.
    const startedRevision = usePanelStore.getState().mobilePanel.revision;
    panels.reconcileOverlayTarget({
      allowLeading: false,
      allowTrailing: false,
      invalidateLeadingGesture: true,
    });
    unsubscribe();
    expect(usePanelStore.getState().mobilePanel.target).toBe("agent");
    expect(usePanelStore.getState().mobilePanel.revision).toBeGreaterThan(startedRevision);
  });

  it("reconciles compact explorer overlay atomically without disturbing retained leading overlay", () => {
    const panels = usePanelStore.getState();
    panels.showMobileFileExplorer();
    const openedRevision = usePanelStore.getState().mobilePanel.revision;

    panels.reconcileOverlayTarget({
      allowLeading: true,
      allowTrailing: false,
      invalidateLeadingGesture: false,
    });

    expect(usePanelStore.getState().mobilePanel.target).toBe("agent");
    expect(usePanelStore.getState().mobilePanel.revision).toBeGreaterThan(openedRevision);
    expect(usePanelStore.getState().mobilePanel.immediate).toBe(true);

    // Disallowing trailing while leading remains allowed leaves an active leading overlay untouched.
    panels.showMobileAgentList();
    const leadingRevision = usePanelStore.getState().mobilePanel.revision;
    panels.reconcileOverlayTarget({
      allowLeading: true,
      allowTrailing: false,
      invalidateLeadingGesture: false,
    });
    expect(usePanelStore.getState().mobilePanel.target).toBe("agent-list");
    expect(usePanelStore.getState().mobilePanel.revision).toBe(leadingRevision);
  });

  it("publishes an immediate revision when snapping the mobile sidebar open", () => {
    const panels = usePanelStore.getState();
    panels.showMobileAgentList();
    const opening = usePanelStore.getState().mobilePanel;

    panels.snapMobileAgentList();
    expect(usePanelStore.getState().mobilePanel).toEqual({
      target: "agent-list",
      revision: opening.revision + 1,
      immediate: true,
    });

    // A normal selection afterward returns to animated transitions without retaining immediate.
    panels.showMobileAgent();
    expect(usePanelStore.getState().mobilePanel).toEqual({
      target: "agent",
      revision: opening.revision + 2,
    });
  });
});
it("keeps the sidebar presented through a workspace close and ignores stale settlements", () => {
  const panels = usePanelStore.getState();
  panels.showMobileAgentList();
  panels.closeWorkspaceSidebar();
  const closing = usePanelStore.getState();
  expect(closing.mobilePanel.target).toBe("agent");
  expect(selectIsAgentListOpen(closing, { isCompact: true })).toBe(true);
  panels.showMobileAgentList();
  panels.closeWorkspaceSidebar();
  panels.finishWorkspaceClose(closing.mobilePanel.revision);
  expect(selectIsAgentListOpen(usePanelStore.getState(), { isCompact: true })).toBe(true);
  panels.finishWorkspaceClose(usePanelStore.getState().mobilePanel.revision);
  expect(selectIsAgentListOpen(usePanelStore.getState(), { isCompact: true })).toBe(false);
});

describe("panel-store expandedPathsByWorkspace", () => {
  const hostAWorkspace = workspaceRef("host-a", "ws-shared");
  const hostBWorkspace = workspaceRef("host-b", "ws-shared");

  beforeEach(() => {
    usePanelStore.setState({ expandedPathsByWorkspace: {} });
  });

  it("isolates expanded paths across hosts that share the same workspaceId", () => {
    const store = usePanelStore.getState();

    store.setExpandedPathsForWorkspace(hostAWorkspace, [".", "src", "src/a"]);
    store.setExpandedPathsForWorkspace(hostBWorkspace, [".", "packages", "packages/b"]);

    expect(selectExpandedPathsForWorkspace(usePanelStore.getState(), hostAWorkspace)).toEqual([
      ".",
      "src",
      "src/a",
    ]);
    expect(selectExpandedPathsForWorkspace(usePanelStore.getState(), hostBWorkspace)).toEqual([
      ".",
      "packages",
      "packages/b",
    ]);

    usePanelStore
      .getState()
      .setExpandedPathsForWorkspace(hostAWorkspace, (current) => [...current, "src/nested"]);

    expect(selectExpandedPathsForWorkspace(usePanelStore.getState(), hostAWorkspace)).toEqual([
      ".",
      "src",
      "src/a",
      "src/nested",
    ]);
    expect(selectExpandedPathsForWorkspace(usePanelStore.getState(), hostBWorkspace)).toEqual([
      ".",
      "packages",
      "packages/b",
    ]);
  });

  it("reads persisted legacy workspace:${workspaceId} keys through COMPAT fallback and migrates on write", () => {
    const migrated = migratePanelState(
      { expandedPathsByWorkspace: { "workspace:ws-shared": [".", "src"] } },
      17,
    );
    expect(migrated.expandedPathsByWorkspace).toEqual({
      "workspace:ws-shared": [".", "src"],
    });

    usePanelStore.setState({
      expandedPathsByWorkspace: migrated.expandedPathsByWorkspace ?? {},
    });

    expect(selectExpandedPathsForWorkspace(usePanelStore.getState(), hostAWorkspace)).toEqual([
      ".",
      "src",
    ]);

    usePanelStore
      .getState()
      .setExpandedPathsForWorkspace(hostAWorkspace, (current) => [...current, "src/components"]);

    expect(usePanelStore.getState().expandedPathsByWorkspace).toEqual({
      "host-a:ws-shared": [".", "src", "src/components"],
    });
    expect(selectExpandedPathsForWorkspace(usePanelStore.getState(), hostAWorkspace)).toEqual([
      ".",
      "src",
      "src/components",
    ]);
    expect(
      selectExpandedPathsForWorkspace(usePanelStore.getState(), hostBWorkspace),
    ).toBeUndefined();
  });

  it("prefers the scoped WorkspaceRef key over a legacy key even when empty", () => {
    usePanelStore.setState({
      expandedPathsByWorkspace: {
        "workspace:ws-shared": [".", "legacy-dir"],
        "host-a:ws-shared": [],
      },
    });

    expect(selectExpandedPathsForWorkspace(usePanelStore.getState(), hostAWorkspace)).toEqual([]);
    expect(selectExpandedPathsForWorkspace(usePanelStore.getState(), hostBWorkspace)).toEqual([
      ".",
      "legacy-dir",
    ]);
  });
});

function createCountingStorage() {
  const values = new Map<string, string>();
  let writes = 0;
  const storage: StateStorage = {
    getItem: (name) => values.get(name) ?? null,
    setItem: (name, value) => {
      writes += 1;
      values.set(name, value);
    },
    removeItem: (name) => {
      values.delete(name);
    },
  };
  return {
    storage,
    get writes() {
      return writes;
    },
  };
}

describe("panel-store persistence", () => {
  it("skips storage writes during mobile workspace-switch panel transitions when persisted preferences are unchanged", async () => {
    const backing = createCountingStorage();
    const store = createPanelStore(backing.storage);
    await store.persist.rehydrate();

    // Open the sidebar before switching (establishes the baseline accepted snapshot).
    store.getState().showMobileAgentList();
    const writesBeforeSwitch = backing.writes;
    expect(writesBeforeSwitch).toBe(1);

    // First workspace switch: closeWorkspaceSidebar -> showMobileAgent -> finishWorkspaceClose.
    store.getState().closeWorkspaceSidebar();
    const firstRevision = store.getState().mobilePanel.revision;
    expect(store.getState().mobilePanel.closingWorkspaceSidebar).toBe(true);
    store.getState().showMobileAgent();
    store.getState().finishWorkspaceClose(firstRevision);
    expect(store.getState().mobilePanel).toEqual({ target: "agent", revision: firstRevision });

    expect(backing.writes).toBe(writesBeforeSwitch);

    // Second full cycle (re-open sidebar and switch again) also produces zero writes.
    store.getState().showMobileAgentList();
    store.getState().closeWorkspaceSidebar();
    const secondRevision = store.getState().mobilePanel.revision;
    store.getState().showMobileAgent();
    store.getState().finishWorkspaceClose(secondRevision);

    expect(backing.writes).toBe(writesBeforeSwitch);
  });

  it("persists real panel preference changes immediately and rehydrates them cleanly", async () => {
    const backing = createCountingStorage();
    const store = createPanelStore(backing.storage);
    await store.persist.rehydrate();

    const workspace = workspaceRef("persist-host", "persist-ws");
    const assertWrite = (mutate: () => void) => {
      const before = backing.writes;
      mutate();
      expect(backing.writes).toBe(before + 1);
    };

    assertWrite(() => store.getState().toggleFocusMode());
    assertWrite(() => store.getState().toggleDesktopAgentList());
    assertWrite(() => store.getState().setExpandedPathsForWorkspace(workspace, [".", "src"]));
    assertWrite(() =>
      store.getState().setDiffCollapsedFoldersForWorkspace(workspace.key, ["src/generated"]),
    );
    assertWrite(() =>
      store.getState().setCollapsedFilePathsForWorkspace(workspace.key, ["src/large.ts"]),
    );
    assertWrite(() => store.getState().setSidebarWidth(420));
    assertWrite(() => store.getState().setExplorerSortOption("modified"));
    assertWrite(() => store.getState().toggleExplorerShowHiddenFiles());
    assertWrite(() => store.getState().setTreeRailWidth(310));
    assertWrite(() => store.getState().toggleFileTreeVisible());

    // Repeating an unchanged persisted preference skips storage writes.
    const writesAfterMutations = backing.writes;
    store.getState().setSidebarWidth(420);
    store.getState().setExplorerSortOption("modified");
    expect(backing.writes).toBe(writesAfterMutations);

    const reloaded = createPanelStore(backing.storage);
    await reloaded.persist.rehydrate();

    expect(reloaded.getState()).toMatchObject({
      desktop: store.getState().desktop,
      expandedPathsByWorkspace: { [workspace.key]: [".", "src"] },
      diffCollapsedFoldersByWorkspace: { [workspace.key]: ["src/generated"] },
      collapsedFilePathsByWorkspace: { [workspace.key]: ["src/large.ts"] },
      sidebarWidth: 420,
      explorerSortOption: "modified",
      explorerShowHiddenFiles: false,
      treeRailWidth: 310,
      fileTreeVisible: false,
    });
  });
});
