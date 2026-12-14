/**
 * @vitest-environment jsdom
 */
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultHostAppearance } from "@/hosts/appearance";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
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
      useSidebarViewStore.getState().setGroupMode("project");
      setHostProfiles([]);
      useSessionStore.getState().clearSession(SERVER_ID);
    });
  });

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

  it("re-ranks project shortcut targets when a lower workspace starts running and stays stable while running", () => {
    const now = "2026-12-14T12:00:00.000Z";
    act(() => {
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
          [
            "ws-1",
            makeWorkspace({
              id: "ws-1",
              projectId: "prj-1",
              projectDisplayName: "Project 1",
              createdAt: new Date("2026-12-14T12:00:00Z"),
            }),
          ],
          [
            "ws-2",
            makeWorkspace({
              id: "ws-2",
              projectId: "prj-1",
              projectDisplayName: "Project 1",
              createdAt: new Date("2026-12-14T11:00:00Z"),
            }),
          ],
          [
            "ws-3",
            makeWorkspace({
              id: "ws-3",
              projectId: "prj-1",
              projectDisplayName: "Project 1",
              createdAt: new Date("2026-12-14T10:00:00Z"),
            }),
          ],
        ]),
      );
      useSessionStore.getState().setHasHydratedWorkspaces(SERVER_ID, true);
      useSessionStore.getState().setHasWorkspaceDirectorySnapshot(SERVER_ID, true);
    });

    const { result } = renderHook(() => useSidebarModel(), { wrapper: Provider });
    expect(result.current.shortcutModel.shortcutTargets.map((t) => t.workspaceId)).toEqual([
      "ws-1",
      "ws-2",
      "ws-3",
    ]);

    act(() => {
      useSessionStore.getState().mergeWorkspaces(SERVER_ID, [
        makeWorkspace({
          id: "ws-3",
          projectId: "prj-1",
          projectDisplayName: "Project 1",
          createdAt: new Date("2026-12-14T10:00:00Z"),
          status: "running",
          statusEnteredAt: new Date("2026-12-14T11:30:00Z"),
        }),
        makeWorkspace({
          id: "ws-2",
          projectId: "prj-1",
          projectDisplayName: "Project 1",
          createdAt: new Date("2026-12-14T11:00:00Z"),
          status: "running",
          statusEnteredAt: new Date("2026-12-14T11:00:00Z"),
        }),
      ]);
    });

    const afterRunning = result.current;
    expect(afterRunning.shortcutModel.shortcutTargets.map((t) => t.workspaceId)).toEqual([
      "ws-3",
      "ws-2",
      "ws-1",
    ]);

    // An unrelated metadata update while ws-3/ws-2 keep the same running rank keeps shortcutModel identity.
    act(() => {
      useSessionStore.getState().mergeWorkspaces(SERVER_ID, [
        makeWorkspace({
          id: "ws-3",
          projectId: "prj-1",
          projectDisplayName: "Project 1",
          createdAt: new Date("2026-12-14T10:00:00Z"),
          status: "running",
          statusEnteredAt: new Date("2026-12-14T11:30:00Z"),
          diffStat: { additions: 5, deletions: 1 },
        }),
      ]);
    });
    expect(result.current).toBe(afterRunning);
  });
});
