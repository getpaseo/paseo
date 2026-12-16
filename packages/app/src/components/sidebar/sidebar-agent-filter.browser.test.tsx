import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Dimensions, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { LeftSidebar } from "@/components/left-sidebar";
import { SidebarModelProvider } from "@/components/sidebar/workspaces";
import { SidebarCalloutProvider } from "@/contexts/sidebar-callout-context";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreActionsProvider } from "@/core-actions";
import { AddHostProvider } from "@/hosts/add-host";
import { defaultHostAppearance } from "@/hosts/appearance";
import { i18n } from "@/i18n/i18next";
import { MobilePanelsProvider } from "@/mobile-panels/provider";
import { getHostRuntimeStore, type HostRuntimeController } from "@/runtime/host-runtime";
import { ShellLayoutProvider, useShellLayout } from "@/shell-layout/provider";
import { RegionSlot } from "@/shell-layout/region-slot";
import type { ShellIntent } from "@/shell-layout/types";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { seedRuntimeWorkspaces } from "@/test/seed-session";
import type { HostProfile } from "@/types/host-connection";
import { WindowChromeProvider } from "@/utils/desktop-window";
import { getLastWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { navigateToAgent } from "@/utils/navigate-to-agent";

vi.mock("@/utils/navigate-to-agent", () => ({
  navigateToAgent: vi.fn(),
}));

// The nav block renders plugin items, which this harness does not install. A test that needs nav
// rows sets `fakeNavRows.count`; they are fixed-height blocks, so the block's natural height is
// known.
const fakeNavRows = vi.hoisted(() => ({ count: 0, rowStyle: { height: 40 } }));

vi.mock("@/components/sidebar/sidebar-nav-rows", async (importOriginal) => {
  const { createElement } = await import("react");
  const { View: NavRowView } = await import("react-native");
  return {
    ...(await importOriginal<typeof import("@/components/sidebar/sidebar-nav-rows")>()),
    useVisibleSidebarNavItems: () => Array.from({ length: fakeNavRows.count }, (_, i) => i),
    SidebarNavRows: ({ style }: { style?: unknown }) =>
      createElement(
        NavRowView,
        { style: style as never },
        Array.from({ length: fakeNavRows.count }, (_, index) =>
          createElement(NavRowView, { key: index, style: fakeNavRows.rowStyle }),
        ),
      ),
  };
});

const navigateToAgentMock = vi.mocked(navigateToAgent);

const SERVER_ID = "srv-filter-browser-test";
const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };
let harnessHeight = 800;
// Read at render time, so one file can mount the sidebar at more than one window height.
const fillStyle = () => ({ flex: 1, width: 1280, height: harnessHeight }) as const;

const DESKTOP_INTENT: ShellIntent = {
  chromeEnabled: true,
  focusMode: false,
  leadingWantedDocked: true,
  trailingWantedOpen: false,
  activeOverlay: "none",
  leadingPreferredWidth: 320,
  trailingPreferredWidth: 320,
  trailingMinWidth: 240,
  centerMinWidth: 360,
  hasTopLeftWindowControls: false,
  floatingHeaderEligible: false,
};

function makeWorkspace(overrides: Partial<WorkspaceDescriptor> = {}): WorkspaceDescriptor {
  return {
    id: "ws-1",
    projectId: "prj-1",
    projectDisplayName: "Billing",
    projectRootPath: "/repo/billing",
    workspaceDirectory: "/repo/billing/ws-1",
    projectKind: "git",
    workspaceKind: "worktree",
    name: "Payments refactor",
    status: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
    createdAt: new Date("2026-12-10T10:00:00.000Z"),
    lastUserMessageAt: null,
    ...overrides,
  };
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  const now = new Date("2026-12-10T12:00:00.000Z");
  return {
    serverId: SERVER_ID,
    id: "11111111-2222-4333-8444-555555555555",
    provider: "codex",
    status: "idle",
    turn: { phase: "idle", cancellationRequestId: null },
    createdAt: now,
    updatedAt: now,
    lastUserMessageAt: null,
    lastActivityAt: now,
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: "Add receipt emails",
    cwd: "/repo/growth/ws-2",
    workspaceId: "ws-2",
    model: null,
    parentAgentId: null,
    labels: {},
    ...overrides,
  };
}

