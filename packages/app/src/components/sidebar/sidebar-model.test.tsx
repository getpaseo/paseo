/**
 * @vitest-environment jsdom
 */
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultHostAppearance } from "@/hosts/appearance";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { useSidebarRevealStore } from "@/stores/sidebar-reveal-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { seedSessionWorkspaces } from "@/test/seed-session";
import type { HostProfile } from "@/types/host-connection";
import {
  SidebarModelProvider,
  useSidebarDisplayModel,
  useSidebarListModel,
  useSidebarModel,
} from "./sidebar-model";

function Provider({ children, active = true }: { children: ReactNode; active?: boolean }) {
  return <SidebarModelProvider active={active}>{children}</SidebarModelProvider>;
}

const SERVER_ID = "srv-model-test";

function makeWorkspace(overrides: Partial<WorkspaceDescriptor> = {}): WorkspaceDescriptor {
  return {
    id: "ws-1",
    projectId: "prj-1",
    projectDisplayName: "Project 1",
    projectRootPath: "/repo/prj-1",
    workspaceDirectory: "/repo/prj-1/ws-1",
    projectKind: "git",
    workspaceKind: "worktree",
    name: "ws-1",
    status: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
    createdAt: null,
    lastUserMessageAt: null,
    ...overrides,
  };
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  const now = new Date("2026-12-10T12:00:00.000Z");
  return {
    serverId: SERVER_ID,
    id: "ag-1",
    provider: "claude",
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
    title: null,
    cwd: "/repo/prj-1/ws-1",
    workspaceId: "ws-1",
    model: null,
    parentAgentId: null,
    labels: {},
    ...overrides,
  };
}

function setHostProfiles(hosts: HostProfile[]): void {
  (
    getHostRuntimeStore() as unknown as {
      setHostsAndSync: (hosts: HostProfile[]) => void;
    }
  ).setHostsAndSync(hosts);
}

function seedTwoProjects() {
  const now = "2026-12-10T00:00:00.000Z";
  setHostProfiles([
    {
      serverId: SERVER_ID,
      label: "Model Test Host",
      appearance: defaultHostAppearance(),
      lifecycle: {},
      connections: [],
      preferredConnectionId: null,
      createdAt: now,
      updatedAt: now,
    },
  ]);
  useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
  seedSessionWorkspaces(
    SERVER_ID,
    new Map([
      ["ws-1", makeWorkspace({ id: "ws-1", projectId: "prj-1", projectDisplayName: "Project 1" })],
      ["ws-2", makeWorkspace({ id: "ws-2", projectId: "prj-2", projectDisplayName: "Project 2" })],
    ]),
  );
  useSessionStore.getState().setHasHydratedWorkspaces(SERVER_ID, true);
  useSessionStore.getState().setHasWorkspaceDirectorySnapshot(SERVER_ID, true);
}

