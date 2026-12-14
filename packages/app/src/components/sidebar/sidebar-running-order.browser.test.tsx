import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PortalProvider } from "@gorhom/portal";
import { I18nextProvider } from "react-i18next";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { CoreActionsProvider } from "@/core-actions";
import { SidebarModelProvider, useSidebarListModel } from "@/components/sidebar/sidebar-model";
import { ToastProvider } from "@/contexts/toast-context";
import { defaultHostAppearance } from "@/hosts/appearance";
import { i18n } from "@/i18n/i18next";
import { getHostRuntimeStore, type HostRuntimeController } from "@/runtime/host-runtime";
import { CompactViewportContext } from "@/shell-layout/viewport-context";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { useSidebarOrderStore } from "@/stores/sidebar-order-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { seedRuntimeWorkspaces } from "@/test/seed-session";
import type { HostProfile } from "@/types/host-connection";
import { WindowChromeProvider } from "@/utils/desktop-window";

let SidebarWorkspaceList: typeof import("@/components/sidebar-workspace-list").SidebarWorkspaceList;

beforeAll(async () => {
  await page.viewport(1280, 800);
  ({ SidebarWorkspaceList } = await import("@/components/sidebar-workspace-list"));
});

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

const SERVER_ID = "srv-running-order";
const PROJECT_ID = "prj-work";
const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };
const GESTURE_ROOT_STYLE = { flex: 1, height: "100%" as const };

function makeHost(): HostProfile {
  const now = "2026-12-14T12:00:00.000Z";
  return {
    serverId: SERVER_ID,
    label: "Local",
    appearance: defaultHostAppearance(),
    lifecycle: {},
    connections: [],
    preferredConnectionId: null,
    createdAt: now,
    updatedAt: now,
  };
}

function makeWorkspace(
  index: number,
  overrides: Partial<WorkspaceDescriptor> = {},
): WorkspaceDescriptor {
  const id = `ws-${index}`;
  const createdHour = String(20 - index).padStart(2, "0");
  return {
    id,
    projectId: PROJECT_ID,
    projectDisplayName: "Work",
    projectRootPath: "/repo/work",
    workspaceDirectory: `/repo/work/${id}`,
    projectKind: "git",
    workspaceKind: "worktree",
    name: `Task ${index}`,
    status: "done",
    statusEnteredAt: new Date(`2026-12-14T${createdHour}:00:00.000Z`),
    createdAt: new Date(`2026-12-14T${createdHour}:00:00.000Z`),
    lastUserMessageAt: new Date(`2026-12-14T${createdHour}:00:00.000Z`),
    archivingAt: null,
    diffStat: null,
    scripts: [],
    ...overrides,
  };
}

function makeTenWorkspaces(): WorkspaceDescriptor[] {
  return Array.from({ length: 10 }, (_, idx) => makeWorkspace(idx + 1));
}

function seedSession(workspaces: WorkspaceDescriptor[]): void {
  const fakeClient = {
    getLastServerInfoMessage: () => null,
    isConnected: true,
    on: () => () => {},
    subscribeRawMessages: () => () => {},
    observeEvents: () => ({ subscribe: () => () => {}, release: async () => {} }),
    listLabels: async () => ({ labels: [] }),
    listProjects: async () => ({ projects: [] }),
    listWorkspaces: async () => ({ workspaces: [] }),
  } as unknown as DaemonClient;
  const runtime = getHostRuntimeStore() as unknown as {
    setHostsAndSync: (hosts: HostProfile[]) => void;
    controllers: Map<string, HostRuntimeController>;
  };
  act(() => {
    runtime.setHostsAndSync([makeHost()]);
    const controller = runtime.controllers.get(SERVER_ID) as unknown as {
      updateSnapshot: (patch: Record<string, unknown>) => void;
    };
    controller?.updateSnapshot({ connectionStatus: "online", client: fakeClient });
    useSessionStore.getState().initializeSession(SERVER_ID, fakeClient, 1);
    useSessionStore.getState().updateSessionServerInfo(SERVER_ID, {
      serverId: SERVER_ID,
      hostname: "localhost",
      version: "0.21.3",
      features: {
        workspaceMultiplicity: true,
        workspaceSortTimes: true,
        projectRemove: true,
      },
    });
    seedRuntimeWorkspaces(SERVER_ID, new Map(workspaces.map((entry) => [entry.id, entry])));
    useSessionStore.getState().setHasHydratedWorkspaces(SERVER_ID, true);
    useSidebarOrderStore.setState({ projectOrder: [PROJECT_ID] });
    useSidebarViewStore.setState({
      groupMode: "project",
      workspaceSort: "created",
      hostFilters: [SERVER_ID],
      projectFilters: [],
    });
    useSidebarCollapsedSectionsStore.setState({
      collapsedPinned: false,
      collapsedWorkspaces: false,
      collapsedProjectKeys: new Set(),
      collapsedWorkspaceGroupKeys: new Set(),
    });
  });
}

