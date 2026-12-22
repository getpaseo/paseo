import { openTabInLayoutFocused } from "./workspace-layout-actions";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@react-native-async-storage/async-storage", () => {
  const storage = new Map<string, string>();
  return {
    default: {
      getItem: vi.fn(async (key: string) => storage.get(key) ?? null),
      setItem: vi.fn(async (key: string, value: string) => {
        storage.set(key, value);
      }),
      removeItem: vi.fn(async (key: string) => {
        storage.delete(key);
      }),
    },
  };
});

import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  applyWorkspaceTabLayoutOperations,
  syncsWorkspaceSplits,
  type WorkspaceTabLayoutState,
} from "@getpaseo/protocol/workspace-tab-layout";
import { createWorkspaceTabSync } from "@/stores/workspace-tab-sync";
import { diffWorkspaceTabLayout } from "@/stores/workspace-tab-sync-layout";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { setPanelInstanceAttributes } from "@/panels/panel-instance-attributes";
import { createViewedTimelineSync } from "@/timeline/viewed-timeline-sync";
import { buildWorkspaceTabPersistenceKey, type WorkspaceTab } from "@/workspace-tabs/model";
import { workspaceRef } from "@/workspace/ref";
import { defaultChangesState, type ChangesState } from "@/panels/changes/state";
import { defaultFileState, type FileState } from "@/panels/file/state";
import {
  canDismissPaneInLayout,
  collectAllPanes,
  collectAllTabs,
  selectPaneFocusSuspended,
  createWorkspaceLayoutStore,
  observeOpenWorkspaceAgentIds,
  createDefaultLayout,
  createWorkspaceLayoutWithExplorerSidebar,
  findPaneById,
  selectPaneTabs,
  findTabById,
  findTabMatching,
  findPaneContainingTab,
  FOCUSED_PANE_PLACEMENT,
  getFocusedBrowserId,
  getTreeDepth,
  insertSplit,
  normalizeLayout,
  removePaneFromTree,
  removeTabFromTree,
  selectSheetTab,
  stripEphemeralTabsFromLayout,
  type SplitNode,
  type SplitPane,
} from "@/stores/workspace-layout-store";

const SERVER_ID = "server-1";
const WORKSPACE_ID = "ws-main";

function createDeterministicWorkspaceLayoutIds() {
  let values: string[] = [];
  let fallbackIndex = 0;

  function nextValue(): string {
    const value = values.shift();
    if (value) {
      return value;
    }
    fallbackIndex += 1;
    return `generated-${fallbackIndex}`;
  }

  return {
    useValues: (nextValues: string[]) => {
      values = nextValues.slice();
      fallbackIndex = 0;
    },
    reset: () => {
      values = [];
      fallbackIndex = 0;
    },
    createNodeId: (prefix: "pane" | "group") => `${prefix}_${nextValue()}`,
    createFocusRestorationToken: () => `workspace-focus-${nextValue()}`,
  };
}

const workspaceLayoutIds = createDeterministicWorkspaceLayoutIds();
const workspaceLayoutStore = createWorkspaceLayoutStore(workspaceLayoutIds);

it("bumps panel params revision when the same tab is opened again", () => {
  const storage = {
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  };
  const store = createWorkspaceLayoutStore(workspaceLayoutIds, storage);
  const workspaceKey = "server-1:workspace-params";
  const targets = [
    { kind: "file" as const, path: "notes.md", lineStart: 3 },
    {
      kind: "plugin" as const,
      pluginId: "notes",
      panelId: "workspace",
      context: "workspace" as const,
    },
    {
      kind: "plugin" as const,
      pluginId: "notes",
      panelId: "agent",
      context: "agent" as const,
      agentId: "agent-1",
    },
  ];
  for (const target of targets) {
    const first = store.getState().openTab({ workspaceKey, target, intent: "reveal" })!;
    const revision = store.getState().panelRevisionByWorkspace[workspaceKey][first];
    const second = store.getState().openTab({ workspaceKey, target, intent: "reveal" });
    expect(second).toBe(first);
    expect(store.getState().panelRevisionByWorkspace[workspaceKey][first]).toBe(revision + 1);
  }
});

it("observes open chats across unmounted workspaces until their tabs close", () => {
  const store = createWorkspaceLayoutStore(workspaceLayoutIds);
  store.setState({ layoutByWorkspace: {} });
  const received: string[][] = [];
  const stop = observeOpenWorkspaceAgentIds("server-1", (ids) => received.push(ids), store);
  const first = store.getState().openTab({
    workspaceKey: "server-1:workspace-a",
    target: { kind: "agent", agentId: "agent-a" },
    intent: "reveal",
  });
  store.getState().openTab({
    workspaceKey: "server-1:workspace-b",
    target: { kind: "agent", agentId: "agent-b" },
    intent: "background",
  });
  store.getState().openTab({
    workspaceKey: "server-2:workspace-a",
    target: { kind: "agent", agentId: "other-host-agent" },
    intent: "reveal",
  });
  expect(received).toEqual([[], ["agent-a"], ["agent-a", "agent-b"]]);
  if (!first) throw new Error("Expected an open agent tab");
  store.getState().closeTab("server-1:workspace-a", first);
  expect(received.at(-1)).toEqual(["agent-b"]);
  stop();
  store.getState().openTab({
    workspaceKey: "server-1:workspace-a",
    target: { kind: "agent", agentId: "after-dispose" },
    intent: "reveal",
  });
  expect(received).toEqual([[], ["agent-a"], ["agent-a", "agent-b"], ["agent-b"]]);
});

it("feeds restored layout to timeline sync as a release signal, not a subscription source", async () => {
  const store = createWorkspaceLayoutStore(workspaceLayoutIds);
  store.setState({ layoutByWorkspace: {} });
  // Launch: layout rehydrates tabs the user opened in earlier sessions.
  const restored = store.getState().openTab({
    workspaceKey: "server-1:workspace-a",
    target: { kind: "agent", agentId: "agent-a" },
    intent: "reveal",
  });
  store.getState().openTab({
    workspaceKey: "server-1:workspace-b",
    target: { kind: "agent", agentId: "agent-b" },
    intent: "background",
  });

  const observed: string[][] = [];
  const sync = createViewedTimelineSync({
    replaceDemandedAgentIds: () => undefined,
    prepare: async () => undefined,
    isArchived: () => false,
    isInUse: () => false,
    hiddenTimelineLimit: Number.POSITIVE_INFINITY,
    residentAgentIds: [],
    onMembershipPublished: () => undefined,
    canCheckFreshness: () => false,
    applyCurrentTimeline: () => undefined,
    observe: (agentIds) => {
      observed.push(agentIds);
      return { ready: Promise.resolve(), release: async () => undefined };
    },
    readCursor: () => undefined,
    fetchPage: async () => ({ hasNewer: false, endCursor: null, outcome: "applied" }),
    fetchLatestTail: async () => undefined,
    onCatchUpEnded: () => undefined,
    reportError: () => undefined,
    onCatchUpOwed: () => undefined,
    onCatchUpSettled: () => undefined,
  });
  // The edge session-context.tsx owns. Pointing it at subscription instead would resume every
  // agent behind a restored tab on the daemon.
  const stop = observeOpenWorkspaceAgentIds(
    "server-1",
    (agentIds) => sync.replaceOpenTabAgentIds(agentIds),
    store,
  );

  sync.setConnected(true);
  expect(observed).toEqual([]);

  sync.replaceVisibleAgentIds("workspace", ["agent-a"]);
  await vi.waitFor(() => expect(observed).toEqual([["agent-a"]]));

  if (!restored) throw new Error("Expected an open agent tab");
  store.getState().closeTab("server-1:workspace-a", restored);
  sync.replaceVisibleAgentIds("workspace", []);
  await vi.waitFor(() => expect(observed.at(-1)).toEqual([]));

  stop();
  sync.dispose();
});

function useWorkspaceLayoutIds(...values: string[]) {
  workspaceLayoutIds.useValues(values);
}

function createTab(
  tabId: string,
  target?: WorkspaceTab["target"],
  state?: WorkspaceTab["state"],
): WorkspaceTab {
  return {
    tabId,
    target: target ?? { kind: "draft", draftId: tabId },
    createdAt: 1,
    ...(state === undefined ? {} : { state }),
  };
}

function createPane(input: {
  id: string;
  tabIds: string[];
  focusedTabId?: string | null;
  hidden?: boolean;
  targetsByTabId?: Record<string, WorkspaceTab["target"]>;
  stateByTabId?: Record<string, WorkspaceTab["state"]>;
}): SplitNode {
  const tabs = input.tabIds.map((tabId) =>
    createTab(tabId, input.targetsByTabId?.[tabId], input.stateByTabId?.[tabId]),
  );
  return {
    kind: "pane",
    pane: {
      id: input.id,
      tabIds: input.tabIds,
      focusedTabId: input.focusedTabId ?? input.tabIds[input.tabIds.length - 1] ?? null,
      ...(input.hidden === true ? { hidden: true } : {}),
      tabs,
    } as SplitPane,
  };
}

function createWorkspaceKey(): string {
  const key = buildWorkspaceTabPersistenceKey({
    serverId: SERVER_ID,
    workspaceId: WORKSPACE_ID,
  });
  expect(key).toBeTruthy();
  return key as string;
}

function collectTabIds(root: SplitNode): string[] {
  return collectAllTabs(root).map((tab) => tab.tabId);
}

function collectContentTabs(root: SplitNode): WorkspaceTab[] {
  return contentTabs(collectAllTabs(root));
}

function contentTabs(tabs: WorkspaceTab[]): WorkspaceTab[] {
  return tabs.filter(
    (tab) =>
      tab.target.kind !== "new_tab" &&
      tab.target.kind !== "files" &&
      tab.target.kind !== "changes_tree",
  );
}

function expectGroup(node: SplitNode): Extract<SplitNode, { kind: "group" }> {
  expect(node.kind).toBe("group");
  return node as Extract<SplitNode, { kind: "group" }>;
}

describe("workspace-layout-store helpers", () => {
  it("seeds Files and Changes in the default Explorer sidebar", () => {
    const layout = createWorkspaceLayoutWithExplorerSidebar();
    const tabs = collectAllTabs(layout.root);

    expect(tabs.map((tab) => tab.target)).toEqual([
      { kind: "new_tab" },
      { kind: "files" },
      { kind: "changes_tree" },
    ]);
    expect(findPaneById(layout.root, "explorer")?.focusedTabId).toBe(
      tabs.find((tab) => tab.target.kind === "changes_tree")?.tabId,
    );
  });

  it("discards persisted New tabs and restores each empty pane with a fresh identity", async () => {
    const persisted = createWorkspaceLayoutWithExplorerSidebar();
    const persistedIds = new Set(collectAllTabs(persisted.root).map((tab) => tab.tabId));
    await AsyncStorage.setItem(
      "workspace-layout-state",
      JSON.stringify({
        state: {
          layoutByWorkspace: { workspace: persisted },
          splitSizesByWorkspace: {},
          explorerPaneIdByWorkspace: { workspace: "explorer" },
        },
        version: 1,
      }),
    );
    const restored = createWorkspaceLayoutStore(createDeterministicWorkspaceLayoutIds());
    await restored.persist.rehydrate();

    const restoredTabs = collectAllTabs(restored.getState().layoutByWorkspace.workspace.root);
    expect(restoredTabs.map((tab) => tab.target)).toEqual([
      { kind: "new_tab" },
      { kind: "files" },
      { kind: "changes_tree" },
    ]);
    const restoredNewTab = restoredTabs.find((tab) => tab.target.kind === "new_tab");
    expect(restoredNewTab).toBeTruthy();
    expect(persistedIds.has(restoredNewTab?.tabId ?? "")).toBe(false);
  });

  it("reuses the first matching tab in a nested split even when its pane is hidden", () => {
    const target = { kind: "draft", draftId: "shared" } as const;
    const root: SplitNode = {
      kind: "group",
      group: {
        id: "outer",
        direction: "horizontal",
        sizes: [0.5, 0.5],
        children: [
          createPane({ id: "left", tabIds: ["other"] }),
          {
            kind: "group",
            group: {
              id: "right",
              direction: "vertical",
              sizes: [0.5, 0.5],
              children: [
                createPane({
                  id: "top",
                  hidden: true,
                  tabIds: ["first"],
                  targetsByTabId: { first: { ...target } },
                }),
                createPane({
                  id: "bottom",
                  tabIds: ["second"],
                  targetsByTabId: { second: { ...target } },
                }),
              ],
            },
          },
        ],
      },
    };
    const first = findTabMatching(
      root,
      (tab) => tab.target.kind === "draft" && tab.target.draftId === target.draftId,
    );
    expect(first?.tabId).toBe("first");
    expect(findTabById(root, "first")?.tabId).toBe("first");
    const result = openTabInLayoutFocused({
      layout: { root, focusedPaneId: "bottom" },
      target,
      now: 2,
      placement: { mode: "focused" },
      explorerSidebarPaneId: null,
    });
    expect(result?.tabId).toBe("first");
    expect(result && collectTabIds(result.layout.root)).toEqual(["other", "first", "second"]);
  });

  it("finds panes and tabs across nested groups", () => {
    const root: SplitNode = {
      kind: "group",
      group: {
        id: "group-root",
        direction: "horizontal",
        sizes: [0.4, 0.6],
        children: [
          createPane({ id: "left", tabIds: ["tab-a", "tab-b"], focusedTabId: "tab-a" }),
          {
            kind: "group",
            group: {
              id: "group-right",
              direction: "vertical",
              sizes: [0.5, 0.5],
              children: [
                createPane({ id: "top-right", tabIds: ["tab-c"] }),
                createPane({ id: "bottom-right", tabIds: ["tab-d"] }),
              ],
            },
          },
        ],
      },
    };

    expect(findPaneById(root, "top-right")?.tabIds).toEqual(["tab-c"]);
    expect(findPaneContainingTab(root, "tab-b")?.id).toBe("left");
    expect(getTreeDepth(root)).toBe(3);
    expect(collectAllPanes(root).map((pane) => pane.id)).toEqual([
      "left",
      "top-right",
      "bottom-right",
    ]);
    expect(collectAllTabs(root).map((tab) => tab.tabId)).toEqual([
      "tab-a",
      "tab-b",
      "tab-c",
      "tab-d",
    ]);
  });

  it("returns the same pane tabs on every read of an unchanged layout", () => {
    const root = createPane({ id: "left", tabIds: ["tab-a"] });
    const state = { layoutByWorkspace: { ws: { root, focusedPaneId: "left" } } };

    const tabs = selectPaneTabs(state, "ws", "left");
    const missing = selectPaneTabs(state, "ws", "missing");

    expect(tabs.map((tab) => tab.tabId)).toEqual(["tab-a"]);
    expect(selectPaneTabs(state, "ws", "left")).toBe(tabs);
    expect(missing).toEqual([]);
    expect(selectPaneTabs(state, "ws", "missing")).toBe(missing);
  });

  it("derives the focused browser id from the focused pane active tab", () => {
    const root: SplitNode = {
      kind: "group",
      group: {
        id: "group-root",
        direction: "horizontal",
        sizes: [0.5, 0.5],
        children: [
          createPane({
            id: "left",
            tabIds: ["agent-a", "browser-a"],
            focusedTabId: "browser-a",
            targetsByTabId: {
              "agent-a": { kind: "agent", agentId: "agent-a" },
              "browser-a": { kind: "browser", browserId: "browser-a-id" },
            },
          }),
          createPane({
            id: "right",
            tabIds: ["browser-b"],
            focusedTabId: "browser-b",
            targetsByTabId: {
              "browser-b": { kind: "browser", browserId: "browser-b-id" },
            },
          }),
        ],
      },
    };

    expect(getFocusedBrowserId({ root, focusedPaneId: "left" })).toBe("browser-a-id");
    expect(getFocusedBrowserId({ root, focusedPaneId: "right" })).toBe("browser-b-id");
  });

  it("returns null when the focused pane active tab is not a browser", () => {
    const root = createPane({
      id: "main",
      tabIds: ["browser-a", "agent-a"],
      focusedTabId: "agent-a",
      targetsByTabId: {
        "browser-a": { kind: "browser", browserId: "browser-a-id" },
        "agent-a": { kind: "agent", agentId: "agent-a" },
      },
    });

    expect(getFocusedBrowserId({ root, focusedPaneId: "main" })).toBeNull();
  });

  it("keeps tabs in hidden panes while excluding those panes from focus helpers", () => {
    const root = createPane({ id: "hidden", tabIds: ["tab-a"], hidden: true });

    expect(collectAllTabs(root).map((tab) => tab.tabId)).toEqual(["tab-a"]);
    expect(collectAllPanes(root)).toEqual([]);
    expect(getFocusedBrowserId({ root, focusedPaneId: "hidden" })).toBeNull();
  });
});

describe("workspace-layout-store version 2 migration", () => {
  const workspaceKey = "workspace";
  const preservedFileState = { treeVisible: true, treeWidth: 333 };

  function createVersionOneLayout(includeExplorerDefaults: boolean) {
    const explorerTabIds = [
      ...(includeExplorerDefaults ? ["files", "changes_tree"] : []),
      "legacy-file",
      "legacy-agent",
    ];
    return {
      root: {
        kind: "group" as const,
        group: {
          id: "workspace-root",
          direction: "horizontal" as const,
          sizes: [0.61, 0.39],
          children: [
            createPane({
              id: "main",
              tabIds: ["main-draft"],
              targetsByTabId: {
                "main-draft": { kind: "draft", draftId: "main-draft" },
              },
            }),
            createPane({
              id: "explorer",
              tabIds: explorerTabIds,
              focusedTabId: "legacy-file",
              hidden: true,
              targetsByTabId: {
                files: { kind: "files" },
                changes_tree: { kind: "changes_tree" },
                "legacy-file": { kind: "file", path: "/repo/preserved.ts" },
                "legacy-agent": { kind: "agent", agentId: "preserved-agent" },
              },
              stateByTabId: { "legacy-file": preservedFileState },
            }),
          ],
        },
      },
      focusedPaneId: "main",
    };
  }

  async function persistVersionOneLayout(
    source: "v0.5" | "v0.6",
    options: { withSidePane?: boolean } = {},
  ) {
    const layout = createVersionOneLayout(source === "v0.6");
    const persistedLayout = options.withSidePane
      ? {
          ...layout,
          root: {
            kind: "group" as const,
            group: {
              id: "side-root",
              direction: "horizontal" as const,
              sizes: [0.7, 0.3],
              children: [
                layout.root,
                createPane({
                  id: "existing-side",
                  tabIds: ["existing-side-file"],
                  targetsByTabId: {
                    "existing-side-file": { kind: "file", path: "/repo/already-beside.ts" },
                  },
                }),
              ],
            },
          },
        }
      : layout;
    await AsyncStorage.removeItem("workspace-layout-state");
    await AsyncStorage.setItem(
      "workspace-layout-state",
      JSON.stringify({
        state: {
          layoutByWorkspace: {
            [workspaceKey]: persistedLayout,
          },
          splitSizesByWorkspace: {},
          explorerPaneIdByWorkspace: { [workspaceKey]: "explorer" },
          ...(source === "v0.6"
            ? {
                explorerSidebarWidthByWorkspace: {},
                sidePaneIdByWorkspace: options.withSidePane
                  ? { [workspaceKey]: "existing-side" }
                  : {},
              }
            : {}),
        },
        version: 1,
      }),
    );
  }

  function expectMigratedLayout(
    store: {
      getState: () => {
        layoutByWorkspace: Record<string, { root: SplitNode }>;
        explorerSidebarPaneIdByWorkspace: Record<string, string | null>;
        sidePaneIdByWorkspace: Record<string, string | null>;
      };
    },
    expected: {
      sidePaneId?: string;
      sideTabIds?: string[];
    } = {},
  ) {
    const state = store.getState();
    const layout = state.layoutByWorkspace[workspaceKey];
    const explorerPaneId = state.explorerSidebarPaneIdByWorkspace[workspaceKey];
    const sidePaneId = state.sidePaneIdByWorkspace[workspaceKey];
    expect(explorerPaneId).toBe("explorer");
    expect(sidePaneId).toBeTruthy();
    expect(sidePaneId).not.toBe(explorerPaneId);

    const tabsById = new Map(collectAllTabs(layout.root).map((tab) => [tab.tabId, tab]));
    const explorerPane = findPaneById(layout.root, explorerPaneId);
    expect(explorerPane?.tabIds.map((tabId) => tabsById.get(tabId)?.target)).toEqual([
      { kind: "files" },
      { kind: "changes_tree" },
    ]);

    const sidePane = findPaneById(layout.root, sidePaneId);
    expect(sidePane?.hidden).not.toBe(true);
    expect(sidePane?.tabIds).toEqual(expected.sideTabIds ?? ["legacy-file", "legacy-agent"]);
    expect(tabsById.get("legacy-file")).toMatchObject({
      target: { kind: "file", path: "/repo/preserved.ts" },
      state: preservedFileState,
    });
    expect(sidePaneId).toBe(expected.sidePaneId ?? sidePaneId);
    expect(collectAllPanes(layout.root).map((pane) => pane.id)).toEqual(["main", sidePaneId]);
  }

  it.each(["v0.5", "v0.6"] as const)(
    "replaces Explorer once and preserves persisted side content when upgrading from %s",
    async (source) => {
      await persistVersionOneLayout(source);
      const restored = createWorkspaceLayoutStore(createDeterministicWorkspaceLayoutIds());

      await restored.persist.rehydrate();

      expectMigratedLayout(restored);
      await vi.waitFor(async () => {
        const persisted = JSON.parse(
          (await AsyncStorage.getItem("workspace-layout-state")) ?? "{}",
        );
        expect(persisted.version).toBe(2);
      });
    },
  );

  it("reuses an ordinary side pane already created by v0.6", async () => {
    await persistVersionOneLayout("v0.6", { withSidePane: true });
    const restored = createWorkspaceLayoutStore(createDeterministicWorkspaceLayoutIds());

    await restored.persist.rehydrate();

    expectMigratedLayout(restored, {
      sidePaneId: "existing-side",
      sideTabIds: ["existing-side-file", "legacy-file", "legacy-agent"],
    });
  });

  it("writes version 2 preserving the existing Explorer key", async () => {
    await persistVersionOneLayout("v0.6");
    const restored = createWorkspaceLayoutStore(createDeterministicWorkspaceLayoutIds());

    await restored.persist.rehydrate();

    await vi.waitFor(async () => {
      const persisted = JSON.parse((await AsyncStorage.getItem("workspace-layout-state")) ?? "{}");
      expect(persisted.version).toBe(2);
      expect(Object.keys(persisted.state).sort()).toEqual([
        "explorerPaneIdByWorkspace",
        "explorerSidebarWidthByWorkspace",
        "layoutByWorkspace",
        "pinnedAgentIdsByWorkspace",
        "pullRequestTabAutoOpenedByWorkspace",
        "sidePaneIdByWorkspace",
        "splitSizesByWorkspace",
      ]);
      expect(persisted.state.explorerPaneIdByWorkspace).toEqual({
        [workspaceKey]: "explorer",
      });
    });
  });

  it("does not replace Explorer again when the migrated version 2 layout reloads", async () => {
    await persistVersionOneLayout("v0.6");
    const migrated = createWorkspaceLayoutStore(createDeterministicWorkspaceLayoutIds());
    await migrated.persist.rehydrate();
    expectMigratedLayout(migrated);
    const explorerPaneId = migrated.getState().explorerSidebarPaneIdByWorkspace[workspaceKey];
    if (!explorerPaneId) {
      throw new Error("Migrated Explorer pane is missing");
    }
    const addedTabId = migrated.getState().openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "added-after-migration" },
      intent: "new",
      placement: { mode: "pane", paneId: explorerPaneId },
    });
    expect(addedTabId).toBeTruthy();

    await vi.waitFor(async () => {
      const persisted = JSON.parse((await AsyncStorage.getItem("workspace-layout-state")) ?? "{}");
      expect(persisted.version).toBe(2);
    });
    const reloaded = createWorkspaceLayoutStore(createDeterministicWorkspaceLayoutIds());
    await reloaded.persist.rehydrate();

    const reloadedState = reloaded.getState();
    const reloadedLayout = reloadedState.layoutByWorkspace[workspaceKey];
    const reloadedExplorer = findPaneById(
      reloadedLayout.root,
      reloadedState.explorerSidebarPaneIdByWorkspace[workspaceKey],
    );
    expect(reloadedExplorer?.tabIds).toContain(addedTabId);
    expect(findPaneContainingTab(reloadedLayout.root, addedTabId as string)?.id).toBe(
      reloadedExplorer?.id,
    );
  });
});

