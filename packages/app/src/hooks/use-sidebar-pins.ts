import { useMemo, useRef } from "react";
import { shallow } from "zustand/shallow";
import { useStoreWithEqualityFn } from "zustand/traditional";
import type {
  SidebarProjectEntry,
  SidebarWorkspacePlacement,
} from "@/hooks/use-sidebar-workspaces-list";
import { applyStoredOrdering } from "@/hooks/sidebar-workspaces-view-model";
import { useSessionStore } from "@/stores/session-store";

export interface PinnedSidebarKeys {
  pinnedWorkspaceKeys: string[];
  // workspaceKey -> pinnedAt ISO string, used to order by recency.
  pinnedAtByKey: Record<string, string>;
}

export interface PinnedSidebarGroups {
  // Individually pinned chats, hoisted into the Pinned section and removed from their
  // project below. Most recently pinned first.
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
  placements: readonly SidebarWorkspacePlacement[],
  workspaceMaps: ReadonlyMap<string, ReadonlyMap<string, { pinnedAt?: string | null }>>,
): PinnedSidebarKeys {
  const pinnedWorkspaceKeys: string[] = [];
  const pinnedAtByKey: Record<string, string> = {};

  for (const placement of placements) {
    const workspace = workspaceMaps.get(placement.serverId)?.get(placement.workspaceId);
    if (workspace?.pinnedAt) {
      pinnedWorkspaceKeys.push(placement.workspaceKey);
      pinnedAtByKey[placement.workspaceKey] = workspace.pinnedAt;
    }
  }
  return { pinnedWorkspaceKeys, pinnedAtByKey };
}

function arePinnedSidebarKeysEqual(left: PinnedSidebarKeys, right: PinnedSidebarKeys): boolean {
  if (left.pinnedWorkspaceKeys.length !== right.pinnedWorkspaceKeys.length) {
    return false;
  }
  for (let index = 0; index < left.pinnedWorkspaceKeys.length; index += 1) {
    const workspaceKey = left.pinnedWorkspaceKeys[index];
    if (
      workspaceKey !== right.pinnedWorkspaceKeys[index] ||
      (workspaceKey && left.pinnedAtByKey[workspaceKey] !== right.pinnedAtByKey[workspaceKey])
    ) {
      return false;
    }
  }
  return true;
}

const EMPTY_WORKSPACE_MAPS: Array<ReadonlyMap<string, { pinnedAt?: string | null }> | null> = [];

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
    const workspaceMapByServerId = new Map<
      string,
      ReadonlyMap<string, { pinnedAt?: string | null }>
    >();
    for (let index = 0; index < serverIds.length; index += 1) {
      const serverId = serverIds[index];
      const workspaceMap = workspaceMaps[index];
      if (serverId && workspaceMap) {
        workspaceMapByServerId.set(serverId, workspaceMap);
      }
    }
    const nextKeys = buildPinnedSidebarKeys(placements, workspaceMapByServerId);
    if (arePinnedSidebarKeysEqual(previousKeysRef.current, nextKeys)) {
      return previousKeysRef.current;
    }
    previousKeysRef.current = nextKeys;
    return nextKeys;
  }, [enabled, placements, serverIds, workspaceMaps]);
}

// Splits the sidebar into a dedicated Pinned section (chats) and the regular list below.
// Pinned chats are ordered most-recently-pinned first.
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

  pinnedChats.sort((a, b) =>
    (keys.pinnedAtByKey[b.workspaceKey] ?? "").localeCompare(
      keys.pinnedAtByKey[a.workspaceKey] ?? "",
    ),
  );

  return {
    pinnedChats: applyStoredOrdering({
      items: pinnedChats,
      storedOrder: pinnedWorkspaceOrder,
      getKey: (workspace) => workspace.workspaceKey,
    }),
    unpinnedProjects,
    unpinnedUnownedWorkspaces,
  };
}