let latestShortcutIndex: Map<string, number> = new Map();

function SidebarHarness() {
  const model = useSidebarListModel();
  latestShortcutIndex = model.shortcutModel.shortcutIndexByWorkspaceKey;
  return (
    <SidebarWorkspaceList
      workspaceGroups={model.workspaceGroups}
      projectIconTargets={model.projectIconTargets}
      pinnedGroups={model.pinnedGroups}
      projects={model.projects}
      unownedWorkspaces={model.unownedWorkspaces}
      hasProjectsBeforeFilter={model.hasProjectsBeforeFilter}
      hasActiveProjectFilter={model.resolvedProjectFilters.length > 0}
      entriesStore={model.entriesStore}
      workspaceEntriesByKey={model.workspaceEntriesByKey}
      collapsedProjectKeys={model.collapsedProjectKeys}
      onToggleProjectCollapsed={model.toggleProjectCollapsed}
      shortcutIndexByWorkspaceKey={model.shortcutModel.shortcutIndexByWorkspaceKey}
      groupMode={model.groupMode}
    />
  );
}

function SidebarChromeProviders({ children }: { children: ReactNode }) {
  return (
    <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
      <ViewportProvider>
        <CompactViewportContext.Provider value={false}>
          <WindowChromeProvider>
            <PortalProvider>
              <SidebarModelProvider active keyboardNavigationActive={false}>
                {children}
              </SidebarModelProvider>
            </PortalProvider>
          </WindowChromeProvider>
        </CompactViewportContext.Provider>
      </ViewportProvider>
    </SafeAreaInsetsContext.Provider>
  );
}

function Providers({ queryClient, children }: { queryClient: QueryClient; children: ReactNode }) {
  return (
    <GestureHandlerRootView style={GESTURE_ROOT_STYLE}>
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <CoreActionsProvider>
            <ToastProvider>
              <SidebarChromeProviders>{children}</SidebarChromeProviders>
            </ToastProvider>
          </CoreActionsProvider>
        </I18nextProvider>
      </QueryClientProvider>
    </GestureHandlerRootView>
  );
}

const mounted: Array<{ root: Root; container: HTMLDivElement }> = [];

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  act(() => {
    const runtime = getHostRuntimeStore() as unknown as {
      setHostsAndSync: (hosts: HostProfile[]) => void;
    };
    runtime.setHostsAndSync([]);
    useSessionStore.getState().clearSession(SERVER_ID);
    useSidebarOrderStore.setState({ projectOrder: [] });
    useSidebarViewStore.setState({
      hostFilters: [],
      projectFilters: [],
      groupMode: "project",
      workspaceSort: "created",
    });
  });
});

function visibleRowIds(container: HTMLElement): string[] {
  const prefix = `sidebar-workspace-row-${SERVER_ID}:`;
  return Array.from(container.querySelectorAll(`[data-testid^="${prefix}"]`)).map((el) =>
    (el.getAttribute("data-testid") ?? "").slice(prefix.length),
  );
}

