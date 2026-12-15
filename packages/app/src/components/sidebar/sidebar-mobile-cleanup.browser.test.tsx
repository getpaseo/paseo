import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PortalProvider } from "@gorhom/portal";
import { I18nextProvider } from "react-i18next";
import { View } from "react-native";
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
  await page.viewport(390, 844);
  ({ SidebarWorkspaceList } = await import("@/components/sidebar-workspace-list"));
});

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

const SERVER_ID = "srv-mobile-cleanup";
const PROJECT_ID = "prj-paseo";
const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };

function makeHost(): HostProfile {
  const now = "2026-12-10T00:00:00.000Z";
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

function makeWorkspaces(): WorkspaceDescriptor[] {
  return [
    {
      createdAt: null,
      lastUserMessageAt: null,
      id: "ws-main",
      projectId: PROJECT_ID,
      projectDisplayName: "paseo",
      projectRootPath: "/repo/paseo",
      workspaceDirectory: "/repo/paseo",
      projectKind: "git",
      workspaceKind: "local_checkout",
      name: "main",
      status: "done",
      statusEnteredAt: null,
      archivingAt: null,
      diffStat: null,
      scripts: [],
    },
    {
      createdAt: null,
      lastUserMessageAt: null,
      id: "ws-feature",
      projectId: PROJECT_ID,
      projectDisplayName: "paseo",
      projectRootPath: "/repo/paseo",
      workspaceDirectory: "/repo/paseo/feature",
      projectKind: "git",
      workspaceKind: "worktree",
      name: "feature",
      status: "done",
      statusEnteredAt: null,
      archivingAt: null,
      diffStat: null,
      scripts: [],
    },
  ];
}

function seedSidebarSession(): void {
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
    controller?.updateSnapshot({
      connectionStatus: "online",
      client: fakeClient,
    });
    useSessionStore.getState().initializeSession(SERVER_ID, fakeClient, 1);
    useSessionStore.getState().updateSessionServerInfo(SERVER_ID, {
      serverId: SERVER_ID,
      hostname: "localhost",
      version: "0.20.3",
      features: {
        workspaceMultiplicity: true,
        projectRemove: true,
      },
    });
    const workspaces = makeWorkspaces();
    seedRuntimeWorkspaces(SERVER_ID, new Map(workspaces.map((entry) => [entry.id, entry])));
    useSessionStore.getState().setHasHydratedWorkspaces(SERVER_ID, true);
    useSidebarOrderStore.setState({ projectOrder: [PROJECT_ID] });
    useSidebarViewStore.setState({
      groupMode: "project",
      hostFilters: [SERVER_ID],
      projectFilters: [],
    });
    useSidebarCollapsedSectionsStore.setState({
      collapsedPinned: false,
      collapsedWorkspaces: false,
      collapsedProjectKeys: new Set(),
    });
  });
}

function SidebarListHarness() {
  const model = useSidebarListModel();
  return (
    <SidebarWorkspaceList
      workspaceGroups={model.workspaceGroups}
      projectIconTargets={model.projectIconTargets}
      pinnedGroups={model.pinnedGroups}
      projects={model.projects}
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

const GESTURE_ROOT_STYLE = { flex: 1, height: "100%" as const };
const COMPACT_CONTAINER_STYLE = { width: 390, height: 700 };
const POINTER_CONTAINER_STYLE = { width: 320, height: 700 };

function SidebarChromeProviders({ compact, children }: { compact: boolean; children: ReactNode }) {
  return (
    <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
      <ViewportProvider>
        <CompactViewportContext.Provider value={compact}>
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

function Providers({
  compact,
  queryClient,
  children,
}: {
  compact: boolean;
  queryClient: QueryClient;
  children: ReactNode;
}) {
  return (
    <GestureHandlerRootView style={GESTURE_ROOT_STYLE}>
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <CoreActionsProvider>
            <ToastProvider>
              <SidebarChromeProviders compact={compact}>{children}</SidebarChromeProviders>
            </ToastProvider>
          </CoreActionsProvider>
        </I18nextProvider>
      </QueryClientProvider>
    </GestureHandlerRootView>
  );
}

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mounted: Mounted[] = [];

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
      showActivity: false,
    });
  });
});

async function mountSidebarList(compact: boolean): Promise<HTMLDivElement> {
  await page.viewport(compact ? 390 : 1280, compact ? 844 : 800);
  seedSidebarSession();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  container.style.width = compact ? "390px" : "320px";
  container.style.height = "700px";
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <Providers compact={compact} queryClient={queryClient}>
        <View style={compact ? COMPACT_CONTAINER_STYLE : POINTER_CONTAINER_STYLE}>
          <SidebarListHarness />
        </View>
      </Providers>,
    );
  });
  mounted.push({ root, container });
  await expect
    .poll(() => container.querySelector(`[data-testid="sidebar-project-row-${PROJECT_ID}"]`))
    .not.toBeNull();
  return container;
}

function centerX(rect: DOMRect): number {
  return rect.left + rect.width / 2;
}

