import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  PluginWorkspaceUnavailableError,
  type PluginPanelTarget,
  type PluginTabPlacement,
  type PluginWorkspaceLayout,
} from "@getpaseo/plugin/client";
import type { NavigationContainerRefWithCurrent } from "expo-router/react-navigation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerWorkspaceRouteNavigationRef } from "@/navigation/workspace-route-navigation";
import { setPanelInstanceAttributes } from "@/panels/panel-instance-attributes";
import { usePanelStore } from "@/stores/panel-store";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";
import {
  collectAllPanes,
  collectAllTabs,
  resolveGroupSizes,
  resolveMainSplitTree,
  selectExplorerSidebarPaneId,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { seedSessionHosts, seedSessionWorkspaces } from "@/test/seed-session";
import { createPluginAgentActionContext, createPluginWorkspaceActionContext } from "../actions";
import { createPluginClientStateSource } from "../client-state/source";
import { buildPluginCommandCenterContributions } from "../command-center/contributions";
import { pluginExecutionApprovals } from "../execution-approval";
import { pluginRegistry } from "../registry";
import { pluginWorkspaceLayoutSource } from "./index";

const SERVER_ID = "server-layout";
const WORKSPACE_ID = "workspace-1";
const WORKSPACE_KEY = `${SERVER_ID}:${WORKSPACE_ID}`;
const MODES = ["compact", "single-pane", "split-panes"] as const;
const initialPanelState = usePanelStore.getState();

/** An in-memory daemon: one `src` directory, and a record of what it was asked to archive. */
function createFakeDaemon() {
  const archived: string[] = [];
  const entry = (name: string, path: string, kind: "file" | "directory") => ({
    name,
    path,
    kind,
    size: 0,
    modifiedAt: "2026-11-01T00:00:00.000Z",
  });
  const directories: Record<string, ReturnType<typeof entry>[]> = {
    ".": [entry("src", "src", "directory")],
    src: [entry("a.ts", "src/a.ts", "file")],
  };
  return {
    archived,
    client: {
      observeEvents: () => ({
        ready: Promise.resolve({ subscriptionId: "events" }),
        subscribe: () => () => undefined,
        release: async () => undefined,
      }),
      async listDirectory(_root: string, path: string) {
        return { path, entries: directories[path] ?? [] };
      },
      async archiveAgent(agentId: string) {
        archived.push(agentId);
        return { archivedAt: "2026-11-01T00:00:00.000Z" };
      },
    } as unknown as DaemonClient,
  };
}

/** A plugin as the daemon catalog delivers it, registering panels the way an author does. */
function bundle(id: string, register: string) {
  return {
    id,
    requirements: { paseo: ">=0.8.0" },
    clientBundle: `(function(require) { return { default: function(plugin) {
      const Component = function() { return null; };
      ${register}
      return function() {};
    } }; })`,
  };
}

function workspacePanel(id: string, locations?: readonly string[]): string {
  return `plugin.addWorkspacePanel({ id: "${id}", title: "${id}", icon: "Square", Component, locations: ${JSON.stringify(locations)} });`;
}

const REVIEW_PANELS = [
  workspacePanel("overview"),
  workspacePanel("tree", ["explorer"]),
  workspacePanel("notes", ["workspace", "explorer"]),
  `plugin.addAgentPanel({ id: "chat", title: "chat", icon: "Square", Component });`,
].join("\n");

let daemon: ReturnType<typeof createFakeDaemon>;

function install(reviewPanels = REVIEW_PANELS): void {
  pluginExecutionApprovals.setDecision(SERVER_ID, "review", "approved");
  pluginExecutionApprovals.setDecision(SERVER_ID, "other", "approved");
  pluginRegistry.installCatalog(
    SERVER_ID,
    [bundle("review", reviewPanels), bundle("other", workspacePanel("board"))],
    { client: daemon.client, audio: { play: async () => 0 } },
  );
}

function handle(workspaceId = WORKSPACE_ID): PluginWorkspaceLayout {
  const plugin = pluginRegistry.getSnapshot().find((candidate) => candidate.id === "review");
  if (!plugin) throw new Error("The review plugin is not installed");
  return pluginWorkspaceLayoutSource(plugin).layout(workspaceId);
}

function descriptor(id = WORKSPACE_ID): WorkspaceDescriptor {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id,
    projectId: "project-1",
    projectDisplayName: "project",
    projectRootPath: "/repo",
    workspaceDirectory: "/repo",
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: "main",
    status: "done",
    diffStat: null,
    scripts: [],
    statusEnteredAt: null,
    archivingAt: null,
  };
}

function seedAgent(id: string, title: string, workspaceId?: string): void {
  const agent: Agent = {
    serverId: SERVER_ID,
    id,
    workspaceId,
    provider: "codex",
    status: "idle",
    createdAt: new Date("2026-04-01T03:00:00.000Z"),
    updatedAt: new Date("2026-04-01T03:00:00.000Z"),
    lastUserMessageAt: null,
    lastActivityAt: new Date("2026-04-01T03:00:00.000Z"),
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
    title,
    cwd: "/repo",
    model: null,
    parentAgentId: null,
    labels: {},
    archivedAt: null,
    turn: { phase: "idle", cancellationRequestId: null },
  };
  useSessionStore.getState().setAgents(SERVER_ID, (current) => new Map(current).set(id, agent));
}

function setMode(mode: (typeof MODES)[number]): void {
  useWorkspaceLayoutStore.getState().setLayoutMode(mode);
}

function setModified(tabId: string, modified: boolean): void {
  setPanelInstanceAttributes(
    { serverId: SERVER_ID, workspaceId: WORKSPACE_ID, tabId },
    { modified },
  );
}

function tab(layout: PluginWorkspaceLayout, tabId: string) {
  const found = layout.get().tabs.find((candidate) => candidate.id === tabId);
  if (!found) throw new Error(`Tab ${tabId} is not listed`);
  return found;
}

function tabIds(layout: PluginWorkspaceLayout): string[] {
  return layout.get().tabs.map((open) => open.id);
}

function mainPaneIds(layout: PluginWorkspaceLayout): string[] {
  return layout
    .get()
    .panes.filter((pane) => pane.kind === "main")
    .map((pane) => pane.id);
}

function explorerPaneId(): string {
  const paneId =
    useWorkspaceLayoutStore.getState().explorerSidebarPaneIdByWorkspace[WORKSPACE_KEY] ??
    "explorer";
  return paneId;
}

/** The share of the main canvas each child of its outermost split is drawn with. */
function drawnSizes(): number[] {
  const state = useWorkspaceLayoutStore.getState();
  const root = resolveMainSplitTree(
    state.layoutByWorkspace[WORKSPACE_KEY].root,
    selectExplorerSidebarPaneId(state, WORKSPACE_KEY),
  );
  if (root?.kind !== "group") return [1];
  return resolveGroupSizes(root.group, state.splitSizesByWorkspace[WORKSPACE_KEY]?.[root.group.id]);
}