describe("workspace-layout-store tree transforms", () => {
  beforeEach(() => {
    workspaceLayoutIds.reset();
  });

  it("insertSplit adds root-level same-direction splits as a flat sibling", () => {
    useWorkspaceLayoutIds("11111111-1111-1111-1111-111111111111");

    const root: SplitNode = {
      kind: "group",
      group: {
        id: "group-root",
        direction: "horizontal",
        sizes: [0.25, 0.75],
        children: [
          createPane({ id: "left", tabIds: ["tab-a"] }),
          createPane({ id: "right", tabIds: ["tab-b", "tab-c"] }),
        ],
      },
    };

    const nextRoot = insertSplit(root, "right", "tab-c", "right", workspaceLayoutIds.createNodeId);
    const nextGroup = expectGroup(nextRoot);

    expect(nextGroup.group.id).toBe("group-root");
    expect(nextGroup.group.direction).toBe("horizontal");
    expect(nextGroup.group.children).toHaveLength(3);
    expect(nextGroup.group.sizes).toEqual([0.25, 0.375, 0.375]);
    expect(getTreeDepth(nextRoot)).toBe(getTreeDepth(root));
    expect(collectAllPanes(nextRoot).map((pane) => pane.id)).toEqual([
      "left",
      "right",
      "pane_11111111-1111-1111-1111-111111111111",
    ]);
    expect(findPaneById(nextRoot, "right")?.tabIds).toEqual(["tab-b"]);
    expect(findPaneById(nextRoot, "pane_11111111-1111-1111-1111-111111111111")?.tabIds).toEqual([
      "tab-c",
    ]);
  });

  /**
   * The renderer keys panes by id and reconciles them positionally, so a pane that changes render
   * path is unmounted and rebuilt — the composer, terminal, and scroll state in it are lost. A
   * same-direction split has no reason to move anything: it appends a sibling into the group that
   * is already running in that direction. Perpendicular splits are excluded because nesting is the
   * only way to change axis.
   */
  describe("same-direction splits never move an existing pane", () => {
    function panePathsById(root: SplitNode, path: string[] = []): Map<string, string> {
      if (root.kind === "pane") {
        return new Map([[root.pane.id, path.join("/")]]);
      }
      const paths = new Map<string, string>();
      for (const child of root.group.children) {
        const childKey = child.kind === "pane" ? child.pane.id : child.group.id;
        for (const [paneId, childPath] of panePathsById(child, [...path, childKey])) {
          paths.set(paneId, childPath);
        }
      }
      return paths;
    }

    function withPaneTabs(root: SplitNode, paneId: string, tabIds: string[]): SplitNode {
      if (root.kind === "pane") {
        return root.pane.id === paneId ? createPane({ id: paneId, tabIds }) : root;
      }
      return {
        kind: "group",
        group: {
          ...root.group,
          children: root.group.children.map((child) => withPaneTabs(child, paneId, tabIds)),
        },
      };
    }

    function expectExistingPanesUnmoved(before: SplitNode, after: SplitNode) {
      const beforePaths = panePathsById(before);
      const afterPaths = panePathsById(after);
      for (const [paneId, panePath] of beforePaths) {
        expect(afterPaths.get(paneId)).toBe(panePath);
      }
      expect(getTreeDepth(after)).toBe(getTreeDepth(before));
    }

    for (const position of ["left", "right"] as const) {
      it(`keeps every pane in place when a tab is dragged ${position} from the default layout`, () => {
        workspaceLayoutIds.reset();
        const mainPaneId = collectAllPanes(createWorkspaceLayoutWithExplorerSidebar().root)[0]?.id;
        expect(mainPaneId).toBeTruthy();
        const root = withPaneTabs(
          createWorkspaceLayoutWithExplorerSidebar().root,
          mainPaneId as string,
          ["tab-a", "tab-b"],
        );

        const nextRoot = insertSplit(
          root,
          mainPaneId as string,
          "tab-a",
          position,
          workspaceLayoutIds.createNodeId,
        );

        expectExistingPanesUnmoved(root, nextRoot);
      });
    }

    it("keeps every pane in place when splitPaneEmpty opens the first split pane", () => {
      workspaceLayoutIds.reset();
      const workspaceKey = createWorkspaceKey();
      const store = workspaceLayoutStore.getState();
      const before = createWorkspaceLayoutWithExplorerSidebar();
      const mainPaneId = collectAllPanes(before.root)[0]?.id;
      expect(mainPaneId).toBeTruthy();

      const newPaneId = store.splitPaneEmpty(workspaceKey, {
        targetPaneId: mainPaneId as string,
        position: "right",
      });

      expect(newPaneId).not.toBeNull();
      const after = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
      expectExistingPanesUnmoved(before.root, after.root);
    });
  });

  it("removePaneFromTree unwraps single-child groups and renormalizes siblings", () => {
    const root: SplitNode = {
      kind: "group",
      group: {
        id: "group-root",
        direction: "horizontal",
        sizes: [0.2, 0.8],
        children: [
          createPane({ id: "left", tabIds: ["tab-a"] }),
          {
            kind: "group",
            group: {
              id: "group-right",
              direction: "vertical",
              sizes: [0.5, 0.5],
              children: [
                createPane({ id: "top-right", tabIds: ["tab-b"] }),
                createPane({ id: "bottom-right", tabIds: ["tab-c"] }),
              ],
            },
          },
        ],
      },
    };

    const nextRoot = removePaneFromTree(root, "top-right");
    const nextGroup = expectGroup(nextRoot);

    expect(nextGroup.group.sizes).toEqual([0.2, 0.8]);
    expect(collectAllPanes(nextRoot).map((pane) => pane.id)).toEqual(["left", "bottom-right"]);
    expect(nextGroup.group.children[1]).toEqual(
      createPane({ id: "bottom-right", tabIds: ["tab-c"] }),
    );
  });

  it("removeTabFromTree collapses empty panes but keeps the final root pane", () => {
    const splitRoot: SplitNode = {
      kind: "group",
      group: {
        id: "group-root",
        direction: "horizontal",
        sizes: [0.5, 0.5],
        children: [
          createPane({ id: "left", tabIds: ["tab-a"] }),
          createPane({ id: "right", tabIds: ["tab-b"] }),
        ],
      },
    };

    const collapsed = removeTabFromTree(splitRoot, "tab-a");
    expect(collapsed).toEqual(createPane({ id: "right", tabIds: ["tab-b"] }));

    const singlePaneRoot = createPane({ id: "main", tabIds: ["tab-a"] });
    const emptied = removeTabFromTree(singlePaneRoot, "tab-a");
    expect(collectAllTabs(emptied)).toHaveLength(1);
    expect(collectAllTabs(emptied)[0]?.target).toEqual({ kind: "new_tab" });
  });
});

