import { describe, expect, it, vi } from "vitest";
import {
  collectAllPanes,
  collectAllTabs,
  createWorkspaceLayoutStore,
  DEFAULT_PANE_ID,
  findPaneById,
  findPaneContainingTab,
} from "@/stores/workspace-layout-store";
import { createTestDiffFile, createTestDiffModelInput } from "@/git/diff-document/testing";
import { createPendingTerminalsRegistry, type BulkCloseScope } from "@/workspace-tabs/close";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import { workspaceRef } from "@/workspace/ref";
import {
  createWorkspaceScreenModel,
  createWorkspaceScreenModels,
  type WorkspaceHostPort,
  type WorkspaceCopyOutcome,
  type MountedTabSet,
  type WorkspaceScreenLive,
  type WorkspaceScript,
  type WorkspaceTerminalListTarget,
  type WorkspaceTerminalCreateResult,
  type ScriptObservation,
  type WorkspaceTerminalNotice,
  type TerminalCreateConditions,
  type TerminalCreationRequest,
  type WorkspaceScreenModel,
} from "@/workspace/screen-model";
import type { TerminalProfile } from "@getpaseo/protocol/messages";
import { DEFAULT_OPEN_IN_SIDE_PANE_PREFERENCES } from "@/hooks/use-settings/storage";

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