/** Stands in for the platform's confirm dialog, which Node does not have. */
function answerDialogs(): { prompts: string[]; answer: boolean; restore: () => void } {
  const platform = globalThis as { confirm?: (message: string) => boolean };
  const original = platform.confirm;
  const dialog = {
    prompts: [] as string[],
    answer: false,
    restore: () => {
      platform.confirm = original;
    },
  };
  platform.confirm = (message) => {
    dialog.prompts.push(message);
    return dialog.answer;
  };
  return dialog;
}

let leaveScreen = () => {};

/** The app's navigation, showing a workspace of a host, or a screen that is not a workspace. */
function showScreen(workspaceId: string | null, serverId = SERVER_ID): void {
  const route = workspaceId
    ? { name: "workspace/[workspaceId]/index", params: { serverId, workspaceId } }
    : { name: "settings/[section]", params: {} };
  const container = { isReady: () => true, getCurrentRoute: () => route };
  leaveScreen();
  leaveScreen = registerWorkspaceRouteNavigationRef({
    current: container,
    addListener: () => () => {},
  } as unknown as NavigationContainerRefWithCurrent<ReactNavigation.RootParamList>);
}

const file = (path: string): PluginPanelTarget => ({ panelId: "paseo/file", params: { path } });

beforeEach(async () => {
  await vi.waitFor(() => expect(useWorkspaceLayoutStore.persist.hasHydrated()).toBe(true));
  useSessionStore.setState((state) => ({ ...state, sessions: {} }));
  usePanelStore.setState(initialPanelState, true);
  useWorkspaceLayoutStore.setState({
    layoutMode: "split-panes",
    sheetsByWorkspace: {},
    layoutByWorkspace: {},
    splitSizesByWorkspace: {},
    explorerSidebarPaneIdByWorkspace: {},
    sidePaneIdByWorkspace: {},
    hiddenAgentIdsByWorkspace: {},
    pinnedAgentIdsByWorkspace: {},
    focusRestorationByWorkspace: {},
  });
  daemon = createFakeDaemon();
  seedSessionHosts([SERVER_ID]);
  // A new host restores its cached directory, which would replace what is seeded before it lands.
  await vi.waitFor(() =>
    expect(useSessionStore.getState().sessions[SERVER_ID]?.hasRestoredCachedDirectory).toBe(true),
  );
  useSessionStore.getState().updateSessionClient(SERVER_ID, daemon.client);
  seedSessionWorkspaces(SERVER_ID, new Map([[WORKSPACE_ID, descriptor()]]));
  install();
  showScreen(WORKSPACE_ID);
});

afterEach(() => {
  leaveScreen();
  leaveScreen = () => {};
  const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[WORKSPACE_KEY];
  for (const open of layout ? collectAllTabs(layout.root) : []) setModified(open.tabId, false);
  pluginRegistry.removeHost(SERVER_ID);
  pluginExecutionApprovals.clearHost(SERVER_ID);
  seedSessionHosts([]);
});

describe("reading the layout", () => {
  it("describes a workspace nobody has arranged, with the Explorer hidden", () => {
    const layout = handle();
    const state = layout.get();

    expect(state.panes).toEqual([
      { id: "main", kind: "main", tabIds: expect.any(Array), activeTabId: expect.any(String) },
    ]);
    expect(state.explorer).toEqual({ visible: false });
    expect(state.focusedPaneId).toBe("main");
    expect(state.focusedTabId).toBe(state.panes[0].activeTabId);
    expect(state.tabs.map(({ panelId, paneId }) => ({ panelId, paneId }))).toEqual([
      { panelId: "paseo/new_tab", paneId: "main" },
      { panelId: "paseo/files", paneId: "explorer" },
      { panelId: "paseo/changes", paneId: "explorer" },
    ]);
    expect(tab(layout, state.tabs[1].id).locations).toEqual(["explorer"]);
  });

  it("lists the Explorer as a pane while it is visible", () => {
    const layout = handle();

    layout.explorer.show();
    expect(layout.get().explorer).toEqual({ visible: true });
    expect(layout.get().panes.map((pane) => pane.kind)).toEqual(["main", "explorer"]);

    layout.explorer.toggle();
    expect(layout.get().explorer).toEqual({ visible: false });
    expect(layout.get().panes.map((pane) => pane.kind)).toEqual(["main"]);
  });

  it("returns the same object until something it reports changes", () => {
    const layout = handle();
    const before = layout.get();

    expect(layout.get()).toBe(before);
    usePanelStore.getState().toggleExplorerShowHiddenFiles();
    expect(layout.get()).toBe(before);

    layout.open(file("src/a.ts"));
    expect(layout.get()).not.toBe(before);
  });

  it("reports changes to subscribers, including titles and unsaved work", () => {
    const layout = handle();
    seedAgent("a1", "First title");
    const { tabId } = layout.open({ panelId: "paseo/agent", params: { agentId: "a1" } });
    const events: unknown[] = [];
    const unsubscribe = layout.subscribe((event) => events.push(event));
    expect(tab(layout, tabId).title).toBe("First title");

    seedAgent("a1", "Second title");
    expect(tab(layout, tabId).title).toBe("Second title");
    expect(events).toEqual([{ type: "changed" }]);

    setModified(tabId, true);
    expect(tab(layout, tabId).modified).toBe(true);
    expect(events).toHaveLength(2);

    unsubscribe();
    layout.explorer.show();
    expect(events).toHaveLength(2);
  });

  it("reflects dynamic tab title overrides and resets to static title when cleared", () => {
    const layout = handle();
    const { tabId } = layout.open({ panelId: "overview" });
    const events: unknown[] = [];
    const unsubscribe = layout.subscribe((event) => events.push(event));
    expect(tab(layout, tabId).title).toBe("overview");

    setPanelInstanceAttributes(
      { serverId: SERVER_ID, workspaceId: WORKSPACE_ID, tabId },
      { modified: false, title: "Overview (3)" },
    );
    expect(tab(layout, tabId).title).toBe("Overview (3)");
    expect(events).toEqual([{ type: "changed" }]);

    setPanelInstanceAttributes(
      { serverId: SERVER_ID, workspaceId: WORKSPACE_ID, tabId },
      { modified: false },
    );
    expect(tab(layout, tabId).title).toBe("overview");
    expect(events).toHaveLength(2);

    unsubscribe();
  });

  it("hands out one handle per workspace", () => {
    expect(handle()).toBe(handle());
    expect(handle().workspaceId).toBe(WORKSPACE_ID);
  });
});

