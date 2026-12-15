import equal from "fast-deep-equal";
import {
  createWorkspaceVisibilityPolicy,
  selectCollapsedRow,
  selectSidebarGroupVisibility,
  type SidebarGroupVisibilityPolicy,
} from "@/components/sidebar/sidebar-group-visibility";
import { resolveUngroupedSortForHosts } from "@/components/sidebar/sidebar-sort";
import { buildStatusGroups, type StatusGroup } from "@/hooks/sidebar-status-view-model";
import { sortUngroupedWorkspaces } from "@/hooks/sidebar-ungrouped-view-model";
import { areSidebarWorkspaceEntriesEqual } from "@/hooks/sidebar-workspaces-view-model";
import { splitPinnedSidebarGroups, type PinnedSidebarGroups } from "@/hooks/use-sidebar-pins";
import type {
  SidebarProjectEntry,
  SidebarStateBucket,
  SidebarWorkspaceEntry,
  SidebarWorkspacePlacement,
} from "@/hooks/use-sidebar-workspaces-list";
import type { HostBadgeModel } from "@/hosts/appearance";
import { projectIconForViewKey } from "@/projects/icons";
import type { HostRuntimeConnectionStatus } from "@/runtime/host-runtime";
import { aggregateSidebarStateBuckets } from "@/utils/sidebar-agent-state";
import {
  buildSidebarProjectRowModel,
  resolveNoProjectNewWorkspaceServerId,
} from "@/utils/sidebar-project-row-model";
import {
  buildSidebarShortcutSections,
  type SidebarShortcutModel,
  type SidebarShortcutSection,
} from "@/utils/sidebar-shortcuts";
import type {
  Block,
  CreateTarget,
  Fold,
  Header,
  Mark,
  ProjectHeaderMenu,
  ProjectionInput,
  RowOrder,
  SectionBodySpacing,
  SectionOrder,
  SidebarProjection,
  SidebarProjectionInput,
  SidebarRowModel,
  SidebarSection,
  WorkspaceRef,
} from "./types";

const UNGROUPED_GROUP_KEY = "all";
/** The project-mode group of workspaces that belong to no project. Folds like any group. */
export const NO_PROJECT_GROUP_KEY = "no-project";
export const PINNED_EXPAND_KEY = "pinned";

const PINNED_VISIBILITY_POLICY = { kind: "pinned" } as const;
const STATUS_GROUP_VISIBILITY_POLICY: SidebarGroupVisibilityPolicy<SidebarWorkspaceEntry> = {
  kind: "workspaces",
  getStatusBucket: (workspace) => workspace.statusBucket,
};

const EMPTY_BLOCKS: readonly Block[] = [];
const EMPTY_SECTIONS: readonly SidebarSection[] = [];
const EMPTY_ROWS: readonly SidebarRowModel[] = [];

interface ProjectionReuseIndex {
  sections: Map<string, SidebarSection>;
  rows: Map<string, SidebarRowModel>;
}

function buildReuseIndex(previous: SidebarProjection | undefined): ProjectionReuseIndex {
  const sections = new Map<string, SidebarSection>();
  const rows = new Map<string, SidebarRowModel>();
  if (!previous) return { sections, rows };

  const visit = (section: SidebarSection) => {
    sections.set(section.key, section);
    if (section.leading) {
      rows.set(`${section.key}\u0000${section.leading.key}`, section.leading);
    }
    for (const block of section.body) {
      if (block.kind === "rows") {
        for (const row of block.items) {
          rows.set(`${section.key}\u0000${row.key}`, row);
        }
      } else if (block.kind === "sections") {
        for (const child of block.items) {
          visit(child);
        }
      }
    }
  };

  for (const section of previous.sections) {
    visit(section);
  }
  return { sections, rows };
}

function areFoldsEqual(a: Fold, b: Fold): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "project" && b.kind === "project") return a.viewKey === b.viewKey;
  if (a.kind === "group" && b.kind === "group") return a.key === b.key;
  return true;
}

function areMarksEqual(a: Mark | null, b: Mark | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "icon" && b.kind === "icon") {
    return a.viewKey === b.viewKey && a.uri === b.uri && a.status === b.status;
  }
  if (a.kind === "bucket" && b.kind === "bucket") {
    return a.bucket === b.bucket;
  }
  return true;
}

function areCreateTargetsEqual(a: CreateTarget | null, b: CreateTarget | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "noProject" && b.kind === "noProject") {
    return a.serverId === b.serverId && a.testID === b.testID;
  }
  if (a.kind === "inProject" && b.kind === "inProject") {
    return (
      a.displayName === b.displayName &&
      a.testID === b.testID &&
      a.ghostTestID === b.ghostTestID &&
      a.host.serverId === b.host.serverId &&
      a.host.projectId === b.host.projectId &&
      a.host.iconWorkingDir === b.host.iconWorkingDir
    );
  }
  return false;
}

function areMenusEqual(a: ProjectHeaderMenu | null, b: ProjectHeaderMenu | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.viewKey === b.viewKey &&
    a.projectName === b.projectName &&
    (a.hosts === b.hosts || equal(a.hosts, b.hosts))
  );
}

function areHostBadgesEqual(a: HostBadgeModel | null, b: HostBadgeModel | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.serverId === b.serverId &&
    a.label === b.label &&
    a.color === b.color &&
    a.icon === b.icon &&
    a.showLabel === b.showLabel
  );
}

