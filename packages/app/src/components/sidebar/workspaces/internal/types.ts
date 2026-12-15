import type { TFunction } from "i18next";
import type { SidebarItemKind } from "@/components/sidebar/sidebar-metrics";
import type { SidebarSort } from "@/components/sidebar/sidebar-sort";
import type { StatusBucket } from "@/hooks/sidebar-status-view-model";
import type { PinnedSidebarKeys } from "@/hooks/use-sidebar-pins";
import type {
  SidebarProjectEntry,
  SidebarStateBucket,
  SidebarWorkspaceEntry,
  SidebarWorkspacePlacement,
} from "@/hooks/use-sidebar-workspaces-list";
import type { HostBadgeModel } from "@/hosts/appearance";
import type { SidebarGroupMode } from "@/stores/sidebar-view-store";
import type { SidebarProjectHostTarget } from "@/utils/sidebar-project-row-model";
import type { SidebarShortcutModel } from "@/utils/sidebar-shortcuts";

export type WorkspaceRef = Pick<SidebarWorkspaceEntry, "serverId" | "workspaceId">;

export type Fold =
  | { kind: "pinned" | "workspaces" }
  | { kind: "project"; viewKey: string }
  | { kind: "group"; key: string };

export type RowOrder = { kind: "pins" } | { kind: "workspaces"; viewKey: string };

export interface SectionOrder {
  kind: "projects";
}

export type CreateTarget =
  | {
      kind: "inProject";
      /** Capable hosts (worktree-supported or multiplicity-enabled) in fallback order. Non-empty. */
      hosts: readonly SidebarProjectHostTarget[];
      /** Subset of `hosts` serverIds currently online; preferred when active. */
      connectedServerIds: readonly string[];
      displayName: string;
      testID: string;
      ghostTestID: string;
    }
  | {
      kind: "noProject";
      /** Default serverId when the active workspace's host is not an online capable host. */
      fallbackServerId: string;
      /** Online hosts capable of projectless workspaces; preferred when active. */
      connectedCapableServerIds: readonly string[];
      testID: string;
    };

export type Mark =
  | { kind: "icon"; viewKey: string; uri: string | null; status: SidebarStateBucket | null }
  | { kind: "bucket"; bucket: StatusBucket }
  | { kind: "folder" };

export type ProjectHeaderMenu = Pick<SidebarProjectEntry, "viewKey" | "hosts" | "projectName">;

export interface Header {
  level: "section" | "group";
  title: string;
  label: string;
  mark: Mark | null;
  fold: Fold;
  collapsed: boolean;
  chevron: "afterTitle" | "adaptive" | "trailing";
  ruled?: boolean;
  showRule?: boolean;
  displayMenu: boolean;
  create: CreateTarget | null;
  menu: ProjectHeaderMenu | null;
  testID: string;
  inlineChevronTestID?: string;
}

export interface SidebarRowPlacement {
  key: string;
  serverId: string;
  workspaceId: string;
  project: { name: string; icon: string | null } | null;
  hostBadge: HostBadgeModel | null;
  canPin: boolean;
}

export type SectionRowVisibility =
  | {
      kind: "all";
      items: readonly SidebarRowPlacement[];
      order: RowOrder | null;
      listTestID: string;
    }
  | {
      kind: "collapsed";
      /** Rows hidden under this collapsed header; if active, the matching row peeks as leading. */
      hiddenItems: readonly SidebarRowPlacement[];
      leadingListTestID?: string;
    }
  | {
      kind: "truncated";
      expanded: boolean;
      /** Full ordered rows in this section (shown when expanded or sole overflow is active). */
      allItems: readonly SidebarRowPlacement[];
      /** Baseline rows always visible above "Show more". */
      baselineItems: readonly SidebarRowPlacement[];
      /** Overflow rows hidden behind "Show more" unless expanded or active. Non-empty. */
      overflowItems: readonly SidebarRowPlacement[];
      order: RowOrder | null;
      listTestID: string;
      moreTestID: string;
    };

export type Block =
  | {
      kind: "sections";
      items: readonly SidebarSection[];
      order: SectionOrder | null;
      testID?: string;
    }
  | { kind: "empty"; view: "clearFilters" | "addOrImport" | "loading" }
  | { kind: "create"; target: Extract<CreateTarget, { kind: "inProject" }> };

export interface SectionBodySpacing {
  first: SidebarItemKind;
  last?: SidebarItemKind;
}

export interface SidebarSection {
  /** Namespaced UI identity, separate from persisted fold keys. */
  key: string;
  /** Raw project viewKey for a sortable child section; null when not reorderable. */
  orderKey: string | null;
  /** Key used for ephemeral Show more/less expansion state. */
  expandKey: string | null;
  header: Header | null;
  /** Structural row visibility model for sections that render workspace rows directly. */
  rows: SectionRowVisibility | null;
  body: readonly Block[];
  layout: "section" | "group";
  bodySpacing?: SectionBodySpacing;
  accessibilityLabel?: string;
  testID?: string;
}

export interface SidebarProjection {
  sections: readonly SidebarSection[];
  shortcuts: SidebarShortcutModel;
  scrollTestID: string;
}

export interface HostSidebarCapabilities {
  workspaceMultiplicity: boolean;
  projectlessWorkspaces: boolean;
}

export interface SidebarProjectionInput {
  projects: SidebarProjectEntry[];
  unownedWorkspaces: SidebarWorkspacePlacement[];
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

export type ProjectionInput = SidebarProjectionInput & {
  expanded: ReadonlySet<string>;
  badges: ReadonlyMap<string, HostBadgeModel>;
  icons: ReadonlyMap<string, string | null>;
  pinning: ReadonlySet<string>;
  allServerIds?: readonly string[];
  connected: ReadonlySet<string>;
  capabilities: ReadonlyMap<string, HostSidebarCapabilities>;
  hasActiveFilter: boolean;
  sidebarFilterEmpty: boolean;
  isInitialLoad: boolean;
};
