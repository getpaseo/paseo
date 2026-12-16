import type { TFunction } from "i18next";
import { buildStatusGroups } from "@/hooks/sidebar-status-view-model";
import { sortUngroupedWorkspaces } from "@/hooks/sidebar-ungrouped-view-model";
import {
  splitPinnedSidebarGroups,
  type PinnedSidebarGroups,
  type PinnedSidebarKeys,
} from "@/hooks/use-sidebar-pins";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
} from "@/hooks/use-sidebar-workspaces-list";
import type { SidebarGroupMode } from "@/stores/sidebar-view-store";
import {
  resolveSidebarProjectIconTargets,
  type SidebarProjectIconTarget,
} from "@/utils/sidebar-project-row-model";
import {
  buildSidebarShortcutSections,
  type SidebarShortcutModel,
  type SidebarShortcutSection,
} from "@/utils/sidebar-shortcuts";
import { orderFilteredWorkspacesByRank } from "./sidebar-agent-filter";
import { statusWorkspaceGroups, type SidebarWorkspaceGroup } from "./sidebar-labels";
import { resolveUngroupedSortForHosts, type SidebarSort } from "./sidebar-sort";

const UNGROUPED_GROUP_KEY = "all";
const EMPTY_WORKSPACE_GROUPS: SidebarWorkspaceGroup[] = [];

export interface SidebarStructuralProjection {
  pinnedGroups: PinnedSidebarGroups;
  projectIconTargets: SidebarProjectIconTarget[];
}

export interface SidebarProjection {
  pinnedGroups: PinnedSidebarGroups;
  workspaceGroups: SidebarWorkspaceGroup[];
  /**
   * The project icons this projection needs fetched, keyed by `projectViewKey` — one per project,
   * whatever the mode groups by. It sits here rather than beside `useProjectIcons` in the list
   * because it is the same `projects` the rows above are projected from: a mode that renders a
   * row can only ever ask for an icon this list already covers. It used to be derived in the
   * list, under a `groupMode === "status"` gate written when status was the only mode that put
   * icons on rows.
   */
  projectIconTargets: SidebarProjectIconTarget[];
  shortcutModel: SidebarShortcutModel;
}

export interface SidebarProjectionInput {
  projects: SidebarProjectEntry[];
  pinnedKeys: PinnedSidebarKeys;
  pinnedWorkspaceOrder: string[];
  workspaceEntriesByKey: ReadonlyMap<string, SidebarWorkspaceEntry>;
  projectNamesByViewKey: Map<string, string>;
  groupMode: SidebarGroupMode;
  workspaceSort: SidebarSort;
  /** False when a host predates the Created and Last prompt times. */
  workspaceSortSupported: boolean;
  pinnedCollapsed: boolean;
  /** The Workspaces section is folded to its header, so none of its rows are reachable. */
  workspacesCollapsed: boolean;
  collapsedProjectKeys: ReadonlySet<string>;
  collapsedWorkspaceGroupKeys: ReadonlySet<string>;
  rankByWorkspaceKey?: ReadonlyMap<string, number>;
  t: TFunction;
}

export function buildSidebarStructuralProjection(input: {
  projects: SidebarProjectEntry[];
  pinnedKeys: PinnedSidebarKeys;
  pinnedWorkspaceOrder: string[];
  rankByWorkspaceKey?: ReadonlyMap<string, number>;
}): SidebarStructuralProjection {
  const pinnedGroups = splitPinnedSidebarGroups({
    projects: input.projects,
    keys: input.pinnedKeys,
    pinnedWorkspaceOrder: input.pinnedWorkspaceOrder,
  });
  const rankedPinnedGroups =
    input.rankByWorkspaceKey && input.rankByWorkspaceKey.size > 0
      ? {
          ...pinnedGroups,
          pinnedChats: orderFilteredWorkspacesByRank(
            pinnedGroups.pinnedChats,
            input.rankByWorkspaceKey,
          ),
        }
      : pinnedGroups;
  return {
    pinnedGroups: rankedPinnedGroups,
    projectIconTargets: resolveSidebarProjectIconTargets(input.projects),
  };
}

export function buildSidebarWorkspaceGroups(input: {
  groupMode: SidebarGroupMode;
  pinnedKeys: PinnedSidebarKeys;
  workspaceEntriesByKey: ReadonlyMap<string, SidebarWorkspaceEntry>;
  projectNamesByViewKey: Map<string, string>;
  workspaceSort: SidebarSort;
  workspaceSortSupported: boolean;
  rankByWorkspaceKey?: ReadonlyMap<string, number>;
  t: TFunction;
}): SidebarWorkspaceGroup[] {
  if (input.groupMode === "project") {
    return EMPTY_WORKSPACE_GROUPS;
  }
  const pinnedWorkspaceKeys = new Set(input.pinnedKeys.pinnedWorkspaceKeys);
  const unpinnedWorkspaces = Array.from(input.workspaceEntriesByKey.values()).filter(
    (workspace) => !pinnedWorkspaceKeys.has(workspace.workspaceKey),
  );
  // One switch decides both what the list groups by and what the keyboard shortcuts walk, so the
  // two cannot disagree and a new grouping mode is a compile error here rather than a silent
  // fall-through to the project rows.
  return buildWorkspaceGroups(input, unpinnedWorkspaces);
}

