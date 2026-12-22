import { useMemo, useRef } from "react";
import { shallow } from "zustand/shallow";
import { useStoreWithEqualityFn } from "zustand/traditional";
import type {
  SidebarProjectEntry,
  SidebarWorkspacePlacement,
} from "@/hooks/use-sidebar-workspaces-list";
import { applyStoredOrdering } from "@/hooks/sidebar-workspaces-view-model";
import { selectHostFeature, useHostFeatureMap } from "@/runtime/host-features";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { compareCodeUnits, planPinSortKeys } from "@/utils/pin-sort-key";
import { hasVisibleOrderChanged, mergeWithRemainder } from "@/utils/sidebar-reorder";

type WorkspacePin = Pick<WorkspaceDescriptor, "pinnedAt" | "pinnedSortKey">;

type Pin = Pick<SidebarWorkspacePlacement, "workspaceKey" | "serverId" | "workspaceId">;

export interface PinnedSidebarKeys {
  pinnedWorkspaceKeys: string[];
  // workspaceKey -> pinnedAt ISO string, used to order by recency.
  pinnedAtByKey: Record<string, string>;
  /** Only hosts that sync their pins supply a shared key, falling back to pinnedAt. */
  pinnedSortKeyByKey?: Record<string, string>;
}

export interface PinnedSidebarGroups {
  // Individually pinned chats, hoisted into the Pinned section and removed from their
  // project below.
  pinnedChats: SidebarWorkspacePlacement[];
  // Everything else, with pinned chats removed. Feeds the draggable project list.
  unpinnedProjects: SidebarProjectEntry[];
  // Workspaces that belong to no project, with pinned chats removed. Feeds the No project group.
  unpinnedUnownedWorkspaces: SidebarWorkspacePlacement[];
}

/** What the sidebar can pin from: each project's workspaces and the ones with no project. */
export interface PinnableSidebarWorkspaces {
  projects: SidebarProjectEntry[];
  unownedWorkspaces: SidebarWorkspacePlacement[];
}

function eachPinnableWorkspace(input: PinnableSidebarWorkspaces): SidebarWorkspacePlacement[] {
  return [...input.projects.flatMap((project) => project.workspaces), ...input.unownedWorkspaces];
}

function projectWithoutPinnedWorkspaces(
  project: SidebarProjectEntry,
  pinnedWorkspaceKeys: ReadonlySet<string>,
): SidebarProjectEntry {
  const workspaces = project.workspaces.filter(
    (workspace) => !pinnedWorkspaceKeys.has(workspace.workspaceKey),
  );
  // Keep the project even when every chat moved to Pinned. The project row owns
  // its settings and new-workspace actions; chats are not its ownership boundary.
  return workspaces.length === project.workspaces.length ? project : { ...project, workspaces };
}

function buildPinnedSidebarKeys(
  placements: readonly Pin[],
  synced: ReadonlyMap<string, boolean>,
  workspaceMaps: ReadonlyMap<string, ReadonlyMap<string, WorkspacePin>>,
): PinnedSidebarKeys {
  const pinnedWorkspaceKeys: string[] = [];
  const pinnedAtByKey: Record<string, string> = {};
  const pinnedSortKeyByKey: Record<string, string> = {};

  for (const placement of placements) {
    const workspace = workspaceMaps.get(placement.serverId)?.get(placement.workspaceId);
    if (workspace?.pinnedAt) {
      pinnedWorkspaceKeys.push(placement.workspaceKey);
      pinnedAtByKey[placement.workspaceKey] = workspace.pinnedAt;
      if (synced.get(placement.serverId)) {
        pinnedSortKeyByKey[placement.workspaceKey] = workspace.pinnedSortKey ?? workspace.pinnedAt;
      }
    }
  }
  return { pinnedWorkspaceKeys, pinnedAtByKey, pinnedSortKeyByKey };
}

function arePinnedSidebarKeysEqual(left: PinnedSidebarKeys, right: PinnedSidebarKeys): boolean {
  if (left.pinnedWorkspaceKeys.length !== right.pinnedWorkspaceKeys.length) {
    return false;
  }
  for (let index = 0; index < left.pinnedWorkspaceKeys.length; index += 1) {
    const workspaceKey = left.pinnedWorkspaceKeys[index];
    if (
      workspaceKey !== right.pinnedWorkspaceKeys[index] ||
      (workspaceKey &&
        left.pinnedSortKeyByKey?.[workspaceKey] !== right.pinnedSortKeyByKey?.[workspaceKey]) ||
      (workspaceKey && left.pinnedAtByKey[workspaceKey] !== right.pinnedAtByKey[workspaceKey])
    ) {
      return false;
    }
  }
  return true;
}

