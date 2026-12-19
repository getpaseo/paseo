import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { expect, it } from "vitest";
import type { StateStorage } from "zustand/middleware";
import {
  createWorkspaceLayoutStore,
  collectAllTabs,
  findPaneById,
  selectExplorerSidebarPaneId,
} from "./workspace-layout-store";
import { deriveWorkspacePaneState } from "../screens/workspace/workspace-pane-state";
import { selectVisibleAgentIds } from "../screens/workspace/visible-agent-ids";

Object.assign(globalThis, { indexedDB, IDBKeyRange });

it.each([1, 2])("restores version %i panes that stored only tab IDs", async (version) => {
  const workspaceKey = "server:legacy";
  const values = new Map([
    [
      "workspace-layout-state",
      JSON.stringify({
        version,
        state: {
          layoutByWorkspace: {
            [workspaceKey]: {
              focusedPaneId: "drafts",
              root: {
                kind: "group",
                group: {
                  id: "split",
                  direction: "horizontal",
                  sizes: [0.6, 0.4],
                  children: [
                    {
                      kind: "pane",
                      pane: { id: "drafts", tabIds: ["draft-1"], focusedTabId: "draft-1" },
                    },
                    {
                      kind: "pane",
                      pane: { id: "empty", tabIds: [], focusedTabId: null },
                    },
                  ],
                },
              },
            },
          },
        },
      }),
    ],
  ]);
  const storage: StateStorage = {
    getItem: (name) => values.get(name) ?? null,
    setItem: (name, value) => {
      values.set(name, value);
    },
    removeItem: (name) => {
      values.delete(name);
    },
  };
  const store = createWorkspaceLayoutStore(undefined, storage);

  await store.persist.rehydrate();

  const layout = store.getState().layoutByWorkspace[workspaceKey];
  expect(layout?.focusedPaneId).toBe("drafts");
  expect(findPaneById(layout.root, "drafts")?.focusedTabId).toBe("draft-1");
  expect(findPaneById(layout.root, "empty")?.tabIds).toHaveLength(1);
  expect(collectAllTabs(layout.root)).toContainEqual(
    expect.objectContaining({ tabId: "draft-1", target: { kind: "draft", draftId: "draft-1" } }),
  );
  expect(values.has("workspace-layout-state")).toBe(true);
});

it("skips unchanged reconciliations and immediately saves real layout changes", async () => {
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
  const store = createWorkspaceLayoutStore(undefined, storage);
  await store.persist.rehydrate();
  const workspaceKey = "server:workspace";
  const openAgent = (agentId: string) =>
    store.getState().openTab({
      workspaceKey,
      target: { kind: "agent", agentId },
      intent: "reveal",
    });
  openAgent("agent-1");
  const layout = store.getState().layoutByWorkspace[workspaceKey];
  const writesBefore = writes;
  expect(writesBefore).toBe(1);
  for (let index = 0; index < 50; index += 1) {
    store.getState().reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: ["agent-1"],
      autoOpenAgentIds: ["agent-1"],
      knownTerminalIds: [],
      standaloneTerminalIds: [],
    });
  }
  expect(store.getState().layoutByWorkspace[workspaceKey]).toBe(layout);
  expect(writes).toBe(writesBefore);

  openAgent("agent-2");
  expect(writes).toBe(writesBefore + 1);
  const restored = createWorkspaceLayoutStore(undefined, storage);
  await restored.persist.rehydrate();
  expect(restored.getState().layoutByWorkspace[workspaceKey]).toEqual(
    store.getState().layoutByWorkspace[workspaceKey],
  );
});