describe("workspace-layout-store actions", () => {
  // The main canvas draws a group's panes evenly unless the group has explicit sizes.
  it("gives a split pane the share asked for, out of the target's space only", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    store.showExplorerSidebar(workspaceKey);
    const explicitSizes = () =>
      Object.values(workspaceLayoutStore.getState().splitSizesByWorkspace[workspaceKey] ?? {});

    const right = store.splitPaneEmpty(workspaceKey, {
      targetPaneId: "main",
      position: "right",
      newPaneShare: 0.4,
    })!;

    expect(explicitSizes()).toEqual([[expect.closeTo(0.6), expect.closeTo(0.4)]]);

    store.splitPaneEmpty(workspaceKey, {
      targetPaneId: right,
      position: "right",
      newPaneShare: 0.5,
    });

    expect(explicitSizes()).toEqual([
      [expect.closeTo(0.6), expect.closeTo(0.2), expect.closeTo(0.2)],
    ]);
  });

  it("leaves a split with no share to be drawn evenly", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    store.showExplorerSidebar(workspaceKey);

    store.splitPaneEmpty(workspaceKey, { targetPaneId: "main", position: "right" });

    expect(workspaceLayoutStore.getState().splitSizesByWorkspace[workspaceKey]).toBeUndefined();
  });

  it("creates duplicate Changes instances while reveal keeps the first instance", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    const first = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "working_diff" },
      intent: "new",
    });
    const second = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "working_diff" },
      intent: "new",
    });

    expect(first).not.toBe(second);
    expect(
      collectAllTabs(workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey].root).filter(
        (tab) => tab.target.kind === "working_diff",
      ),
    ).toHaveLength(2);

    expect(
      store.openTab({
        workspaceKey: workspaceKey,
        target: { kind: "working_diff" },
        intent: "reveal",
      }),
    ).toBe(first);
  });

  it("creates duplicate Pull request instances explicitly", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    const first = store.openTab({ workspaceKey, target: { kind: "pull_request" }, intent: "new" });
    const second = store.openTab({ workspaceKey, target: { kind: "pull_request" }, intent: "new" });
    expect(first).not.toBe(second);
    expect(
      collectAllTabs(workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey].root).filter(
        (tab) => tab.target.kind === "pull_request",
      ),
    ).toHaveLength(2);
  });

  it("preserves same-kind state, clears cross-kind state, and accepts an explicit override", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    const file = store.openTab({
      workspaceKey,
      target: { kind: "file", path: "/repo/a.ts" },
      intent: "new",
    })!;
    const fileState: FileState = { treeVisible: true, treeWidth: 240 };
    store.setTabState(workspaceKey, file, fileState);
    const sameKind = store.replaceTab(workspaceKey, file, { kind: "file", path: "/repo/b.ts" });
    expect(sameKind).toBe(file);
    expect(
      collectAllTabs(workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey].root).find(
        (tab) => tab.tabId === sameKind,
      )?.state,
    ).toEqual(fileState);
    const crossKind = store.replaceTab(workspaceKey, sameKind!, { kind: "working_diff" });
    expect(
      collectAllTabs(workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey].root).find(
        (tab) => tab.tabId === crossKind,
      )?.state,
    ).toBeUndefined();
    const override: ChangesState = { ...defaultChangesState, treeVisible: true };
    const overridden = store.replaceTab(
      workspaceKey,
      crossKind!,
      { kind: "working_diff" },
      override,
    );
    expect(
      collectAllTabs(workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey].root).find(
        (tab) => tab.tabId === overridden,
      )?.state,
    ).toEqual(override);
  });

  it("keeps reused file tabs unique and focuses the matching split pane", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    const firstTabId = store.openTab({
      workspaceKey,
      target: { kind: "file", path: "src/a.ts" },
      intent: "reveal",
    })!;
    store.replaceTab(workspaceKey, firstTabId, { kind: "file", path: "src/b.ts" });
    const rightPaneId = store.splitPaneEmpty(workspaceKey, {
      targetPaneId: "main",
      position: "right",
    });
    if (!rightPaneId) throw new Error("Expected a right split pane");
    const rightTabId = store.openTab({
      workspaceKey,
      target: { kind: "file", path: "src/a.ts" },
      intent: "reveal",
      placement: { mode: "pane", paneId: rightPaneId },
    })!;

    store.openTab({
      workspaceKey,
      target: { kind: "file", path: "src/b.ts" },
      intent: "reveal",
    });
    store.focusTab(workspaceKey, rightTabId);

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    const fileTabs = collectAllTabs(layout.root).filter((tab) => tab.target.kind === "file");
    expect({
      fileTabCount: fileTabs.length,
      uniqueFileTabCount: new Set(fileTabs.map((tab) => tab.tabId)).size,
      fileTargets: fileTabs.map((tab) => tab.target),
      focusedPaneId: layout.focusedPaneId,
    }).toEqual({
      fileTabCount: 2,
      uniqueFileTabCount: 2,
      fileTargets: [
        { kind: "file", path: "src/b.ts" },
        { kind: "file", path: "src/a.ts" },
      ],
      focusedPaneId: rightPaneId,
    });
  });

  it("allocates distinct ids across retained tabs, sheets, and background opens", () => {
    const workspaceKey = createWorkspaceKey();
    const layoutStore = createWorkspaceLayoutStore(workspaceLayoutIds);
    const store = layoutStore.getState();
    const fileTabId = store.openTab({
      workspaceKey,
      target: { kind: "file", path: "src/a.ts" },
      intent: "reveal",
    })!;
    store.replaceTab(workspaceKey, fileTabId, { kind: "file", path: "src/b.ts" });
    layoutStore.setState({ layoutMode: "compact" });
    const sheetTabId = store.openTab({
      workspaceKey,
      target: { kind: "file", path: "src/a.ts" },
      intent: "reveal",
    })!;
    const selectedSheet = selectSheetTab(layoutStore.getState(), {
      workspaceKey,
      target: { kind: "file", path: "src/a.ts" },
    });
    expect(selectedSheet?.tab.tabId).toBe(sheetTabId);
    const backgroundTabId = store.openTab({
      workspaceKey,
      target: { kind: "file", path: "src/a.ts" },
      intent: "background",
    })!;

    expect(new Set([fileTabId, sheetTabId, backgroundTabId]).size).toBe(3);
    expect(layoutStore.getState().sheetsByWorkspace[workspaceKey]).toHaveLength(1);
    expect(
      collectAllTabs(layoutStore.getState().layoutByWorkspace[workspaceKey].root)
        .filter((tab) => tab.target.kind === "file")
        .map((tab) => tab.target),
    ).toEqual([
      { kind: "file", path: "src/b.ts" },
      { kind: "file", path: "src/a.ts" },
    ]);
  });

  it("keeps the tab instance when a panel receives a same-kind replacement", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    const tabId = store.openTab({
      workspaceKey,
      target: { kind: "working_diff", focusPath: "src/a.ts", focusRequestId: 1 },
      intent: "new",
    })!;
    const state: ChangesState = { ...defaultChangesState, collapsedFilePaths: ["src/a.ts"] };
    store.setTabState(workspaceKey, tabId, state);

    const replacementTabId = store.replaceTab(workspaceKey, tabId, {
      kind: "working_diff",
      focusPath: "src/b.ts",
      focusRequestId: 2,
    });
    const replacement = collectAllTabs(
      workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey].root,
    ).find((tab) => tab.tabId === tabId);

    expect(replacementTabId).toBe(tabId);
    expect(replacement).toMatchObject({
      tabId,
      target: { kind: "working_diff", focusPath: "src/b.ts", focusRequestId: 2 },
      state,
    });
  });

  it("keeps every local Changes field independent across explicit instances", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    const first = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "working_diff" },
      intent: "new",
    })!;
    const second = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "working_diff" },
      intent: "new",
    })!;
    const changed: ChangesState = {
      treeVisible: true,
      treeWidth: 320,
      collapsedFilePaths: ["a.ts"],
      collapsedFolderPaths: ["src"],
      commitsCollapsed: false,
    };
    store.setTabState(workspaceKey, first, changed);
    const tabs = collectAllTabs(
      workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey].root,
    );
    expect(tabs.find((tab) => tab.tabId === first)?.state).toEqual(changed);
    expect(tabs.find((tab) => tab.tabId === second)?.state).toEqual(undefined);
  });

  it("restores a revealed file's parent after local replacement", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    const parent = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "parent" },
      intent: "new",
    })!;
    const file = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/a.ts", lineStart: 1 },
      intent: "new",
    })!;
    store.setTabState(workspaceKey, file, {
      treeVisible: true,
      treeWidth: 300,
    });
    expect(
      store.openTab({
        workspaceKey: workspaceKey,
        target: { kind: "file", path: "/repo/a.ts", lineStart: 9 },
        intent: "reveal",
        placement: undefined,
        parentTabId: parent,
      }),
    ).toBe(file);
    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(collectAllTabs(layout.root).find((tab) => tab.tabId === file)).toMatchObject({
      target: { path: "/repo/a.ts", lineStart: 9 },
      state: { ...defaultFileState, treeVisible: true, treeWidth: 300 },
    });
    expect(layout.parentTabIdByTabId?.[file]).toBe(parent);

    const replacement = store.replaceTab(
      workspaceKey,
      file,
      { kind: "file", path: "/repo/b.ts" },
      { ...defaultFileState, treeVisible: true, treeWidth: 300 },
    );
    expect(replacement).toBe(file);
    const replacedLayout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(replacedLayout.parentTabIdByTabId?.[file]).toBe(parent);

    store.closeTab(workspaceKey, replacement as string);
    expect(
      findPaneById(workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey].root, "main")
        ?.focusedTabId,
    ).toBe(parent);
  });

  it("keeps existing child edges attached to a replacement tab", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    const replaced = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "pull_request" },
      intent: "new",
    })!;
    const child = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/a.ts" },
      intent: "reveal",
      parentTabId: replaced,
    })!;
    const unrelatedParent = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "draft", draftId: "unrelated" },
      intent: "new",
    })!;
    const unrelatedChild = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/unrelated.ts" },
      intent: "reveal",
      parentTabId: unrelatedParent,
    })!;

    const replacement = store.replaceTab(
      workspaceKey,
      replaced,
      { kind: "file", path: "/repo/b.ts" },
      { ...defaultFileState, treeVisible: true },
    )!;
    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];

    expect(layout.parentTabIdByTabId?.[child]).toBe(replacement);
    expect(layout.parentTabIdByTabId?.[unrelatedChild]).toBe(unrelatedParent);
    expect(Object.entries(layout.parentTabIdByTabId ?? {}).flat()).not.toContain(replaced);

    store.focusTab(workspaceKey, child);
    store.closeTab(workspaceKey, child);
    expect(
      findPaneById(workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey].root, "main")
        ?.focusedTabId,
    ).toBe(replacement);
  });

  it("reveals provider children through the child capability in a compact pane", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    const parent = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "parent" },
      intent: "new",
    })!;
    const target = {
      kind: "provider_subagent" as const,
      parentAgentId: "parent",
      subagentId: "provider-child",
    };
    const compactPanePlacement = { mode: "pane" as const, paneId: "main" };

    const child = store.openTab({
      workspaceKey: workspaceKey,
      target: target,
      intent: "reveal",
      parentTabId: parent,
      placement: compactPanePlacement,
    })!;
    expect(
      store.openTab({
        workspaceKey: workspaceKey,
        target: target,
        intent: "reveal",
        parentTabId: parent,
        placement: compactPanePlacement,
      }),
    ).toBe(child);
    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneContainingTab(layout.root, child)?.id).toBe("main");
    expect(layout.parentTabIdByTabId?.[child]).toBe(parent);

    store.closeTab(workspaceKey, child);
    expect(
      findPaneById(workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey].root, "main")
        ?.focusedTabId,
    ).toBe(parent);
  });

  it("replaces only the supplied file slot and carries its state", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    const preserved = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/a.ts" },
      intent: "new",
    });
    const local = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/b.ts" },
      intent: "new",
    });

    const replacement = store.replaceTab(
      workspaceKey,
      local as string,
      { kind: "file", path: "/repo/a.ts" },
      { ...defaultFileState, treeVisible: true, treeWidth: 280 },
    );

    const tabs = collectAllTabs(
      workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey].root,
    );
    expect(replacement).not.toBe(preserved);
    expect(tabs.find((tab) => tab.tabId === preserved)?.target).toEqual({
      kind: "file",
      path: "/repo/a.ts",
    });
    expect(tabs.find((tab) => tab.tabId === replacement)?.state).toEqual({
      ...defaultFileState,
      treeVisible: true,
      treeWidth: 280,
    });
  });
  beforeEach(() => {
    workspaceLayoutIds.reset();
    workspaceLayoutStore.setState({
      layoutByWorkspace: {},
      splitSizesByWorkspace: {},
      pinnedAgentIdsByWorkspace: {},
      hiddenAgentIdsByWorkspace: {},
      focusRestorationByWorkspace: {},
      explorerSidebarPaneIdByWorkspace: {},
    });
  });

  it("replaces a pane's sole New tab when real content opens", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    const initialLayout = createWorkspaceLayoutWithExplorerSidebar();
    workspaceLayoutStore.setState({ layoutByWorkspace: { [workspaceKey]: initialLayout } });
    const initialMainTabId = findPaneById(initialLayout.root, "main")?.focusedTabId;

    const agentTabId = store.openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "background",
    });

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneById(layout.root, "main")?.tabIds).toEqual([agentTabId]);
    expect(findPaneById(layout.root, "main")?.focusedTabId).toBe(agentTabId);
    expect(collectTabIds(layout.root)).not.toContain(initialMainTabId);
  });

  it("keeps a New tab's random identity when its launcher selects content", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    const initialLayout = createWorkspaceLayoutWithExplorerSidebar();
    workspaceLayoutStore.setState({ layoutByWorkspace: { [workspaceKey]: initialLayout } });
    const newTabId = findPaneById(initialLayout.root, "main")?.focusedTabId as string;

    const resultTabId = store.replaceTab(workspaceKey, newTabId, { kind: "files" });

    expect(resultTabId).toBe(newTabId);
    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneById(layout.root, "main")?.tabIds).toEqual([newTabId]);
    expect(collectAllTabs(layout.root).find((tab) => tab.tabId === newTabId)?.target).toEqual({
      kind: "files",
    });
  });

  it("closes a split through its sole New tab but keeps the final visible split", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    store.openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
    });
    useWorkspaceLayoutIds("new-pane", "new-group");
    const splitPaneId = store.splitPaneEmpty(workspaceKey, {
      targetPaneId: "main",
      position: "right",
    }) as string;
    const splitNewTabId = findPaneById(
      workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey].root,
      splitPaneId,
    )?.focusedTabId as string;

    store.closeTab(workspaceKey, splitNewTabId);

    let layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneById(layout.root, splitPaneId)).toBeNull();
    store.closeTab(workspaceKey, findPaneById(layout.root, "main")?.focusedTabId as string);
    layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    const finalNewTabId = findPaneById(layout.root, "main")?.focusedTabId as string;
    const before = layout;

    store.closeTab(workspaceKey, finalNewTabId);

    expect(workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey]).toBe(before);
  });

  it.each(["hideExplorerSidebar", "showExplorerSidebar"] as const)(
    "retains the last ordinary split after %s",
    (setExplorerVisibility) => {
      const workspaceKey = createWorkspaceKey();
      const store = workspaceLayoutStore.getState();
      const tabId = store.openTab({
        workspaceKey,
        target: { kind: "draft", draftId: "draft-origin" },
        intent: "new",
      }) as string;
      store[setExplorerVisibility](workspaceKey);
      const splitPaneId = store.splitPaneEmpty(workspaceKey, {
        targetPaneId: "main",
        position: "right",
      }) as string;
      store.moveTabToPane(workspaceKey, tabId, splitPaneId);
      expect(
        findPaneById(workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey].root, "main"),
      ).toBeNull();

      store.closeTab(workspaceKey, tabId);

      const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
      expect(
        collectAllPanes(layout.root)
          .filter((pane) => pane.id !== "explorer")
          .map((pane) => pane.id),
      ).toEqual([splitPaneId]);
      expect(findPaneById(layout.root, splitPaneId)?.tabIds).toHaveLength(1);
      expect(layout.focusedPaneId).toBe(splitPaneId);
    },
  );

  it.each(["explorer", "pane_generated_explorer"])(
    "restores an ordinary pane beside saved hidden %s without losing tabs",
    async (explorerId) => {
      const workspaceKey = createWorkspaceKey();
      const saved = createPane({
        id: explorerId,
        hidden: true,
        tabIds: ["files", "draft_saved"],
        targetsByTabId: { files: { kind: "files" } },
        stateByTabId: { draft_saved: { savedContent: "preserve me" } },
      });
      await AsyncStorage.setItem(
        "workspace-layout-state",
        JSON.stringify({
          version: 2,
          state: {
            layoutByWorkspace: { [workspaceKey]: { root: saved, focusedPaneId: null } },
            explorerPaneIdByWorkspace: { [workspaceKey]: explorerId },
          },
        }),
      );
      const restored = createWorkspaceLayoutStore(createDeterministicWorkspaceLayoutIds());
      await restored.persist.rehydrate();
      const state = restored.getState();
      const layout = state.layoutByWorkspace[workspaceKey];
      expect(collectAllPanes(layout.root).map((pane) => pane.id)).toEqual(["main"]);
      expect(layout.focusedPaneId).toBe("main");
      expect(findPaneById(layout.root, explorerId)).toEqual(
        saved.kind === "pane" ? saved.pane : null,
      );
      expect(state.explorerSidebarPaneIdByWorkspace[workspaceKey]).toBe(explorerId);
      const snapshot = {
        agentsHydrated: true,
        terminalsHydrated: true,
        activeAgentIds: [],
        autoOpenAgentIds: [],
        standaloneTerminalIds: [],
      };
      state.reconcileTabs(workspaceKey, snapshot);
      const afterFirstReconcile = restored.getState().layoutByWorkspace[workspaceKey];
      state.reconcileTabs(workspaceKey, snapshot);
      expect(restored.getState().layoutByWorkspace[workspaceKey]).toEqual(afterFirstReconcile);
      expect(
        collectAllTabs(afterFirstReconcile.root).filter((tab) => tab.target.kind === "draft"),
      ).toHaveLength(1);
      expect(
        collectAllTabs(afterFirstReconcile.root).find((tab) => tab.tabId === "draft_saved")?.state,
      ).toEqual({ savedContent: "preserve me" });
    },
  );

  it("reveals a saved hidden ordinary pane without replacing its content", async () => {
    const workspaceKey = createWorkspaceKey();
    const saved = createPane({
      id: "pane_saved_ordinary",
      hidden: true,
      tabIds: ["draft_saved"],
      stateByTabId: { draft_saved: { savedContent: "preserve me" } },
    });
    await AsyncStorage.setItem(
      "workspace-layout-state",
      JSON.stringify({
        version: 2,
        state: {
          layoutByWorkspace: { [workspaceKey]: { root: saved, focusedPaneId: null } },
        },
      }),
    );
    const restored = createWorkspaceLayoutStore(createDeterministicWorkspaceLayoutIds());
    await restored.persist.rehydrate();
    const layout = restored.getState().layoutByWorkspace[workspaceKey];
    expect(collectAllPanes(layout.root).map((pane) => pane.id)).toEqual(["pane_saved_ordinary"]);
    expect(layout.focusedPaneId).toBe("pane_saved_ordinary");
    expect(findPaneById(layout.root, "pane_saved_ordinary")?.tabIds).toEqual(["draft_saved"]);
    expect(collectAllTabs(layout.root).find((tab) => tab.tabId === "draft_saved")?.state).toEqual({
      savedContent: "preserve me",
    });
  });

  it("migrates legacy layouts to include the hidden registered explorer pane", async () => {
    const legacyLayout = createDefaultLayout();
    await AsyncStorage.setItem(
      "workspace-layout-state",
      JSON.stringify({
        state: { layoutByWorkspace: { legacy: legacyLayout } },
        version: 1,
      }),
    );
    const restored = createWorkspaceLayoutStore(createDeterministicWorkspaceLayoutIds());

    await restored.persist.rehydrate();

    const state = restored.getState();
    const layout = state.layoutByWorkspace.legacy;
    const explorerSidebarPaneId = state.explorerSidebarPaneIdByWorkspace.legacy;
    expect(findPaneById(layout.root, "main")).toBeTruthy();
    expect(explorerSidebarPaneId).toBeTruthy();
    const explorerPane = findPaneById(layout.root, explorerSidebarPaneId);
    expect(explorerPane?.hidden).toBe(true);
    const tabsById = new Map(collectAllTabs(layout.root).map((tab) => [tab.tabId, tab]));
    expect(explorerPane?.tabIds.map((tabId) => tabsById.get(tabId)?.target)).toEqual([
      { kind: "files" },
      { kind: "changes_tree" },
    ]);
    expect(restored.getState().splitSizesByWorkspace).toEqual({});
    await expect(AsyncStorage.getItem("workspace-layout-state")).resolves.not.toBeNull();
  });

  it("restores a layout saved before the Side panel rename, PR bookkeeping and all", async () => {
    const savedLayout = createWorkspaceLayoutWithExplorerSidebar();
    await AsyncStorage.setItem(
      "workspace-layout-state",
      JSON.stringify({
        state: {
          layoutByWorkspace: { renamed: savedLayout },
          explorerPaneIdByWorkspace: { renamed: "explorer" },
          acknowledgedPullRequestByWorkspace: { renamed: "url:https://example.test/pulls/1" },
        },
        version: 1,
      }),
    );
    const restored = createWorkspaceLayoutStore(createDeterministicWorkspaceLayoutIds());

    await restored.persist.rehydrate();

    const state = restored.getState();
    expect(state.layoutByWorkspace.renamed).toBeTruthy();
    expect(state.explorerSidebarPaneIdByWorkspace.renamed).toBe("explorer");
  });

  it("persists first-class pane targets, visibility, and focus", async () => {
    await AsyncStorage.removeItem("workspace-layout-state");
    const workspaceKey = createWorkspaceKey();
    const source = createWorkspaceLayoutStore(createDeterministicWorkspaceLayoutIds());
    await source.persist.rehydrate();

    source.getState().openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
    });
    const focusedAgentTabId = source.getState().openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "agent-2" },
      intent: "reveal",
    });
    const explorerSidebarPaneId = source.getState().showExplorerSidebar(workspaceKey);
    expect(explorerSidebarPaneId).toBeTruthy();
    source
      .getState()
      .openTab({ workspaceKey: workspaceKey, target: { kind: "files" }, intent: "reveal" });
    source.getState().openTab({
      workspaceKey: workspaceKey,
      target: { kind: "pull_request" },
      intent: "background",
      placement: { mode: "prefer", paneId: explorerSidebarPaneId as string },
    });
    source.getState().hideExplorerSidebar(workspaceKey);

    await vi.waitFor(async () => {
      expect(await AsyncStorage.getItem("workspace-layout-state")).not.toBeNull();
    });

    const restored = createWorkspaceLayoutStore(createDeterministicWorkspaceLayoutIds());
    await restored.persist.rehydrate();
    const state = restored.getState();
    const layout = state.layoutByWorkspace[workspaceKey];

    expect(layout.focusedPaneId).toBe("main");
    expect(findPaneById(layout.root, "main")?.focusedTabId).toBe(focusedAgentTabId);
    expect(findPaneById(layout.root, explorerSidebarPaneId)?.hidden).toBe(true);
    expect(collectAllTabs(layout.root).map((tab) => tab.target.kind)).toEqual([
      "agent",
      "agent",
      "files",
      "changes_tree",
      "pull_request",
    ]);
    expect(state.explorerSidebarPaneIdByWorkspace[workspaceKey]).toBe(explorerSidebarPaneId);
  });

  it("persists and rehydrates independent Changes state through validated storage", async () => {
    await AsyncStorage.removeItem("workspace-layout-state");
    const workspaceKey = createWorkspaceKey();
    const source = createWorkspaceLayoutStore(createDeterministicWorkspaceLayoutIds());
    await source.persist.rehydrate();
    const first = source
      .getState()
      .openTab({ workspaceKey: workspaceKey, target: { kind: "working_diff" }, intent: "new" })!;
    const second = source
      .getState()
      .openTab({ workspaceKey: workspaceKey, target: { kind: "working_diff" }, intent: "new" })!;
    const firstState: ChangesState = {
      treeVisible: true,
      treeWidth: 320,
      collapsedFilePaths: ["src/a.ts"],
      collapsedFolderPaths: ["src"],
      commitsCollapsed: false,
    };
    const secondState: ChangesState = {
      treeVisible: false,
      collapsedFilePaths: ["README.md"],
      collapsedFolderPaths: ["docs"],
      commitsCollapsed: true,
    };
    source.getState().setTabState(workspaceKey, first, firstState);
    source.getState().setTabState(workspaceKey, second, secondState);

    await vi.waitFor(async () => {
      const persisted = await AsyncStorage.getItem("workspace-layout-state");
      expect(persisted).not.toBeNull();
      const root = JSON.parse(persisted ?? "{}").state.layoutByWorkspace[workspaceKey].root;
      expect(collectTabIds(root)).toEqual([first, second, "files", "changes_tree"]);
    });

    const restored = createWorkspaceLayoutStore(createDeterministicWorkspaceLayoutIds());
    await restored.persist.rehydrate();
    const tabs = collectAllTabs(restored.getState().layoutByWorkspace[workspaceKey].root);
    expect(tabs.find((tab) => tab.tabId === first)?.state).toEqual(firstState);
    expect(tabs.find((tab) => tab.tabId === second)?.state).toEqual(secondState);
  });

  it("leaves an Explorer background tab in the only other pane instead of emptying it", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    const setupTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "setup", workspaceId: WORKSPACE_ID },
      intent: "reveal",
      placement: { mode: "pane", paneId: "main" },
    });

    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "setup", workspaceId: WORKSPACE_ID },
      intent: "background",
      placement: { mode: "prefer", paneId: "explorer" },
    });

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneContainingTab(layout.root, setupTabId as string)?.id).toBe("main");
    expect(findPaneById(layout.root, "main")).toBeTruthy();
    expect(findPaneById(layout.root, "explorer")?.hidden).toBe(true);
    expect(layout.focusedPaneId).toBe("main");
  });

  it("keeps ambient entity tabs out of Explorer after a background tab lands there", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "pull_request" },
      intent: "background",
      placement: { mode: "prefer", paneId: "explorer" },
    });
    store.focusPane(workspaceKey, "explorer");
    const agentTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
    });

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(agentTabId).toBeTruthy();
    expect(findPaneContainingTab(layout.root, agentTabId as string)?.id).toBe("main");
    expect(layout.focusedPaneId).toBe("main");
  });

  it("places a background terminal tab in Explorer without stealing workspace focus", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
    });
    store.showExplorerSidebar(workspaceKey);

    const terminalTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "terminal",
        terminalId: "terminal-1",
      },
      intent: "background",
      placement: { mode: "pane", paneId: "explorer" },
    });

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneContainingTab(layout.root, terminalTabId as string)?.id).toBe("explorer");
    expect(layout.focusedPaneId).toBe("main");
  });

  it("places a background setup tab in the main pane without moving focus", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    store.openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
    });
    const setupTabId = store.openTab({
      workspaceKey,
      target: { kind: "setup", workspaceId: WORKSPACE_ID },
      intent: "background",
      placement: { mode: "prefer", paneId: "main" },
    });

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneContainingTab(layout.root, setupTabId as string)?.id).toBe("main");
    expect(layout.focusedPaneId).toBe("main");
  });

  it("keeps a failed setup tab out of the focused Explorer when main was removed", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    workspaceLayoutStore.setState((state) => ({
      layoutByWorkspace: {
        ...state.layoutByWorkspace,
        [workspaceKey]: normalizeLayout({
          root: {
            kind: "group",
            group: {
              id: "root",
              direction: "horizontal",
              sizes: [0.5, 0.5],
              children: [
                createPane({ id: "secondary", tabIds: [] }),
                createPane({ id: "explorer", tabIds: [] }),
              ],
            },
          },
          focusedPaneId: "explorer",
        }),
      },
      explorerSidebarPaneIdByWorkspace: {
        ...state.explorerSidebarPaneIdByWorkspace,
        [workspaceKey]: "explorer",
      },
    }));

    const setupTabId = store.openTab({
      workspaceKey,
      target: { kind: "setup", workspaceId: WORKSPACE_ID },
      intent: "background",
      placement: { mode: "prefer", paneId: "main" },
    });

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneContainingTab(layout.root, setupTabId as string)?.id).toBe("secondary");
    expect(layout.focusedPaneId).toBe("secondary");
  });

  it("keeps ambient browser opens out of the focused explorer pane", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "browser", browserId: "browser-1" },
      intent: "reveal",
    });
    store.focusPane(workspaceKey, "explorer");

    const browserTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "browser",
        browserId: "browser-2",
      },
      intent: "reveal",
    });

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneContainingTab(layout.root, browserTabId as string)?.id).toBe("main");
    expect(layout.focusedPaneId).toBe("main");
  });

  it("keeps ambient draft opens out of the focused explorer pane", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
    });
    store.focusPane(workspaceKey, "explorer");

    const draftTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "draft", draftId: "draft-1" },
      intent: "reveal",
    });

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneContainingTab(layout.root, draftTabId as string)?.id).toBe("main");
    expect(layout.focusedPaneId).toBe("main");
  });

  it("routes an unsupported explicit Explorer placement to main", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
    });

    const setupTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "setup", workspaceId: "workspace-1" },
      intent: "reveal",
      placement: { mode: "pane", paneId: "explorer" },
    });

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneContainingTab(layout.root, setupTabId as string)?.id).toBe("main");
    expect(layout.focusedPaneId).toBe("main");
  });

  it("keeps focused placement in main because Explorer is not workspace focus", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
    });
    store.focusPane(workspaceKey, "explorer");

    const terminalTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "terminal", terminalId: "terminal-1" },
      intent: "reveal",
      placement: FOCUSED_PANE_PLACEMENT,
    });

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneContainingTab(layout.root, terminalTabId as string)?.id).toBe("main");
    expect(layout.focusedPaneId).toBe("main");
  });

  it("keeps an existing user-created entity tab in its original pane", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    const terminalTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "terminal",
        terminalId: "terminal-1",
      },
      intent: "background",
    });
    store.showExplorerSidebar(workspaceKey);

    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "terminal", terminalId: "terminal-1" },
      intent: "reveal",
      placement: FOCUSED_PANE_PLACEMENT,
    });

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneContainingTab(layout.root, terminalTabId as string)?.id).toBe("main");
    expect(findPaneById(layout.root, "main")).toBeTruthy();
    expect(layout.focusedPaneId).toBe("main");
  });

  it("defers terminal reconciliation while a user terminal is being created", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    store.showExplorerSidebar(workspaceKey);

    store.reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: [],
      autoOpenAgentIds: [],
      knownTerminalIds: ["terminal-1"],
      standaloneTerminalIds: ["terminal-1"],
      hasActivePendingTerminalCreate: true,
    });

    let layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneContainingTab(layout.root, "terminal_terminal-1")).toBeNull();

    store.reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: [],
      autoOpenAgentIds: [],
      knownTerminalIds: ["terminal-1"],
      standaloneTerminalIds: ["terminal-1"],
    });

    layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneContainingTab(layout.root, "terminal_terminal-1")?.id).toBe("main");
  });

  it("keeps non-entity tabs in the focused explorer pane", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
    });
    store.focusPane(workspaceKey, "explorer");

    const filesTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "files" },
      intent: "reveal",
    });

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneContainingTab(layout.root, filesTabId as string)?.id).toBe("explorer");
  });

  it("keeps an agent where the user moved it in Explorer", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    const agentTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
    });
    store.showExplorerSidebar(workspaceKey);
    store.moveTabToPane(workspaceKey, agentTabId as string, "explorer");
    store.focusPane(workspaceKey, "main");

    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
    });

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneContainingTab(layout.root, agentTabId as string)?.id).toBe("explorer");
    expect(layout.focusedPaneId).toBe("main");
  });

  it.each([
    { kind: "file", path: "src/app.ts" } as const,
    { kind: "working_diff" } as const,
    { kind: "commit_diff", sha: "abc1234" } as const,
  ])("allows $kind tabs to move into Explorer", (target) => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    const tabId = store.openTab({ workspaceKey, target, intent: "reveal" });

    store.showExplorerSidebar(workspaceKey);
    store.moveTabToPane(workspaceKey, tabId as string, "explorer");

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneContainingTab(layout.root, tabId as string)?.id).toBe("explorer");
  });

  it("keeps reconcile auto-opened agents out of the focused explorer pane", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
    });
    store.focusPane(workspaceKey, "explorer");

    store.reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: ["agent-1", "agent-2"],
      autoOpenAgentIds: ["agent-1", "agent-2"],
      standaloneTerminalIds: [],
    });

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneContainingTab(layout.root, "agent_agent-2")?.id).toBe("main");
    expect(layout.focusedPaneId).toBe("main");
  });

  it("opens auto-opened agent tabs in the order the snapshot lists them", () => {
    const workspaceKey = createWorkspaceKey();

    workspaceLayoutStore.getState().reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: ["agent-z", "agent-a", "agent-m"],
      autoOpenAgentIds: ["agent-z", "agent-a", "agent-m"],
      standaloneTerminalIds: [],
    });

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    const agentTabIds = collectAllTabs(layout.root)
      .filter((tab) => tab.target.kind === "agent")
      .map((tab) => tab.tabId);
    expect(agentTabIds).toEqual(["agent_agent-z", "agent_agent-a", "agent_agent-m"]);
  });

  it("opens an Explorer-supported tab there when Explorer is the only pane", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    workspaceLayoutStore.setState((state) => ({
      layoutByWorkspace: {
        ...state.layoutByWorkspace,
        [workspaceKey]: normalizeLayout({
          root: createPane({ id: "explorer", tabIds: [] }),
          focusedPaneId: "explorer",
        }),
      },
      explorerSidebarPaneIdByWorkspace: {
        ...state.explorerSidebarPaneIdByWorkspace,
        [workspaceKey]: "explorer",
      },
    }));

    const terminalTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "terminal", terminalId: "terminal-1" },
      intent: "reveal",
    });

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneContainingTab(layout.root, terminalTabId as string)?.id).toBe("explorer");
  });

  it("keeps setup in main when Explorer is hidden", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    const agentTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
    });

    const tabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "setup", workspaceId: WORKSPACE_ID },
      intent: "background",
      placement: { mode: "prefer", paneId: "explorer" },
    });

    const state = workspaceLayoutStore.getState();
    const layout = state.layoutByWorkspace[workspaceKey];
    const explorerSidebarPaneId =
      state.explorerSidebarPaneIdByWorkspace[workspaceKey] ?? "explorer";
    expect(tabId).toBe("setup_ws-main");
    expect(layout.focusedPaneId).toBe("main");
    expect(findPaneById(layout.root, explorerSidebarPaneId)?.hidden).toBe(true);
    expect(findPaneById(layout.root, "main")?.focusedTabId).toBe(agentTabId);
    expect(findPaneContainingTab(layout.root, tabId!)?.id).toBe("main");
  });

  it("opens file content in Explorer when explicitly preferred there", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    const paneId = store.showExplorerSidebar(workspaceKey) as string;
    const tabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/worktree/a.ts" },
      intent: "reveal",
      parentTabId: "agent_agent-a",
      placement: { mode: "prefer", paneId },
    });
    const createdState = workspaceLayoutStore.getState();
    const explorerSidebarPaneId = createdState.explorerSidebarPaneIdByWorkspace[workspaceKey];

    expect(explorerSidebarPaneId).toBe("explorer");
    expect(
      findPaneContainingTab(createdState.layoutByWorkspace[workspaceKey].root, tabId!)?.id,
    ).toBe("explorer");
    expect(collectAllTabs(createdState.layoutByWorkspace[workspaceKey].root)).toContainEqual({
      tabId,
      target: { kind: "file", path: "/repo/worktree/a.ts" },
      createdAt: expect.any(Number),
    });

    store.hideExplorerSidebar(workspaceKey);
    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/worktree/b.ts" },
      intent: "reveal",
      placement: { mode: "prefer", paneId: store.showExplorerSidebar(workspaceKey) as string },
    });
    const revealedLayout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];

    expect(findPaneById(revealedLayout.root, explorerSidebarPaneId)?.hidden).toBeUndefined();
    expect(findPaneContainingTab(revealedLayout.root, "file_/repo/worktree/b.ts")?.id).toBe(
      "explorer",
    );
  });

  it("leaves a canonical duplicate file tab where the user placed it in Explorer", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    useWorkspaceLayoutIds("explorer");
    const paneId = store.showExplorerSidebar(workspaceKey) as string;
    const tabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/worktree/a.ts" },
      intent: "reveal",
      placement: { mode: "pane", paneId },
    });
    store.hideExplorerSidebar(workspaceKey);

    store.showExplorerSidebar(workspaceKey);
    const duplicateTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/worktree/a.ts", lineStart: 12 },
      intent: "reveal",
      parentTabId: "agent_agent-a",
      placement: { mode: "prefer", paneId },
    });
    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];

    expect(duplicateTabId).toBe(tabId);
    expect(collectAllTabs(layout.root).filter((tab) => tab.tabId === tabId)).toHaveLength(1);
    expect(findPaneContainingTab(layout.root, tabId as string)?.id).toBe("explorer");
    expect(findPaneById(layout.root, paneId)?.hidden).toBeUndefined();
    expect(layout.focusedPaneId).toBe("main");
    expect(findPaneById(layout.root, paneId)?.focusedTabId).toBe(tabId);
  });

  it("restores workspace and agent plugin panel targets", async () => {
    const workspaceTarget = {
      kind: "plugin",
      pluginId: "review",
      panelId: "summary",
      context: "workspace",
    };
    const agentTarget = {
      kind: "plugin",
      pluginId: "review",
      panelId: "details",
      context: "agent",
      agentId: "agent-1",
    };
    await AsyncStorage.setItem(
      "workspace-layout-state",
      JSON.stringify({
        state: {
          layoutByWorkspace: {
            workspace: {
              root: {
                kind: "pane",
                pane: {
                  id: "main",
                  tabIds: ["workspace-panel", "agent-panel"],
                  focusedTabId: "agent-panel",
                  tabs: [
                    { tabId: "workspace-panel", target: workspaceTarget, createdAt: 1 },
                    { tabId: "agent-panel", target: agentTarget, createdAt: 2 },
                  ],
                },
              },
              focusedPaneId: "main",
            },
          },
          splitSizesByWorkspace: {},
        },
        version: 1,
      }),
    );
    const restored = createWorkspaceLayoutStore(createDeterministicWorkspaceLayoutIds());

    await restored.persist.rehydrate();

    const layout = restored.getState().layoutByWorkspace.workspace;
    expect(layout && collectContentTabs(layout.root).map((tab) => tab.target)).toEqual([
      workspaceTarget,
      agentTarget,
    ]);
  });

  it("opens tabs into the focused pane and focuses duplicate opens instead of creating them", () => {
    useWorkspaceLayoutIds("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    const firstTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "file",
        path: "/repo/worktree/a.ts",
      },
      intent: "reveal",
    });
    const secondTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "file",
        path: "/repo/worktree/b.ts",
      },
      intent: "reveal",
    });
    const splitPaneId = store.splitPane(workspaceKey, {
      tabId: secondTabId!,
      targetPaneId: "main",
      position: "right",
    });

    expect(splitPaneId).toBe("pane_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");

    store.focusPane(workspaceKey, "main");
    const duplicateTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "file",
        path: "/repo/worktree/b.ts",
      },
      intent: "reveal",
    });
    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];

    expect(firstTabId).toBe("file_/repo/worktree/a.ts");
    expect(secondTabId).toBe("file_/repo/worktree/b.ts");
    expect(duplicateTabId).toBe(secondTabId);
    expect(layout.focusedPaneId).toBe("pane_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
    expect(collectContentTabs(layout.root).map((tab) => tab.tabId)).toEqual([
      "file_/repo/worktree/a.ts",
      "file_/repo/worktree/b.ts",
    ]);
  });

  it("updates an existing file tab when opening the same path at a new line range", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    const firstTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "file",
        path: "/repo/worktree/a.ts",
        lineStart: 5,
      },
      intent: "reveal",
    });
    const secondTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "file",
        path: "/repo/worktree/a.ts",
        lineStart: 10,
        lineEnd: 12,
      },
      intent: "reveal",
    });
    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];

    expect(firstTabId).toBe("file_/repo/worktree/a.ts");
    expect(secondTabId).toBe(firstTabId);
    expect(collectContentTabs(layout.root)).toEqual([
      {
        tabId: "file_/repo/worktree/a.ts",
        target: {
          kind: "file",
          path: "/repo/worktree/a.ts",
          lineStart: 10,
          lineEnd: 12,
        },
        createdAt: expect.any(Number),
      },
    ]);
  });

  it("openTab background intent inserts a tab without stealing focus", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    const agentTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
    });
    const setupTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "setup",
        workspaceId: "ws-main",
      },
      intent: "background",
    });
    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    const pane = findPaneById(layout.root, "main")!;

    expect(agentTabId).toBe("agent_agent-1");
    expect(setupTabId).toBe("setup_ws-main");
    expect(pane.tabIds).toEqual([agentTabId, setupTabId]);
    expect(pane.focusedTabId).toBe(agentTabId);
    expect(layout.focusedPaneId).toBe("main");
  });

  it("openTab background intent on an existing target is a no-op", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    const firstTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "file",
        path: "/repo/worktree/a.ts",
      },
      intent: "reveal",
    });
    const secondTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "file",
        path: "/repo/worktree/b.ts",
      },
      intent: "reveal",
    });
    const duplicateTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "file",
        path: "/repo/worktree/a.ts",
      },
      intent: "background",
    });
    const layoutAfter = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    const pane = findPaneById(layoutAfter.root, "main")!;

    expect(duplicateTabId).toBe(firstTabId);
    expect(pane.tabIds).toEqual([firstTabId, secondTabId]);
    expect(pane.focusedTabId).toBe(secondTabId);
  });

  it("closing a focused middle tab selects the tab to its right", () => {
    const workspaceKey = createWorkspaceKey();
    const firstTabId = "draft-1";
    const closedTabId = "draft-2";
    const rightTabId = "draft-3";

    workspaceLayoutStore.setState((state) => ({
      ...state,
      layoutByWorkspace: {
        ...state.layoutByWorkspace,
        [workspaceKey]: {
          root: createPane({
            id: "main",
            tabIds: [firstTabId, closedTabId, rightTabId],
            focusedTabId: closedTabId,
          }),
          focusedPaneId: "main",
        },
      },
    }));

    workspaceLayoutStore.getState().closeTab(workspaceKey, closedTabId);
    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    const pane = findPaneById(layout.root, "main")!;

    expect(pane.tabIds).toEqual([firstTabId, rightTabId]);
    expect(pane.focusedTabId).toBe(rightTabId);
  });

  it("closing a focused child tab returns to its parent before using tab-strip order", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    const parentTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "draft",
        draftId: "draft-parent",
      },
      intent: "reveal",
    });
    const childTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "draft", draftId: "draft-child" },
      intent: "reveal",
      parentTabId: parentTabId!,
    });
    const rightTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "draft",
        draftId: "draft-right",
      },
      intent: "reveal",
    });
    store.focusTab(workspaceKey, childTabId!);

    workspaceLayoutStore.getState().closeTab(workspaceKey, childTabId!);
    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    const pane = findPaneById(layout.root, "main")!;

    expect(pane.tabIds).toEqual([parentTabId, rightTabId]);
    expect(pane.focusedTabId).toBe(parentTabId);
  });

  describe("closing a tab in a split that still has tabs", () => {
    function openSplitWorkspace() {
      const workspaceKey = createWorkspaceKey();
      const store = workspaceLayoutStore.getState();
      const agentTabId = store.openTab({
        workspaceKey,
        target: { kind: "draft", draftId: "left-agent" },
        intent: "reveal",
      })!;
      const newChatTabId = store.openTab({
        workspaceKey,
        target: { kind: "draft", draftId: "left-new-chat" },
        intent: "reveal",
      })!;
      const rightPaneId = store.splitPaneEmpty(workspaceKey, {
        targetPaneId: "main",
        position: "right",
      });
      if (!rightPaneId) throw new Error("Expected a right split pane");
      const notesTabId = store.openTab({
        workspaceKey,
        target: { kind: "draft", draftId: "right-notes" },
        intent: "reveal",
        placement: { mode: "pane", paneId: rightPaneId },
        parentTabId: agentTabId,
      })!;
      const reportTabId = store.openTab({
        workspaceKey,
        target: { kind: "draft", draftId: "right-report" },
        intent: "reveal",
        placement: { mode: "pane", paneId: rightPaneId },
      })!;
      const read = () => {
        const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
        return {
          focusedPaneId: layout.focusedPaneId,
          leftSelected: findPaneById(layout.root, "main")?.focusedTabId,
          rightSelected: findPaneById(layout.root, rightPaneId)?.focusedTabId,
          rightTabIds: findPaneById(layout.root, rightPaneId)?.tabIds,
        };
      };
      return {
        workspaceKey,
        rightPaneId,
        agentTabId,
        newChatTabId,
        notesTabId,
        reportTabId,
        read,
      };
    }

    it("keeps the other pane selected and focused when the closed tab's parent lives there", () => {
      const ctx = openSplitWorkspace();
      const store = workspaceLayoutStore.getState();
      store.focusTab(ctx.workspaceKey, ctx.newChatTabId);
      store.focusTab(ctx.workspaceKey, ctx.notesTabId);

      store.closeTab(ctx.workspaceKey, ctx.notesTabId);

      expect(ctx.read()).toEqual({
        focusedPaneId: ctx.rightPaneId,
        leftSelected: ctx.newChatTabId,
        rightSelected: ctx.reportTabId,
        rightTabIds: [ctx.reportTabId],
      });
    });

    it("keeps pane focus when closing the selected child tab of an unfocused pane", () => {
      const ctx = openSplitWorkspace();
      const store = workspaceLayoutStore.getState();
      store.focusTab(ctx.workspaceKey, ctx.notesTabId);
      store.focusTab(ctx.workspaceKey, ctx.newChatTabId);

      store.closeTab(ctx.workspaceKey, ctx.notesTabId);

      expect(ctx.read()).toEqual({
        focusedPaneId: "main",
        leftSelected: ctx.newChatTabId,
        rightSelected: ctx.reportTabId,
        rightTabIds: [ctx.reportTabId],
      });
    });

    it("keeps pane focus when closing the selected tab of an unfocused pane without a parent", () => {
      const ctx = openSplitWorkspace();
      const store = workspaceLayoutStore.getState();
      store.focusTab(ctx.workspaceKey, ctx.reportTabId);
      store.focusTab(ctx.workspaceKey, ctx.newChatTabId);

      store.closeTab(ctx.workspaceKey, ctx.reportTabId);

      expect(ctx.read()).toEqual({
        focusedPaneId: "main",
        leftSelected: ctx.newChatTabId,
        rightSelected: ctx.notesTabId,
        rightTabIds: [ctx.notesTabId],
      });
    });

    it("still returns to a cross-pane parent when closing the last tab empties the split", () => {
      const ctx = openSplitWorkspace();
      const store = workspaceLayoutStore.getState();
      store.closeTab(ctx.workspaceKey, ctx.reportTabId);
      store.focusTab(ctx.workspaceKey, ctx.newChatTabId);
      store.focusTab(ctx.workspaceKey, ctx.notesTabId);

      store.closeTab(ctx.workspaceKey, ctx.notesTabId);

      const layout = workspaceLayoutStore.getState().layoutByWorkspace[ctx.workspaceKey];
      expect(findPaneById(layout.root, ctx.rightPaneId)).toBeNull();
      expect(layout.focusedPaneId).toBe("main");
      expect(findPaneById(layout.root, "main")?.focusedTabId).toBe(ctx.agentTabId);
    });

    it("leaves selections alone when closing a tab that is not selected", () => {
      const ctx = openSplitWorkspace();
      const store = workspaceLayoutStore.getState();
      store.focusTab(ctx.workspaceKey, ctx.newChatTabId);
      store.focusTab(ctx.workspaceKey, ctx.reportTabId);

      store.closeTab(ctx.workspaceKey, ctx.notesTabId);

      expect(ctx.read()).toEqual({
        focusedPaneId: ctx.rightPaneId,
        leftSelected: ctx.newChatTabId,
        rightSelected: ctx.reportTabId,
        rightTabIds: [ctx.reportTabId],
      });
    });
  });

  it("closing a focused last tab selects the tab to its left", () => {
    const workspaceKey = createWorkspaceKey();
    const leftTabId = "draft-1";
    const closedTabId = "draft-2";

    workspaceLayoutStore.setState((state) => ({
      ...state,
      layoutByWorkspace: {
        ...state.layoutByWorkspace,
        [workspaceKey]: {
          root: createPane({
            id: "main",
            tabIds: [leftTabId, closedTabId],
            focusedTabId: closedTabId,
          }),
          focusedPaneId: "main",
        },
      },
    }));

    workspaceLayoutStore.getState().closeTab(workspaceKey, closedTabId);
    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    const pane = findPaneById(layout.root, "main")!;

    expect(pane.tabIds).toEqual([leftTabId]);
    expect(pane.focusedTabId).toBe(leftTabId);
  });

  it("unfocuses and restores the previous focused pane", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
    });
    const token = store.unfocusPane(workspaceKey);
    expect(token).toBeTruthy();
    expect(
      workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey]?.focusedPaneId,
    ).toBeNull();

    store.restorePaneFocus(workspaceKey, token!);
    expect(workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey]?.focusedPaneId).toBe(
      "main",
    );
  });

  it("does not restore stale focus after another pane is focused", () => {
    useWorkspaceLayoutIds("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb");
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    const firstTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "draft", draftId: "draft-1" },
      intent: "reveal",
    });
    store.splitPane(workspaceKey, {
      tabId: firstTabId!,
      targetPaneId: "main",
      position: "right",
    });
    store.focusPane(workspaceKey, "main");

    const token = store.unfocusPane(workspaceKey);
    store.focusPane(workspaceKey, "pane_bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb");
    store.restorePaneFocus(workspaceKey, token!);

    expect(workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey]?.focusedPaneId).toBe(
      "pane_bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
    );
  });

  it("waits for nested focus restorations before restoring", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
    });
    const outerToken = store.unfocusPane(workspaceKey);
    const innerToken = store.unfocusPane(workspaceKey);

    store.restorePaneFocus(workspaceKey, outerToken!);
    expect(
      workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey]?.focusedPaneId,
    ).toBeNull();

    store.restorePaneFocus(workspaceKey, innerToken!);
    expect(workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey]?.focusedPaneId).toBe(
      "main",
    );
  });

  it("openTab creates distinct draft tabs for repeated Cmd+T/new-tab opens", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    const firstTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "draft", draftId: "draft-1" },
      intent: "reveal",
    });
    const secondTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "draft", draftId: "draft-2" },
      intent: "reveal",
    });
    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];

    expect(firstTabId).toBe("draft-1");
    expect(secondTabId).toBe("draft-2");
    expect(firstTabId).not.toBe(secondTabId);
    expect(findPaneById(layout.root, "main")?.tabIds).toEqual([firstTabId, secondTabId]);
    expect(collectContentTabs(layout.root)).toEqual([
      {
        tabId: firstTabId,
        target: { kind: "draft", draftId: "draft-1" },
        createdAt: expect.any(Number),
      },
      {
        tabId: secondTabId,
        target: { kind: "draft", draftId: "draft-2" },
        createdAt: expect.any(Number),
      },
    ]);
  });

  it("splitPaneEmpty plus openTab opens a draft tab in the new pane", () => {
    useWorkspaceLayoutIds("77777777-7777-7777-7777-777777777777");
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/worktree/a.ts" },
      intent: "reveal",
    });
    const newPaneId = store.splitPaneEmpty(workspaceKey, {
      targetPaneId: "main",
      position: "right",
    });
    const draftTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "draft",
        draftId: "draft-split",
      },
      intent: "reveal",
    });
    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];

    expect(newPaneId).toBe("pane_77777777-7777-7777-7777-777777777777");
    expect(draftTabId).toBe("draft-split");
    expect(layout.focusedPaneId).toBe(newPaneId);
    expect(findPaneById(layout.root, "main")?.tabIds).toEqual(["file_/repo/worktree/a.ts"]);
    expect(findPaneById(layout.root, newPaneId)?.tabIds).toEqual([draftTabId!]);
    expect(findPaneById(layout.root, newPaneId)?.focusedTabId).toBe(draftTabId);
  });

  it("hides and shows Explorer without changing its default tabs or split sizes", () => {
    useWorkspaceLayoutIds("88888888-8888-8888-8888-888888888888");
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "draft", draftId: "main-tab" },
      intent: "reveal",
    });
    const paneId = store.showExplorerSidebar(workspaceKey)!;
    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "working_diff" },
      intent: "reveal",
    });
    const sizes = expectGroup(workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey].root)
      .group.sizes;

    store.hideExplorerSidebar(workspaceKey);
    let layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneById(layout.root, paneId)).toMatchObject({
      hidden: true,
      tabIds: ["files", "changes_tree"],
    });
    expect(expectGroup(layout.root).group.sizes).toEqual(sizes);
    expect(layout.focusedPaneId).toBe("main");

    store.showExplorerSidebar(workspaceKey);
    layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneById(layout.root, paneId)).toMatchObject({
      tabIds: ["files", "changes_tree"],
    });
    expect(findPaneById(layout.root, paneId)?.hidden).toBeUndefined();
    expect(expectGroup(layout.root).group.sizes).toEqual(sizes);
  });

  it("focusTab moves workspace focus to the pane containing the tab", () => {
    useWorkspaceLayoutIds("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb");
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    const fileTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "file",
        path: "/repo/worktree/a.ts",
      },
      intent: "reveal",
    });
    const terminalTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "terminal",
        terminalId: "term-1",
      },
      intent: "reveal",
    });
    const splitPaneId = store.splitPane(workspaceKey, {
      tabId: terminalTabId!,
      targetPaneId: "main",
      position: "right",
    });

    store.focusTab(workspaceKey, fileTabId!);
    let layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(layout.focusedPaneId).toBe("main");

    store.focusTab(workspaceKey, terminalTabId!);
    layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey]!;
    expect(splitPaneId).toBe("pane_bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb");
    expect(layout.focusedPaneId).toBe(splitPaneId);
    expect(findPaneById(layout.root, splitPaneId)?.focusedTabId).toBe(terminalTabId);
  });

  it("focusTab reveals an Explorer tab without moving workspace focus", () => {
    useWorkspaceLayoutIds("89898989-8989-8989-8989-898989898989");
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/worktree/a.ts" },
      intent: "reveal",
    });
    const targetTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "terminal",
        terminalId: "term-hidden",
      },
      intent: "reveal",
    })!;
    const paneId = store.showExplorerSidebar(workspaceKey)!;
    store.moveTabToPane(workspaceKey, targetTabId, paneId);
    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "working_diff" },
      intent: "reveal",
    });
    store.focusPane(workspaceKey, "main");
    const group = expectGroup(
      workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey].root,
    ).group;
    store.resizeSplit(workspaceKey, group.id, [0.7, 0.3]);
    store.hideExplorerSidebar(workspaceKey);
    const splitSizes = workspaceLayoutStore.getState().splitSizesByWorkspace[workspaceKey];

    store.focusTab(workspaceKey, targetTabId);

    const state = workspaceLayoutStore.getState();
    const layout = state.layoutByWorkspace[workspaceKey];
    expect(layout.focusedPaneId).toBe("main");
    expect(findPaneById(layout.root, paneId)).toMatchObject({
      focusedTabId: targetTabId,
      tabIds: ["files", "changes_tree", targetTabId],
    });
    expect(findPaneById(layout.root, paneId)?.hidden).toBeUndefined();
    expect(expectGroup(layout.root).group.sizes).toEqual(group.sizes);
    expect(state.splitSizesByWorkspace[workspaceKey]).toBe(splitSizes);
  });

  it("convertDraftToAgent replaces the draft tab with a canonical agent tab in the same pane", () => {
    useWorkspaceLayoutIds("12121212-1212-1212-1212-121212121212");
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/worktree/a.ts" },
      intent: "reveal",
    });
    const secondTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "draft", draftId: "draft-2" },
      intent: "reveal",
    });
    const splitPaneId = store.splitPane(workspaceKey, {
      tabId: secondTabId!,
      targetPaneId: "main",
      position: "right",
    });

    const nextTabId = store.convertDraftToAgent(workspaceKey, secondTabId!, "agent-1");
    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    const splitPane = findPaneById(layout.root, splitPaneId);
    const convertedTab = collectAllTabs(layout.root).find((tab) => tab.tabId === nextTabId);

    expect(splitPaneId).toBe("pane_12121212-1212-1212-1212-121212121212");
    expect(nextTabId).toBe("agent_agent-1");
    expect(splitPane?.tabIds).toEqual(["agent_agent-1"]);
    expect(findPaneContainingTab(layout.root, "agent_agent-1")?.id).toBe(splitPaneId);
    expect(convertedTab).toEqual({
      tabId: "agent_agent-1",
      target: { kind: "agent", agentId: "agent-1" },
      createdAt: expect.any(Number),
    });
  });

  it("replaceTab keeps a draft tab in place while updating its target", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    const draftTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "draft",
        draftId: "draft-retarget",
      },
      intent: "reveal",
    });
    const nextTabId = store.replaceTab(workspaceKey, draftTabId!, {
      kind: "file",
      path: "/repo/worktree/retargeted.ts",
    });
    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];

    expect(draftTabId).toBe("draft-retarget");
    expect(nextTabId).toBe(draftTabId);
    expect(findPaneById(layout.root, "main")?.tabIds).toEqual([draftTabId!]);
    expect(collectContentTabs(layout.root)).toEqual([
      {
        tabId: draftTabId!,
        target: { kind: "file", path: "/repo/worktree/retargeted.ts" },
        createdAt: expect.any(Number),
      },
    ]);
  });

  it("replaceTab gives a non-draft tab the new target identity", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    const agentTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "agent",
        agentId: "agent-retarget",
      },
      intent: "reveal",
    });
    const nextTabId = store.replaceTab(workspaceKey, agentTabId!, {
      kind: "draft",
      draftId: "draft-from-agent",
    });
    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];

    expect(agentTabId).toBe("agent_agent-retarget");
    expect(nextTabId).toBe("draft-from-agent");
    expect(findPaneById(layout.root, "main")?.tabIds).toEqual(["draft-from-agent"]);
    expect(collectContentTabs(layout.root)).toEqual([
      {
        tabId: "draft-from-agent",
        target: { kind: "draft", draftId: "draft-from-agent" },
        createdAt: expect.any(Number),
      },
    ]);
  });

  it("replaceTab keeps a pane-local replacement beside an existing target", () => {
    useWorkspaceLayoutIds("55555555-5555-5555-5555-555555555555");
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    const existingFileTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "file",
        path: "/repo/worktree/existing.ts",
      },
      intent: "reveal",
    });
    const draftTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "draft", draftId: "draft-dup" },
      intent: "reveal",
    });
    const splitPaneId = store.splitPane(workspaceKey, {
      tabId: draftTabId!,
      targetPaneId: "main",
      position: "right",
    });
    const secondDraftTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "draft",
        draftId: "draft-dup-2",
      },
      intent: "reveal",
    });

    const nextTabId = store.replaceTab(workspaceKey, secondDraftTabId!, {
      kind: "file",
      path: "/repo/worktree/existing.ts",
    });
    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];

    expect(existingFileTabId).toBe("file_/repo/worktree/existing.ts");
    expect(draftTabId).toBe("draft-dup");
    expect(splitPaneId).toBe("pane_55555555-5555-5555-5555-555555555555");
    expect(nextTabId).not.toBe(existingFileTabId);
    expect(collectContentTabs(layout.root)).toHaveLength(3);
    expect(collectAllTabs(layout.root).filter((tab) => tab.target.kind === "file")).toHaveLength(2);
  });

  it("replaceTab keeps a pane-local replacement beside an existing matching target", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    const firstDraftTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "draft",
        draftId: "draft-agent-1",
      },
      intent: "reveal",
    });
    const firstAgentTabId = store.replaceTab(workspaceKey, firstDraftTabId!, {
      kind: "agent",
      agentId: "agent-1",
    });
    const secondDraftTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "draft",
        draftId: "draft-agent-2",
      },
      intent: "reveal",
    });

    const nextTabId = store.replaceTab(workspaceKey, secondDraftTabId!, {
      kind: "agent",
      agentId: "agent-1",
    });
    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];

    expect(firstAgentTabId).toBe(firstDraftTabId);
    expect(nextTabId).not.toBe(firstDraftTabId);
    expect(collectContentTabs(layout.root)).toHaveLength(2);
    expect(collectAllTabs(layout.root).filter((tab) => tab.target.kind === "agent")).toHaveLength(
      2,
    );
  });

  it("reorderTabs reorders tabs within the focused pane", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    const firstTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "file",
        path: "/repo/worktree/a.ts",
      },
      intent: "reveal",
    });
    const secondTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "file",
        path: "/repo/worktree/b.ts",
      },
      intent: "reveal",
    });
    const thirdTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "file",
        path: "/repo/worktree/c.ts",
      },
      intent: "reveal",
    });

    store.reorderTabs(workspaceKey, [thirdTabId!, firstTabId!]);
    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];

    expect(findPaneById(layout.root, "main")).toEqual({
      id: "main",
      tabIds: [thirdTabId!, firstTabId!, secondTabId!],
      focusedTabId: thirdTabId,
      tabs: [
        {
          tabId: thirdTabId,
          target: { kind: "file", path: "/repo/worktree/c.ts" },
          createdAt: expect.any(Number),
        },
        {
          tabId: firstTabId,
          target: { kind: "file", path: "/repo/worktree/a.ts" },
          createdAt: expect.any(Number),
        },
        {
          tabId: secondTabId,
          target: { kind: "file", path: "/repo/worktree/b.ts" },
          createdAt: expect.any(Number),
        },
      ],
    });
  });

  it("reorderTabsInPane reorders tabs in the requested pane without changing focused pane", () => {
    useWorkspaceLayoutIds("34343434-3434-3434-3434-343434343434");
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/worktree/a.ts" },
      intent: "reveal",
    });
    store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "file",
        path: "/repo/worktree/b.ts",
      },
      intent: "reveal",
    });
    const thirdTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "file",
        path: "/repo/worktree/c.ts",
      },
      intent: "reveal",
    });
    const fourthTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "file",
        path: "/repo/worktree/d.ts",
      },
      intent: "reveal",
    });
    const splitPaneId = store.splitPane(workspaceKey, {
      tabId: thirdTabId!,
      targetPaneId: "main",
      position: "right",
    });

    store.moveTabToPane(workspaceKey, fourthTabId!, splitPaneId!);
    store.focusPane(workspaceKey, "main");
    store.reorderTabsInPane(workspaceKey, splitPaneId!, [fourthTabId!, thirdTabId!]);
    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];

    expect(splitPaneId).toBe("pane_34343434-3434-3434-3434-343434343434");
    expect(layout.focusedPaneId).toBe("main");
    expect(findPaneById(layout.root, splitPaneId)).toEqual({
      id: splitPaneId,
      tabIds: [fourthTabId!, thirdTabId!],
      focusedTabId: fourthTabId,
      tabs: [
        {
          tabId: fourthTabId,
          target: { kind: "file", path: "/repo/worktree/d.ts" },
          createdAt: expect.any(Number),
        },
        {
          tabId: thirdTabId,
          target: { kind: "file", path: "/repo/worktree/c.ts" },
          createdAt: expect.any(Number),
        },
      ],
    });
  });

  it("focusPane switches workspace focus to a different pane", () => {
    useWorkspaceLayoutIds("56565656-5656-5656-5656-565656565656");
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/worktree/a.ts" },
      intent: "reveal",
    });
    const secondTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "file",
        path: "/repo/worktree/b.ts",
      },
      intent: "reveal",
    });
    const splitPaneId = store.splitPane(workspaceKey, {
      tabId: secondTabId!,
      targetPaneId: "main",
      position: "right",
    });

    store.focusPane(workspaceKey, "main");
    let layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(layout.focusedPaneId).toBe("main");

    store.focusPane(workspaceKey, splitPaneId!);
    layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey]!;

    expect(splitPaneId).toBe("pane_56565656-5656-5656-5656-565656565656");
    expect(layout.focusedPaneId).toBe(splitPaneId);
  });

  it("focusPane does not turn Explorer into workspace focus", () => {
    useWorkspaceLayoutIds("57575757-5757-5757-5757-575757575757");
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/worktree/a.ts" },
      intent: "reveal",
    });
    const paneId = store.showExplorerSidebar(workspaceKey)!;
    store.focusPane(workspaceKey, "main");
    store.hideExplorerSidebar(workspaceKey);

    store.focusPane(workspaceKey, paneId);

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(layout.focusedPaneId).toBe("main");
    expect(findPaneById(layout.root, paneId)?.hidden).toBe(true);
  });

  it("closeTab collapses an emptied pane and keeps the nearest sibling focused", () => {
    useWorkspaceLayoutIds("cccccccc-cccc-cccc-cccc-cccccccccccc");
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/worktree/a.ts" },
      intent: "reveal",
    });
    const secondTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "file",
        path: "/repo/worktree/b.ts",
      },
      intent: "reveal",
    });
    const splitPaneId = store.splitPane(workspaceKey, {
      tabId: secondTabId!,
      targetPaneId: "main",
      position: "right",
    });

    store.closeTab(workspaceKey, secondTabId!);
    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];

    expect(splitPaneId).toBe("pane_cccccccc-cccc-cccc-cccc-cccccccccccc");
    expect(layout.focusedPaneId).toBe("main");
    expect(collectAllPanes(layout.root).map((pane) => pane.id)).toEqual(["main"]);
  });

  it("splitPane preserves four user-created levels beneath the explorer split", () => {
    useWorkspaceLayoutIds(
      "11111111-1111-1111-1111-111111111111",
      "22222222-2222-2222-2222-222222222222",
      "33333333-3333-3333-3333-333333333333",
      "44444444-4444-4444-4444-444444444444",
      "55555555-5555-5555-5555-555555555555",
      "66666666-6666-6666-6666-666666666666",
      "77777777-7777-7777-7777-777777777777",
      "88888888-8888-8888-8888-888888888888",
    );

    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    const a = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/worktree/a.ts" },
      intent: "reveal",
    });
    const b = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/worktree/b.ts" },
      intent: "reveal",
    });
    const c = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/worktree/c.ts" },
      intent: "reveal",
    });
    const d = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/worktree/d.ts" },
      intent: "reveal",
    });
    const e = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/worktree/e.ts" },
      intent: "reveal",
    });

    expect(a).toBeTruthy();
    const pane1 = store.splitPane(workspaceKey, {
      tabId: b!,
      targetPaneId: "main",
      position: "right",
    });
    const pane2 = store.splitPane(workspaceKey, {
      tabId: c!,
      targetPaneId: pane1!,
      position: "bottom",
    });
    const pane3 = store.splitPane(workspaceKey, {
      tabId: d!,
      targetPaneId: pane2!,
      position: "right",
    });
    const pane4 = store.splitPane(workspaceKey, {
      tabId: e!,
      targetPaneId: pane3!,
      position: "bottom",
    });

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    // The first split joins the root group instead of nesting under it, so it spends a pane id and
    // no group id, and the four user splits all fit inside the depth cap.
    expect(pane1).toBe("pane_11111111-1111-1111-1111-111111111111");
    expect(pane2).toBe("pane_22222222-2222-2222-2222-222222222222");
    expect(pane3).toBe("pane_44444444-4444-4444-4444-444444444444");
    expect(pane4).toBe("pane_66666666-6666-6666-6666-666666666666");
    expect(getTreeDepth(layout.root)).toBe(5);
  });

  it("moveTabToPane collapses the source pane when its last tab moves out", () => {
    useWorkspaceLayoutIds("dddddddd-dddd-dddd-dddd-dddddddddddd");
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    const leftTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "file",
        path: "/repo/worktree/a.ts",
      },
      intent: "reveal",
    });
    const rightTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "file",
        path: "/repo/worktree/b.ts",
      },
      intent: "reveal",
    });
    const splitPaneId = store.splitPane(workspaceKey, {
      tabId: rightTabId!,
      targetPaneId: "main",
      position: "right",
    });

    store.moveTabToPane(workspaceKey, leftTabId!, splitPaneId!);
    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];

    expect(layout.focusedPaneId).toBe(splitPaneId);
    expect(collectAllPanes(layout.root).map((pane) => pane.id)).toEqual([splitPaneId!]);
    expect(findPaneById(layout.root, splitPaneId)?.tabIds).toEqual([
      "file_/repo/worktree/b.ts",
      "file_/repo/worktree/a.ts",
    ]);
  });

  it("moving a pane's sole New tab closes that pane instead of moving the tab", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    const fileTabId = store.openTab({
      workspaceKey,
      target: { kind: "file", path: "/repo/worktree/a.ts" },
      intent: "reveal",
    }) as string;
    const splitPaneId = store.splitPaneEmpty(workspaceKey, {
      targetPaneId: "main",
      position: "right",
    }) as string;
    const before = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    const newTabId = findPaneById(before.root, splitPaneId)?.focusedTabId as string;

    store.moveTabToPane(workspaceKey, newTabId, "main");

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(collectAllPanes(layout.root).map((pane) => pane.id)).toEqual(["main"]);
    expect(findPaneById(layout.root, "main")?.tabIds).toEqual([fileTabId]);
    expect(collectAllTabs(layout.root).some((tab) => tab.tabId === newTabId)).toBe(false);
  });

  it("does not move Explorer-only default tabs into main", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    const fileTabId = store.openTab({
      workspaceKey,
      target: { kind: "file", path: "/repo/worktree/a.ts" },
      intent: "reveal",
    }) as string;
    const explorerSidebarPaneId = store.showExplorerSidebar(workspaceKey) as string;
    const before = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    const changesTabId = findPaneById(before.root, explorerSidebarPaneId)?.focusedTabId as string;

    store.moveTabToPane(workspaceKey, changesTabId, "main");

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneById(layout.root, explorerSidebarPaneId)?.hidden).toBeUndefined();
    expect(findPaneById(layout.root, "main")?.tabIds).toEqual([fileTabId]);
    expect(findPaneById(layout.root, explorerSidebarPaneId)?.tabIds).toEqual([
      "files",
      "changes_tree",
    ]);
  });

  it("closeTab cascades group unwrapping when an inner split collapses to a single pane", () => {
    useWorkspaceLayoutIds(
      "78787878-7878-7878-7878-787878787878",
      "89898989-8989-8989-8989-898989898989",
      "9a9a9a9a-9a9a-9a9a-9a9a-9a9a9a9a9a9a",
    );

    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/worktree/a.ts" },
      intent: "reveal",
    });
    const secondTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "file",
        path: "/repo/worktree/b.ts",
      },
      intent: "reveal",
    });
    const thirdTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "file",
        path: "/repo/worktree/c.ts",
      },
      intent: "reveal",
    });
    const paneBId = store.splitPane(workspaceKey, {
      tabId: secondTabId!,
      targetPaneId: "main",
      position: "right",
    });
    const paneCId = store.splitPane(workspaceKey, {
      tabId: thirdTabId!,
      targetPaneId: paneBId!,
      position: "bottom",
    });

    store.closeTab(workspaceKey, secondTabId!);
    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];

    expect(paneBId).toBe("pane_78787878-7878-7878-7878-787878787878");
    expect(paneCId).toBe("pane_89898989-8989-8989-8989-898989898989");
    expect(layout.focusedPaneId).toBe(paneCId);
    expect(findPaneById(layout.root, "main")?.tabIds).toEqual(["file_/repo/worktree/a.ts"]);
    expect(findPaneById(layout.root, paneCId)?.tabIds).toEqual(["file_/repo/worktree/c.ts"]);
    expect(findPaneById(layout.root, "explorer")?.hidden).toBe(true);
  });

  it("openTab focuses the existing tab instead of creating a duplicate entry", () => {
    useWorkspaceLayoutIds("abababab-abab-abab-abab-abababababab");
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/worktree/a.ts" },
      intent: "reveal",
    });
    const secondTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "file",
        path: "/repo/worktree/b.ts",
      },
      intent: "reveal",
    });
    const splitPaneId = store.splitPane(workspaceKey, {
      tabId: secondTabId!,
      targetPaneId: "main",
      position: "right",
    });

    store.focusPane(workspaceKey, "main");
    const duplicateTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "file",
        path: "/repo/worktree/b.ts",
      },
      intent: "reveal",
    });
    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];

    expect(splitPaneId).toBe("pane_abababab-abab-abab-abab-abababababab");
    expect(duplicateTabId).toBe(secondTabId);
    expect(layout.focusedPaneId).toBe(splitPaneId);
    expect(collectContentTabs(layout.root).map((tab) => tab.tabId)).toEqual([
      "file_/repo/worktree/a.ts",
      "file_/repo/worktree/b.ts",
    ]);
  });

  it("persists working diff tabs while stripping commit diff tabs", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "working_diff",
        focusPath: "src/a.ts",
      },
      intent: "reveal",
    });
    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "commit_diff", sha: "abc123" },
      intent: "reveal",
    });

    const partialize = workspaceLayoutStore.persist.getOptions().partialize;
    expect(partialize).toBeTypeOf("function");
    if (!partialize) {
      throw new Error("Workspace layout partialize function is missing");
    }
    const currentState = workspaceLayoutStore.getState();
    const layout = stripEphemeralTabsFromLayout(currentState.layoutByWorkspace[workspaceKey]);
    const persisted = partialize(currentState);

    expect(persisted).toEqual({
      layoutByWorkspace: { [workspaceKey]: layout },
      pinnedAgentIdsByWorkspace: {},
      splitSizesByWorkspace: currentState.splitSizesByWorkspace,
      explorerSidebarWidthByWorkspace: currentState.explorerSidebarWidthByWorkspace,
      explorerPaneIdByWorkspace: {},
      pullRequestTabAutoOpenedByWorkspace: currentState.pullRequestTabAutoOpenedByWorkspace,
      sidePaneIdByWorkspace: currentState.sidePaneIdByWorkspace,
    });
    expect(layout && collectAllTabs(layout.root).map((tab) => tab.target)).toEqual([
      {
        kind: "working_diff",
        focusPath: "src/a.ts",
      },
      { kind: "files" },
      { kind: "changes_tree" },
    ]);
  });

  it("repairs persisted duplicate ids without losing tabs, pane focus, or unambiguous parents", () => {
    const file = (tabId: string, path: string) => ({
      tabId,
      target: { kind: "file", path },
      createdAt: 1,
      state: { treeVisible: true, treeWidth: 280 },
    });
    const leftTabs = [file("file_a.ts", "b.ts"), file("file_a.ts", "c.ts")];
    const rightTabs = [
      file("file_a.ts", "a.ts"),
      file("file_b.ts", "b.ts"),
      file("file_b.ts:2", "b.ts"),
      file("child", "child.ts"),
      file("parent", "parent.ts"),
    ];
    const layout = normalizeLayout({
      root: {
        kind: "group",
        group: {
          id: "root",
          direction: "horizontal",
          sizes: [0.4, 0.6],
          children: [
            {
              kind: "pane",
              pane: {
                id: "main",
                tabs: leftTabs,
                tabIds: leftTabs.map((tab) => tab.tabId),
                focusedTabId: "file_a.ts",
              },
            },
            {
              kind: "pane",
              pane: {
                id: "right",
                tabs: rightTabs,
                tabIds: rightTabs.map((tab) => tab.tabId),
                focusedTabId: "file_a.ts",
                hidden: true,
              },
            },
          ],
        },
      },
      focusedPaneId: "main",
      parentTabIdByTabId: {
        "file_a.ts": "parent",
        "file_b.ts": "file_a.ts",
        child: "parent",
      },
    });
    const tabs = collectAllTabs(layout.root);

    expect(tabs).toHaveLength(7);
    expect(new Set(tabs.map((tab) => tab.tabId)).size).toBe(7);
    expect(tabs[0]).toEqual({ ...leftTabs[0], tabId: "file_b.ts:3" });
    expect(tabs[1]).toEqual({ ...leftTabs[1], tabId: "file_c.ts" });
    expect(tabs.slice(2)).toEqual(rightTabs);
    expect(findPaneById(layout.root, "main")?.tabIds).toEqual(["file_b.ts:3", "file_c.ts"]);
    expect(findPaneById(layout.root, "main")?.focusedTabId).toBe("file_b.ts:3");
    expect(findPaneById(layout.root, "right")).toMatchObject({
      hidden: true,
      focusedTabId: "file_a.ts",
    });
    expect(layout.parentTabIdByTabId).toEqual({ child: "parent" });
    expect(normalizeLayout(layout)).toEqual(layout);
  });

  it("hydrates duplicate Changes and Pull request instances without collapsing their ids or state", () => {
    const tabs = [
      {
        tabId: "changes-a",
        createdAt: 1,
        target: { kind: "working_diff" },
        state: {
          mode: "base",
          baseRef: "main",
          layout: "split",
          wrapLines: true,
          hideWhitespace: true,
          treeVisible: true,
          treeWidth: 300,
          collapsedFilePaths: ["a"],
          collapsedFolderPaths: ["src"],
          commitsCollapsed: false,
        },
      },
      {
        tabId: "changes-b",
        createdAt: 2,
        target: { kind: "working_diff" },
        state: {
          mode: "uncommitted",
          layout: "unified",
          wrapLines: false,
          hideWhitespace: false,
          treeVisible: false,
          collapsedFilePaths: [],
          collapsedFolderPaths: [],
          commitsCollapsed: true,
        },
      },
      { tabId: "pr-a", createdAt: 3, target: { kind: "pull_request" } },
      { tabId: "pr-b", createdAt: 4, target: { kind: "pull_request" } },
    ];
    const layout = normalizeLayout({
      root: {
        kind: "pane",
        pane: { id: "main", tabIds: tabs.map((tab) => tab.tabId), focusedTabId: "changes-a", tabs },
      },
      focusedPaneId: "main",
    });
    expect(collectAllTabs(layout.root).map((tab) => tab.tabId)).toEqual([
      "changes-a",
      "changes-b",
      "pr-a",
      "pr-b",
    ]);
    expect(
      collectAllTabs(layout.root).find((tab) => tab.tabId === "changes-a")?.state,
    ).toMatchObject({ baseRef: "main", treeWidth: 300, collapsedFolderPaths: ["src"] });
  });

  it("resizeSplit keeps sizes normalized while enforcing the minimum proportion", () => {
    useWorkspaceLayoutIds(
      "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee",
      "ffffffff-ffff-ffff-ffff-ffffffffffff",
      "11111111-1111-1111-1111-111111111111",
    );

    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    const a = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/worktree/a.ts" },
      intent: "reveal",
    });
    const b = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/worktree/b.ts" },
      intent: "reveal",
    });
    const c = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/worktree/c.ts" },
      intent: "reveal",
    });

    expect(a).toBeTruthy();
    const rightPaneId = store.splitPane(workspaceKey, {
      tabId: b!,
      targetPaneId: "main",
      position: "right",
    });
    const farRightPaneId = store.splitPane(workspaceKey, {
      tabId: c!,
      targetPaneId: rightPaneId!,
      position: "bottom",
    });

    const splitRoot = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey].root;
    const splitGroup = expectGroup(splitRoot);
    const nestedGroup = expectGroup(
      splitGroup.group.children.find((child) => child.kind === "group")!,
    );
    store.resizeSplit(workspaceKey, nestedGroup.group.id, [0.01, 0.99]);

    const resizedRoot = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey].root;
    const resizedGroup = expectGroup(resizedRoot);
    const resizedNestedGroup = expectGroup(
      resizedGroup.group.children.find((child) => child.kind === "group")!,
    );
    const total = resizedNestedGroup.group.sizes.reduce((sum, size) => sum + size, 0);

    expect(rightPaneId).toBe("pane_eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee");
    expect(farRightPaneId).toBe("pane_ffffffff-ffff-ffff-ffff-ffffffffffff");
    expect(resizedNestedGroup.group.sizes[0]).toBeGreaterThanOrEqual(0.1);
    expect(resizedNestedGroup.group.sizes[1]).toBeGreaterThanOrEqual(0.1);
    expect(total).toBeCloseTo(1, 10);
  });

  it("closing the last content tab creates a fresh New tab in the retained pane", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    const tabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "draft", draftId: "draft-1" },
      intent: "reveal",
    });
    store.closeTab(workspaceKey, tabId!);
    store.reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: [],
      autoOpenAgentIds: [],
      standaloneTerminalIds: [],
    });
    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];

    const mainTab = collectAllTabs(layout.root).find(
      (tab) => findPaneContainingTab(layout.root, tab.tabId)?.id === "main",
    );
    expect(mainTab?.target).toEqual({ kind: "new_tab" });
    expect(findPaneById(layout.root, "main")?.focusedTabId).toBe(mainTab?.tabId);
    expect(findPaneById(layout.root, "explorer")?.hidden).toBe(true);
  });

  it("persists explicit agent opens per workspace", () => {
    const workspaceKey = createWorkspaceKey();
    const otherWorkspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: SERVER_ID,
      workspaceId: "ws-other-worktree",
    });

    expect(otherWorkspaceKey).toBeTruthy();

    const store = workspaceLayoutStore.getState();
    store.openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
      pin: true,
    });
    store.openTab({
      workspaceKey: otherWorkspaceKey as string,
      target: { kind: "agent", agentId: "agent-2" },
      intent: "reveal",
      pin: true,
    });

    let state = workspaceLayoutStore.getState();
    expect(Array.from(state.pinnedAgentIdsByWorkspace[workspaceKey] ?? [])).toEqual(["agent-1"]);
    expect(Array.from(state.pinnedAgentIdsByWorkspace[otherWorkspaceKey as string] ?? [])).toEqual([
      "agent-2",
    ]);

    store.unpinAgent(workspaceKey, "agent-1");

    state = workspaceLayoutStore.getState();
    expect(state.pinnedAgentIdsByWorkspace[workspaceKey]).toBeUndefined();
    expect(Array.from(state.pinnedAgentIdsByWorkspace[otherWorkspaceKey as string] ?? [])).toEqual([
      "agent-2",
    ]);

    const partialize = workspaceLayoutStore.persist.getOptions().partialize;
    expect(partialize).toBeTypeOf("function");
    expect(partialize?.(state)).toHaveProperty("pinnedAgentIdsByWorkspace", {
      [otherWorkspaceKey as string]: ["agent-2"],
    });
  });

  it("keeps hidden agent intents in memory per workspace without persisting them", () => {
    const workspaceKey = createWorkspaceKey();
    const otherWorkspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: SERVER_ID,
      workspaceId: "ws-other-worktree",
    });

    expect(otherWorkspaceKey).toBeTruthy();

    const store = workspaceLayoutStore.getState();
    store.hideAgent(workspaceKey, "agent-1");
    store.hideAgent(workspaceKey, "agent-1");
    store.hideAgent(otherWorkspaceKey as string, "agent-2");

    let state = workspaceLayoutStore.getState();
    expect(Array.from(state.hiddenAgentIdsByWorkspace[workspaceKey] ?? [])).toEqual(["agent-1"]);
    expect(Array.from(state.hiddenAgentIdsByWorkspace[otherWorkspaceKey as string] ?? [])).toEqual([
      "agent-2",
    ]);

    store.unhideAgent(workspaceKey, "agent-1");

    state = workspaceLayoutStore.getState();
    expect(state.hiddenAgentIdsByWorkspace[workspaceKey]).toBeUndefined();
    expect(Array.from(state.hiddenAgentIdsByWorkspace[otherWorkspaceKey as string] ?? [])).toEqual([
      "agent-2",
    ]);

    const partialize = workspaceLayoutStore.persist.getOptions().partialize;
    expect(partialize).toBeTypeOf("function");
    expect(partialize?.(state)).toEqual({
      pullRequestTabAutoOpenedByWorkspace: {},
      layoutByWorkspace: {},
      pinnedAgentIdsByWorkspace: {},
      splitSizesByWorkspace: {},
      explorerSidebarWidthByWorkspace: {},
      explorerPaneIdByWorkspace: {},
      sidePaneIdByWorkspace: {},
    });
  });

  it("convertDraftToAgent removes the draft and focuses the existing canonical agent tab", () => {
    useWorkspaceLayoutIds("67676767-6767-6767-6767-676767676767");
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    const draftTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "draft",
        draftId: "draft-existing",
      },
      intent: "reveal",
    });
    const agentTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
    });
    const splitPaneId = store.splitPane(workspaceKey, {
      tabId: agentTabId!,
      targetPaneId: "main",
      position: "right",
    });

    const nextTabId = store.convertDraftToAgent(workspaceKey, draftTabId!, "agent-1");
    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];

    expect(splitPaneId).toBe("pane_67676767-6767-6767-6767-676767676767");
    expect(nextTabId).toBe("agent_agent-1");
    expect(collectContentTabs(layout.root).map((tab) => tab.tabId)).toEqual(["agent_agent-1"]);
    expect(layout.focusedPaneId).toBe(splitPaneId);
    expect(findPaneContainingTab(layout.root, "agent_agent-1")?.id).toBe(splitPaneId);
  });

  it("reconcileTabs canonicalizes duplicates and prunes stale entity tabs from hydrated snapshots", () => {
    const workspaceKey = createWorkspaceKey();

    workspaceLayoutStore.setState((state) => ({
      ...state,
      layoutByWorkspace: {
        ...state.layoutByWorkspace,
        [workspaceKey]: {
          root: {
            kind: "pane",
            pane: {
              id: "main",
              tabIds: ["draft_agent", "agent_agent-1", "terminal_orphan", "draft-1"],
              focusedTabId: "draft_agent",
              tabs: [
                {
                  tabId: "draft_agent",
                  target: { kind: "agent", agentId: "agent-1" },
                  createdAt: 1,
                },
                {
                  tabId: "agent_agent-1",
                  target: { kind: "agent", agentId: "agent-1" },
                  createdAt: 2,
                },
                {
                  tabId: "terminal_orphan",
                  target: { kind: "terminal", terminalId: "term-stale" },
                  createdAt: 3,
                },
                {
                  tabId: "draft-1",
                  target: { kind: "draft", draftId: "draft-1" },
                  createdAt: 4,
                },
              ],
            } as SplitPane,
          },
          focusedPaneId: "main",
        },
      },
      pinnedAgentIdsByWorkspace: {
        [workspaceKey]: new Set<string>(["agent-2"]),
      },
    }));

    workspaceLayoutStore.getState().reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: ["agent-1"],
      autoOpenAgentIds: ["agent-1"],
      standaloneTerminalIds: ["term-1"],
      hasActivePendingDraftCreate: false,
    });

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    const tabs = collectAllTabs(layout.root);

    expect(tabs.map((tab) => tab.tabId)).toEqual([
      "agent_agent-1",
      "draft-1",
      "agent_agent-2",
      "terminal_term-1",
    ]);
    expect(tabs.find((tab) => tab.tabId === "agent_agent-1")).toEqual({
      tabId: "agent_agent-1",
      target: { kind: "agent", agentId: "agent-1" },
      createdAt: 2,
    });
    expect(layout.focusedPaneId).toBe("main");
    expect(findPaneById(layout.root, "main")?.focusedTabId).toBe("agent_agent-1");
  });

  it("reconcileTabs preserves a draft-origin agent tab id when there is no duplicate", () => {
    const workspaceKey = createWorkspaceKey();

    workspaceLayoutStore.setState((state) => ({
      ...state,
      layoutByWorkspace: {
        ...state.layoutByWorkspace,
        [workspaceKey]: {
          root: {
            kind: "pane",
            pane: {
              id: "main",
              tabIds: ["draft-agent"],
              focusedTabId: "draft-agent",
              tabs: [
                {
                  tabId: "draft-agent",
                  target: { kind: "agent", agentId: "agent-1" },
                  createdAt: 1,
                },
              ],
            } as SplitPane,
          },
          focusedPaneId: "main",
        },
      },
    }));

    workspaceLayoutStore.getState().reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: ["agent-1"],
      autoOpenAgentIds: ["agent-1"],
      standaloneTerminalIds: [],
      hasActivePendingDraftCreate: false,
    });

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];

    expect(collectContentTabs(layout.root)).toEqual([
      {
        tabId: "draft-agent",
        target: { kind: "agent", agentId: "agent-1" },
        createdAt: 1,
      },
    ]);
    expect(findPaneById(layout.root, "main")?.focusedTabId).toBe("draft-agent");
  });

  it("reconcileTabs does not re-add locally hidden agent tabs", () => {
    const workspaceKey = createWorkspaceKey();

    workspaceLayoutStore.setState((state) => ({
      ...state,
      hiddenAgentIdsByWorkspace: {
        [workspaceKey]: new Set<string>(["agent-1"]),
      },
    }));

    workspaceLayoutStore.getState().reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: ["agent-1"],
      autoOpenAgentIds: ["agent-1"],
      standaloneTerminalIds: [],
      hasActivePendingDraftCreate: false,
    });

    expect(contentTabs(workspaceLayoutStore.getState().getWorkspaceTabs(workspaceKey))).toEqual([]);
  });

  it("reconcileTabs lands on an existing agent instead of the initial New tab", () => {
    const workspaceKey = createWorkspaceKey();

    workspaceLayoutStore.getState().reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: ["agent-1"],
      autoOpenAgentIds: ["agent-1"],
      standaloneTerminalIds: [],
      hasActivePendingDraftCreate: false,
    });

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneById(layout.root, "main")?.tabIds).toEqual(["agent_agent-1"]);
    expect(findPaneById(layout.root, "main")?.focusedTabId).toBe("agent_agent-1");
  });

  it("reconcileTabs initializes the New launcher once when the hydrated workspace is empty", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    const snapshot = {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: [],
      autoOpenAgentIds: [],
      knownTerminalIds: [],
      standaloneTerminalIds: [],
      hasActivePendingDraftCreate: false,
    };

    store.reconcileTabs(workspaceKey, snapshot);

    const initialized = workspaceLayoutStore.getState();
    const layout = initialized.layoutByWorkspace[workspaceKey];
    expect(collectAllTabs(layout.root).map((tab) => tab.target)).toEqual([
      { kind: "new_tab" },
      { kind: "files" },
      { kind: "changes_tree" },
    ]);
    expect(layout.focusedPaneId).toBe("main");

    store.reconcileTabs(workspaceKey, snapshot);

    expect(workspaceLayoutStore.getState()).toBe(initialized);
  });

  function createStartupReconcileSnapshot(
    overrides: Partial<
      Parameters<ReturnType<typeof workspaceLayoutStore.getState>["reconcileTabs"]>[1]
    > = {},
  ) {
    return {
      agentsHydrated: false,
      terminalsHydrated: false,
      activeAgentIds: [] as string[],
      autoOpenAgentIds: [] as string[],
      knownTerminalIds: [] as string[],
      standaloneTerminalIds: [] as string[],
      hasActivePendingDraftCreate: false,
      ...overrides,
    };
  }

  it("reconcileTabs waits for initial agent hydration before materializing a New tab layout", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    // Cold startup where workspace metadata arrives before initial agent hydration.
    store.reconcileTabs(workspaceKey, createStartupReconcileSnapshot());
    expect(workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey]).toBeUndefined();

    // Even if terminals hydrate first, an empty snapshot still waits on agents.
    store.reconcileTabs(workspaceKey, createStartupReconcileSnapshot({ terminalsHydrated: true }));
    expect(workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey]).toBeUndefined();

    // Once agents hydrate with an existing agent, land directly on that agent without ever showing New.
    store.reconcileTabs(
      workspaceKey,
      createStartupReconcileSnapshot({
        agentsHydrated: true,
        activeAgentIds: ["agent-1"],
        autoOpenAgentIds: ["agent-1"],
      }),
    );

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneById(layout.root, "main")?.tabIds).toEqual(["agent_agent-1"]);
    expect(findPaneById(layout.root, "main")?.focusedTabId).toBe("agent_agent-1");
  });

  it("reconcileTabs waits for initial terminal hydration before materializing a New tab for an empty agent list", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    store.reconcileTabs(workspaceKey, createStartupReconcileSnapshot({ agentsHydrated: true }));
    expect(workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey]).toBeUndefined();

    store.reconcileTabs(
      workspaceKey,
      createStartupReconcileSnapshot({
        agentsHydrated: true,
        terminalsHydrated: true,
        knownTerminalIds: ["terminal-1"],
        standaloneTerminalIds: ["terminal-1"],
      }),
    );

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneById(layout.root, "main")?.tabIds).toEqual(["terminal_terminal-1"]);
    expect(findPaneById(layout.root, "main")?.focusedTabId).toBe("terminal_terminal-1");
  });

  it("reconcileTabs materializes a New tab once both agents and terminals settle empty", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    store.reconcileTabs(workspaceKey, createStartupReconcileSnapshot());
    expect(workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey]).toBeUndefined();

    store.reconcileTabs(
      workspaceKey,
      createStartupReconcileSnapshot({ agentsHydrated: true, terminalsHydrated: true }),
    );

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    const mainTabs = collectAllTabs(layout.root).filter(
      (tab) => findPaneContainingTab(layout.root, tab.tabId)?.id === "main",
    );
    expect(mainTabs.map((tab) => tab.target)).toEqual([{ kind: "new_tab" }]);
  });

  it("reconcileTabs reaches New on an empty workspace when terminals settle with an error without pruning saved terminal tabs", () => {
    const emptyWorkspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    store.reconcileTabs(
      emptyWorkspaceKey,
      createStartupReconcileSnapshot({
        agentsHydrated: true,
        terminalsHydrated: false,
        terminalsSettled: true,
      }),
    );
    const emptyLayout = workspaceLayoutStore.getState().layoutByWorkspace[emptyWorkspaceKey];
    const emptyMainTabs = collectAllTabs(emptyLayout.root).filter(
      (tab) => findPaneContainingTab(emptyLayout.root, tab.tabId)?.id === "main",
    );
    expect(emptyMainTabs.map((tab) => tab.target)).toEqual([{ kind: "new_tab" }]);

    // Existing saved terminal tabs stay open when terminals settle via an error rather than a live list.
    const savedTerminalWorkspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: SERVER_ID,
      workspaceId: "ws-saved-terminal",
    }) as string;
    store.openTab({
      workspaceKey: savedTerminalWorkspaceKey,
      target: { kind: "terminal", terminalId: "terminal-saved" },
      intent: "reveal",
    });
    store.reconcileTabs(
      savedTerminalWorkspaceKey,
      createStartupReconcileSnapshot({
        agentsHydrated: true,
        terminalsHydrated: false,
        terminalsSettled: true,
      }),
    );
    const savedLayout =
      workspaceLayoutStore.getState().layoutByWorkspace[savedTerminalWorkspaceKey];
    expect(findPaneById(savedLayout.root, "main")?.tabIds).toEqual(["terminal_terminal-saved"]);
  });

  it("reconcileTabs preserves a saved layout while unhydrated and opens cached agents immediately", () => {
    const savedWorkspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    store.openTab({
      workspaceKey: savedWorkspaceKey,
      target: { kind: "agent", agentId: "saved-agent" },
      intent: "reveal",
    });
    const savedLayout = workspaceLayoutStore.getState().layoutByWorkspace[savedWorkspaceKey];

    store.reconcileTabs(savedWorkspaceKey, createStartupReconcileSnapshot());
    expect(workspaceLayoutStore.getState().layoutByWorkspace[savedWorkspaceKey]).toBe(savedLayout);

    // A workspace with no saved layout yet still opens cached agents before live hydration settles.
    const cachedWorkspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: SERVER_ID,
      workspaceId: "ws-cached-only",
    }) as string;
    store.reconcileTabs(
      cachedWorkspaceKey,
      createStartupReconcileSnapshot({
        activeAgentIds: ["cached-agent"],
        autoOpenAgentIds: ["cached-agent"],
      }),
    );
    const cachedLayout = workspaceLayoutStore.getState().layoutByWorkspace[cachedWorkspaceKey];
    expect(findPaneById(cachedLayout.root, "main")?.tabIds).toEqual(["agent_cached-agent"]);
  });

  it.each([
    ["main", "explorer"],
    ["pane_ordinary", "pane_generated_explorer"],
  ])(
    "reconcileTabs stays stable when startup removes a duplicate from %s beside %s",
    (ordinaryPaneId, explorerPaneId) => {
      const workspaceKey = createWorkspaceKey();
      const store = workspaceLayoutStore.getState();
      workspaceLayoutStore.setState((state) => ({
        layoutByWorkspace: {
          ...state.layoutByWorkspace,
          [workspaceKey]: {
            root: {
              kind: "group",
              group: {
                id: "root",
                direction: "horizontal",
                sizes: [0.78, 0.22],
                children: [
                  createPane({
                    id: ordinaryPaneId,
                    tabIds: ["draft-origin-agent"],
                    focusedTabId: "draft-origin-agent",
                    targetsByTabId: {
                      "draft-origin-agent": { kind: "agent", agentId: "agent-1" },
                    },
                  }),
                  createPane({
                    id: explorerPaneId,
                    tabIds: ["files", "changes_tree", "agent_agent-1"],
                    focusedTabId: "agent_agent-1",
                    targetsByTabId: {
                      files: { kind: "files" },
                      changes_tree: { kind: "changes_tree" },
                      "agent_agent-1": { kind: "agent", agentId: "agent-1" },
                    },
                  }),
                ],
              },
            },
            focusedPaneId: ordinaryPaneId,
          },
        },
        explorerSidebarPaneIdByWorkspace: {
          ...state.explorerSidebarPaneIdByWorkspace,
          [workspaceKey]: explorerPaneId,
        },
      }));

      store.reconcileTabs(workspaceKey, {
        agentsHydrated: false,
        terminalsHydrated: false,
        activeAgentIds: [],
        autoOpenAgentIds: [],
        knownTerminalIds: [],
        standaloneTerminalIds: [],
      });
      expect(workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey].focusedPaneId).toBe(
        ordinaryPaneId,
      );

      workspaceLayoutStore.setState((state) => ({
        layoutByWorkspace: {
          ...state.layoutByWorkspace,
          [workspaceKey]: {
            ...state.layoutByWorkspace[workspaceKey],
            focusedPaneId: explorerPaneId,
          },
        },
      }));

      const emptySnapshot = {
        agentsHydrated: true,
        terminalsHydrated: true,
        activeAgentIds: [],
        autoOpenAgentIds: [],
        knownTerminalIds: [],
        standaloneTerminalIds: [],
        hasActivePendingDraftCreate: false,
      };
      store.reconcileTabs(workspaceKey, emptySnapshot);
      store.reconcileTabs(workspaceKey, emptySnapshot);
      const afterSecondReconcile = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
      store.reconcileTabs(workspaceKey, emptySnapshot);
      const afterThirdReconcile = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];

      expect(afterThirdReconcile).toBe(afterSecondReconcile);
      const mainTabs = collectAllTabs(afterThirdReconcile.root).filter(
        (tab) => findPaneContainingTab(afterThirdReconcile.root, tab.tabId)?.id === ordinaryPaneId,
      );
      expect(mainTabs).toEqual([expect.objectContaining({ target: { kind: "new_tab" } })]);
    },
  );

  it("reconcileTabs does not auto-open subagents omitted from autoOpenAgentIds", () => {
    const workspaceKey = createWorkspaceKey();

    workspaceLayoutStore.getState().reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: ["parent-agent", "child-agent"],
      autoOpenAgentIds: ["parent-agent"],
      standaloneTerminalIds: [],
      hasActivePendingDraftCreate: false,
    });

    expect(
      contentTabs(workspaceLayoutStore.getState().getWorkspaceTabs(workspaceKey)).map(
        (tab) => tab.tabId,
      ),
    ).toEqual(["agent_parent-agent"]);
  });

  it("reconcileTabs keeps manually opened subagent tabs that remain active", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "child-agent" },
      intent: "reveal",
    });

    store.reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: ["parent-agent", "child-agent"],
      autoOpenAgentIds: ["parent-agent"],
      standaloneTerminalIds: [],
      hasActivePendingDraftCreate: false,
    });

    expect(
      contentTabs(workspaceLayoutStore.getState().getWorkspaceTabs(workspaceKey)).map(
        (tab) => tab.tabId,
      ),
    ).toEqual(["agent_child-agent", "agent_parent-agent"]);
  });

  it("reconcileTabs prunes archived subagent tabs that are no longer active", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "child-agent" },
      intent: "reveal",
    });

    store.reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: ["parent-agent"],
      autoOpenAgentIds: ["parent-agent"],
      standaloneTerminalIds: [],
      hasActivePendingDraftCreate: false,
    });

    expect(
      contentTabs(workspaceLayoutStore.getState().getWorkspaceTabs(workspaceKey)).map(
        (tab) => tab.tabId,
      ),
    ).toEqual(["agent_parent-agent"]);
  });

  it("openTab reveal intent reopens hidden subagent tabs and clears hidden intent", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    store.hideAgent(workspaceKey, "child-agent");
    store.reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: ["child-agent"],
      autoOpenAgentIds: [],
      standaloneTerminalIds: [],
      hasActivePendingDraftCreate: false,
    });

    expect(contentTabs(workspaceLayoutStore.getState().getWorkspaceTabs(workspaceKey))).toEqual([]);

    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "child-agent" },
      intent: "reveal",
    });

    const state = workspaceLayoutStore.getState();
    expect(state.hiddenAgentIdsByWorkspace[workspaceKey]).toBeUndefined();
    expect(contentTabs(state.getWorkspaceTabs(workspaceKey)).map((tab) => tab.tabId)).toEqual([
      "agent_child-agent",
    ]);
  });

  it("reconcileTabs auto-opens only standalone terminals while keeping explicitly opened live terminals", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    const scriptTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "terminal",
        terminalId: "term-script",
      },
      intent: "reveal",
    });

    store.reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: [],
      autoOpenAgentIds: [],
      knownTerminalIds: ["term-script", "term-manual"],
      standaloneTerminalIds: ["term-manual"],
      hasActivePendingDraftCreate: false,
    });

    const tabs = contentTabs(workspaceLayoutStore.getState().getWorkspaceTabs(workspaceKey));
    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(tabs.map((tab) => tab.tabId)).toEqual(["terminal_term-script", "terminal_term-manual"]);
    expect(findPaneById(layout.root, layout.focusedPaneId)?.focusedTabId).toBe(scriptTabId);
  });

  it("reconcileTabs does not auto-open live non-standalone terminals", () => {
    const workspaceKey = createWorkspaceKey();

    workspaceLayoutStore.getState().reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: [],
      autoOpenAgentIds: [],
      knownTerminalIds: ["term-script"],
      standaloneTerminalIds: [],
      hasActivePendingDraftCreate: false,
    });

    expect(contentTabs(workspaceLayoutStore.getState().getWorkspaceTabs(workspaceKey))).toEqual([]);
  });

  it("explicitly opening an agent tab clears hidden intent", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    store.hideAgent(workspaceKey, "agent-1");
    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
    });

    const state = workspaceLayoutStore.getState();
    expect(state.hiddenAgentIdsByWorkspace[workspaceKey]).toBeUndefined();
    expect(contentTabs(state.getWorkspaceTabs(workspaceKey)).map((tab) => tab.tabId)).toEqual([
      "agent_agent-1",
    ]);
  });

  it("opening a pinned agent clears hidden intent", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    store.hideAgent(workspaceKey, "agent-1");
    expect(workspaceLayoutStore.getState().hiddenAgentIdsByWorkspace[workspaceKey]).toBeDefined();

    store.openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
      pin: true,
    });

    const state = workspaceLayoutStore.getState();
    expect(state.hiddenAgentIdsByWorkspace[workspaceKey]).toBeUndefined();
    expect(Array.from(state.pinnedAgentIdsByWorkspace[workspaceKey] ?? [])).toEqual(["agent-1"]);
  });

  it("keeps an explicitly opened agent when its detail leaves client memory", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "archived-agent" },
      intent: "reveal",
      pin: true,
    });
    store.reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: [],
      autoOpenAgentIds: [],
      standaloneTerminalIds: [],
    });

    expect(
      store
        .getWorkspaceTabs(workspaceKey)
        .filter((tab) => tab.target.kind === "agent")
        .map((tab) => tab.tabId),
    ).toEqual(["agent_archived-agent"]);

    store.reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: [],
      autoOpenAgentIds: [],
      standaloneTerminalIds: [],
    });

    expect(
      store
        .getWorkspaceTabs(workspaceKey)
        .filter((tab) => tab.target.kind === "agent")
        .map((tab) => tab.tabId),
    ).toEqual(["agent_archived-agent"]);

    store.reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: [],
      autoOpenAgentIds: [],
      standaloneTerminalIds: [],
    });

    expect(
      store
        .getWorkspaceTabs(workspaceKey)
        .filter((tab) => tab.target.kind === "agent")
        .map((tab) => tab.tabId),
    ).toEqual(["agent_archived-agent"]);

    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "archived-agent" },
      intent: "reveal",
      pin: true,
    });
    store.reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: [],
      autoOpenAgentIds: [],
      standaloneTerminalIds: [],
    });

    expect(
      store
        .getWorkspaceTabs(workspaceKey)
        .filter((tab) => tab.target.kind === "agent")
        .map((tab) => tab.tabId),
    ).toEqual(["agent_archived-agent"]);
  });

  it("restores the selected historical agent before any server data or cache is available", async () => {
    const workspaceKey = createWorkspaceKey();
    workspaceLayoutStore.getState().openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "archived-agent" },
      intent: "reveal",
      pin: true,
    });
    const restored = createWorkspaceLayoutStore(createDeterministicWorkspaceLayoutIds());
    await restored.persist.rehydrate();
    restored.getState().reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: [],
      autoOpenAgentIds: [],
      standaloneTerminalIds: [],
    });
    const layout = restored.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneById(layout.root, layout.focusedPaneId)?.focusedTabId).toBe(
      "agent_archived-agent",
    );
  });

  it("follows server archive after an explicitly opened agent becomes active", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    store.openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
      pin: true,
    });
    store.reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: ["agent-1"],
      autoOpenAgentIds: ["agent-1"],
      standaloneTerminalIds: [],
    });
    store.reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: [],
      autoOpenAgentIds: [],
      standaloneTerminalIds: [],
    });
    expect(store.getWorkspaceTabs(workspaceKey).some((tab) => tab.target.kind === "agent")).toBe(
      false,
    );
  });

  it("atomically reveals, focuses, and pins an archived agent against reconciliation", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    store.openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "first-agent" },
      intent: "reveal",
    });
    store.openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "second-agent" },
      intent: "reveal",
    });
    store.hideAgent(workspaceKey, "archived-agent");

    const archivedTabId = store.openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "archived-agent" },
      intent: "reveal",
      pin: true,
    });
    store.reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: ["first-agent", "second-agent"],
      autoOpenAgentIds: ["first-agent", "second-agent"],
      standaloneTerminalIds: [],
    });

    const state = workspaceLayoutStore.getState();
    const layout = state.layoutByWorkspace[workspaceKey];
    expect(contentTabs(state.getWorkspaceTabs(workspaceKey)).map((tab) => tab.tabId)).toContain(
      archivedTabId,
    );
    expect(findPaneById(layout.root, layout.focusedPaneId)?.focusedTabId).toBe(archivedTabId);
    expect(Array.from(state.pinnedAgentIdsByWorkspace[workspaceKey] ?? [])).toContain(
      "archived-agent",
    );
    expect(state.hiddenAgentIdsByWorkspace[workspaceKey]).toBeUndefined();
  });

  it("retargeting a tab to an agent clears hidden intent", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();

    store.hideAgent(workspaceKey, "agent-1");
    const tabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/worktree/a.ts" },
      intent: "reveal",
    });
    store.replaceTab(workspaceKey, tabId!, { kind: "agent", agentId: "agent-1" });

    const state = workspaceLayoutStore.getState();
    expect(state.hiddenAgentIdsByWorkspace[workspaceKey]).toBeUndefined();
  });

  it("closePane removes an emptied main pane and moves focus to the surviving pane", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    const keptTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "kept" },
      intent: "reveal",
    });
    useWorkspaceLayoutIds("split", "group-1");
    const splitPaneId = store.splitPane(workspaceKey, {
      tabId: keptTabId as string,
      targetPaneId: "main",
      position: "right",
    });
    const strandedTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: {
        kind: "agent",
        agentId: "stranded",
      },
      intent: "reveal",
    });
    store.moveTabToPane(workspaceKey, strandedTabId as string, "main");
    store.closeTab(workspaceKey, strandedTabId as string);
    expect(
      findPaneById(workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey].root, "main"),
    ).toBeTruthy();

    store.closePane(workspaceKey, "main");

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(collectAllPanes(layout.root).map((pane) => pane.id)).toEqual([splitPaneId]);
    expect(layout.focusedPaneId).toBe(splitPaneId);
  });

  it("closePane drops the tabs the pane was still holding", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    const keptTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "kept" },
      intent: "reveal",
    });
    useWorkspaceLayoutIds("split", "group-1");
    const splitPaneId = store.splitPane(workspaceKey, {
      tabId: keptTabId as string,
      targetPaneId: "main",
      position: "right",
    });
    const doomedTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "doomed" },
      intent: "reveal",
    });
    store.moveTabToPane(workspaceKey, doomedTabId as string, "main");

    store.closePane(workspaceKey, "main");

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(collectContentTabs(layout.root).map((tab) => tab.tabId)).toEqual([keptTabId]);
    expect(collectAllPanes(layout.root).map((pane) => pane.id)).toEqual([splitPaneId]);
  });

  it("closePane refuses to close the last visible pane", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "only" },
      intent: "reveal",
    });
    const before = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];

    store.closePane(workspaceKey, "main");

    expect(workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey]).toBe(before);
  });

  it("closePane hides Explorer instead of removing it, keeping its tabs", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "kept" },
      intent: "reveal",
    });
    const paneId = store.showExplorerSidebar(workspaceKey) as string;
    const filesTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "files" },
      intent: "reveal",
      placement: { mode: "pane", paneId },
    });

    store.closePane(workspaceKey, paneId);

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneById(layout.root, paneId)?.hidden).toBe(true);
    expect(collectAllTabs(layout.root).map((tab) => tab.tabId)).toContain(filesTabId);
    expect(store.showExplorerSidebar(workspaceKey)).toBe(paneId);
    expect(
      findPaneById(workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey].root, paneId)
        ?.hidden,
    ).toBeUndefined();
  });

  it("closing Files leaves Changes available in Explorer", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "kept" },
      intent: "reveal",
    });
    const paneId = store.showExplorerSidebar(workspaceKey) as string;
    const filesTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "files" },
      intent: "reveal",
      placement: { mode: "pane", paneId },
    }) as string;

    store.closeTab(workspaceKey, filesTabId);

    let layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    const hiddenPane = findPaneById(layout.root, paneId);
    expect(hiddenPane?.hidden).toBeUndefined();
    expect(hiddenPane?.tabIds).toHaveLength(1);
    expect(
      collectAllTabs(layout.root).find((tab) => tab.tabId === hiddenPane?.focusedTabId)?.target,
    ).toEqual({ kind: "changes_tree" });
    expect(collectAllPanes(layout.root).map((pane) => pane.id)).toEqual(["main", paneId]);

    expect(store.showExplorerSidebar(workspaceKey)).toBe(paneId);
    layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneById(layout.root, paneId)?.tabIds).toEqual(hiddenPane?.tabIds);
    expect(findPaneById(layout.root, paneId)?.hidden).toBeUndefined();
  });

  it("closing one of several Explorer tabs leaves the sidebar visible", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "kept" },
      intent: "reveal",
    });
    const paneId = store.showExplorerSidebar(workspaceKey) as string;
    const filesTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "files" },
      intent: "reveal",
      placement: { mode: "pane", paneId },
    }) as string;
    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "working_diff" },
      intent: "reveal",
      placement: { mode: "pane", paneId },
    });

    store.closeTab(workspaceKey, filesTabId);

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneById(layout.root, paneId)?.hidden).toBeUndefined();
    expect(findPaneById(layout.root, paneId)?.tabIds).toEqual(["changes_tree", "working_diff"]);
  });

  it("closing Files keeps Changes on screen without removing the final ordinary pane", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "only" },
      intent: "reveal",
    });
    const paneId = store.showExplorerSidebar(workspaceKey) as string;
    const filesTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "files" },
      intent: "reveal",
      placement: { mode: "pane", paneId },
    }) as string;
    store.closePane(workspaceKey, "main");

    store.closeTab(workspaceKey, filesTabId);

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(collectAllPanes(layout.root).map((pane) => pane.id)).toEqual(["main", paneId]);
    expect(findPaneById(layout.root, "main")?.tabIds).toHaveLength(1);
    const finalPane = findPaneById(layout.root, paneId);
    expect(finalPane?.tabIds).toHaveLength(1);
    expect(
      collectAllTabs(layout.root).find((tab) => tab.tabId === finalPane?.focusedTabId)?.target,
    ).toEqual({ kind: "changes_tree" });
    expect(findPaneById(layout.root, paneId)?.hidden).toBeUndefined();
  });

  it("an explicit pane-local open moves an existing tab into that pane", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
    });
    const explorerSidebarPaneId = store.showExplorerSidebar(workspaceKey) as string;
    const changesTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "working_diff" },
      intent: "reveal",
      placement: { mode: "pane", paneId: explorerSidebarPaneId },
    });

    const reopened = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "working_diff" },
      intent: "reveal",
      placement: { mode: "pane", paneId: "main" },
    });

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(reopened).toBe(changesTabId);
    expect(collectAllTabs(layout.root).filter((tab) => tab.tabId === changesTabId)).toHaveLength(1);
    expect(findPaneContainingTab(layout.root, changesTabId as string)?.id).toBe("main");
    expect(layout.focusedPaneId).toBe("main");
    expect(findPaneById(layout.root, "main")?.focusedTabId).toBe(changesTabId);
  });

  it("a preferred open focuses an existing tab where the user left it", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
    });
    const explorerSidebarPaneId = store.showExplorerSidebar(workspaceKey) as string;
    const fileTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/a.ts" },
      intent: "reveal",
      placement: { mode: "prefer", paneId: explorerSidebarPaneId },
    }) as string;
    store.moveTabToPane(workspaceKey, fileTabId, "main");

    const reopened = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "file", path: "/repo/a.ts" },
      intent: "reveal",
      placement: { mode: "prefer", paneId: explorerSidebarPaneId },
    });

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(reopened).toBe(fileTabId);
    expect(findPaneContainingTab(layout.root, fileTabId)?.id).toBe("main");
    expect(layout.focusedPaneId).toBe("main");
  });
  it("leaves the default tabs in Explorer when content is claimed by main", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
    });
    const paneId = store.showExplorerSidebar(workspaceKey) as string;
    const changesTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "working_diff" },
      intent: "reveal",
      placement: { mode: "pane", paneId },
    }) as string;

    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "working_diff" },
      intent: "reveal",
      placement: { mode: "pane", paneId: "main" },
    });

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneContainingTab(layout.root, changesTabId)?.id).toBe("main");
    const sidePane = findPaneById(layout.root, paneId);
    expect(sidePane?.tabIds).toEqual(["files", "changes_tree"]);
    expect(findPaneById(layout.root, paneId)?.hidden).toBeUndefined();
  });
  it("keeps the final ordinary pane when Explorer is visible", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    const agentTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "only" },
      intent: "reveal",
    });
    const paneId = store.showExplorerSidebar(workspaceKey) as string;
    const before = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];

    store.closePane(workspaceKey, "main");

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(layout).toBe(before);
    expect(findPaneById(layout.root, "main")?.tabIds).toEqual([agentTabId]);
    expect(findPaneById(layout.root, paneId)?.hidden).toBeUndefined();
    expect(collectAllPanes(layout.root).map((pane) => pane.id)).toEqual(["main", paneId]);
  });

  it("canDismissPaneInLayout treats Explorer separately from ordinary panes", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "only" },
      intent: "reveal",
    });
    const loadedFinal = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];

    // Only `main` is on screen; Explorer is present but hidden.
    expect(collectAllPanes(loadedFinal.root).map((pane) => pane.id)).toEqual(["main"]);
    expect(canDismissPaneInLayout(loadedFinal, "main", "explorer")).toBe(false);
    expect(canDismissPaneInLayout(loadedFinal, "explorer", "explorer")).toBe(false);

    const paneId = store.showExplorerSidebar(workspaceKey) as string;
    const bothVisible = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(canDismissPaneInLayout(bothVisible, "main", paneId)).toBe(false);
    expect(canDismissPaneInLayout(bothVisible, paneId, paneId)).toBe(true);
  });

  it("closePane on a loaded final pane keeps the pane and every tab in it", () => {
    const workspaceKey = createWorkspaceKey();
    const store = workspaceLayoutStore.getState();
    const agentTabId = store.openTab({
      workspaceKey: workspaceKey,
      target: { kind: "agent", agentId: "only" },
      intent: "reveal",
    });
    const before = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];

    store.closePane(workspaceKey, "main");

    const layout = workspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(layout).toBe(before);
    expect(findPaneById(layout.root, "main")?.tabIds).toEqual([agentTabId]);
    expect(collectAllPanes(layout.root).map((pane) => pane.id)).toEqual(["main"]);
  });
});