const EMPTY_WORKSPACE_MAPS: Array<ReadonlyMap<string, WorkspacePin> | null> = [];

export function usePinnedSidebarKeys(
  pinnable: PinnableSidebarWorkspaces,
  options?: { enabled?: boolean },
): PinnedSidebarKeys {
  const enabled = options?.enabled !== false;
  const previousKeysRef = useRef<PinnedSidebarKeys>({
    pinnedWorkspaceKeys: [],
    pinnedAtByKey: {},
  });
  const { projects, unownedWorkspaces } = pinnable;
  const placements = useMemo(
    () => eachPinnableWorkspace({ projects, unownedWorkspaces }),
    [projects, unownedWorkspaces],
  );
  const serverIds = useMemo(
    () => Array.from(new Set(placements.map((workspace) => workspace.serverId))),
    [placements],
  );
  // COMPAT(workspacePinSortKeys): added after v0.18.2, drop device-local slots once the daemon floor supports sort keys.
  const synced = useHostFeatureMap(enabled ? serverIds : [], "workspacePinSortKeys");
  const workspaceMaps = useStoreWithEqualityFn(
    useSessionStore,
    (state) =>
      enabled
        ? serverIds.map((serverId) => state.sessions[serverId]?.workspaces ?? null)
        : EMPTY_WORKSPACE_MAPS,
    shallow,
  );
  return useMemo(() => {
    if (!enabled) {
      return previousKeysRef.current;
    }
    const workspaceMapByServerId = new Map<string, ReadonlyMap<string, WorkspacePin>>();
    for (let index = 0; index < serverIds.length; index += 1) {
      const serverId = serverIds[index];
      const workspaceMap = workspaceMaps[index];
      if (serverId && workspaceMap) {
        workspaceMapByServerId.set(serverId, workspaceMap);
      }
    }
    const nextKeys = buildPinnedSidebarKeys(placements, synced, workspaceMapByServerId);
    if (arePinnedSidebarKeysEqual(previousKeysRef.current, nextKeys)) {
      return previousKeysRef.current;
    }
    previousKeysRef.current = nextKeys;
    return nextKeys;
  }, [enabled, placements, serverIds, synced, workspaceMaps]);
}

// Splits the sidebar into a dedicated Pinned section (chats) and the regular list below.
export function splitPinnedSidebarGroups(
  input: PinnableSidebarWorkspaces & {
    keys: PinnedSidebarKeys;
    pinnedWorkspaceOrder: string[];
  },
): PinnedSidebarGroups {
  const { projects, unownedWorkspaces, keys, pinnedWorkspaceOrder } = input;
  if (keys.pinnedWorkspaceKeys.length === 0) {
    return {
      pinnedChats: [],
      unpinnedProjects: projects,
      unpinnedUnownedWorkspaces: unownedWorkspaces,
    };
  }
  const pinnedWorkspaceKeySet = new Set(keys.pinnedWorkspaceKeys);
  const pinnedChats = eachPinnableWorkspace(input).filter((workspace) =>
    pinnedWorkspaceKeySet.has(workspace.workspaceKey),
  );
  const unpinnedProjects = projects.map((project) =>
    projectWithoutPinnedWorkspaces(project, pinnedWorkspaceKeySet),
  );
  const unpinnedUnownedWorkspaces = unownedWorkspaces.some((workspace) =>
    pinnedWorkspaceKeySet.has(workspace.workspaceKey),
  )
    ? unownedWorkspaces.filter((workspace) => !pinnedWorkspaceKeySet.has(workspace.workspaceKey))
    : unownedWorkspaces;

  return {
    pinnedChats: orderPinnedChats(pinnedChats, keys, pinnedWorkspaceOrder),
    unpinnedProjects,
    unpinnedUnownedWorkspaces,
  };
}

function effectivePinSortKey(keys: PinnedSidebarKeys, id: string): string {
  return keys.pinnedSortKeyByKey?.[id] ?? keys.pinnedAtByKey[id]!;
}