describe("a workspace this client does not know", () => {
  it("reads as empty and fires once the workspace arrives", () => {
    const layout = handle("workspace-2");
    const events: unknown[] = [];
    const unsubscribe = layout.subscribe((event) => events.push(event));

    expect(layout.get()).toEqual({
      panes: [],
      tabs: [],
      focusedPaneId: null,
      focusedTabId: null,
      explorer: { visible: false },
    });
    seedSessionWorkspaces(
      SERVER_ID,
      new Map([
        [WORKSPACE_ID, descriptor()],
        ["workspace-2", descriptor("workspace-2")],
      ]),
    );

    expect(events).toEqual([{ type: "changed" }]);
    expect(layout.get().panes).toHaveLength(1);
    unsubscribe();
  });

  it("rejects every command", () => {
    const layout = handle("missing");
    const commands = [
      () => layout.open({ panelId: "overview" }),
      () => layout.focus("tab"),
      () => layout.close("tab"),
      () => layout.move("tab", { type: "focused" }),
      () => layout.closePane("main"),
      () => layout.explorer.show(),
      () => layout.explorer.hide(),
      () => layout.explorer.toggle(),
    ];

    for (const command of commands) expect(command).toThrow(PluginWorkspaceUnavailableError);
    expect(useWorkspaceLayoutStore.getState().layoutByWorkspace).toEqual({});
  });
});

describe.each(MODES)("placing a tab in the %s layout", (mode) => {
  beforeEach(() => setMode(mode));

  const splits = mode === "split-panes";

  it("uses the focused pane by default and when asked", () => {
    const layout = handle();

    expect(layout.open({ panelId: "overview" }).paneId).toBe("main");
    expect(layout.open({ panelId: "notes" }, { placement: { type: "focused" } }).paneId).toBe(
      "main",
    );
    expect(mainPaneIds(layout)).toEqual(["main"]);
  });

  it("sends a panel that cannot be in a main pane to the Explorer", () => {
    const layout = handle();

    const location = layout.open({ panelId: "tree" });

    expect(location.paneId).toBe("explorer");
    expect(layout.get().explorer.visible).toBe(true);
    expect(tab(layout, location.tabId).locations).toEqual(["explorer"]);
  });

  it("opens in the Explorer on request, by placement or by its pane id", () => {
    const layout = handle();

    expect(layout.open({ panelId: "notes" }, { placement: { type: "explorer" } }).paneId).toBe(
      "explorer",
    );
    const inExplorer = layout.open(file("src/a.ts"), {
      placement: { type: "pane", paneId: explorerPaneId() },
    });
    expect(inExplorer.paneId).toBe("explorer");
    expect(layout.get().explorer.visible).toBe(true);
    // The Explorer shows the tab without taking focus from the main pane.
    expect(layout.get().panes.find((pane) => pane.kind === "explorer")?.activeTabId).toBe(
      inExplorer.tabId,
    );
    expect(layout.get().focusedPaneId).toBe("main");
  });

  it(splits ? "opens in the named pane" : "means the main pane when a pane is named", () => {
    const layout = handle();
    const right = splits
      ? layout.open(
          { panelId: "overview" },
          { placement: { type: "split", paneId: "main", side: "right" } },
        ).paneId
      : "stale-pane-id";

    const location = layout.open(
      { panelId: "notes" },
      { placement: { type: "pane", paneId: right as string } },
    );

    expect(location.paneId).toBe(splits ? right : "main");
  });

  it(splits ? "opens beside, reusing the side pane" : "opens beside in the main pane", () => {
    const layout = handle();

    const first = layout.open({ panelId: "overview" }, { placement: { type: "beside" } });
    const second = layout.open({ panelId: "notes" }, { placement: { type: "beside" } });

    expect(second.paneId).toBe(first.paneId);
    expect(first.paneId === "main").toBe(!splits);
    expect(mainPaneIds(layout)).toHaveLength(splits ? 2 : 1);
  });

  it(splits ? "splits a pane at the size asked for" : "does not split", () => {
    const layout = handle();

    const location = layout.open(
      { panelId: "overview" },
      { placement: { type: "split", paneId: "main", side: "right", size: 0.3 } },
    );

    if (!splits) {
      expect(location.paneId).toBe("main");
      expect(mainPaneIds(layout)).toEqual(["main"]);
      return;
    }
    expect(mainPaneIds(layout)).toEqual(["main", location.paneId]);
    expect(drawnSizes()).toEqual([expect.closeTo(0.7), expect.closeTo(0.3)]);
  });

  it(splits ? "moves a tab into a split at the size asked for" : "ignores a moved size", () => {
    const layout = handle();
    const { tabId } = layout.open({ panelId: "notes" });

    layout.move(tabId, { type: "split", paneId: "main", side: "right", size: 0.3 });

    expect(drawnSizes()).toEqual(splits ? [expect.closeTo(0.7), expect.closeTo(0.3)] : [1]);
  });

  it(splits ? "draws a split with no size as the UI does" : "ignores a split with no size", () => {
    const layout = handle();
    const split = { type: "split", paneId: "main", side: "right" } as const;
    const third = expect.closeTo(1 / 3);
    const evenly = (panes: number[]) => (splits ? panes : [1]);

    layout.open({ panelId: "overview" }, { placement: split });
    expect(drawnSizes()).toEqual(evenly([0.5, 0.5]));
    layout.open({ panelId: "notes" }, { placement: split });
    expect(drawnSizes()).toEqual(evenly([third, third, third]));

    const { tabId } = layout.open(file("src/a.ts"));
    layout.move(tabId, split);
    const quarter = expect.closeTo(1 / 4);
    expect(drawnSizes()).toEqual(evenly([quarter, quarter, quarter, quarter]));
  });

  it("refuses to split the Explorer", () => {
    const layout = handle();
    const before = layout.get();

    expect(() =>
      layout.open(
        { panelId: "notes" },
        { placement: { type: "split", paneId: explorerPaneId(), side: "bottom" } },
      ),
    ).toThrow("The Explorer cannot be split");
    expect(layout.get()).toBe(before);
  });

  it("moves an open tab to the Explorer and back", () => {
    const layout = handle();
    const { tabId } = layout.open({ panelId: "notes" });

    expect(layout.move(tabId, { type: "explorer" })).toEqual({ tabId, paneId: "explorer" });
    expect(layout.get().explorer.visible).toBe(false);
    expect(layout.move(tabId, { type: "focused" }).paneId).toBe("main");
  });

  it("shows the Explorer to focus a tab in it, and puts it behind a main pane tab", () => {
    const layout = handle();
    const inExplorer = layout.open({ panelId: "tree" }, { intent: "background" });

    layout.focus(inExplorer.tabId);
    expect(layout.get().explorer.visible).toBe(true);

    const inMain = layout.open({ panelId: "overview" });
    expect(layout.get().focusedTabId).toBe(inMain.tabId);
    // A phone's Explorer covers the workspace, so showing a main pane tab has to close it.
    expect(layout.get().explorer.visible).toBe(mode !== "compact");
  });

  it(splits ? "moves a tab beside and into a split" : "keeps a moved tab in the main pane", () => {
    const layout = handle();
    layout.open({ panelId: "overview" });
    const { tabId } = layout.open({ panelId: "notes" });

    const beside = layout.move(tabId, { type: "beside" });
    expect(beside.paneId === "main").toBe(!splits);

    const split = layout.move(tabId, {
      type: "split",
      paneId: "main",
      side: "bottom",
      size: 0.25,
    });
    expect(split.paneId === "main").toBe(!splits);
    expect(tab(layout, tabId).paneId).toBe(split.paneId);
  });
});