it("persists the once-only PR add after closing, and clears it when purging the workspace", async () => {
  await AsyncStorage.removeItem("workspace-layout-state");
  const source = createWorkspaceLayoutStore(workspaceLayoutIds);
  await source.persist.rehydrate();
  const workspaceKey = "server-1:pr-once";
  const placement = () => ({ placement: { mode: "prefer" as const, paneId: "explorer" } });
  source.getState().autoOpenPullRequestTab(workspaceKey, placement);
  source.getState().closeTab(workspaceKey, "pull_request");
  const restored = createWorkspaceLayoutStore(workspaceLayoutIds);
  await restored.persist.rehydrate();
  expect(restored.getState().pullRequestTabAutoOpenedByWorkspace[workspaceKey]).toBe(true);
  expect(restored.getState().autoOpenPullRequestTab(workspaceKey, placement)).toBeNull();
  expect(
    collectAllTabs(restored.getState().layoutByWorkspace[workspaceKey].root).map(
      (tab) => tab.target.kind,
    ),
  ).not.toContain("pull_request");
  restored.getState().purgeWorkspace(workspaceKey);
  expect(restored.getState().pullRequestTabAutoOpenedByWorkspace[workspaceKey]).toBeUndefined();
  expect(restored.getState().autoOpenPullRequestTab(workspaceKey, placement)).toBe("pull_request");
});

