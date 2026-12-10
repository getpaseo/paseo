/**
 * @vitest-environment jsdom
 */
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { act, renderHook } from "@testing-library/react";
import { router, usePathname } from "expo-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useOpenNewWorkspace } from "./sidebar-nav-rows";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { seedSessionWorkspaces } from "@/test/seed-session";
import { buildHostWorkspaceRoute, buildNewWorkspaceRoute } from "@/utils/host-routes";

const SERVER_ID = "srv-nav";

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

describe("useOpenNewWorkspace", () => {
  beforeEach(() => {
    vi.mocked(router.push).mockClear();
    vi.mocked(usePathname).mockReturnValue(buildHostWorkspaceRoute(SERVER_ID, "ws-1"));
    act(() => {
      useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
      seedSessionWorkspaces(SERVER_ID, new Map([["ws-1", makeWorkspace()]]));
    });
  });

  afterEach(() => {
    vi.mocked(usePathname).mockReturnValue("/");
    act(() => {
      useSessionStore.getState().clearSession(SERVER_ID);
    });
  });

  it("reads the active workspace imperatively on press without re-rendering on store updates", () => {
    let renders = 0;
    const onBeforeNavigate = vi.fn();
    const { result } = renderHook(() => {
      renders += 1;
      return useOpenNewWorkspace(onBeforeNavigate);
    });

    expect(renders).toBe(1);
    const initialHandler = result.current;

    act(() => {
      seedSessionWorkspaces(
        SERVER_ID,
        new Map([
          [
            "ws-1",
            makeWorkspace({
              status: "running",
              diffStat: { additions: 10, deletions: 2 },
              projectId: "prj-updated",
              projectRootPath: "/repo/prj-updated",
            }),
          ],
        ]),
      );
    });

    expect(renders).toBe(1);
    expect(result.current).toBe(initialHandler);

    act(() => {
      result.current();
    });

    expect(onBeforeNavigate).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledWith(
      buildNewWorkspaceRoute({
        serverId: SERVER_ID,
        sourceDirectory: "/repo/prj-updated",
        projectId: "prj-updated",
      }),
    );
  });
});