export function buildSidebarShortcutModel(input: {
  groupMode: SidebarGroupMode;
  pinnedGroups: PinnedSidebarGroups;
  workspaceGroups: SidebarWorkspaceGroup[];
  pinnedCollapsed: boolean;
  workspacesCollapsed: boolean;
  collapsedProjectKeys: ReadonlySet<string>;
  collapsedWorkspaceGroupKeys: ReadonlySet<string>;
}): SidebarShortcutModel {
  const sections: SidebarShortcutSection[] = [];
  if (!input.pinnedCollapsed) {
    sections.push({ workspaces: input.pinnedGroups.pinnedChats });
  }
  // Nothing under a folded Workspaces header is on screen to walk to.
  if (!input.workspacesCollapsed) {
    sections.push(...workspaceSections(input, input.pinnedGroups, input.workspaceGroups));
  }
  return buildSidebarShortcutSections({ sections });
}

export function buildSidebarProjection(input: SidebarProjectionInput): SidebarProjection {
  const structural = buildSidebarStructuralProjection({
    projects: input.projects,
    pinnedKeys: input.pinnedKeys,
    pinnedWorkspaceOrder: input.pinnedWorkspaceOrder,
    rankByWorkspaceKey: input.rankByWorkspaceKey,
  });
  const workspaceGroups = buildSidebarWorkspaceGroups(input);
  const shortcutModel = buildSidebarShortcutModel({
    groupMode: input.groupMode,
    pinnedGroups: structural.pinnedGroups,
    workspaceGroups,
    pinnedCollapsed: input.pinnedCollapsed,
    workspacesCollapsed: input.workspacesCollapsed,
    collapsedProjectKeys: input.collapsedProjectKeys,
    collapsedWorkspaceGroupKeys: input.collapsedWorkspaceGroupKeys,
  });

  return {
    pinnedGroups: structural.pinnedGroups,
    workspaceGroups,
    projectIconTargets: structural.projectIconTargets,
    shortcutModel,
  };
}

function workspaceSections(
  input: {
    groupMode: SidebarGroupMode;
    collapsedProjectKeys: ReadonlySet<string>;
    collapsedWorkspaceGroupKeys: ReadonlySet<string>;
  },
  pinnedGroups: PinnedSidebarGroups,
  workspaceGroups: SidebarWorkspaceGroup[],
): SidebarShortcutSection[] {
  if (input.groupMode === "project") {
    return pinnedGroups.unpinnedProjects.map((project) => ({
      workspaces: project.workspaces,
      collapsed: input.collapsedProjectKeys.has(project.viewKey),
    }));
  }
  return workspaceGroups.map((group) => ({
    workspaces: group.rows,
    // A headerless group has no control to collapse it.
    collapsed: group.leading !== null && input.collapsedWorkspaceGroupKeys.has(group.key),
  }));
}

/**
 * Project mode keeps its project headers and groups nothing; status mode groups the rows; no
 * grouping puts every row in one group that has no header.
 */
function buildWorkspaceGroups(
  input: {
    groupMode: SidebarGroupMode;
    projectNamesByViewKey: Map<string, string>;
    workspaceSort: SidebarSort;
    workspaceSortSupported: boolean;
    rankByWorkspaceKey?: ReadonlyMap<string, number>;
    t: TFunction;
  },
  unpinnedWorkspaces: SidebarWorkspaceEntry[],
): SidebarWorkspaceGroup[] {
  const rankByWorkspaceKey = input.rankByWorkspaceKey;
  const hasRank = Boolean(rankByWorkspaceKey && rankByWorkspaceKey.size > 0);
  switch (input.groupMode) {
    case "project":
      return EMPTY_WORKSPACE_GROUPS;
    case "status": {
      const groups = statusWorkspaceGroups(
        buildStatusGroups(unpinnedWorkspaces, input.projectNamesByViewKey, input.t),
      );
      return hasRank && rankByWorkspaceKey
        ? groups.map((group) => ({
            ...group,
            rows: orderFilteredWorkspacesByRank(group.rows, rankByWorkspaceKey),
          }))
        : groups;
    }
    case "none": {
      if (unpinnedWorkspaces.length === 0) {
        return EMPTY_WORKSPACE_GROUPS;
      }
      const rows =
        hasRank && rankByWorkspaceKey
          ? orderFilteredWorkspacesByRank(unpinnedWorkspaces, rankByWorkspaceKey)
          : sortUngroupedWorkspaces(
              unpinnedWorkspaces,
              resolveUngroupedSortForHosts(input.workspaceSort, input.workspaceSortSupported),
              input.projectNamesByViewKey,
            );
      return [
        {
          key: UNGROUPED_GROUP_KEY,
          label: "",
          rows,
          leading: null,
        },
      ];
    }
  }
}