describe("placements the layout cannot satisfy", () => {
  it("throws for a pane that does not exist, leaving the layout alone", () => {
    const layout = handle();
    const { tabId } = layout.open({ panelId: "overview" });
    const before = layout.get();
    const placements: PluginTabPlacement[] = [
      { type: "pane", paneId: "gone" },
      { type: "split", paneId: "gone", side: "right" },
    ];

    for (const placement of placements) {
      expect(() => layout.open({ panelId: "notes" }, { placement })).toThrow(
        'Pane "gone" does not exist',
      );
      expect(() => layout.move(tabId, placement)).toThrow('Pane "gone" does not exist');
    }
    expect(layout.get()).toBe(before);
  });

  it("throws when moving a tab that is not open", () => {
    expect(() => handle().move("missing", { type: "focused" })).toThrow(
      'Tab "missing" is not open',
    );
  });

  it("keeps Paseo's own panels where they are registered to be", () => {
    const layout = handle();
    const filesTab = layout.get().tabs.find((open) => open.panelId === "paseo/files");
    const browser = layout.open({ panelId: "paseo/browser", params: { browserId: "b1" } });

    const filesId = filesTab?.id as string;
    expect(() => layout.move(filesId, { type: "pane", paneId: "main" })).toThrow(
      'Panel "paseo/files" does not allow a main pane',
    );
    expect(() => layout.move(filesId, { type: "beside" })).toThrow(
      'Panel "paseo/files" does not allow a main pane',
    );
    // "focused" is the default placement, which falls back to where the panel can be.
    expect(layout.move(filesId, { type: "focused" }).paneId).toBe("explorer");
    expect(() => layout.move(browser.tabId, { type: "explorer" })).toThrow(
      'Panel "paseo/browser" does not allow the Explorer',
    );
  });

  it("allows the Explorer once the plugin registers the panel for it and reloads", () => {
    const placement: PluginTabPlacement = { type: "explorer" };
    expect(() => handle().open({ panelId: "overview" }, { placement })).toThrow(
      'Panel "review/overview" does not allow the Explorer',
    );

    install(workspacePanel("overview", ["workspace", "explorer"]));
    const layout = handle();
    const location = layout.open({ panelId: "overview" }, { placement });

    expect(location.paneId).toBe("explorer");
    expect(tab(layout, location.tabId).locations).toEqual(["workspace", "explorer"]);
  });
});

describe("opening", () => {
  it("shows the open tab instead of adding a second one, wherever it was asked to go", () => {
    const layout = handle();
    const first = layout.open(file("src/a.ts"));
    layout.open(file("src/b.ts"));

    const again = layout.open(file("src/a.ts"), { placement: { type: "beside" } });

    expect(again).toEqual(first);
    expect(mainPaneIds(layout)).toEqual(["main"]);
    expect(layout.get().focusedTabId).toBe(first.tabId);
  });

  it("changes nothing the second time a review layout is arranged", () => {
    const layout = handle();
    const arrange = () => {
      layout.explorer.show();
      layout.open({ panelId: "paseo/changes" });
      layout.open({ panelId: "paseo/diff" });
      layout.open({ panelId: "overview" }, { placement: { type: "beside" } });
    };

    arrange();
    const arranged = layout.get();
    arrange();

    expect(layout.get()).toBe(arranged);
  });

  it("leaves focus where it is in the background", () => {
    const layout = handle();
    const shown = layout.open(file("src/a.ts"));

    const beside = layout.open(file("src/b.ts"), {
      placement: { type: "beside" },
      intent: "background",
    });
    const split = layout.open(file("src/c.ts"), {
      placement: { type: "split", paneId: "main", side: "bottom" },
      intent: "background",
    });
    const hidden = layout.open({ panelId: "tree" }, { intent: "background" });

    expect(beside.paneId).not.toBe("main");
    expect(split.paneId).not.toBe("main");
    expect(hidden.paneId).toBe("explorer");
    expect(layout.get().focusedPaneId).toBe("main");
    expect(layout.get().focusedTabId).toBe(shown.tabId);
    expect(layout.get().explorer.visible).toBe(false);
  });

  it("sends an open tab the params of the latest open", () => {
    const layout = handle();
    const first = layout.open({ panelId: "paseo/file", params: { path: "a.ts", lineStart: 2 } });

    const again = layout.open({ panelId: "paseo/file", params: { path: "a.ts", lineStart: 9 } });

    expect(again).toEqual(first);
    expect(tab(layout, first.tabId).params).toEqual({ path: "a.ts", lineStart: 9 });
  });

  it("adds a second tab for a new open, except where a panel has only one", () => {
    const layout = handle();
    const first = layout.open(file("src/a.ts"));
    const terminal = layout.open({ panelId: "paseo/terminal", params: { terminalId: "t1" } });

    expect(layout.open(file("src/a.ts"), { intent: "new" }).tabId).not.toBe(first.tabId);
    expect(
      layout.open({ panelId: "paseo/terminal", params: { terminalId: "t1" } }, { intent: "new" }),
    ).toEqual(terminal);
  });

  it("opens a file as a sheet on a compact layout", () => {
    setMode("compact");
    const layout = handle();

    const location = layout.open(file("src/a.ts"));

    expect(location.paneId).toBeNull();
    expect(tab(layout, location.tabId).paneId).toBeNull();
    expect(layout.get().focusedTabId).toBe(location.tabId);
    expect(layout.open(file("src/a.ts"), { intent: "background" })).toEqual(location);

    expect(layout.move(location.tabId, { type: "focused" }).paneId).toBe("main");
    expect(layout.get().tabs.filter((open) => open.panelId === "paseo/file")).toHaveLength(1);
  });
});