describe("compact workspace sheet", () => {
  const workspaceKey = "server-1:sheet-ws";
  const fileTarget = { kind: "file" as const, path: "src/index.ts" };

  function createCompactStore() {
    const store = createWorkspaceLayoutStore(workspaceLayoutIds);
    store.setState({ layoutByWorkspace: {}, sheetsByWorkspace: {} });
    store.getState().setLayoutMode("compact");
    store.getState().openTab({
      workspaceKey,
      target: { kind: "terminal", terminalId: "term-1" },
      intent: "reveal",
    });
    return store;
  }

  function topSheet(store: ReturnType<typeof createCompactStore>) {
    return store.getState().sheetsByWorkspace[workspaceKey]?.at(-1);
  }

  function requireTopSheet(store: ReturnType<typeof createCompactStore>) {
    const sheet = topSheet(store);
    if (!sheet) throw new Error("Expected a sheet");
    return sheet;
  }

  function sheetTargets(store: ReturnType<typeof createCompactStore>) {
    return (store.getState().sheetsByWorkspace[workspaceKey] ?? []).map(
      (sheet) => sheet.tab.target,
    );
  }

  function tabKinds(store: ReturnType<typeof createCompactStore>): string[] {
    const layout = store.getState().layoutByWorkspace[workspaceKey];
    const tabsById = new Map(collectAllTabs(layout.root).map((tab) => [tab.tabId, tab]));
    return (findPaneById(layout.root, "main")?.tabIds ?? []).map(
      (tabId) => tabsById.get(tabId)?.target.kind ?? "missing",
    );
  }

  function seedAgents(agents: Array<Pick<Agent, "id" | "parentAgentId" | "workspaceId">>): void {
    const timestamp = new Date("2026-04-21T10:00:00.000Z");
    useSessionStore.getState().initializeSession("server-1", null as unknown as DaemonClient);
    useSessionStore.getState().setAgents(
      "server-1",
      new Map(
        agents.map((agent) => [
          agent.id,
          {
            serverId: "server-1",
            provider: "codex",
            status: "idle",
            turn: { phase: "idle", cancellationRequestId: null },
            createdAt: timestamp,
            updatedAt: timestamp,
            lastUserMessageAt: null,
            lastActivityAt: timestamp,
            capabilities: {
              supportsStreaming: true,
              supportsSessionPersistence: true,
              supportsDynamicModes: true,
              supportsMcpServers: true,
              supportsReasoningStream: true,
              supportsToolInvocations: true,
            },
            currentModeId: null,
            availableModes: [],
            pendingPermissions: [],
            persistence: null,
            runtimeInfo: undefined,
            lastUsage: undefined,
            lastError: null,
            title: agent.id,
            cwd: "/repo",
            model: null,
            thinkingOptionId: undefined,
            requiresAttention: false,
            attentionReason: null,
            attentionTimestamp: null,
            archivedAt: null,
            labels: {},
            projectPlacement: null,
            ...agent,
          } satisfies Agent,
        ]),
      ),
    );
  }

  it("opens a subagent as a tab when a deferred request asks for one", () => {
    const store = createCompactStore();
    seedAgents([
      { id: "parent", parentAgentId: null, workspaceId: "sheet-ws" },
      { id: "child", parentAgentId: "parent", workspaceId: "sheet-ws" },
    ]);

    store.getState().deferOpenTab({
      workspaceKey,
      target: { kind: "agent", agentId: "child" },
      intent: "reveal",
      asTab: true,
    });
    store.getState().consumePendingOpen(workspaceKey);

    expect(topSheet(store)).toBeUndefined();
    expect(tabKinds(store)).toContain("agent");
  });
  it("reveals a file in the sheet and leaves the tab strip unchanged", () => {
    const store = createCompactStore();
    const before = tabKinds(store);

    const tabId = store.getState().openTab({ workspaceKey, target: fileTarget, intent: "reveal" });

    expect(topSheet(store)?.tab).toEqual({
      tabId,
      target: fileTarget,
      createdAt: expect.any(Number),
    });
    expect(tabKinds(store)).toEqual(before);
  });

  it("focuses a target that is already open as a tab instead of using the sheet", () => {
    const store = createCompactStore();
    store.getState().setLayoutMode("split-panes");
    const fileTabId = store
      .getState()
      .openTab({ workspaceKey, target: fileTarget, intent: "reveal" });
    store.getState().openTab({
      workspaceKey,
      target: { kind: "terminal", terminalId: "term-1" },
      intent: "reveal",
    });
    store.getState().setLayoutMode("compact");

    const tabId = store.getState().openTab({ workspaceKey, target: fileTarget, intent: "reveal" });

    expect(tabId).toBe(fileTabId);
    expect(topSheet(store)).toBeUndefined();
    const layout = store.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneContainingTab(layout.root, fileTabId ?? "")?.focusedTabId).toBe(fileTabId);
  });

  it("stacks the next sheet target over the open sheet", () => {
    const store = createCompactStore();
    store.getState().openTab({ workspaceKey, target: fileTarget, intent: "reveal" });

    const nextTarget = { kind: "file" as const, path: "src/other.ts" };
    const nextTabId = store
      .getState()
      .openTab({ workspaceKey, target: nextTarget, intent: "reveal" });

    expect(sheetTargets(store)).toEqual([fileTarget, nextTarget]);
    expect(tabKinds(store)).toEqual(["terminal"]);

    store.getState().closeTab(workspaceKey, nextTabId ?? "");
    expect(sheetTargets(store)).toEqual([fileTarget]);
  });

  it("closes a lower sheet and keeps the sheets above it", () => {
    const store = createCompactStore();
    const fileTabId = store
      .getState()
      .openTab({ workspaceKey, target: fileTarget, intent: "reveal" });
    const nextTarget = { kind: "file" as const, path: "src/other.ts" };
    store.getState().openTab({ workspaceKey, target: nextTarget, intent: "reveal" });

    store.getState().closeTab(workspaceKey, fileTabId ?? "");

    expect(sheetTargets(store)).toEqual([nextTarget]);
    expect(tabKinds(store)).toEqual(["terminal"]);
  });

  it("uncovers a covered sheet by dropping the sheets above it", () => {
    const store = createCompactStore();
    const fileTabId = store
      .getState()
      .openTab({ workspaceKey, target: fileTarget, intent: "reveal" });
    store
      .getState()
      .openTab({ workspaceKey, target: { kind: "file", path: "src/other.ts" }, intent: "reveal" });

    const tabId = store.getState().openTab({ workspaceKey, target: fileTarget, intent: "reveal" });

    expect(tabId).toBe(fileTabId);
    expect(sheetTargets(store)).toEqual([fileTarget]);
  });

  it("opens the top sheet as a tab and dismisses the sheets that would cover it", () => {
    const store = createCompactStore();
    store.getState().openTab({ workspaceKey, target: fileTarget, intent: "reveal" });
    const nextTabId = store
      .getState()
      .openTab({ workspaceKey, target: { kind: "file", path: "src/other.ts" }, intent: "reveal" });

    store.getState().openTabInFront(workspaceKey, requireTopSheet(store));

    expect(sheetTargets(store)).toEqual([]);
    expect(tabKinds(store)).toEqual(["terminal", "file"]);
    const layout = store.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneById(layout.root, "main")?.focusedTabId).toBe(nextTabId);
  });

  it("closes the sheet when a tab target is revealed, and keeps it for background opens", () => {
    const store = createCompactStore();
    store.getState().openTab({ workspaceKey, target: fileTarget, intent: "reveal" });

    store.getState().openTab({
      workspaceKey,
      target: { kind: "file", path: "src/background.ts" },
      intent: "background",
    });
    expect(topSheet(store)?.tab.target).toEqual(fileTarget);
    expect(tabKinds(store)).toEqual(["terminal", "file"]);

    store.getState().openTab({
      workspaceKey,
      target: { kind: "terminal", terminalId: "term-2" },
      intent: "reveal",
    });
    expect(topSheet(store)).toBeUndefined();
  });

  it("moves the sheet tab into the focused pane with the same tab id and state", () => {
    const store = createCompactStore();
    const sheetTabId = store
      .getState()
      .openTab({ workspaceKey, target: fileTarget, intent: "reveal" });
    if (!sheetTabId) throw new Error("Expected a sheet tab");
    store.getState().setTabState(workspaceKey, sheetTabId, { scrollTop: 120 });

    const tabId = store.getState().openTabInFront(workspaceKey, requireTopSheet(store));

    expect(tabId).toBe(sheetTabId);
    expect(topSheet(store)).toBeUndefined();
    const layout = store.getState().layoutByWorkspace[workspaceKey];
    const pane = findPaneContainingTab(layout.root, sheetTabId);
    expect(pane?.id).toBe(layout.focusedPaneId);
    expect(pane?.focusedTabId).toBe(sheetTabId);
    expect(collectAllTabs(layout.root).find((tab) => tab.tabId === sheetTabId)?.state).toEqual({
      scrollTop: 120,
    });
  });

  it("closes the sheet through the ordinary close and ignores focus requests for it", () => {
    const store = createCompactStore();
    const sheetTabId = store
      .getState()
      .openTab({ workspaceKey, target: fileTarget, intent: "reveal" });
    if (!sheetTabId) throw new Error("Expected a sheet tab");
    const layoutBefore = store.getState().layoutByWorkspace[workspaceKey];

    store.getState().focusTab(workspaceKey, sheetTabId);
    expect(store.getState().layoutByWorkspace[workspaceKey]).toBe(layoutBefore);

    store.getState().closeTab(workspaceKey, sheetTabId);
    expect(topSheet(store)).toBeUndefined();
    expect(tabKinds(store)).toEqual(["terminal"]);
  });

  it("suspends pane focus while the sheet covers the panes", () => {
    const store = createCompactStore();
    expect(selectPaneFocusSuspended(store.getState(), workspaceKey)).toBe(false);

    const sheetTabId = store
      .getState()
      .openTab({ workspaceKey, target: fileTarget, intent: "reveal" });
    expect(selectPaneFocusSuspended(store.getState(), workspaceKey)).toBe(true);

    store.getState().closeTab(workspaceKey, sheetTabId ?? "");
    expect(selectPaneFocusSuspended(store.getState(), workspaceKey)).toBe(false);
  });

  it("never uses the sheet on wide layouts", () => {
    const store = createCompactStore();
    store.getState().setLayoutMode("split-panes");

    store.getState().openTab({ workspaceKey, target: fileTarget, intent: "reveal" });

    expect(store.getState().sheetsByWorkspace).toEqual({});
    expect(tabKinds(store)).toEqual(["terminal", "file"]);
  });

  it("keeps every stacked sheet as a tab when the layout widens, focusing the top one", () => {
    const store = createCompactStore();
    store.getState().openTab({ workspaceKey, target: fileTarget, intent: "reveal" });
    const sheetTabId = store
      .getState()
      .openTab({ workspaceKey, target: { kind: "file", path: "src/other.ts" }, intent: "reveal" });

    store.getState().setLayoutMode("split-panes");

    expect(store.getState().sheetsByWorkspace).toEqual({});
    expect(tabKinds(store)).toEqual(["terminal", "file", "file"]);
    const layout = store.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneContainingTab(layout.root, sheetTabId ?? "")?.focusedTabId).toBe(sheetTabId);
  });

  it("opens subagents and provider subagents in the sheet but keeps root agents as tabs", () => {
    seedAgents([
      { id: "root", parentAgentId: null, workspaceId: "sheet-ws" },
      { id: "child", parentAgentId: "root", workspaceId: "sheet-ws" },
      { id: "other-workspace-child", parentAgentId: "root", workspaceId: "other-ws" },
    ]);
    const store = createCompactStore();

    store.getState().openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "child" },
      intent: "reveal",
    });
    expect(topSheet(store)).toMatchObject({
      tab: { target: { kind: "agent", agentId: "child" } },
      policy: { openAsTab: true },
    });

    store.getState().openTab({
      workspaceKey,
      target: { kind: "provider_subagent", parentAgentId: "root", subagentId: "task-1" },
      intent: "reveal",
    });
    expect(topSheet(store)).toMatchObject({
      tab: { target: { kind: "provider_subagent", subagentId: "task-1" } },
      policy: { openAsTab: false },
    });

    for (const agentId of ["root", "other-workspace-child"]) {
      store
        .getState()
        .openTab({ workspaceKey, target: { kind: "agent", agentId }, intent: "reveal" });
    }
    expect(topSheet(store)).toBeUndefined();
    expect(tabKinds(store)).toEqual(["terminal", "agent", "agent"]);
  });

  it("describes the sheet a reveal would show without opening it, and opens it as a tab", () => {
    seedAgents([
      { id: "root", parentAgentId: null, workspaceId: "sheet-ws" },
      { id: "child", parentAgentId: "root", workspaceId: "sheet-ws" },
    ]);
    const store = createCompactStore();
    const rootTabId = store
      .getState()
      .openTab({ workspaceKey, target: { kind: "agent", agentId: "root" }, intent: "reveal" });

    const sheet = selectSheetTab(store.getState(), {
      workspaceKey,
      target: { kind: "agent", agentId: "child" },
      parentTabId: rootTabId ?? undefined,
    });
    expect(sheet?.parentTabId).toBe(rootTabId);
    expect(
      selectSheetTab(store.getState(), {
        workspaceKey,
        target: { kind: "agent", agentId: "root" },
      }),
    ).toBeNull();
    expect(topSheet(store)).toBeUndefined();
    if (!sheet) throw new Error("Expected a sheet tab");

    const tabId = store.getState().openTabInFront(workspaceKey, sheet);

    expect(tabId).toBe(sheet.tab.tabId);
    expect(topSheet(store)).toBeUndefined();
    const layout = store.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneById(layout.root, "main")?.focusedTabId).toBe(tabId);
    expect(layout.parentTabIdByTabId?.[tabId ?? ""]).toBe(rootTabId);
  });

  it("gives a sheet target opened from inside the sheet the sheet's own parent", () => {
    seedAgents([
      { id: "root", parentAgentId: null, workspaceId: "sheet-ws" },
      { id: "child", parentAgentId: "root", workspaceId: "sheet-ws" },
    ]);
    const store = createCompactStore();
    const rootTabId = store
      .getState()
      .openTab({ workspaceKey, target: { kind: "agent", agentId: "root" }, intent: "reveal" });
    const childSheetTabId = store.getState().openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "child" },
      intent: "reveal",
      parentTabId: rootTabId ?? undefined,
    });

    const fileSheetTabId = store.getState().openTab({
      workspaceKey,
      target: fileTarget,
      intent: "reveal",
      parentTabId: childSheetTabId ?? undefined,
    });
    expect(topSheet(store)?.parentTabId).toBe(rootTabId);

    store.getState().openTabInFront(workspaceKey, requireTopSheet(store));
    const layout = store.getState().layoutByWorkspace[workspaceKey];
    expect(layout.parentTabIdByTabId?.[fileSheetTabId ?? ""]).toBe(rootTabId);
  });

  it("closes the sheet and reveals the tab when a tab target is opened from inside the sheet", () => {
    seedAgents([
      { id: "root", parentAgentId: null, workspaceId: "sheet-ws" },
      { id: "child", parentAgentId: "root", workspaceId: "sheet-ws" },
      { id: "second-root", parentAgentId: null, workspaceId: "sheet-ws" },
    ]);
    const store = createCompactStore();
    const rootTabId = store
      .getState()
      .openTab({ workspaceKey, target: { kind: "agent", agentId: "root" }, intent: "reveal" });
    const openChildSheet = () =>
      store.getState().openTab({
        workspaceKey,
        target: { kind: "agent", agentId: "child" },
        intent: "reveal",
        parentTabId: rootTabId ?? undefined,
      }) ?? undefined;

    const terminalTabId = store.getState().openTab({
      workspaceKey,
      target: { kind: "terminal", terminalId: "term-1" },
      intent: "reveal",
      parentTabId: openChildSheet(),
    });
    expect(topSheet(store)).toBeUndefined();
    let layout = store.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneById(layout.root, "main")?.focusedTabId).toBe(terminalTabId);

    const secondRootTabId = store.getState().openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "second-root" },
      intent: "reveal",
      parentTabId: openChildSheet(),
    });
    expect(topSheet(store)).toBeUndefined();
    layout = store.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneById(layout.root, "main")?.focusedTabId).toBe(secondRootTabId);
    expect(layout.parentTabIdByTabId?.[secondRootTabId ?? ""]).toBe(rootTabId);
    expect(tabKinds(store)).toEqual(["terminal", "agent", "agent"]);
  });

  describe("unsaved sheet work", () => {
    const sheetWorkspace = workspaceRef("server-1", "sheet-ws");
    const sheetPanel = (tabId: string) => ({
      workspace: sheetWorkspace,
      tabId,
    });
    let modifiedTabId: string | null = null;

    function openModifiedFileSheet(store: ReturnType<typeof createCompactStore>): string {
      const tabId = store
        .getState()
        .openTab({ workspaceKey, target: fileTarget, intent: "reveal" });
      if (!tabId) throw new Error("Expected a sheet tab");
      store.getState().setTabState(workspaceKey, tabId, { scrollTop: 40 });
      setPanelInstanceAttributes(sheetPanel(tabId), { modified: true });
      modifiedTabId = tabId;
      return tabId;
    }

    function stripTab(store: ReturnType<typeof createCompactStore>, tabId: string) {
      const layout = store.getState().layoutByWorkspace[workspaceKey];
      return collectAllTabs(layout.root).find((tab) => tab.tabId === tabId) ?? null;
    }

    function focusedTabId(store: ReturnType<typeof createCompactStore>): string | null {
      const layout = store.getState().layoutByWorkspace[workspaceKey];
      return findPaneById(layout.root, layout.focusedPaneId)?.focusedTabId ?? null;
    }

    afterEach(() => {
      if (modifiedTabId) setPanelInstanceAttributes(sheetPanel(modifiedTabId), { modified: false });
      modifiedTabId = null;
    });

    function sheetTabId(store: ReturnType<typeof createCompactStore>): string | null {
      return topSheet(store)?.tab.tabId ?? null;
    }

    it("stacks the next sheet target over a modified sheet", () => {
      const store = createCompactStore();
      openModifiedFileSheet(store);

      const nextTarget = { kind: "file" as const, path: "src/other.ts" };
      const nextTabId = store
        .getState()
        .openTab({ workspaceKey, target: nextTarget, intent: "reveal" });

      expect(sheetTabId(store)).toBe(nextTabId);
      expect(sheetTargets(store)).toEqual([fileTarget, nextTarget]);
      expect(store.getState().sheetsByWorkspace[workspaceKey]?.[0]?.tab.state).toEqual({
        scrollTop: 40,
      });
    });

    it("keeps a covered sheet in place under a modified sheet instead of reordering", () => {
      const store = createCompactStore();
      const otherTarget = { kind: "file" as const, path: "src/other.ts" };
      const otherTabId = store
        .getState()
        .openTab({ workspaceKey, target: otherTarget, intent: "reveal" });
      const modifiedSheetTabId = openModifiedFileSheet(store);
      const unmodifiedTopTarget = { kind: "file" as const, path: "src/third.ts" };
      store.getState().openTab({ workspaceKey, target: unmodifiedTopTarget, intent: "reveal" });
      const focusedBefore = focusedTabId(store);

      const tabId = store
        .getState()
        .openTab({ workspaceKey, target: otherTarget, intent: "reveal" });

      expect(tabId).toBe(otherTabId);
      // Moving a sheet would remount its panel, so the stack keeps its order: the modified sheet
      // stays on top of the one revealed, and only the unmodified sheet above them closes.
      expect(sheetTargets(store)).toEqual([otherTarget, fileTarget]);
      expect(sheetTabId(store)).toBe(modifiedSheetTabId);
      expect(stripTab(store, tabId ?? "")).toBeNull();
      expect(focusedTabId(store)).toBe(focusedBefore);
    });

    it("opens a tab target under a modified sheet without closing it", () => {
      const store = createCompactStore();
      const modifiedSheetTabId = openModifiedFileSheet(store);

      const terminalTabId = store.getState().openTab({
        workspaceKey,
        target: { kind: "terminal", terminalId: "term-2" },
        intent: "reveal",
      });

      expect(sheetTabId(store)).toBe(modifiedSheetTabId);
      expect(focusedTabId(store)).toBe(terminalTabId);
    });

    it("keeps a modified sheet open when another tab is chosen", () => {
      const store = createCompactStore();
      const secondTabId = store.getState().openTab({
        workspaceKey,
        target: { kind: "terminal", terminalId: "term-2" },
        intent: "reveal",
      });
      const firstTabId = store.getState().getWorkspaceTabs(workspaceKey)[0]?.tabId ?? "";
      const modifiedSheetTabId = openModifiedFileSheet(store);

      store.getState().focusTab(workspaceKey, firstTabId);
      expect(sheetTabId(store)).toBe(modifiedSheetTabId);
      expect(focusedTabId(store)).toBe(firstTabId);

      store.getState().selectTabInPane(workspaceKey, "main", secondTabId ?? "");
      expect(sheetTabId(store)).toBe(modifiedSheetTabId);
      expect(focusedTabId(store)).toBe(secondTabId);

      store.getState().closeTab(workspaceKey, modifiedSheetTabId);
      expect(sheetTabId(store)).toBeNull();
      expect(tabKinds(store)).toEqual(["terminal", "terminal"]);
    });

    it("closes an unmodified sheet when another tab is chosen", () => {
      const store = createCompactStore();
      const secondTabId = store.getState().openTab({
        workspaceKey,
        target: { kind: "terminal", terminalId: "term-2" },
        intent: "reveal",
      });
      const firstTabId = store.getState().getWorkspaceTabs(workspaceKey)[0]?.tabId ?? "";

      store.getState().openTab({ workspaceKey, target: fileTarget, intent: "reveal" });
      store.getState().focusTab(workspaceKey, firstTabId);
      expect(sheetTabId(store)).toBeNull();
      expect(focusedTabId(store)).toBe(firstTabId);

      store.getState().openTab({ workspaceKey, target: fileTarget, intent: "reveal" });
      store.getState().selectTabInPane(workspaceKey, "main", secondTabId ?? "");
      expect(sheetTabId(store)).toBeNull();
      expect(focusedTabId(store)).toBe(secondTabId);
      expect(tabKinds(store)).toEqual(["terminal", "terminal"]);
    });
  });

  it("closes the sheet when its agent leaves the workspace", () => {
    seedAgents([
      { id: "root", parentAgentId: null, workspaceId: "sheet-ws" },
      { id: "child", parentAgentId: "root", workspaceId: "sheet-ws" },
    ]);
    const store = createCompactStore();
    store.getState().openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "child" },
      intent: "reveal",
    });
    const snapshot = {
      terminalsHydrated: false,
      activeAgentIds: ["root"],
      autoOpenAgentIds: [],
      knownTerminalIds: ["term-1"],
      standaloneTerminalIds: ["term-1"],
      hasActivePendingTerminalCreate: false,
    };

    store.getState().reconcileTabs(workspaceKey, { ...snapshot, agentsHydrated: false });
    expect(topSheet(store)).toBeDefined();

    store.getState().reconcileTabs(workspaceKey, { ...snapshot, agentsHydrated: true });
    expect(topSheet(store)).toBeUndefined();
  });

  it("drops a departed agent's sheet from the middle of the stack", () => {
    seedAgents([
      { id: "root", parentAgentId: null, workspaceId: "sheet-ws" },
      { id: "child", parentAgentId: "root", workspaceId: "sheet-ws" },
    ]);
    const store = createCompactStore();
    const nextTarget = { kind: "file" as const, path: "src/other.ts" };
    store.getState().openTab({ workspaceKey, target: fileTarget, intent: "reveal" });
    store.getState().openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "child" },
      intent: "reveal",
    });
    store.getState().openTab({ workspaceKey, target: nextTarget, intent: "reveal" });

    store.getState().reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: false,
      activeAgentIds: ["root"],
      autoOpenAgentIds: [],
      knownTerminalIds: ["term-1"],
      standaloneTerminalIds: ["term-1"],
      hasActivePendingTerminalCreate: false,
    });

    expect(sheetTargets(store)).toEqual([fileTarget, nextTarget]);
  });

  it("reserves a retargeted sheet's id when reconciling a new root agent tab", () => {
    seedAgents([
      { id: "root", parentAgentId: null, workspaceId: "sheet-ws" },
      { id: "child-a", parentAgentId: "root", workspaceId: "sheet-ws" },
      { id: "child-b", parentAgentId: "root", workspaceId: "sheet-ws" },
    ]);
    const store = createCompactStore();
    store.getState().openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "child-a" },
      intent: "reveal",
    });
    const sheetId = requireTopSheet(store).tab.tabId;
    store.getState().replaceTab(workspaceKey, sheetId, { kind: "agent", agentId: "child-b" });
    seedAgents([
      { id: "root", parentAgentId: null, workspaceId: "sheet-ws" },
      { id: "child-a", parentAgentId: null, workspaceId: "sheet-ws" },
      { id: "child-b", parentAgentId: "root", workspaceId: "sheet-ws" },
    ]);

    store.getState().reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: ["root", "child-a", "child-b"],
      autoOpenAgentIds: ["child-a"],
      knownTerminalIds: ["term-1"],
      standaloneTerminalIds: ["term-1"],
    });
    const tab = collectAllTabs(store.getState().layoutByWorkspace[workspaceKey].root).find(
      (candidate) => candidate.target.kind === "agent" && candidate.target.agentId === "child-a",
    );
    if (!tab) throw new Error("Expected the root agent's tab");
    expect(tab.tabId).not.toBe(sheetId);

    store.getState().closeTab(workspaceKey, tab.tabId);
    expect(requireTopSheet(store).tab).toMatchObject({
      tabId: sheetId,
      target: { kind: "agent", agentId: "child-b" },
    });
    expect(
      collectAllTabs(store.getState().layoutByWorkspace[workspaceKey].root),
    ).not.toContainEqual(tab);
  });

  it("closes the sheet when its agent stops being a subagent, leaving one tab for it", () => {
    seedAgents([
      { id: "root", parentAgentId: null, workspaceId: "sheet-ws" },
      { id: "child", parentAgentId: "root", workspaceId: "sheet-ws" },
    ]);
    const store = createCompactStore();
    const sheetTabId = store.getState().openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "child" },
      intent: "reveal",
    });
    const snapshot = {
      agentsHydrated: true,
      terminalsHydrated: false,
      activeAgentIds: ["root", "child"],
      autoOpenAgentIds: ["child"],
      knownTerminalIds: ["term-1"],
      standaloneTerminalIds: ["term-1"],
      hasActivePendingTerminalCreate: false,
    };

    store.getState().reconcileTabs(workspaceKey, { ...snapshot, autoOpenAgentIds: [] });
    expect(topSheet(store)?.tab.tabId).toBe(sheetTabId);

    seedAgents([
      { id: "root", parentAgentId: null, workspaceId: "sheet-ws" },
      { id: "child", parentAgentId: null, workspaceId: "sheet-ws" },
    ]);
    store.getState().reconcileTabs(workspaceKey, snapshot);

    expect(topSheet(store)).toBeUndefined();
    const layout = store.getState().layoutByWorkspace[workspaceKey];
    expect(
      collectAllTabs(layout.root).filter(
        (tab) => tab.target.kind === "agent" && tab.target.agentId === "child",
      ),
    ).toHaveLength(1);
  });

  it("re-resolves the sheet policy when the sheet tab gets another target", () => {
    seedAgents([
      { id: "root", parentAgentId: null, workspaceId: "sheet-ws" },
      { id: "child", parentAgentId: "root", workspaceId: "sheet-ws" },
    ]);
    const store = createCompactStore();
    const sheetTabId = store.getState().openTab({
      workspaceKey,
      target: { kind: "provider_subagent", parentAgentId: "root", subagentId: "task-1" },
      intent: "reveal",
    });

    const replacedTabId = store
      .getState()
      .replaceTab(workspaceKey, sheetTabId ?? "", { kind: "agent", agentId: "child" });

    expect(replacedTabId).toBe(sheetTabId);
    expect(topSheet(store)).toMatchObject({
      tab: { tabId: sheetTabId, target: { kind: "agent", agentId: "child" } },
      policy: { openAsTab: true },
    });
  });

  it("moves the sheet tab into the tab strip when it gets a target the sheet does not host", () => {
    const store = createCompactStore();
    const sheetTabId = store
      .getState()
      .openTab({ workspaceKey, target: fileTarget, intent: "reveal" });

    const replacedTabId = store.getState().replaceTab(workspaceKey, sheetTabId ?? "", {
      kind: "terminal",
      terminalId: "term-2",
    });

    expect(topSheet(store)).toBeUndefined();
    expect(replacedTabId).toBe(sheetTabId);
    const layout = store.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneById(layout.root, "main")?.focusedTabId).toBe(sheetTabId);
    expect(tabKinds(store)).toEqual(["terminal", "terminal"]);
  });

  it("honors an explicit Explorer pane destination on compact layouts", () => {
    const store = createCompactStore();
    const paneId = store.getState().showExplorerSidebar(workspaceKey)!;
    const tabId = store.getState().openTab({
      workspaceKey,
      target: fileTarget,
      intent: "new",
      placement: { mode: "pane", paneId },
    });
    expect(topSheet(store)).toBeUndefined();
    expect(
      findPaneById(store.getState().layoutByWorkspace[workspaceKey].root, paneId)?.focusedTabId,
    ).toBe(tabId);
  });

  it("keeps a chat shown in the sheet open for timeline sync until the sheet closes", () => {
    const store = createCompactStore();
    seedAgents([
      { id: "root", parentAgentId: null, workspaceId: "sheet-ws" },
      { id: "child", parentAgentId: "root", workspaceId: "sheet-ws" },
    ]);
    const received: string[][] = [];
    const stop = observeOpenWorkspaceAgentIds("server-1", (ids) => received.push(ids), store);

    const sheetTabId = store.getState().openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "child" },
      intent: "reveal",
    });
    store.getState().closeTab(workspaceKey, sheetTabId ?? "");
    stop();

    expect(received).toEqual([[], ["child"], []]);
  });
});