function reuseHeader(prev: Header | null | undefined, next: Header | null): Header | null {
  if (!prev || !next) return next;
  if (
    prev.level === next.level &&
    prev.title === next.title &&
    prev.label === next.label &&
    prev.collapsed === next.collapsed &&
    prev.chevron === next.chevron &&
    prev.ruled === next.ruled &&
    prev.showRule === next.showRule &&
    prev.peek === next.peek &&
    prev.displayMenu === next.displayMenu &&
    prev.testID === next.testID &&
    prev.inlineChevronTestID === next.inlineChevronTestID &&
    areFoldsEqual(prev.fold, next.fold) &&
    areMarksEqual(prev.mark, next.mark) &&
    areCreateTargetsEqual(prev.create, next.create) &&
    areMenusEqual(prev.menu, next.menu)
  ) {
    return prev;
  }
  return next;
}

function areRowOrdersEqual(a: RowOrder | null, b: RowOrder | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "workspaces" && b.kind === "workspaces") return a.viewKey === b.viewKey;
  return true;
}

function areSectionOrdersEqual(a: SectionOrder | null, b: SectionOrder | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.kind === b.kind;
}

function areArraysShallowEqual<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function reuseBlock(prev: Block | undefined, next: Block): Block {
  if (!prev || prev.kind !== next.kind) return next;
  if (prev.kind === "rows" && next.kind === "rows") {
    if (
      prev.testID === next.testID &&
      areRowOrdersEqual(prev.order, next.order) &&
      areArraysShallowEqual(prev.items, next.items)
    ) {
      return prev;
    }
    return next;
  }
  if (prev.kind === "sections" && next.kind === "sections") {
    if (
      prev.testID === next.testID &&
      areSectionOrdersEqual(prev.order, next.order) &&
      areArraysShallowEqual(prev.items, next.items)
    ) {
      return prev;
    }
    return next;
  }
  if (prev.kind === "empty" && next.kind === "empty") {
    return prev.view === next.view ? prev : next;
  }
  if (prev.kind === "create" && next.kind === "create") {
    return areCreateTargetsEqual(prev.target, next.target) ? prev : next;
  }
  return next;
}

function areBodySpacingsEqual(
  a: SectionBodySpacing | undefined,
  b: SectionBodySpacing | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.first === b.first && a.last === b.last;
}

function reuseMore(
  prev: SidebarSection["more"],
  next: SidebarSection["more"],
): SidebarSection["more"] {
  if (prev === next) return next;
  if (!prev || !next) return next;
  if (
    prev.expanded === next.expanded &&
    prev.hiddenCount === next.hiddenCount &&
    prev.testID === next.testID
  ) {
    return prev;
  }
  return next;
}

function reuseSection(reuse: ProjectionReuseIndex, next: SidebarSection): SidebarSection {
  const prev = reuse.sections.get(next.key);
  if (!prev) return next;

  const header = reuseHeader(prev.header, next.header);
  const more = reuseMore(prev.more, next.more);
  let body: readonly Block[];
  if (next.body.length === 0) {
    body = prev.body.length === 0 ? prev.body : EMPTY_BLOCKS;
  } else {
    let allBlocksSame = prev.body.length === next.body.length;
    const merged: Block[] = [];
    for (let i = 0; i < next.body.length; i += 1) {
      const reused = reuseBlock(prev.body[i], next.body[i]!);
      merged.push(reused);
      if (reused !== prev.body[i]) {
        allBlocksSame = false;
      }
    }
    body = allBlocksSame ? prev.body : merged;
  }

  if (
    prev.key === next.key &&
    prev.orderKey === next.orderKey &&
    prev.expandKey === next.expandKey &&
    prev.header === header &&
    prev.leading === next.leading &&
    prev.body === body &&
    prev.more === more &&
    prev.layout === next.layout &&
    areBodySpacingsEqual(prev.bodySpacing, next.bodySpacing) &&
    prev.accessibilityLabel === next.accessibilityLabel &&
    prev.testID === next.testID &&
    prev.leadingListTestID === next.leadingListTestID
  ) {
    return prev;
  }

  return {
    ...next,
    header,
    body,
    more,
  };
}

function reuseRow(reuse: ProjectionReuseIndex, sectionKey: string, next: SidebarRowModel) {
  const prev = reuse.rows.get(`${sectionKey}\u0000${next.key}`);
  if (!prev) return next;
  const projectSame =
    prev.project === next.project ||
    (prev.project !== null &&
      next.project !== null &&
      prev.project.name === next.project.name &&
      prev.project.icon === next.project.icon);
  if (
    prev.key === next.key &&
    (prev.entry === next.entry || areSidebarWorkspaceEntriesEqual(prev.entry, next.entry)) &&
    projectSame &&
    areHostBadgesEqual(prev.hostBadge, next.hostBadge) &&
    prev.canPin === next.canPin &&
    prev.selected === next.selected &&
    prev.shortcut === next.shortcut
  ) {
    return prev;
  }
  return next;
}

function reuseShortcuts(
  prev: SidebarShortcutModel | undefined,
  next: SidebarShortcutModel,
): SidebarShortcutModel {
  if (!prev) return next;
  if (prev.shortcutTargets.length !== next.shortcutTargets.length) return next;
  for (let i = 0; i < next.shortcutTargets.length; i += 1) {
    const p = prev.shortcutTargets[i];
    const n = next.shortcutTargets[i];
    if (!p || !n || p.serverId !== n.serverId || p.workspaceId !== n.workspaceId) {
      return next;
    }
  }
  return prev;
}

function isRowSelected(
  selection: WorkspaceRef | null,
  serverId: string,
  workspaceId: string,
): boolean {
  return (
    selection !== null && selection.serverId === serverId && selection.workspaceId === workspaceId
  );
}

interface DynamicGroupingResult {
  statusGroups: StatusGroup[];
  ungroupedRows: SidebarWorkspaceEntry[];
}

