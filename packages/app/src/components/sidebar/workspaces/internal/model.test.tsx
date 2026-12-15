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
  useSidebarListMeta,
  useSidebarModel,
  useSidebarModelStores,
  useSidebarVisualSnapshot,
} from "./model-provider";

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

describe("sidebar model provider (Phase 2 demand and isolation)", () => {
  afterEach(() => {
    act(() => {
      useSidebarViewStore.getState().setGroupMode("project");
      setHostProfiles([]);
      useSessionStore.getState().clearSession(SERVER_ID);
    });
  });

  it("keeps the shortcut model stable while a render changes none of its inputs", () => {
    const { result, rerender } = renderHook(() => useSidebarModel(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <SidebarModelProvider active>{children}</SidebarModelProvider>
      ),
    });
    const previous = result.current;

    rerender();

    expect(result.current).toBe(previous);
  });

  it("isolates shortcut, display, and list-meta models from workspace status updates in project mode", () => {
    act(() => {
      seedTwoProjects();
    });

    let shortcutRenders = 0;
    let displayRenders = 0;
    let metaRenders = 0;

    const { result } = renderHook(
      () => {
        const shortcut = useSidebarModel();
        const display = useSidebarDisplayModel();
        const meta = useSidebarListMeta();
        shortcutRenders += 1;
        displayRenders += 1;
        metaRenders += 1;
        return { shortcut, display, meta };
      },
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <SidebarModelProvider active>{children}</SidebarModelProvider>
        ),
      },
    );

    const initialShortcut = result.current.shortcut;
    const initialDisplay = result.current.display;
    const initialMeta = result.current.meta;
    expect(initialDisplay.allProjects).toHaveLength(2);
    const changedListener = vi.fn();
    const unchangedListener = vi.fn();
    const unsubChanged = initialMeta.entriesStore.subscribeKeys(
      [`${SERVER_ID}:ws-2`],
      changedListener,
    );
    const unsubUnchanged = initialMeta.entriesStore.subscribeKeys(
      [`${SERVER_ID}:ws-1`],
      unchangedListener,
    );

    shortcutRenders = 0;
    displayRenders = 0;
    metaRenders = 0;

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
    expect(result.current.meta).toBe(initialMeta);
    expect(shortcutRenders).toBe(0);
    expect(displayRenders).toBe(0);
    expect(metaRenders).toBe(0);
    expect(changedListener).toHaveBeenCalledTimes(1);
    expect(unchangedListener).toHaveBeenCalledTimes(0);

    unsubChanged();
    unsubUnchanged();
  });

  it("retains last committed visual snapshot while hidden (active=false), does zero offscreen work, and refreshes on reopen", () => {
    act(() => {
      useSidebarViewStore.getState().setGroupMode("status");
      seedTwoProjects();
    });

    let activeProp = true;
    let visualRenders = 0;
    const { result, rerender } = renderHook(
      () => {
        visualRenders += 1;
        return useSidebarVisualSnapshot();
      },
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <SidebarModelProvider active={activeProp} keyboardNavigationActive={false}>
            {children}
          </SidebarModelProvider>
        ),
      },
    );

    expect(result.current.projection.visibleKeys).toEqual([
      `${SERVER_ID}:ws-1`,
      `${SERVER_ID}:ws-2`,
    ]);
    const committedBeforeHide = result.current;

    // Close the mobile sidebar (active -> false): must retain last committed snapshot (never empty!).
    activeProp = false;
    rerender();
    expect(result.current).toBe(committedBeforeHide);
    expect(result.current.projection.visibleKeys).toEqual([
      `${SERVER_ID}:ws-1`,
      `${SERVER_ID}:ws-2`,
    ]);

    visualRenders = 0;

    // Mutate workspace status, pin, and add ws-3 while hidden -> ZERO visual renders!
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
            "ws-3",
            makeWorkspace({
              id: "ws-3",
              projectId: "prj-2",
              projectDisplayName: "Project 2",
              status: "running",
            }),
          ],
        ]),
      );
    });

    expect(visualRenders).toBe(0);
    expect(result.current).toBe(committedBeforeHide);

    // Reopen sidebar (active -> true): immediately reads fresh data (ws-2 removed, ws-1 pinned, ws-3 added).
    activeProp = true;
    rerender();
    expect(result.current.projection.visibleKeys).toEqual([
      `${SERVER_ID}:ws-1`,
      `${SERVER_ID}:ws-3`,
    ]);
  });

  it("updates hardware keyboard shortcut targets while hidden without waking the visual snapshot", () => {
    act(() => {
      useSidebarViewStore.getState().setGroupMode("status");
      seedTwoProjects();
    });

    let activeProp = true;
    let visualRenders = 0;

    function useProbe() {
      const visual = useSidebarVisualSnapshot();
      visualRenders += 1;
      return visual;
    }

    const { result: combined, rerender } = renderHook(
      () => ({
        shortcuts: useSidebarModel(),
        stores: useSidebarModelStores(),
      }),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <SidebarModelProvider active={activeProp} keyboardNavigationActive>
            {children}
          </SidebarModelProvider>
        ),
      },
    );

    const visualBeforeHide = combined.current.stores.visualStore.getSnapshot();
    const visualListener = vi.fn();
    const unsubVisual = combined.current.stores.visualStore.subscribe(visualListener);

    activeProp = false;
    rerender();
    visualListener.mockClear();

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
              status: "done",
            }),
          ],
          [
            "ws-2",
            makeWorkspace({
              id: "ws-2",
              projectId: "prj-2",
              projectDisplayName: "Project 2",
              status: "needs_input",
            }),
          ],
        ]),
      );
    });

    // Shortcuts updated to put needs_input (ws-2) first, while visual store did NOT notify!
    expect(combined.current.shortcuts.shortcutModel.shortcutTargets).toEqual([
      { serverId: SERVER_ID, workspaceId: "ws-2" },
      { serverId: SERVER_ID, workspaceId: "ws-1" },
    ]);
    expect(visualListener).toHaveBeenCalledTimes(0);
    expect(combined.current.stores.visualStore.getSnapshot()).toBe(visualBeforeHide);
    void useProbe;
    void visualRenders;
    unsubVisual();
  });

  it("resets Show more expansion and scrollResetVersion on project <-> grouped transitions, preserving across status <-> none", () => {
    act(() => {
      seedTwoProjects();
    });

    const { result } = renderHook(
      () => ({
        visual: useSidebarVisualSnapshot(),
        stores: useSidebarModelStores(),
      }),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <SidebarModelProvider active>{children}</SidebarModelProvider>
        ),
      },
    );

    expect(result.current.visual.scrollResetVersion).toBe(0);

    // Expand pinned in project mode.
    act(() => {
      result.current.stores.toggleExpanded("pinned");
    });
    expect(result.current.stores.expandedStore.getSnapshot().keys.has("pinned")).toBe(true);

    // Switch project -> status: resets expansion and bumps scrollResetVersion.
    act(() => {
      useSidebarViewStore.getState().setGroupMode("status");
    });
    expect(result.current.stores.expandedStore.getSnapshot().keys.size).toBe(0);
    expect(result.current.visual.scrollResetVersion).toBe(1);

    // Expand pinned in status mode, then switch status -> none: preserves pinned expansion & scrollResetVersion.
    act(() => {
      result.current.stores.toggleExpanded("pinned");
    });
    act(() => {
      useSidebarViewStore.getState().setGroupMode("none");
    });
    expect(result.current.stores.expandedStore.getSnapshot().keys.has("pinned")).toBe(true);
    expect(result.current.visual.scrollResetVersion).toBe(1);

    // Switch none -> project: resets expansion and bumps scrollResetVersion again.
    act(() => {
      useSidebarViewStore.getState().setGroupMode("project");
    });
    expect(result.current.stores.expandedStore.getSnapshot().keys.size).toBe(0);
    expect(result.current.visual.scrollResetVersion).toBe(2);
  });
});
