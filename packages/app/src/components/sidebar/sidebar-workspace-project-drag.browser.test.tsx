import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PortalProvider } from "@gorhom/portal";
import { I18nextProvider } from "react-i18next";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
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

const SERVER_ID = "srv-move-test";
const SCRATCH_PROJECT_ID = "prj-scratch";
const WORK_PROJECT_ID = "prj-work";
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

function makeWorkspace(input: {
  id: string;
  projectId: string;
  projectDisplayName: string;
  name: string;
}): WorkspaceDescriptor {
  return {
    id: input.id,
    projectId: input.projectId,
    projectDisplayName: input.projectDisplayName,
    projectRootPath: `/repo/${input.projectId}`,
    workspaceDirectory: `/repo/${input.projectId}/${input.id}`,
    projectKind: "non_git",
    workspaceKind: "directory",
    name: input.name,
    status: "done",
    statusEnteredAt: new Date("2026-12-14T12:00:00.000Z"),
    createdAt: new Date("2026-12-14T12:00:00.000Z"),
    lastUserMessageAt: new Date("2026-12-14T12:00:00.000Z"),
    archivingAt: null,
    diffStat: null,
    scripts: [],
  };
}

interface SeedOptions {
  supportsMove?: boolean;
  supportsProjectless?: boolean;
  collapsedWork?: boolean;
}

function seedSession(options: SeedOptions = {}) {
  const { supportsMove = true, supportsProjectless = true, collapsedWork = false } = options;
  const workspaces = [
    makeWorkspace({
      id: "ws-chat-1",
      projectId: SCRATCH_PROJECT_ID,
      projectDisplayName: "chat-scratch",
      name: "ChecklistLeo Bug Fix",
    }),
    makeWorkspace({
      id: "ws-chat-2",
      projectId: SCRATCH_PROJECT_ID,
      projectDisplayName: "chat-scratch",
      name: "Weekend Notes",
    }),
    makeWorkspace({
      id: "ws-work-1",
      projectId: WORK_PROJECT_ID,
      projectDisplayName: "Work",
      name: "Weekly Newsletter",
    }),
  ];

  const setWorkspaceProject = vi.fn(async (workspaceId: string, projectId: string | null) => {
    const existing = useSessionStore.getState().sessions[SERVER_ID]?.workspaces.get(workspaceId);
    if (existing) {
      const targetProject =
        projectId === null
          ? null
          : (useSessionStore.getState().sessions[SERVER_ID]?.projects.get(projectId) ?? null);
      useSessionStore.getState().mergeWorkspaces(SERVER_ID, [
        {
          ...existing,
          projectId,
          projectDisplayName: targetProject?.projectDisplayName ?? null,
          projectRootPath: targetProject?.projectRootPath ?? null,
          projectKind: targetProject?.projectKind ?? null,
        },
      ]);
    }
    return { projectId };
  });

  const fakeClient = {
    getLastServerInfoMessage: () => null,
    isConnected: true,
    on: () => () => {},
    subscribeRawMessages: () => () => {},
    observeEvents: () => ({ subscribe: () => () => {}, release: async () => {} }),
    listLabels: async () => ({ labels: [] }),
    listProjects: async () => ({ projects: [] }),
    listWorkspaces: async () => ({ workspaces: [] }),
    setWorkspaceProject,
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
      version: "0.22.0",
      features: {
        workspaceMultiplicity: true,
        workspaceSortTimes: true,
        projectRemove: true,
        ...(supportsMove ? { workspaceProjectMove: true } : {}),
        ...(supportsProjectless ? { projectlessWorkspaces: true } : {}),
      },
    });
    seedRuntimeWorkspaces(SERVER_ID, new Map(workspaces.map((entry) => [entry.id, entry])));
    useSessionStore.getState().setHasHydratedWorkspaces(SERVER_ID, true);
    useSidebarOrderStore.setState({ projectOrder: [SCRATCH_PROJECT_ID, WORK_PROJECT_ID] });
    useSidebarViewStore.setState({
      groupMode: "project",
      workspaceSort: "created",
      hostFilters: [SERVER_ID],
      projectFilters: [],
    });
    useSidebarCollapsedSectionsStore.setState({
      collapsedPinned: false,
      collapsedWorkspaces: false,
      collapsedProjectKeys: collapsedWork ? new Set([WORK_PROJECT_ID]) : new Set(),
      collapsedWorkspaceGroupKeys: new Set(),
    });
  });

  return { setWorkspaceProject };
}

