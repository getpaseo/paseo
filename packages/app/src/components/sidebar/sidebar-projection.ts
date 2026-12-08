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
import { statusWorkspaceGroups, type SidebarWorkspaceGroup } from "./sidebar-labels";
import { resolveUngroupedSortForHosts, type SidebarSort } from "./sidebar-sort";

const UNGROUPED_GROUP_KEY = "all";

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
  t: TFunction;
}

export function buildSidebarProjection(input: SidebarProjectionInput): SidebarProjection {
  const pinnedGroups = splitPinnedSidebarGroups({
    projects: input.projects,
    keys: input.pinnedKeys,
    pinnedWorkspaceOrder: input.pinnedWorkspaceOrder,
  });
  const pinnedWorkspaceKeys = new Set(input.pinnedKeys.pinnedWorkspaceKeys);
  const unpinnedWorkspaces = Array.from(input.workspaceEntriesByKey.values()).filter(
    (workspace) => !pinnedWorkspaceKeys.has(workspace.workspaceKey),
  );
  // One switch decides both what the list groups by and what the keyboard shortcuts walk, so the
  // two cannot disagree and a new grouping mode is a compile error here rather than a silent
  // fall-through to the project rows.
  const workspaceGroups = buildWorkspaceGroups(input, unpinnedWorkspaces);

  const sections: SidebarShortcutSection[] = [];
  if (!input.pinnedCollapsed) {
    sections.push({ workspaces: pinnedGroups.pinnedChats });
  }
  // Nothing under a folded Workspaces header is on screen to walk to.
  if (!input.workspacesCollapsed) {
    sections.push(...workspaceSections(input, pinnedGroups, workspaceGroups));
  }

  return {
    pinnedGroups,
    workspaceGroups,
    projectIconTargets: resolveSidebarProjectIconTargets(input.projects),
    shortcutModel: buildSidebarShortcutSections({ sections }),
  };
}

function workspaceSections(
  input: SidebarProjectionInput,
  pinnedGroups: SidebarProjection["pinnedGroups"],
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
  input: SidebarProjectionInput,
  unpinnedWorkspaces: SidebarWorkspaceEntry[],
): SidebarWorkspaceGroup[] {
  switch (input.groupMode) {
    case "project":
      return [];
    case "status":
      return statusWorkspaceGroups(
        buildStatusGroups(unpinnedWorkspaces, input.projectNamesByViewKey, input.t),
      );
    case "none":
      return unpinnedWorkspaces.length === 0
        ? []
        : [
            {
              key: UNGROUPED_GROUP_KEY,
              label: "",
              rows: sortUngroupedWorkspaces(
                unpinnedWorkspaces,
                resolveUngroupedSortForHosts(input.workspaceSort, input.workspaceSortSupported),
                input.projectNamesByViewKey,
              ),
              leading: null,
            },
          ];
  }
}