describe("panels", () => {
  const paseoPanels: Array<[string, PluginPanelTarget["params"], PluginPanelTarget["params"]]> = [
    ["paseo/agent", { agentId: "a1" }, { agentId: "a1" }],
    [
      "paseo/subagent",
      { parentAgentId: "a1", subagentId: "s1" },
      { parentAgentId: "a1", subagentId: "s1" },
    ],
    ["paseo/terminal", { terminalId: "t1" }, { terminalId: "t1" }],
    ["paseo/browser", { browserId: "b1" }, { browserId: "b1" }],
    ["paseo/changes", {}, {}],
    ["paseo/files", {}, {}],
    ["paseo/files", { reveal: "src/a.ts" }, {}],
    ["paseo/pull-request", {}, {}],
    ["paseo/file", { path: "src/a.ts" }, { path: "src/a.ts" }],
    [
      "paseo/file",
      { path: "src/a.ts", lineStart: 2, lineEnd: 4 },
      { path: "src/a.ts", lineStart: 2, lineEnd: 4 },
    ],
    ["paseo/diff", {}, {}],
    ["paseo/commit-diff", { sha: "abc1234" }, { sha: "abc1234" }],
  ];

  it.each(paseoPanels)("reads %s back as it was opened with %j", (panelId, params, readBack) => {
    const layout = handle();

    const { tabId } = layout.open({ panelId, params });

    expect(tab(layout, tabId)).toMatchObject({ panelId, params: readBack });
  });

  it("reveals a path in the Files tree", async () => {
    const layout = handle();

    layout.open({ panelId: "paseo/files", params: { reveal: "src/a.ts" } });

    const stateKey = `workspace:${WORKSPACE_ID}`;
    await vi.waitFor(() =>
      expect(
        useSessionStore.getState().sessions[SERVER_ID].fileExplorer.get(stateKey)
          ?.selectedEntryPath,
      ).toBe("src/a.ts"),
    );
    expect(usePanelStore.getState().expandedPathsByWorkspace[stateKey]).toContain("src");
  });

  const rejected: PluginPanelTarget[] = [
    { panelId: "paseo/agent" },
    { panelId: "paseo/agent", params: { agentId: "" } },
    { panelId: "paseo/subagent", params: { parentAgentId: "a1" } },
    { panelId: "paseo/terminal", params: { terminalId: 1 } },
    { panelId: "paseo/browser", params: { url: "https://example.com" } },
    { panelId: "paseo/changes", params: { path: "src" } },
    { panelId: "paseo/files", params: { reveal: "../secrets" } },
    { panelId: "paseo/files", params: { reveal: "/etc/passwd" } },
    { panelId: "paseo/file", params: { path: "" } },
    { panelId: "paseo/file", params: { path: "a.ts", lineEnd: 4 } },
    { panelId: "paseo/commit-diff" },
    { panelId: "overview", params: { extra: "yes" } },
    { panelId: "chat" },
  ];

  it.each(rejected)("rejects params $panelId does not accept: $params", (target) => {
    const layout = handle();
    const before = layout.get();

    expect(() => layout.open(target)).toThrow("does not accept these params");
    expect(layout.get()).toBe(before);
  });

  it.each(["missing", "other/missing", "missing/board", "paseo/missing", "paseo/new_tab"])(
    "rejects the unregistered panel %s",
    (panelId) => {
      expect(() => handle().open({ panelId })).toThrow("is not registered");
    },
  );

  it("names plugin panels in full, whoever opens them", () => {
    const layout = handle();

    const own = layout.open({ panelId: "overview" });
    const other = layout.open({ panelId: "other/board" });
    const agentPanel = layout.open({ panelId: "chat", params: { agentId: "a1" } });

    expect(tab(layout, own.tabId)).toMatchObject({
      panelId: "review/overview",
      params: {},
      locations: ["workspace"],
      title: "overview",
    });
    expect(tab(layout, other.tabId).panelId).toBe("other/board");
    expect(tab(layout, agentPanel.tabId)).toMatchObject({
      panelId: "review/chat",
      params: { agentId: "a1" },
    });
    expect(layout.open({ panelId: "review/overview" })).toEqual(own);
  });
});

describe("focusing and closing", () => {
  it("focuses a tab and ignores one that is not open", () => {
    const layout = handle();
    const first = layout.open(file("src/a.ts"));
    layout.open(file("src/b.ts"));

    layout.focus(first.tabId);
    expect(layout.get().focusedTabId).toBe(first.tabId);

    const before = layout.get();
    layout.focus("missing");
    layout.close("missing");
    layout.closePane("missing");
    expect(layout.get()).toBe(before);
  });

  it("asks before closing a modified file tab and keeps it when the user cancels", async () => {
    const dialog = answerDialogs();
    try {
      const layout = handle();
      const { tabId } = layout.open(file("src/a.ts"));
      setModified(tabId, true);

      layout.close(tabId);
      await vi.waitFor(() => expect(dialog.prompts).toHaveLength(1));
      expect(tab(layout, tabId).modified).toBe(true);

      dialog.answer = true;
      layout.close(tabId);
      await vi.waitFor(() => expect(tabIds(layout)).not.toContain(tabId));
      expect(dialog.prompts).toHaveLength(2);
    } finally {
      dialog.restore();
    }
  });

  it("archives an agent whose tab it closes, as the close button does", async () => {
    seedAgent("a1", "Agent");
    const layout = handle();
    const { tabId } = layout.open({ panelId: "paseo/agent", params: { agentId: "a1" } });

    layout.close(tabId);

    await vi.waitFor(() => expect(daemon.archived).toEqual(["a1"]));
    expect(tabIds(layout)).not.toContain(tabId);
  });

  it("closes a pane with its tabs once the user agrees, as the pane's close does", async () => {
    const dialog = answerDialogs();
    dialog.answer = true;
    try {
      const layout = handle();
      const side = layout.open(file("src/a.ts"), { placement: { type: "beside" } });

      layout.closePane(side.paneId as string);

      await vi.waitFor(() => expect(mainPaneIds(layout)).toEqual(["main"]));
      expect(tabIds(layout)).not.toContain(side.tabId);
      expect(dialog.prompts).toHaveLength(1);
    } finally {
      dialog.restore();
    }
  });

  it("puts the Explorer away rather than closing its tabs", () => {
    const layout = handle();
    layout.explorer.show();

    layout.closePane("explorer");

    expect(layout.get().explorer.visible).toBe(false);
    const root = useWorkspaceLayoutStore.getState().layoutByWorkspace[WORKSPACE_KEY].root;
    expect(collectAllPanes(root).map((pane) => pane.id)).toEqual(["main"]);
    expect(layout.get().tabs.map((open) => open.panelId)).toContain("paseo/files");
  });
});

type Overlay = "agent" | "agent-list" | "file-explorer";

function showOverlay(overlay: Overlay): void {
  const panels = usePanelStore.getState();
  if (overlay === "agent") panels.showMobileAgent();
  else if (overlay === "agent-list") panels.showMobileAgentList();
  else panels.showMobileFileExplorer();
}