it.each([false, true])(
  "keeps activity above projects and hides it after work finishes (compact=%s)",
  async (compact) => {
    const container = await mountSidebarList(compact);
    const find = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    const update = (status: WorkspaceDescriptor["status"]) => {
      const rows = makeWorkspaces();
      rows[1]!.status = status;
      rows[1]!.statusEnteredAt = new Date();
      act(() => {
        useSessionStore.getState().mergeWorkspaces(SERVER_ID, rows);
      });
    };
    update("running");
    expect(find("sidebar-activity")).toBeNull();
    await act(async () => {
      useSidebarViewStore.getState().toggleActivity();
    });
    await expect.poll(() => find("sidebar-activity-running")).not.toBeNull();
    expect(Boolean(find("sidebar-activity-dock"))).toBe(!compact);
    expect(find("sidebar-activity")?.textContent).toContain("feature");
    expect(find("sidebar-activity")?.textContent).not.toContain("main");
    expect(find("sidebar-project-row-" + PROJECT_ID)).not.toBeNull();
    const header = find("sidebar-activity-header")!;
    await act(async () => header.click());
    expect(find("sidebar-activity-running")).toBeNull();
    await act(async () => header.click());
    update("needs_input");
    await expect.poll(() => find("sidebar-activity-needs_input")).not.toBeNull();
    await act(async () => {
      useSidebarViewStore.getState().setGroupMode("status");
    });
    expect(find("sidebar-activity")).toBeNull();
    await act(async () => {
      useSidebarViewStore.getState().setGroupMode("project");
    });
    await expect.poll(() => find("sidebar-activity-needs_input")).not.toBeNull();
    update("done");
    await expect.poll(() => find("sidebar-activity")).toBeNull();
  },
);

describe("mobile sidebar project row cleanup", () => {
  it("removes phone project kebab, moves section and project chevrons inline, and aligns right-rail controls on x=368 with zero overlap", async () => {
    const container = await mountSidebarList(true);

    // 1. Touch-only ProjectKebabMenu is deleted.
    expect(
      container.querySelector(`[data-testid="sidebar-project-kebab-${PROJECT_ID}"]`),
    ).toBeNull();

    // 2. Workspaces header chevron is inline after title and visible without hover; Sliders moved out of Workspaces header on compact.
    const workspacesTitle = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-workspaces-section-header-title"]',
    );
    const workspacesChevron = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-workspaces-section-header-chevron"]',
    );
    const sliders = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-display-preferences-menu"]',
    );
    expect(workspacesTitle).not.toBeNull();
    expect(workspacesChevron).not.toBeNull();
    expect(sliders).toBeNull();

    const workspacesTitleRect = workspacesTitle!.getBoundingClientRect();
    const workspacesChevronRect = workspacesChevron!.getBoundingClientRect();
    expect(workspacesChevronRect.left).toBeGreaterThanOrEqual(workspacesTitleRect.right);

    // 3. Project header chevron is inline after project name (not on right edge).
    const projectRow = container.querySelector<HTMLElement>(
      `[data-testid="sidebar-project-row-${PROJECT_ID}"]`,
    )!;
    const projectChevron = projectRow.querySelector<HTMLElement>(
      `[data-testid="sidebar-project-chevron-${PROJECT_ID}"]`,
    );
    const newWorktreeButton = projectRow.querySelector<HTMLElement>(
      `[data-testid="sidebar-project-new-worktree-${PROJECT_ID}"]`,
    );
    expect(projectChevron).not.toBeNull();
    expect(newWorktreeButton).not.toBeNull();
    // Trailing SidebarGroupChevron is not rendered on touch project headers.
    expect(projectRow.querySelector('[data-testid="sidebar-group-chevron"]')).toBeNull();

    const plusRect = newWorktreeButton!.getBoundingClientRect();
    const projectChevronRect = projectChevron!.getBoundingClientRect();
    expect(projectChevronRect.right).toBeLessThan(plusRect.left);
    expect(plusRect.width).toBeCloseTo(44, 0);
    expect(plusRect.height).toBeCloseTo(44, 0);
    expect(centerX(plusRect)).toBeCloseTo(368, 1);

    // 4. Workspace row kebab visual box is 32x32 centered at x=368.
    const workspaceKebab1 = container.querySelector<HTMLElement>(
      `[data-testid="sidebar-workspace-kebab-${SERVER_ID}:ws-main"]`,
    );
    const workspaceKebab2 = container.querySelector<HTMLElement>(
      `[data-testid="sidebar-workspace-kebab-${SERVER_ID}:ws-feature"]`,
    );
    expect(workspaceKebab1).not.toBeNull();
    expect(workspaceKebab2).not.toBeNull();
    const kebab1Rect = workspaceKebab1!.getBoundingClientRect();
    const kebab2Rect = workspaceKebab2!.getBoundingClientRect();
    expect(kebab1Rect.width).toBeCloseTo(32, 0);
    expect(kebab1Rect.height).toBeCloseTo(32, 0);
    expect(centerX(kebab1Rect)).toBeCloseTo(368, 1);
    expect(centerX(kebab2Rect)).toBeCloseTo(368, 1);

    // 5. Zero vertical overlap between + (44x44) and workspace kebabs (with top:4, bottom:8 hitSlop).
    const [firstKebabRect, secondKebabRect] = [kebab1Rect, kebab2Rect].sort(
      (a, b) => a.top - b.top,
    );
    const firstKebabHitTop = firstKebabRect!.top - 4;
    const firstKebabHitBottom = firstKebabRect!.bottom + 8;
    const secondKebabHitTop = secondKebabRect!.top - 4;
    expect(plusRect.bottom).toBeLessThanOrEqual(firstKebabHitTop + 0.5);
    expect(firstKebabHitBottom).toBeLessThanOrEqual(secondKebabHitTop + 0.5);
  });

  it("keeps trailing chevron and display preferences menu on desktop/pointer headers", async () => {
    const container = await mountSidebarList(false);

    expect(
      container.querySelector('[data-testid="sidebar-display-preferences-menu"]'),
    ).not.toBeNull();
    const projectRow = container.querySelector<HTMLElement>(
      `[data-testid="sidebar-project-row-${PROJECT_ID}"]`,
    )!;
    expect(projectRow.querySelector('[data-testid="sidebar-group-chevron"]')).not.toBeNull();
    expect(
      projectRow.querySelector(`[data-testid="sidebar-project-chevron-${PROJECT_ID}"]`),
    ).toBeNull();
  });
});