export function orderPinnedChats<T extends Pin>(
  allPins: T[],
  keys: PinnedSidebarKeys,
  pinnedWorkspaceOrder: string[],
): T[] {
  const isSynced = (workspace: Pin) =>
    keys.pinnedSortKeyByKey?.[workspace.workspaceKey] !== undefined;
  allPins.sort(
    (a, b) =>
      compareCodeUnits(
        effectivePinSortKey(keys, b.workspaceKey),
        effectivePinSortKey(keys, a.workspaceKey),
      ) || compareCodeUnits(a.workspaceKey, b.workspaceKey),
  );
  let allPinnedChats = allPins;
  if (allPins.some((workspace) => !isSynced(workspace))) {
    // Saved device order places older hosts' slots. Fill the remaining slots with
    // the shared order, so device preferences cannot reorder the synced pins.
    const slots = applyStoredOrdering({
      items: allPins,
      storedOrder: pinnedWorkspaceOrder,
      getKey: (workspace) => workspace.workspaceKey,
    });
    const synced = allPins.filter(isSynced);
    let next = 0;
    allPinnedChats = slots.map((workspace) => (isSynced(workspace) ? synced[next++]! : workspace));
  }

  return allPinnedChats;
}

// Read every pin at drop time so a filter cannot collapse a hidden pin's slot.
export function readPinOrder(localOrder: string[]) {
  const state = useSessionStore.getState();
  const pins: Pin[] = [];
  const maps = new Map<string, ReadonlyMap<string, WorkspacePin>>();
  const synced = new Map<string, boolean>();
  for (const [serverId, session] of Object.entries(state.sessions)) {
    if (!session) continue;
    maps.set(serverId, session.workspaces);
    synced.set(serverId, selectHostFeature(state, serverId, "workspacePinSortKeys"));
    for (const workspace of session.workspaces.values()) {
      if (workspace.pinnedAt)
        pins.push({
          serverId,
          workspaceId: workspace.id,
          workspaceKey: serverId + ":" + workspace.id,
        });
    }
  }
  const keys = buildPinnedSidebarKeys(pins, synced, maps);
  return { allPinnedChats: orderPinnedChats(pins, keys, localOrder), keys };
}

export function planPinnedSidebarReorder(input: {
  current: ReturnType<typeof readPinOrder>;
  reordered: string[];
  localOrder: string[];
  movedKey: string;
  now: string;
}) {
  const { current, reordered, localOrder, movedKey, now } = input;
  const keysByHost = new Map<string, Record<string, string>>();
  const { allPinnedChats, keys } = current;
  const allKeys = allPinnedChats.map(({ workspaceKey }) => workspaceKey);
  const known = new Set(allKeys);
  const reorderedKeys = reordered.filter((key) => known.has(key));
  const movedSet = new Set(reorderedKeys);
  if (!hasVisibleOrderChanged({ currentOrder: allKeys, reorderedVisibleKeys: reorderedKeys })) {
    return { localOrder: null, keysByHost };
  }

  // A filtered drag fills only the slots the visible rows already occupied.
  let next = 0;
  const desiredKeys = allKeys.map((key) => (movedSet.has(key) ? reorderedKeys[next++]! : key));
  const synced = allPinnedChats.filter(
    ({ workspaceKey }) => keys.pinnedSortKeyByKey?.[workspaceKey] !== undefined,
  );
  const syncedByKey = new Map(synced.map((workspace) => [workspace.workspaceKey, workspace]));
  const changes = planPinSortKeys({
    current: synced.map(({ workspaceKey: id }) => ({ id, key: effectivePinSortKey(keys, id) })),
    desiredIds: desiredKeys.filter((key) => syncedByKey.has(key)),
    hiddenIds: new Set(
      synced
        .filter(({ workspaceKey }) => !movedSet.has(workspaceKey))
        .map(({ workspaceKey }) => workspaceKey),
    ),
    movedId: movedKey,
    now,
  });
  const entriesByHost = new Map<string, [string, string][]>();
  for (const [key, sortKey] of changes) {
    if (sortKey === keys.pinnedSortKeyByKey?.[key]) continue;
    const { serverId, workspaceId } = syncedByKey.get(key)!;
    const entries = entriesByHost.get(serverId) ?? [];
    entries.push([workspaceId, sortKey]);
    entriesByHost.set(serverId, entries);
  }
  for (const [serverId, entries] of entriesByHost)
    keysByHost.set(serverId, Object.fromEntries(entries));

  return {
    localOrder:
      synced.length < allKeys.length
        ? mergeWithRemainder({ currentOrder: localOrder, reorderedVisibleKeys: desiredKeys })
        : null,
    keysByHost,
  };
}