function buildDynamicGrouping(input: SidebarProjectionInput): DynamicGroupingResult {
  if (input.groupMode === "project") {
    return { statusGroups: [], ungroupedRows: [] };
  }
  const pinnedWorkspaceKeys = new Set(input.pinnedKeys.pinnedWorkspaceKeys);
  const unpinnedWorkspaces = Array.from(input.workspaceEntriesByKey.values()).filter(
    (workspace) => !pinnedWorkspaceKeys.has(workspace.workspaceKey),
  );
  switch (input.groupMode) {
    case "status":
      return {
        statusGroups: buildStatusGroups(unpinnedWorkspaces, input.projectNamesByViewKey, input.t),
        ungroupedRows: [],
      };
    case "none":
      return {
        statusGroups: [],
        ungroupedRows: sortUngroupedWorkspaces(
          unpinnedWorkspaces,
          resolveUngroupedSortForHosts(input.workspaceSort, input.workspaceSortSupported),
          input.projectNamesByViewKey,
        ),
      };
  }
}

function computeShortcutModel(
  input: SidebarProjectionInput,
  pinnedGroups: PinnedSidebarGroups,
  dynamic: DynamicGroupingResult,
): SidebarShortcutModel {
  const sections: SidebarShortcutSection[] = [];
  if (!input.pinnedCollapsed) {
    sections.push({ workspaces: pinnedGroups.pinnedChats });
  }
  if (!input.workspacesCollapsed) {
    switch (input.groupMode) {
      case "project": {
        if (pinnedGroups.unpinnedUnownedWorkspaces.length > 0) {
          sections.push({
            workspaces: pinnedGroups.unpinnedUnownedWorkspaces,
            collapsed: input.collapsedWorkspaceGroupKeys.has(NO_PROJECT_GROUP_KEY),
          });
        }
        for (const project of pinnedGroups.unpinnedProjects) {
          sections.push({
            workspaces: project.workspaces,
            collapsed: input.collapsedProjectKeys.has(project.viewKey),
          });
        }
        break;
      }
      case "status": {
        for (const group of dynamic.statusGroups) {
          sections.push({
            workspaces: group.rows,
            collapsed: input.collapsedWorkspaceGroupKeys.has(group.bucket),
          });
        }
        break;
      }
      case "none": {
        if (dynamic.ungroupedRows.length > 0) {
          // A headerless group has no control to collapse it; ignore stale fold keys.
          sections.push({ workspaces: dynamic.ungroupedRows, collapsed: false });
        }
        break;
      }
    }
  }
  return buildSidebarShortcutSections({ sections });
}

/**
 * Lightweight projection for hidden hardware keyboard navigation: produces the exact same
 * shortcut targets as `buildSidebarProjection` without constructing visual headers, rows,
 * or badges.
 */
export function buildSidebarShortcutsProjection(
  input: SidebarProjectionInput,
  previousShortcuts?: SidebarShortcutModel,
): {
  shortcuts: SidebarShortcutModel;
} {
  const pinnedGroups = splitPinnedSidebarGroups({
    projects: input.projects,
    unownedWorkspaces: input.unownedWorkspaces,
    keys: input.pinnedKeys,
    pinnedWorkspaceOrder: input.pinnedWorkspaceOrder,
  });
  const dynamic = buildDynamicGrouping(input);
  const shortcuts = reuseShortcuts(
    previousShortcuts,
    computeShortcutModel(input, pinnedGroups, dynamic),
  );
  return {
    shortcuts,
  };
}

function resolveWorkspacesSectionLayout({
  projectCount,
  unpinnedGroupCount,
  hasActiveFilter,
  sidebarFilterEmpty,
}: {
  projectCount: number;
  unpinnedGroupCount: number;
  hasActiveFilter: boolean;
  sidebarFilterEmpty: boolean;
}): { showHeader: boolean; showsProjectEmptyState: boolean; firstItem: "row" | "groupHeader" } {
  const showsProjectEmptyState = projectCount === 0 && unpinnedGroupCount === 0;
  return {
    showHeader:
      showsProjectEmptyState || unpinnedGroupCount > 0 || hasActiveFilter || sidebarFilterEmpty,
    showsProjectEmptyState,
    firstItem: sidebarFilterEmpty || showsProjectEmptyState ? "row" : "groupHeader",
  };
}

function aggregateCollapsedProjectStatus(
  workspaces: readonly SidebarWorkspacePlacement[],
  entriesByKey: ReadonlyMap<string, SidebarWorkspaceEntry>,
): SidebarStateBucket {
  const buckets: SidebarStateBucket[] = [];
  for (const placement of workspaces) {
    const entry = entriesByKey.get(placement.workspaceKey);
    if (entry) {
      buckets.push(entry.statusBucket);
    }
  }
  return aggregateSidebarStateBuckets(buckets);
}

function collectVisibleKeys(sections: readonly SidebarSection[]): string[] {
  const keys: string[] = [];
  const visit = (section: SidebarSection) => {
    if (section.leading) {
      keys.push(section.leading.key);
    }
    for (const block of section.body) {
      if (block.kind === "rows") {
        for (const row of block.items) {
          keys.push(row.key);
        }
      } else if (block.kind === "sections") {
        for (const child of block.items) {
          visit(child);
        }
      }
    }
  };
  for (const section of sections) {
    visit(section);
  }
  return keys;
}

function resolveEffectiveSelection(input: ProjectionInput): WorkspaceRef | null {
  if (input.groupMode === "project" && !input.selectionEnabled) {
    return null;
  }
  return input.selected;
}

interface RowBuilders {
  fromPlacement: (
    sectionKey: string,
    placement: SidebarWorkspacePlacement,
    projectSource: "none" | "placement" | "entry",
  ) => SidebarRowModel | null;
  fromEntry: (sectionKey: string, entry: SidebarWorkspaceEntry) => SidebarRowModel;
}

