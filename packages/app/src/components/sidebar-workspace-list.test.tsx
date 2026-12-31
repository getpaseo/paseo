/**
 * @vitest-environment jsdom
 */
import { act } from "@testing-library/react";
import {
  createWorkspaceVisibilityPolicy,
  partitionSidebarGroupRows,
  resolveSidebarGroupVisibility,
  type SidebarGroupVisibilityPolicy,
} from "@/components/sidebar/sidebar-group-visibility";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { WorkspaceScriptPayload } from "@getpaseo/protocol/messages";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React from "react";
import type { ReactElement } from "react";
import { createProjectViewKey } from "@/projects/workspace-structure";

vi.hoisted(() => {
  (globalThis as unknown as { __DEV__: boolean }).__DEV__ = false;
});

import {
  createMemoryRouteLocationStore,
  RouteLocationProvider,
  type MemoryRouteLocationStore,
} from "@/navigation/route-location";

import {
  createSidebarWorkspaceEntry,
  type SidebarProjectEntry,
} from "@/hooks/use-sidebar-workspaces-list";
import { useSidebarWorkspacesList } from "@/hooks/use-sidebar-workspaces-list";
import {
  getHostRuntimeStore,
  type HostRuntimeController,
  type HostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import type { HostProfile } from "@/types/host-connection";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { seedRuntimeWorkspaces } from "@/test/seed-session";
import { useSidebarOrderStore } from "@/stores/sidebar-order-store";
import { useWorkspaceFields } from "@/stores/session-store-hooks";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { defaultHostAppearance } from "@/hosts/appearance";
import { Platform } from "react-native";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { IOS_TEARDOWN_GRACE_MS, useMenuState } from "@/components/ui/menu/menu-context";

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn().mockResolvedValue(null),
    setItem: vi.fn().mockResolvedValue(undefined),
    removeItem: vi.fn().mockResolvedValue(undefined),
  },
}));

const SERVER_ID = "sidebar-render-count";

interface RenderCounts {
  frame: number;
  headers: Record<string, number>;
  rows: Record<string, number>;
  projectSelection: Record<string, number>;
  rowSelection: Record<string, number>;
}

const runningScript: WorkspaceScriptPayload = {
  scriptName: "web",
  type: "service",
  hostname: "web.paseo.localhost",
  port: 3000,
  proxyUrl: "http://web.paseo.localhost:6767",
  lifecycle: "running",
  health: "healthy",
  exitCode: null,
  terminalId: null,
};

function workspace(input: {
  id: string;
  projectId: string;
  projectDisplayName: string;
  name: string;
  status?: WorkspaceDescriptor["status"];
  scripts?: WorkspaceDescriptor["scripts"];
}): WorkspaceDescriptor {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id: input.id,
    projectId: input.projectId,
    projectDisplayName: input.projectDisplayName,
    projectRootPath: `/repo/${input.projectId}`,
    workspaceDirectory: `/repo/${input.projectId}/${input.id}`,
    projectKind: "git",
    workspaceKind: input.name === "main" ? "local_checkout" : "worktree",
    name: input.name,
    status: input.status ?? "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: input.scripts ?? [],
  };
}

function createWorkspaces(): WorkspaceDescriptor[] {
  return [
    workspace({
      id: "a-main",
      projectId: "project-a",
      projectDisplayName: "Project A",
      name: "main",
      scripts: [runningScript],
    }),
    workspace({
      id: "a-one",
      projectId: "project-a",
      projectDisplayName: "Project A",
      name: "one",
    }),
    workspace({
      id: "a-two",
      projectId: "project-a",
      projectDisplayName: "Project A",
      name: "two",
    }),
    workspace({
      id: "b-main",
      projectId: "project-b",
      projectDisplayName: "Project B",
      name: "main",
    }),
    workspace({
      id: "b-one",
      projectId: "project-b",
      projectDisplayName: "Project B",
      name: "one",
    }),
    workspace({
      id: "b-two",
      projectId: "project-b",
      projectDisplayName: "Project B",
      name: "two",
    }),
  ];
}

function makeHost(): HostProfile {
  const now = "2026-04-19T00:00:00.000Z";
  return {
    serverId: SERVER_ID,
    label: "Render Count Host",
    appearance: defaultHostAppearance(),
    lifecycle: {},
    connections: [],
    preferredConnectionId: null,
    createdAt: now,
    updatedAt: now,
  };
}

function setHostProfiles(hosts: HostProfile[]): void {
  (
    getHostRuntimeStore() as unknown as {
      setHostsAndSync: (hosts: HostProfile[]) => void;
    }
  ).setHostsAndSync(hosts);
}