describe("pending workspace opens", () => {
  it("retains an open across hydration and consumes it once only for its workspace", async () => {
    const values = new Map<string, string>();
    const store = createWorkspaceLayoutStore(undefined, {
      getItem: async (key) => values.get(key) ?? null,
      setItem: async (key, value) => {
        values.set(key, value);
      },
      removeItem: async (key) => {
        values.delete(key);
      },
    });
    store.getState().deferOpenTab({
      workspaceKey: "server:beta",
      target: { kind: "agent", agentId: "b" },
      intent: "reveal",
      pin: true,
    });
    await store.persist.rehydrate();
    expect(store.getState().consumePendingOpen("server:alpha")).toBeNull();
    expect(
      store
        .getState()
        .getWorkspaceTabs("server:alpha")
        .filter((tab) => tab.target.kind === "agent"),
    ).toEqual([]);
    expect(store.getState().consumePendingOpen("server:beta")).toBe("agent_b");
    expect(store.getState().consumePendingOpen("server:beta")).toBeNull();
    expect(
      store
        .getState()
        .getWorkspaceTabs("server:beta")
        .filter((tab) => tab.target.kind === "agent")
        .map((tab) => tab.target),
    ).toEqual([{ kind: "agent", agentId: "b" }]);
    expect(store.getState().pinnedAgentIdsByWorkspace["server:beta"]).toEqual(new Set(["b"]));
    expect(store.getState().pendingOpenByWorkspace).toEqual({});
  });
});