function createRowBuilders(args: {
  input: ProjectionInput;
  reuse: ProjectionReuseIndex;
  effectiveSelection: WorkspaceRef | null;
  shortcuts: SidebarShortcutModel;
}): RowBuilders {
  const { input, reuse, effectiveSelection, shortcuts } = args;
  const resolveProject = (
    name: string | null,
    viewKey: string | null,
  ): { name: string; icon: string | null } | null => {
    if (!name) return null;
    return { name, icon: projectIconForViewKey(input.icons, viewKey) };
  };

  const buildRow = (
    sectionKey: string,
    entry: SidebarWorkspaceEntry,
    project: { name: string; icon: string | null } | null,
  ): SidebarRowModel =>
    reuseRow(reuse, sectionKey, {
      key: entry.workspaceKey,
      entry,
      project,
      hostBadge: input.badges.get(entry.serverId) ?? null,
      canPin: input.pinning.has(entry.serverId),
      selected: isRowSelected(effectiveSelection, entry.serverId, entry.workspaceId),
      shortcut: input.showShortcutBadges
        ? (shortcuts.shortcutIndexByWorkspaceKey.get(entry.workspaceKey) ?? null)
        : null,
    });

  return {
    fromPlacement: (sectionKey, placement, projectSource) => {
      const entry = input.workspaceEntriesByKey.get(placement.workspaceKey);
      if (!entry) return null;
      let project: { name: string; icon: string | null } | null = null;
      if (projectSource === "placement") {
        project = resolveProject(placement.projectName, placement.projectViewKey);
      } else if (projectSource === "entry") {
        project = resolveProject(entry.projectName, entry.projectViewKey);
      }
      return buildRow(sectionKey, entry, project);
    },
    fromEntry: (sectionKey, entry) =>
      buildRow(sectionKey, entry, resolveProject(entry.projectName, entry.projectViewKey)),
  };
}

function buildPinnedSection(args: {
  input: ProjectionInput;
  reuse: ProjectionReuseIndex;
  pinnedChats: readonly SidebarWorkspacePlacement[];
  effectiveSelection: WorkspaceRef | null;
  rows: RowBuilders;
}): SidebarSection | null {
  const { input, reuse, pinnedChats, effectiveSelection, rows } = args;
  const pinnedProjectSource = input.groupMode === "project" ? "placement" : "entry";
  const pinnedItems =
    input.groupMode === "project"
      ? pinnedChats
      : pinnedChats.filter((placement) => input.workspaceEntriesByKey.has(placement.workspaceKey));
  if (pinnedItems.length === 0) return null;

  const sectionKey = "section:pinned";
  const pinnedExpanded = input.expanded.has(PINNED_EXPAND_KEY);
  const visibility = selectSidebarGroupVisibility({
    items: pinnedItems,
    expanded: pinnedExpanded,
    collapsed: input.pinnedCollapsed,
    policy: PINNED_VISIBILITY_POLICY,
    selection: effectiveSelection,
  });
  const leading = visibility.leadingItem
    ? rows.fromPlacement(sectionKey, visibility.leadingItem, pinnedProjectSource)
    : null;
  const visibleRows: SidebarRowModel[] = [];
  if (!input.pinnedCollapsed) {
    for (const item of visibility.visibleItems) {
      const row = rows.fromPlacement(sectionKey, item, pinnedProjectSource);
      if (row) visibleRows.push(row);
    }
  }
  const showBody = !input.pinnedCollapsed || leading !== null;
  const body: readonly Block[] = input.pinnedCollapsed
    ? EMPTY_BLOCKS
    : [
        {
          kind: "rows",
          items: visibleRows.length > 0 ? visibleRows : EMPTY_ROWS,
          order: { kind: "pins" },
          testID: "sidebar-pinned-list",
        },
      ];
  const more =
    !input.pinnedCollapsed && visibility.canToggle
      ? {
          expanded: pinnedExpanded,
          hiddenCount: visibility.hiddenCount,
          testID: "sidebar-pinned-show-more",
        }
      : null;

  return reuseSection(reuse, {
    key: sectionKey,
    orderKey: null,
    expandKey: PINNED_EXPAND_KEY,
    layout: "section",
    testID: "sidebar-pinned-section",
    header: {
      level: "section",
      title: input.t("sidebar.pinned.title"),
      label: input.t("sidebar.pinned.title"),
      mark: null,
      fold: { kind: "pinned" },
      collapsed: input.pinnedCollapsed,
      chevron: "afterTitle",
      ruled: false,
      showRule: true,
      peek: leading !== null,
      displayMenu: false,
      create: null,
      menu: null,
      testID: "sidebar-pinned-section-header",
    },
    leading,
    body,
    more,
    bodySpacing: showBody ? { first: "row", last: more ? "link" : "row" } : undefined,
  });
}

/**
 * Single exhaustive sidebar projection. Resolves grouping (Pinned, Project, No project, Status,
 * None), sorting, visibility limits (20 pinned / 7 + non-Done others), folded peeks, promoted
 * overflow leaders, headers, actions, Shift-range visible keys, and 1-9 keyboard shortcuts into
 * one structurally shared immutable snapshot.
 */