function initializeSidebarState(workspaces: WorkspaceDescriptor[]): void {
  act(() => {
    setHostProfiles([makeHost()]);
    useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
    seedRuntimeWorkspaces(SERVER_ID, new Map(workspaces.map((entry) => [entry.id, entry])));
    useSessionStore.getState().setHasHydratedWorkspaces(SERVER_ID, true);
    useSidebarOrderStore.setState({
      projectOrder: ["project-a", "project-b"],
    });
  });
}

function resetCounts(counts: RenderCounts): void {
  counts.frame = 0;
  counts.headers = {};
  counts.rows = {};
  counts.projectSelection = {};
  counts.rowSelection = {};
}

function incrementRecord(record: Record<string, number>, key: string): void {
  record[key] = (record[key] ?? 0) + 1;
}

function ProjectHeaderProbe({
  project,
  counts,
}: {
  project: SidebarProjectEntry;
  counts: RenderCounts;
}): null {
  incrementRecord(counts.headers, project.viewKey);
  return null;
}

function WorkspaceRowProbe({
  serverId,
  workspaceId,
  counts,
}: {
  serverId: string;
  workspaceId: string;
  counts: RenderCounts;
}): null {
  const workspaceEntry = useWorkspaceFields(serverId, workspaceId, (entry) =>
    createSidebarWorkspaceEntry({ serverId, workspace: entry }),
  );
  if (workspaceEntry) {
    incrementRecord(counts.rows, workspaceEntry.workspaceId);
  }
  return null;
}

function ProjectActiveProbe({
  serverId,
  project,
  counts,
}: {
  serverId: string;
  project: SidebarProjectEntry;
  counts: RenderCounts;
}): null {
  const activeSelection = useActiveWorkspaceSelection();
  const isActive =
    activeSelection?.serverId === serverId &&
    project.workspaces.some((entry) => entry.workspaceId === activeSelection.workspaceId);
  void isActive;
  incrementRecord(counts.projectSelection, project.viewKey);
  return null;
}

function WorkspaceSelectionProbe({
  serverId,
  workspaceId,
  counts,
}: {
  serverId: string;
  workspaceId: string;
  counts: RenderCounts;
}): null {
  const activeSelection = useActiveWorkspaceSelection();
  const selected =
    activeSelection?.serverId === serverId && activeSelection.workspaceId === workspaceId;
  void selected;
  incrementRecord(counts.rowSelection, workspaceId);
  return null;
}

function SidebarFrameProbe({ counts }: { counts: RenderCounts }): ReactElement {
  counts.frame += 1;
  const { projects } = useSidebarWorkspacesList({ hostFilters: [SERVER_ID] });

  return (
    <>
      {projects.map((project) => (
        <div key={project.viewKey}>
          <ProjectHeaderProbe project={project} counts={counts} />
          <ProjectActiveProbe serverId={SERVER_ID} project={project} counts={counts} />
          {project.workspaces.map((entry) => (
            <React.Fragment key={entry.workspaceKey}>
              <WorkspaceRowProbe
                serverId={entry.serverId}
                workspaceId={entry.workspaceId}
                counts={counts}
              />
              <WorkspaceSelectionProbe
                serverId={entry.serverId}
                workspaceId={entry.workspaceId}
                counts={counts}
              />
            </React.Fragment>
          ))}
        </div>
      ))}
    </>
  );
}

function getHostController(): HostRuntimeController {
  const controllers = (
    getHostRuntimeStore() as unknown as {
      controllers: Map<string, HostRuntimeController>;
    }
  ).controllers;
  const controller = controllers.get(SERVER_ID);
  if (!controller) {
    throw new Error("Host runtime controller was not initialized");
  }
  return controller;
}

function updateControllerSnapshot(
  patch: Partial<Omit<HostRuntimeSnapshot, "serverId" | "clientGeneration">>,
): void {
  (
    getHostController() as unknown as {
      updateSnapshot: (
        patch: Partial<Omit<HostRuntimeSnapshot, "serverId" | "clientGeneration">>,
      ) => void;
    }
  ).updateSnapshot(patch);
}

async function renderProbe(
  counts: RenderCounts,
  routeStore: MemoryRouteLocationStore,
): Promise<{ root: Root; container: HTMLElement }> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    renderSidebarFrame(root, counts, routeStore);
  });
  resetCounts(counts);
  return { root, container };
}

function renderSidebarFrame(
  root: Root,
  counts: RenderCounts,
  routeStore: MemoryRouteLocationStore,
) {
  root.render(
    <RouteLocationProvider store={routeStore}>
      <SidebarFrameProbe counts={counts} />
    </RouteLocationProvider>,
  );
}

