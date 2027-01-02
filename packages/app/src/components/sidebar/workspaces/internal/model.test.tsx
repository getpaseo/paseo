/**
 * @vitest-environment jsdom
 */
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import { memo, useState, type ComponentProps, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryRouteLocationStore, RouteLocationProvider } from "@/navigation/route-location";
import { resolveSidebarGroupVisibility } from "@/components/sidebar/sidebar-group-visibility";
import { defaultHostAppearance } from "@/hosts/appearance";
import { APP_SETTINGS_QUERY_KEY, DEFAULT_CLIENT_SETTINGS } from "@/hooks/use-settings/storage";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { useSidebarOrderStore } from "@/stores/sidebar-order-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { seedSessionWorkspaces } from "@/test/seed-session";
import type { HostProfile } from "@/types/host-connection";
import {
  SidebarModelProvider,
  useIsSidebarRowSelected,
  useSidebarDisplayModel,
  useSidebarListMeta,
  useSidebarModel,
  useSidebarRowShortcut,
  useSidebarVisualSnapshot,
  useSidebarWorkspaceEntry,
} from "./model-provider";
import { collectVisibleKeys } from "./projection";

const SERVER_ID = "srv-model-test";
const SERVER_ID_B = "srv-model-test-b";

/** The app always mounts the provider under a query client; settings start loaded. */
function SidebarModelHarness(props: ComponentProps<typeof SidebarModelProvider>) {
  const [queryClient] = useState(() => {
    const client = new QueryClient();
    client.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_CLIENT_SETTINGS);
    return client;
  });
  return (
    <QueryClientProvider client={queryClient}>
      <SidebarModelProvider {...props} />
    </QueryClientProvider>
  );
}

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