export function buildSidebarProjection(
  input: ProjectionInput,
  previous?: SidebarProjection,
): SidebarProjection {
  const reuse = buildReuseIndex(previous);
  const pinnedGroups = splitPinnedSidebarGroups({
    projects: input.projects,
    unownedWorkspaces: input.unownedWorkspaces,
    keys: input.pinnedKeys,
    pinnedWorkspaceOrder: input.pinnedWorkspaceOrder,
  });
  const dynamic = buildDynamicGrouping(input);
  const shortcuts = reuseShortcuts(
    previous?.shortcuts,
    computeShortcutModel(input, pinnedGroups, dynamic),
  );
  const effectiveSelection = resolveEffectiveSelection(input);
  const rows = createRowBuilders({ input, reuse, effectiveSelection, shortcuts });

  const sections: SidebarSection[] = [];
  const pinnedSection = buildPinnedSection({
    input,
    reuse,
    pinnedChats: pinnedGroups.pinnedChats,
    effectiveSelection,
    rows,
  });
  if (pinnedSection) {
    sections.push(pinnedSection);
  }
  sections.push(
    buildWorkspacesSection({
      input,
      reuse,
      pinnedGroups,
      dynamic,
      hasPinnedSection: pinnedSection !== null,
      effectiveSelection,
      rows,
    }),
  );

  const finalSections =
    previous && areArraysShallowEqual(previous.sections, sections) ? previous.sections : sections;
  const rawVisibleKeys = collectVisibleKeys(finalSections);
  const visibleKeys =
    previous && areArraysShallowEqual(previous.visibleKeys, rawVisibleKeys)
      ? previous.visibleKeys
      : rawVisibleKeys;
  const scrollTestID =
    input.groupMode === "project"
      ? "sidebar-project-workspace-list-scroll"
      : "sidebar-status-list-scroll";

  if (
    previous &&
    previous.sections === finalSections &&
    previous.visibleKeys === visibleKeys &&
    previous.shortcuts === shortcuts &&
    previous.scrollTestID === scrollTestID
  ) {
    return previous;
  }

  return {
    sections: finalSections,
    visibleKeys,
    shortcuts,
    scrollTestID,
  };
}

function makeWorkspacesHeader(input: {
  collapsed: boolean;
  ruled: boolean;
  peek: boolean;
}): Header {
  return {
    level: "section",
    title: "Workspaces",
    label: "Workspaces",
    mark: null,
    fold: { kind: "workspaces" },
    collapsed: input.collapsed,
    chevron: "afterTitle",
    ruled: input.ruled,
    showRule: false,
    peek: input.peek,
    displayMenu: true,
    create: null,
    menu: null,
    testID: "sidebar-workspaces-section-header",
  };
}

function buildCollapsedWorkspacesSection(args: {
  reuse: ProjectionReuseIndex;
  hasPinnedSection: boolean;
  leading: SidebarRowModel | null;
}): SidebarSection {
  return reuseSection(args.reuse, {
    key: "section:workspaces",
    orderKey: null,
    expandKey: null,
    layout: "section",
    header: makeWorkspacesHeader({
      collapsed: true,
      ruled: args.hasPinnedSection,
      peek: args.leading !== null,
    }),
    leading: args.leading,
    body: EMPTY_BLOCKS,
    more: null,
    bodySpacing: args.leading ? { first: "row", last: "row" } : undefined,
  });
}

function buildFilterEmptyWorkspacesSection(args: {
  reuse: ProjectionReuseIndex;
  hasPinnedSection: boolean;
}): SidebarSection {
  return reuseSection(args.reuse, {
    key: "section:workspaces",
    orderKey: null,
    expandKey: null,
    layout: "section",
    header: makeWorkspacesHeader({ collapsed: false, ruled: args.hasPinnedSection, peek: false }),
    leading: null,
    body: [{ kind: "empty", view: "clearFilters" }],
    more: null,
    bodySpacing: { first: "row" },
  });
}

function buildProjectWorkspacesSection(args: {
  input: ProjectionInput;
  reuse: ProjectionReuseIndex;
  pinnedGroups: PinnedSidebarGroups;
  hasPinnedSection: boolean;
  effectiveSelection: WorkspaceRef | null;
  rows: RowBuilders;
}): SidebarSection {
  const { input, reuse, pinnedGroups, hasPinnedSection, effectiveSelection, rows } = args;
  const { unpinnedProjects, unpinnedUnownedWorkspaces } = pinnedGroups;
  const layout = resolveWorkspacesSectionLayout({
    projectCount: input.projects.length,
    unpinnedGroupCount: unpinnedProjects.length + (unpinnedUnownedWorkspaces.length > 0 ? 1 : 0),
    hasActiveFilter: input.hasActiveFilter,
    sidebarFilterEmpty: input.sidebarFilterEmpty,
  });

  if (layout.showHeader && input.workspacesCollapsed) {
    const peekPlacement = selectCollapsedRow(
      [...unpinnedUnownedWorkspaces, ...unpinnedProjects.flatMap((project) => project.workspaces)],
      effectiveSelection,
    );
    const leading = peekPlacement
      ? rows.fromPlacement("section:workspaces", peekPlacement, "placement")
      : null;
    return buildCollapsedWorkspacesSection({ reuse, hasPinnedSection, leading });
  }

  let body: readonly Block[];
  if (input.sidebarFilterEmpty) {
    body = [{ kind: "empty", view: "clearFilters" }];
  } else if (layout.showsProjectEmptyState) {
    let emptyView: "addOrImport" | "hostOffline" | "loading" = "addOrImport";
    if (input.isInitialLoad) {
      emptyView = "loading";
    } else if (input.isOfflineWithoutSnapshot) {
      emptyView = "hostOffline";
    }
    body = [{ kind: "empty", view: emptyView }];
  } else {
    body = buildProjectModeBody({
      input,
      reuse,
      unpinnedProjects,
      unpinnedUnownedWorkspaces,
      effectiveSelection,
      makeRowFromPlacement: rows.fromPlacement,
    });
  }

  return reuseSection(reuse, {
    key: "section:workspaces",
    orderKey: null,
    expandKey: null,
    layout: "section",
    header: layout.showHeader
      ? makeWorkspacesHeader({ collapsed: false, ruled: hasPinnedSection, peek: false })
      : null,
    leading: null,
    body,
    more: null,
    bodySpacing: layout.showHeader ? { first: layout.firstItem } : undefined,
  });
}