function setHostProfiles(hosts: HostProfile[]): void {
  const store = getHostRuntimeStore() as unknown as {
    setHostsAndSync: (profiles: HostProfile[]) => void;
    markHostRegistryLoaded: () => void;
  };
  store.setHostsAndSync(hosts);
  store.markHostRegistryLoaded();
}

function seedHostAndWorkspaces(workspaces: WorkspaceDescriptor[], agents: Agent[] = []): void {
  const now = "2026-12-10T00:00:00.000Z";
  const never = new Promise<never>(() => {});
  const fakeClient = {
    getLastServerInfoMessage: () => null,
    isConnected: true,
    on: () => () => {},
    subscribeRawMessages: () => () => {},
    observeEvents: () => ({
      ready: never,
      subscribe: () => () => {},
      release: async () => {},
    }),
    listLabels: () => never,
    listProjects: () => never,
    listWorkspaces: () => never,
    listAgents: () => never,
  } as unknown as DaemonClient;
  const runtime = getHostRuntimeStore() as unknown as {
    setHostsAndSync: (profiles: HostProfile[]) => void;
    markHostRegistryLoaded: () => void;
    controllers: Map<string, HostRuntimeController>;
  };
  runtime.setHostsAndSync([
    {
      serverId: SERVER_ID,
      label: "Local Mac",
      appearance: defaultHostAppearance(),
      lifecycle: {},
      connections: [],
      preferredConnectionId: null,
      createdAt: now,
      updatedAt: now,
    },
  ]);
  runtime.markHostRegistryLoaded();
  const controller = runtime.controllers.get(SERVER_ID) as unknown as {
    updateSnapshot: (patch: Record<string, unknown>) => void;
  };
  controller?.updateSnapshot({
    connectionStatus: "online",
    client: fakeClient,
  });
  useSessionStore.getState().initializeSession(SERVER_ID, fakeClient, 1);
  seedRuntimeWorkspaces(
    SERVER_ID,
    new Map(workspaces.map((workspace) => [workspace.id, workspace] as const)),
  );
  useSessionStore
    .getState()
    .setAgents(SERVER_ID, new Map(agents.map((agent) => [agent.id, agent] as const)));
  useSessionStore.getState().setHasHydratedWorkspaces(SERVER_ID, true);
  useSessionStore.getState().setHasWorkspaceDirectorySnapshot(SERVER_ID, true);
}

function HarnessShell({ children }: { children: ReactNode }) {
  const layout = useShellLayout();
  return (
    <View style={fillStyle()}>
      <RegionSlot geometry={layout.leading} testID="leading-region-slot">
        <SidebarModelProvider active keyboardNavigationActive={false}>
          {children}
        </SidebarModelProvider>
      </RegionSlot>
    </View>
  );
}

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mounted: Mounted[] = [];

function AppProviders({
  queryClient,
  children,
}: {
  queryClient: QueryClient;
  children: ReactNode;
}) {
  return (
    <GestureHandlerRootView style={fillStyle()}>
      <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
        <QueryClientProvider client={queryClient}>
          <I18nextProvider i18n={i18n}>
            <CoreActionsProvider>
              <ToastProvider>{children}</ToastProvider>
            </CoreActionsProvider>
          </I18nextProvider>
        </QueryClientProvider>
      </SafeAreaInsetsContext.Provider>
    </GestureHandlerRootView>
  );
}

function LayoutProviders({ children }: { children: ReactNode }) {
  return (
    <ViewportProvider>
      <ShellLayoutProvider intent={DESKTOP_INTENT}>
        <WindowChromeProvider>
          <AddHostProvider>
            <PortalProvider>{children}</PortalProvider>
          </AddHostProvider>
        </WindowChromeProvider>
      </ShellLayoutProvider>
    </ViewportProvider>
  );
}

