import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";
import { PaneFocusProvider, PaneProvider } from "@/panels/pane-context";
import { ensurePanelsRegistered } from "@/panels/register-panels";
import { pluginExecutionApprovals } from "@/plugins/execution-approval";
import { pluginRegistry } from "@/plugins/registry";
import {
  getHostRuntimeStore,
  type HostRuntimeController,
  type HostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { useSessionStore } from "@/stores/session-store";
import { seedSessionHosts } from "@/test/seed-session";
import { NewTabLauncherProvider } from "@/workspace-tabs/launcher";
import { newTabPanelRegistration } from "./new-tab-panel";

vi.mock("expo-router", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

ensurePanelsRegistered();

const SERVER_ID = "new-tab-spacing-server";
const WORKSPACE_ID = "new-tab-spacing-workspace";
const TAB_ID = "tab-new";
const noop = () => undefined;

function setHostRuntimeState(
  serverId: string,
  patch: Partial<Omit<HostRuntimeSnapshot, "serverId" | "clientGeneration">>,
) {
  const controllers = (
    getHostRuntimeStore() as unknown as {
      controllers: Map<string, HostRuntimeController>;
    }
  ).controllers;
  const controller = controllers.get(serverId);
  if (!controller) throw new Error(`Missing controller for ${serverId}`);
  (
    controller as unknown as {
      updateSnapshot: (
        next: Partial<Omit<HostRuntimeSnapshot, "serverId" | "clientGeneration">>,
      ) => void;
    }
  ).updateSnapshot(patch);
}

function makeArchivedEntry(id: string, minutesAgo: number) {
  const archivedAt = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  return {
    agent: {
      id,
      title: `Archived agent ${id}`,
      provider: "codex",
      archivedAt,
      updatedAt: archivedAt,
    },
  };
}

const createdClients: DaemonClient[] = [];

function createFakeClient(fetchAgentHistory?: () => Promise<unknown>): DaemonClient {
  const client = new DaemonClient({
    url: "ws://127.0.0.1:1/new-tab-panel",
    clientId: "new-tab-panel-browser-test",
    reconnect: { enabled: false },
  });
  Object.assign(client, {
    observeEvents: () => ({
      subscriptionId: "events-new-tab",
      ready: Promise.resolve({ subscriptionId: "events-new-tab" }),
      subscribe: () => () => undefined,
      release: async () => undefined,
    }),
    listProjects: async () => ({
      requestId: "projects",
      projects: [],
      sync: { generation: "g", headSeq: 1, mode: "snapshot" as const, removals: [] },
    }),
    fetchWorkspaces: async () => ({
      requestId: "workspaces",
      entries: [],
      emptyProjects: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      sync: { generation: "g", headSeq: 1, mode: "snapshot" as const, removals: [] },
    }),
    observeWorkspaces: () => ({
      subscriptionId: "workspaces-new-tab",
      ready: Promise.resolve({
        subscriptionId: "workspaces-new-tab",
        entries: [],
        emptyProjects: [],
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        sync: { generation: "g", headSeq: 1, mode: "snapshot" as const, removals: [] },
      }),
      subscribe: () => () => undefined,
      release: async () => undefined,
    }),
    fetchAgents: async () => ({
      requestId: "agents",
      entries: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      totalCount: 0,
      hasMore: false,
      oldestCursor: null,
      newestCursor: null,
      sync: { generation: "g", headSeq: 1, mode: "snapshot" as const, removals: [] },
    }),
    observeAgents: () => ({
      subscriptionId: "agents-new-tab",
      ready: Promise.resolve({
        subscriptionId: "agents-new-tab",
        entries: [],
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        totalCount: 0,
        hasMore: false,
        oldestCursor: null,
        newestCursor: null,
        sync: { generation: "g", headSeq: 1, mode: "snapshot" as const, removals: [] },
      }),
      subscribe: () => () => undefined,
      release: async () => undefined,
    }),
    ...(fetchAgentHistory ? { fetchAgentHistory } : {}),
  });
  createdClients.push(client);
  return client;
}

const fakeDaemon = createFakeClient();

const NewTabPanel = newTabPanelRegistration.component;

const PANE_FOCUS_VALUE = {
  isWorkspaceFocused: true,
  isPaneFocused: true,
  isInteractive: true,
  focusPane: noop,
};

const PANE_VALUE = {
  host: "main" as const,
  serverId: SERVER_ID,
  workspaceId: WORKSPACE_ID,
  tabId: TAB_ID,
  target: { kind: "new_tab" as const },
  openTab: noop,
  openPreferredTarget: noop,
  closeCurrentTab: noop,
  retargetCurrentTab: noop,
  setCurrentTabState: noop,
  openFileInWorkspace: noop,
  openImportSheet: noop,
};

const LAUNCHER_VALUE = {
  showChanges: true,
  showPullRequest: false,
  showBrowser: true,
  terminalDisabled: false,
  launch: noop,
};

describe("NewTabPanel spacing and plugin panel grouping", () => {
  let root: Root;
  let host: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    host.style.width = "1024px";
    host.style.height = "800px";
    host.style.display = "flex";
    document.body.appendChild(host);
    root = createRoot(host);

    pluginExecutionApprovals.setDecision(SERVER_ID, "launcher-plugin", "approved");
    pluginRegistry.installCatalog(
      SERVER_ID,
      [
        {
          id: "launcher-plugin",
          requirements: { paseo: ">=0.8.0" },
          clientBundle: `(function() {
            const Component = () => null;
            return { default: function(client) {
              client.addWorkspacePanel({
                id: "decision",
                title: "Decision",
                icon: "Scale",
                Component,
              });
              return function() {};
            }};
          })`,
        },
      ],
      { client: fakeDaemon, audio: { play: async () => 0 } },
    );
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    pluginRegistry.removeHost(SERVER_ID);
    pluginExecutionApprovals.clearHost(SERVER_ID);
    useSessionStore.setState((state) => ({ ...state, sessions: {} }));
    seedSessionHosts([]);
    createdClients.length = 0;
    useKeyboardShortcutsStore.setState({ commandCenterOpen: false });
    vi.unstubAllGlobals();
  });

  it("places plugin workspace panels right after built-in tabs and keeps rail and header gaps uniform", () => {
    const queryClient = new QueryClient();

    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <I18nextProvider i18n={i18n}>
            <CoreRegistriesProvider>
              <PaneFocusProvider value={PANE_FOCUS_VALUE}>
                <PaneProvider value={PANE_VALUE}>
                  <NewTabLauncherProvider value={LAUNCHER_VALUE}>
                    <NewTabPanel />
                  </NewTabLauncherProvider>
                </PaneProvider>
              </PaneFocusProvider>
            </CoreRegistriesProvider>
          </I18nextProvider>
        </QueryClientProvider>,
      );
    });

    const renderedRowIds = Array.from(
      host.querySelectorAll('[data-new-tab-launcher-row="true"]'),
    ).map((node) => node.getAttribute("data-testid"));
    expect(renderedRowIds.slice(0, 5)).toEqual([
      "workspace-new-tab-agent",
      "workspace-new-tab-terminal",
      "workspace-new-tab-diff",
      "workspace-new-tab-browser",
      "workspace-new-tab-plugin:launcher-plugin:decision",
    ]);

    const box = (selector: string) => {
      const node = host.querySelector(selector);
      expect(node).not.toBeNull();
      return node!.getBoundingClientRect();
    };

    const agentBox = box('[data-testid="workspace-new-tab-agent"]');
    const terminalBox = box('[data-testid="workspace-new-tab-terminal"]');
    const browserBox = box('[data-testid="workspace-new-tab-browser"]');
    const decisionBox = box('[data-testid="workspace-new-tab-plugin:launcher-plugin:decision"]');
    const firstProfileBox = box('[data-testid="workspace-new-tab-terminal-profile:claude"]');
    const profileLabel = Array.from(host.querySelectorAll("*")).find(
      (node) => node.children.length === 0 && node.textContent === "Terminal profiles",
    );
    expect(profileLabel?.parentElement).toBeTruthy();
    const profileHeaderBox = profileLabel!.parentElement!.getBoundingClientRect();

    expect(Math.round(terminalBox.top - agentBox.bottom)).toBe(4);
    expect(Math.round(decisionBox.top - browserBox.bottom)).toBe(4);
    expect(Math.round(profileHeaderBox.top - decisionBox.bottom)).toBe(32);
    expect(Math.round(firstProfileBox.top - profileHeaderBox.bottom)).toBe(4);
  });

  let renderIteration = 0;

  function renderPanel(queryClient: QueryClient, daemonClient = fakeDaemon) {
    renderIteration += 1;
    seedSessionHosts([SERVER_ID]);
    setHostRuntimeState(SERVER_ID, {
      client: daemonClient,
      connectionStatus: "online",
      agentDirectoryStatus: "ready",
      hasEverLoadedAgentDirectory: true,
      hasEverSettledConnection: true,
    });
    useSessionStore.getState().updateSessionServerInfo(SERVER_ID, {
      serverId: SERVER_ID,
      hostname: "Local",
      version: "0.21.0",
      features: { workspaceArchiveList: true, archivedAgentsFilter: true },
    });

    act(() => {
      root.render(
        <QueryClientProvider key={renderIteration} client={queryClient}>
          <I18nextProvider i18n={i18n}>
            <CoreRegistriesProvider>
              <PaneFocusProvider value={PANE_FOCUS_VALUE}>
                <PaneProvider value={PANE_VALUE}>
                  <NewTabLauncherProvider value={LAUNCHER_VALUE}>
                    <NewTabPanel />
                  </NewTabLauncherProvider>
                </PaneProvider>
              </PaneFocusProvider>
            </CoreRegistriesProvider>
          </I18nextProvider>
        </QueryClientProvider>,
      );
    });
  }

  function measureLauncherPositions() {
    const rects: Record<string, { top: number; left: number; width: number; height: number }> = {};
    for (const id of [
      "workspace-new-tab-agent",
      "workspace-new-tab-terminal",
      "workspace-new-tab-diff",
      "workspace-new-tab-browser",
      "workspace-new-tab-terminal-profile:claude",
    ]) {
      const box = host.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect();
      expect(box).toBeTruthy();
      rects[id] = {
        top: Math.round(box!.top),
        left: Math.round(box!.left),
        width: Math.round(box!.width),
        height: Math.round(box!.height),
      };
    }
    return rects;
  }

  it("omits archived group at 0, renders up to 3 rows at 2 and 25 with Show all, and causes 0px launcher shift", async () => {
    // 0 archived agents: omitted completely.
    const emptyFetch = vi.fn().mockResolvedValue({
      entries: [],
      pageInfo: { hasMore: false, nextCursor: null },
    });
    const emptyClient = createFakeClient(emptyFetch);
    renderPanel(new QueryClient(), emptyClient);
    const frame0Empty = measureLauncherPositions();
    await vi.waitFor(() => {
      expect(emptyFetch.mock.calls.length).toBeGreaterThan(0);
    });
    expect(host.querySelector('[data-testid^="workspace-new-tab-archived-"]')).toBeNull();
    expect(host.querySelector('[data-testid="workspace-new-tab-archived-show-all"]')).toBeNull();
    const baselineRects = measureLauncherPositions();
    if (
      frame0Empty["workspace-new-tab-agent"].top !== baselineRects["workspace-new-tab-agent"].top
    ) {
      throw new Error(
        `Frame 0 shifted before onLayout! frame0=${frame0Empty["workspace-new-tab-agent"].top}, settled=${baselineRects["workspace-new-tab-agent"].top}`,
      );
    }

    // 2 archived agents: renders 2 rows without Show all, 0px launcher shift.
    const twoFetch = vi.fn().mockResolvedValue({
      entries: [makeArchivedEntry("a-1", 5), makeArchivedEntry("a-2", 45)],
      pageInfo: { hasMore: false, nextCursor: null },
    });
    const twoClient = createFakeClient(twoFetch);
    renderPanel(new QueryClient(), twoClient);
    await vi.waitFor(() => {
      expect(host.querySelectorAll('[data-testid^="workspace-new-tab-archived-a-"]')).toHaveLength(
        2,
      );
    });
    expect(host.querySelector('[data-testid="workspace-new-tab-archived-show-all"]')).toBeNull();
    expect(measureLauncherPositions()).toEqual(baselineRects);

    // 25 archived agents: wait through pending load -> resolved (capped at 3 + Show all), 0px shift.
    let resolveHistory!: (value: unknown) => void;
    const pendingFetch = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveHistory = resolve;
        }),
    );
    const pendingClient = createFakeClient(pendingFetch);
    renderPanel(new QueryClient(), pendingClient);
    const loadingRects = measureLauncherPositions();
    expect(loadingRects).toEqual(baselineRects);

    resolveHistory({
      entries: Array.from({ length: 5 }, (_, index) =>
        makeArchivedEntry(`many-${index}`, index + 2),
      ),
      pageInfo: { hasMore: true, nextCursor: "page-2" },
    });
    await vi.waitFor(() => {
      expect(
        host.querySelectorAll('[data-testid^="workspace-new-tab-archived-many-"]'),
      ).toHaveLength(3);
    });
    expect(measureLauncherPositions()).toEqual(baselineRects);

    const showAll = host.querySelector(
      '[data-testid="workspace-new-tab-archived-show-all"]',
    ) as HTMLElement | null;
    expect(showAll).not.toBeNull();
    act(() => {
      showAll!.click();
    });
    expect(useKeyboardShortcutsStore.getState().commandCenterOpen).toBe(true);
    expect(useKeyboardShortcutsStore.getState().commandCenterTab).toBe("archived");

    // ArrowDown from the last launcher/profile row moves focus into the first archived agent row.
    const allRows = Array.from(
      host.querySelectorAll('[data-new-tab-launcher-row="true"]'),
    ) as HTMLElement[];
    const lastLauncher = allRows[allRows.length - 4]!; // 3 archived rows sit at the end
    act(() => {
      lastLauncher.focus();
      lastLauncher.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(
      host.querySelector('[data-testid="workspace-new-tab-archived-many-0"]'),
    );
  });
});