function buildStatusWorkspacesSection(args: {
  input: ProjectionInput;
  reuse: ProjectionReuseIndex;
  dynamic: DynamicGroupingResult;
  hasPinnedSection: boolean;
  effectiveSelection: WorkspaceRef | null;
  rows: RowBuilders;
}): SidebarSection {
  const { input, reuse, dynamic, hasPinnedSection, effectiveSelection, rows } = args;
  if (input.workspacesCollapsed) {
    const peekEntry = selectCollapsedRow(
      dynamic.statusGroups.flatMap((group) => group.rows),
      effectiveSelection,
    );
    const leading = peekEntry ? rows.fromEntry("section:workspaces", peekEntry) : null;
    return buildCollapsedWorkspacesSection({ reuse, hasPinnedSection, leading });
  }
  if (input.sidebarFilterEmpty) {
    return buildFilterEmptyWorkspacesSection({ reuse, hasPinnedSection });
  }
  const statusSections = dynamic.statusGroups.map((group) =>
    buildStatusGroupSection({
      group,
      input,
      reuse,
      effectiveSelection,
      makeRowFromEntry: rows.fromEntry,
    }),
  );
  let body: readonly Block[];
  if (statusSections.length > 0) {
    body = [{ kind: "sections", items: statusSections, order: null }];
  } else if (input.isInitialLoad) {
    body = [{ kind: "empty", view: "loading" }];
  } else if (input.isOfflineWithoutSnapshot) {
    body = [{ kind: "empty", view: "hostOffline" }];
  } else {
    body = EMPTY_BLOCKS;
  }
  return reuseSection(reuse, {
    key: "section:workspaces",
    orderKey: null,
    expandKey: null,
    layout: "section",
    header: makeWorkspacesHeader({ collapsed: false, ruled: hasPinnedSection, peek: false }),
    leading: null,
    body,
    more: null,
    bodySpacing: { first: statusSections.length > 0 ? "groupHeader" : "row" },
  });
}

function buildFlatWorkspacesSection(args: {
  input: ProjectionInput;
  reuse: ProjectionReuseIndex;
  dynamic: DynamicGroupingResult;
  hasPinnedSection: boolean;
  effectiveSelection: WorkspaceRef | null;
  rows: RowBuilders;
}): SidebarSection {
  const { input, reuse, dynamic, hasPinnedSection, effectiveSelection, rows } = args;
  if (input.workspacesCollapsed) {
    const peekEntry = selectCollapsedRow(dynamic.ungroupedRows, effectiveSelection);
    const leading = peekEntry ? rows.fromEntry("section:workspaces", peekEntry) : null;
    return buildCollapsedWorkspacesSection({ reuse, hasPinnedSection, leading });
  }
  if (input.sidebarFilterEmpty) {
    return buildFilterEmptyWorkspacesSection({ reuse, hasPinnedSection });
  }
  const flatSection =
    dynamic.ungroupedRows.length > 0
      ? buildFlatUngroupedSection({
          rows: dynamic.ungroupedRows,
          input,
          reuse,
          effectiveSelection,
          makeRowFromEntry: rows.fromEntry,
        })
      : null;

  let body: readonly Block[];
  if (flatSection) {
    body = [{ kind: "sections", items: [flatSection], order: null }];
  } else if (input.isInitialLoad) {
    body = [{ kind: "empty", view: "loading" }];
  } else if (input.isOfflineWithoutSnapshot) {
    body = [{ kind: "empty", view: "hostOffline" }];
  } else {
    body = EMPTY_BLOCKS;
  }

  return reuseSection(reuse, {
    key: "section:workspaces",
    orderKey: null,
    expandKey: null,
    layout: "section",
    header: makeWorkspacesHeader({ collapsed: false, ruled: hasPinnedSection, peek: false }),
    leading: null,
    body,
    more: null,
    bodySpacing: { first: "row" },
  });
}

function buildWorkspacesSection(args: {
  input: ProjectionInput;
  reuse: ProjectionReuseIndex;
  pinnedGroups: PinnedSidebarGroups;
  dynamic: DynamicGroupingResult;
  hasPinnedSection: boolean;
  effectiveSelection: WorkspaceRef | null;
  rows: RowBuilders;
}): SidebarSection {
  switch (args.input.groupMode) {
    case "project":
      return buildProjectWorkspacesSection(args);
    case "status":
      return buildStatusWorkspacesSection(args);
    case "none":
      return buildFlatWorkspacesSection(args);
  }
}