function setHostProfiles(hosts: HostProfile[], options?: { loaded?: boolean }): void {
  const store = getHostRuntimeStore() as unknown as {
    setHostsAndSync: (hosts: HostProfile[]) => void;
    markHostRegistryLoaded: () => void;
    hostRegistryLoaded: boolean;
  };
  if (options?.loaded !== undefined) {
    store.hostRegistryLoaded = options.loaded;
  }
  store.setHostsAndSync(hosts);
  if (options?.loaded) {
    store.markHostRegistryLoaded();
  }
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
    cleanup();
    act(() => {
      useKeyboardShortcutsStore.setState({ showShortcutBadges: false });
      useSidebarViewStore.getState().setGroupMode("project");
      useSidebarViewStore.getState().clearHostFilters();
      useSidebarOrderStore.setState({ projectOrder: [], workspaceOrderByProject: {} });
      setHostProfiles([]);
      useSessionStore.getState().clearSession(SERVER_ID);
      useSessionStore.getState().clearSession(SERVER_ID_B);
    });
  });

  it("keeps the shortcut model stable while a render changes none of its inputs", () => {
    const { result, rerender } = renderHook(() => useSidebarModel(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <SidebarModelHarness active>{children}</SidebarModelHarness>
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
          <SidebarModelHarness active>{children}</SidebarModelHarness>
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

  it("primes a cold-hidden drawer (active=false from start) over a seeded store, then detaches offscreen visual work", () => {
    act(() => {
      seedTwoProjects();
    });

    let visualRenders = 0;
    const { result } = renderHook(
      () => {
        visualRenders += 1;
        return {
          meta: useSidebarListMeta(),
          visual: useSidebarVisualSnapshot(),
          shortcuts: useSidebarModel(),
        };
      },
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <SidebarModelHarness active={false} keyboardNavigationActive={false}>
            {children}
          </SidebarModelHarness>
        ),
      },
    );

    expect(result.current.meta.isInitialLoad).toBe(false);
    expect(collectVisibleKeys(result.current.visual.projection.sections, null)).toEqual([
      `${SERVER_ID}:ws-1`,
      `${SERVER_ID}:ws-2`,
    ]);
    expect(result.current.shortcuts.shortcutModel.shortcutTargets).toEqual([
      { serverId: SERVER_ID, workspaceId: "ws-1" },
      { serverId: SERVER_ID, workspaceId: "ws-2" },
    ]);

    const committedVisual = result.current.visual;
    visualRenders = 0;

    // Once primed, active=false detaches the visual producer so offscreen churn costs 0 renders.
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
              status: "running",
            }),
          ],
        ]),
      );
    });

    expect(visualRenders).toBe(0);
    expect(result.current.visual).toBe(committedVisual);
  });

  it("preserves exact section references across idle hide/reopen and includes icons and badges on first remount snapshot", () => {
    const now = "2026-12-10T00:00:00.000Z";
    act(() => {
      setHostProfiles([
        {
          serverId: SERVER_ID,
          label: "Host Alpha",
          appearance: { ...defaultHostAppearance(), badgeDisplay: "name" },
          lifecycle: {},
          connections: [],
          preferredConnectionId: null,
          createdAt: now,
          updatedAt: now,
        },
        {
          serverId: SERVER_ID_B,
          label: "Host Beta",
          appearance: { ...defaultHostAppearance(), badgeDisplay: "name" },
          lifecycle: {},
          connections: [],
          preferredConnectionId: null,
          createdAt: now,
          updatedAt: now,
        },
      ]);
      useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
      useSessionStore.getState().initializeSession(SERVER_ID_B, null as unknown as DaemonClient);
      seedSessionWorkspaces(
        SERVER_ID,
        new Map([
          [
            "ws-1",
            makeWorkspace({ id: "ws-1", projectId: "prj-1", projectDisplayName: "Project 1" }),
          ],
        ]),
      );
      seedSessionWorkspaces(
        SERVER_ID_B,
        new Map([
          [
            "ws-b",
            makeWorkspace({ id: "ws-b", projectId: "prj-b", projectDisplayName: "Project B" }),
          ],
        ]),
      );
      useSessionStore.getState().setHasHydratedWorkspaces(SERVER_ID, true);
      useSessionStore.getState().setHasWorkspaceDirectorySnapshot(SERVER_ID, true);
      useSessionStore.getState().setHasHydratedWorkspaces(SERVER_ID_B, true);
      useSessionStore.getState().setHasWorkspaceDirectorySnapshot(SERVER_ID_B, true);
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(["projectIcon", SERVER_ID, "pending", "prj-1"], {
      mimeType: "image/png",
      data: "AAAA",
    });

    let activeProp = true;
    const snapshots: Array<ReturnType<typeof useSidebarVisualSnapshot>> = [];
    const { result, rerender } = renderHook(
      () => {
        const snapshot = useSidebarVisualSnapshot();
        snapshots.push(snapshot);
        return snapshot;
      },
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={queryClient}>
            <SidebarModelProvider active={activeProp} keyboardNavigationActive={false}>
              {children}
            </SidebarModelProvider>
          </QueryClientProvider>
        ),
      },
    );

    const sectionsBeforeHide = result.current.projection.sections;
    const workspacesBody = sectionsBeforeHide.find((s) => s.key === "section:workspaces")?.body[0];
    expect(workspacesBody?.kind).toBe("sections");
    if (workspacesBody?.kind === "sections") {
      const prj1 = workspacesBody.items.find((s) => s.key === "project:prj-1");
      expect(prj1?.header?.mark).toMatchObject({
        kind: "icon",
        uri: "data:image/png;base64,AAAA",
      });
      const resolvedRows = resolveSidebarGroupVisibility(prj1?.rows ?? null, null);
      expect(resolvedRows.items[0]?.hostBadge?.label).toBe("Host Alpha");
    }

    snapshots.length = 0;
    activeProp = false;
    rerender();
    expect(result.current.projection.sections).toBe(sectionsBeforeHide);

    activeProp = true;
    rerender();
    expect(result.current.projection.sections).toBe(sectionsBeforeHide);
    // Every snapshot published on reopen already keeps icons and badges (no empty-icon first pass).
    for (const snap of snapshots) {
      expect(snap.projection.sections).toBe(sectionsBeforeHide);
    }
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
          <SidebarModelHarness active={activeProp} keyboardNavigationActive={false}>
            {children}
          </SidebarModelHarness>
        ),
      },
    );

    expect(collectVisibleKeys(result.current.projection.sections, null)).toEqual([
      `${SERVER_ID}:ws-1`,
      `${SERVER_ID}:ws-2`,
    ]);
    const committedBeforeHide = result.current;

    // Close the mobile sidebar (active -> false): must retain last committed snapshot (never empty!).
    activeProp = false;
    rerender();
    expect(result.current).toBe(committedBeforeHide);
    expect(collectVisibleKeys(result.current.projection.sections, null)).toEqual([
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
    expect(collectVisibleKeys(result.current.projection.sections, null)).toEqual([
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
    let latestVisual: ReturnType<typeof useSidebarVisualSnapshot> | null = null;
    const VisualObserver = memo(function VisualObserver() {
      latestVisual = useSidebarVisualSnapshot();
      visualRenders += 1;
      return null;
    });

    const { result: shortcuts, rerender } = renderHook(() => useSidebarModel(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <SidebarModelHarness active={activeProp} keyboardNavigationActive>
          <VisualObserver />
          {children}
        </SidebarModelHarness>
      ),
    });

    const visualBeforeHide = latestVisual;

    activeProp = false;
    rerender();
    visualRenders = 0;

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

    // Shortcuts updated to put needs_input (ws-2) first, while visual observer rendered 0 times!
    expect(shortcuts.current.shortcutModel.shortcutTargets).toEqual([
      { serverId: SERVER_ID, workspaceId: "ws-2" },
      { serverId: SERVER_ID, workspaceId: "ws-1" },
    ]);
    expect(visualRenders).toBe(0);
    expect(latestVisual).toBe(visualBeforeHide);
  });

  it("keeps cold-hidden priming alive across async host registry + replica cache restore without claiming emptiness or acquiring network demand", () => {
    const now = "2026-12-10T00:00:00.000Z";
    act(() => {
      setHostProfiles([], { loaded: false });
    });

    let active = false;
    let visualRenders = 0;
    const { result, rerender } = renderHook(
      () => {
        visualRenders += 1;
        return {
          meta: useSidebarListMeta(),
          visual: useSidebarVisualSnapshot(),
        };
      },
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <SidebarModelHarness active={active} keyboardNavigationActive={false}>
            {children}
          </SidebarModelHarness>
        ),
      },
    );

    // Step 1: Before AsyncStorage loads hosts, initial load is still in progress (never empty!).
    expect(result.current.meta.isInitialLoad).toBe(true);

    // Step 2: Host registry loads from storage; SQLite cache read has not settled yet.
    act(() => {
      setHostProfiles(
        [
          {
            serverId: SERVER_ID,
            label: "Host Alpha",
            appearance: defaultHostAppearance(),
            lifecycle: {},
            connections: [],
            preferredConnectionId: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
        { loaded: true },
      );
      useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
    });
    expect(result.current.meta.isInitialLoad).toBe(true);

    // Step 3: SQLite replica cache commits cached pinned + unpinned workspaces.
    act(() => {
      seedSessionWorkspaces(
        SERVER_ID,
        new Map([
          [
            "ws-pin",
            makeWorkspace({
              id: "ws-pin",
              projectId: "prj-1",
              projectDisplayName: "Project 1",
              pinnedAt: "2026-12-10T09:00:00.000Z",
            }),
          ],
          [
            "ws-2",
            makeWorkspace({ id: "ws-2", projectId: "prj-2", projectDisplayName: "Project 2" }),
          ],
        ]),
      );
      useSessionStore.getState().setHasWorkspaceDirectorySnapshot(SERVER_ID, true);
      useSessionStore.getState().markCachedDirectoryRestored(SERVER_ID);
    });

    expect(result.current.meta.isInitialLoad).toBe(false);
    expect(result.current.visual.projection.sections[0]?.key).toBe("section:pinned");
    expect(collectVisibleKeys(result.current.visual.projection.sections, null)).toEqual([
      `${SERVER_ID}:ws-pin`,
      `${SERVER_ID}:ws-2`,
    ]);

    // Step 4: Producer detaches once primed; subsequent hidden workspace churn causes 0 renders.
    const primedVisual = result.current.visual;
    visualRenders = 0;
    act(() => {
      seedSessionWorkspaces(
        SERVER_ID,
        new Map([
          [
            "ws-pin",
            makeWorkspace({
              id: "ws-pin",
              projectId: "prj-1",
              projectDisplayName: "Project 1",
              pinnedAt: "2026-12-10T09:00:00.000Z",
              status: "running",
            }),
          ],
        ]),
      );
    });
    expect(visualRenders).toBe(0);
    expect(result.current.visual).toBe(primedVisual);

    // Step 5: Opening the sidebar wakes the producer with fresh data; closing detaches again.
    active = true;
    rerender();
    expect(collectVisibleKeys(result.current.visual.projection.sections, null)).toEqual([
      `${SERVER_ID}:ws-pin`,
    ]);

    active = false;
    rerender();
    visualRenders = 0;
    act(() => {
      useSidebarViewStore.getState().setGroupMode("status");
    });
    expect(visualRenders).toBe(0);
  });

  it("detaches when loaded with zero hosts and re-primes automatically when the first host is paired while hidden", () => {
    const now = "2026-12-10T00:00:00.000Z";
    act(() => {
      setHostProfiles([], { loaded: true });
    });

    let visualRenders = 0;
    const { result } = renderHook(
      () => {
        visualRenders += 1;
        return {
          meta: useSidebarListMeta(),
          visual: useSidebarVisualSnapshot(),
        };
      },
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <SidebarModelHarness active={false} keyboardNavigationActive={false}>
            {children}
          </SidebarModelHarness>
        ),
      },
    );

    // Loaded with 0 hosts: settles immediately as genuinely empty and detaches.
    expect(result.current.meta.isInitialLoad).toBe(false);
    expect(collectVisibleKeys(result.current.visual.projection.sections, null)).toEqual([]);
    visualRenders = 0;
    act(() => {
      useSidebarViewStore.getState().setGroupMode("status");
    });
    expect(visualRenders).toBe(0);

    // Pairing a first host while hidden wakes the producer to prime its rows, then detaches again.
    act(() => {
      setHostProfiles(
        [
          {
            serverId: SERVER_ID,
            label: "First Host",
            appearance: defaultHostAppearance(),
            lifecycle: {},
            connections: [],
            preferredConnectionId: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
        { loaded: true },
      );
      useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
      seedSessionWorkspaces(
        SERVER_ID,
        new Map([
          ["ws-1", makeWorkspace({ id: "ws-1", projectId: "prj-1", projectDisplayName: "Alpha" })],
        ]),
      );
      useSessionStore.getState().setHasWorkspaceDirectorySnapshot(SERVER_ID, true);
      useSessionStore.getState().markCachedDirectoryRestored(SERVER_ID);
    });

    expect(result.current.meta.isInitialLoad).toBe(false);
    expect(collectVisibleKeys(result.current.visual.projection.sections, null)).toEqual([
      `${SERVER_ID}:ws-1`,
    ]);

    visualRenders = 0;
    act(() => {
      seedSessionWorkspaces(
        SERVER_ID,
        new Map([
          [
            "ws-1",
            makeWorkspace({
              id: "ws-1",
              projectId: "prj-1",
              projectDisplayName: "Alpha",
              status: "running",
            }),
          ],
        ]),
      );
    });
    expect(visualRenders).toBe(0);
  });

  it("holds initial-load state on a cold empty cache while connecting until live hydration confirms emptiness", () => {
    const now = "2026-12-10T00:00:00.000Z";
    act(() => {
      setHostProfiles([], { loaded: false });
    });

    let active = false;
    const { result, rerender } = renderHook(
      () => ({
        meta: useSidebarListMeta(),
        visual: useSidebarVisualSnapshot(),
      }),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <SidebarModelHarness active={active} keyboardNavigationActive={false}>
            {children}
          </SidebarModelHarness>
        ),
      },
    );

    act(() => {
      setHostProfiles(
        [
          {
            serverId: SERVER_ID,
            label: "Empty Host",
            appearance: defaultHostAppearance(),
            lifecycle: {},
            connections: [
              {
                id: "conn-1",
                type: "directTcp",
                endpoint: "127.0.0.1:65432",
                useTls: false,
              },
            ],
            preferredConnectionId: "conn-1",
            createdAt: now,
            updatedAt: now,
          },
        ],
        { loaded: true },
      );
      useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
      // Cache miss: local read settled with no cached directory snapshot while first connection is still pending.
      useSessionStore.getState().markCachedDirectoryRestored(SERVER_ID);
    });

    expect(result.current.meta.isInitialLoad).toBe(true);

    // Opening the sidebar mounts the live producer; authoritative empty snapshot lands from daemon.
    active = true;
    rerender();
    act(() => {
      useSessionStore.getState().setHasHydratedWorkspaces(SERVER_ID, true);
    });

    expect(result.current.meta.isInitialLoad).toBe(false);
    const workspacesSection = result.current.visual.projection.sections.find(
      (s) => s.key === "section:workspaces",
    );
    expect(workspacesSection?.body).toEqual([{ kind: "empty", view: "addOrImport" }]);
  });

  it("waits for every registered host's local cache restore before detaching cold-hidden priming", () => {
    const now = "2026-12-10T00:00:00.000Z";
    act(() => {
      setHostProfiles(
        [
          {
            serverId: SERVER_ID,
            label: "Host Alpha",
            appearance: defaultHostAppearance(),
            lifecycle: {},
            connections: [],
            preferredConnectionId: null,
            createdAt: now,
            updatedAt: now,
          },
          {
            serverId: SERVER_ID_B,
            label: "Host Beta",
            appearance: defaultHostAppearance(),
            lifecycle: {},
            connections: [],
            preferredConnectionId: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
        { loaded: true },
      );
      useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
      useSessionStore.getState().initializeSession(SERVER_ID_B, null as unknown as DaemonClient);
    });

    const { result } = renderHook(
      () => ({
        meta: useSidebarListMeta(),
        visual: useSidebarVisualSnapshot(),
      }),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <SidebarModelHarness active={false} keyboardNavigationActive={false}>
            {children}
          </SidebarModelHarness>
        ),
      },
    );

    // Host A finishes its SQLite restore before Host B.
    act(() => {
      seedSessionWorkspaces(
        SERVER_ID,
        new Map([
          [
            "ws-a",
            makeWorkspace({ id: "ws-a", projectId: "prj-a", projectDisplayName: "Project A" }),
          ],
        ]),
      );
      useSessionStore.getState().setHasWorkspaceDirectorySnapshot(SERVER_ID, true);
      useSessionStore.getState().markCachedDirectoryRestored(SERVER_ID);
    });
    expect(result.current.meta.isInitialLoad).toBe(false);
    expect(collectVisibleKeys(result.current.visual.projection.sections, null)).toEqual([
      `${SERVER_ID}:ws-a`,
    ]);

    // Host B finishes its SQLite restore shortly afterward; priming must still capture it.
    act(() => {
      seedSessionWorkspaces(
        SERVER_ID_B,
        new Map([
          [
            "ws-b",
            makeWorkspace({ id: "ws-b", projectId: "prj-b", projectDisplayName: "Project B" }),
          ],
        ]),
      );
      useSessionStore.getState().setHasWorkspaceDirectorySnapshot(SERVER_ID_B, true);
      useSessionStore.getState().markCachedDirectoryRestored(SERVER_ID_B);
    });

    expect(collectVisibleKeys(result.current.visual.projection.sections, null)).toEqual([
      `${SERVER_ID}:ws-a`,
      `${SERVER_ID_B}:ws-b`,
    ]);
  });

  it("still primes the first paired host after starting with zero hosts", () => {
    const now = "2026-12-10T00:00:00.000Z";
    act(() => {
      setHostProfiles([], { loaded: true });
    });

    const { result } = renderHook(
      () => ({
        meta: useSidebarListMeta(),
        visual: useSidebarVisualSnapshot(),
      }),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <SidebarModelHarness active={false} keyboardNavigationActive={false}>
            {children}
          </SidebarModelHarness>
        ),
      },
    );

    expect(result.current.meta.isInitialLoad).toBe(false);

    act(() => {
      setHostProfiles(
        [
          {
            serverId: SERVER_ID,
            label: "First Host",
            appearance: defaultHostAppearance(),
            lifecycle: {},
            connections: [],
            preferredConnectionId: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
        { loaded: true },
      );
      useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
      seedSessionWorkspaces(
        SERVER_ID,
        new Map([
          [
            "ws-first",
            makeWorkspace({ id: "ws-first", projectId: "prj-1", projectDisplayName: "Project 1" }),
          ],
        ]),
      );
      useSessionStore.getState().setHasHydratedWorkspaces(SERVER_ID, true);
      useSessionStore.getState().markCachedDirectoryRestored(SERVER_ID);
    });

    expect(collectVisibleKeys(result.current.visual.projection.sections, null)).toEqual([
      `${SERVER_ID}:ws-first`,
    ]);
  });

  it("acquires directory demand and hands off to SidebarShortcutProducer when hidden with hardware keyboard on a cold cache miss", () => {
    const now = "2026-12-10T00:00:00.000Z";
    act(() => {
      setHostProfiles(
        [
          {
            serverId: SERVER_ID,
            label: "Keyboard Host",
            appearance: defaultHostAppearance(),
            lifecycle: {},
            connections: [],
            preferredConnectionId: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
        { loaded: true },
      );
      useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
    });

    let visualRenders = 0;
    const { result } = renderHook(
      () => {
        visualRenders += 1;
        return {
          model: useSidebarModel(),
          meta: useSidebarListMeta(),
          visual: useSidebarVisualSnapshot(),
        };
      },
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <SidebarModelHarness active={false} keyboardNavigationActive>
            {children}
          </SidebarModelHarness>
        ),
      },
    );

    // Local cache misses and settles: visual producer detaches, shortcut producer takes over.
    act(() => {
      useSessionStore.getState().markCachedDirectoryRestored(SERVER_ID);
    });

    // When live workspaces arrive, shortcut targets populate while visual snapshot stays detached!
    const detachedVisual = result.current.visual;
    visualRenders = 0;
    act(() => {
      seedSessionWorkspaces(
        SERVER_ID,
        new Map([
          ["ws-kb", makeWorkspace({ id: "ws-kb", projectId: "prj-1", projectDisplayName: "KB" })],
        ]),
      );
      useSessionStore.getState().setHasHydratedWorkspaces(SERVER_ID, true);
    });
    expect(result.current.model.shortcutModel.shortcutTargets).toEqual([
      { serverId: SERVER_ID, workspaceId: "ws-kb" },
    ]);
    expect(result.current.visual).toBe(detachedVisual);
    expect(visualRenders).toBe(1);
  });

  it("detaches hidden visual producer after an offline cache miss while holding loading state (not empty CTA)", () => {
    const now = "2026-12-10T00:00:00.000Z";
    act(() => {
      setHostProfiles(
        [
          {
            serverId: SERVER_ID,
            label: "Offline Host",
            appearance: defaultHostAppearance(),
            lifecycle: {},
            connections: [],
            preferredConnectionId: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
        { loaded: true },
      );
      useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
      // Local cache misses and settles with no snapshot yet.
      useSessionStore.getState().markCachedDirectoryRestored(SERVER_ID);
    });

    let visualRenders = 0;
    const { result } = renderHook(
      () => {
        visualRenders += 1;
        return {
          meta: useSidebarListMeta(),
          visual: useSidebarVisualSnapshot(),
        };
      },
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <SidebarModelHarness active={false} keyboardNavigationActive={false}>
            {children}
          </SidebarModelHarness>
        ),
      },
    );

    // Holds loading state (NOT addOrImport!) until live directory data confirms emptiness or rows.
    expect(result.current.meta.isInitialLoad).toBe(true);
    const workspacesSection = result.current.visual.projection.sections.find(
      (s) => s.key === "section:workspaces",
    );
    expect(workspacesSection?.body).toEqual([{ kind: "empty", view: "loading" }]);

    // Producer detached after local restore: hidden view-store/session changes cause 0 renders.
    visualRenders = 0;
    act(() => {
      useSidebarViewStore.getState().setGroupMode("status");
    });
    expect(visualRenders).toBe(0);
  });

  it("shows usable cached rows from Host A immediately even when Host B is offline with a cache miss, then detaches", () => {
    const now = "2026-12-10T00:00:00.000Z";
    act(() => {
      setHostProfiles(
        [
          {
            serverId: SERVER_ID,
            label: "Host A",
            appearance: defaultHostAppearance(),
            lifecycle: {},
            connections: [],
            preferredConnectionId: null,
            createdAt: now,
            updatedAt: now,
          },
          {
            serverId: SERVER_ID_B,
            label: "Host B Offline",
            appearance: defaultHostAppearance(),
            lifecycle: {},
            connections: [],
            preferredConnectionId: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
        { loaded: true },
      );
      useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
      useSessionStore.getState().initializeSession(SERVER_ID_B, null as unknown as DaemonClient);
    });

    let visualRenders = 0;
    const { result } = renderHook(
      () => {
        visualRenders += 1;
        return {
          meta: useSidebarListMeta(),
          visual: useSidebarVisualSnapshot(),
        };
      },
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <SidebarModelHarness active={false} keyboardNavigationActive={false}>
            {children}
          </SidebarModelHarness>
        ),
      },
    );

    // Host A restores cached workspaces; Host B's local cache misses.
    act(() => {
      seedSessionWorkspaces(
        SERVER_ID,
        new Map([
          ["ws-a", makeWorkspace({ id: "ws-a", projectId: "prj-a", projectDisplayName: "Alpha" })],
        ]),
      );
      useSessionStore.getState().setHasWorkspaceDirectorySnapshot(SERVER_ID, true);
      useSessionStore.getState().markCachedDirectoryRestored(SERVER_ID);
      useSessionStore.getState().markCachedDirectoryRestored(SERVER_ID_B);
    });

    expect(result.current.meta.isInitialLoad).toBe(false);
    expect(collectVisibleKeys(result.current.visual.projection.sections, null)).toEqual([
      `${SERVER_ID}:ws-a`,
    ]);

    // Closed producer detached once both local cache reads settled (does not leak waiting on Host B).
    visualRenders = 0;
    act(() => {
      seedSessionWorkspaces(
        SERVER_ID,
        new Map([
          [
            "ws-a",
            makeWorkspace({
              id: "ws-a",
              projectId: "prj-a",
              projectDisplayName: "Alpha",
              status: "running",
            }),
          ],
        ]),
      );
    });
    expect(visualRenders).toBe(0);
  });

  it("stays detached on close after filtering to an offline cache-miss host while open", () => {
    const now = "2026-12-10T00:00:00.000Z";
    act(() => {
      setHostProfiles(
        [
          {
            serverId: SERVER_ID,
            label: "Host A",
            appearance: defaultHostAppearance(),
            lifecycle: {},
            connections: [],
            preferredConnectionId: null,
            createdAt: now,
            updatedAt: now,
          },
          {
            serverId: SERVER_ID_B,
            label: "Host B Offline",
            appearance: defaultHostAppearance(),
            lifecycle: {},
            connections: [],
            preferredConnectionId: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
        { loaded: true },
      );
      useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
      useSessionStore.getState().initializeSession(SERVER_ID_B, null as unknown as DaemonClient);
      seedSessionWorkspaces(
        SERVER_ID,
        new Map([
          ["ws-a", makeWorkspace({ id: "ws-a", projectId: "prj-a", projectDisplayName: "Alpha" })],
        ]),
      );
      useSessionStore.getState().setHasWorkspaceDirectorySnapshot(SERVER_ID, true);
      useSessionStore.getState().markCachedDirectoryRestored(SERVER_ID);
      useSessionStore.getState().markCachedDirectoryRestored(SERVER_ID_B);
    });

    let active = true;
    let visualRenders = 0;
    const { result, rerender } = renderHook(
      () => {
        visualRenders += 1;
        return {
          meta: useSidebarListMeta(),
          visual: useSidebarVisualSnapshot(),
        };
      },
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <SidebarModelHarness active={active} keyboardNavigationActive={false}>
            {children}
          </SidebarModelHarness>
        ),
      },
    );

    // Filter to unhydrated cache-miss Host B while open -> in-list loading skeleton (not empty CTA).
    act(() => {
      useSidebarViewStore.getState().toggleHostFilter(SERVER_ID_B);
    });
    expect(result.current.meta.isInitialLoad).toBe(true);
    expect(
      result.current.visual.projection.sections.find((s) => s.key === "section:workspaces")?.body,
    ).toEqual([{ kind: "empty", view: "loading" }]);

    // Closing the drawer detaches the visual producer cleanly (0 renders on subsequent store churn).
    active = false;
    rerender();
    visualRenders = 0;
    act(() => {
      useSidebarViewStore.getState().setGroupMode("status");
    });
    expect(visualRenders).toBe(0);
    act(() => {
      useSidebarViewStore.getState().clearHostFilters();
    });
  });

  it("wakes strictly 2 selected rows on workspace switch with 0 visualStore updates, including while active=false", () => {
    const routeStore = createMemoryRouteLocationStore(`/h/${SERVER_ID}/workspace/ws-1`);
    act(() => {
      seedTwoProjects();
      useSessionStore.getState().setWorkspaces(
        SERVER_ID,
        new Map([
          [
            "ws-1",
            makeWorkspace({ id: "ws-1", projectId: "prj-1", projectDisplayName: "Project 1" }),
          ],
          [
            "ws-2",
            makeWorkspace({ id: "ws-2", projectId: "prj-1", projectDisplayName: "Project 1" }),
          ],
          [
            "ws-3",
            makeWorkspace({ id: "ws-3", projectId: "prj-2", projectDisplayName: "Project 2" }),
          ],
        ]),
      );
    });

    let activeProp = true;
    let visualRenders = 0;
    const rowRenders = { ws1: 0, ws2: 0, ws3: 0 };
    const rowSelected = { ws1: false, ws2: false, ws3: false };

    const VisualObserver = memo(function VisualObserver() {
      useSidebarVisualSnapshot();
      visualRenders += 1;
      return null;
    });
    const RowProbe = memo(function RowProbe({
      workspaceKey,
      slot,
    }: {
      workspaceKey: string;
      slot: "ws1" | "ws2" | "ws3";
    }) {
      rowSelected[slot] = useIsSidebarRowSelected(workspaceKey);
      rowRenders[slot] += 1;
      return null;
    });

    const { rerender } = renderHook(() => null, {
      wrapper: ({ children }: { children: ReactNode }) => (
        <RouteLocationProvider store={routeStore}>
          <SidebarModelHarness active={activeProp} keyboardNavigationActive={false}>
            <VisualObserver />
            <RowProbe workspaceKey={`${SERVER_ID}:ws-1`} slot="ws1" />
            <RowProbe workspaceKey={`${SERVER_ID}:ws-2`} slot="ws2" />
            <RowProbe workspaceKey={`${SERVER_ID}:ws-3`} slot="ws3" />
            {children}
          </SidebarModelHarness>
        </RouteLocationProvider>
      ),
    });

    expect(rowSelected).toEqual({ ws1: true, ws2: false, ws3: false });

    // Switch while active=true: strictly ws-1 and ws-2 re-render; ws-3 and visualStore render 0 times.
    visualRenders = 0;
    rowRenders.ws1 = 0;
    rowRenders.ws2 = 0;
    rowRenders.ws3 = 0;
    act(() => {
      routeStore.setPathname(`/h/${SERVER_ID}/workspace/ws-2`);
    });

    expect(rowSelected).toEqual({ ws1: false, ws2: true, ws3: false });
    expect(visualRenders).toBe(0);
    expect(rowRenders).toEqual({ ws1: 1, ws2: 1, ws3: 0 });

    // Close mobile sidebar (active=false), then navigate ws-2 -> ws-3: still updates strictly 2 rows offscreen!
    activeProp = false;
    rerender();
    visualRenders = 0;
    rowRenders.ws1 = 0;
    rowRenders.ws2 = 0;
    rowRenders.ws3 = 0;
    act(() => {
      routeStore.setPathname(`/h/${SERVER_ID}/workspace/ws-3`);
    });

    expect(rowSelected).toEqual({ ws1: false, ws2: false, ws3: true });
    expect(visualRenders).toBe(0);
    expect(rowRenders).toEqual({ ws1: 0, ws2: 1, ws3: 1 });
  });

  it("isolates in-place entry updates to 1 row with 0 visualStore updates and wakes 0 unchanged rows on idle reopen", () => {
    act(() => {
      seedTwoProjects();
    });

    let activeProp = true;
    let visualRenders = 0;
    let ws1Renders = 0;
    let ws2Renders = 0;
    let latestWs2Name = "";

    const VisualObserver = memo(function VisualObserver() {
      useSidebarVisualSnapshot();
      visualRenders += 1;
      return null;
    });
    const EntryProbe = memo(function EntryProbe({ workspaceKey }: { workspaceKey: string }) {
      const entry = useSidebarWorkspaceEntry(workspaceKey);
      if (workspaceKey.endsWith(":ws-1")) {
        ws1Renders += 1;
      } else {
        ws2Renders += 1;
        latestWs2Name = entry?.name ?? "";
      }
      return null;
    });

    const { rerender } = renderHook(() => null, {
      wrapper: ({ children }: { children: ReactNode }) => (
        <SidebarModelHarness active={activeProp} keyboardNavigationActive={false}>
          <VisualObserver />
          <EntryProbe workspaceKey={`${SERVER_ID}:ws-1`} />
          <EntryProbe workspaceKey={`${SERVER_ID}:ws-2`} />
          {children}
        </SidebarModelHarness>
      ),
    });

    expect(latestWs2Name).toBe("ws-1");

    // In-place diffStat + title update on ws-2: 0 visualStore renders, 0 ws-1 renders, 1 ws-2 render.
    visualRenders = 0;
    ws1Renders = 0;
    ws2Renders = 0;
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
              name: "ws-2-renamed",
              diffStat: { additions: 5, deletions: 1 },
            }),
          ],
        ]),
      );
    });

    expect(latestWs2Name).toBe("ws-2-renamed");
    expect(visualRenders).toBe(0);
    expect(ws1Renders).toBe(0);
    expect(ws2Renders).toBe(1);

    // Hide and reopen with no changes: previousEntriesRef seeds from entriesStore -> 0 row renders!
    activeProp = false;
    rerender();
    visualRenders = 0;
    ws1Renders = 0;
    ws2Renders = 0;
    activeProp = true;
    rerender();

    expect(visualRenders).toBe(0);
    expect(ws1Renders).toBe(0);
    expect(ws2Renders).toBe(0);

    // Subsequent update after reopen stays converged: ws-1 still renders 0 times!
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
              name: "ws-2-after-reopen",
            }),
          ],
        ]),
      );
    });
    expect(latestWs2Name).toBe("ws-2-after-reopen");
    expect(visualRenders).toBe(0);
    expect(ws1Renders).toBe(0);
    expect(ws2Renders).toBe(1);
  });

  it("reads shortcut badge numbers from shortcutStore without waking visualStore or unbadged rows", () => {
    const workspaces = new Map(
      Array.from({ length: 10 }, (_, index) => [
        `ws-${index + 1}`,
        makeWorkspace({
          id: `ws-${index + 1}`,
          name: `Workspace ${String(index + 1).padStart(2, "0")}`,
          projectId: "prj-1",
          projectDisplayName: "Project 1",
          createdAt: new Date(Date.UTC(2026, 0, 20 - index)),
        }),
      ]),
    );
    act(() => {
      seedTwoProjects();
      seedSessionWorkspaces(SERVER_ID, workspaces);
    });

    let visualRenders = 0;
    const renders = { first: 0, ninth: 0, tenth: 0 };
    const badges: { first: number | null; ninth: number | null; tenth: number | null } = {
      first: null,
      ninth: null,
      tenth: null,
    };
    const VisualObserver = memo(function VisualObserver() {
      useSidebarVisualSnapshot();
      visualRenders += 1;
      return null;
    });
    const ShortcutProbe = memo(function ShortcutProbe({
      workspaceKey,
      slot,
    }: {
      workspaceKey: string;
      slot: "first" | "ninth" | "tenth";
    }) {
      badges[slot] = useSidebarRowShortcut(workspaceKey);
      renders[slot] += 1;
      return null;
    });

    renderHook(() => null, {
      wrapper: ({ children }: { children: ReactNode }) => (
        <SidebarModelHarness active keyboardNavigationActive={false}>
          <VisualObserver />
          <ShortcutProbe workspaceKey={`${SERVER_ID}:ws-1`} slot="first" />
          <ShortcutProbe workspaceKey={`${SERVER_ID}:ws-9`} slot="ninth" />
          <ShortcutProbe workspaceKey={`${SERVER_ID}:ws-10`} slot="tenth" />
          {children}
        </SidebarModelHarness>
      ),
    });

    expect(badges).toEqual({ first: null, ninth: null, tenth: null });

    // Hold Cmd/Alt: strictly badged rows (<=9) render; unbadged 10th row and visualStore render 0 times!
    visualRenders = 0;
    renders.first = 0;
    renders.ninth = 0;
    renders.tenth = 0;
    act(() => {
      useKeyboardShortcutsStore.setState({ showShortcutBadges: true });
    });

    expect(badges).toEqual({ first: 1, ninth: 9, tenth: null });
    expect(visualRenders).toBe(0);
    expect(renders).toEqual({ first: 1, ninth: 1, tenth: 0 });

    // Unrelated keyboard store churn (e.g. Command Center open) wakes 0 rows.
    renders.first = 0;
    renders.ninth = 0;
    renders.tenth = 0;
    act(() => {
      useKeyboardShortcutsStore.setState({ commandCenterOpen: true });
    });
    expect(renders).toEqual({ first: 0, ninth: 0, tenth: 0 });

    // Release Cmd/Alt: strictly badged rows render; unbadged 10th row still renders 0 times!
    act(() => {
      useKeyboardShortcutsStore.setState({ showShortcutBadges: false, commandCenterOpen: false });
    });
    expect(badges).toEqual({ first: null, ninth: null, tenth: null });
    expect(visualRenders).toBe(0);
    expect(renders).toEqual({ first: 1, ninth: 1, tenth: 0 });
  });
});
