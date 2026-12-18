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

let cachedDefaultCollator: Intl.Collator | null = null;

function getDefaultCollator(): Intl.Collator {
  if (cachedDefaultCollator === null) {
    cachedDefaultCollator = new Intl.Collator();
  }
  return cachedDefaultCollator;
}

const ISO_UTC_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

// Checks for ISO-8601 UTC timestamps ("YYYY-MM-DDTHH:mm:ssZ" or with ".<digits>Z").
// For this format (and empty string ""), lexicographical code-unit order matches
// String.prototype.localeCompare across all pairs, including mixed fractional lengths.
function isIsoUtcTimestamp(value: string): boolean {
  return value.length >= 20 && ISO_UTC_TIMESTAMP_RE.test(value);
}

function comparePinnedEntriesDesc(a: { pinnedAt: string }, b: { pinnedAt: string }): number {
  if (b.pinnedAt < a.pinnedAt) {
    return -1;
  }
  if (b.pinnedAt > a.pinnedAt) {
    return 1;
  }
  return 0;
}

export function collectSidebarPinServerIds(
  projects: readonly SidebarProjectEntry[],
  unownedWorkspaces: readonly SidebarWorkspacePlacement[] = [],
): string[] {
  const seen = new Set<string>();
  const serverIds: string[] = [];
  let lastServerId: string | undefined;

  const collect = (workspaces: readonly SidebarWorkspacePlacement[]) => {
    for (let workspaceIndex = 0; workspaceIndex < workspaces.length; workspaceIndex += 1) {
      const serverId = workspaces[workspaceIndex]!.serverId;
      if (serverId === lastServerId) {
        continue;
      }
      lastServerId = serverId;
      if (!seen.has(serverId)) {
        seen.add(serverId);
        serverIds.push(serverId);
      }
    }
  };
  for (let projectIndex = 0; projectIndex < projects.length; projectIndex += 1) {
    collect(projects[projectIndex]!.workspaces);
  }
  collect(unownedWorkspaces);

  return serverIds;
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
    () => collectSidebarPinServerIds(projects, unownedWorkspaces),
    [projects, unownedWorkspaces],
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
  const pinnedChats: SidebarWorkspacePlacement[] = [];
  const unpinnedProjects: SidebarProjectEntry[] = [];

  for (let projectIndex = 0; projectIndex < projects.length; projectIndex += 1) {
    const project = projects[projectIndex]!;
    const workspaces = project.workspaces;
    let unpinnedWorkspaces: SidebarWorkspacePlacement[] | null = null;

    for (let workspaceIndex = 0; workspaceIndex < workspaces.length; workspaceIndex += 1) {
      const workspace = workspaces[workspaceIndex]!;
      if (pinnedWorkspaceKeySet.has(workspace.workspaceKey)) {
        pinnedChats.push(workspace);
        if (unpinnedWorkspaces === null) {
          unpinnedWorkspaces = workspaces.slice(0, workspaceIndex);
        }
      } else if (unpinnedWorkspaces !== null) {
        unpinnedWorkspaces.push(workspace);
      }
    }

    // Keep the project even when every chat moved to Pinned. The project row owns
    // its settings and new-workspace actions; chats are not its ownership boundary.
    unpinnedProjects.push(
      unpinnedWorkspaces === null ? project : { ...project, workspaces: unpinnedWorkspaces },
    );
  }

  let unpinnedUnownedWorkspaces = unownedWorkspaces;
  for (let index = 0; index < unownedWorkspaces.length; index += 1) {
    const workspace = unownedWorkspaces[index]!;
    if (pinnedWorkspaceKeySet.has(workspace.workspaceKey)) {
      pinnedChats.push(workspace);
      if (unpinnedUnownedWorkspaces === unownedWorkspaces) {
        unpinnedUnownedWorkspaces = unownedWorkspaces.slice(0, index);
      }
    } else if (unpinnedUnownedWorkspaces !== unownedWorkspaces) {
      unpinnedUnownedWorkspaces.push(workspace);
    }
  }

  if (pinnedChats.length > 1) {
    const pinnedAtByKey = keys.pinnedAtByKey;
    const pinnedCount = pinnedChats.length;
    const entries: Array<{ workspace: SidebarWorkspacePlacement; pinnedAt: string }> = [];
    let allIsoUtc = true;

    for (let index = 0; index < pinnedCount; index += 1) {
      const workspace = pinnedChats[index]!;
      const pinnedAt = pinnedAtByKey[workspace.workspaceKey] ?? "";
      entries.push({ workspace, pinnedAt });
      if (allIsoUtc && pinnedAt.length > 0 && !isIsoUtcTimestamp(pinnedAt)) {
        allIsoUtc = false;
      }
    }

    if (allIsoUtc) {
      entries.sort(comparePinnedEntriesDesc);
    } else {
      const collator = getDefaultCollator();
      entries.sort((a, b) => collator.compare(b.pinnedAt, a.pinnedAt));
    }

    for (let index = 0; index < pinnedCount; index += 1) {
      pinnedChats[index] = entries[index]!.workspace;
    }
  }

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