function buildProjectModeBody(args: {
  input: ProjectionInput;
  reuse: ProjectionReuseIndex;
  unpinnedProjects: SidebarProjectEntry[];
  unpinnedUnownedWorkspaces: SidebarWorkspacePlacement[];
  effectiveSelection: WorkspaceRef | null;
  makeRowFromPlacement: (
    sectionKey: string,
    placement: SidebarWorkspacePlacement,
    projectSource: "none" | "placement" | "entry",
  ) => SidebarRowModel | null;
}): readonly Block[] {
  const {
    input,
    reuse,
    unpinnedProjects,
    unpinnedUnownedWorkspaces,
    effectiveSelection,
    makeRowFromPlacement,
  } = args;
  const blocks: Block[] = [];
  const workspacePolicy = createWorkspaceVisibilityPolicy<SidebarWorkspacePlacement>(
    input.workspaceEntriesByKey,
  );
  const manualSort = input.workspaceSort === "manual";

  const supportsMultiplicityByServerId = new Map<string, boolean>();
  const supportsNoProjectByServerId = new Map<string, boolean>();
  for (const [serverId, caps] of input.capabilities) {
    supportsMultiplicityByServerId.set(serverId, caps.workspaceMultiplicity);
    supportsNoProjectByServerId.set(serverId, caps.projectlessWorkspaces);
  }

  // Optional fixed No project section above draggable projects.
  if (unpinnedUnownedWorkspaces.length > 0) {
    const noProjectKey = `group:${NO_PROJECT_GROUP_KEY}`;
    const noProjectCollapsed = input.collapsedWorkspaceGroupKeys.has(NO_PROJECT_GROUP_KEY);
    const noProjectExpanded = input.expanded.has(NO_PROJECT_GROUP_KEY);
    const visibility = selectSidebarGroupVisibility({
      items: unpinnedUnownedWorkspaces,
      expanded: noProjectExpanded,
      collapsed: noProjectCollapsed,
      policy: workspacePolicy,
      selection: effectiveSelection,
    });
    const leading = visibility.leadingItem
      ? makeRowFromPlacement(noProjectKey, visibility.leadingItem, "none")
      : null;
    const visibleRows: SidebarRowModel[] = [];
    if (!noProjectCollapsed) {
      for (const item of visibility.visibleItems) {
        const row = makeRowFromPlacement(noProjectKey, item, "none");
        if (row) visibleRows.push(row);
      }
    }

    const groupServerIds = [...new Set(unpinnedUnownedWorkspaces.map((w) => w.serverId))];
    const serverIds = [...new Set([...groupServerIds, ...(input.allServerIds ?? [])])];
    const connectionStatusByServerId = new Map<string, HostRuntimeConnectionStatus>();
    for (const serverId of serverIds) {
      connectionStatusByServerId.set(
        serverId,
        input.connected.has(serverId) ? "online" : "offline",
      );
    }
    const newWorkspaceServerId = resolveNoProjectNewWorkspaceServerId({
      activeServerId: input.selected?.serverId ?? null,
      groupServerIds,
      serverIds,
      connectionStatusByServerId,
      supportsNoProjectByServerId,
    });

    const noProjectSection = reuseSection(reuse, {
      key: noProjectKey,
      orderKey: null,
      expandKey: NO_PROJECT_GROUP_KEY,
      layout: "group",
      testID: "sidebar-no-project-group",
      accessibilityLabel: input.t("sidebar.noProject.title"),
      leadingListTestID: "sidebar-workspace-list-no-project",
      header: {
        level: "group",
        title: input.t("sidebar.noProject.title"),
        label: input.t("sidebar.noProject.title"),
        mark: { kind: "folder" },
        fold: { kind: "group", key: NO_PROJECT_GROUP_KEY },
        collapsed: noProjectCollapsed,
        chevron: "adaptive",
        displayMenu: false,
        create: newWorkspaceServerId
          ? {
              kind: "noProject",
              serverId: newWorkspaceServerId,
              testID: "sidebar-no-project-new-workspace",
            }
          : null,
        menu: null,
        testID: "sidebar-no-project-group-header",
      },
      leading,
      body:
        !noProjectCollapsed && visibleRows.length > 0
          ? [
              {
                kind: "rows",
                items: visibleRows,
                order: null,
                testID: "sidebar-workspace-list-no-project",
              },
            ]
          : EMPTY_BLOCKS,
      more:
        !noProjectCollapsed && visibility.canToggle
          ? {
              expanded: noProjectExpanded,
              hiddenCount: visibility.hiddenCount,
              testID: "sidebar-no-project-show-more",
            }
          : null,
    });
    blocks.push({ kind: "sections", items: [noProjectSection], order: null });
  }

  // Draggable sibling project sections.
  const projectSections: SidebarSection[] = unpinnedProjects.map((project) => {
    const projectKey = `project:${project.viewKey}`;
    const collapsed = input.collapsedProjectKeys.has(project.viewKey);
    const projectExpanded = input.expanded.has(project.viewKey);
    const visibility = selectSidebarGroupVisibility({
      items: project.workspaces,
      expanded: projectExpanded,
      collapsed,
      policy: workspacePolicy,
      selection: effectiveSelection,
    });
    const leading = visibility.leadingItem
      ? makeRowFromPlacement(projectKey, visibility.leadingItem, "none")
      : null;
    const visibleRows: SidebarRowModel[] = [];
    if (!collapsed) {
      for (const item of visibility.visibleItems) {
        const row = makeRowFromPlacement(projectKey, item, "none");
        if (row) visibleRows.push(row);
      }
    }
    const rowModel = buildSidebarProjectRowModel({
      project,
      collapsed,
      supportsMultiplicityByServerId,
      preferredServerId: input.preferredServerId,
    });
    const createTarget: Extract<CreateTarget, { kind: "inProject" }> | null =
      rowModel.trailingAction.kind === "new_workspace"
        ? {
            kind: "inProject",
            host: rowModel.trailingAction.target,
            displayName: project.projectName,
            testID: `sidebar-project-new-worktree-${project.viewKey}`,
            ghostTestID: `sidebar-project-new-workspace-row-${project.viewKey}`,
          }
        : null;

    let body: readonly Block[] = EMPTY_BLOCKS;
    if (!collapsed) {
      if (project.workspaces.length > 0) {
        body = [
          {
            kind: "rows",
            items: visibleRows.length > 0 ? visibleRows : EMPTY_ROWS,
            order: manualSort ? { kind: "workspaces", viewKey: project.viewKey } : null,
            testID: `sidebar-workspace-list-${project.viewKey}`,
          },
        ];
      } else if (createTarget) {
        body = [{ kind: "create", target: createTarget }];
      }
    }

    const aggregateStatus = collapsed
      ? aggregateCollapsedProjectStatus(project.workspaces, input.workspaceEntriesByKey)
      : null;

    return reuseSection(reuse, {
      key: projectKey,
      orderKey: project.viewKey,
      expandKey: project.viewKey,
      layout: "group",
      accessibilityLabel: project.projectName,
      leadingListTestID: `sidebar-workspace-list-${project.viewKey}`,
      header: {
        level: "group",
        title: project.projectName,
        label: project.projectName,
        mark: {
          kind: "icon",
          viewKey: project.viewKey,
          uri: projectIconForViewKey(input.icons, project.viewKey),
          status: aggregateStatus,
        },
        fold: { kind: "project", viewKey: project.viewKey },
        collapsed,
        chevron: "adaptive",
        displayMenu: false,
        create: createTarget,
        menu: {
          viewKey: project.viewKey,
          hosts: project.hosts,
          projectName: project.projectName,
        },
        testID: `sidebar-project-row-${project.viewKey}`,
        inlineChevronTestID: `sidebar-project-chevron-${project.viewKey}`,
      },
      leading,
      body,
      more:
        !collapsed && visibility.canToggle
          ? {
              expanded: projectExpanded,
              hiddenCount: visibility.hiddenCount,
              testID: `sidebar-project-show-more-${project.viewKey}`,
            }
          : null,
    });
  });

  blocks.push({
    kind: "sections",
    items: projectSections.length > 0 ? projectSections : EMPTY_SECTIONS,
    order: { kind: "projects" },
    testID: "sidebar-project-list",
  });

  return blocks;
}

