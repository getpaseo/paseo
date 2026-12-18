import { describe, expect, it } from "vitest";
import {
  collectAllPanes,
  collectAllTabs,
  createWorkspaceLayoutStore,
  DEFAULT_PANE_ID,
  findPaneById,
} from "@/stores/workspace-layout-store";
import type { BulkCloseScope } from "@/workspace-tabs/close";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import { workspaceRef } from "@/workspace/ref";
import {
  createWorkspaceScreenModel,
  createWorkspaceScreenModels,
  type WorkspaceHostPort,
} from "@/workspace/screen-model";

function createMemoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem(name: string) {
      return values.get(name) ?? null;
    },
    setItem(name: string, value: string) {
      values.set(name, value);
    },
    removeItem(name: string) {
      values.delete(name);
    },
  };
}

function createTestLayoutStore() {
  let nextNodeNumber = 1;
  let nextTokenNumber = 1;
  return createWorkspaceLayoutStore(
    {
      createNodeId: (prefix) => `${prefix}-${nextNodeNumber++}`,
      createFocusRestorationToken: () => `focus-token-${nextTokenNumber++}`,
    },
    createMemoryStorage(),
  );
}

function createFakeWorkspaceHost(layout = createTestLayoutStore()) {
  let userActionCount = 0;
  const closedStackByWorkspace = new Map<string, WorkspaceTabTarget[]>();
  const closeCalls: Array<{ workspaceKey: string; tabId: string }> = [];
  const bulkCloseCalls: Array<{
    workspaceKey: string;
    tabIds: readonly string[];
    scope: BulkCloseScope;
  }> = [];
  const closePaneCalls: Array<{ workspaceKey: string; paneId: string }> = [];
  const revealCalls: Array<{ workspaceKey: string; tabId: string }> = [];
  const scheduledFrames = new Map<number, () => void>();
  let nextFrameId = 1;
  let cancelledFrameCount = 0;

  function recordClosedTab(workspaceKey: string, tabId: string): void {
    const layoutState = layout.getState().layoutByWorkspace[workspaceKey];
    if (!layoutState) {
      return;
    }
    const tab = collectAllTabs(layoutState.root).find((candidate) => candidate.tabId === tabId);
    if (!tab) {
      return;
    }
    const stack = closedStackByWorkspace.get(workspaceKey) ?? [];
    stack.push(tab.target);
    closedStackByWorkspace.set(workspaceKey, stack);
  }

  const host: WorkspaceHostPort = {
    layout,
    revealTab(workspaceKey, tabId) {
      revealCalls.push({ workspaceKey, tabId });
      const destination = layout.getState().getTabDestination(workspaceKey, tabId);
      if (!destination) {
        return null;
      }
      layout.getState().focusTab(workspaceKey, tabId);
      return tabId;
    },
    tabs: {
      async closeTab(workspaceKey, tabId) {
        closeCalls.push({ workspaceKey, tabId });
        recordClosedTab(workspaceKey, tabId);
        layout.getState().closeTab(workspaceKey, tabId);
        return true;
      },
      async closeTabs(workspaceKey, tabIds, scope) {
        bulkCloseCalls.push({ workspaceKey, tabIds: [...tabIds], scope });
        for (const tabId of tabIds) {
          recordClosedTab(workspaceKey, tabId);
          layout.getState().closeTab(workspaceKey, tabId);
        }
        return true;
      },
      async closePane(workspaceKey, paneId) {
        closePaneCalls.push({ workspaceKey, paneId });
        const pane = layout.getState().layoutByWorkspace[workspaceKey]
          ? findPaneById(layout.getState().layoutByWorkspace[workspaceKey].root, paneId)
          : null;
        if (!pane) {
          return false;
        }
        const paneTabIds = Array.from(pane.tabIds);
        for (const tabId of paneTabIds) {
          recordClosedTab(workspaceKey, tabId);
          layout.getState().closeTab(workspaceKey, tabId);
        }
        layout.getState().closePane(workspaceKey, paneId);
        return true;
      },
      async reopenClosedTab(workspaceKey) {
        const stack = closedStackByWorkspace.get(workspaceKey);
        const target = stack?.pop();
        if (!target) {
          return false;
        }
        layout.getState().openTab({
          workspaceKey,
          target,
          intent: "reveal",
        });
        return true;
      },
    },
    onUserAction() {
      userActionCount += 1;
    },
    scheduleNextFrame(callback) {
      const id = nextFrameId++;
      scheduledFrames.set(id, callback);
      return () => {
        if (scheduledFrames.delete(id)) {
          cancelledFrameCount += 1;
        }
      };
    },
  };

  function flushNextFrame(): void {
    const callbacks = Array.from(scheduledFrames.values());
    scheduledFrames.clear();
    for (const callback of callbacks) {
      callback();
    }
  }

  return {
    layout,
    host,
    closeCalls,
    bulkCloseCalls,
    closePaneCalls,
    revealCalls,
    getUserActionCount: () => userActionCount,
    getPendingFrameCount: () => scheduledFrames.size,
    getCancelledFrameCount: () => cancelledFrameCount,
    flushNextFrame,
  };
}