function OverlayProviders({ children }: { children: ReactNode }) {
  return (
    <SidebarCalloutProvider>
      <MobilePanelsProvider>
        <HarnessShell>{children}</HarnessShell>
      </MobilePanelsProvider>
    </SidebarCalloutProvider>
  );
}

async function mountDesktopSidebar(height = 800): Promise<HTMLDivElement> {
  harnessHeight = height;
  await page.viewport(1280, height);
  await expect.poll(() => Dimensions.get("window").width).toBe(1280);
  await expect.poll(() => Dimensions.get("window").height).toBe(height);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  container.style.width = "1280px";
  container.style.height = `${height}px`;
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <AppProviders queryClient={queryClient}>
        <LayoutProviders>
          <OverlayProviders>
            <LeftSidebar active />
          </OverlayProviders>
        </LayoutProviders>
      </AppProviders>,
    );
  });
  mounted.push({ root, container });
  return container;
}

function findExpandedHeaderButton(container: HTMLElement, testId: string): HTMLElement {
  const host = container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  expect(host, `${testId} should exist`).not.toBeNull();
  if (host!.hasAttribute("aria-expanded")) return host!;
  const button = host!.querySelector<HTMLElement>("[aria-expanded]");
  expect(button, `${testId} button with aria-expanded should exist`).not.toBeNull();
  return button!;
}

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  navigateToAgentMock.mockReset();
  fakeNavRows.count = 0;
});

afterEach(() => {
  harnessHeight = 800;
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  act(() => {
    useSidebarViewStore.setState({
      groupMode: "project",
      hostFilters: [],
      projectFilters: [],
      labelFilter: { labels: [] },
      searchQuery: "",
    });
    useSidebarCollapsedSectionsStore.setState({
      collapsedPinned: false,
      collapsedWorkspaces: false,
      collapsedProjectKeys: new Set(),
      collapsedWorkspaceGroupKeys: new Set(),
    });
    useSessionStore.getState().clearSession(SERVER_ID);
    setHostProfiles([]);
  });
});

