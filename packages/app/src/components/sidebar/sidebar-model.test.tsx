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

  it("isolates display and structural list models from workspace status updates in project mode", () => {
    act(() => {
      seedTwoProjects();
    });

    let displayRenders = 0;
    let listRenders = 0;

    const { result } = renderHook(
      () => {
        const display = useSidebarDisplayModel();
        const list = useSidebarListModel();
        displayRenders += 1;
        listRenders += 1;
        return { display, list };
      },
      { wrapper: Provider },
    );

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

    expect(result.current.display).toBe(initialDisplay);
    expect(result.current.list).toBe(initialList);
    expect(displayRenders).toBe(0);
    expect(listRenders).toBe(0);
    expect(changedListener).toHaveBeenCalledTimes(1);
    expect(unchangedListener).toHaveBeenCalledTimes(0);

    unsubChanged();
    unsubUnchanged();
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
});
