import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { useOverlayRegistration } from "@/keyboard";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";
import { PaneFocusProvider, PaneProvider } from "@/panels/pane-context";
import { ensurePanelsRegistered } from "@/panels/register-panels";
import { pluginExecutionApprovals } from "@/plugins/execution-approval";
import { pluginRegistry } from "@/plugins/registry";
import {
  getHostRuntimeStore,
  HostRuntimeStore,
  HostRuntimeStoreProvider,
} from "@/runtime/host-runtime";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { useSessionStore } from "@/stores/session-store";
import { NewTabLauncherProvider } from "@/workspace-tabs/launcher";
import { workspaceRef } from "@/workspace/ref";
import { newTabPanelRegistration } from "./new-tab-panel";
import { testPane } from "@/test/pane";
import { connectHostRuntime, createConnectedHostClient } from "@/test/connected-host";
import { catalogFixture } from "@/plugins/catalog-fixture";

const routerPushSpy = vi.hoisted(() => vi.fn());

vi.mock("expo-router", () => ({
  useRouter: () => ({ push: routerPushSpy }),
}));

ensurePanelsRegistered();

const SERVER_ID = "new-tab-spacing-server";
const WORKSPACE_ID = "new-tab-spacing-workspace";
const TAB_ID = "tab-new";
const noop = () => undefined;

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

function createFakeClient(fetchAgentHistory?: DaemonClient["fetchAgentHistory"]): DaemonClient {
  return createConnectedHostClient({
    serverId: SERVER_ID,
    features: { workspaceArchiveList: true, archivedAgentsFilter: true },
    answers: fetchAgentHistory ? { fetchAgentHistory } : {},
  });
}

const fakeDaemon = createFakeClient();

const NewTabPanel = newTabPanelRegistration.component;

const PANE_FOCUS_VALUE = {
  isWorkspaceFocused: true,
  isPaneFocused: true,
  isInteractive: true,
  focusPane: noop,
};

const PANE = testPane({
  workspace: workspaceRef(SERVER_ID, WORKSPACE_ID),
  tabId: TAB_ID,
  target: { kind: "new_tab" },
});

const LAUNCHER_VALUE = {
  showChanges: true,
  showPullRequest: false,
  showBrowser: true,
  launch: noop,
};

function NewTabKeyboardHarness({
  queryClient,
  onFocusPane,
  onLaunch,
}: {
  queryClient: QueryClient;
  onFocusPane: () => void;
  onLaunch: (request: unknown, intent: unknown) => void;
}) {
  const paneFocusValue = React.useMemo(
    () => ({ ...PANE_FOCUS_VALUE, focusPane: onFocusPane }),
    [onFocusPane],
  );
  const launcherValue = React.useMemo(() => ({ ...LAUNCHER_VALUE, launch: onLaunch }), [onLaunch]);
  return (
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <CoreRegistriesProvider>
          <PaneFocusProvider value={paneFocusValue}>
            <PaneProvider {...PANE}>
              <NewTabLauncherProvider value={launcherValue}>
                <NewTabPanel />
              </NewTabLauncherProvider>
            </PaneProvider>
          </PaneFocusProvider>
        </CoreRegistriesProvider>
      </I18nextProvider>
    </QueryClientProvider>
  );
}