const overlayShown = () => usePanelStore.getState().mobilePanel.target;

/** Every command that shows or puts away something, with a main tab and an Explorer tab open. */
const UNCOVERING_COMMANDS: Array<
  [string, (layout: PluginWorkspaceLayout, tabs: { main: string; explorer: string }) => void]
> = [
  ["a revealing open into a main pane", (layout) => layout.open({ panelId: "overview" })],
  ["a revealing open into the Explorer", (layout) => layout.open({ panelId: "tree" })],
  ["focus on a main tab", (layout, tabs) => layout.focus(tabs.main)],
  ["focus on an Explorer tab", (layout, tabs) => layout.focus(tabs.explorer)],
  ["explorer.show", (layout) => layout.explorer.show()],
  ["explorer.hide", (layout) => layout.explorer.hide()],
  ["explorer.toggle", (layout) => layout.explorer.toggle()],
  ["closePane on the Explorer", (layout) => layout.closePane(explorerPaneId())],
];

function openOneTabInEachHost(layout: PluginWorkspaceLayout) {
  return {
    main: layout.open({ panelId: "overview" }, { intent: "background" }).tabId,
    explorer: layout.open({ panelId: "tree" }, { intent: "background" }).tabId,
  };
}

describe.each(MODES)("arranging a workspace that is not on screen, %s layout", (mode) => {
  beforeEach(() => {
    setMode(mode);
    showScreen("workspace-elsewhere");
  });

  it.each(UNCOVERING_COMMANDS)("leaves the app's overlays alone on %s", (_name, command) => {
    const layout = handle();
    const tabs = openOneTabInEachHost(layout);

    for (const overlay of ["agent", "agent-list", "file-explorer"] as const) {
      showOverlay(overlay);
      command(layout, tabs);
      expect(overlayShown()).toBe(overlay);
    }
  });

  it("still selects tabs inside that workspace", () => {
    const layout = handle();
    const explorerTab = () => layout.get().panes.find((pane) => pane.kind === "explorer");

    const notes = layout.open({ panelId: "notes" }, { placement: { type: "explorer" } });
    const tree = layout.open({ panelId: "tree" });
    const overview = layout.open({ panelId: "overview" });
    layout.focus(notes.tabId);

    expect(layout.get().focusedTabId).toBe(overview.tabId);
    // A phone does not list its Explorer while the app's overlay is closed.
    showOverlay("file-explorer");
    if (mode !== "compact") layout.explorer.show();
    expect(explorerTab()?.activeTabId).toBe(notes.tabId);
    expect(tree.paneId).toBe("explorer");
  });
});

describe("what counts as on screen", () => {
  beforeEach(() => setMode("compact"));

  it.each([
    ["another workspace", () => showScreen("workspace-elsewhere")],
    ["the same workspace id on another host", () => showScreen(WORKSPACE_ID, "server-other")],
    ["a screen that is not a workspace", () => showScreen(null)],
    ["no navigation yet", () => leaveScreen()],
  ])("treats %s as off screen", (_name, arrange) => {
    arrange();

    handle().explorer.show();

    expect(overlayShown()).toBe("agent");
  });

  it.each([
    ["a revealing open into a main pane", "file-explorer", "agent"],
    ["a revealing open into a main pane", "agent-list", "agent"],
    ["a revealing open into the Explorer", "agent", "file-explorer"],
    ["focus on a main tab", "file-explorer", "agent"],
    ["focus on an Explorer tab", "agent", "file-explorer"],
    ["explorer.show", "agent-list", "file-explorer"],
    ["explorer.hide", "file-explorer", "agent"],
    ["explorer.toggle", "agent", "file-explorer"],
    ["closePane on the Explorer", "file-explorer", "agent"],
  ] as const)("lets the overlays follow %s on screen, from %s", (name, from, to) => {
    const layout = handle();
    const tabs = openOneTabInEachHost(layout);
    const command = UNCOVERING_COMMANDS.find(([candidate]) => candidate === name)?.[1];
    showOverlay(from);

    command?.(layout, tabs);

    expect(overlayShown()).toBe(to);
  });
});

describe("reaching the handle outside a panel", () => {
  // Each item opens one of the plugin's panels through whatever reaches the handle there.
  const COMMANDS = `
    plugin.addCommandCenterItem({ id: "from-entry", title: "Entry", icon: "Square", context: "global",
      onSelect() { plugin.workspaceLayout("${WORKSPACE_ID}").open({ panelId: "overview" }); } });
    plugin.addCommandCenterItem({ id: "from-workspace", title: "Workspace", icon: "Square", context: "workspace",
      onSelect({ workspaceLayout }) { workspaceLayout.open({ panelId: "notes" }); } });
    plugin.addCommandCenterItem({ id: "from-agent", title: "Agent", icon: "Square", context: "agent",
      onSelect({ workspaceLayout, agent }) { workspaceLayout.open({ panelId: "chat", params: { agentId: agent.id } }); } });
  `;

  function installedPlugin() {
    const plugin = pluginRegistry.getSnapshot().find((candidate) => candidate.id === "review");
    if (!plugin) throw new Error("The review plugin is not installed");
    return plugin;
  }

  const navigations: string[] = [];
  const navigation = {
    openSettings: () => navigations.push("settings"),
    openSurface: () => navigations.push("surface"),
    openWorkspacePanel: () => navigations.push("workspace-panel"),
    openAgentPanel: () => navigations.push("agent-panel"),
  };

  beforeEach(() => {
    navigations.length = 0;
    seedAgent("a1", "Agent", WORKSPACE_ID);
    install(`${REVIEW_PANELS}\n${COMMANDS}`);
  });

  async function select(itemId: string): Promise<void> {
    const errors: unknown[] = [];
    const contributions = buildPluginCommandCenterContributions({
      shortcutKeys: () => null,
      pluginName: (pluginId) => pluginId,
      canDispatch: () => true,
      dispatch() {},
      plugins: [installedPlugin()],
      state: createPluginClientStateSource(SERVER_ID),
      workspaceId: WORKSPACE_ID,
      agentId: "a1",
      navigation,
      reportError: (error) => errors.push(error),
    });
    const item = contributions.find((candidate) => candidate.id === `review:${itemId}`);
    if (item?.presentation.kind !== "action" || !("run" in item)) {
      throw new Error(`No Command Center item ${itemId}`);
    }
    await item.run?.();
    expect(errors).toEqual([]);
  }

  it("arranges from the entry context and from workspace and agent commands, without navigating", async () => {
    await select("from-entry");
    await select("from-workspace");
    await select("from-agent");

    expect(
      handle()
        .get()
        .tabs.map((open) => open.panelId),
    ).toEqual(expect.arrayContaining(["review/overview", "review/notes", "review/chat"]));
    expect(navigations).toEqual([]);
  });

  it("gives workspace and agent command contexts the handle the hook returns", () => {
    const input = {
      plugin: installedPlugin(),
      navigation,
      state: createPluginClientStateSource(SERVER_ID),
      workspaceId: WORKSPACE_ID,
    };

    expect(createPluginWorkspaceActionContext(input)?.workspaceLayout).toBe(handle());
    expect(createPluginAgentActionContext({ ...input, agentId: "a1" })?.workspaceLayout).toBe(
      handle(),
    );
  });

  it("releases layout subscriptions when the plugin stops", () => {
    const layout = handle();
    const events: unknown[] = [];
    layout.subscribe((event) => events.push(event));
    layout.explorer.show();
    const heard = events.length;
    expect(heard).toBeGreaterThan(0);

    pluginRegistry.removeHost(SERVER_ID);
    layout.explorer.hide();

    expect(events).toHaveLength(heard);
  });
});