it("hydrates a saved preview collision and persists the repaired identities", async () => {
  const workspaceKey = "server:workspace";
  const duplicateId = "file_a.ts";
  const values = new Map([
    [
      "workspace-layout-state",
      JSON.stringify({
        version: 2,
        state: {
          layoutByWorkspace: {
            [workspaceKey]: {
              root: {
                kind: "group",
                group: {
                  id: "split",
                  direction: "horizontal",
                  sizes: [0.5, 0.5],
                  children: [
                    { id: "main", path: "b.ts" },
                    { id: "right", path: "a.ts" },
                  ].map(({ id, path }) => ({
                    kind: "pane",
                    pane: {
                      id,
                      tabIds: [duplicateId],
                      focusedTabId: duplicateId,
                      tabs: [{ tabId: duplicateId, target: { kind: "file", path }, createdAt: 1 }],
                    },
                  })),
                },
              },
              focusedPaneId: "right",
            },
          },
        },
      }),
    ],
  ]);
  const storage: StateStorage = {
    getItem: (name) => values.get(name) ?? null,
    setItem: (name, value) => {
      values.set(name, value);
    },
    removeItem: (name) => {
      values.delete(name);
    },
  };
  const store = createWorkspaceLayoutStore(undefined, storage);
  await store.persist.rehydrate();
  const layout = store.getState().layoutByWorkspace[workspaceKey];
  const tabs = collectAllTabs(layout.root);

  expect(tabs.filter((tab) => tab.target.kind === "file").map((tab) => tab.tabId)).toEqual([
    "file_b.ts",
    "file_a.ts",
  ]);
  expect(
    deriveWorkspacePaneState({ layout, tabs, paneId: "main" }).activeTab?.descriptor.target,
  ).toEqual({
    kind: "file",
    path: "b.ts",
  });
  expect(
    deriveWorkspacePaneState({ layout, tabs, paneId: "right" }).activeTab?.descriptor.target,
  ).toEqual({
    kind: "file",
    path: "a.ts",
  });
  store.getState().focusTab(workspaceKey, "file_b.ts");
  expect(store.getState().layoutByWorkspace[workspaceKey].focusedPaneId).toBe("main");

  const reloaded = createWorkspaceLayoutStore(undefined, storage);
  await reloaded.persist.rehydrate();
  expect(reloaded.getState().layoutByWorkspace[workspaceKey]).toEqual(
    store.getState().layoutByWorkspace[workspaceKey],
  );
});

it("keeps the saved layout when the shell publishes its layout mode before hydration", async () => {
  const values = new Map<string, string>();
  const storage: StateStorage = {
    getItem: (name) => values.get(name) ?? null,
    setItem: (name, value) => {
      values.set(name, value);
    },
    removeItem: (name) => {
      values.delete(name);
    },
  };
  const workspaceKey = "server:workspace";
  const saved = createWorkspaceLayoutStore(undefined, storage);
  await saved.persist.rehydrate();
  saved.getState().openTab({
    workspaceKey,
    target: { kind: "file", path: "notes.md" },
    intent: "reveal",
  });

  // A page load: the shell publishes its mode from the first commit, before the read settles.
  const loaded = createWorkspaceLayoutStore(undefined, storage);
  loaded.getState().setLayoutMode("single-pane");
  await new Promise<void>((resolve) => loaded.persist.onFinishHydration(() => resolve()));
  expect(loaded.getState().layoutByWorkspace[workspaceKey]).toEqual(
    saved.getState().layoutByWorkspace[workspaceKey],
  );

  // Leaving the page before any other layout change must not lose the tabs.
  const reloaded = createWorkspaceLayoutStore(undefined, storage);
  await reloaded.persist.rehydrate();
  expect(reloaded.getState().layoutByWorkspace[workspaceKey]).toEqual(
    saved.getState().layoutByWorkspace[workspaceKey],
  );
});

it("keeps every saved layout when a draft tab's setup carries a nested provider option", async () => {
  const values = new Map<string, string>();
  const storage: StateStorage = {
    getItem: (name) => values.get(name) ?? null,
    setItem: (name, value) => {
      values.set(name, value);
    },
    removeItem: (name) => {
      values.delete(name);
    },
  };
  const store = createWorkspaceLayoutStore(undefined, storage);
  await store.persist.rehydrate();
  store.getState().openTab({
    workspaceKey: "server:kept",
    target: { kind: "agent", agentId: "agent-1" },
    intent: "reveal",
  });
  store.getState().openTab({
    workspaceKey: "server:forked",
    target: {
      kind: "draft",
      draftId: "draft-1",
      setup: {
        provider: "codex",
        cwd: "/repo",
        modeId: null,
        model: null,
        thinkingOptionId: null,
        providerOptions: { sandbox_workspace_write: { network_access: true }, max_turns: 3 },
      },
    },
    intent: "reveal",
  });

  const restored = createWorkspaceLayoutStore(undefined, storage);
  await restored.persist.rehydrate();

  expect(Object.keys(restored.getState().layoutByWorkspace).sort()).toEqual([
    "server:forked",
    "server:kept",
  ]);
  expect(JSON.stringify(restored.getState().layoutByWorkspace["server:forked"])).toContain(
    "network_access",
  );
});