describe("sidebar workspace render isolation", () => {
  let root: Root | null = null;
  let container: HTMLElement | null = null;
  let routeStore: MemoryRouteLocationStore;

  beforeEach(async () => {
    routeStore = createMemoryRouteLocationStore("/");
    initializeSidebarState(createWorkspaces());
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
    }
    root = null;
    container?.remove();
    container = null;
    act(() => {
      setHostProfiles([]);
      useSessionStore.getState().clearSession(SERVER_ID);
      useSidebarOrderStore.setState({
        projectOrder: [],
      });
    });
  });

  it("re-renders only the changed workspace row for a status update", async () => {
    const counts: RenderCounts = {
      frame: 0,
      headers: {},
      rows: {},
      projectSelection: {},
      rowSelection: {},
    };
    ({ root, container } = await renderProbe(counts, routeStore));

    act(() => {
      useSessionStore.getState().mergeWorkspaces(SERVER_ID, [
        {
          ...createWorkspaces()[1],
          status: "running",
        },
      ]);
    });

    expect(counts.frame).toBe(0);
    expect(counts.headers).toEqual({});
    expect(counts.rows).toEqual({ "a-one": 1 });
  });

  it("does not re-render the sidebar for a host-runtime probe tick with no content change", async () => {
    const counts: RenderCounts = {
      frame: 0,
      headers: {},
      rows: {},
      projectSelection: {},
      rowSelection: {},
    };
    ({ root, container } = await renderProbe(counts, routeStore));

    act(() => {
      const probeByConnectionId = getHostController().getSnapshot().probeByConnectionId;
      updateControllerSnapshot({
        probeByConnectionId: new Map(probeByConnectionId),
      });
    });

    expect(counts).toEqual({
      frame: 0,
      headers: {},
      rows: {},
      projectSelection: {},
      rowSelection: {},
    });
  });

  it("updates active selection probes from the active workspace route", async () => {
    const counts: RenderCounts = {
      frame: 0,
      headers: {},
      rows: {},
      projectSelection: {},
      rowSelection: {},
    };

    routeStore.setPathname(`/h/${SERVER_ID}/workspace/a-one`);
    ({ root, container } = await renderProbe(counts, routeStore));

    act(() => {
      routeStore.setPathname(`/h/${SERVER_ID}/workspace/b-two`);
    });

    expect(counts.frame).toBe(0);
    expect(counts.projectSelection).toEqual({
      [createProjectViewKey({ kind: "equivalence", projectKey: "project-a" })]: 1,
      [createProjectViewKey({ kind: "equivalence", projectKey: "project-b" })]: 1,
    });
    expect(counts.rowSelection).toEqual({
      "a-main": 1,
      "a-one": 1,
      "a-two": 1,
      "b-main": 1,
      "b-one": 1,
      "b-two": 1,
    });
  });
});