function SidebarHarness() {
  const model = useSidebarListModel();
  return (
    <SidebarWorkspaceList
      workspaceGroups={model.workspaceGroups}
      projectIconTargets={model.projectIconTargets}
      pinnedGroups={model.pinnedGroups}
      projects={model.projects}
      allProjects={model.allProjects}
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

async function mountSidebar(options: SeedOptions = {}) {
  const { setWorkspaceProject } = seedSession(options);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  container.style.width = "320px";
  container.style.height = "640px";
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
      container.querySelector(`[data-testid="sidebar-project-row-${WORK_PROJECT_ID}"]`),
    ).not.toBeNull();
  });
  return { container, setWorkspaceProject };
}

function projectWorkspaceIds(container: HTMLElement, projectId: string): string[] {
  const list = container.querySelector(`[data-testid="sidebar-workspace-list-${projectId}"]`);
  if (!list) return [];
  const prefix = `sidebar-workspace-row-${SERVER_ID}:`;
  return Array.from(list.querySelectorAll(`[data-testid^="${prefix}"]`)).map((el) =>
    (el.getAttribute("data-testid") ?? "").slice(prefix.length),
  );
}

function dispatchPointer(
  target: EventTarget,
  type: "pointerdown" | "pointermove" | "pointerup",
  x: number,
  y: number,
): void {
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      button: 0,
      buttons: type === "pointerup" ? 0 : 1,
      clientX: x,
      clientY: y,
      pointerId: 1,
      pointerType: "mouse",
    }),
  );
}