function buildStatusGroupSection(args: {
  group: StatusGroup;
  input: ProjectionInput;
  reuse: ProjectionReuseIndex;
  effectiveSelection: WorkspaceRef | null;
  makeRowFromEntry: (sectionKey: string, entry: SidebarWorkspaceEntry) => SidebarRowModel;
}): SidebarSection {
  const { group, input, reuse, effectiveSelection, makeRowFromEntry } = args;
  const sectionKey = `status:${group.bucket}`;
  const collapsed = input.collapsedWorkspaceGroupKeys.has(group.bucket);
  const groupExpanded = input.expanded.has(group.bucket);
  const visibility = selectSidebarGroupVisibility({
    items: group.rows,
    expanded: groupExpanded,
    collapsed,
    policy: STATUS_GROUP_VISIBILITY_POLICY,
    selection: effectiveSelection,
  });
  const leading = visibility.leadingItem
    ? makeRowFromEntry(sectionKey, visibility.leadingItem)
    : null;
  const visibleRows = collapsed
    ? EMPTY_ROWS
    : visibility.visibleItems.map((entry) => makeRowFromEntry(sectionKey, entry));

  return reuseSection(reuse, {
    key: sectionKey,
    orderKey: null,
    expandKey: group.bucket,
    layout: "group",
    leadingListTestID: `sidebar-status-group-rows-${group.bucket}`,
    header: {
      level: "group",
      title: group.label,
      label: input.t("sidebar.statusGroupAccessibility", { label: group.label }),
      mark: { kind: "bucket", bucket: group.bucket },
      fold: { kind: "group", key: group.bucket },
      collapsed,
      chevron: "trailing",
      displayMenu: false,
      create: null,
      menu: null,
      testID: `sidebar-status-group-${group.bucket}`,
    },
    leading,
    body: collapsed
      ? EMPTY_BLOCKS
      : [
          {
            kind: "rows",
            items: visibleRows,
            order: null,
            testID: `sidebar-status-group-rows-${group.bucket}`,
          },
        ],
    more:
      !collapsed && visibility.canToggle
        ? {
            expanded: groupExpanded,
            hiddenCount: visibility.hiddenCount,
            testID: `sidebar-status-group-show-more-${group.bucket}`,
          }
        : null,
  });
}

function buildFlatUngroupedSection(args: {
  rows: SidebarWorkspaceEntry[];
  input: ProjectionInput;
  reuse: ProjectionReuseIndex;
  effectiveSelection: WorkspaceRef | null;
  makeRowFromEntry: (sectionKey: string, entry: SidebarWorkspaceEntry) => SidebarRowModel;
}): SidebarSection {
  const { rows, input, reuse, effectiveSelection, makeRowFromEntry } = args;
  const sectionKey = `flat:${UNGROUPED_GROUP_KEY}`;
  const groupExpanded = input.expanded.has(UNGROUPED_GROUP_KEY);
  // Headerless group ignores any stale fold entry for "all".
  const visibility = selectSidebarGroupVisibility({
    items: rows,
    expanded: groupExpanded,
    collapsed: false,
    policy: STATUS_GROUP_VISIBILITY_POLICY,
    selection: effectiveSelection,
  });
  const leading = visibility.leadingItem
    ? makeRowFromEntry(sectionKey, visibility.leadingItem)
    : null;
  const visibleRows = visibility.visibleItems.map((entry) => makeRowFromEntry(sectionKey, entry));

  return reuseSection(reuse, {
    key: sectionKey,
    orderKey: null,
    expandKey: UNGROUPED_GROUP_KEY,
    layout: "group",
    header: null,
    leading,
    body: [
      {
        kind: "rows",
        items: visibleRows,
        order: null,
        testID: `sidebar-status-group-rows-${UNGROUPED_GROUP_KEY}`,
      },
    ],
    more: visibility.canToggle
      ? {
          expanded: groupExpanded,
          hiddenCount: visibility.hiddenCount,
          testID: `sidebar-status-group-show-more-${UNGROUPED_GROUP_KEY}`,
        }
      : null,
  });
}