it("records repeated deliberate focus even when the selected pane and tab do not change", () => {
  const store = createWorkspaceLayoutStore(workspaceLayoutIds);
  const workspaceKey = "server:focus";
  const tabId = store
    .getState()
    .openTab({ workspaceKey, target: { kind: "agent", agentId: "agent" }, intent: "reveal" })!;
  const paneId = store.getState().layoutByWorkspace[workspaceKey]!.focusedPaneId!;
  for (const focus of [
    () => store.getState().focusPane(workspaceKey, paneId),
    () => store.getState().focusTab(workspaceKey, tabId),
    () => store.getState().selectTabInPane(workspaceKey, paneId, tabId),
  ]) {
    focus();
    const first = store.getState().focusRequest;
    focus();
    expect(store.getState().focusRequest).toEqual({ workspaceKey, tabId });
    expect(store.getState().focusRequest).not.toBe(first);
  }
});

it("reentering a workspace restores its suspended pane without choosing another tab", () => {
  const store = createWorkspaceLayoutStore(workspaceLayoutIds);
  const workspaceKey = "server:resume";
  const tabId = store
    .getState()
    .openTab({ workspaceKey, target: { kind: "agent", agentId: "agent" }, intent: "reveal" })!;
  const paneId = store.getState().layoutByWorkspace[workspaceKey]!.focusedPaneId;
  store.getState().unfocusPane(workspaceKey);
  store.getState().focusWorkspace(workspaceKey);
  expect(store.getState().layoutByWorkspace[workspaceKey]!.focusedPaneId).toBe(paneId);
  expect(store.getState().focusRequest).toEqual({ workspaceKey, tabId });
});