describe("sidebar sorting from an iOS menu action", () => {
  const originalPlatform = Platform.OS;
  const originalPreferences = useSidebarViewStore.getState();
  const originalOrder = useSidebarOrderStore.getState();

  beforeEach(() => {
    Object.assign(Platform, { OS: "ios" });
    vi.useFakeTimers();
    useSidebarViewStore.setState({
      groupMode: "project",
      workspaceSort: "created",
      hostFilters: [],
    });
    const older = {
      ...createWorkspaces()[1],
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      lastUserMessageAt: new Date("2026-03-01T00:00:00.000Z"),
    };
    const newer = {
      ...createWorkspaces()[2],
      createdAt: new Date("2026-02-01T00:00:00.000Z"),
    };
    initializeSidebarState([older, newer]);
  });

  afterEach(() => {
    act(() => {
      setHostProfiles([]);
      useSessionStore.getState().clearSession(SERVER_ID);
      useSidebarOrderStore.setState(originalOrder);
      useSidebarViewStore.setState(originalPreferences);
    });
    vi.useRealTimers();
    Object.assign(Platform, { OS: originalPlatform });
  });

  it("applies delayed time-sort actions before the cached host sends server info", () => {
    const { result } = renderHook(() => ({
      list: useSidebarWorkspacesList(),
      menu: useMenuState({ defaultOpen: true }),
    }));
    const order = () => result.current.list.projects[0].workspaces.map((item) => item.workspaceId);

    expect(result.current.list.workspaceSortSupported).toBe(true);
    expect(order()).toEqual(["a-two", "a-one"]);

    const selectLastPrompt = () => {
      useSidebarViewStore.getState().setWorkspaceSort("lastPrompt");
    };
    act(() => result.current.menu.selectItem(selectLastPrompt, true));
    expect(result.current.menu.open).toBe(false);
    act(() => vi.advanceTimersByTime(IOS_TEARDOWN_GRACE_MS - 1));
    expect(order()).toEqual(["a-two", "a-one"]);
    act(() => vi.advanceTimersByTime(1));
    expect(order()).toEqual(["a-one", "a-two"]);

    act(() => result.current.menu.setOpen(true));
    const selectCreated = () => {
      useSidebarViewStore.getState().setWorkspaceSort("created");
    };
    act(() => result.current.menu.selectItem(selectCreated, true));
    act(() => vi.advanceTimersByTime(IOS_TEARDOWN_GRACE_MS));
    expect(order()).toEqual(["a-two", "a-one"]);
  });

  it("disables automatic sorting only after a host confirms missing timestamp support", () => {
    const { result } = renderHook(() => useSidebarWorkspacesList());
    expect(result.current.workspaceSortSupported).toBe(true);

    act(() =>
      useSessionStore.getState().updateSessionServerInfo(SERVER_ID, {
        serverId: SERVER_ID,
        hostname: "Older host",
        version: "0.8.0",
        features: {},
      }),
    );
    expect(result.current.workspaceSortSupported).toBe(false);
    expect(result.current.projects[0].workspaces.map((item) => item.workspaceId)).toEqual([
      "a-one",
      "a-two",
    ]);

    act(() => {
      useSidebarOrderStore
        .getState()
        .setWorkspaceOrder("project-a", [`${SERVER_ID}:a-two`, `${SERVER_ID}:a-one`]);
      useSidebarViewStore.getState().setWorkspaceSort("manual");
    });
    expect(result.current.projects[0].workspaces.map((item) => item.workspaceId)).toEqual([
      "a-two",
      "a-one",
    ]);
  });
});

