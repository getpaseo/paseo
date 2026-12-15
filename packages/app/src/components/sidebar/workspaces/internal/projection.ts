import equal from "fast-deep-equal";
import {
  createWorkspaceVisibilityPolicy,
  type SidebarGroupVisibilityPolicy,
} from "@/components/sidebar/sidebar-group-visibility";
import { resolveUngroupedSortForHosts } from "@/components/sidebar/sidebar-sort";
import { buildStatusGroups, type StatusGroup } from "@/hooks/sidebar-status-view-model";
import { sortUngroupedWorkspaces } from "@/hooks/sidebar-ungrouped-view-model";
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
import type { SidebarGroupMode } from "@/stores/sidebar-view-store";
import { aggregateSidebarStateBuckets } from "@/utils/sidebar-agent-state";
import {
  resolveNoProjectNewWorkspaceServerId,
  type SidebarProjectHostTarget,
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
  SectionRowVisibility,
  SidebarProjection,
  SidebarProjectionInput,
  SidebarRowPlacement,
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
const EMPTY_ROWS: readonly SidebarRowPlacement[] = [];

interface ProjectionReuseIndex {
  sections: Map<string, SidebarSection>;
  rows: Map<string, SidebarRowPlacement>;
}

function buildReuseIndex(previous: SidebarProjection | undefined): ProjectionReuseIndex {
  const sections = new Map<string, SidebarSection>();
  const rows = new Map<string, SidebarRowPlacement>();
  if (!previous) return { sections, rows };

  const indexRowList = (sectionKey: string, items: readonly SidebarRowPlacement[]) => {
    for (const row of items) {
      rows.set(`${sectionKey}\u0000${row.key}`, row);
    }
  };

  const visit = (section: SidebarSection) => {
    sections.set(section.key, section);
    if (section.rows) {
      switch (section.rows.kind) {
        case "all":
          indexRowList(section.key, section.rows.items);
          break;
        case "collapsed":
          indexRowList(section.key, section.rows.hiddenItems);
          break;
        case "truncated":
          indexRowList(section.key, section.rows.allItems);
          break;
      }
    }
    for (const block of section.body) {
      if (block.kind === "sections") {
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

function areProjectHostTargetsEqual(
  a: readonly SidebarProjectHostTarget[],
  b: readonly SidebarProjectHostTarget[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.serverId !== right.serverId ||
      left.projectId !== right.projectId ||
      left.iconWorkingDir !== right.iconWorkingDir
    ) {
      return false;
    }
  }
  return true;
}

function areCreateTargetsEqual(a: CreateTarget | null, b: CreateTarget | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "noProject" && b.kind === "noProject") {
    return (
      a.fallbackServerId === b.fallbackServerId &&
      a.testID === b.testID &&
      areArraysShallowEqual(a.connectedCapableServerIds, b.connectedCapableServerIds)
    );
  }
  if (a.kind === "inProject" && b.kind === "inProject") {
    return (
      a.displayName === b.displayName &&
      a.testID === b.testID &&
      a.ghostTestID === b.ghostTestID &&
      areArraysShallowEqual(a.connectedServerIds, b.connectedServerIds) &&
      areProjectHostTargetsEqual(a.hosts, b.hosts)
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

function areTruncatedRowsEqual(
  prev: Extract<SectionRowVisibility, { kind: "truncated" }>,
  next: Extract<SectionRowVisibility, { kind: "truncated" }>,
): boolean {
  return (
    prev.expanded === next.expanded &&
    prev.listTestID === next.listTestID &&
    prev.moreTestID === next.moreTestID &&
    areRowOrdersEqual(prev.order, next.order) &&
    areArraysShallowEqual(prev.allItems, next.allItems) &&
    areArraysShallowEqual(prev.baselineItems, next.baselineItems) &&
    areArraysShallowEqual(prev.overflowItems, next.overflowItems)
  );
}

function reuseSectionRowVisibility(
  prev: SectionRowVisibility | null,
  next: SectionRowVisibility | null,
): SectionRowVisibility | null {
  if (prev === next) return prev;
  if (!prev || !next || prev.kind !== next.kind) return next;
  if (prev.kind === "all" && next.kind === "all") {
    const isSame =
      prev.listTestID === next.listTestID &&
      areRowOrdersEqual(prev.order, next.order) &&
      areArraysShallowEqual(prev.items, next.items);
    return isSame ? prev : next;
  }
  if (prev.kind === "collapsed" && next.kind === "collapsed") {
    const isSame =
      prev.leadingListTestID === next.leadingListTestID &&
      areArraysShallowEqual(prev.hiddenItems, next.hiddenItems);
    return isSame ? prev : next;
  }
  if (prev.kind === "truncated" && next.kind === "truncated") {
    return areTruncatedRowsEqual(prev, next) ? prev : next;
  }
  return next;
}

function reuseSection(reuse: ProjectionReuseIndex, next: SidebarSection): SidebarSection {
  const prev = reuse.sections.get(next.key);
  if (!prev) return next;

  const header = reuseHeader(prev.header, next.header);
  const rows = reuseSectionRowVisibility(prev.rows, next.rows);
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
    prev.rows === rows &&
    prev.body === body &&
    prev.layout === next.layout &&
    areBodySpacingsEqual(prev.bodySpacing, next.bodySpacing) &&
    prev.accessibilityLabel === next.accessibilityLabel &&
    prev.testID === next.testID
  ) {
    return prev;
  }

  return {
    ...next,
    header,
    rows,
    body,
  };
}

function reuseRow(reuse: ProjectionReuseIndex, sectionKey: string, next: SidebarRowPlacement) {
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
    prev.serverId === next.serverId &&
    prev.workspaceId === next.workspaceId &&
    projectSame &&
    areHostBadgesEqual(prev.hostBadge, next.hostBadge) &&
    prev.canPin === next.canPin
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

/**
 * Gates cold root `/` route params out of project-mode highlighting, collapsed peeks, and
 * promoted overflow leaders until a workspace route or Settings visit is active. Status/None
 * preserve their direct selection behavior.
 */
export function resolveEffectiveSidebarSelection(input: {
  selected: WorkspaceRef | null;
  selectionEnabled: boolean;
  groupMode: SidebarGroupMode;
}): WorkspaceRef | null {
  if (input.groupMode === "project" && !input.selectionEnabled) {
    return null;
  }
  return input.selected;
}

export function resolveProjectCreateHost(
  target: Extract<CreateTarget, { kind: "inProject" }>,
  activeServerId: string | null,
): SidebarProjectHostTarget {
  if (activeServerId && target.connectedServerIds.includes(activeServerId)) {
    const match = target.hosts.find((host) => host.serverId === activeServerId);
    if (match) return match;
  }
  return target.hosts[0]!;
}

export function resolveNoProjectCreateServerId(
  target: Extract<CreateTarget, { kind: "noProject" }>,
  activeServerId: string | null,
): string {
  if (activeServerId && target.connectedCapableServerIds.includes(activeServerId)) {
    return activeServerId;
  }
  return target.fallbackServerId;
}

export interface ResolvedSectionRows {
  leading: SidebarRowPlacement | null;
  items: readonly SidebarRowPlacement[];
  order: RowOrder | null;
  listTestID: string | null;
  leadingListTestID: string | null;
  more: { expanded: boolean; hiddenCount: number; testID: string } | null;
}

const EMPTY_RESOLVED_SECTION_ROWS: ResolvedSectionRows = {
  leading: null,
  items: EMPTY_ROWS,
  order: null,
  listTestID: null,
  leadingListTestID: null,
  more: null,
};

/**
 * Pure one-way visibility resolver shared by `SidebarSectionView` and imperative Shift+click
 * `collectVisibleKeys`. Normal uncollapsed non-overflowing sections (`kind === "all"`) ignore
 * selection completely; only `collapsed` and `truncated` sections inspect `activeSelectionKey`.
 */
export function resolveSectionVisibility(
  rows: SectionRowVisibility | null,
  activeSelectionKey: string | null,
): ResolvedSectionRows {
  if (rows === null) {
    return EMPTY_RESOLVED_SECTION_ROWS;
  }
  switch (rows.kind) {
    case "all":
      return {
        leading: null,
        items: rows.items,
        order: rows.order,
        listTestID: rows.listTestID,
        leadingListTestID: null,
        more: null,
      };
    case "collapsed": {
      const leading =
        activeSelectionKey !== null
          ? (rows.hiddenItems.find((row) => row.key === activeSelectionKey) ?? null)
          : null;
      return {
        leading,
        items: EMPTY_ROWS,
        order: null,
        listTestID: null,
        leadingListTestID: rows.leadingListTestID ?? null,
        more: null,
      };
    }
    case "truncated": {
      const matchedOverflow =
        activeSelectionKey !== null
          ? (rows.overflowItems.find((row) => row.key === activeSelectionKey) ?? null)
          : null;
      const hiddenCount = rows.overflowItems.length - (matchedOverflow ? 1 : 0);
      const canToggle = hiddenCount > 0;
      if (rows.expanded || !canToggle) {
        return {
          leading: null,
          items: rows.allItems,
          order: rows.order,
          listTestID: rows.listTestID,
          leadingListTestID: null,
          more: canToggle
            ? { expanded: rows.expanded, hiddenCount, testID: rows.moreTestID }
            : null,
        };
      }
      return {
        leading: matchedOverflow,
        items: rows.baselineItems,
        order: rows.order,
        listTestID: rows.listTestID,
        leadingListTestID: null,
        more: { expanded: false, hiddenCount, testID: rows.moreTestID },
      };
    }
  }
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

export function collectVisibleKeys(
  sections: readonly SidebarSection[],
  activeSelectionKey: string | null = null,
): string[] {
  const keys: string[] = [];
  const visit = (section: SidebarSection) => {
    const resolved = resolveSectionVisibility(section.rows, activeSelectionKey);
    if (resolved.leading) {
      keys.push(resolved.leading.key);
    }
    for (const row of resolved.items) {
      keys.push(row.key);
    }
    for (const block of section.body) {
      if (block.kind === "sections") {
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

function buildRowVisibility<T>(args: {
  items: readonly T[];
  collapsed: boolean;
  expanded: boolean;
  policy: SidebarGroupVisibilityPolicy<T>;
  toRow: (item: T) => SidebarRowPlacement | null;
  order: RowOrder | null;
  listTestID: string;
  moreTestID: string;
  leadingListTestID?: string;
}): SectionRowVisibility {
  const {
    items,
    collapsed,
    expanded,
    policy,
    toRow,
    order,
    listTestID,
    moreTestID,
    leadingListTestID,
  } = args;

  if (collapsed) {
    const hiddenItems: SidebarRowPlacement[] = [];
    for (const item of items) {
      const row = toRow(item);
      if (row) hiddenItems.push(row);
    }
    return {
      kind: "collapsed",
      hiddenItems: hiddenItems.length > 0 ? hiddenItems : EMPTY_ROWS,
      leadingListTestID,
    };
  }

  const limit = policy.kind === "pinned" ? 20 : 7;
  const allItems: SidebarRowPlacement[] = [];
  const baselineItems: SidebarRowPlacement[] = [];
  const overflowItems: SidebarRowPlacement[] = [];

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    const inBaseline =
      index < limit || (policy.kind === "workspaces" && policy.getStatusBucket(item) !== "done");
    const row = toRow(item);
    if (!row) continue;
    allItems.push(row);
    if (inBaseline) {
      baselineItems.push(row);
    } else {
      overflowItems.push(row);
    }
  }

  if (overflowItems.length === 0) {
    return {
      kind: "all",
      items: allItems.length > 0 ? allItems : EMPTY_ROWS,
      order,
      listTestID,
    };
  }

  return {
    kind: "truncated",
    expanded,
    allItems,
    baselineItems,
    overflowItems,
    order,
    listTestID,
    moreTestID,
  };
}

interface RowBuilders {
  fromPlacement: (
    sectionKey: string,
    placement: SidebarWorkspacePlacement,
    projectSource: "none" | "placement" | "entry",
  ) => SidebarRowPlacement | null;
  fromEntry: (sectionKey: string, entry: SidebarWorkspaceEntry) => SidebarRowPlacement;
}

function createRowBuilders(args: {
  input: ProjectionInput;
  reuse: ProjectionReuseIndex;
}): RowBuilders {
  const { input, reuse } = args;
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
  ): SidebarRowPlacement =>
    reuseRow(reuse, sectionKey, {
      key: entry.workspaceKey,
      serverId: entry.serverId,
      workspaceId: entry.workspaceId,
      project,
      hostBadge: input.badges.get(entry.serverId) ?? null,
      canPin: input.pinning.has(entry.serverId),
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
  rows: RowBuilders;
}): SidebarSection | null {
  const { input, reuse, pinnedChats, rows } = args;
  const pinnedProjectSource = input.groupMode === "project" ? "placement" : "entry";
  const pinnedItems =
    input.groupMode === "project"
      ? pinnedChats
      : pinnedChats.filter((placement) => input.workspaceEntriesByKey.has(placement.workspaceKey));
  if (pinnedItems.length === 0) return null;

  const sectionKey = "section:pinned";
  const pinnedExpanded = input.expanded.has(PINNED_EXPAND_KEY);
  const sectionRows = buildRowVisibility({
    items: pinnedItems,
    collapsed: input.pinnedCollapsed,
    expanded: pinnedExpanded,
    policy: PINNED_VISIBILITY_POLICY,
    toRow: (item) => rows.fromPlacement(sectionKey, item, pinnedProjectSource),
    order: { kind: "pins" },
    listTestID: "sidebar-pinned-list",
    moreTestID: "sidebar-pinned-show-more",
  });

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
      displayMenu: false,
      create: null,
      menu: null,
      testID: "sidebar-pinned-section-header",
    },
    rows: sectionRows,
    body: EMPTY_BLOCKS,
  });
}

/**
 * Single exhaustive pure structural sidebar projection. Resolves grouping (Pinned, Project,
 * No project, Status, None), sorting, visibility boundaries (20 pinned / 7 + non-Done others),
 * headers, actions, and 1-9 keyboard shortcuts into one structurally shared immutable snapshot —
 * free of live row entries, active selection, and shortcut badge display state.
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
  const rows = createRowBuilders({ input, reuse });

  const sections: SidebarSection[] = [];
  const pinnedSection = buildPinnedSection({
    input,
    reuse,
    pinnedChats: pinnedGroups.pinnedChats,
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
      rows,
    }),
  );

  const finalSections =
    previous && areArraysShallowEqual(previous.sections, sections) ? previous.sections : sections;
  const scrollTestID =
    input.groupMode === "project"
      ? "sidebar-project-workspace-list-scroll"
      : "sidebar-status-list-scroll";

  if (
    previous &&
    previous.sections === finalSections &&
    previous.shortcuts === shortcuts &&
    previous.scrollTestID === scrollTestID
  ) {
    return previous;
  }

  return {
    sections: finalSections,
    shortcuts,
    scrollTestID,
  };
}

function makeWorkspacesHeader(input: { collapsed: boolean; ruled: boolean }): Header {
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
    displayMenu: true,
    create: null,
    menu: null,
    testID: "sidebar-workspaces-section-header",
  };
}

function buildCollapsedWorkspacesSection(args: {
  reuse: ProjectionReuseIndex;
  hasPinnedSection: boolean;
  hiddenItems: readonly SidebarRowPlacement[];
}): SidebarSection {
  return reuseSection(args.reuse, {
    key: "section:workspaces",
    orderKey: null,
    expandKey: null,
    layout: "section",
    header: makeWorkspacesHeader({
      collapsed: true,
      ruled: args.hasPinnedSection,
    }),
    rows: {
      kind: "collapsed",
      hiddenItems: args.hiddenItems.length > 0 ? args.hiddenItems : EMPTY_ROWS,
    },
    body: EMPTY_BLOCKS,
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
    header: makeWorkspacesHeader({ collapsed: false, ruled: args.hasPinnedSection }),
    rows: null,
    body: [{ kind: "empty", view: "clearFilters" }],
    bodySpacing: { first: "row" },
  });
}

function buildProjectWorkspacesSection(args: {
  input: ProjectionInput;
  reuse: ProjectionReuseIndex;
  pinnedGroups: PinnedSidebarGroups;
  hasPinnedSection: boolean;
  rows: RowBuilders;
}): SidebarSection {
  const { input, reuse, pinnedGroups, hasPinnedSection, rows } = args;
  const { unpinnedProjects, unpinnedUnownedWorkspaces } = pinnedGroups;
  const layout = resolveWorkspacesSectionLayout({
    projectCount: input.projects.length,
    unpinnedGroupCount: unpinnedProjects.length + (unpinnedUnownedWorkspaces.length > 0 ? 1 : 0),
    hasActiveFilter: input.hasActiveFilter,
    sidebarFilterEmpty: input.sidebarFilterEmpty,
  });

  if (layout.showHeader && input.workspacesCollapsed) {
    const hiddenItems: SidebarRowPlacement[] = [];
    for (const placement of unpinnedUnownedWorkspaces) {
      const row = rows.fromPlacement("section:workspaces", placement, "placement");
      if (row) hiddenItems.push(row);
    }
    for (const project of unpinnedProjects) {
      for (const placement of project.workspaces) {
        const row = rows.fromPlacement("section:workspaces", placement, "placement");
        if (row) hiddenItems.push(row);
      }
    }
    return buildCollapsedWorkspacesSection({ reuse, hasPinnedSection, hiddenItems });
  }

  let body: readonly Block[];
  if (input.sidebarFilterEmpty) {
    body = [{ kind: "empty", view: "clearFilters" }];
  } else if (layout.showsProjectEmptyState) {
    body = [{ kind: "empty", view: input.isInitialLoad ? "loading" : "addOrImport" }];
  } else {
    body = buildProjectModeBody({
      input,
      reuse,
      unpinnedProjects,
      unpinnedUnownedWorkspaces,
      makeRowFromPlacement: rows.fromPlacement,
    });
  }

  return reuseSection(reuse, {
    key: "section:workspaces",
    orderKey: null,
    expandKey: null,
    layout: "section",
    header: layout.showHeader
      ? makeWorkspacesHeader({ collapsed: false, ruled: hasPinnedSection })
      : null,
    rows: null,
    body,
    bodySpacing: layout.showHeader ? { first: layout.firstItem } : undefined,
  });
}

function buildStatusWorkspacesSection(args: {
  input: ProjectionInput;
  reuse: ProjectionReuseIndex;
  dynamic: DynamicGroupingResult;
  hasPinnedSection: boolean;
  rows: RowBuilders;
}): SidebarSection {
  const { input, reuse, dynamic, hasPinnedSection, rows } = args;
  if (input.workspacesCollapsed) {
    const hiddenItems = dynamic.statusGroups.flatMap((group) =>
      group.rows.map((entry) => rows.fromEntry("section:workspaces", entry)),
    );
    return buildCollapsedWorkspacesSection({ reuse, hasPinnedSection, hiddenItems });
  }
  if (input.sidebarFilterEmpty) {
    return buildFilterEmptyWorkspacesSection({ reuse, hasPinnedSection });
  }
  const statusSections = dynamic.statusGroups.map((group) =>
    buildStatusGroupSection({
      group,
      input,
      reuse,
      makeRowFromEntry: rows.fromEntry,
    }),
  );
  let body: readonly Block[];
  if (statusSections.length > 0) {
    body = [{ kind: "sections", items: statusSections, order: null }];
  } else if (input.isInitialLoad) {
    body = [{ kind: "empty", view: "loading" }];
  } else {
    body = EMPTY_BLOCKS;
  }
  return reuseSection(reuse, {
    key: "section:workspaces",
    orderKey: null,
    expandKey: null,
    layout: "section",
    header: makeWorkspacesHeader({ collapsed: false, ruled: hasPinnedSection }),
    rows: null,
    body,
    bodySpacing: { first: statusSections.length > 0 ? "groupHeader" : "row" },
  });
}

function buildFlatWorkspacesSection(args: {
  input: ProjectionInput;
  reuse: ProjectionReuseIndex;
  dynamic: DynamicGroupingResult;
  hasPinnedSection: boolean;
  rows: RowBuilders;
}): SidebarSection {
  const { input, reuse, dynamic, hasPinnedSection, rows } = args;
  if (input.workspacesCollapsed) {
    const hiddenItems = dynamic.ungroupedRows.map((entry) =>
      rows.fromEntry("section:workspaces", entry),
    );
    return buildCollapsedWorkspacesSection({ reuse, hasPinnedSection, hiddenItems });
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
          makeRowFromEntry: rows.fromEntry,
        })
      : null;

  let body: readonly Block[];
  if (flatSection) {
    body = [{ kind: "sections", items: [flatSection], order: null }];
  } else if (input.isInitialLoad) {
    body = [{ kind: "empty", view: "loading" }];
  } else {
    body = EMPTY_BLOCKS;
  }

  return reuseSection(reuse, {
    key: "section:workspaces",
    orderKey: null,
    expandKey: null,
    layout: "section",
    header: makeWorkspacesHeader({ collapsed: false, ruled: hasPinnedSection }),
    rows: null,
    body,
    bodySpacing: { first: "row" },
  });
}

function buildWorkspacesSection(args: {
  input: ProjectionInput;
  reuse: ProjectionReuseIndex;
  pinnedGroups: PinnedSidebarGroups;
  dynamic: DynamicGroupingResult;
  hasPinnedSection: boolean;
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

function resolveCapableProjectHosts(
  project: SidebarProjectEntry,
  supportsMultiplicityByServerId: ReadonlyMap<string, boolean>,
): SidebarProjectHostTarget[] {
  const hosts: SidebarProjectHostTarget[] = [];
  for (const host of project.hosts) {
    if (
      host.worktreeSupport === "unsupported" &&
      !supportsMultiplicityByServerId.get(host.serverId)
    ) {
      continue;
    }
    const iconWorkingDir = host.iconWorkingDir.trim();
    if (!host.serverId || !iconWorkingDir) continue;
    hosts.push({
      serverId: host.serverId,
      projectId: host.projectId,
      iconWorkingDir,
      customIconRevision: host.customIconRevision,
      iconRevision: host.iconRevision,
    });
  }
  return hosts;
}

function buildProjectModeBody(args: {
  input: ProjectionInput;
  reuse: ProjectionReuseIndex;
  unpinnedProjects: SidebarProjectEntry[];
  unpinnedUnownedWorkspaces: SidebarWorkspacePlacement[];
  makeRowFromPlacement: (
    sectionKey: string,
    placement: SidebarWorkspacePlacement,
    projectSource: "none" | "placement" | "entry",
  ) => SidebarRowPlacement | null;
}): readonly Block[] {
  const { input, reuse, unpinnedProjects, unpinnedUnownedWorkspaces, makeRowFromPlacement } = args;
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
    const noProjectRows = buildRowVisibility({
      items: unpinnedUnownedWorkspaces,
      collapsed: noProjectCollapsed,
      expanded: noProjectExpanded,
      policy: workspacePolicy,
      toRow: (item) => makeRowFromPlacement(noProjectKey, item, "none"),
      order: null,
      listTestID: "sidebar-workspace-list-no-project",
      moreTestID: "sidebar-no-project-show-more",
      leadingListTestID: "sidebar-workspace-list-no-project",
    });

    const groupServerIds = [...new Set(unpinnedUnownedWorkspaces.map((w) => w.serverId))];
    const serverIds = [...new Set([...groupServerIds, ...(input.allServerIds ?? [])])];
    const connectionStatusByServerId = new Map<string, HostRuntimeConnectionStatus>();
    for (const serverId of serverIds) {
      connectionStatusByServerId.set(
        serverId,
        input.connected.has(serverId) ? "online" : "offline",
      );
    }
    const fallbackServerId = resolveNoProjectNewWorkspaceServerId({
      activeServerId: null,
      groupServerIds,
      serverIds,
      connectionStatusByServerId,
      supportsNoProjectByServerId,
    });
    const connectedCapableServerIds = serverIds.filter(
      (serverId) =>
        input.connected.has(serverId) && supportsNoProjectByServerId.get(serverId) === true,
    );

    const noProjectSection = reuseSection(reuse, {
      key: noProjectKey,
      orderKey: null,
      expandKey: NO_PROJECT_GROUP_KEY,
      layout: "group",
      testID: "sidebar-no-project-group",
      accessibilityLabel: input.t("sidebar.noProject.title"),
      header: {
        level: "group",
        title: input.t("sidebar.noProject.title"),
        label: input.t("sidebar.noProject.title"),
        mark: { kind: "folder" },
        fold: { kind: "group", key: NO_PROJECT_GROUP_KEY },
        collapsed: noProjectCollapsed,
        chevron: "adaptive",
        displayMenu: false,
        create: fallbackServerId
          ? {
              kind: "noProject",
              fallbackServerId,
              connectedCapableServerIds,
              testID: "sidebar-no-project-new-workspace",
            }
          : null,
        menu: null,
        testID: "sidebar-no-project-group-header",
      },
      rows: noProjectRows.kind === "all" && noProjectRows.items.length === 0 ? null : noProjectRows,
      body: EMPTY_BLOCKS,
    });
    blocks.push({ kind: "sections", items: [noProjectSection], order: null });
  }

  // Draggable sibling project sections.
  const projectSections: SidebarSection[] = unpinnedProjects.map((project) => {
    const projectKey = `project:${project.viewKey}`;
    const collapsed = input.collapsedProjectKeys.has(project.viewKey);
    const projectExpanded = input.expanded.has(project.viewKey);
    const capableHosts = resolveCapableProjectHosts(project, supportsMultiplicityByServerId);
    const connectedServerIds = capableHosts
      .map((host) => host.serverId)
      .filter((serverId) => input.connected.has(serverId));
    const createTarget: Extract<CreateTarget, { kind: "inProject" }> | null =
      capableHosts.length > 0
        ? {
            kind: "inProject",
            hosts: capableHosts,
            connectedServerIds,
            displayName: project.projectName,
            testID: `sidebar-project-new-worktree-${project.viewKey}`,
            ghostTestID: `sidebar-project-new-workspace-row-${project.viewKey}`,
          }
        : null;

    let projectRows: SectionRowVisibility | null = null;
    let body: readonly Block[] = EMPTY_BLOCKS;
    if (collapsed) {
      projectRows = buildRowVisibility({
        items: project.workspaces,
        collapsed: true,
        expanded: false,
        policy: workspacePolicy,
        toRow: (item) => makeRowFromPlacement(projectKey, item, "none"),
        order: null,
        listTestID: `sidebar-workspace-list-${project.viewKey}`,
        moreTestID: `sidebar-project-show-more-${project.viewKey}`,
        leadingListTestID: `sidebar-workspace-list-${project.viewKey}`,
      });
    } else if (project.workspaces.length > 0) {
      projectRows = buildRowVisibility({
        items: project.workspaces,
        collapsed: false,
        expanded: projectExpanded,
        policy: workspacePolicy,
        toRow: (item) => makeRowFromPlacement(projectKey, item, "none"),
        order: manualSort ? { kind: "workspaces", viewKey: project.viewKey } : null,
        listTestID: `sidebar-workspace-list-${project.viewKey}`,
        moreTestID: `sidebar-project-show-more-${project.viewKey}`,
      });
    } else if (createTarget) {
      body = [{ kind: "create", target: createTarget }];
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
      rows: projectRows,
      body,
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
  makeRowFromEntry: (sectionKey: string, entry: SidebarWorkspaceEntry) => SidebarRowPlacement;
}): SidebarSection {
  const { group, input, reuse, makeRowFromEntry } = args;
  const sectionKey = `status:${group.bucket}`;
  const collapsed = input.collapsedWorkspaceGroupKeys.has(group.bucket);
  const groupExpanded = input.expanded.has(group.bucket);
  const sectionRows = buildRowVisibility({
    items: group.rows,
    collapsed,
    expanded: groupExpanded,
    policy: STATUS_GROUP_VISIBILITY_POLICY,
    toRow: (entry) => makeRowFromEntry(sectionKey, entry),
    order: null,
    listTestID: `sidebar-status-group-rows-${group.bucket}`,
    moreTestID: `sidebar-status-group-show-more-${group.bucket}`,
    leadingListTestID: `sidebar-status-group-rows-${group.bucket}`,
  });

  return reuseSection(reuse, {
    key: sectionKey,
    orderKey: null,
    expandKey: group.bucket,
    layout: "group",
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
    rows: sectionRows,
    body: EMPTY_BLOCKS,
  });
}

function buildFlatUngroupedSection(args: {
  rows: SidebarWorkspaceEntry[];
  input: ProjectionInput;
  reuse: ProjectionReuseIndex;
  makeRowFromEntry: (sectionKey: string, entry: SidebarWorkspaceEntry) => SidebarRowPlacement;
}): SidebarSection {
  const { rows, input, reuse, makeRowFromEntry } = args;
  const sectionKey = `flat:${UNGROUPED_GROUP_KEY}`;
  const groupExpanded = input.expanded.has(UNGROUPED_GROUP_KEY);
  // Headerless group ignores any stale fold entry for "all".
  const sectionRows = buildRowVisibility({
    items: rows,
    collapsed: false,
    expanded: groupExpanded,
    policy: STATUS_GROUP_VISIBILITY_POLICY,
    toRow: (entry) => makeRowFromEntry(sectionKey, entry),
    order: null,
    listTestID: `sidebar-status-group-rows-${UNGROUPED_GROUP_KEY}`,
    moreTestID: `sidebar-status-group-show-more-${UNGROUPED_GROUP_KEY}`,
  });

  return reuseSection(reuse, {
    key: sectionKey,
    orderKey: null,
    expandKey: UNGROUPED_GROUP_KEY,
    layout: "group",
    header: null,
    rows: sectionRows,
    body: EMPTY_BLOCKS,
  });
}