describe("tab departure focus policy", () => {
  it("splitPane returns the source pane to the most recently focused tab instead of the rightmost tab", () => {
    const store = createWorkspaceLayoutStore(workspaceLayoutIds);
    const workspaceKey = "server:split-recency";
    const tabA = store.getState().openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "agent-a" },
      intent: "reveal",
    })!;
    const tabB = store.getState().openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "agent-b" },
      intent: "reveal",
    })!;
    // Open FILE while B is active (parentTabId = B) to prove focus recency wins over birth parent.
    const tabFile = store.getState().openTab({
      workspaceKey,
      target: { kind: "file", path: "/repo/notes.md" },
      intent: "reveal",
      parentTabId: tabB,
    })!;

    store.getState().focusTab(workspaceKey, tabA);
    store.getState().focusTab(workspaceKey, tabFile);

    const newPaneId = store.getState().splitPane(workspaceKey, {
      tabId: tabFile,
      targetPaneId: "main",
      position: "right",
    });

    const layout = store.getState().layoutByWorkspace[workspaceKey]!;
    expect(newPaneId).toBeTruthy();
    expect(layout.focusedPaneId).toBe(newPaneId);
    expect(findPaneById(layout.root, newPaneId)?.focusedTabId).toBe(tabFile);
    expect(findPaneById(layout.root, "main")?.tabIds).toEqual([tabA, tabB]);
    expect(findPaneById(layout.root, "main")?.focusedTabId).toBe(tabA);
  });

  it("moveTabToPane returns the source pane to the most recently focused remaining tab", () => {
    const store = createWorkspaceLayoutStore(workspaceLayoutIds);
    const workspaceKey = "server:move-recency";
    const tabA = store.getState().openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "agent-a" },
      intent: "reveal",
    })!;
    const tabB = store.getState().openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "agent-b" },
      intent: "reveal",
    })!;
    const tabFile = store.getState().openTab({
      workspaceKey,
      target: { kind: "file", path: "/repo/notes.md" },
      intent: "reveal",
    })!;
    const sidePaneId = store.getState().splitPaneEmpty(workspaceKey, {
      targetPaneId: "main",
      position: "right",
    })!;

    store.getState().focusTab(workspaceKey, tabA);
    store.getState().focusTab(workspaceKey, tabFile);
    store.getState().moveTabToPane(workspaceKey, tabFile, sidePaneId);

    const layout = store.getState().layoutByWorkspace[workspaceKey]!;
    expect(layout.focusedPaneId).toBe(sidePaneId);
    expect(findPaneById(layout.root, sidePaneId)?.focusedTabId).toBe(tabFile);
    expect(findPaneById(layout.root, "main")?.tabIds).toEqual([tabA, tabB]);
    expect(findPaneById(layout.root, "main")?.focusedTabId).toBe(tabA);
  });

  it("explicit pane-local reveal returns the source pane to its most recently focused tab", () => {
    const store = createWorkspaceLayoutStore(workspaceLayoutIds);
    const workspaceKey = "server:pane-reveal-recency";
    const tabA = store.getState().openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "agent-a" },
      intent: "reveal",
    })!;
    store.getState().openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "agent-b" },
      intent: "reveal",
    });
    const fileTarget = { kind: "file", path: "/repo/notes.md" } as const;
    const tabFile = store.getState().openTab({
      workspaceKey,
      target: fileTarget,
      intent: "reveal",
    })!;
    const sidePaneId = store.getState().ensureSidePane(workspaceKey, { focus: false })!;

    store.getState().focusTab(workspaceKey, tabA);
    store.getState().focusTab(workspaceKey, tabFile);
    store.getState().openTab({
      workspaceKey,
      target: fileTarget,
      intent: "reveal",
      placement: { mode: "pane", paneId: sidePaneId },
    });

    const layout = store.getState().layoutByWorkspace[workspaceKey]!;
    expect(findPaneById(layout.root, "main")?.focusedTabId).toBe(tabA);
    expect(findPaneById(layout.root, sidePaneId)?.focusedTabId).toBe(tabFile);
  });

  it("seeds focus recency from a hydrated layout on the first tab switch", () => {
    const store = createWorkspaceLayoutStore(workspaceLayoutIds);
    const workspaceKey = "server:hydrated-recency";
    store.setState((state) => ({
      ...state,
      layoutByWorkspace: {
        ...state.layoutByWorkspace,
        [workspaceKey]: {
          root: createPane({
            id: "main",
            tabIds: ["agent_a", "agent_b", "file_/repo/notes.md"],
            focusedTabId: "agent_a",
          }),
          focusedPaneId: "main",
        },
      },
    }));

    store.getState().focusTab(workspaceKey, "file_/repo/notes.md");
    store.getState().splitPane(workspaceKey, {
      tabId: "file_/repo/notes.md",
      targetPaneId: "main",
      position: "right",
    });

    const layout = store.getState().layoutByWorkspace[workspaceKey]!;
    expect(findPaneById(layout.root, "main")?.focusedTabId).toBe("agent_a");
  });

  it("falls back to a same-pane parent tab when relocating immediately after hydration", () => {
    const store = createWorkspaceLayoutStore(workspaceLayoutIds);
    const workspaceKey = "server:hydrated-parent-fallback";
    store.setState((state) => ({
      ...state,
      layoutByWorkspace: {
        ...state.layoutByWorkspace,
        [workspaceKey]: {
          root: createPane({
            id: "main",
            tabIds: ["agent_a", "agent_b", "file_/repo/notes.md"],
            focusedTabId: "file_/repo/notes.md",
          }),
          focusedPaneId: "main",
          parentTabIdByTabId: { "file_/repo/notes.md": "agent_a" },
        },
      },
    }));

    store.getState().splitPane(workspaceKey, {
      tabId: "file_/repo/notes.md",
      targetPaneId: "main",
      position: "right",
    });

    const layout = store.getState().layoutByWorkspace[workspaceKey]!;
    expect(findPaneById(layout.root, "main")?.focusedTabId).toBe("agent_a");
  });

  it("tracks multi-step recency and preserves history across convertDraftToAgent", () => {
    const store = createWorkspaceLayoutStore(workspaceLayoutIds);
    const workspaceKey = "server:multi-step-recency";
    const tabA = store.getState().openTab({
      workspaceKey,
      target: { kind: "draft", draftId: "draft-a" },
      intent: "reveal",
    })!;
    const tabB = store.getState().openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "agent-b" },
      intent: "reveal",
    })!;
    const tabFile = store.getState().openTab({
      workspaceKey,
      target: { kind: "file", path: "/repo/notes.md" },
      intent: "reveal",
    })!;

    store.getState().focusTab(workspaceKey, tabB);
    store.getState().focusTab(workspaceKey, tabA);
    store.getState().focusTab(workspaceKey, tabFile);
    const convertedA = store.getState().convertDraftToAgent(workspaceKey, tabA, "agent-a")!;

    store.getState().splitPane(workspaceKey, {
      tabId: tabFile,
      targetPaneId: "main",
      position: "right",
    });
    expect(
      findPaneById(store.getState().layoutByWorkspace[workspaceKey]!.root, "main")?.focusedTabId,
    ).toBe(convertedA);

    store.getState().focusTab(workspaceKey, convertedA);
    store.getState().splitPane(workspaceKey, {
      tabId: convertedA,
      targetPaneId: "main",
      position: "bottom",
    });
    expect(
      findPaneById(store.getState().layoutByWorkspace[workspaceKey]!.root, "main")?.focusedTabId,
    ).toBe(tabB);
  });

  it("keeps the source pane focused tab unchanged when dragging an unfocused tab", () => {
    const store = createWorkspaceLayoutStore(workspaceLayoutIds);
    const workspaceKey = "server:unfocused-drag";
    const tabA = store.getState().openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "agent-a" },
      intent: "reveal",
    })!;
    store.getState().openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "agent-b" },
      intent: "reveal",
    });
    const tabFile = store.getState().openTab({
      workspaceKey,
      target: { kind: "file", path: "/repo/notes.md" },
      intent: "reveal",
    })!;

    store.getState().focusTab(workspaceKey, tabA);
    store.getState().splitPane(workspaceKey, {
      tabId: tabFile,
      targetPaneId: "main",
      position: "right",
    });

    expect(
      findPaneById(store.getState().layoutByWorkspace[workspaceKey]!.root, "main")?.focusedTabId,
    ).toBe(tabA);
  });

  it("closeTabs closes multiple tabs and unpins agents in one Zustand commit and one persist write", async () => {
    const writes: string[] = [];
    const values = new Map<string, string>();
    const storage = {
      getItem: async (key: string) => values.get(key) ?? null,
      setItem: async (key: string, value: string) => {
        writes.push(key);
        values.set(key, value);
      },
      removeItem: async (key: string) => {
        values.delete(key);
      },
    };
    const store = createWorkspaceLayoutStore(workspaceLayoutIds, storage);
    await store.persist.rehydrate();
    const workspaceKey = "server:atomic-bulk-close";

    const stayTab = store.getState().openTab({
      workspaceKey,
      target: { kind: "file", path: "/repo/stay.ts" },
      intent: "reveal",
    })!;
    const a1 = store.getState().openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "a1" },
      intent: "reveal",
      pin: true,
    })!;
    const a2 = store.getState().openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "a2" },
      intent: "reveal",
      pin: true,
    })!;
    const fileTab = store.getState().openTab({
      workspaceKey,
      target: { kind: "file", path: "/repo/close.ts" },
      intent: "reveal",
    })!;

    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });
    writes.length = 0;

    store
      .getState()
      .closeTabs(workspaceKey, [
        { tabId: a1, unpinAgent: true, hideAgent: false },
        { tabId: a2, unpinAgent: true, hideAgent: false },
        { tabId: fileTab },
      ]);

    unsubscribe();

    expect(notifications).toBe(1);
    expect(writes).toHaveLength(1);
    expect(
      contentTabs(store.getState().getWorkspaceTabs(workspaceKey)).map((t) => t.tabId),
    ).toEqual([stayTab]);
    expect(store.getState().pinnedAgentIdsByWorkspace[workspaceKey]).toBeUndefined();
    expect(store.getState().hiddenAgentIdsByWorkspace[workspaceKey]).toBeUndefined();
  });
});

describe("shared workspace tab layouts", () => {
  const workspaceKey = "test-host:tab-sync";
  const makeStore = () =>
    createWorkspaceLayoutStore(createDeterministicWorkspaceLayoutIds(), {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    });

  const sharedAgent = { tabId: "draft_x", target: { kind: "agent" as const, agentId: "A" } };

  const file = (path: string) => ({
    tabId: `file_${path}`,
    target: { kind: "file" as const, path },
  });
  const sharedLayout = (
    tabs: WorkspaceTabLayoutState["tabs"],
    revision = 1,
  ): WorkspaceTabLayoutState => ({ tabs, revision, hiddenAgentIds: [], pinnedAgentIds: [] });
  const onlineWriter = {
    hasWorkspace: true,
    connected: true,
    canWrite: true,
    syncSplits: false,
    desktop: true,
  };

  function mockSync(store: ReturnType<typeof makeStore>, initial: WorkspaceTabLayoutState) {
    let daemonLayout = initial;
    let writable = true;
    const client = {
      getLastServerInfoMessage: (): ReturnType<DaemonClient["getLastServerInfoMessage"]> => ({
        status: "server_info",
        serverId: "test-host",
        hostname: null,
        version: null,
        protocolVersion: 1,
        permissions: writable ? ["workspace.read", "workspace.write"] : ["workspace.read"],
      }),
      applyWorkspaceTabLayout: vi.fn<DaemonClient["applyWorkspaceTabLayout"]>(async (request) => {
        daemonLayout = {
          ...applyWorkspaceTabLayoutOperations(daemonLayout, request.operations, true),
          revision: daemonLayout.revision + 1,
        };
        return daemonLayout;
      }),
    };
    const onReady = vi.fn();
    const onError = vi.fn();
    return {
      client,
      onReady,
      onError,
      setWritable: (next: boolean) => {
        writable = next;
      },
      create: (key = workspaceKey, layoutStore = store) =>
        createWorkspaceTabSync({
          client,
          workspaceId: "tab-sync",
          workspaceKey: key,
          store: layoutStore,
          onReady,
          onError,
        }),
    };
  }

  it("loads the viewer's initial layout and live updates with no write RPC", async () => {
    const store = makeStore();
    const initial = sharedLayout([sharedAgent]);
    const sync = mockSync(store, initial);
    sync.setWritable(false);
    const viewer = sync.create();
    const viewerStatus = { ...onlineWriter, canWrite: false };
    viewer.update({ ...viewerStatus, state: initial });
    expect(sync.onReady).toHaveBeenLastCalledWith(true);
    expect(store.getState().projectSharedTabLayout(workspaceKey, false).tabs).toEqual(initial.tabs);

    const opened = file("local.ts");
    store.getState().openTab({ workspaceKey, target: opened.target, intent: "reveal" });
    const updated = sharedLayout([file("from-writer.ts")], 2);
    viewer.update({ ...viewerStatus, state: updated });
    expect(store.getState().projectSharedTabLayout(workspaceKey, false).tabs).toEqual([
      ...updated.tabs,
      opened,
    ]);
    viewer.dispose();
    expect(sync.client.applyWorkspaceTabLayout).not.toHaveBeenCalled();
    expect(sync.onError).not.toHaveBeenCalled();
    expect(store.getState().pendingSharedTabEditsByWorkspace).toEqual({});
  });

  it("replays an offline open after switching workspaces, reconnecting and returning", async () => {
    let saved: string | null = null;
    const storage = {
      getItem: () => saved,
      setItem: (_key: string, value: string) => {
        saved = value;
      },
      removeItem: () => {
        saved = null;
      },
    };
    const store = createWorkspaceLayoutStore(createDeterministicWorkspaceLayoutIds(), storage);
    await store.persist.rehydrate();
    const initial = sharedLayout([sharedAgent]);
    const sync = mockSync(store, initial);
    const first = sync.create();
    first.update({ ...onlineWriter, state: initial });
    first.update({ ...onlineWriter, connected: false, state: initial });
    const opened = file("offline.ts");
    store.getState().openTab({
      workspaceKey,
      target: { ...opened.target, lineStart: 9 },
      intent: "reveal",
      state: "editor state",
    });
    first.dispose();

    const elsewhere = sync.create("another-host:tab-sync");
    elsewhere.update({ ...onlineWriter, state: initial });
    expect(sync.client.applyWorkspaceTabLayout).not.toHaveBeenCalled();
    elsewhere.dispose();

    const reopenedStore = createWorkspaceLayoutStore(
      createDeterministicWorkspaceLayoutIds(),
      storage,
    );
    await reopenedStore.persist.rehydrate();
    expect(reopenedStore.getState().pendingSharedTabEditsByWorkspace).toEqual({
      [workspaceKey]: [{ kind: "open", tab: opened }],
    });
    const returned = sync.create(workspaceKey, reopenedStore);
    returned.update({ ...onlineWriter, state: initial });
    expect(reopenedStore.getState().projectSharedTabLayout(workspaceKey, false).tabs).toEqual([
      ...initial.tabs,
      opened,
    ]);
    await vi.waitFor(() => expect(sync.client.applyWorkspaceTabLayout).toHaveBeenCalledOnce());
    expect(sync.client.applyWorkspaceTabLayout).toHaveBeenCalledWith(
      expect.objectContaining({ operations: [{ kind: "open", tab: opened }], seed: undefined }),
    );
    expect(reopenedStore.getState().pendingSharedTabEditsByWorkspace).toEqual({});
    returned.dispose();
  });

  it("does not drain offline edits when the new handshake is read-only", () => {
    const store = makeStore();
    const initial = sharedLayout([sharedAgent]);
    const sync = mockSync(store, initial);
    const controller = sync.create();
    controller.update({ ...onlineWriter, connected: false, state: initial });
    store.getState().openTab({ workspaceKey, target: file("offline.ts").target, intent: "reveal" });

    sync.setWritable(false);
    controller.update({ ...onlineWriter, state: initial });
    expect(store.getState().pendingSharedTabEditsByWorkspace[workspaceKey]).toHaveLength(1);
    controller.update({ ...onlineWriter, canWrite: false, state: initial });
    controller.dispose();
    expect(sync.client.applyWorkspaceTabLayout).not.toHaveBeenCalled();
    expect(store.getState().pendingSharedTabEditsByWorkspace).toEqual({});
  });

  it("keeps a requested file and its focus when an existing shared layout first arrives", async () => {
    const store = makeStore();
    const initial = sharedLayout([sharedAgent]);
    const sync = mockSync(store, initial);
    const controller = sync.create();
    controller.update({ ...onlineWriter, hasWorkspace: false });
    const opened = file("requested.ts");
    store.getState().deferOpenTab({ workspaceKey, target: opened.target, intent: "reveal" });
    // Model an open consumed before the first sync and another edit during initialization.
    store.getState().consumePendingOpen(workspaceKey);
    store
      .getState()
      .openTab({ workspaceKey, target: file("background.ts").target, intent: "background" });
    controller.update({ ...onlineWriter, state: initial });

    const layout = store.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneById(layout.root, layout.focusedPaneId)?.focusedTabId).toBe(opened.tabId);
    expect(store.getState().projectSharedTabLayout(workspaceKey, false).tabs).toEqual([
      sharedAgent,
      opened,
      file("background.ts"),
    ]);
    await vi.waitFor(() => expect(sync.client.applyWorkspaceTabLayout).toHaveBeenCalledOnce());
    controller.dispose();
  });

  it("keeps a dirty file local after a remote close and closes it when saved", () => {
    const store = makeStore();
    const dirty = file("modified.ts");
    const clean = file("clean.ts");
    const initial = sharedLayout([sharedAgent, clean, dirty]);
    const sync = mockSync(store, initial);
    const controller = sync.create();
    const panel = { workspace: workspaceRef("test-host", "tab-sync"), tabId: dirty.tabId };
    try {
      controller.update({ ...onlineWriter, state: initial });
      store.getState().focusTab(workspaceKey, dirty.tabId);
      store.getState().setTabState(workspaceKey, dirty.tabId, "local cursor");
      setPanelInstanceAttributes(panel, { modified: true });
      const updated = sharedLayout([sharedAgent], 2);
      controller.update({ ...onlineWriter, state: updated });

      const layout = store.getState().layoutByWorkspace[workspaceKey];
      expect(findPaneById(layout.root, layout.focusedPaneId)?.focusedTabId).toBe(dirty.tabId);
      expect(store.getState().getWorkspaceTabs(workspaceKey)).toContainEqual(
        expect.objectContaining({
          ...dirty,
          state: "local cursor",
          retainedAfterRemoteClose: true,
        }),
      );
      expect(
        store
          .getState()
          .getWorkspaceTabs(workspaceKey)
          .some(({ tabId }) => tabId === clean.tabId),
      ).toBe(false);
      expect(store.getState().projectSharedTabLayout(workspaceKey, false).tabs).toEqual(
        updated.tabs,
      );

      setPanelInstanceAttributes(panel, { modified: false });
      store.getState().closeSavedRetainedFile(workspaceKey, dirty.tabId);
      expect(
        store
          .getState()
          .getWorkspaceTabs(workspaceKey)
          .some(({ tabId }) => tabId === dirty.tabId),
      ).toBe(false);
      expect(store.getState().pendingSharedTabEditsByWorkspace).toEqual({});
      expect(sync.client.applyWorkspaceTabLayout).not.toHaveBeenCalled();
    } finally {
      setPanelInstanceAttributes(panel, { modified: false });
      controller.dispose();
    }
  });

  it("sends the dragged tab and drop anchors when another client reorders a neighbor", async () => {
    const store = makeStore();
    const [a, b, c, x] = ["A", "B", "C", "X"].map(file);
    const initial = sharedLayout([a, b, c, x]);
    const concurrent = sharedLayout([a, x, b, c], 2);
    const sync = mockSync(store, concurrent);
    const controller = sync.create();
    controller.update({ ...onlineWriter, state: initial });
    store.getState().reorderTabsInPane(
      workspaceKey,
      "main",
      [b, a, c, x].map(({ tabId }) => tabId),
      a.tabId,
    );
    controller.update({ ...onlineWriter, state: concurrent });

    await vi.waitFor(() => expect(sync.client.applyWorkspaceTabLayout).toHaveBeenCalledOnce());
    expect(sync.client.applyWorkspaceTabLayout).toHaveBeenCalledWith(
      expect.objectContaining({
        operations: [{ kind: "move", tabId: a.tabId, after: b.tabId, before: c.tabId }],
      }),
    );
    expect(store.getState().projectSharedTabLayout(workspaceKey, false).tabs).toEqual([x, b, a, c]);
    controller.dispose();
  });

  it("keeps syncing after a timed-out tab request and does not resend its move", async () => {
    vi.useFakeTimers();
    const store = makeStore();
    const [a, b, c, d, e] = ["A", "B", "C", "D", "E"].map(file);
    const initial = sharedLayout([a, b, c]);
    const sync = mockSync(store, initial);
    const apply = sync.client.applyWorkspaceTabLayout;
    const reachDaemon = apply.getMockImplementation()!;
    // The daemon applies the batch, but the answer never arrives.
    apply.mockImplementationOnce(async (request) => {
      await reachDaemon(request);
      throw new Error("Request timed out");
    });
    const controller = sync.create();
    try {
      controller.update({ ...onlineWriter, state: initial });
      store.getState().reorderTabsInPane(
        workspaceKey,
        "main",
        [b, a, c].map(({ tabId }) => tabId),
        a.tabId,
      );
      store.getState().openTab({ workspaceKey, target: d.target, intent: "background" });
      await vi.advanceTimersByTimeAsync(50);
      expect(apply).toHaveBeenCalledOnce();
      expect(sync.onError).toHaveBeenCalledOnce();
      expect(store.getState().projectSharedTabLayout(workspaceKey, false).tabs).toEqual([
        b,
        a,
        c,
        d,
      ]);

      await vi.advanceTimersByTimeAsync(1_050);
      expect(apply).toHaveBeenCalledTimes(2);
      expect(apply.mock.calls[1][0].operations).toEqual([{ kind: "open", tab: d }]);

      store.getState().openTab({ workspaceKey, target: e.target, intent: "background" });
      await vi.advanceTimersByTimeAsync(50);
      expect(apply).toHaveBeenCalledTimes(3);
      expect(apply.mock.calls[2][0].operations).toEqual([{ kind: "open", tab: e }]);
      expect(await apply.mock.results[2].value).toMatchObject({ tabs: [b, a, c, d, e] });
      expect(store.getState().projectSharedTabLayout(workspaceKey, false).tabs).toEqual([
        b,
        a,
        c,
        d,
        e,
      ]);
      expect(sync.onError).toHaveBeenCalledOnce();
    } finally {
      controller.dispose();
      vi.useRealTimers();
    }
  });

  it("shows the daemon's order when a failed move never reached it", async () => {
    vi.useFakeTimers();
    const store = makeStore();
    const [a, b, c] = ["A", "B", "C"].map(file);
    const initial = sharedLayout([a, b, c]);
    const sync = mockSync(store, initial);
    const apply = sync.client.applyWorkspaceTabLayout;
    apply.mockRejectedValueOnce(new Error("Request timed out"));
    const controller = sync.create();
    try {
      controller.update({ ...onlineWriter, state: initial });
      store.getState().reorderTabsInPane(
        workspaceKey,
        "main",
        [b, a, c].map(({ tabId }) => tabId),
        a.tabId,
      );
      await vi.advanceTimersByTimeAsync(50);
      expect(apply).toHaveBeenCalledOnce();
      expect(store.getState().projectSharedTabLayout(workspaceKey, false).tabs).toEqual([b, a, c]);

      await vi.advanceTimersByTimeAsync(1_050);
      expect(apply).toHaveBeenCalledTimes(2);
      expect(apply.mock.calls[1][0].operations).toEqual([]);
      expect(store.getState().projectSharedTabLayout(workspaceKey, false).tabs).toEqual([a, b, c]);
    } finally {
      controller.dispose();
      vi.useRealTimers();
    }
  });

  it("focuses a shared agent when the main pane starts with a launcher alone", () => {
    const store = makeStore();
    expect(store.getState().layoutByWorkspace[workspaceKey]).toBeUndefined();

    store
      .getState()
      .mergeSharedTabLayout(
        workspaceKey,
        { tabs: [sharedAgent], hiddenAgentIds: [], pinnedAgentIds: [] },
        false,
      );

    const layout = store.getState().layoutByWorkspace[workspaceKey];
    expect(layout.focusedPaneId).toBe("main");
    expect(findPaneById(layout.root, "main")).toMatchObject({
      tabIds: [sharedAgent.tabId],
      focusedTabId: sharedAgent.tabId,
    });
  });

  it("keeps a focused launcher opened beside an agent", () => {
    const store = makeStore();
    const firstAgent = { tabId: "draft_b", target: { kind: "agent" as const, agentId: "B" } };
    store
      .getState()
      .mergeSharedTabLayout(
        workspaceKey,
        { tabs: [firstAgent], hiddenAgentIds: [], pinnedAgentIds: [] },
        false,
      );
    const launcherId = store.getState().openTab({
      workspaceKey,
      target: { kind: "new_tab" },
      intent: "new",
    })!;

    store.getState().mergeSharedTabLayout(
      workspaceKey,
      {
        tabs: [firstAgent, sharedAgent],
        hiddenAgentIds: [],
        pinnedAgentIds: [],
      },
      false,
    );

    const layout = store.getState().layoutByWorkspace[workspaceKey];
    expect(findPaneById(layout.root, "main")).toMatchObject({
      tabIds: [firstAgent.tabId, launcherId, sharedAgent.tabId],
      focusedTabId: launcherId,
    });
  });

  it("keeps local focus, state, and tab neighbours while applying the shared order", () => {
    const store = makeStore();
    const open = store.getState().openTab;
    open({
      workspaceKey,
      intent: "reveal",
      target: { kind: "file", path: "one.ts", lineStart: 12 },
    });
    store.getState().setTabState(workspaceKey, "file_one.ts", "local cursor");
    open({ workspaceKey, intent: "reveal", target: { kind: "draft", draftId: "local-draft" } });
    open({ workspaceKey, intent: "reveal", target: { kind: "file", path: "two.ts" } });
    store.getState().focusTab(workspaceKey, "local-draft");
    const current = store.getState().projectSharedTabLayout(workspaceKey, false);
    expect(current.tabs).toEqual([
      { tabId: "file_one.ts", target: { kind: "file", path: "one.ts" } },
      { tabId: "file_two.ts", target: { kind: "file", path: "two.ts" } },
    ]);
    store.getState().mergeSharedTabLayout(
      workspaceKey,
      {
        ...current,
        tabs: current.tabs.toReversed(),
        hiddenAgentIds: ["hidden"],
        pinnedAgentIds: ["pinned"],
      },
      false,
    );
    const state = store.getState();
    const layout = state.layoutByWorkspace[workspaceKey];
    const pane = findPaneById(layout.root, layout.focusedPaneId);
    expect(pane?.tabIds).toEqual(["file_two.ts", "file_one.ts", "local-draft"]);
    expect(pane?.focusedTabId).toBe("local-draft");
    expect(
      state.getWorkspaceTabs(workspaceKey).find((tab) => tab.tabId === "file_one.ts"),
    ).toMatchObject({
      state: "local cursor",
      target: { lineStart: 12 },
    });
    expect(state.hiddenAgentIdsByWorkspace[workspaceKey]).toEqual(new Set(["hidden"]));
    expect(state.pinnedAgentIdsByWorkspace[workspaceKey]).toEqual(new Set(["pinned"]));
    expect(findPaneById(layout.root, "explorer")?.hidden).toBe(true);
  });

  it("rebases a local move without replacing tabs opened on another device", () => {
    const store = makeStore();
    for (const path of ["a.ts", "b.ts", "c.ts"]) {
      store.getState().openTab({ workspaceKey, intent: "reveal", target: { kind: "file", path } });
    }
    const before = store.getState().projectSharedTabLayout(workspaceKey, false);
    const [a, b, c] = before.tabs;
    const operations = diffWorkspaceTabLayout(before, { ...before, tabs: [b, c, a] });
    expect(operations).toEqual([{ kind: "move", tabId: a.tabId }]);
    const independent = { tabId: "file_d.ts", target: { kind: "file" as const, path: "d.ts" } };
    const remote = { ...before, tabs: [a, independent, b, c] };
    expect(applyWorkspaceTabLayoutOperations(remote, operations, false).tabs).toEqual([
      independent,
      b,
      c,
      a,
    ]);
  });

  it("uses local panes when splits are off and installs the shared tree on an eligible desktop", () => {
    const store = makeStore();
    const one = { tabId: "file_one.ts", target: { kind: "file" as const, path: "one.ts" } };
    const two = { tabId: "file_two.ts", target: { kind: "file" as const, path: "two.ts" } };
    const tree = {
      tabs: [one, two],
      hiddenAgentIds: [],
      pinnedAgentIds: [],
      split: {
        rootId: "two-columns",
        nodes: [
          { kind: "pane" as const, id: "first", tabIds: [one.tabId] },
          { kind: "pane" as const, id: "second", tabIds: [two.tabId] },
          {
            kind: "group" as const,
            id: "two-columns",
            direction: "horizontal" as const,
            childIds: ["first", "second"],
            sizes: [0.6, 0.4],
          },
        ],
      },
    };
    store
      .getState()
      .mergeSharedTabLayout(workspaceKey, tree, syncsWorkspaceSplits("desktop", false));
    let state = store.getState();
    expect(collectAllPanes(state.layoutByWorkspace[workspaceKey].root)).toHaveLength(1);
    expect(state.getTabDestination(workspaceKey, one.tabId)).toMatchObject({ paneId: "main" });
    state.mergeSharedTabLayout(workspaceKey, tree, syncsWorkspaceSplits("desktop", true));
    state = store.getState();
    expect(state.getTabDestination(workspaceKey, one.tabId)).toMatchObject({ paneId: "first" });
    expect(state.getTabDestination(workspaceKey, two.tabId)).toMatchObject({ paneId: "second" });
    expect(state.splitSizesByWorkspace[workspaceKey]["two-columns"]).toEqual([0.6, 0.4]);

    const other = makeStore();
    for (const [device, paneId] of [
      [store, "first"],
      [other, "second"],
    ] as const) {
      device.getState().mergeSharedTabLayout(workspaceKey, tree, true);
      device.getState().focusPane(workspaceKey, paneId);
      const unassigned = {
        tabId: "file_mobile.ts",
        target: { kind: "file" as const, path: "mobile.ts" },
      };
      device.getState().mergeSharedTabLayout(workspaceKey, { ...tree, tabs: [unassigned] }, true);
      expect(device.getState().getTabDestination(workspaceKey, unassigned.tabId)).toMatchObject({
        paneId: "first",
      });
    }
    store.getState().mergeSharedTabLayout(workspaceKey, tree, true);
    state = store.getState();

    const opened = { tabId: "file_new.ts", target: { kind: "file" as const, path: "new.ts" } };
    state.mergeSharedTabLayout(workspaceKey, { ...tree, tabs: [one, two, opened] }, false);
    expect(store.getState().getTabDestination(workspaceKey, opened.tabId)).toMatchObject({
      paneId: "second",
    });
    state.mergeSharedTabLayout(workspaceKey, { ...tree, tabs: [two, opened] }, false);
    expect(store.getState().getTabDestination(workspaceKey, one.tabId)).toBeNull();
  });
});