describe("sidebar group visibility", () => {
  const entries = (statuses: WorkspaceDescriptor["status"][]) =>
    statuses.map((status, index) =>
      createSidebarWorkspaceEntry({
        serverId: SERVER_ID,
        workspace: workspace({
          id: `row-${index + 1}`,
          projectId: "project-a",
          projectDisplayName: "Project A",
          name: `Row ${index + 1}`,
          status,
        }),
      }),
    );
  type EntryItem = ReturnType<typeof createSidebarWorkspaceEntry>;
  const policy: SidebarGroupVisibilityPolicy<EntryItem> = {
    kind: "workspaces",
    getStatusBucket: (entry) => entry.statusBucket,
  };
  const selectRows = (
    items: readonly EntryItem[],
    options?: {
      expanded?: boolean;
      collapsed?: boolean;
      policy?: SidebarGroupVisibilityPolicy<EntryItem>;
    },
  ) => {
    const partitioned = partitionSidebarGroupRows({
      items,
      collapsed: options?.collapsed ?? false,
      expanded: options?.expanded ?? false,
      policy: options?.policy ?? policy,
      toRow: (entry) => ({ key: entry.workspaceKey, entry }),
      order: null,
      listTestID: "list",
      moreTestID: "more",
    });
    return resolveSidebarGroupVisibility(partitioned, null);
  };
  const names = (items: readonly { entry: EntryItem }[]) =>
    items.map((item) => item.entry.workspaceId);

  it.each([0, 7, 8])("limits %i Done rows to seven", (count) => {
    const items = entries(Array(count).fill("done"));
    const result = selectRows(items);
    expect(result.items.map((row) => row.entry)).toEqual(items.slice(0, 7));
    expect(result.more !== null).toBe(count > 7);
  });

  it.each(["needs_input", "failed", "attention", "running"] as const)(
    "keeps row twelve visible for %s without filling gaps",
    (status) => {
      const items = entries([...Array(11).fill("done"), status]);
      const result = selectRows(items);
      expect(names(result.items)).toEqual([
        "row-1",
        "row-2",
        "row-3",
        "row-4",
        "row-5",
        "row-6",
        "row-7",
        "row-12",
      ]);
      expect(result.items[7]?.entry).toBe(items[11]);
      expect(result.more).not.toBeNull();
    },
  );

  it("treats placements without a hydrated entry as Done", () => {
    const items = entries([...Array(8).fill("done"), "running", "done"]);
    const hydrated = new Map(items.slice(0, 9).map((item) => [item.workspaceKey, item]));
    for (const entriesByKey of [new Map(), hydrated]) {
      const result = selectRows(items, { policy: createWorkspaceVisibilityPolicy(entriesByKey) });
      expect(result.more).not.toBeNull();
      expect(names(result.items)).toEqual(
        entriesByKey.size === 0
          ? items.slice(0, 7).map((item) => item.workspaceId)
          : [...items.slice(0, 7).map((item) => item.workspaceId), "row-9"],
      );
    }
  });

  it("shows eight active rows once with no redundant toggle", () => {
    const items = entries([
      "running",
      "needs_input",
      "attention",
      "failed",
      "running",
      "attention",
      "needs_input",
      "failed",
    ]);
    const result = selectRows(items);
    expect(result.items.map((row) => row.entry)).toEqual(items);
    expect(result.more).toBeNull();
  });

  it("recomputes current ordered membership and retains reveal through status, order and size changes", () => {
    const items = entries([
      ...Array(7).fill("done"),
      "running",
      "done",
      "failed",
      "done",
      "attention",
    ]);
    const select = (rows: typeof items, expanded: boolean) => selectRows(rows, { expanded });
    expect(names(select(items, false).items)).toEqual([
      "row-1",
      "row-2",
      "row-3",
      "row-4",
      "row-5",
      "row-6",
      "row-7",
      "row-8",
      "row-10",
      "row-12",
    ]);
    expect(select(items, true).items.map((row) => row.entry)).toEqual(items);
    expect(
      select(
        items.map((item) => ({ ...item, statusBucket: "running" })),
        true,
      ).more,
    ).toBeNull();
    expect(select(items.slice(0, 3), true).more).toBeNull();
    expect(select(items.toReversed(), true).items.map((row) => row.entry)).toEqual(
      items.toReversed(),
    );
    expect(names(select(items.toReversed(), false).items)).toEqual([
      "row-12",
      "row-11",
      "row-10",
      "row-9",
      "row-8",
      "row-7",
      "row-6",
    ]);
    const newest = { ...items[0], workspaceId: "new", workspaceKey: "srv:new" };
    const withNewest = select([newest, ...items], false);
    expect(withNewest.items[0]?.entry).toBe(newest);
    expect(withNewest.items).toHaveLength(10);
  });

  it("follows effective pending creation, recovery and agent activity without changing Created order", () => {
    const items = entries(Array(12).fill("done"));
    const descriptor = workspace({
      id: "row-12",
      projectId: "project-a",
      projectDisplayName: "Project A",
      name: "Row 12",
    });
    const pending = {
      draftId: "draft",
      serverId: SERVER_ID,
      workspaceId: descriptor.id,
      agentId: null,
      clientMessageId: "message",
      text: "Create",
      timestamp: 1234,
      lifecycle: "active" as const,
    };
    const selectWithLast = (last: (typeof items)[number]) =>
      selectRows([...items.slice(0, 11), last]);
    expect(selectWithLast(items[11]).items).toHaveLength(7);
    const creating = createSidebarWorkspaceEntry({
      serverId: SERVER_ID,
      workspace: descriptor,
      pendingCreateAttempts: { draft: pending },
    });
    expect(creating.statusBucket).toBe("running");
    expect(names(selectWithLast(creating).items)).toEqual([
      ...items.slice(0, 7).map((item) => item.workspaceId),
      "row-12",
    ]);
    const abandoned = createSidebarWorkspaceEntry({
      serverId: SERVER_ID,
      workspace: descriptor,
      pendingCreateAttempts: { draft: { ...pending, lifecycle: "abandoned" } },
    });
    expect(selectWithLast(abandoned).items).toHaveLength(7);
    for (const status of ["running", "attention", "needs_input", "failed", "done"] as const) {
      const last = createSidebarWorkspaceEntry({
        serverId: SERVER_ID,
        workspace: descriptor,
        workspaceAgentActivity: new Map([
          [descriptor.id, { agentId: "agent", status, enteredAt: null }],
        ]),
      });
      expect(last.statusBucket).toBe(status);
      expect(names(selectWithLast(last).items)).toEqual(
        status === "done"
          ? items.slice(0, 7).map((item) => item.workspaceId)
          : [...items.slice(0, 7).map((item) => item.workspaceId), "row-12"],
      );
    }
  });

  it("preserves the twenty-row pinned policy regardless of status", () => {
    const items = entries(Array(21).fill("running"));
    const pinnedPolicy = { kind: "pinned" as const };
    const collapsed = selectRows(items, { policy: pinnedPolicy });
    expect(collapsed.items.map((row) => row.entry)).toEqual(items.slice(0, 20));
    expect(collapsed.more).not.toBeNull();
    const expanded = selectRows(items, { expanded: true, policy: pinnedPolicy });
    expect(expanded.items.map((row) => row.entry)).toEqual(items);
  });
});