describe("sidebar workspace drag-and-drop between projects", () => {
  it("drags a workspace from one project onto another and shows drop target feedback", async () => {
    const { container, setWorkspaceProject } = await mountSidebar();

    expect(projectWorkspaceIds(container, SCRATCH_PROJECT_ID)).toEqual(["ws-chat-1", "ws-chat-2"]);
    expect(projectWorkspaceIds(container, WORK_PROJECT_ID)).toEqual(["ws-work-1"]);

    const sourceRow = container.querySelector(
      `[data-testid="sidebar-workspace-row-${SERVER_ID}:ws-chat-1"]`,
    ) as HTMLElement;
    const targetHeader = container.querySelector(
      `[data-testid="sidebar-project-row-${WORK_PROJECT_ID}"]`,
    ) as HTMLElement;
    const sourceRect = sourceRow.getBoundingClientRect();
    const targetRect = targetHeader.getBoundingClientRect();

    const startX = sourceRect.left + sourceRect.width / 2;
    const startY = sourceRect.top + sourceRect.height / 2;
    const endX = targetRect.left + targetRect.width / 2;
    const endY = targetRect.top + targetRect.height / 2;

    await act(async () => {
      dispatchPointer(sourceRow, "pointerdown", startX, startY);
      dispatchPointer(window, "pointermove", startX, startY + 20);
      dispatchPointer(window, "pointermove", endX, endY);
    });

    expect(
      container.querySelector(`[data-testid="sidebar-project-drop-target-${WORK_PROJECT_ID}"]`),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-testid="sidebar-workspace-project-drag-preview"]')?.textContent,
    ).toContain("ChecklistLeo Bug Fix");
    expect(
      document.querySelector('[data-testid="sidebar-workspace-project-drag-preview"]')?.textContent,
    ).toContain("Work");

    await act(async () => {
      dispatchPointer(window, "pointerup", endX, endY);
    });

    await vi.waitFor(() => {
      expect(setWorkspaceProject).toHaveBeenCalledWith("ws-chat-1", WORK_PROJECT_ID);
    });
    expect(projectWorkspaceIds(container, SCRATCH_PROJECT_ID)).toEqual(["ws-chat-2"]);
    expect(projectWorkspaceIds(container, WORK_PROJECT_ID)).toContain("ws-chat-1");
  });

  it("supports dropping onto a collapsed project header and cancelling with Escape", async () => {
    const { container, setWorkspaceProject } = await mountSidebar({ collapsedWork: true });
    const sourceRow = container.querySelector(
      `[data-testid="sidebar-workspace-row-${SERVER_ID}:ws-chat-1"]`,
    ) as HTMLElement;
    const targetHeader = container.querySelector(
      `[data-testid="sidebar-project-row-${WORK_PROJECT_ID}"]`,
    ) as HTMLElement;
    const sourceRect = sourceRow.getBoundingClientRect();
    const targetRect = targetHeader.getBoundingClientRect();

    // Start dragging and cancel with Escape -> no move RPC fires.
    await act(async () => {
      dispatchPointer(
        sourceRow,
        "pointerdown",
        sourceRect.left + 20,
        sourceRect.top + sourceRect.height / 2,
      );
      dispatchPointer(
        window,
        "pointermove",
        targetRect.left + 20,
        targetRect.top + targetRect.height / 2,
      );
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      dispatchPointer(
        window,
        "pointerup",
        targetRect.left + 20,
        targetRect.top + targetRect.height / 2,
      );
    });
    expect(setWorkspaceProject).not.toHaveBeenCalled();

    // Now drop onto the collapsed Work project header.
    await act(async () => {
      dispatchPointer(
        sourceRow,
        "pointerdown",
        sourceRect.left + 20,
        sourceRect.top + sourceRect.height / 2,
      );
      dispatchPointer(
        window,
        "pointermove",
        targetRect.left + 20,
        targetRect.top + targetRect.height / 2,
      );
      dispatchPointer(
        window,
        "pointerup",
        targetRect.left + 20,
        targetRect.top + targetRect.height / 2,
      );
    });
    await vi.waitFor(() => {
      expect(setWorkspaceProject).toHaveBeenCalledWith("ws-chat-1", WORK_PROJECT_ID);
    });
  });

  it("does not activate drag-to-project when the host lacks workspaceProjectMove", async () => {
    const { container, setWorkspaceProject } = await mountSidebar({ supportsMove: false });
    const sourceRow = container.querySelector(
      `[data-testid="sidebar-workspace-row-${SERVER_ID}:ws-chat-1"]`,
    ) as HTMLElement;
    const targetHeader = container.querySelector(
      `[data-testid="sidebar-project-row-${WORK_PROJECT_ID}"]`,
    ) as HTMLElement;
    const sourceRect = sourceRow.getBoundingClientRect();
    const targetRect = targetHeader.getBoundingClientRect();

    await act(async () => {
      dispatchPointer(
        sourceRow,
        "pointerdown",
        sourceRect.left + 20,
        sourceRect.top + sourceRect.height / 2,
      );
      dispatchPointer(
        window,
        "pointermove",
        targetRect.left + 20,
        targetRect.top + targetRect.height / 2,
      );
    });
    expect(
      container.querySelector(`[data-testid="sidebar-project-drop-target-${WORK_PROJECT_ID}"]`),
    ).toBeNull();
    await act(async () => {
      dispatchPointer(
        window,
        "pointerup",
        targetRect.left + 20,
        targetRect.top + targetRect.height / 2,
      );
    });
    expect(setWorkspaceProject).not.toHaveBeenCalled();
  });

  it("moves a workspace through the Move to project kebab submenu", async () => {
    const { container, setWorkspaceProject } = await mountSidebar();

    // Hover the row with a real pointer so the kebab button reveals, then open its menu.
    await userEvent.hover(page.getByTestId(`sidebar-workspace-row-${SERVER_ID}:ws-chat-1`));
    const kebab = page.getByTestId(`sidebar-workspace-kebab-${SERVER_ID}:ws-chat-1`);
    await vi.waitFor(() => {
      expect(
        container.querySelector(`[data-testid="sidebar-workspace-kebab-${SERVER_ID}:ws-chat-1"]`),
      ).not.toBeNull();
    });
    await userEvent.click(kebab);

    const moveTrigger = page.getByTestId(
      `sidebar-workspace-menu-move-project-${SERVER_ID}:ws-chat-1`,
    );
    await vi.waitFor(() => {
      expect(
        document.querySelector(
          `[data-testid="sidebar-workspace-menu-move-project-${SERVER_ID}:ws-chat-1"]`,
        ),
      ).not.toBeNull();
    });
    await userEvent.click(moveTrigger);

    const workOption = page.getByTestId(
      `sidebar-workspace-move-target-${SERVER_ID}:ws-chat-1-${WORK_PROJECT_ID}`,
    );
    await vi.waitFor(() => {
      expect(
        document.querySelector(
          `[data-testid="sidebar-workspace-move-target-${SERVER_ID}:ws-chat-1-${WORK_PROJECT_ID}"]`,
        ),
      ).not.toBeNull();
    });
    await userEvent.click(workOption);

    await vi.waitFor(() => {
      expect(setWorkspaceProject).toHaveBeenCalledWith("ws-chat-1", WORK_PROJECT_ID);
    });
    expect(projectWorkspaceIds(container, SCRATCH_PROJECT_ID)).toEqual(["ws-chat-2"]);
    expect(projectWorkspaceIds(container, WORK_PROJECT_ID)).toContain("ws-chat-1");
  });
});