describe("author-defined panel params and identity", () => {
  const PARAMETERIZED_PANELS = `
    const { z } = require("zod");
    plugin.addWorkspacePanel({
      id: "decisions",
      title: "Decisions",
      icon: "Square",
      locations: ["explorer"],
      params: z.object({ decisionId: z.string() }),
      Component,
    });
    plugin.addWorkspacePanel({
      id: "pr",
      title: "PR",
      icon: "Square",
      params: z.object({ prNumber: z.number(), commentId: z.string().optional() }),
      identity: (p) => String(p.prNumber),
      Component,
    });
    plugin.addWorkspacePanel({
      id: "nested-bad",
      title: "NestedBad",
      icon: "Square",
      params: z.object({ nested: z.object({ a: z.string() }) }),
      Component,
    });
    plugin.addWorkspacePanel({
      id: "bool-bad",
      title: "BoolBad",
      icon: "Square",
      params: z.object({ flag: z.boolean() }),
      Component,
    });
    plugin.addAgentPanel({
      id: "agent-pr",
      title: "Agent PR",
      icon: "Square",
      params: z.object({ prNumber: z.number(), commentId: z.string().optional() }),
      identity: (p) => \`\${p.agentId}:\${p.prNumber}\`,
      Component,
    });
  `;

  beforeEach(() => {
    install(PARAMETERIZED_PANELS);
  });

  it("reuses a single tab when identity is omitted and updates params in place", () => {
    const layout = handle();
    const first = layout.open({ panelId: "decisions", params: { decisionId: "D1" } });
    expect(tab(layout, first.tabId).params).toEqual({ decisionId: "D1" });
    expect(
      useWorkspaceLayoutStore.getState().panelRevisionByWorkspace[WORKSPACE_KEY]?.[first.tabId],
    ).toBe(1);

    const second = layout.open({ panelId: "decisions", params: { decisionId: "D2" } });
    expect(second).toEqual(first);
    expect(layout.get().tabs.filter((open) => open.panelId === "review/decisions")).toHaveLength(1);
    expect(tab(layout, first.tabId).params).toEqual({ decisionId: "D2" });
    expect(
      useWorkspaceLayoutStore.getState().panelRevisionByWorkspace[WORKSPACE_KEY]?.[first.tabId],
    ).toBe(2);

    const background = layout.open(
      { panelId: "decisions", params: { decisionId: "D3" } },
      { intent: "background" },
    );
    expect(background).toEqual(first);
    expect(tab(layout, first.tabId).params).toEqual({ decisionId: "D3" });
    expect(
      useWorkspaceLayoutStore.getState().panelRevisionByWorkspace[WORKSPACE_KEY]?.[first.tabId],
    ).toBe(3);
  });

  it("coalesces keyed tabs by identity(params) and opens separate tabs for distinct keys", () => {
    const layout = handle();
    const pr1 = layout.open({ panelId: "pr", params: { prNumber: 1, commentId: "a" } });
    expect(tab(layout, pr1.tabId).params).toEqual({ prNumber: 1, commentId: "a" });

    const pr1Updated = layout.open({ panelId: "pr", params: { prNumber: 1, commentId: "b" } });
    expect(pr1Updated).toEqual(pr1);
    expect(tab(layout, pr1.tabId).params).toEqual({ prNumber: 1, commentId: "b" });
    expect(
      useWorkspaceLayoutStore.getState().panelRevisionByWorkspace[WORKSPACE_KEY]?.[pr1.tabId],
    ).toBe(2);

    const pr2 = layout.open({ panelId: "pr", params: { prNumber: 2, commentId: "a" } });
    expect(pr2.tabId).not.toBe(pr1.tabId);
    expect(layout.get().tabs.filter((open) => open.panelId === "review/pr")).toHaveLength(2);
    expect(tab(layout, pr1.tabId).params).toEqual({ prNumber: 1, commentId: "b" });
    expect(tab(layout, pr2.tabId).params).toEqual({ prNumber: 2, commentId: "a" });

    const pr1Duplicate = layout.open(
      { panelId: "pr", params: { prNumber: 1, commentId: "c" } },
      { intent: "new" },
    );
    expect(pr1Duplicate.tabId).not.toBe(pr1.tabId);
    expect(tab(layout, pr1Duplicate.tabId).params).toEqual({ prNumber: 1, commentId: "c" });
  });

  it("supports extra params and identity on agent panels alongside required agentId", () => {
    const layout = handle();
    const first = layout.open({
      panelId: "agent-pr",
      params: { agentId: "a1", prNumber: 10, commentId: "c1" },
    });
    expect(tab(layout, first.tabId).params).toEqual({
      agentId: "a1",
      prNumber: 10,
      commentId: "c1",
    });

    const updated = layout.open({
      panelId: "agent-pr",
      params: { agentId: "a1", prNumber: 10, commentId: "c2" },
    });
    expect(updated).toEqual(first);
    expect(tab(layout, first.tabId).params).toEqual({
      agentId: "a1",
      prNumber: 10,
      commentId: "c2",
    });

    const other = layout.open({
      panelId: "agent-pr",
      params: { agentId: "a1", prNumber: 11 },
    });
    expect(other.tabId).not.toBe(first.tabId);
    expect(tab(layout, other.tabId).params).toEqual({ agentId: "a1", prNumber: 11 });
  });

  it("rejects invalid, missing, non-flat, or non-primitive params cleanly", () => {
    const layout = handle();
    const before = layout.get();

    for (const target of [
      { panelId: "decisions" },
      { panelId: "decisions", params: { decisionId: 42 } },
      { panelId: "pr", params: { prNumber: "1" } },
      { panelId: "pr", params: { prNumber: Number.NaN } },
      {
        panelId: "nested-bad",
        params: { nested: { a: "x" } } as unknown as PluginPanelTarget["params"],
      },
      { panelId: "bool-bad", params: { flag: true } as unknown as PluginPanelTarget["params"] },
      { panelId: "agent-pr", params: { prNumber: 1 } },
      { panelId: "agent-pr", params: { agentId: "   ", prNumber: 1 } },
    ] satisfies PluginPanelTarget[]) {
      expect(() => layout.open(target)).toThrow("does not accept these params");
    }
    expect(layout.get()).toBe(before);
  });

  it("caches parsed params and keeps generated defaults aligned with identity across reads and reveals", () => {
    install(`
      const { z } = require("zod");
      let count = 0;
      plugin.addWorkspacePanel({
        id: "generated-default",
        title: "Generated",
        icon: "Square",
        params: z.object({ token: z.string().default(() => String(++count)) }),
        identity: (p) => p.token,
        Component,
      });
    `);
    const layout = handle();
    const opened = layout.open({ panelId: "generated-default" });
    const first = layout.get();
    const second = layout.get();
    expect(second).toBe(first);
    expect(tab(layout, opened.tabId).params).toEqual({ token: "1" });
    expect(layout.open({ panelId: "generated-default", params: { token: "1" } }).tabId).toBe(
      opened.tabId,
    );
  });
});