it.each([1, 2])(
  "restores the agent pane after parked focus in storage version %i",
  async (version) => {
    const values = new Map<string, string>();
    const storage: StateStorage = {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => {
        values.set(key, value);
      },
      removeItem: (key) => {
        values.delete(key);
      },
    };
    const key = "host:workspace";
    const source = createWorkspaceLayoutStore(undefined, storage);
    await source.persist.rehydrate();
    source.getState().setLayoutMode("compact");
    source.getState().openTab({
      workspaceKey: key,
      target: { kind: "agent", agentId: "agent-a" },
      intent: "reveal",
    });
    source.getState().unfocusPane(key);
    expect(source.getState().layoutByWorkspace[key].focusedPaneId).toBeNull();
    const persisted = JSON.parse(values.get("workspace-layout-state")!);
    persisted.version = version;
    values.set("workspace-layout-state", JSON.stringify(persisted));
    const restored = createWorkspaceLayoutStore(undefined, storage);
    restored.getState().setLayoutMode("compact");
    await restored.persist.rehydrate();
    restored.getState().reconcileTabs(key, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: ["agent-a"],
      autoOpenAgentIds: ["agent-a"],
      knownTerminalIds: [],
      standaloneTerminalIds: [],
    });
    const layout = restored.getState().layoutByWorkspace[key];
    const tabs = collectAllTabs(layout.root);
    const restoredExplorerId = selectExplorerSidebarPaneId(restored.getState(), key);
    const main = deriveWorkspacePaneState({ layout, tabs });
    const visible = selectVisibleAgentIds({
      layout,
      tabs,
      routeFocused: true,
      focusedPaneOnly: true,
      explorerPaneId: restoredExplorerId,
      explorerVisible: false,
    });
    expect(layout.focusedPaneId).toBe("main");
    expect(main.activeTab?.descriptor.target).toEqual({ kind: "agent", agentId: "agent-a" });
    expect(main.tabs.map((t) => t.descriptor.kind)).toEqual(["agent"]);
    expect(visible).toEqual(["agent-a"]);
  },
);

it("hydrates legacy plugin tabs without params or identityKey and round-trips parameterized plugin tabs", async () => {
  const workspaceKey = "server:workspace";
  const values = new Map([
    [
      "workspace-layout-state",
      JSON.stringify({
        version: 2,
        state: {
          layoutByWorkspace: {
            [workspaceKey]: {
              root: {
                kind: "pane",
                pane: {
                  id: "main",
                  tabIds: ["plugin_workspace_6_review_8_overview"],
                  focusedTabId: "plugin_workspace_6_review_8_overview",
                  tabs: [
                    {
                      tabId: "plugin_workspace_6_review_8_overview",
                      target: {
                        kind: "plugin",
                        pluginId: "review",
                        panelId: "overview",
                        context: "workspace",
                      },
                      createdAt: 1,
                    },
                  ],
                },
              },
              focusedPaneId: "main",
            },
          },
        },
      }),
    ],
  ]);
  const storage: StateStorage = {
    getItem: (name) => values.get(name) ?? null,
    setItem: (name, value) => {
      values.set(name, value);
    },
    removeItem: (name) => {
      values.delete(name);
    },
  };
  const store = createWorkspaceLayoutStore(undefined, storage);
  await store.persist.rehydrate();
  expect(collectAllTabs(store.getState().layoutByWorkspace[workspaceKey].root)[0]?.target).toEqual({
    kind: "plugin",
    pluginId: "review",
    panelId: "overview",
    context: "workspace",
  });

  store.getState().openTab({
    workspaceKey,
    target: {
      kind: "plugin",
      pluginId: "review",
      panelId: "pr",
      context: "workspace",
      params: { prNumber: 42, commentId: "c1" },
      identityKey: "42",
    },
    intent: "reveal",
  });
  store.getState().openTab({
    workspaceKey,
    target: {
      kind: "plugin",
      pluginId: "review",
      panelId: "notes",
      context: "agent",
      agentId: "agent-1",
      params: { line: 9 },
      identityKey: "agent-1:9",
    },
    intent: "reveal",
  });

  const restored = createWorkspaceLayoutStore(undefined, storage);
  await restored.persist.rehydrate();
  expect(
    collectAllTabs(restored.getState().layoutByWorkspace[workspaceKey].root).map(
      (tab) => tab.target,
    ),
  ).toEqual(
    expect.arrayContaining([
      {
        kind: "plugin",
        pluginId: "review",
        panelId: "overview",
        context: "workspace",
      },
      {
        kind: "plugin",
        pluginId: "review",
        panelId: "pr",
        context: "workspace",
        params: { prNumber: 42, commentId: "c1" },
        identityKey: "42",
      },
      {
        kind: "plugin",
        pluginId: "review",
        panelId: "notes",
        context: "agent",
        agentId: "agent-1",
        params: { line: 9 },
        identityKey: "agent-1:9",
      },
    ]),
  );
});