describe("sidebar model", () => {
  afterEach(() => {
    act(() => {
      const reveal = useSidebarRevealStore.getState();
      if (reveal.request) reveal.clearRequest(reveal.request.requestId);
      reveal.clearHighlight();
      useSidebarViewStore.getState().setGroupMode("project");
      useSidebarViewStore.getState().clearSearchQuery();
      useSidebarViewStore.getState().clearLabelFilter();
      useSidebarViewStore.getState().clearProjectFilters();
      useSidebarCollapsedSectionsStore.setState({
        collapsedProjectKeys: new Set(),
        collapsedWorkspaceGroupKeys: new Set(),
        collapsedPinned: false,
        collapsedWorkspaces: false,
      });
      setHostProfiles([]);
      useSessionStore.getState().clearSession(SERVER_ID);
    });
  });

  it.each([
    { workspaceId: "ws-2", expectedQuery: "" },
    { workspaceId: "ws-1", expectedQuery: "invoice reconciliation" },
  ])(
    "preserves only queries that match the revealed workspace ($workspaceId)",
    ({ workspaceId, expectedQuery }) => {
      act(() => {
        seedTwoProjects();
        useSessionStore
          .getState()
          .setAgents(
            SERVER_ID,
            new Map([["ag-1", makeAgent({ title: "invoice reconciliation" })]]),
          );
        useSidebarViewStore.getState().setSearchQuery("invoice reconciliation");
      });
      const { result } = renderHook(() => useSidebarListModel(), { wrapper: Provider });
      expect(result.current.projects).toHaveLength(1);

      act(() => {
        useSidebarRevealStore.getState().requestReveal({ serverId: SERVER_ID, workspaceId });
      });

      expect(useSidebarViewStore.getState().searchQuery).toBe(expectedQuery);
      const workspaces = result.current.projects.flatMap((project) => project.workspaces);
      expect(workspaces).toEqual(
        expect.arrayContaining([expect.objectContaining({ workspaceId })]),
      );
    },
  );

  // Every sidebar surface reads this model, so a new value re-renders the whole sidebar.
  it("keeps the model while a render changes none of its inputs", () => {
    const { result, rerender } = renderHook(() => useSidebarModel(), { wrapper: Provider });
    const previous = result.current;

    rerender();

    expect(result.current).toBe(previous);
  });

  it("isolates shortcut, display, and structural list models from workspace status updates in project mode", () => {
    act(() => {
      seedTwoProjects();
    });

    let shortcutRenders = 0;
    let displayRenders = 0;
    let listRenders = 0;

    const { result } = renderHook(
      () => {
        const shortcut = useSidebarModel();
        const display = useSidebarDisplayModel();
        const list = useSidebarListModel();
        shortcutRenders += 1;
        displayRenders += 1;
        listRenders += 1;
        return { shortcut, display, list };
      },
      { wrapper: Provider },
    );

    const initialShortcut = result.current.shortcut;
    const initialDisplay = result.current.display;
    const initialList = result.current.list;
    expect(initialList.projects.map((p) => p.viewKey)).toHaveLength(2);
    const changedListener = vi.fn();
    const unchangedListener = vi.fn();
    const unsubChanged = initialList.entriesStore.subscribeKeys(
      [`${SERVER_ID}:ws-2`],
      changedListener,
    );
    const unsubUnchanged = initialList.entriesStore.subscribeKeys(
      [`${SERVER_ID}:ws-1`],
      unchangedListener,
    );

    shortcutRenders = 0;
    displayRenders = 0;
    listRenders = 0;

    act(() => {
      seedSessionWorkspaces(
        SERVER_ID,
        new Map([
          [
            "ws-1",
            makeWorkspace({ id: "ws-1", projectId: "prj-1", projectDisplayName: "Project 1" }),
          ],
          [
            "ws-2",
            makeWorkspace({
              id: "ws-2",
              projectId: "prj-2",
              projectDisplayName: "Project 2",
              status: "running",
            }),
          ],
        ]),
      );
    });

    expect(result.current.shortcut).toBe(initialShortcut);
    expect(result.current.display).toBe(initialDisplay);
    expect(result.current.list).toBe(initialList);
    expect(shortcutRenders).toBe(0);
    expect(displayRenders).toBe(0);
    expect(listRenders).toBe(0);
    expect(changedListener).toHaveBeenCalledTimes(1);
    expect(unchangedListener).toHaveBeenCalledTimes(0);

    unsubChanged();
    unsubUnchanged();
  });

  it("delivers matching workspaceGroups and workspaceEntriesByKey together in status mode", () => {
    act(() => {
      useSidebarViewStore.getState().setGroupMode("status");
      seedTwoProjects();
    });

    const { result } = renderHook(() => useSidebarListModel(), { wrapper: Provider });
    expect(result.current.workspaceGroups.length).toBeGreaterThan(0);
    for (const group of result.current.workspaceGroups) {
      for (const row of group.rows) {
        expect(result.current.workspaceEntriesByKey.get(row.workspaceKey)).toBe(row);
      }
    }

    act(() => {
      seedSessionWorkspaces(
        SERVER_ID,
        new Map([
          [
            "ws-1",
            makeWorkspace({
              id: "ws-1",
              projectId: "prj-1",
              projectDisplayName: "Project 1",
              pinnedAt: "2026-12-10T10:00:00.000Z",
            }),
          ],
          [
            "ws-2",
            makeWorkspace({
              id: "ws-2",
              projectId: "prj-2",
              projectDisplayName: "Project 2",
              status: "running",
            }),
          ],
          [
            "ws-3",
            makeWorkspace({
              id: "ws-3",
              projectId: "prj-2",
              projectDisplayName: "Project 2",
              status: "done",
            }),
          ],
        ]),
      );
    });

    const keysFromGroups: string[] = [];
    for (const group of result.current.workspaceGroups) {
      for (const row of group.rows) {
        keysFromGroups.push(row.workspaceKey);
        expect(result.current.workspaceEntriesByKey.get(row.workspaceKey)).toBe(row);
      }
    }
    expect(keysFromGroups).toContain(`${SERVER_ID}:ws-3`);
    for (const chat of result.current.pinnedGroups.pinnedChats) {
      expect(result.current.workspaceEntriesByKey.get(chat.workspaceKey)).toBeDefined();
    }
  });

  it("does not wake on workspace or pin updates while inactive (closed mobile sidebar)", () => {
    act(() => {
      seedTwoProjects();
    });

    let listRenders = 0;
    renderHook(
      () => {
        listRenders += 1;
        return useSidebarListModel();
      },
      {
        wrapper: ({ children }) => <Provider active={false}>{children}</Provider>,
      },
    );

    listRenders = 0;

    act(() => {
      seedSessionWorkspaces(
        SERVER_ID,
        new Map([
          [
            "ws-1",
            makeWorkspace({
              id: "ws-1",
              projectId: "prj-1",
              projectDisplayName: "Project 1",
              pinnedAt: "2026-12-10T10:00:00.000Z",
            }),
          ],
          [
            "ws-2",
            makeWorkspace({
              id: "ws-2",
              projectId: "prj-2",
              projectDisplayName: "Project 2",
              status: "running",
            }),
          ],
        ]),
      );
    });

    expect(listRenders).toBe(0);
  });

  it("incrementally filters workspaces by workspace name, agent title, and agent ID and composes with label filters", () => {
    act(() => {
      seedTwoProjects();
      seedSessionWorkspaces(
        SERVER_ID,
        new Map([
          [
            "ws-1",
            makeWorkspace({
              id: "ws-1",
              projectId: "prj-1",
              projectDisplayName: "Billing",
              name: "Payments refactor",
              labels: ["backend"],
            }),
          ],
          [
            "ws-2",
            makeWorkspace({
              id: "ws-2",
              projectId: "prj-2",
              projectDisplayName: "Growth",
              name: "Onboarding flow",
              labels: ["frontend"],
            }),
          ],
        ]),
      );
      useSessionStore.getState().setAgents(
        SERVER_ID,
        new Map([
          [
            "fae60843-d019-47a4-97b0-a8ea56c814df",
            makeAgent({
              id: "fae60843-d019-47a4-97b0-a8ea56c814df",
              workspaceId: "ws-2",
              title: "Add receipt emails",
              provider: "codex",
            }),
          ],
        ]),
      );
    });

    const { result } = renderHook(() => useSidebarListModel(), { wrapper: Provider });
    expect(result.current.projects).toHaveLength(2);
    expect(result.current.hasActiveSearchQuery).toBe(false);

    // Filter by an agent's title: prunes non-matching project and surfaces matchedAgent.
    act(() => {
      useSidebarViewStore.getState().setSearchQuery("receipt");
    });
    expect(result.current.hasActiveSearchQuery).toBe(true);
    expect(result.current.projects.map((p) => p.projectName)).toEqual(["Growth"]);
    expect(result.current.matchedAgentByWorkspaceKey.get(`${SERVER_ID}:ws-2`)).toEqual({
      id: "fae60843-d019-47a4-97b0-a8ea56c814df",
      title: "Add receipt emails",
      provider: "codex",
    });

    // Filter by agent ID prefix (4+ hex chars).
    act(() => {
      useSidebarViewStore.getState().setSearchQuery("fae6");
    });
    expect(result.current.projects.map((p) => p.projectName)).toEqual(["Growth"]);

    // Compose with an incompatible label filter -> empty list while preserving hasProjectsBeforeFilter.
    act(() => {
      useSidebarViewStore.getState().toggleLabelFilter("backend");
    });
    expect(result.current.projects).toEqual([]);
    expect(result.current.hasProjectsBeforeFilter).toBe(true);

    // Clear search and label filters -> full list restored.
    act(() => {
      useSidebarViewStore.getState().clearSearchQuery();
      useSidebarViewStore.getState().clearLabelFilter();
    });
    expect(result.current.hasActiveSearchQuery).toBe(false);
    expect(result.current.projects).toHaveLength(2);
    expect(result.current.matchedAgentByWorkspaceKey.size).toBe(0);
  });

  it("exposes matching workspaces in shortcutModel even when their project is collapsed, without mutating collapsed state", () => {
    act(() => {
      seedTwoProjects();
    });

    const { result } = renderHook(() => useSidebarListModel(), { wrapper: Provider });
    const firstProjectKey = result.current.projects[0]?.viewKey;
    expect(firstProjectKey).toBeDefined();

    act(() => {
      result.current.toggleProjectCollapsed(firstProjectKey!);
    });
    expect(result.current.collapsedProjectKeys.has(firstProjectKey!)).toBe(true);
    expect(result.current.shortcutModel.shortcutIndexByWorkspaceKey.has(`${SERVER_ID}:ws-1`)).toBe(
      false,
    );

    act(() => {
      useSidebarViewStore.getState().setSearchQuery("Project 1");
    });
    expect(result.current.shortcutModel.shortcutIndexByWorkspaceKey.has(`${SERVER_ID}:ws-1`)).toBe(
      true,
    );
    // Saved collapsed state stays intact so clearing restores it.
    expect(result.current.collapsedProjectKeys.has(firstProjectKey!)).toBe(true);

    act(() => {
      useSidebarViewStore.getState().clearSearchQuery();
    });
    expect(result.current.shortcutModel.shortcutIndexByWorkspaceKey.has(`${SERVER_ID}:ws-1`)).toBe(
      false,
    );
  });

  it("does not subscribe to HostRuntimeStore.subscribeAll via useAggregatedAgents until a search query is active", () => {
    act(() => {
      seedTwoProjects();
    });

    const subscribeAllSpy = vi.spyOn(getHostRuntimeStore(), "subscribeAll");
    try {
      const inactive = renderHook(() => useSidebarListModel(), {
        wrapper: ({ children }) => <Provider active={false}>{children}</Provider>,
      });
      const inactiveCalls = subscribeAllSpy.mock.calls.length;
      inactive.unmount();

      subscribeAllSpy.mockClear();
      const active = renderHook(() => useSidebarListModel(), {
        wrapper: ({ children }) => <Provider active>{children}</Provider>,
      });
      const baselineActiveCalls = subscribeAllSpy.mock.calls.length;

      // Neither active nor inactive mounts register an extra subscribeAll listener while searchQuery is empty.
      expect(inactiveCalls).toBe(0);

      // Activating search subscribes useAggregatedAgents to runtime updates.
      act(() => {
        useSidebarViewStore.getState().setSearchQuery("Project 1");
      });
      expect(subscribeAllSpy.mock.calls.length).toBeGreaterThan(baselineActiveCalls);

      // Clearing search returns without registering further listeners.
      const callsAfterSearch = subscribeAllSpy.mock.calls.length;
      act(() => {
        useSidebarViewStore.getState().clearSearchQuery();
      });
      expect(subscribeAllSpy.mock.calls.length).toBe(callsAfterSearch);
      active.unmount();
    } finally {
      subscribeAllSpy.mockRestore();
    }
  });
});