describe("the workspace.opened event", () => {
  const OTHER_SERVER_ID = "server-other";
  // The plugin records what it hears; `globalThis.__lateOn()` adds a handler after setup.
  const LISTENING = `
    globalThis.__opened = [];
    const hear = function(event) { globalThis.__opened.push(event); };
    globalThis.__off = plugin.on("workspace.opened", hear);
    globalThis.__lateOn = function() { return plugin.on("workspace.opened", hear); };
  `;

  function heard(): string[] {
    const events = Reflect.get(globalThis, "__opened") as { workspaceId: string }[];
    return events.map((event) => event.workspaceId);
  }

  /** Lets the handlers that Paseo schedules after a change run. */
  function settle(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }

  beforeEach(() => {
    seedSessionWorkspaces(
      SERVER_ID,
      new Map([
        [WORKSPACE_ID, descriptor()],
        ["workspace-2", descriptor("workspace-2")],
      ]),
    );
  });

  afterEach(() => {
    for (const key of ["__opened", "__off", "__lateOn"]) Reflect.deleteProperty(globalThis, key);
  });

  it("waits for the stored layouts to load, then fires with the layout handle", async () => {
    // Stands in for an app start whose stored layouts are still loading.
    const loading = vi.spyOn(useWorkspaceLayoutStore.persist, "hasHydrated").mockReturnValue(false);
    install(`${REVIEW_PANELS}\n${LISTENING}`);
    await settle();
    expect(heard()).toEqual([]);

    loading.mockRestore();
    await useWorkspaceLayoutStore.persist.rehydrate();
    await settle();

    expect(heard()).toEqual([WORKSPACE_ID]);
    const [event] = Reflect.get(globalThis, "__opened") as { layout: unknown }[];
    expect(event.layout).toBe(handle());
  });

  it("waits for the session to know the workspace", async () => {
    showScreen("workspace-3");
    install(`${REVIEW_PANELS}\n${LISTENING}`);
    await settle();
    expect(heard()).toEqual([]);

    seedSessionWorkspaces(SERVER_ID, new Map([["workspace-3", descriptor("workspace-3")]]));
    await settle();

    expect(heard()).toEqual(["workspace-3"]);
  });

  it("fires once per workspace, however often the user goes back to it", async () => {
    install(`${REVIEW_PANELS}\n${LISTENING}`);
    await settle();
    showScreen("workspace-2");
    await settle();
    showScreen(null);
    await settle();
    showScreen(WORKSPACE_ID);
    await settle();
    showScreen("workspace-2");
    await settle();

    expect(heard()).toEqual([WORKSPACE_ID, "workspace-2"]);
  });

  it("does not fire for a workspace of another host", async () => {
    seedSessionHosts([SERVER_ID, OTHER_SERVER_ID]);
    await vi.waitFor(() =>
      expect(useSessionStore.getState().sessions[OTHER_SERVER_ID]?.hasRestoredCachedDirectory).toBe(
        true,
      ),
    );
    seedSessionWorkspaces(OTHER_SERVER_ID, new Map([[WORKSPACE_ID, descriptor()]]));
    showScreen(WORKSPACE_ID, OTHER_SERVER_ID);
    install(`${REVIEW_PANELS}\n${LISTENING}`);
    await settle();
    expect(heard()).toEqual([]);

    showScreen("workspace-2");
    await settle();

    expect(heard()).toEqual(["workspace-2"]);
  });

  it("gives a handler added later the workspace on screen, after `on` returns", async () => {
    install(`${REVIEW_PANELS}\n${LISTENING}`);
    await settle();
    expect(heard()).toEqual([WORKSPACE_ID]);

    (Reflect.get(globalThis, "__lateOn") as () => () => void)();
    expect(heard()).toEqual([WORKSPACE_ID]);
    await settle();

    expect(heard()).toEqual([WORKSPACE_ID, WORKSPACE_ID]);
  });

  it("stops firing after the cleanup runs", async () => {
    showScreen(null);
    install(`${REVIEW_PANELS}\n${LISTENING}`);
    (Reflect.get(globalThis, "__off") as () => void)();

    showScreen(WORKSPACE_ID);
    await settle();

    expect(heard()).toEqual([]);
  });

  it("stops firing when the plugin stops, including for a workspace opened just before", async () => {
    showScreen(null);
    install(`${REVIEW_PANELS}\n${LISTENING}`);
    showScreen(WORKSPACE_ID);
    pluginRegistry.removeHost(SERVER_ID);
    await settle();
    showScreen("workspace-2");
    await settle();

    expect(heard()).toEqual([]);
  });

  it("logs a failing handler and still runs the others", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      install(`${REVIEW_PANELS}
        globalThis.__opened = [];
        plugin.on("workspace.opened", function() { throw new Error("thrown"); });
        plugin.on("workspace.opened", async function() { throw new Error("rejected"); });
        plugin.on("workspace.opened", function(event) { globalThis.__opened.push(event); });
      `);
      await settle();

      expect(heard()).toEqual([WORKSPACE_ID]);
      expect(warn.mock.calls.map(([, error]) => (error as Error).message).sort()).toEqual([
        "rejected",
        "thrown",
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it("lets a handler open the plugin's own panel in the Explorer", async () => {
    install(`${REVIEW_PANELS}
      plugin.on("workspace.opened", function(event) {
        event.layout.open({ panelId: "tree" }, { placement: { type: "explorer" }, intent: "background" });
      });
    `);
    await settle();

    const tree = handle()
      .get()
      .tabs.find((open) => open.panelId === "review/tree");
    expect(tree?.paneId).toBe(explorerPaneId());
  });
});