describe("WorkspaceScreenModel tabs and panes commands", () => {
  it("opens, creates, retargets, updates state, reveals, selects, and reorders tabs", () => {
    const ws = workspaceRef("srv-1", "wks-1");
    const fake = createFakeWorkspaceHost();
    const model = createWorkspaceScreenModel(ws, fake.host);

    const firstId = model.commands.tabs.open({ kind: "file", path: "a.ts" });
    const bgId = model.commands.tabs.openInBackground({ kind: "file", path: "b.ts" });
    const newTabId = model.commands.tabs.openNewTab();
    expect(firstId).toBeTruthy();
    expect(bgId).toBeTruthy();
    expect(newTabId).toBeTruthy();
    expect(fake.getUserActionCount()).toBe(1);

    // Replace the new_tab with a file target and update its state.
    const replacedId = model.commands.tabs.replace(newTabId!, { kind: "file", path: "c.ts" });
    expect(replacedId).toBeTruthy();
    model.commands.tabs.setState(replacedId!, { scrollTop: 42 });

    const tabsAfterState = collectAllTabs(fake.layout.getState().layoutByWorkspace[ws.key].root);
    const replacedTab = tabsAfterState.find((tab) => tab.tabId === replacedId);
    expect(replacedTab?.target).toEqual({ kind: "file", path: "c.ts" });
    expect(replacedTab?.state).toEqual({ scrollTop: 42 });

    // Reveal empty string is a no-op; revealing a real tab notifies onUserAction and focuses it.
    model.commands.tabs.reveal("");
    expect(fake.getUserActionCount()).toBe(1);
    model.commands.tabs.reveal(firstId!);
    expect(fake.getUserActionCount()).toBe(2);
    expect(fake.revealCalls).toEqual([{ workspaceKey: ws.key, tabId: firstId! }]);

    const pane = findPaneById(
      fake.layout.getState().layoutByWorkspace[ws.key].root,
      DEFAULT_PANE_ID,
    );
    expect(pane?.focusedTabId).toBe(firstId);

    // Select a tab directly in pane.
    model.commands.tabs.selectInPane(DEFAULT_PANE_ID, bgId!);
    expect(fake.getUserActionCount()).toBe(3);
    expect(
      findPaneById(fake.layout.getState().layoutByWorkspace[ws.key].root, DEFAULT_PANE_ID)
        ?.focusedTabId,
    ).toBe(bgId);

    // Reorder tabs inside pane.
    model.commands.tabs.reorder(DEFAULT_PANE_ID, [replacedId!, firstId!, bgId!]);
    expect(
      findPaneById(fake.layout.getState().layoutByWorkspace[ws.key].root, DEFAULT_PANE_ID)?.tabIds,
    ).toEqual([replacedId!, firstId!, bgId!]);

    // Create opens a distinct tab instance with state.
    const createdId = model.commands.tabs.create({ kind: "new_tab" }, { state: { source: "btn" } });
    expect(createdId).toBeTruthy();
    const createdTab = collectAllTabs(fake.layout.getState().layoutByWorkspace[ws.key].root).find(
      (tab) => tab.tabId === createdId,
    );
    expect(createdTab?.state).toEqual({ source: "btn" });
  });

  it("closes a single tab, reopens it, and runs bulk close (left, right, others) scoped to its pane", async () => {
    const ws = workspaceRef("srv-1", "wks-close");
    const fake = createFakeWorkspaceHost();
    const model = createWorkspaceScreenModel(ws, fake.host);

    const t1 = model.commands.tabs.open({ kind: "file", path: "1.ts" })!;
    const t2 = model.commands.tabs.open({ kind: "file", path: "2.ts" })!;
    const t3 = model.commands.tabs.open({ kind: "file", path: "3.ts" })!;
    const t4 = model.commands.tabs.open({ kind: "file", path: "4.ts" })!;
    const t5 = model.commands.tabs.open({ kind: "file", path: "5.ts" })!;

    // Split t5 into a right pane so bulk-close in the left pane must never touch the right pane.
    const rightPaneId = model.commands.panes.split({
      tabId: t5,
      targetPaneId: DEFAULT_PANE_ID,
      position: "right",
    })!;
    expect(rightPaneId).toBeTruthy();

    // Close to left of t2 -> closes t1 only.
    await model.commands.tabs.closeToLeft(t2);
    expect(fake.bulkCloseCalls.at(-1)).toEqual({
      workspaceKey: ws.key,
      tabIds: [t1],
      scope: "left",
    });

    // Close to left of the first remaining tab (t2) is a no-op.
    const bulkCountBefore = fake.bulkCloseCalls.length;
    await model.commands.tabs.closeToLeft(t2);
    expect(fake.bulkCloseCalls.length).toBe(bulkCountBefore);

    // Close to right of t3 -> closes t4 only.
    await model.commands.tabs.closeToRight(t3, DEFAULT_PANE_ID);
    expect(fake.bulkCloseCalls.at(-1)).toEqual({
      workspaceKey: ws.key,
      tabIds: [t4],
      scope: "right",
    });

    // Close others around t3 in left pane -> closes t2 only; right pane's t5 stays intact.
    await model.commands.tabs.closeOthers(t3, DEFAULT_PANE_ID);
    expect(fake.bulkCloseCalls.at(-1)).toEqual({
      workspaceKey: ws.key,
      tabIds: [t2],
      scope: "others",
    });
    expect(
      findPaneById(fake.layout.getState().layoutByWorkspace[ws.key].root, DEFAULT_PANE_ID)?.tabIds,
    ).toEqual([t3]);
    expect(
      findPaneById(fake.layout.getState().layoutByWorkspace[ws.key].root, rightPaneId)?.tabIds,
    ).toEqual([t5]);

    // Close a single tab -> calls onUserAction and removes it; reopenClosed brings it back.
    const actionsBeforeClose = fake.getUserActionCount();
    await model.commands.tabs.close(t3);
    expect(fake.getUserActionCount()).toBe(actionsBeforeClose + 1);
    expect(
      collectAllTabs(fake.layout.getState().layoutByWorkspace[ws.key].root).some(
        (tab) => tab.tabId === t3,
      ),
    ).toBe(false);

    await model.commands.tabs.reopenClosed();
    expect(
      collectAllTabs(fake.layout.getState().layoutByWorkspace[ws.key].root).some(
        (tab) => tab.target.kind === "file" && tab.target.path === "3.ts",
      ),
    ).toBe(true);
  });

  it("handles pane splitEmpty, resize, moveTab, focusAdjacent, moveActiveTabAdjacent focus suppression, and close", async () => {
    const ws = workspaceRef("srv-1", "wks-panes");
    const fake = createFakeWorkspaceHost();
    const model = createWorkspaceScreenModel(ws, fake.host);

    const t1 = model.commands.tabs.open({ kind: "file", path: "left-1.ts" })!;
    const t2 = model.commands.tabs.open({ kind: "file", path: "left-2.ts" })!;
    const t3 = model.commands.tabs.open({ kind: "file", path: "left-3.ts" })!;

    const rightPaneId = model.commands.panes.splitEmpty({
      targetPaneId: DEFAULT_PANE_ID,
      position: "right",
    })!;
    expect(rightPaneId).toBeTruthy();

    const root = fake.layout.getState().layoutByWorkspace[ws.key].root;
    if (root.kind !== "group") {
      throw new Error(`Expected group root, got ${root.kind}`);
    }
    model.commands.panes.resize(root.group.id, [0.3, 0.7]);
    expect(fake.layout.getState().splitSizesByWorkspace[ws.key]?.[root.group.id]).toEqual([
      0.3, 0.7,
    ]);

    // Move t1 explicitly into right pane; left pane still holds [t2, t3] with t3 active.
    model.commands.panes.moveTab(t1, rightPaneId);
    expect(
      findPaneById(fake.layout.getState().layoutByWorkspace[ws.key].root, rightPaneId)?.tabIds,
    ).toEqual([t1]);

    // Focus left pane, then focus adjacent right and back left.
    model.commands.panes.focus(DEFAULT_PANE_ID);
    expect(fake.layout.getState().layoutByWorkspace[ws.key].focusedPaneId).toBe(DEFAULT_PANE_ID);
    expect(model.commands.panes.focusAdjacent("right")).toBe(rightPaneId);
    expect(fake.layout.getState().layoutByWorkspace[ws.key].focusedPaneId).toBe(rightPaneId);
    expect(model.commands.panes.focusAdjacent("left")).toBe(DEFAULT_PANE_ID);
    expect(model.commands.panes.focusAdjacent("up")).toBeNull();

    // Move active tab (t3) from left to right pane: left pane keeps t2, right pane gets [t1, t3],
    // and pointer/focusin focus is suppressed until the next animation frame.
    expect(model.commands.panes.moveActiveTabAdjacent("right")).toBe(true);
    expect(fake.layout.getState().layoutByWorkspace[ws.key].focusedPaneId).toBe(rightPaneId);
    expect(
      findPaneById(fake.layout.getState().layoutByWorkspace[ws.key].root, DEFAULT_PANE_ID)?.tabIds,
    ).toEqual([t2]);
    expect(
      findPaneById(fake.layout.getState().layoutByWorkspace[ws.key].root, rightPaneId)?.tabIds,
    ).toEqual([t1, t3]);
    expect(fake.getPendingFrameCount()).toBe(1);

    // Suppressed focus call is ignored before the animation frame fires.
    model.commands.panes.focus(DEFAULT_PANE_ID);
    expect(fake.layout.getState().layoutByWorkspace[ws.key].focusedPaneId).toBe(rightPaneId);

    // After the animation frame fires, focus works again.
    fake.flushNextFrame();
    model.commands.panes.focus(DEFAULT_PANE_ID);
    expect(fake.layout.getState().layoutByWorkspace[ws.key].focusedPaneId).toBe(DEFAULT_PANE_ID);

    // Closing the right pane removes it from the tree.
    await model.commands.panes.close(rightPaneId);
    expect(fake.closePaneCalls).toEqual([{ workspaceKey: ws.key, paneId: rightPaneId }]);
    expect(
      collectAllPanes(fake.layout.getState().layoutByWorkspace[ws.key].root).map((p) => p.id),
    ).toEqual([DEFAULT_PANE_ID]);
  });

  it("isolates two workspace screen models so commands on A leave B untouched", async () => {
    const wsA = workspaceRef("srv-1", "wks-a");
    const wsB = workspaceRef("srv-1", "wks-b");
    const sharedLayout = createTestLayoutStore();
    const fakeA = createFakeWorkspaceHost(sharedLayout);
    const fakeB = createFakeWorkspaceHost(sharedLayout);
    const modelA = createWorkspaceScreenModel(wsA, fakeA.host);
    const modelB = createWorkspaceScreenModel(wsB, fakeB.host);

    const a1 = modelA.commands.tabs.open({ kind: "file", path: "shared.ts" })!;
    const a2 = modelA.commands.tabs.open({ kind: "file", path: "only-a.ts" })!;
    const b1 = modelB.commands.tabs.open({ kind: "file", path: "shared.ts" })!;
    const b2 = modelB.commands.tabs.open({ kind: "file", path: "only-b.ts" })!;

    const bSnapshotBefore = structuredClone(sharedLayout.getState().layoutByWorkspace[wsB.key]);

    const aRight = modelA.commands.panes.split({
      tabId: a2,
      targetPaneId: DEFAULT_PANE_ID,
      position: "right",
    })!;
    modelA.commands.panes.focus(DEFAULT_PANE_ID);
    modelA.commands.panes.moveActiveTabAdjacent("right");
    await modelA.commands.tabs.close(a1);
    await modelA.commands.panes.close(aRight);
    modelA.dispose();

    // Workspace B is completely untouched and still accepts commands normally.
    expect(sharedLayout.getState().layoutByWorkspace[wsB.key]).toEqual(bSnapshotBefore);
    expect(fakeB.getUserActionCount()).toBe(0);
    modelB.commands.tabs.reorder(DEFAULT_PANE_ID, [b2, b1]);
    expect(
      findPaneById(sharedLayout.getState().layoutByWorkspace[wsB.key].root, DEFAULT_PANE_ID)
        ?.tabIds,
    ).toEqual([b2, b1]);
  });

  it("WorkspaceScreenModels reuses retained models and disposes evicted or cleared models", () => {
    const wsA = workspaceRef("srv-1", "wks-retain-a");
    const wsB = workspaceRef("srv-1", "wks-retain-b");
    const sharedLayout = createTestLayoutStore();
    const fakes = new Map<string, ReturnType<typeof createFakeWorkspaceHost>>();

    const models = createWorkspaceScreenModels((workspace) => {
      const fake = createFakeWorkspaceHost(sharedLayout);
      fakes.set(workspace.key, fake);
      return fake.host;
    });

    const firstA = models.get(wsA);
    expect(models.get(wsA)).toBe(firstA);

    // Queue a pending frame inside A so we can observe disposal cleanly.
    firstA.commands.tabs.open({ kind: "file", path: "a.ts" });
    firstA.commands.panes.splitEmpty({ targetPaneId: DEFAULT_PANE_ID, position: "right" });
    firstA.commands.panes.focus(DEFAULT_PANE_ID);
    expect(firstA.commands.panes.moveActiveTabAdjacent("right")).toBe(true);
    expect(fakes.get(wsA.key)?.getPendingFrameCount()).toBe(1);

    const firstB = models.get(wsB);
    expect(firstB.workspace).toBe(wsB);

    // Evict A while retaining B: A's pending frame is cancelled and a subsequent get creates a new model.
    models.retain(new Set([wsB.key]));
    expect(fakes.get(wsA.key)?.getCancelledFrameCount()).toBe(1);
    expect(fakes.get(wsA.key)?.getPendingFrameCount()).toBe(0);
    expect(models.get(wsB)).toBe(firstB);

    const recreatedA = models.get(wsA);
    expect(recreatedA).not.toBe(firstA);

    // disposeAll clears and disposes every model.
    models.disposeAll();
    expect(models.get(wsB)).not.toBe(firstB);
  });

  it("shares normalized pane-state derivation when moving active tab or bulk-closing around dangling or duplicate tab IDs", async () => {
    const ws = workspaceRef("srv-1", "wks-normalized");
    const fake = createFakeWorkspaceHost();
    const model = createWorkspaceScreenModel(ws, fake.host);

    const t1 = model.commands.tabs.open({ kind: "file", path: "first.ts" })!;
    const t2 = model.commands.tabs.open({ kind: "file", path: "second.ts" })!;
    const t3 = model.commands.tabs.open({ kind: "file", path: "third.ts" })!;
    const rightPaneId = model.commands.panes.splitEmpty({
      targetPaneId: DEFAULT_PANE_ID,
      position: "right",
    })!;
    model.commands.panes.focus(DEFAULT_PANE_ID);

    function overwriteLeftPane(tabIds: string[], focusedTabId: string) {
      const currentLayout = fake.layout.getState().layoutByWorkspace[ws.key];
      if (currentLayout.root.kind !== "group") {
        throw new Error("Expected split group root");
      }
      const group = currentLayout.root.group;
      const [leftChild, rightChild] = group.children;
      if (leftChild.kind !== "pane") {
        throw new Error("Expected left split child to be a pane");
      }
      fake.layout.setState((state) => ({
        ...state,
        layoutByWorkspace: {
          ...state.layoutByWorkspace,
          [ws.key]: {
            ...currentLayout,
            focusedPaneId: DEFAULT_PANE_ID,
            root: {
              kind: "group",
              group: {
                ...group,
                children: [
                  {
                    kind: "pane",
                    pane: {
                      ...leftChild.pane,
                      tabIds,
                      focusedTabId,
                    },
                  },
                  rightChild,
                ],
              },
            },
          },
        },
      }));
    }

    // closeToLeft skips dangling and duplicate tab IDs.
    overwriteLeftPane(["dangling-missing-id", t1, t2, t2, t3], "dangling-missing-id");
    await model.commands.tabs.closeToLeft(t2, DEFAULT_PANE_ID);
    expect(fake.bulkCloseCalls.at(-1)).toEqual({
      workspaceKey: ws.key,
      tabIds: [t1],
      scope: "left",
    });

    // moveActiveTabAdjacent resolves activeTabId through deriveWorkspacePaneState -> skips dangling focusedTabId and moves t2.
    const t4 = model.commands.tabs.open(
      { kind: "file", path: "fourth.ts" },
      { placement: { mode: "pane", paneId: DEFAULT_PANE_ID } },
    )!;
    overwriteLeftPane(["dangling-missing-id", t2, t2, t3, t4], "dangling-missing-id");
    expect(model.commands.panes.moveActiveTabAdjacent("right")).toBe(true);
    expect(
      findPaneById(fake.layout.getState().layoutByWorkspace[ws.key].root, rightPaneId)?.tabIds,
    ).toEqual([t2]);

    // closeToRight and closeOthers skip dangling and duplicate tab IDs.
    overwriteLeftPane(["dangling-missing-id", t3, t3, t4], t3);
    await model.commands.tabs.closeToRight(t3, DEFAULT_PANE_ID);
    expect(fake.bulkCloseCalls.at(-1)).toEqual({
      workspaceKey: ws.key,
      tabIds: [t4],
      scope: "right",
    });

    const bulkCountBeforeOthers = fake.bulkCloseCalls.length;
    await model.commands.tabs.closeOthers(t3, DEFAULT_PANE_ID);
    expect(fake.bulkCloseCalls.length).toBe(bulkCountBeforeOthers);
  });
});