describe("NewTabPanel spacing and plugin panel grouping", () => {
  let root: Root;
  let host: HTMLDivElement;
  const createdRuntimeStores: HostRuntimeStore[] = [];

  beforeEach(() => {
    routerPushSpy.mockClear();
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
        catalogFixture({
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
        }),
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
    for (const store of createdRuntimeStores.splice(0)) {
      store.syncHosts([]);
    }
    void getHostRuntimeStore();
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
                <PaneProvider {...PANE}>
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

  function PaneProviders({ children }: { children: React.ReactNode }) {
    return (
      <PaneFocusProvider value={PANE_FOCUS_VALUE}>
        <PaneProvider {...PANE}>
          <NewTabLauncherProvider value={LAUNCHER_VALUE}>{children}</NewTabLauncherProvider>
        </PaneProvider>
      </PaneFocusProvider>
    );
  }

  function PassiveHoverOverlay({ active, onEscape }: { active: boolean; onEscape: () => void }) {
    useOverlayRegistration({
      name: "test.hover-card",
      keys: ["Escape"],
      active,
      layer: 1000,
      manageFocus: false,
      onKeyDown: (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onEscape();
          return true;
        }
        return false;
      },
    });
    return null;
  }

  async function renderPanel(
    queryClient: QueryClient,
    daemonClient = fakeDaemon,
    extra: React.ReactNode = null,
  ) {
    renderIteration += 1;
    const runtimeStore = await connectHostRuntime({ serverId: SERVER_ID, client: daemonClient });
    createdRuntimeStores.push(runtimeStore);

    act(() => {
      root.render(
        <HostRuntimeStoreProvider store={runtimeStore}>
          <QueryClientProvider key={renderIteration} client={queryClient}>
            <I18nextProvider i18n={i18n}>
              <CoreRegistriesProvider>
                <PaneProviders>
                  {extra}
                  <NewTabPanel />
                </PaneProviders>
              </CoreRegistriesProvider>
            </I18nextProvider>
          </QueryClientProvider>
        </HostRuntimeStoreProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(runtimeStore.getSnapshot(SERVER_ID)?.connectionStatus).toBe("online");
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
    await renderPanel(new QueryClient(), emptyClient);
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
    await renderPanel(new QueryClient(), twoClient);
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
    await renderPanel(new QueryClient(), pendingClient);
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

  it("rewrites archived agent timestamps when the app language changes", async () => {
    await i18n.changeLanguage("en");
    const fetchHistory = vi.fn().mockResolvedValue({
      entries: [makeArchivedEntry("lang-1", 5)],
      pageInfo: { hasMore: false, nextCursor: null },
    });
    await renderPanel(new QueryClient(), createFakeClient(fetchHistory));
    const row = '[data-testid="workspace-new-tab-archived-lang-1"]';
    await vi.waitFor(() => {
      expect(host.querySelector(row)?.textContent).toContain("5m");
    });

    await act(async () => {
      await i18n.changeLanguage("fr");
    });
    expect(host.querySelector(row)?.textContent).toContain("5 min");

    await act(async () => {
      await i18n.changeLanguage("en");
    });
    expect(host.querySelector(row)?.textContent).toContain("5m");
  });

  it("auto-selects item 0, supports Arrow/Home/End/Enter, coordinates hover without fighting, and respects non-row focus", async () => {
    const onLaunch = vi.fn();
    const focusPane = vi.fn();
    const queryClient = new QueryClient();

    act(() => {
      root.render(
        <NewTabKeyboardHarness
          queryClient={queryClient}
          onFocusPane={focusPane}
          onLaunch={onLaunch}
        />,
      );
    });

    const allRows = Array.from(
      host.querySelectorAll('[data-new-tab-launcher-row="true"]'),
    ) as HTMLElement[];
    expect(allRows.length).toBeGreaterThanOrEqual(4);
    const firstRow = allRows[0]!;
    const secondRow = allRows[1]!;
    const thirdRow = allRows[2]!;
    const lastRow = allRows[allRows.length - 1]!;

    // Auto-selects and focuses item 0 on mount.
    await expect.poll(() => document.activeElement).toBe(firstRow);

    // ArrowUp wraps to the last row; ArrowDown wraps back to the first row.
    await userEvent.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(lastRow);
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(firstRow);

    // End jumps to last row; Home jumps back to first row.
    await userEvent.keyboard("{End}");
    expect(document.activeElement).toBe(lastRow);
    await userEvent.keyboard("{Home}");
    expect(document.activeElement).toBe(firstRow);

    // Pointer hover moves active selection, and ArrowDown continues from the hovered row.
    const secondRect = secondRow.getBoundingClientRect();
    act(() => {
      secondRow.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerType: "mouse",
          clientX: secondRect.left + 10,
          clientY: secondRect.top + 10,
        }),
      );
    });
    await expect.poll(() => document.activeElement).toBe(secondRow);
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(thirdRow);

    // Enter launches the active third row ("Diff") exactly once with replace intent.
    await userEvent.keyboard("{Enter}");
    expect(onLaunch).toHaveBeenCalledTimes(1);
    expect(onLaunch.mock.calls[0]?.[0]).toMatchObject({
      kind: "target",
      target: { kind: "working_diff" },
    });
    expect(onLaunch.mock.calls[0]?.[1]).toEqual({ kind: "replace", tabId: TAB_ID });

    // Focusing an accessory button lets Enter activate Edit Profiles instead of launching a row.
    const editProfiles = host.querySelector(
      '[data-testid="workspace-new-tab-edit-terminal-profiles"]',
    ) as HTMLElement | null;
    expect(editProfiles).not.toBeNull();
    routerPushSpy.mockClear();
    act(() => {
      editProfiles!.focus();
    });
    await userEvent.keyboard("{Enter}");
    expect(onLaunch).toHaveBeenCalledTimes(1);
    expect(routerPushSpy).toHaveBeenCalledTimes(1);
    expect(routerPushSpy).toHaveBeenCalledWith(expect.stringContaining("/settings/hosts/"));

    // Clicking empty panel background calls focusPane and restores focus to row 0.
    focusPane.mockClear();
    const panel = host.querySelector('[data-testid="workspace-new-tab-panel"]') as HTMLElement;
    act(() => {
      panel.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerType: "mouse",
          clientX: 4,
          clientY: 4,
        }),
      );
    });
    expect(focusPane).toHaveBeenCalledTimes(1);
    await expect.poll(() => document.activeElement).toBe(firstRow);
  });

  it("navigates with arrows while a passive HoverCard overlay is open and still lets Escape dismiss the HoverCard", async () => {
    const onEscape = vi.fn();
    const emptyClient = createFakeClient(
      vi.fn().mockResolvedValue({
        entries: [],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    );

    await renderPanel(
      new QueryClient(),
      emptyClient,
      <PassiveHoverOverlay active onEscape={onEscape} />,
    );

    const firstRow = host.querySelector('[data-testid="workspace-new-tab-agent"]') as HTMLElement;
    const secondRow = host.querySelector(
      '[data-testid="workspace-new-tab-terminal"]',
    ) as HTMLElement;
    const thirdRow = host.querySelector('[data-testid="workspace-new-tab-diff"]') as HTMLElement;

    await expect.poll(() => document.activeElement).toBe(firstRow);
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(secondRow);
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(thirdRow);
    await userEvent.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(secondRow);

    await userEvent.keyboard("{Escape}");
    expect(onEscape).toHaveBeenCalledTimes(1);
  });
});