describe("SidebarFilterBar and sidebar filtering end-to-end", () => {
  it("filters incrementally on typing, renders matchedAgent, navigates on Enter and click, and clears on Escape", async () => {
    act(() => {
      seedHostAndWorkspaces(
        [
          makeWorkspace({
            id: "ws-1",
            projectId: "prj-1",
            projectDisplayName: "Billing",
            projectRootPath: "/repo/billing",
            name: "Payments refactor",
          }),
          makeWorkspace({
            id: "ws-2",
            projectId: "prj-2",
            projectDisplayName: "Growth",
            projectRootPath: "/repo/growth",
            name: "Onboarding flow",
          }),
        ],
        [
          makeAgent({
            id: "11111111-2222-4333-8444-555555555555",
            workspaceId: "ws-2",
            title: "Add receipt emails",
            provider: "codex",
          }),
        ],
      );
    });

    const container = await mountDesktopSidebar();
    const input = container.querySelector<HTMLInputElement>(
      '[data-testid="sidebar-agent-filter-input"]',
    );
    expect(input).not.toBeNull();
    expect(
      container.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_ID}:ws-1"]`),
    ).not.toBeNull();
    expect(
      container.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_ID}:ws-2"]`),
    ).not.toBeNull();

    // Type an agent title query -> filters down to ws-2 and shows the matchedAgent third line.
    await userEvent.click(input!);
    await userEvent.type(input!, "receipt");

    await expect
      .poll(() =>
        container.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_ID}:ws-1"]`),
      )
      .toBeNull();
    const matchedAgentLine = container.querySelector(
      '[data-testid="sidebar-workspace-matched-agent"]',
    );
    expect(matchedAgentLine?.textContent).toContain("Add receipt emails");

    // Pressing Enter in the search input navigates directly to the top matched agent.
    await userEvent.keyboard("{Enter}");
    expect(navigateToAgentMock).toHaveBeenCalledTimes(1);
    expect(navigateToAgentMock).toHaveBeenCalledWith({
      serverId: SERVER_ID,
      agentId: "11111111-2222-4333-8444-555555555555",
      workspaceId: "ws-2",
    });

    // Pressing Escape inside the search field clears the query and restores both rows.
    await userEvent.click(input!);
    await expect.poll(() => document.activeElement).toBe(input);
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => useSidebarViewStore.getState().searchQuery).toBe("");
    await expect
      .poll(() =>
        container.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_ID}:ws-1"]`),
      )
      .not.toBeNull();

    // Typing again, clicking the matched-agent row navigates directly to that agent, and clear button resets.
    await userEvent.click(input!);
    await userEvent.type(input!, "receipt");
    await expect
      .poll(() =>
        container.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_ID}:ws-1"]`),
      )
      .toBeNull();

    navigateToAgentMock.mockClear();
    const matchedRow = container.querySelector<HTMLElement>(
      `[data-testid="sidebar-workspace-row-${SERVER_ID}:ws-2"]`,
    );
    expect(matchedRow).not.toBeNull();
    await userEvent.click(matchedRow!);
    expect(navigateToAgentMock).toHaveBeenCalledWith({
      serverId: SERVER_ID,
      agentId: "11111111-2222-4333-8444-555555555555",
      workspaceId: "ws-2",
    });

    const clearButton = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-agent-filter-clear"]',
    );
    expect(clearButton).not.toBeNull();
    await userEvent.click(clearButton!);
    await expect.poll(() => useSidebarViewStore.getState().searchQuery).toBe("");
    await expect
      .poll(() =>
        container.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_ID}:ws-1"]`),
      )
      .not.toBeNull();
  });

  it("hides SidebarShowMoreLink across pinned, project, status, and ungrouped lists while searching", async () => {
    const pinnedWorkspaces = Array.from({ length: 22 }, (_, index) =>
      makeWorkspace({
        id: `pin-${index + 1}`,
        projectId: "prj-1",
        projectDisplayName: "Billing",
        projectRootPath: "/repo/billing",
        name: `Pinned alpha ${index + 1}`,
        pinnedAt: `2026-12-10T10:${String(index).padStart(2, "0")}:00.000Z`,
        status: "done",
      }),
    );
    const doneWorkspaces = Array.from({ length: 9 }, (_, index) =>
      makeWorkspace({
        id: `done-${index + 1}`,
        projectId: "prj-1",
        projectDisplayName: "Billing",
        projectRootPath: "/repo/billing",
        name: `Alpha done ${index + 1}`,
        status: "done",
      }),
    );

    act(() => {
      seedHostAndWorkspaces([...pinnedWorkspaces, ...doneWorkspaces]);
    });

    const container = await mountDesktopSidebar();

    // Baseline (no search): both pinned (>20) and project (>7 done) show-more links are visible.
    expect(container.querySelector('[data-testid="sidebar-pinned-show-more"]')).not.toBeNull();
    expect(container.querySelector('[data-testid^="sidebar-project-show-more-"]')).not.toBeNull();

    // Active search matching all 22 pinned and 9 done rows: show-more links are hidden and all rows render.
    act(() => {
      useSidebarViewStore.getState().setSearchQuery("alpha");
    });
    expect(container.querySelector('[data-testid="sidebar-pinned-show-more"]')).toBeNull();
    expect(container.querySelector('[data-testid^="sidebar-project-show-more-"]')).toBeNull();
    expect(
      container.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_ID}:pin-22"]`),
    ).not.toBeNull();
    expect(
      container.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_ID}:done-9"]`),
    ).not.toBeNull();

    // Status mode: show-more link is hidden while searching, visible when cleared.
    act(() => {
      useSidebarViewStore.getState().setGroupMode("status");
    });
    expect(container.querySelector('[data-testid="sidebar-pinned-show-more"]')).toBeNull();
    expect(container.querySelector('[data-testid^="sidebar-status-group-show-more-"]')).toBeNull();

    act(() => {
      useSidebarViewStore.getState().clearSearchQuery();
    });
    expect(container.querySelector('[data-testid="sidebar-pinned-show-more"]')).not.toBeNull();
    expect(
      container.querySelector('[data-testid^="sidebar-status-group-show-more-"]'),
    ).not.toBeNull();

    // Ungrouped ("none") mode: show-more link is visible before search and hidden while searching.
    act(() => {
      useSidebarViewStore.getState().setGroupMode("none");
    });
    expect(
      container.querySelector('[data-testid^="sidebar-status-group-show-more-"]'),
    ).not.toBeNull();
    act(() => {
      useSidebarViewStore.getState().setSearchQuery("alpha");
    });
    expect(container.querySelector('[data-testid^="sidebar-status-group-show-more-"]')).toBeNull();
  });

  it("displays WorkspacesSectionHeader expanded while searching and prevents header clicks from mutating persisted collapse state", async () => {
    act(() => {
      seedHostAndWorkspaces([
        makeWorkspace({
          id: "ws-pin",
          projectId: "prj-1",
          projectDisplayName: "Billing",
          projectRootPath: "/repo/billing",
          name: "Pinned invoice",
          pinnedAt: "2026-12-10T10:00:00.000Z",
          status: "done",
        }),
        makeWorkspace({
          id: "ws-unpinned",
          projectId: "prj-1",
          projectDisplayName: "Billing",
          projectRootPath: "/repo/billing",
          name: "Invoice cleanup",
          status: "done",
        }),
      ]);
    });

    const container = await mountDesktopSidebar();
    const projectRow = container.querySelector<HTMLElement>(
      '[data-testid^="sidebar-project-row-"]',
    );
    expect(projectRow).not.toBeNull();
    const projectViewKey = projectRow!
      .getAttribute("data-testid")!
      .replace("sidebar-project-row-", "");

    // Collapse Pinned, Workspaces, the project, and the done status group before searching.
    act(() => {
      useSidebarCollapsedSectionsStore.setState({
        collapsedPinned: true,
        collapsedWorkspaces: true,
        collapsedProjectKeys: new Set([projectViewKey]),
        collapsedWorkspaceGroupKeys: new Set(["done"]),
      });
    });

    const workspacesBtnBefore = findExpandedHeaderButton(
      container,
      "sidebar-workspaces-section-header",
    );
    expect(workspacesBtnBefore.getAttribute("aria-expanded")).toBe("false");

    // Start searching: Workspaces and Pinned headers both display expanded over matching rows.
    act(() => {
      useSidebarViewStore.getState().setSearchQuery("invoice");
    });
    const workspacesBtnSearching = findExpandedHeaderButton(
      container,
      "sidebar-workspaces-section-header",
    );
    const pinnedBtnSearching = findExpandedHeaderButton(container, "sidebar-pinned-section-header");
    expect(workspacesBtnSearching.getAttribute("aria-expanded")).toBe("true");
    expect(pinnedBtnSearching.getAttribute("aria-expanded")).toBe("true");
    expect(
      container.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_ID}:ws-unpinned"]`),
    ).not.toBeNull();

    // Clicking Pinned, Workspaces, and project headers while searching does NOT mutate persisted state.
    act(() => {
      pinnedBtnSearching.click();
      workspacesBtnSearching.click();
      container
        .querySelector<HTMLElement>(`[data-testid="sidebar-project-row-${projectViewKey}"]`)
        ?.click();
    });
    expect(useSidebarCollapsedSectionsStore.getState().collapsedPinned).toBe(true);
    expect(useSidebarCollapsedSectionsStore.getState().collapsedWorkspaces).toBe(true);
    expect(
      useSidebarCollapsedSectionsStore.getState().collapsedProjectKeys.has(projectViewKey),
    ).toBe(true);

    // Same in status mode: clicking the status group header while searching leaves persisted collapse untouched.
    act(() => {
      useSidebarViewStore.getState().setGroupMode("status");
    });
    const statusGroupBtn = findExpandedHeaderButton(container, "sidebar-status-group-done");
    expect(statusGroupBtn.getAttribute("aria-expanded")).toBe("true");
    act(() => {
      statusGroupBtn.click();
    });
    expect(
      useSidebarCollapsedSectionsStore.getState().collapsedWorkspaceGroupKeys.has("done"),
    ).toBe(true);

    // Clearing the search query faithfully restores the collapsed headers.
    act(() => {
      useSidebarViewStore.getState().clearSearchQuery();
    });
    expect(
      findExpandedHeaderButton(container, "sidebar-workspaces-section-header").getAttribute(
        "aria-expanded",
      ),
    ).toBe("false");
    expect(
      findExpandedHeaderButton(container, "sidebar-pinned-section-header").getAttribute(
        "aria-expanded",
      ),
    ).toBe("false");
  });
  it("opens the first matching workspace on Enter when no agent matched", async () => {
    const workspaces = [
      makeWorkspace({
        id: "ws-1",
        projectId: "prj-1",
        projectDisplayName: "Billing",
        projectRootPath: "/repo/billing",
        name: "Payments refactor",
      }),
      makeWorkspace({
        id: "ws-2",
        projectId: "prj-2",
        projectDisplayName: "Growth",
        projectRootPath: "/repo/growth",
        name: "Onboarding flow",
      }),
    ];
    act(() => {
      seedHostAndWorkspaces(workspaces);
    });

    const container = await mountDesktopSidebar();
    const input = container.querySelector<HTMLInputElement>(
      '[data-testid="sidebar-agent-filter-input"]',
    );
    expect(input).not.toBeNull();
    await userEvent.click(input!);
    await userEvent.type(input!, "onboarding");
    await expect
      .poll(() =>
        container.querySelector(`[data-testid="sidebar-workspace-row-${SERVER_ID}:ws-1"]`),
      )
      .toBeNull();
    expect(container.querySelector('[data-testid="sidebar-workspace-matched-agent"]')).toBeNull();

    await userEvent.keyboard("{Enter}");

    await expect
      .poll(() => getLastWorkspaceSelection())
      .toEqual({ serverId: SERVER_ID, workspaceId: "ws-2" });
    expect(navigateToAgentMock).not.toHaveBeenCalled();
  });

  it("keeps the filter bar pinned and the first workspace row visible on a short desktop window", async () => {
    const workspaces = [1, 2, 3, 4].map((n) =>
      makeWorkspace({
        id: `ws-${n}`,
        projectId: "prj-1",
        projectDisplayName: "Billing",
        projectRootPath: "/repo/billing",
        name: `Workspace ${n}`,
      }),
    );
    act(() => {
      seedHostAndWorkspaces(workspaces);
    });

    fakeNavRows.count = 12;
    const container = await mountDesktopSidebar(480);

    const nav = container.querySelector<HTMLElement>('[data-testid="sidebar-nav-scroll"]');
    expect(nav).not.toBeNull();
    // Twelve 40px rows would take the usual half-height cap (240px); the short window holds the
    // block to the room left after the other sidebar chrome instead (480 - 276).
    await expect.poll(() => nav!.getBoundingClientRect().height).toBeLessThanOrEqual(204 + 1);
    expect(nav!.getBoundingClientRect().height).toBeGreaterThan(48);

    const filter = container.querySelector<HTMLElement>('[data-testid="sidebar-agent-filter"]');
    expect(filter).not.toBeNull();

    const list = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-project-workspace-list-scroll"]',
    );
    expect(list).not.toBeNull();
    const row = container.querySelector<HTMLElement>('[data-testid^="sidebar-workspace-row-"]');
    expect(row).not.toBeNull();
    const listRect = list!.getBoundingClientRect();
    const rowRect = row!.getBoundingClientRect();
    expect(rowRect.top).toBeGreaterThanOrEqual(listRect.top);
    expect(rowRect.bottom).toBeLessThanOrEqual(listRect.bottom);
    // The filter bar stays pinned above the list rather than scrolling with it.
    expect(filter!.getBoundingClientRect().bottom).toBeLessThanOrEqual(listRect.top + 1);
  });
});
