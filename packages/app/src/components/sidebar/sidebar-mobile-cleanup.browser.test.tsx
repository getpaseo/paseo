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

function makeHost(serverId: string, label: string): HostProfile {
  const now = "2026-12-10T00:00:00.000Z";
  return {
    serverId,
    label,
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

function makeUnownedWorkspace(id: string, name: string): WorkspaceDescriptor {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id,
    projectId: null,
    projectDisplayName: null,
    projectRootPath: null,
    workspaceDirectory: `/managed/${id}`,
    projectKind: null,
    workspaceKind: "local_checkout",
    name,
    status: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
  };
}

interface SidebarHostFixture {
  serverId: string;
  label: string;
  workspaces: WorkspaceDescriptor[];
  supportsNoProject?: boolean;
}

const DEFAULT_HOSTS: SidebarHostFixture[] = [
  { serverId: SERVER_ID, label: "Local", workspaces: makeWorkspaces() },
];

let seededServerIds: string[] = [];

function seedSidebarSession(hosts: SidebarHostFixture[] = DEFAULT_HOSTS): void {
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
  seededServerIds = hosts.map((host) => host.serverId);
  act(() => {
    runtime.setHostsAndSync(hosts.map((host) => makeHost(host.serverId, host.label)));
    for (const host of hosts) {
      const controller = runtime.controllers.get(host.serverId) as unknown as {
        updateSnapshot: (patch: Record<string, unknown>) => void;
      };
      controller?.updateSnapshot({
        connectionStatus: "online",
        client: fakeClient,
      });
      useSessionStore.getState().initializeSession(host.serverId, fakeClient, 1);
      useSessionStore.getState().updateSessionServerInfo(host.serverId, {
        serverId: host.serverId,
        hostname: "localhost",
        version: "0.20.3",
        features: {
          workspaceMultiplicity: true,
          projectRemove: true,
          ...(host.supportsNoProject ? { projectlessWorkspaces: true } : {}),
        },
      });
      seedRuntimeWorkspaces(
        host.serverId,
        new Map(host.workspaces.map((entry) => [entry.id, entry])),
      );
      useSessionStore.getState().setHasHydratedWorkspaces(host.serverId, true);
    }
    useSidebarOrderStore.setState({ projectOrder: [PROJECT_ID] });
    useSidebarViewStore.setState({
      groupMode: "project",
      hostFilters: seededServerIds,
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

function SidebarListHarness({ active, selected }: { active: boolean; selected: string | null }) {
  const model = useSidebarListModel();
  const activeWorkspaceSelection = React.useMemo(
    () => (selected ? { serverId: SERVER_ID, workspaceId: selected } : null),
    [selected],
  );
  return (
    <SidebarWorkspaceList
      active={active}
      activeWorkspaceSelection={activeWorkspaceSelection}
      selectionEnabled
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
    for (const serverId of seededServerIds) useSessionStore.getState().clearSession(serverId);
    useSidebarOrderStore.setState({ projectOrder: [] });
    useSidebarViewStore.setState({ hostFilters: [], projectFilters: [], groupMode: "project" });
  });
});

async function renderSidebarList(
  compact: boolean,
  hosts: SidebarHostFixture[] = DEFAULT_HOSTS,
  readyTestId = `sidebar-project-row-${PROJECT_ID}`,
) {
  await page.viewport(compact ? 390 : 1280, compact ? 844 : 800);
  seedSidebarSession(hosts);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  container.style.width = compact ? "390px" : "320px";
  container.style.height = "700px";
  document.body.appendChild(container);
  const root = createRoot(container);
  async function present(active: boolean, selected: string | null) {
    await act(async () => {
      root.render(
        <Providers compact={compact} queryClient={queryClient}>
          <View style={compact ? COMPACT_CONTAINER_STYLE : POINTER_CONTAINER_STYLE}>
            <SidebarListHarness active={active} selected={selected} />
          </View>
        </Providers>,
      );
    });
  }
  await present(true, null);
  mounted.push({ root, container });
  await expect.poll(() => container.querySelector(`[data-testid="${readyTestId}"]`)).not.toBeNull();
  return { container, present };
}

async function mountSidebarList(...args: Parameters<typeof renderSidebarList>) {
  return (await renderSidebarList(...args)).container;
}

function centerX(rect: DOMRect): number {
  return rect.left + rect.width / 2;
}

describe("retained mobile workspace list", () => {
  it.each([
    { groupMode: "project", pinned: false },
    { groupMode: "status", pinned: false },
    { groupMode: "none", pinned: false },
    { groupMode: "status", pinned: true },
  ] as const)(
    "catches up selection and the collapsed peek on reopen ($groupMode, pinned=$pinned)",
    async ({ groupMode, pinned }) => {
      const workspaces = makeWorkspaces();
      if (pinned) {
        for (const workspace of workspaces) {
          workspace.pinnedAt = "2026-03-05T00:00:00.000Z";
        }
      }
      const { container, present } = await renderSidebarList(true, [
        { serverId: SERVER_ID, label: "Local", workspaces },
      ]);
      await act(async () => {
        useSidebarViewStore.setState({ groupMode });
      });
      const row = (id: string) => byTestId(container, `sidebar-workspace-row-${SERVER_ID}:${id}`);
      await present(true, "ws-main");
      const main = row("ws-main");
      expect(main?.getAttribute("aria-selected")).toBe("true");
      await present(false, "ws-feature");
      expect(row("ws-main")).toBe(main);
      expect(main?.getAttribute("aria-selected")).toBe("true");
      await present(true, "ws-feature");
      expect(row("ws-main")?.getAttribute("aria-selected")).toBe("false");
      expect(row("ws-feature")?.getAttribute("aria-selected")).toBe("true");

      await act(async () => {
        useSidebarCollapsedSectionsStore.setState(
          pinned ? { collapsedPinned: true } : { collapsedWorkspaces: true },
        );
      });
      expect(row("ws-main")).toBeNull();
      expect(row("ws-feature")?.getAttribute("aria-selected")).toBe("true");
      await present(false, "ws-main");
      await present(true, "ws-main");
      expect(row("ws-feature")).toBeNull();
      expect(row("ws-main")?.getAttribute("aria-selected")).toBe("true");
    },
  );
});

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

const DEVBOX_ID = "srv-devbox";

function hostsWithScratchWorkspaces(): SidebarHostFixture[] {
  return [
    {
      serverId: SERVER_ID,
      label: "Laptop",
      workspaces: [...makeWorkspaces(), makeUnownedWorkspace("scratch-a", "Scratch A")],
    },
    {
      serverId: DEVBOX_ID,
      label: "Devbox",
      workspaces: [makeUnownedWorkspace("scratch-b", "Scratch B")],
    },
  ];
}

function byTestId(container: HTMLElement, testId: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
}

function noProjectRows(container: HTMLElement): string[] {
  const group = byTestId(container, "sidebar-no-project-group");
  if (!group) return [];
  return [...group.querySelectorAll<HTMLElement>('[data-testid^="sidebar-workspace-row-"]')].map(
    (row) => row.dataset.testid ?? "",
  );
}

describe("No project group", () => {
  it("holds the workspaces with no project from every host, with their host, above the projects", async () => {
    const container = await mountSidebarList(
      false,
      hostsWithScratchWorkspaces(),
      "sidebar-no-project-group",
    );

    const group = byTestId(container, "sidebar-no-project-group")!;
    const header = byTestId(container, "sidebar-no-project-group-header")!;
    expect(header.textContent).toBe("No project");
    expect(header.getAttribute("aria-expanded")).toBe("true");
    expect(noProjectRows(container).sort()).toEqual([
      `sidebar-workspace-row-${DEVBOX_ID}:scratch-b`,
      `sidebar-workspace-row-${SERVER_ID}:scratch-a`,
    ]);
    expect(group.textContent).toContain("Laptop");
    expect(group.textContent).toContain("Devbox");
    // Not a project: no menu. No host here can start a workspace with no project, so no '+'.
    expect(group.querySelector('[data-testid^="sidebar-project-new-worktree-"]')).toBeNull();
    expect(byTestId(container, "sidebar-no-project-new-workspace")).toBeNull();
    expect(group.querySelector('[data-testid^="sidebar-project-kebab-"]')).toBeNull();

    const projectRow = byTestId(container, `sidebar-project-row-${PROJECT_ID}`)!;
    expect(group.contains(projectRow)).toBe(false);
    expect(group.compareDocumentPosition(projectRow) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(
      0,
    );
  });

  it("offers a new workspace with no project when a host in the group can start one", async () => {
    const [laptop, devbox] = hostsWithScratchWorkspaces();
    const container = await mountSidebarList(
      true,
      [laptop!, { ...devbox!, supportsNoProject: true }],
      "sidebar-no-project-new-workspace",
    );

    const button = byTestId(container, "sidebar-no-project-new-workspace")!;
    expect(button.getAttribute("aria-label")).toBe("Create a new workspace with no project");
    expect(byTestId(container, "sidebar-no-project-group")!.contains(button)).toBe(true);
  });

  it("folds under its own collapse key", async () => {
    const container = await mountSidebarList(
      false,
      hostsWithScratchWorkspaces(),
      "sidebar-no-project-group",
    );

    act(() => byTestId(container, "sidebar-no-project-group-header")!.click());

    await expect
      .poll(() =>
        byTestId(container, "sidebar-no-project-group-header")?.getAttribute("aria-expanded"),
      )
      .toBe("false");
    expect(noProjectRows(container)).toEqual([]);
    expect(
      useSidebarCollapsedSectionsStore.getState().collapsedWorkspaceGroupKeys.has("no-project"),
    ).toBe(true);
    // The project keeps its rows.
    expect(byTestId(container, `sidebar-workspace-row-${SERVER_ID}:ws-main`)).not.toBeNull();
  });

  it("replaces the empty state when the hosts have no project", async () => {
    const container = await mountSidebarList(
      false,
      [
        {
          serverId: SERVER_ID,
          label: "Laptop",
          workspaces: [makeUnownedWorkspace("scratch-a", "Scratch A")],
        },
      ],
      "sidebar-no-project-group",
    );

    expect(noProjectRows(container)).toEqual([`sidebar-workspace-row-${SERVER_ID}:scratch-a`]);
    expect(byTestId(container, "sidebar-project-empty-state")).toBeNull();
  });

  it("shows the empty state when there is no project and no workspace", async () => {
    const container = await mountSidebarList(
      false,
      [{ serverId: SERVER_ID, label: "Laptop", workspaces: [] }],
      "sidebar-project-empty-state",
    );

    expect(byTestId(container, "sidebar-no-project-group")).toBeNull();
  });

  // One mount: a fresh mount after the view store changed under a mounted sidebar renders nothing
  // in this harness, whatever the workspaces.
  it("hides under a project filter and lists them as plain rows when grouped by status or by nothing", async () => {
    const container = await mountSidebarList(
      false,
      hostsWithScratchWorkspaces(),
      "sidebar-no-project-group",
    );

    act(() => useSidebarViewStore.setState({ projectFilters: [PROJECT_ID] }));
    await expect.poll(() => byTestId(container, "sidebar-no-project-group")).toBeNull();
    expect(byTestId(container, `sidebar-workspace-row-${SERVER_ID}:scratch-a`)).toBeNull();
    expect(byTestId(container, `sidebar-workspace-row-${SERVER_ID}:ws-main`)).not.toBeNull();
    act(() => useSidebarViewStore.setState({ projectFilters: [] }));
    await expect.poll(() => byTestId(container, "sidebar-no-project-group")).not.toBeNull();

    for (const groupMode of ["status", "none"] as const) {
      act(() => useSidebarViewStore.setState({ groupMode }));

      await expect.poll(() => byTestId(container, "sidebar-no-project-group")).toBeNull();
      expect(byTestId(container, `sidebar-workspace-row-${SERVER_ID}:scratch-a`)).not.toBeNull();
      expect(byTestId(container, `sidebar-workspace-row-${DEVBOX_ID}:scratch-b`)).not.toBeNull();
      expect(container.textContent).not.toContain("No project");
    }
  });
});