type ScriptRequest =
  | ({ kind: "start" } & Parameters<WorkspaceHostPort["scripts"]["start"]>[0])
  | ({ kind: "stop" } & Parameters<WorkspaceHostPort["scripts"]["stop"]>[0])
  | ({ kind: "openTunnel" } & Parameters<WorkspaceHostPort["scripts"]["openTunnel"]>[0])
  | ({ kind: "closeTunnel" } & Parameters<WorkspaceHostPort["scripts"]["closeTunnel"]>[0]);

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
  const copyOutcomes: WorkspaceCopyOutcome[] = [];
  const clipboardWrites: string[] = [];
  let clipboardFails = false;
  // Keyed `${serverId}/${agentId}` so a lookup on the wrong server finds nothing.
  const resumeSources = new Map<string, { provider: string; sessionId: string }>();
  let browserSupported = true;
  let nextBrowserNumber = 1;
  const browserCreations: Array<{ url?: string; sourceBrowserId?: string }> = [];
  const explorerCalls: Array<{
    kind: "toggle" | "view";
    isCompact: boolean;
    workspaceKey: string;
    view?: string;
  }> = [];
  // Each open-target request with the pane that was focused when the host received it.
  const openTargetCalls: Array<
    (
      | ({ kind: "preferred" } & Parameters<WorkspaceHostPort["openTarget"]["preferred"]>[0])
      | ({ kind: "beside" } & Parameters<WorkspaceHostPort["openTarget"]["beside"]>[0])
      | ({ kind: "preview" } & Parameters<WorkspaceHostPort["openTarget"]["preview"]>[0])
    ) & { focusedPaneId: string | null }
  > = [];
  // Terminal creates are held until the test settles them, in request order.
  let supportsClientTerminalId = false;
  const terminalCreates: Array<{
    serverId: string;
    workspaceId: string;
    directory: string;
    terminalId?: string;
    profile?: TerminalProfile;
  }> = [];
  const pendingTerminalCreates: Array<{
    resolve: (result: WorkspaceTerminalCreateResult) => void;
    reject: (error: Error) => void;
  }> = [];
  const cachedTerminals: Array<{
    serverId: string;
    workspaceId: string;
    directory: string;
    terminalId: string;
  }> = [];
  const terminalNotices: WorkspaceTerminalNotice[] = [];
  const killedTerminals: Array<{ serverId: string; terminalId: string }> = [];
  // Script requests are held until the test answers them, oldest first.
  const scriptRequests: ScriptRequest[] = [];
  const pendingScriptReplies: Array<{
    request: ScriptRequest;
    resolve: (value: { terminalId: string | null }) => void;
    reject: (error: Error) => void;
  }> = [];
  const refreshedTerminalLists: WorkspaceTerminalListTarget[] = [];
  const refreshWaiters: Array<() => void> = [];
  function waitForTerminalListRefresh(count: number): Promise<void> {
    if (refreshedTerminalLists.length >= count) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const check = () => {
        if (refreshedTerminalLists.length >= count) {
          resolve();
        } else {
          refreshWaiters.push(check);
        }
      };
      refreshWaiters.push(check);
    });
  }
  const scriptFailures: string[] = [];
  // Keyed `${workspaceId}/${kind}:${id}` so a lookup in the wrong workspace finds nothing.
  const tabTitles = new Map<string, string>();
  const renameRequests: Array<Parameters<WorkspaceHostPort["renames"]["rename"]>[0]> = [];
  let renameFailure: string | null = null;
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

  function holdScriptRequest(request: ScriptRequest): Promise<{ terminalId: string | null }> {
    scriptRequests.push(request);
    return new Promise((resolve, reject) =>
      pendingScriptReplies.push({ request, resolve, reject }),
    );
  }

  const pendingTerminals = createPendingTerminalsRegistry();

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
      bindPendingTerminals: pendingTerminals.register,
      async closeTab(workspaceKey, tabId) {
        const layoutState = layout.getState().layoutByWorkspace[workspaceKey];
        const tab = layoutState
          ? collectAllTabs(layoutState.root).find((candidate) => candidate.tabId === tabId)
          : undefined;
        if (
          tab?.target.kind === "terminal" &&
          pendingTerminals.has(workspaceKey, tab.target.terminalId)
        ) {
          layout.getState().closeTab(workspaceKey, tabId);
          pendingTerminals.cancel(workspaceKey, tab.target.terminalId);
          return true;
        }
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
    reportCopy: (outcome) => copyOutcomes.push(outcome),
    clipboard: {
      async copy(text) {
        if (clipboardFails) {
          throw new Error("clipboard unavailable");
        }
        clipboardWrites.push(text);
      },
    },
    agents: {
      resumeSource: (serverId, agentId) => resumeSources.get(`${serverId}/${agentId}`) ?? null,
    },
    terminals: {
      supportsClientId: () => supportsClientTerminalId,
      create(input) {
        terminalCreates.push(input);
        return new Promise((resolve, reject) => pendingTerminalCreates.push({ resolve, reject }));
      },
      cacheCreated({ terminal, ...target }) {
        cachedTerminals.push({ ...target, terminalId: terminal.id });
      },
      refreshTerminals: (target) => {
        refreshedTerminalLists.push(target);
        for (const notify of refreshWaiters.splice(0)) {
          notify();
        }
      },
      async kill(input) {
        killedTerminals.push(input);
      },
      notify: (notice) => terminalNotices.push(notice),
    },
    scripts: {
      start(input) {
        return holdScriptRequest({ kind: "start", ...input });
      },
      async stop(input) {
        await holdScriptRequest({ kind: "stop", ...input });
      },
      async openTunnel(input) {
        await holdScriptRequest({ kind: "openTunnel", ...input });
      },
      async closeTunnel(input) {
        await holdScriptRequest({ kind: "closeTunnel", ...input });
      },
      notifyFailure: (message) => scriptFailures.push(message),
    },
    renames: {
      currentTitle({ workspaceId, subject }) {
        const id = subject.kind === "terminal" ? subject.terminalId : subject.agentId;
        return tabTitles.get(`${workspaceId}/${subject.kind}:${id}`) ?? "";
      },
      async rename(input) {
        renameRequests.push(input);
        if (renameFailure) {
          throw new Error(renameFailure);
        }
      },
    },
    browsers: {
      isSupported: () => browserSupported,
      create(input) {
        browserCreations.push(input ?? {});
        return `browser-${nextBrowserNumber++}`;
      },
    },
    explorer: {
      toggle: (input) => explorerCalls.push({ kind: "toggle", ...input }),
      openView: (input) => explorerCalls.push({ kind: "view", ...input }),
    },
    openTarget: {
      preferred(input) {
        openTargetCalls.push({
          kind: "preferred",
          ...input,
          focusedPaneId:
            layout.getState().layoutByWorkspace[input.workspaceKey]?.focusedPaneId ?? null,
        });
        return null;
      },
      beside(input) {
        openTargetCalls.push({
          kind: "beside",
          ...input,
          focusedPaneId:
            layout.getState().layoutByWorkspace[input.workspaceKey]?.focusedPaneId ?? null,
        });
        return null;
      },
      preview(input) {
        openTargetCalls.push({
          kind: "preview",
          ...input,
          focusedPaneId:
            layout.getState().layoutByWorkspace[input.workspaceKey]?.focusedPaneId ?? null,
        });
        return null;
      },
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
    copyOutcomes,
    clipboardWrites,
    resumeSources,
    browserCreations,
    explorerCalls,
    openTargetCalls,
    terminalCreates,
    cachedTerminals,
    terminalNotices,
    killedTerminals,
    scriptRequests,
    refreshedTerminalLists,
    waitForTerminalListRefresh,
    scriptFailures,
    tabTitles,
    renameRequests,
    /** The daemon answers the oldest unanswered script request of `kind` and returns it. */
    answerScript(
      kind: ScriptRequest["kind"],
      outcome: { terminalId?: string | null } | { error: string } = {},
    ): ScriptRequest {
      const index = pendingScriptReplies.findIndex((reply) => reply.request.kind === kind);
      if (index === -1) {
        throw new Error(`no ${kind} request is waiting for the daemon`);
      }
      const [pending] = pendingScriptReplies.splice(index, 1);
      if ("error" in outcome) {
        pending.reject(new Error(outcome.error));
      } else {
        pending.resolve({ terminalId: outcome.terminalId ?? null });
      }
      return pending.request;
    },
    /** The daemon answers the oldest unanswered terminal create. */
    answerTerminalCreate(
      outcome:
        | { terminalId: string }
        | { error: string }
        | { kind: "inUse" }
        | { kind: "connectionLost" }
        | { kind: "empty" },
    ) {
      const pending = pendingTerminalCreates.shift();
      if (!pending) {
        throw new Error("no terminal create is waiting for the daemon");
      }
      if ("kind" in outcome) {
        pending.resolve(outcome);
      } else if ("error" in outcome) {
        pending.resolve({ kind: "failed", reason: outcome.error });
      } else {
        const { terminalId } = outcome;
        pending.resolve({
          kind: "created",
          terminal: { id: terminalId, name: terminalId, cwd: "/ignored" },
        });
      }
    },
    setSupportsClientTerminalId(value: boolean) {
      supportsClientTerminalId = value;
    },
    setRenameFailure(message: string | null) {
      renameFailure = message;
    },
    setClipboardFails(value: boolean) {
      clipboardFails = value;
    },
    setBrowserSupported(value: boolean) {
      browserSupported = value;
    },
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

function createBoundModel(
  workspaceId = "wks-1",
  layout = createTestLayoutStore(),
  liveOverrides: Partial<WorkspaceScreenLive> = {},
) {
  const ws = workspaceRef("srv-1", workspaceId);
  const fake = createFakeWorkspaceHost(layout);
  const model = createWorkspaceScreenModel(ws, fake.host);
  const live: WorkspaceScreenLive = {
    directory: "/repo/app",
    branchName: "feature/x",
    providers: undefined,
    openInSidePane: { ...DEFAULT_OPEN_IN_SIDE_PANE_PREFERENCES, chatFiles: true },
    ...liveOverrides,
  };
  const unbind = model.bindScreen(live);
  return { ws, fake, model, live, unbind };
}

/** The targets of one pane's tabs, in tab order. Empty when the workspace or pane does not exist. */
function paneTargets(
  fake: ReturnType<typeof createFakeWorkspaceHost>,
  workspaceKey: string,
  paneId = DEFAULT_PANE_ID,
) {
  const layout = fake.layout.getState().layoutByWorkspace[workspaceKey];
  const pane = layout && findPaneById(layout.root, paneId);
  if (!layout || !pane) {
    return [];
  }
  const tabs = collectAllTabs(layout.root);
  return pane.tabIds.map((tabId) => tabs.find((tab) => tab.tabId === tabId)!.target);
}

function pendingIds(model: WorkspaceScreenModel) {
  return model.pendingCreations.getSnapshot().pendingTerminalIds;
}

function pendingList(model: WorkspaceScreenModel) {
  return Array.from(pendingIds(model), (terminalId) => model.pendingCreations.get(terminalId)!);
}

function phases(model: WorkspaceScreenModel) {
  return pendingList(model).map((creation) => creation.phase);
}

/** Answers the requested terminal's create and waits for it to settle. Scripts may stay pending. */
async function answerTerminalCreate(
  model: WorkspaceScreenModel,
  fake: ReturnType<typeof createFakeWorkspaceHost>,
  outcome: { terminalId: string } | { error: string },
) {
  const settled = new Promise<void>((resolve) => {
    const unsubscribe = model.pendingCreations.subscribe(() => {
      if (!model.pendingCreations.getSnapshot().hasActivePendingTerminalCreate) {
        unsubscribe();
        resolve();
      }
    });
  });
  fake.answerTerminalCreate(outcome);
  await settled;
}

describe("WorkspaceScreenModel create commands", () => {
  it("opens a draft tab in the requested pane, not the focused one, and relinquishes the switch cover", () => {
    const { ws, fake, model, rightPaneId, paneOf } = createTwoPaneModel();

    model.commands.create.draft({ paneId: rightPaneId });

    const draft = collectAllTabs(fake.layout.getState().layoutByWorkspace[ws.key].root).find(
      (tab) => tab.target.kind === "draft",
    );
    expect(draft?.target).toEqual({ kind: "draft", draftId: expect.stringMatching(/\S/) });
    expect(paneOf(draft!.tabId)?.id).toBe(rightPaneId);
    expect(fake.getUserActionCount()).toBe(1);
  });

  it("creates browser tabs only where the host supports them", () => {
    const { ws, fake, model } = createBoundModel();

    fake.setBrowserSupported(false);
    model.commands.create.browser();
    model.commands.create.browserUrl("https://example.com");
    expect(fake.getUserActionCount()).toBe(0);
    expect(fake.browserCreations).toEqual([]);

    fake.setBrowserSupported(true);
    model.commands.create.browser();
    // Direct creation is the user action that relinquishes the cover; opening a URL is not.
    expect(fake.getUserActionCount()).toBe(1);
    model.commands.create.browserUrl("https://example.com", { sourceBrowserId: "browser-src" });

    expect(fake.getUserActionCount()).toBe(1);
    expect(fake.browserCreations).toEqual([
      {},
      { url: "https://example.com", sourceBrowserId: "browser-src" },
    ]);
    expect(paneTargets(fake, ws.key)).toEqual([
      { kind: "browser", browserId: "browser-1" },
      { kind: "browser", browserId: "browser-2" },
    ]);
  });

  it("opens a browser tab in the requested pane, not the focused one", () => {
    const { ws, fake, model, rightPaneId, paneOf } = createTwoPaneModel();

    model.commands.create.browser({ paneId: rightPaneId });

    const browser = collectAllTabs(fake.layout.getState().layoutByWorkspace[ws.key].root).find(
      (tab) => tab.target.kind === "browser",
    );
    expect(browser?.target).toEqual({ kind: "browser", browserId: "browser-1" });
    expect(paneOf(browser!.tabId)?.id).toBe(rightPaneId);
  });

  it("launches new-tab selections as targets, drafts, and browsers, or replaces a tab", () => {
    const { ws, fake, model } = createBoundModel();
    const replaceable = model.commands.tabs.open({ kind: "file", path: "old.ts" })!;

    model.commands.create.launch(
      { kind: "target", target: { kind: "file", path: "a.ts" } },
      { kind: "open" },
    );
    model.commands.create.launch({ kind: "agent" }, { kind: "open" });
    model.commands.create.launch({ kind: "browser" }, { kind: "replace", tabId: replaceable });

    expect(paneTargets(fake, ws.key)).toEqual([
      { kind: "browser", browserId: "browser-1" },
      { kind: "file", path: "a.ts" },
      { kind: "draft", draftId: expect.stringMatching(/\S/) },
    ]);
    // Launching is not a user action that relinquishes the cover today.
    expect(fake.getUserActionCount()).toBe(0);
  });

  it("launches no browser where the host does not support one", () => {
    const { ws, fake, model } = createBoundModel();
    const replaceable = model.commands.tabs.open({ kind: "file", path: "old.ts" })!;
    fake.setBrowserSupported(false);

    model.commands.create.launch({ kind: "browser" }, { kind: "open" });
    model.commands.create.launch({ kind: "browser" }, { kind: "replace", tabId: replaceable });

    expect(model.commands.create.isBrowserSupported()).toBe(false);
    expect(fake.browserCreations).toEqual([]);
    expect(paneTargets(fake, ws.key)).toEqual([{ kind: "file", path: "old.ts" }]);
  });
});

function createTwoPaneModel() {
  const bound = createBoundModel();
  const { ws, fake, model } = bound;
  const parentTabId = model.commands.tabs.open({ kind: "file", path: "parent.ts" })!;
  const rightTabId = model.commands.tabs.open({ kind: "file", path: "right.ts" })!;
  const rightPaneId = model.commands.panes.split({
    tabId: rightTabId,
    targetPaneId: DEFAULT_PANE_ID,
    position: "right",
  })!;
  model.commands.panes.focus(DEFAULT_PANE_ID);
  function layout() {
    return fake.layout.getState().layoutByWorkspace[ws.key];
  }
  function paneOf(tabId: string) {
    return findPaneContainingTab(layout().root, tabId);
  }
  return { ...bound, parentTabId, rightPaneId, layout, paneOf };
}

describe("WorkspaceScreenModel files commands", () => {
  it("opens a normalized file in the focused pane, under its parent tab, and reveals it", () => {
    const { fake, model, parentTabId, rightPaneId, layout, paneOf } = createTwoPaneModel();
    model.commands.panes.focus(rightPaneId);

    model.commands.files.open({ path: " src\\a.ts ", lineStart: 3 }, parentTabId);
    model.commands.files.open({ path: "   " });

    const openedTabId = fake.revealCalls.at(-1)!.tabId;
    expect(fake.revealCalls).toHaveLength(1);
    expect(collectAllTabs(layout().root).find((tab) => tab.tabId === openedTabId)?.target).toEqual({
      kind: "file",
      path: "src/a.ts",
      lineStart: 3,
    });
    expect(paneOf(openedTabId)?.id).toBe(rightPaneId);
    expect(layout().parentTabIdByTabId?.[openedTabId]).toBe(parentTabId);
  });

  it("opens preferred files with the bound side-pane preference and ignores empty paths", () => {
    const { ws, fake, model, live } = createBoundModel();

    model.commands.files.openPreferred({ location: { path: "a.ts" }, parentTabId: "tab-1" });
    model.commands.files.openPreferred({ location: { path: "" } });

    expect(fake.openTargetCalls).toEqual([
      {
        kind: "preferred",
        workspaceKey: ws.key,
        target: { kind: "file", path: "a.ts" },
        source: "chatFiles",
        preferences: live.openInSidePane,
        parentTabId: "tab-1",
        focusedPaneId: null,
      },
    ]);
  });

  it("focuses the requesting pane before a side or preferred open, and only when asked", () => {
    const { fake, model, rightPaneId, layout } = createTwoPaneModel();
    const location = { path: "a.ts" };

    model.commands.files.openFromPane({
      request: { location, disposition: "side" },
      paneId: rightPaneId,
      parentTabId: "tab-p",
      focusPaneBeforeOpen: true,
    });
    model.commands.panes.focus(DEFAULT_PANE_ID);
    model.commands.files.openFromPane({
      request: { location, disposition: "preferred" },
      paneId: rightPaneId,
      parentTabId: "tab-p",
      focusPaneBeforeOpen: true,
    });
    model.commands.panes.focus(DEFAULT_PANE_ID);
    model.commands.files.openFromPane({
      request: { location, disposition: "side" },
      paneId: rightPaneId,
      parentTabId: "tab-p",
    });

    expect(
      fake.openTargetCalls.map((call) => [call.kind, call.parentTabId, call.focusedPaneId]),
    ).toEqual([
      ["beside", "tab-p", rightPaneId],
      ["preferred", "tab-p", rightPaneId],
      ["beside", "tab-p", DEFAULT_PANE_ID],
    ]);
    expect(layout().focusedPaneId).toBe(DEFAULT_PANE_ID);
  });

  it("opens a main-disposition pane request as a child of the requesting tab", () => {
    const { fake, model, parentTabId, layout } = createTwoPaneModel();

    model.commands.files.openFromPane({
      request: { location: { path: "a.ts" }, disposition: "main" },
      parentTabId,
    });

    const openedTabId = fake.revealCalls.at(-1)!.tabId;
    expect(fake.openTargetCalls).toEqual([]);
    expect(layout().parentTabIdByTabId?.[openedTabId]).toBe(parentTabId);
  });
});

describe("WorkspaceScreenModel open target commands", () => {
  it("sends a preview back to the pane focused before the Explorer", () => {
    const { ws, fake, model, live, rightPaneId } = createTwoPaneModel();
    const explorerSidebarPaneId = fake.layout.getState().ensureExplorerSidebar(ws.key)!;
    const target = { kind: "file", path: "a.ts" } as const;

    model.commands.panes.focus(rightPaneId);
    model.commands.panes.focus(explorerSidebarPaneId);
    model.commands.tabs.openPreview(target, "explorerFiles");

    expect(fake.openTargetCalls).toEqual([
      expect.objectContaining({
        kind: "preview",
        workspaceKey: ws.key,
        target,
        source: "explorerFiles",
        preferences: live.openInSidePane,
        lastMainPaneId: rightPaneId,
        explorerSidebarPaneId,
      }),
    ]);
  });

  it("keeps the last main pane while the screen rebinds", () => {
    const { ws, fake, model, live, unbind, rightPaneId } = createTwoPaneModel();
    const explorerSidebarPaneId = fake.layout.getState().ensureExplorerSidebar(ws.key)!;
    model.commands.panes.focus(rightPaneId);
    model.commands.panes.focus(explorerSidebarPaneId);

    unbind();
    model.bindScreen({ ...live });
    model.commands.tabs.openPreview({ kind: "file", path: "a.ts" }, "explorerFiles");

    expect(fake.openTargetCalls).toEqual([
      expect.objectContaining({ lastMainPaneId: rightPaneId }),
    ]);
  });

  it("opens no preview before the screen binds", () => {
    const fake = createFakeWorkspaceHost();
    const model = createWorkspaceScreenModel(workspaceRef("srv-1", "wks-unbound"), fake.host);

    model.commands.tabs.openPreview({ kind: "file", path: "a.ts" }, "explorerFiles");

    expect(fake.openTargetCalls).toEqual([]);
  });

  it("opens to the side as a child of the requesting tab", () => {
    const { ws, fake, model } = createBoundModel();
    const target = { kind: "file", path: "a.ts" } as const;

    model.commands.tabs.openBeside(target, "tab-parent");

    expect(fake.openTargetCalls).toEqual([
      expect.objectContaining({
        kind: "beside",
        workspaceKey: ws.key,
        target,
        parentTabId: "tab-parent",
      }),
    ]);
  });
});

describe("WorkspaceScreenModel explorer commands", () => {
  it("passes the caller's layout fact and the model's workspace to the explorer", () => {
    const { ws, fake, model } = createBoundModel();

    model.commands.explorer.toggle({ isCompact: true });
    model.commands.explorer.openView("changes", { isCompact: false });

    expect(fake.explorerCalls).toEqual([
      { kind: "toggle", isCompact: true, workspaceKey: ws.key },
      { kind: "view", isCompact: false, workspaceKey: ws.key, view: "changes" },
    ]);
  });
});

describe("WorkspaceScreenModel copy commands", () => {
  it("reports a copied outcome for each id, path, and branch", async () => {
    const { fake, model } = createBoundModel();

    await model.commands.copy.agentId("agent-1");
    await model.commands.copy.terminalId("term-1");
    await model.commands.copy.workspacePath();
    await model.commands.copy.branchName();
    await model.commands.copy.agentId("");

    expect(fake.clipboardWrites).toEqual(["agent-1", "term-1", "/repo/app", "feature/x"]);
    expect(fake.copyOutcomes).toEqual([
      { kind: "copied", subject: "agentId" },
      { kind: "copied", subject: "terminalId" },
      { kind: "copied", subject: "workspacePath" },
      { kind: "copied", subject: "branchName" },
    ]);
  });

  it("reports an unavailable path or branch, including before the screen binds", async () => {
    const ws = workspaceRef("srv-1", "wks-unbound");
    const fake = createFakeWorkspaceHost();
    const model = createWorkspaceScreenModel(ws, fake.host);

    await model.commands.copy.workspacePath();
    const unbind = model.bindScreen({
      directory: "/repo",
      branchName: null,
      providers: undefined,
      openInSidePane: DEFAULT_OPEN_IN_SIDE_PANE_PREFERENCES,
    });
    await model.commands.copy.branchName();
    unbind();

    expect(fake.clipboardWrites).toEqual([]);
    expect(fake.copyOutcomes).toEqual([
      { kind: "unavailable", subject: "workspacePath" },
      { kind: "unavailable", subject: "branchName" },
    ]);
  });

  it("reports a failed outcome when the clipboard rejects", async () => {
    const { fake, model } = createBoundModel();
    fake.setClipboardFails(true);

    await model.commands.copy.agentId("agent-1");

    expect(fake.copyOutcomes).toEqual([{ kind: "failed" }]);
  });

  it("copies the resume command built from the bound provider config, or explains why it cannot", async () => {
    const { ws, fake, model } = createBoundModel("wks-1", createTestLayoutStore(), {
      providers: {
        "claude-work": { extends: "claude", env: { CLAUDE_CONFIG_DIR: "/work/claude" } },
      },
    });

    await model.commands.copy.resumeCommand("agent-missing");
    fake.resumeSources.set(`${ws.serverId}/agent-unknown-provider`, {
      provider: "no-such-provider",
      sessionId: "s-0",
    });
    await model.commands.copy.resumeCommand("agent-unknown-provider");
    // An agent known only to another server cannot be resumed from this workspace.
    fake.resumeSources.set("srv-other/agent-elsewhere", {
      provider: "claude",
      sessionId: "session-other",
    });
    await model.commands.copy.resumeCommand("agent-elsewhere");
    fake.resumeSources.set(`${ws.serverId}/agent-1`, {
      provider: "claude-work",
      sessionId: "session-42",
    });
    await model.commands.copy.resumeCommand("agent-1");

    expect(fake.clipboardWrites).toEqual([
      "CLAUDE_CONFIG_DIR=/work/claude claude --resume session-42",
    ]);
    expect(fake.copyOutcomes).toEqual([
      { kind: "unavailable", subject: "resumeSession" },
      { kind: "unavailable", subject: "resumeCommand" },
      { kind: "unavailable", subject: "resumeSession" },
      { kind: "copied", subject: "resumeCommand" },
    ]);
  });
});

describe("WorkspaceScreenModel screen binding", () => {
  it("keeps two models' bound screens and layouts isolated", async () => {
    // Production shares one layout store across every workspace model.
    const sharedLayout = createTestLayoutStore();
    const a = createBoundModel("wks-a", sharedLayout);
    const b = createBoundModel("wks-b", sharedLayout, { directory: "/repo/b" });

    a.model.commands.create.draft();
    await b.model.commands.copy.workspacePath();

    expect(paneTargets(a.fake, a.ws.key)).toEqual([
      { kind: "draft", draftId: expect.stringMatching(/\S/) },
    ]);
    expect(paneTargets(b.fake, b.ws.key)).toEqual([]);
    expect(b.fake.clipboardWrites).toEqual(["/repo/b"]);
    expect(a.fake.clipboardWrites).toEqual([]);
  });

  it("unbinding a stale screen leaves the newer binding in place, and dispose clears it", async () => {
    const { fake, model, live, unbind } = createBoundModel();
    const next: WorkspaceScreenLive = { ...live, directory: "/repo/next" };
    model.bindScreen(next);

    unbind();
    await model.commands.copy.workspacePath();
    expect(fake.clipboardWrites).toEqual(["/repo/next"]);

    model.dispose();
    await model.commands.copy.workspacePath();
    expect(fake.clipboardWrites).toEqual(["/repo/next"]);
  });
});

const READY_TO_CREATE: TerminalCreateConditions = {
  readyDirectory: "/repo/app",
  directoryUnavailable: false,
};
const NOT_READY: TerminalCreateConditions = { readyDirectory: null, directoryUnavailable: false };
const NO_DIRECTORY: TerminalCreateConditions = { readyDirectory: null, directoryUnavailable: true };

describe("WorkspaceScreenModel terminals", () => {
  function createTerminalModel(workspaceId = "wks-1", layout = createTestLayoutStore()) {
    const ws = workspaceRef("srv-1", workspaceId);
    const fake = createFakeWorkspaceHost(layout);
    const model = createWorkspaceScreenModel(ws, fake.host);
    /** The daemon answers the oldest create, and the model has finished with it. */
    const finish = (outcome: { terminalId: string } | { error: string }) =>
      answerTerminalCreate(model, fake, outcome);
    return { ws, fake, model, finish };
  }

  it("creates a terminal for the observed directory and opens it in the workspace", async () => {
    const { ws, fake, model, finish } = createTerminalModel();
    const profile: TerminalProfile = { id: "zsh", name: "zsh", command: "zsh", args: [] };
    model.pendingCreations.observe(READY_TO_CREATE);

    model.commands.create.terminal({ profile });

    // Direct creation is the user action that relinquishes the cover; launching is not.
    expect(fake.getUserActionCount()).toBe(1);
    expect(phases(model)).toEqual(["creating"]);
    expect(fake.terminalCreates).toEqual([
      { serverId: "srv-1", workspaceId: "wks-1", directory: "/repo/app", profile },
    ]);

    await finish({ terminalId: "term-1" });

    expect(fake.cachedTerminals).toEqual([
      { serverId: "srv-1", workspaceId: "wks-1", directory: "/repo/app", terminalId: "term-1" },
    ]);
    expect(phases(model)).toEqual([]);
    expect(paneTargets(fake, ws.key)).toEqual([{ kind: "terminal", terminalId: "term-1" }]);
  });

  it("replaces the launching tab when the terminal is launched from it", async () => {
    const { ws, fake, model, finish } = createTerminalModel();
    model.pendingCreations.observe(READY_TO_CREATE);
    const newTabId = model.commands.tabs.openNewTab()!;
    expect(fake.getUserActionCount()).toBe(1);

    model.commands.create.launch({ kind: "terminal" }, { kind: "replace", tabId: newTabId });
    await finish({ terminalId: "term-1" });

    expect(fake.getUserActionCount()).toBe(1);
    const launchingTab = collectAllTabs(fake.layout.getState().layoutByWorkspace[ws.key].root).find(
      (tab) => tab.tabId === newTabId,
    );
    expect(launchingTab?.target).toEqual({ kind: "terminal", terminalId: "term-1" });
  });

  it("ignores a request while another is queued or running", async () => {
    const { fake, model, finish } = createTerminalModel();

    model.commands.create.terminal();
    model.commands.create.terminal();
    expect(fake.terminalNotices).toEqual([]);

    model.pendingCreations.observe(READY_TO_CREATE);
    model.commands.create.terminal();
    expect(fake.terminalCreates).toHaveLength(1);

    await finish({ terminalId: "term-1" });
    model.commands.create.terminal();
    expect(fake.terminalCreates).toHaveLength(2);
  });

  it("queues while offline or unfocused and creates once the conditions allow it", async () => {
    const { ws, fake, model, finish } = createTerminalModel();
    model.commands.tabs.open({ kind: "file", path: "left.ts" });
    const rightTabId = model.commands.tabs.open({ kind: "file", path: "right.ts" })!;
    const rightPaneId = model.commands.panes.split({
      tabId: rightTabId,
      targetPaneId: DEFAULT_PANE_ID,
      position: "right",
    })!;
    model.pendingCreations.observe(NOT_READY);

    model.commands.create.terminal({ paneId: rightPaneId });
    // Focus moves while the request waits; the terminal still opens where it was asked to.
    model.commands.panes.focus(DEFAULT_PANE_ID);

    expect(phases(model)).toEqual(["waiting"]);
    expect(fake.terminalNotices).toEqual([]);

    model.pendingCreations.observe(NOT_READY);
    model.pendingCreations.observe(NOT_READY);
    expect(fake.terminalCreates).toEqual([]);

    model.pendingCreations.observe(READY_TO_CREATE);
    expect(phases(model)).toEqual(["creating"]);
    await finish({ terminalId: "term-1" });

    expect(fake.terminalCreates).toHaveLength(1);
    expect(paneTargets(fake, ws.key, rightPaneId)).toEqual([
      { kind: "file", path: "right.ts" },
      { kind: "terminal", terminalId: "term-1" },
    ]);
    expect(paneTargets(fake, ws.key)).toEqual([{ kind: "file", path: "left.ts" }]);
  });

  it("waits for an observer when nothing is observing yet", () => {
    const { fake, model } = createTerminalModel();

    model.commands.create.terminal();
    expect(fake.terminalCreates).toEqual([]);

    const stopObserving = model.pendingCreations.observe(NOT_READY);
    stopObserving();
    model.pendingCreations.observe(READY_TO_CREATE);

    expect(fake.terminalCreates).toHaveLength(1);
  });

  it("waits again once the observer that allowed creating stops observing", () => {
    const { fake, model } = createTerminalModel();
    const stopObserving = model.pendingCreations.observe(READY_TO_CREATE);

    stopObserving();
    model.commands.create.terminal();

    expect(phases(model)).toEqual(["waiting"]);
    expect(fake.terminalCreates).toEqual([]);
  });

  it("keeps creating for the newer observer when an older one stops observing", () => {
    const { fake, model } = createTerminalModel();
    const stopOlder = model.pendingCreations.observe(READY_TO_CREATE);
    model.pendingCreations.observe(READY_TO_CREATE);

    stopOlder();
    model.commands.create.terminal();

    expect(fake.terminalCreates).toHaveLength(1);
  });

  it("drops the queue and tells the user when the workspace has no directory", () => {
    const { fake, model } = createTerminalModel();
    model.pendingCreations.observe(NOT_READY);
    model.commands.create.terminal();

    model.pendingCreations.observe(NO_DIRECTORY);

    expect(phases(model)).toEqual([]);
    expect(fake.terminalNotices).toEqual([{ kind: "directoryUnavailable" }]);

    model.pendingCreations.observe(READY_TO_CREATE);
    expect(fake.terminalCreates).toEqual([]);
  });

  it("tells the user at once when a request can never run", () => {
    const { fake, model } = createTerminalModel();
    model.pendingCreations.observe(NO_DIRECTORY);

    model.commands.create.terminal();

    expect(phases(model)).toEqual([]);
    expect(fake.terminalNotices).toEqual([{ kind: "directoryUnavailable" }]);
  });

  it("creates in the directory the request started with, even when the screen moves on", async () => {
    const { ws, fake, model, finish } = createTerminalModel();
    model.pendingCreations.observe(READY_TO_CREATE);
    model.commands.create.terminal();

    model.pendingCreations.observe({ ...READY_TO_CREATE, readyDirectory: "/repo/moved" });
    await finish({ terminalId: "term-1" });

    expect(fake.terminalCreates.map((create) => create.directory)).toEqual(["/repo/app"]);
    expect(fake.cachedTerminals.map((cached) => cached.directory)).toEqual(["/repo/app"]);
    expect(paneTargets(fake, ws.key)).toEqual([{ kind: "terminal", terminalId: "term-1" }]);
  });

  it("tells the user why a create failed and accepts the next request", async () => {
    const { fake, model, finish } = createTerminalModel();
    model.pendingCreations.observe(READY_TO_CREATE);

    model.commands.create.terminal();
    await finish({ error: "spawn zsh ENOENT" });

    expect(fake.terminalNotices).toEqual([{ kind: "failed", reason: "spawn zsh ENOENT" }]);
    expect(fake.cachedTerminals).toEqual([]);
    expect(phases(model)).toEqual([]);

    model.commands.create.terminal();
    expect(fake.terminalCreates).toHaveLength(2);
  });

  it("tells subscribers when a create starts and ends", async () => {
    const { model, finish } = createTerminalModel();
    const active: boolean[] = [];
    const unsubscribe = model.pendingCreations.subscribe(() =>
      active.push(model.pendingCreations.getSnapshot().hasActivePendingTerminalCreate),
    );
    model.pendingCreations.observe(READY_TO_CREATE);

    model.commands.create.terminal();
    await finish({ terminalId: "term-1" });
    unsubscribe();
    model.commands.create.terminal();

    expect(active).toContain(true);
    expect(active.at(-1)).toBe(false);
  });

  it("drops a queued request on dispose and ignores later ones, but lets a running create finish", async () => {
    const queued = createTerminalModel("wks-queued");
    queued.model.pendingCreations.observe(NOT_READY);
    queued.model.commands.create.terminal();

    queued.model.dispose();
    queued.model.pendingCreations.observe(READY_TO_CREATE);
    queued.model.commands.create.terminal();

    expect(phases(queued.model)).toEqual([]);
    expect(queued.fake.terminalCreates).toEqual([]);

    const running = createTerminalModel("wks-running");
    running.model.pendingCreations.observe(READY_TO_CREATE);
    running.model.commands.create.terminal();
    running.model.dispose();
    await running.finish({ terminalId: "term-1" });

    expect(running.fake.cachedTerminals).toHaveLength(1);
    expect(paneTargets(running.fake, running.ws.key)).toEqual([
      { kind: "terminal", terminalId: "term-1" },
    ]);
  });

  it("keeps two workspaces' queues, terminals and layouts apart", async () => {
    // Production shares one layout store across every workspace model.
    const sharedLayout = createTestLayoutStore();
    const a = createTerminalModel("wks-a", sharedLayout);
    const b = createTerminalModel("wks-b", sharedLayout);
    a.model.pendingCreations.observe(READY_TO_CREATE);
    b.model.pendingCreations.observe({ ...READY_TO_CREATE, readyDirectory: "/repo/b" });

    a.model.commands.create.terminal();
    expect(phases(a.model)).toEqual(["creating"]);
    expect(phases(b.model)).toEqual([]);
    await a.finish({ terminalId: "term-a" });

    expect(a.fake.cachedTerminals).toEqual([
      { serverId: "srv-1", workspaceId: "wks-a", directory: "/repo/app", terminalId: "term-a" },
    ]);
    expect(b.fake.terminalCreates).toEqual([]);
    expect(b.fake.cachedTerminals).toEqual([]);
    expect(paneTargets(a.fake, a.ws.key)).toEqual([{ kind: "terminal", terminalId: "term-a" }]);
    expect(sharedLayout.getState().layoutByWorkspace[b.ws.key]).toBeUndefined();

    b.model.commands.create.terminal();
    expect(b.fake.terminalCreates).toEqual([
      { serverId: "srv-1", workspaceId: "wks-b", directory: "/repo/b" },
    ]);
  });
});

function scriptEntry(
  scriptName: string,
  overrides: Partial<WorkspaceScript> = {},
): WorkspaceScript {
  return {
    scriptName,
    type: "service",
    hostname: scriptName,
    port: 3000,
    localProxyUrl: null,
    publicProxyUrl: null,
    proxyUrl: null,
    tunnel: null,
    lifecycle: "running",
    health: null,
    exitCode: null,
    terminalId: `${scriptName}-terminal`,
    ...overrides,
  };
}

function observation(
  scripts: WorkspaceScript[],
  terminals: Partial<ScriptObservation["terminals"]> = {},
  clientGeneration?: number,
): ScriptObservation {
  return {
    scripts,
    ...(clientGeneration !== undefined ? { clientGeneration } : {}),
    terminals: { directory: "/repo", liveIds: [], listedAt: 1, ...terminals },
  };
}

describe("WorkspaceScreenModel scripts", () => {
  function createScriptModel(workspaceId = "wks-1", layout = createTestLayoutStore()) {
    const ws = workspaceRef("srv-1", workspaceId);
    const fake = createFakeWorkspaceHost(layout);
    const model = createWorkspaceScreenModel(ws, fake.host);
    /** The daemon answers the oldest request of `kind`, and the model has finished with it. */
    async function answer(...args: Parameters<typeof fake.answerScript>) {
      let isFinished: () => boolean = () => false;
      const finished = new Promise<void>((resolve) => {
        const unsubscribe = model.scripts.subscribe(() => {
          if (isFinished()) {
            unsubscribe();
            resolve();
          }
        });
      });
      const request = fake.answerScript(...args);
      isFinished = () => {
        const state = model.scripts.getSnapshot();
        switch (request.kind) {
          case "start":
            return !state.isStarting;
          case "stop":
            return !state.isStopping;
          case "openTunnel":
            return !state.openingTunnels.has(request.scriptName);
          case "closeTunnel":
            return !state.closingTunnels.has(request.scriptName);
        }
      };
      await finished;
    }
    return { ws, fake, model, answer };
  }

  it("starts a script, reveals its terminal and keeps it known until the list shows it", async () => {
    const { ws, fake, model, answer } = createScriptModel();
    model.scripts.observe(observation([scriptEntry("dev", { lifecycle: "stopped" })]));

    model.scripts.start("dev");

    expect(model.scripts.getSnapshot().isStarting).toBe(true);
    expect(fake.scriptRequests).toEqual([
      { kind: "start", serverId: "srv-1", workspaceId: "wks-1", scriptName: "dev" },
    ]);

    await answer("start", { terminalId: "term-dev" });

    expect(model.scripts.getSnapshot().isStarting).toBe(false);
    expect(pendingIds(model)).toEqual(new Set(["term-dev"]));
    expect(paneTargets(fake, ws.key)).toEqual([{ kind: "terminal", terminalId: "term-dev" }]);
    expect(fake.refreshedTerminalLists).toEqual([
      { serverId: "srv-1", workspaceId: "wks-1", directory: "/repo" },
    ]);

    model.scripts.observe(observation([], { liveIds: [], listedAt: 1 }));
    expect(pendingIds(model)).toEqual(new Set(["term-dev"]));

    model.scripts.observe(observation([], { liveIds: ["term-dev"], listedAt: 1 }));
    expect(pendingIds(model)).toEqual(new Set());
  });

  it("forgets a started terminal once a fresher list arrives without it", async () => {
    const { model, answer } = createScriptModel();
    model.scripts.observe(observation([], { listedAt: 5 }));
    model.scripts.start("dev");
    await answer("start", { terminalId: "term-dev" });

    model.scripts.observe(observation([], { listedAt: 5 }));
    expect(pendingIds(model)).toEqual(new Set(["term-dev"]));

    model.scripts.observe(observation([], { listedAt: 6 }));
    expect(pendingIds(model)).toEqual(new Set());
  });

  it("shows a script terminal in the focused pane, the same way a start does", async () => {
    const { ws, fake, model, answer } = createScriptModel();

    model.scripts.viewTerminal("term-view");
    model.scripts.start("dev");
    await answer("start", { terminalId: "term-dev" });

    expect(paneTargets(fake, ws.key)).toEqual([
      { kind: "terminal", terminalId: "term-view" },
      { kind: "terminal", terminalId: "term-dev" },
    ]);
  });

  it("tells the user a start failed and opens no tab", async () => {
    const { ws, fake, model, answer } = createScriptModel();
    model.scripts.observe(observation([]));

    model.scripts.start("dev");
    await answer("start", { error: "port 3000 is busy" });

    expect(fake.scriptFailures).toEqual(["port 3000 is busy"]);
    expect(model.scripts.getSnapshot().isStarting).toBe(false);
    expect(fake.layout.getState().layoutByWorkspace[ws.key]).toBeUndefined();
  });

  it("stops the script through the terminal of the script it was given", async () => {
    const { fake, model, answer } = createScriptModel();

    model.scripts.stop({ scriptName: "dev", terminalId: "term-dev" });

    expect(model.scripts.getSnapshot().isStopping).toBe(true);
    expect(fake.scriptRequests).toEqual([
      { kind: "stop", serverId: "srv-1", scriptName: "dev", terminalId: "term-dev" },
    ]);
    await answer("stop");
    expect(model.scripts.getSnapshot().isStopping).toBe(false);

    model.scripts.stop({ scriptName: "dev", terminalId: "term-dev" });
    await answer("stop", { error: "Could not stop dev" });
    expect(fake.scriptFailures).toEqual(["Could not stop dev"]);
  });

  it("restarts by stopping, waiting for the stopped report, then starting", async () => {
    const { fake, model, answer } = createScriptModel();
    const running = scriptEntry("dev");
    model.scripts.observe(observation([running]));

    model.scripts.restart(running);
    expect(model.scripts.getSnapshot().restarting).toEqual(new Set(["dev"]));
    await answer("stop");

    // Stop answered, but the daemon has not reported the script stopped.
    model.scripts.observe(observation([running]));
    expect(fake.scriptRequests.map((request) => request.kind)).toEqual(["stop"]);

    model.scripts.observe(observation([scriptEntry("dev", { lifecycle: "stopped" })]));
    expect(model.scripts.getSnapshot().restarting).toEqual(new Set());
    expect(fake.scriptRequests).toEqual([
      { kind: "stop", serverId: "srv-1", scriptName: "dev", terminalId: "dev-terminal" },
      { kind: "start", serverId: "srv-1", workspaceId: "wks-1", scriptName: "dev" },
    ]);

    // The restart is consumed: the next stopped report does not start it again.
    model.scripts.observe(observation([scriptEntry("dev", { lifecycle: "stopped" })]));
    expect(fake.scriptRequests).toHaveLength(2);
  });

  it("gives up a restart whose stop failed", async () => {
    const { fake, model, answer } = createScriptModel();
    const running = scriptEntry("dev");
    model.scripts.observe(observation([running]));

    model.scripts.restart(running);
    await answer("stop", { error: "Could not stop dev" });

    expect(model.scripts.getSnapshot().restarting).toEqual(new Set());
    model.scripts.observe(observation([scriptEntry("dev", { lifecycle: "stopped" })]));
    expect(fake.scriptRequests.map((request) => request.kind)).toEqual(["stop"]);
    expect(fake.scriptFailures).toEqual(["Could not stop dev"]);
  });

  it("expires a pending restart at ten seconds even while stop is still pending and ignores delayed stopped updates", async () => {
    vi.useFakeTimers();
    try {
      const { fake, model, answer } = createScriptModel();
      const running = scriptEntry("dev");
      model.scripts.observe(observation([running], {}, 1));
      model.scripts.restart(running);
      expect(model.scripts.getSnapshot().restarting).toEqual(new Set(["dev"]));

      // Stop RPC has not replied yet when the ten-second window elapses.
      vi.advanceTimersByTime(10_000);
      expect(model.scripts.getSnapshot().restarting).toEqual(new Set());

      model.scripts.observe(observation([scriptEntry("dev", { lifecycle: "stopped" })], {}, 1));
      expect(fake.scriptRequests.map((request) => request.kind)).toEqual(["stop"]);

      // Resolving the delayed stop later must not re-arm or auto-start.
      await answer("stop");
      model.scripts.observe(observation([scriptEntry("dev", { lifecycle: "stopped" })], {}, 1));
      expect(fake.scriptRequests.map((request) => request.kind)).toEqual(["stop"]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops an expired pending restart on observe even if its timer was delayed past the deadline", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    try {
      const { fake, model, answer } = createScriptModel();
      const running = scriptEntry("dev");
      model.scripts.observe(observation([running], {}, 1));
      model.scripts.restart(running);
      await answer("stop");
      expect(model.scripts.getSnapshot().restarting).toEqual(new Set(["dev"]));

      // Simulate a suspended client waking past the deadline before setTimeout runs.
      now.mockReturnValue(11_001);
      model.scripts.observe(observation([scriptEntry("dev", { lifecycle: "stopped" })], {}, 1));
      expect(model.scripts.getSnapshot().restarting).toEqual(new Set());
      expect(fake.scriptRequests.map((request) => request.kind)).toEqual(["stop"]);
      model.dispose();
    } finally {
      now.mockRestore();
    }
  });

  it("clears pending restarts when the daemon client is replaced while the workspace stays mounted", async () => {
    vi.useFakeTimers();
    try {
      const { fake, model, answer } = createScriptModel();
      const running = scriptEntry("dev");
      model.scripts.observe(observation([running], {}, 1));
      model.scripts.restart(running);
      await answer("stop");
      expect(model.scripts.getSnapshot().restarting).toEqual(new Set(["dev"]));
      expect(vi.getTimerCount()).toBe(1);

      // Replacement client reports the script stopped on clientGeneration 2.
      model.scripts.observe(observation([scriptEntry("dev", { lifecycle: "stopped" })], {}, 2));
      expect(model.scripts.getSnapshot().restarting).toEqual(new Set());
      expect(fake.scriptRequests.map((request) => request.kind)).toEqual(["stop"]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a pending restart and its timer on manual stop or start", async () => {
    vi.useFakeTimers();
    try {
      const { fake, model, answer } = createScriptModel();
      const running = scriptEntry("dev");
      model.scripts.observe(observation([running]));
      model.scripts.restart(running);
      await answer("stop");
      expect(model.scripts.getSnapshot().restarting).toEqual(new Set(["dev"]));
      expect(vi.getTimerCount()).toBe(1);

      model.scripts.stop(running);
      expect(model.scripts.getSnapshot().restarting).toEqual(new Set());
      expect(vi.getTimerCount()).toBe(0);
      await answer("stop");

      model.scripts.observe(observation([scriptEntry("dev", { lifecycle: "stopped" })]));
      expect(fake.scriptRequests.map((request) => request.kind)).toEqual(["stop", "stop"]);

      // A fresh sequential restart after manual stop still works cleanly.
      model.scripts.restart(running);
      await answer("stop");
      model.scripts.observe(observation([scriptEntry("dev", { lifecycle: "stopped" })]));
      expect(fake.scriptRequests.map((request) => request.kind)).toEqual([
        "stop",
        "stop",
        "stop",
        "start",
      ]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the latest restart active if an earlier stop fails or resolves late", async () => {
    vi.useFakeTimers();
    try {
      const { fake, model, answer } = createScriptModel();
      const running = scriptEntry("dev");
      model.scripts.observe(observation([running]));

      model.scripts.restart(running);
      model.scripts.restart(running);
      // Answer the first in-flight stop while the second is still pending, then flush its handler.
      fake.answerScript("stop", { error: "stale stop failed" });
      await new Promise<void>((resolve) => {
        const unsubscribe = model.scripts.subscribe(() => {
          if (fake.scriptFailures.includes("stale stop failed")) {
            unsubscribe();
            resolve();
          }
        });
      });
      expect(model.scripts.getSnapshot().restarting).toEqual(new Set(["dev"]));

      await answer("stop");
      model.scripts.observe(observation([scriptEntry("dev", { lifecycle: "stopped" })]));
      expect(fake.scriptRequests.map((request) => request.kind)).toEqual(["stop", "stop", "start"]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears pending restart timers on dispose", async () => {
    vi.useFakeTimers();
    try {
      const { model, answer } = createScriptModel();
      const running = scriptEntry("dev");
      model.scripts.observe(observation([running]));
      model.scripts.restart(running);
      await answer("stop");
      expect(vi.getTimerCount()).toBe(1);

      model.dispose();
      expect(model.scripts.getSnapshot().restarting).toEqual(new Set());
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for a screen to observe before it advances a restart", async () => {
    const { fake, model, answer } = createScriptModel();
    const stopped = scriptEntry("dev", { lifecycle: "stopped" });
    const release = model.scripts.observe(observation([scriptEntry("dev")]));

    model.scripts.restart(scriptEntry("dev"));
    await answer("stop");
    release();
    expect(fake.scriptRequests.map((request) => request.kind)).toEqual(["stop"]);

    model.scripts.observe(observation([stopped]));
    expect(fake.scriptRequests.map((request) => request.kind)).toEqual(["stop", "start"]);
  });

  it("releases only the observer it was handed", async () => {
    const { model, answer } = createScriptModel();
    const first = model.scripts.observe(observation([]));
    const second = model.scripts.observe(observation([]));

    // The first screen's cleanup runs after the second screen observed. It must not unobserve it.
    first();
    model.scripts.start("dev");
    await answer("start", { terminalId: "term-dev" });
    expect(pendingIds(model)).toEqual(new Set(["term-dev"]));

    // With no observer, a started terminal has no list to wait for.
    second();
    model.scripts.start("web");
    await answer("start", { terminalId: "term-web" });
    expect(pendingIds(model)).toEqual(new Set(["term-dev"]));
  });

  it("tracks a tunnel being opened, its failure and the error clearing", async () => {
    const { fake, model, answer } = createScriptModel();
    const dev = scriptEntry("dev");
    model.scripts.observe(observation([dev]));

    model.scripts.openTunnel(dev, "cloudflare");

    expect(model.scripts.getSnapshot().openingTunnels).toEqual(new Set(["dev"]));
    expect(fake.scriptRequests).toEqual([
      {
        kind: "openTunnel",
        serverId: "srv-1",
        workspaceId: "wks-1",
        scriptName: "dev",
        providerId: "cloudflare",
      },
    ]);
    await answer("openTunnel", { error: "cloudflared binary missing" });

    expect(model.scripts.getSnapshot()).toMatchObject({
      openingTunnels: new Set(),
      tunnelErrors: { dev: "cloudflared binary missing" },
    });
    expect(fake.scriptFailures).toEqual(["cloudflared binary missing"]);

    // Still running without a ready tunnel: the error stays.
    model.scripts.observe(observation([dev]));
    expect(model.scripts.getSnapshot().tunnelErrors).toEqual({ dev: "cloudflared binary missing" });

    // A new attempt starts clean.
    model.scripts.openTunnel(dev, "cloudflare");
    expect(model.scripts.getSnapshot().tunnelErrors).toEqual({});
    await answer("openTunnel");

    model.scripts.openTunnel(dev, "cloudflare");
    await answer("openTunnel", { error: "again" });
    model.scripts.observe(observation([scriptEntry("dev", { lifecycle: "stopped" })]));
    expect(model.scripts.getSnapshot().tunnelErrors).toEqual({});
  });

  it("clears a tunnel error once the tunnel is ready", async () => {
    const { model, answer } = createScriptModel();
    const dev = scriptEntry("dev");
    model.scripts.observe(observation([dev]));
    model.scripts.openTunnel(dev, "cloudflare");
    await answer("openTunnel", { error: "tunnel dropped" });

    const ready = scriptEntry("dev", {
      tunnel: {
        exposureId: "service:wks-1:dev",
        providerId: "cloudflare",
        state: "ready",
        url: "https://dev.example.com",
        stability: "ephemeral",
        detail: null,
        error: null,
      },
    });
    model.scripts.observe(observation([ready]));

    expect(model.scripts.getSnapshot().tunnelErrors).toEqual({});
  });

  it("tracks a tunnel being closed and its failure", async () => {
    const { fake, model, answer } = createScriptModel();

    model.scripts.closeTunnel(scriptEntry("dev"));

    expect(model.scripts.getSnapshot().closingTunnels).toEqual(new Set(["dev"]));
    expect(fake.scriptRequests).toEqual([
      { kind: "closeTunnel", serverId: "srv-1", workspaceId: "wks-1", scriptName: "dev" },
    ]);
    await answer("closeTunnel", { error: "Could not stop the tunnel" });

    expect(model.scripts.getSnapshot()).toMatchObject({
      closingTunnels: new Set(),
      tunnelErrors: { dev: "Could not stop the tunnel" },
    });
  });

  it("publishes snapshots that later changes do not touch", async () => {
    const { model, answer } = createScriptModel();
    let notified = 0;
    const unsubscribe = model.scripts.subscribe(() => {
      notified += 1;
    });
    const initial = model.scripts.getSnapshot();
    expect(model.scripts.getSnapshot()).toBe(initial);

    model.scripts.openTunnel(scriptEntry("dev"), "cloudflare");
    const opening = model.scripts.getSnapshot();
    await answer("openTunnel", { error: "failed" });

    expect(notified).toBeGreaterThan(0);
    expect(initial.openingTunnels).toEqual(new Set());
    expect(opening.openingTunnels).toEqual(new Set(["dev"]));
    expect(opening.tunnelErrors).toEqual({});
    unsubscribe();
    const before = notified;
    model.scripts.closeTunnel(scriptEntry("dev"));
    expect(notified).toBe(before);
  });

  it("drops pending restarts on dispose, ignores later operations, and lets sent requests finish", async () => {
    const { ws, fake, model, answer } = createScriptModel();
    model.scripts.observe(observation([scriptEntry("dev", { lifecycle: "stopped" })]));
    model.scripts.start("web");
    model.scripts.restart(scriptEntry("dev"));

    model.dispose();
    expect(model.scripts.getSnapshot().restarting).toEqual(new Set());

    model.scripts.observe(observation([scriptEntry("dev", { lifecycle: "stopped" })]));
    model.scripts.start("api");
    model.scripts.stop(scriptEntry("api"));
    model.scripts.restart(scriptEntry("api"));
    model.scripts.openTunnel(scriptEntry("api"), "cloudflare");
    model.scripts.closeTunnel(scriptEntry("api"));
    expect(fake.scriptRequests.map((request) => request.kind)).toEqual(["start", "stop"]);

    // The start that was already sent still reveals its terminal.
    await answer("start", { terminalId: "term-web" });
    expect(paneTargets(fake, ws.key)).toEqual([{ kind: "terminal", terminalId: "term-web" }]);
  });

  it("keeps two workspaces' restarts, tunnel spinners and tunnel errors apart", async () => {
    // Production shares one layout store across every workspace model.
    const sharedLayout = createTestLayoutStore();
    const a = createScriptModel("wks-a", sharedLayout);
    const b = createScriptModel("wks-b", sharedLayout);
    const dev = scriptEntry("dev");
    const stoppedDev = scriptEntry("dev", { lifecycle: "stopped" });
    a.model.scripts.observe(observation([dev]));
    b.model.scripts.observe(observation([dev]));

    a.model.scripts.restart(dev);
    a.model.scripts.openTunnel(dev, "cloudflare");
    await a.answer("stop");

    expect(b.model.scripts.getSnapshot()).toEqual(INITIAL_SCRIPT_STATE_SHAPE);
    b.model.scripts.observe(observation([stoppedDev]));
    expect(b.fake.scriptRequests).toEqual([]);

    a.model.scripts.observe(observation([stoppedDev]));
    expect(a.fake.scriptRequests.at(-1)).toEqual({
      kind: "start",
      serverId: "srv-1",
      workspaceId: "wks-a",
      scriptName: "dev",
    });

    await a.answer("openTunnel", { error: "cloudflared binary missing" });
    expect(a.model.scripts.getSnapshot().tunnelErrors).toEqual({
      dev: "cloudflared binary missing",
    });
    expect(b.model.scripts.getSnapshot().tunnelErrors).toEqual({});
    expect(b.model.scripts.getSnapshot().openingTunnels).toEqual(new Set());
    expect(b.fake.scriptFailures).toEqual([]);
  });
});

describe("WorkspaceScreenModel dialogs", () => {
  const terminalTab = (terminalId: string) => ({
    target: { kind: "terminal" as const, terminalId },
  });
  const agentTab = (agentId: string) => ({ target: { kind: "agent" as const, agentId } });

  it("opens and closes the import sheet, telling subscribers once per change", () => {
    const { model } = createBoundModel();
    const seen: boolean[] = [];
    model.dialogs.subscribe(() => seen.push(model.dialogs.getSnapshot().isImportSheetOpen));

    model.dialogs.openImportSheet();
    model.dialogs.openImportSheet();
    model.dialogs.closeImportSheet();
    model.dialogs.closeImportSheet();

    expect(seen).toEqual([true, false]);
  });

  it("opens the rename dialog on the tab's current title and submits the trimmed title", async () => {
    const { ws, fake, model } = createBoundModel("wks-1", undefined, { directory: "/repo/app" });
    fake.tabTitles.set("wks-1/terminal:term-1", "dev server");

    model.dialogs.openRenameTab(terminalTab("term-1"));

    expect(model.dialogs.getSnapshot().renamingTab).toEqual({
      kind: "terminal",
      id: "term-1",
      currentTitle: "dev server",
    });
    await model.dialogs.submitRenameTab("  server  ");
    expect(fake.renameRequests).toEqual([
      {
        serverId: ws.serverId,
        workspaceId: "wks-1",
        directory: "/repo/app",
        subject: { kind: "terminal", terminalId: "term-1" },
        title: "server",
      },
    ]);
  });

  it("renames an agent tab", async () => {
    const { fake, model } = createBoundModel();
    fake.tabTitles.set("wks-1/agent:agent-1", "Fix the bug");

    model.dialogs.openRenameTab(agentTab("agent-1"));
    expect(model.dialogs.getSnapshot().renamingTab).toEqual({
      kind: "agent",
      id: "agent-1",
      currentTitle: "Fix the bug",
    });
    await model.dialogs.submitRenameTab("Fix the other bug");

    expect(fake.renameRequests).toEqual([
      expect.objectContaining({
        subject: { kind: "agent", agentId: "agent-1" },
        title: "Fix the other bug",
      }),
    ]);
  });

  it("leaves tabs that cannot be renamed alone", async () => {
    const { fake, model } = createBoundModel();
    const listener = vi.fn();
    model.dialogs.subscribe(listener);

    model.dialogs.openRenameTab({ target: { kind: "draft", draftId: "draft-1" } });
    await model.dialogs.submitRenameTab("anything");

    expect(model.dialogs.getSnapshot().renamingTab).toBeNull();
    expect(fake.renameRequests).toEqual([]);
    expect(listener).not.toHaveBeenCalled();
  });

  it("submits nothing once the rename dialog was cancelled", async () => {
    const { fake, model } = createBoundModel();
    model.dialogs.openRenameTab(agentTab("agent-1"));

    model.dialogs.closeRenameTab();
    await model.dialogs.submitRenameTab("late");

    expect(model.dialogs.getSnapshot().renamingTab).toBeNull();
    expect(fake.renameRequests).toEqual([]);
  });

  it("rejects with the host's reason and keeps the dialog open", async () => {
    const { fake, model } = createBoundModel();
    fake.setRenameFailure("Host is disconnected");
    model.dialogs.openRenameTab(terminalTab("term-1"));

    await expect(model.dialogs.submitRenameTab("next")).rejects.toThrow("Host is disconnected");

    expect(model.dialogs.getSnapshot().renamingTab).toMatchObject({ id: "term-1" });
  });

  it("submits to the directory the dialog opened with, even after the screen rebinds", async () => {
    const { fake, model, live } = createBoundModel("wks-1", undefined, { directory: "/repo/old" });
    model.dialogs.openRenameTab(terminalTab("term-1"));

    model.bindScreen({ ...live, directory: "/repo/new" });
    await model.dialogs.submitRenameTab("next");

    expect(fake.renameRequests[0]?.directory).toBe("/repo/old");
  });

  it("looks up no directory when no screen is bound", async () => {
    const ws = workspaceRef("srv-1", "wks-1");
    const fake = createFakeWorkspaceHost();
    const model = createWorkspaceScreenModel(ws, fake.host);

    model.dialogs.openRenameTab(terminalTab("term-1"));
    await model.dialogs.submitRenameTab("next");

    expect(fake.renameRequests[0]?.directory).toBeNull();
  });

  it("replaces snapshots instead of changing them", () => {
    const { model } = createBoundModel();
    const initial = model.dialogs.getSnapshot();

    model.dialogs.openImportSheet();
    const opened = model.dialogs.getSnapshot();
    model.dialogs.openImportSheet();

    expect(initial.isImportSheetOpen).toBe(false);
    expect(opened).not.toBe(initial);
    expect(model.dialogs.getSnapshot()).toBe(opened);
  });

  it("closes every dialog on dispose and ignores later opens", async () => {
    const { fake, model } = createBoundModel();
    const listener = vi.fn();
    model.dialogs.openImportSheet();
    model.dialogs.openRenameTab(agentTab("agent-1"));
    model.dialogs.subscribe(listener);

    model.dispose();

    expect(model.dialogs.getSnapshot()).toEqual({
      isImportSheetOpen: false,
      renamingTab: null,
      movingAgentId: null,
    });
    expect(listener).toHaveBeenCalledTimes(1);
    model.dialogs.openImportSheet();
    model.dialogs.openRenameTab(agentTab("agent-1"));
    await model.dialogs.submitRenameTab("late");
    expect(model.dialogs.getSnapshot()).toEqual({
      isImportSheetOpen: false,
      renamingTab: null,
      movingAgentId: null,
    });
    expect(fake.renameRequests).toEqual([]);
  });

  it("keeps two workspaces' dialogs and rename targets apart", async () => {
    const sharedLayout = createTestLayoutStore();
    const a = createBoundModel("wks-a", sharedLayout, { directory: "/repo/a" });
    const b = createBoundModel("wks-b", sharedLayout, { directory: "/repo/b" });
    a.fake.tabTitles.set("wks-a/terminal:term-1", "a's terminal");
    b.fake.tabTitles.set("wks-b/terminal:term-1", "b's terminal");

    a.model.dialogs.openImportSheet();
    a.model.dialogs.openRenameTab(terminalTab("term-1"));

    expect(b.model.dialogs.getSnapshot()).toEqual({
      isImportSheetOpen: false,
      renamingTab: null,
      movingAgentId: null,
    });
    b.model.dialogs.openRenameTab(terminalTab("term-1"));
    expect(b.model.dialogs.getSnapshot().renamingTab?.currentTitle).toBe("b's terminal");

    a.model.dispose();
    await b.model.dialogs.submitRenameTab("renamed");

    expect(a.fake.renameRequests).toEqual([]);
    expect(b.fake.renameRequests).toEqual([
      expect.objectContaining({
        workspaceId: "wks-b",
        directory: "/repo/b",
        subject: { kind: "terminal", terminalId: "term-1" },
        title: "renamed",
      }),
    ]);
    expect(b.model.dialogs.getSnapshot().renamingTab?.currentTitle).toBe("b's terminal");
  });
});

describe("WorkspaceScreenModel mounted tabs", () => {
  const NONE: ReadonlySet<string> = new Set();

  function openSet(workspaceId = "wks-1") {
    return createBoundModel(workspaceId).model.mountedTabs.open();
  }

  function input(
    tabIds: readonly string[],
    activeTabId: string | null,
    { cap = 3, retainedTabIds = NONE } = {},
  ) {
    return { tabIds, activeTabId, retainedTabIds, cap };
  }

  /** One render that reaches the screen. */
  function show(set: MountedTabSet, ...args: Parameters<typeof input>) {
    const shown = input(...args);
    const mounted = set.select(shown);
    set.commit(shown);
    return mounted;
  }

  it("selects a newly active tab at once, and only a committed selection counts", () => {
    const set = openSet();
    const tabs = ["a", "b", "c"];
    expect(show(set, tabs, "a", { cap: 2 })).toEqual(["a"]);

    expect(set.select(input(tabs, "b", { cap: 2 }))).toEqual(["a", "b"]);
    // A render React threw away leaves no trace.
    expect(set.select(input(tabs, "c", { cap: 2 }))).toEqual(["a", "c"]);
  });

  it("evicts the least recently active tab at the cap, keeping tab order", () => {
    const set = openSet();
    const tabs = ["a", "b", "c"];
    show(set, tabs, "a", { cap: 2 });
    expect(show(set, tabs, "b", { cap: 2 })).toEqual(["a", "b"]);
    expect(show(set, tabs, "c", { cap: 2 })).toEqual(["b", "c"]);
    // Activating b again makes c the one to go.
    expect(show(set, tabs, "b", { cap: 2 })).toEqual(["b", "c"]);
    expect(show(set, tabs, "a", { cap: 2 })).toEqual(["a", "b"]);
  });

  it("follows the host's tab order when tabs are reordered", () => {
    const set = openSet();
    show(set, ["a", "b"], "a");
    show(set, ["a", "b"], "b");
    expect(show(set, ["b", "a"], "b")).toEqual(["b", "a"]);
  });

  it("keeps retained tabs beyond the cap, and evicts them normally afterwards", () => {
    const set = openSet();
    const tabs = ["a", "b", "c", "d", "e"];
    for (const tabId of ["a", "b", "c", "d"]) {
      show(set, tabs, tabId);
    }
    const retainedTabIds = new Set(["a", "b", "c", "d"]);
    expect(show(set, tabs, "e", { retainedTabIds })).toEqual(tabs);
    expect(show(set, tabs, "e")).toEqual(["a", "b", "e"]);
  });

  it("counts a retained tab once against the cap", () => {
    const set = openSet();
    const tabs = ["a", "b", "c"];
    const retainedTabIds = new Set(["a"]);
    expect(show(set, tabs, "b", { retainedTabIds })).toEqual(["a", "b"]);
    expect(show(set, tabs, "a", { retainedTabIds })).toEqual(["a", "b"]);
    expect(show(set, tabs, "c", { retainedTabIds })).toEqual(["a", "b", "c"]);
  });

  it("forgets a closed tab, even once the same tab id is opened again", () => {
    const set = openSet();
    show(set, ["a", "working_diff"], "working_diff");
    show(set, ["a", "working_diff"], "a");
    expect(show(set, ["a"], "a")).toEqual(["a"]);
    expect(show(set, ["a", "working_diff"], "a")).toEqual(["a"]);
  });

  it("mounts only tabs the host has, and always room for the active one", () => {
    const set = openSet();
    expect(show(set, ["a", "b"], null)).toEqual([]);
    expect(show(set, ["a", "b"], "gone", { retainedTabIds: new Set(["also-gone"]) })).toEqual([]);
    show(set, ["a", "b"], "a", { cap: 0 });
    expect(show(set, ["a", "b"], "b", { cap: 0 })).toEqual(["b"]);
  });

  it("keeps each host's set apart, and starts a newly opened one empty", () => {
    const { model } = createBoundModel();
    const first = model.mountedTabs.open();
    show(first, ["a", "b"], "a");

    const second = model.mountedTabs.open();
    expect(show(second, ["a", "b"], "b")).toEqual(["b"]);
    expect(show(first, ["a", "b"], "a")).toEqual(["a"]);
  });

  it("forgets its history on dispose and records nothing afterwards", () => {
    const { model } = createBoundModel();
    const set = model.mountedTabs.open();
    show(set, ["a", "b"], "a");

    model.dispose();

    expect(show(set, ["a", "b"], "b")).toEqual(["b"]);
    expect(show(set, ["a", "b"], "a")).toEqual(["a"]);
  });

  it("never mounts one workspace's tabs in another, even when the tab ids collide", () => {
    const a = openSet("wks-a");
    const b = openSet("wks-b");
    const tabs = ["agent", "working_diff"];
    show(a, tabs, "working_diff");
    show(a, tabs, "agent");

    expect(show(b, tabs, "agent")).toEqual(["agent"]);
    expect(show(a, tabs, "agent")).toEqual(tabs);
  });
});

describe("WorkspaceScreenModel pending creations", () => {
  function createPendingModel() {
    const ws = workspaceRef("srv-1", "wks-1");
    const fake = createFakeWorkspaceHost();
    const model = createWorkspaceScreenModel(ws, fake.host);
    const created: string[] = [];
    const failures: string[] = [];
    const request: TerminalCreationRequest = {
      onCreated: (terminalId) => created.push(terminalId),
      onFailed: (failure) => failures.push(failure.kind),
    };
    /** Resolves once the model has published a state that `isReached` accepts. */
    function settled(isReached: () => boolean) {
      return new Promise<void>((resolve) => {
        const unsubscribe = model.pendingCreations.subscribe(() => {
          if (isReached()) {
            unsubscribe();
            resolve();
          }
        });
      });
    }
    const answer = (outcome: { terminalId: string } | { error: string }) =>
      answerTerminalCreate(model, fake, outcome);
    async function startScript(scriptName: string, terminalId: string) {
      model.scripts.start(scriptName);
      const done = settled(() => pendingIds(model).has(terminalId));
      fake.answerScript("start", { terminalId });
      await done;
    }
    return { ws, fake, model, request, created, failures, settled, answer, startScript };
  }

  it("records a creation under its own id, waiting until the host can take it", () => {
    const { model, request } = createPendingModel();
    model.pendingCreations.observe(NOT_READY);

    const terminalId = model.pendingCreations.start(request)!;

    expect(model.pendingCreations.get(terminalId)).toEqual({
      terminalId,
      label: null,
      phase: "waiting",
    });
    expect(model.pendingCreations.getSnapshot()).toEqual({
      pendingTerminalIds: new Set([terminalId]),
      hasActivePendingTerminalCreate: true,
    });
    model.pendingCreations.observe(READY_TO_CREATE);
    expect(model.pendingCreations.get(terminalId)?.phase).toBe("creating");
  });

  it("labels a creation with its launch profile and forgets it once the host answers", async () => {
    const { model, request, created, answer } = createPendingModel();
    model.pendingCreations.observe(READY_TO_CREATE);

    const terminalId = model.pendingCreations.start({
      ...request,
      profile: { id: "zsh", name: "Zsh", command: "zsh", args: [] },
    })!;
    expect(model.pendingCreations.get(terminalId)?.label).toBe("Zsh");
    await answer({ terminalId: "term-1" });

    expect(created).toEqual(["term-1"]);
    expect(model.pendingCreations.get(terminalId)).toBeNull();
    expect(pendingIds(model)).toEqual(new Set());
  });

  it("keeps a failed creation with the host's reason until it is retried", async () => {
    const { fake, model, request, created, failures, answer } = createPendingModel();
    model.pendingCreations.observe(READY_TO_CREATE);
    const terminalId = model.pendingCreations.start(request)!;

    await answer({ error: "spawn zsh ENOENT" });

    expect(model.pendingCreations.get(terminalId)).toMatchObject({
      phase: "failed",
      failure: { kind: "failed", reason: "spawn zsh ENOENT" },
    });
    expect(failures).toEqual(["failed"]);
    // A failed creation holds back no other terminal and no new request.
    expect(model.pendingCreations.getSnapshot().hasActivePendingTerminalCreate).toBe(false);

    model.pendingCreations.retry(terminalId);
    expect(model.pendingCreations.get(terminalId)).toEqual({
      terminalId,
      label: null,
      phase: "creating",
      isCancelled: false,
    });
    await answer({ terminalId: "term-1" });

    expect(fake.terminalCreates).toHaveLength(2);
    expect(created).toEqual(["term-1"]);
    expect(pendingIds(model)).toEqual(new Set());
  });

  it("leaves a failed creation as it is while another one is being created", async () => {
    const { fake, model, request, answer } = createPendingModel();
    model.pendingCreations.observe(READY_TO_CREATE);
    const failed = model.pendingCreations.start(request)!;
    await answer({ error: "boom" });
    model.pendingCreations.start(request);

    model.pendingCreations.retry(failed);

    expect(model.pendingCreations.get(failed)?.phase).toBe("failed");
    expect(fake.terminalCreates).toHaveLength(2);

    await answer({ terminalId: "term-1" });
    model.pendingCreations.retry(failed);
    expect(model.pendingCreations.get(failed)?.phase).toBe("creating");
  });

  it("retries into waiting when the host cannot take the creation yet", async () => {
    const { model, request, answer } = createPendingModel();
    model.pendingCreations.observe(READY_TO_CREATE);
    const terminalId = model.pendingCreations.start(request)!;
    await answer({ error: "boom" });

    model.pendingCreations.observe(NOT_READY);
    model.pendingCreations.retry(terminalId);

    expect(model.pendingCreations.get(terminalId)?.phase).toBe("waiting");
  });

  it("fails a creation whose workspace has no directory", () => {
    const { model, request, failures } = createPendingModel();
    model.pendingCreations.observe(NO_DIRECTORY);

    const terminalId = model.pendingCreations.start(request)!;

    expect(model.pendingCreations.get(terminalId)).toMatchObject({
      phase: "failed",
      failure: { kind: "directoryUnavailable" },
    });
    expect(failures).toEqual(["directoryUnavailable"]);
  });

  it("removes a cancelled creation at once when nothing was sent to the host", async () => {
    const { fake, model, request, answer } = createPendingModel();
    model.pendingCreations.observe(NOT_READY);
    const waiting = model.pendingCreations.start(request)!;

    model.pendingCreations.cancel(waiting);
    model.pendingCreations.observe(READY_TO_CREATE);
    expect(fake.terminalCreates).toEqual([]);
    expect(pendingIds(model)).toEqual(new Set());

    const failed = model.pendingCreations.start(request)!;
    await answer({ error: "boom" });
    model.pendingCreations.cancel(failed);

    expect(pendingIds(model)).toEqual(new Set());
    expect(fake.killedTerminals).toEqual([]);
  });

  it("stops the terminal of a creation cancelled while the host was creating it", async () => {
    const { fake, model, request, created, settled } = createPendingModel();
    model.pendingCreations.observe(READY_TO_CREATE);
    const terminalId = model.pendingCreations.start(request)!;

    model.pendingCreations.cancel(terminalId);
    expect(model.pendingCreations.get(terminalId)).toMatchObject({
      phase: "creating",
      isCancelled: true,
    });
    const gone = settled(() => !pendingIds(model).has(terminalId));
    fake.answerTerminalCreate({ terminalId: "term-1" });
    await gone;

    expect(fake.killedTerminals).toEqual([{ serverId: "srv-1", terminalId: "term-1" }]);
    expect(fake.cachedTerminals).toEqual([]);
    expect(created).toEqual([]);
  });

  it("says nothing when a cancelled creation fails", async () => {
    const { fake, model, request, failures, answer } = createPendingModel();
    model.pendingCreations.observe(READY_TO_CREATE);
    const terminalId = model.pendingCreations.start(request)!;

    model.pendingCreations.cancel(terminalId);
    await answer({ error: "boom" });

    expect(failures).toEqual([]);
    expect(pendingIds(model)).toEqual(new Set());
    expect(fake.killedTerminals).toEqual([]);
  });

  it("holds a script terminal until the list shows it, without holding back other terminals", async () => {
    const { model, startScript } = createPendingModel();
    model.scripts.observe(observation([]));

    await startScript("dev", "term-dev");

    expect(model.pendingCreations.get("term-dev")).toEqual({
      terminalId: "term-dev",
      label: "dev",
      phase: "creating",
      isCancelled: false,
    });
    expect(model.pendingCreations.getSnapshot().hasActivePendingTerminalCreate).toBe(false);

    model.scripts.observe(observation([], { liveIds: ["term-dev"] }));
    expect(model.pendingCreations.get("term-dev")).toBeNull();
  });

  it("settles a requested terminal while a script terminal is still pending", async () => {
    const { model, request, created, answer, startScript } = createPendingModel();
    model.scripts.observe(observation([]));
    await startScript("dev", "term-dev");
    model.pendingCreations.observe(READY_TO_CREATE);
    model.pendingCreations.start(request);

    await answer({ terminalId: "term-1" });

    expect(created).toEqual(["term-1"]);
    expect(pendingIds(model)).toEqual(new Set(["term-dev"]));
  });

  it("stops a cancelled script terminal the list does not show yet", async () => {
    const { fake, model, settled, startScript } = createPendingModel();
    model.scripts.observe(observation([]));
    await startScript("dev", "term-dev");

    const gone = settled(() => !pendingIds(model).has("term-dev"));
    model.pendingCreations.cancel("term-dev");
    model.pendingCreations.cancel("term-dev");
    model.scripts.observe(observation([], { liveIds: ["term-dev"] }));
    await gone;

    expect(fake.killedTerminals).toEqual([{ serverId: "srv-1", terminalId: "term-dev" }]);
  });
});

describe("WorkspaceScreenModel optimistic terminal creations (terminalCreateWithId)", () => {
  function createOptimisticModel() {
    const ws = workspaceRef("srv-1", "wks-1");
    const fake = createFakeWorkspaceHost();
    fake.setSupportsClientTerminalId(true);
    const model = createWorkspaceScreenModel(ws, fake.host);
    function settled(isReached: () => boolean) {
      return new Promise<void>((resolve) => {
        const unsubscribe = model.pendingCreations.subscribe(() => {
          if (isReached()) {
            unsubscribe();
            resolve();
          }
        });
      });
    }
    function terminalTabs() {
      return collectAllTabs(fake.layout.getState().layoutByWorkspace[ws.key].root).filter(
        (tab) => tab.target.kind === "terminal",
      );
    }
    function openTerminal() {
      model.commands.create.terminal();
      const tab = terminalTabs().at(-1)!;
      return { tab, id: tab.target.kind === "terminal" ? tab.target.terminalId : "" };
    }
    function nextPendingUpdate() {
      return new Promise<void>((resolve) => {
        const unsubscribe = model.pendingCreations.subscribe(() => {
          unsubscribe();
          resolve();
        });
      });
    }
    return { ws, fake, model, settled, terminalTabs, openTerminal, nextPendingUpdate };
  }

  it("opens multiple terminals at 0 ms with trm_ ids, keeps replace tabId, and never sets legacy flag", async () => {
    const { fake, model, settled, terminalTabs } = createOptimisticModel();
    const profile: TerminalProfile = { id: "zsh", name: "Zsh", command: "zsh", args: [] };
    model.pendingCreations.observe(READY_TO_CREATE);

    const newTabId = model.commands.tabs.openNewTab()!;
    model.commands.create.launch(
      { kind: "terminal", profile },
      { kind: "replace", tabId: newTabId },
    );
    model.commands.create.terminal();

    const tabs = terminalTabs();
    expect(tabs).toHaveLength(2);
    expect(tabs[0]?.tabId).toBe(newTabId);
    const firstId = tabs[0]?.target.kind === "terminal" ? tabs[0].target.terminalId : "";
    const secondId = tabs[1]?.target.kind === "terminal" ? tabs[1].target.terminalId : "";
    expect(firstId).toMatch(/^trm_[0-9a-f]{16}$/);
    expect(secondId).toMatch(/^trm_[0-9a-f]{16}$/);
    expect(firstId).not.toBe(secondId);

    expect(model.pendingCreations.getSnapshot().hasActivePendingTerminalCreate).toBe(false);
    expect(pendingIds(model)).toEqual(new Set([firstId, secondId]));
    expect(model.pendingCreations.get(firstId)).toMatchObject({ label: "Zsh", phase: "creating" });
    expect(model.pendingCreations.get(secondId)).toMatchObject({ label: null, phase: "creating" });
    expect(fake.terminalCreates.map((c) => c.terminalId)).toEqual([firstId, secondId]);

    const done = settled(
      () =>
        model.pendingCreations.get(firstId) === null &&
        model.pendingCreations.get(secondId) === null,
    );
    fake.answerTerminalCreate({ terminalId: firstId });
    fake.answerTerminalCreate({ terminalId: secondId });
    await done;

    expect(fake.cachedTerminals.map((c) => c.terminalId)).toEqual([firstId, secondId]);
    // Still protected in pendingTerminalIds until the screen's terminal list catches up.
    expect(pendingIds(model)).toEqual(new Set([firstId, secondId]));
    model.scripts.observe(observation([], { liveIds: [firstId, secondId], listedAt: 1 }));
    expect(pendingIds(model)).toEqual(new Set());
  });

  it("opens offline at 0 ms with no toast, waits until reconnect, and retries after mid-flight disconnect", async () => {
    const { fake, model, settled, terminalTabs, openTerminal } = createOptimisticModel();
    model.pendingCreations.observe(NOT_READY);

    const { id: terminalId } = openTerminal();
    expect(model.pendingCreations.get(terminalId)?.phase).toBe("waiting");
    expect(fake.terminalNotices).toEqual([]);
    expect(fake.terminalCreates).toEqual([]);

    model.pendingCreations.observe(READY_TO_CREATE);
    expect(model.pendingCreations.get(terminalId)?.phase).toBe("creating");
    expect(fake.terminalCreates).toHaveLength(1);

    const backToWaiting = settled(
      () => model.pendingCreations.get(terminalId)?.phase === "waiting",
    );
    fake.answerTerminalCreate({ kind: "connectionLost" });
    await backToWaiting;
    expect(fake.terminalNotices).toEqual([]);
    expect(terminalTabs()).toHaveLength(1);

    model.pendingCreations.observe(NOT_READY);
    model.pendingCreations.observe(READY_TO_CREATE);
    expect(fake.terminalCreates.map((c) => c.terminalId)).toEqual([terminalId, terminalId]);

    const done = settled(() => model.pendingCreations.get(terminalId) === null);
    fake.answerTerminalCreate({ terminalId });
    await done;
    expect(pendingIds(model).has(terminalId)).toBe(true);
    model.scripts.observe(observation([], { liveIds: [terminalId], listedAt: 1 }));
    expect(pendingIds(model).has(terminalId)).toBe(false);
  });

  it("keeps terminalId protected on terminal_id_in_use until terminalList shows it, and kills if cancelled while waiting", async () => {
    const { fake, model, settled, openTerminal } = createOptimisticModel();
    model.pendingCreations.observe(READY_TO_CREATE);
    model.scripts.observe(observation([]));

    const { id: id1 } = openTerminal();
    const firstRefresh = fake.waitForTerminalListRefresh(1);
    fake.answerTerminalCreate({ kind: "inUse" });
    await firstRefresh;
    expect(pendingIds(model).has(id1)).toBe(true);

    model.scripts.observe(observation([], { liveIds: [id1] }));
    expect(pendingIds(model).has(id1)).toBe(false);

    const { tab: tab2, id: id2 } = openTerminal();
    const secondRefresh = fake.waitForTerminalListRefresh(2);
    fake.answerTerminalCreate({ kind: "inUse" });
    await secondRefresh;
    await model.commands.tabs.close(tab2.tabId);
    expect(fake.closeCalls).toEqual([]);
    expect(model.pendingCreations.get(id2)).toMatchObject({ phase: "creating", isCancelled: true });

    const killed = settled(() => !pendingIds(model).has(id2));
    model.scripts.observe(observation([], { liveIds: [id1, id2] }));
    await killed;
    expect(fake.killedTerminals).toEqual([{ serverId: "srv-1", terminalId: id2 }]);
  });

  it("keeps early close cancellation across connectionLost and waiting until reconnect confirms or stops the PTY", async () => {
    const { fake, model, settled, openTerminal, nextPendingUpdate } = createOptimisticModel();
    model.pendingCreations.observe(READY_TO_CREATE);
    model.scripts.observe(observation([], { liveIds: [], listedAt: 1 }));

    // Case 1: close during creating, disconnect before reply, then daemon DID spawn id1.
    const { tab: tab1, id: id1 } = openTerminal();
    await model.commands.tabs.close(tab1.tabId);
    const awaiting1 = nextPendingUpdate();
    fake.answerTerminalCreate({ kind: "connectionLost" });
    await awaiting1;
    model.pendingCreations.observe(NOT_READY);
    expect(model.pendingCreations.get(id1)).toMatchObject({ phase: "creating", isCancelled: true });

    const refresh1 = fake.waitForTerminalListRefresh(1);
    model.pendingCreations.observe(READY_TO_CREATE);
    await refresh1;
    const killed1 = settled(() => !pendingIds(model).has(id1));
    model.scripts.observe(observation([], { liveIds: [id1], listedAt: 2 }));
    await killed1;
    expect(fake.killedTerminals).toEqual([{ serverId: "srv-1", terminalId: id1 }]);

    // Case 2: disconnect during creating (back to waiting), close during waiting, daemon DID spawn id2.
    const { tab: tab2, id: id2 } = openTerminal();
    const backToWaiting = settled(() => model.pendingCreations.get(id2)?.phase === "waiting");
    fake.answerTerminalCreate({ kind: "connectionLost" });
    await backToWaiting;
    model.pendingCreations.observe(NOT_READY);
    await model.commands.tabs.close(tab2.tabId);
    expect(model.pendingCreations.get(id2)).toMatchObject({ phase: "creating", isCancelled: true });

    const refresh2 = fake.waitForTerminalListRefresh(2);
    model.pendingCreations.observe(READY_TO_CREATE);
    await refresh2;
    const killed2 = settled(() => !pendingIds(model).has(id2));
    model.scripts.observe(observation([], { liveIds: [id2], listedAt: 3 }));
    await killed2;
    expect(fake.killedTerminals).toEqual([
      { serverId: "srv-1", terminalId: id1 },
      { serverId: "srv-1", terminalId: id2 },
    ]);

    // Case 3: cancelled create lost connection, first reconnect list is still empty while the
    // worker is spawning, then a later list reports id3 -> cancellation survived and kills id3.
    const { tab: tab3, id: id3 } = openTerminal();
    await model.commands.tabs.close(tab3.tabId);
    const awaiting3 = nextPendingUpdate();
    fake.answerTerminalCreate({ kind: "connectionLost" });
    await awaiting3;
    model.pendingCreations.observe(NOT_READY);
    const refresh3 = fake.waitForTerminalListRefresh(3);
    model.pendingCreations.observe(READY_TO_CREATE);
    await refresh3;
    model.scripts.observe(observation([], { liveIds: [], listedAt: 4 }));
    expect(pendingIds(model).has(id3)).toBe(true);
    const killed3 = settled(() => !pendingIds(model).has(id3));
    model.scripts.observe(observation([], { liveIds: [id3], listedAt: 5 }));
    await killed3;
    expect(fake.killedTerminals).toEqual([
      { serverId: "srv-1", terminalId: id1 },
      { serverId: "srv-1", terminalId: id2 },
      { serverId: "srv-1", terminalId: id3 },
    ]);
  });

  it("keeps failed tab open with inline failure and retries with the same terminalId", async () => {
    const { fake, model, settled, terminalTabs, openTerminal } = createOptimisticModel();
    model.pendingCreations.observe(READY_TO_CREATE);

    const { id: terminalId } = openTerminal();
    const failed = settled(() => model.pendingCreations.get(terminalId)?.phase === "failed");
    fake.answerTerminalCreate({ error: "spawn nope ENOENT" });
    await failed;

    expect(terminalTabs()).toHaveLength(1);
    expect(fake.terminalNotices).toEqual([]);
    expect(model.pendingCreations.get(terminalId)).toEqual({
      terminalId,
      label: null,
      phase: "failed",
      failure: { kind: "failed", reason: "spawn nope ENOENT" },
    });

    model.pendingCreations.retry(terminalId);
    expect(model.pendingCreations.get(terminalId)?.phase).toBe("creating");
    expect(fake.terminalCreates.map((c) => c.terminalId)).toEqual([terminalId, terminalId]);

    const done = settled(() => model.pendingCreations.get(terminalId) === null);
    fake.answerTerminalCreate({ terminalId });
    await done;
    model.scripts.observe(observation([], { liveIds: [terminalId], listedAt: 1 }));
    expect(pendingIds(model).has(terminalId)).toBe(false);
  });

  it("closes pending tabs immediately without confirmation in waiting, failed, and creating phases", async () => {
    const { fake, model, settled, terminalTabs, openTerminal } = createOptimisticModel();

    model.pendingCreations.observe(NOT_READY);
    const waiting = openTerminal();
    await model.commands.tabs.close(waiting.tab.tabId);
    expect(fake.closeCalls).toEqual([]);
    expect(terminalTabs()).toHaveLength(0);
    expect(pendingIds(model).has(waiting.id)).toBe(false);

    model.pendingCreations.observe(NO_DIRECTORY);
    const failed = openTerminal();
    expect(model.pendingCreations.get(failed.id)?.phase).toBe("failed");
    await model.commands.tabs.close(failed.tab.tabId);
    expect(fake.closeCalls).toEqual([]);
    expect(terminalTabs()).toHaveLength(0);
    expect(pendingIds(model).has(failed.id)).toBe(false);

    model.pendingCreations.observe(READY_TO_CREATE);
    const creating = openTerminal();
    await model.commands.tabs.close(creating.tab.tabId);
    expect(fake.closeCalls).toEqual([]);
    expect(terminalTabs()).toHaveLength(0);
    expect(model.pendingCreations.get(creating.id)).toMatchObject({
      phase: "creating",
      isCancelled: true,
    });

    const done = settled(() => !pendingIds(model).has(creating.id));
    fake.answerTerminalCreate({ terminalId: creating.id });
    await done;
    expect(fake.killedTerminals).toEqual([{ serverId: "srv-1", terminalId: creating.id }]);
  });

  it("keeps the replacement model's pending terminal binding when an older model disposes", async () => {
    const { ws, fake, model: firstModel } = createOptimisticModel();
    const secondModel = createWorkspaceScreenModel(ws, fake.host);
    secondModel.pendingCreations.observe(NOT_READY);
    // Disposing the replaced model must not clear the active model's registry entry.
    firstModel.dispose();

    secondModel.commands.create.terminal();
    const tab = collectAllTabs(fake.layout.getState().layoutByWorkspace[ws.key].root).find(
      (candidate) => candidate.target.kind === "terminal",
    )!;
    const id = tab.target.kind === "terminal" ? tab.target.terminalId : "";

    await secondModel.commands.tabs.close(tab.tabId);
    expect(fake.closeCalls).toEqual([]);
    expect(pendingIds(secondModel).has(id)).toBe(false);
    secondModel.dispose();
  });
});

const INITIAL_SCRIPT_STATE_SHAPE = {
  isStarting: false,
  isStopping: false,
  restarting: new Set(),
  openingTunnels: new Set(),
  closingTunnels: new Set(),
  tunnelErrors: {},
};

describe("WorkspaceScreenModel resource caches", () => {
  const measureText = { measure: (text: string) => text.length * 8 };
  const diffInput = createTestDiffModelInput([createTestDiffFile()], measureText);
  const typographyInput = {
    typography: diffInput.typography,
    load: async () => {},
    createMeasurer: () => measureText,
  };

  function createCachingModel(workspaceId: string) {
    return createWorkspaceScreenModel(
      workspaceRef("srv-1", workspaceId),
      createFakeWorkspaceHost().host,
    );
  }

  it("keeps each workspace's diff documents apart under equal paths", () => {
    const modelA = createCachingModel("ws-a");
    const modelB = createCachingModel("ws-b");

    const documentA = modelA.diffDocuments.buildModel(diffInput);
    expect(modelB.diffDocuments.buildModel(diffInput)).not.toBe(documentA);
    expect(modelA.diffDocuments.buildModel(diffInput)).toBe(documentA);
    expect(modelB.diffDocuments.typography(typographyInput)).not.toBe(
      modelA.diffDocuments.typography(typographyInput),
    );
  });

  it("drops its diff documents on dispose and leaves other workspaces alone", () => {
    const modelA = createCachingModel("ws-a");
    const modelB = createCachingModel("ws-b");
    const documentA = modelA.diffDocuments.buildModel(diffInput);
    const typographyA = modelA.diffDocuments.typography(typographyInput);
    const documentB = modelB.diffDocuments.buildModel(diffInput);

    modelA.dispose();

    expect(modelA.diffDocuments.buildModel(diffInput)).not.toBe(documentA);
    expect(modelA.diffDocuments.typography(typographyInput)).not.toBe(typographyA);
    expect(modelB.diffDocuments.buildModel(diffInput)).toBe(documentB);
  });
});