async function mountSidebar(workspaces: WorkspaceDescriptor[]): Promise<HTMLDivElement> {
  seedSession(workspaces);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  container.style.width = "320px";
  container.style.height = "720px";
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  await act(async () => {
    root.render(
      <Providers queryClient={queryClient}>
        <SidebarHarness />
      </Providers>,
    );
  });
  await vi.waitFor(() => {
    expect(
      container.querySelector(`[data-testid="sidebar-project-row-${PROJECT_ID}"]`),
    ).not.toBeNull();
  });
  return container;
}

describe("sidebar running workspace top pinning", () => {
  it("floats older running workspaces out of Show more to the top, newest started first", async () => {
    const initial = makeTenWorkspaces();
    const container = await mountSidebar(initial);

    // Initially ws-8, ws-9, ws-10 are collapsed behind "Show 3 more".
    expect(visibleRowIds(container)).toEqual([
      "ws-1",
      "ws-2",
      "ws-3",
      "ws-4",
      "ws-5",
      "ws-6",
      "ws-7",
    ]);

    // ws-9 (previously collapsed) starts running 1 hour ago -> floats to row 0.
    const oneHourAgo = new Date("2026-12-14T21:00:00.000Z");
    const thirtyMinsAgo = new Date("2026-12-14T21:30:00.000Z");
    await act(async () => {
      useSessionStore
        .getState()
        .mergeWorkspaces(SERVER_ID, [
          makeWorkspace(9, { status: "running", statusEnteredAt: oneHourAgo }),
        ]);
    });
    expect(visibleRowIds(container)).toEqual([
      "ws-9",
      "ws-1",
      "ws-2",
      "ws-3",
      "ws-4",
      "ws-5",
      "ws-6",
    ]);
    expect(latestShortcutIndex.get(`${SERVER_ID}:ws-9`)).toBe(1);
    expect(latestShortcutIndex.get(`${SERVER_ID}:ws-1`)).toBe(2);

    // ws-10 starts running 30 minutes ago -> floats ABOVE ws-9 (1 hour ago).
    await act(async () => {
      useSessionStore
        .getState()
        .mergeWorkspaces(SERVER_ID, [
          makeWorkspace(10, { status: "running", statusEnteredAt: thirtyMinsAgo }),
        ]);
    });
    expect(visibleRowIds(container)).toEqual([
      "ws-10",
      "ws-9",
      "ws-1",
      "ws-2",
      "ws-3",
      "ws-4",
      "ws-5",
    ]);
    expect(latestShortcutIndex.get(`${SERVER_ID}:ws-10`)).toBe(1);
    expect(latestShortcutIndex.get(`${SERVER_ID}:ws-9`)).toBe(2);
    expect(latestShortcutIndex.get(`${SERVER_ID}:ws-1`)).toBe(3);

    // Once ws-10 finishes, it returns to its normal chronological slot and ws-9 stays #1.
    await act(async () => {
      useSessionStore.getState().mergeWorkspaces(SERVER_ID, [
        makeWorkspace(10, {
          status: "done",
          statusEnteredAt: new Date("2026-12-14T21:45:00.000Z"),
        }),
      ]);
    });
    expect(visibleRowIds(container)).toEqual([
      "ws-9",
      "ws-1",
      "ws-2",
      "ws-3",
      "ws-4",
      "ws-5",
      "ws-6",
    ]);
    expect(latestShortcutIndex.get(`${SERVER_ID}:ws-9`)).toBe(1);
  });

  it("floats running workspaces to the top in manual sort too", async () => {
    const oneHourAgo = new Date("2026-12-14T21:00:00.000Z");
    const thirtyMinsAgo = new Date("2026-12-14T21:30:00.000Z");
    const workspaces = [
      makeWorkspace(1),
      makeWorkspace(2, { status: "running", statusEnteredAt: oneHourAgo }),
      makeWorkspace(3),
      makeWorkspace(4, { status: "running", statusEnteredAt: thirtyMinsAgo }),
    ];
    const container = await mountSidebar(workspaces);
    await act(async () => {
      useSidebarViewStore.getState().setWorkspaceSort("manual");
    });

    expect(visibleRowIds(container)).toEqual(["ws-4", "ws-2", "ws-1", "ws-3"]);
  });
});
