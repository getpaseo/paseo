import type { TFunction } from "i18next";
import type { CommandCenterWorkspaceAgent } from "@/command-center/results";
import type {
  ResolvedSidebarRowVisibility,
  SidebarRowVisibility,
} from "@/components/sidebar/sidebar-group-visibility";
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
      /** Default capable host when the active workspace's host is not an online capable host. */
      fallbackHost: SidebarProjectHostTarget;
      /** Online capable hosts; preferred when matching the active workspace's host. */
      connectedHosts: readonly SidebarProjectHostTarget[];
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
  project: { name: string; icon: string | null } | null;
  hostBadge: HostBadgeModel | null;
  canPin: boolean;
  /** The agent a sidebar search matched better than the workspace's own text; null otherwise. */
  matchedAgent: CommandCenterWorkspaceAgent | null;
}

export type SectionRowVisibility = SidebarRowVisibility<SidebarRowPlacement, RowOrder>;

export type ResolvedSectionRows = ResolvedSidebarRowVisibility<SidebarRowPlacement, RowOrder>;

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
  /**
   * A search query is shaping this projection: every group is open and untruncated, nothing can be
   * reordered, and folds are not toggled. The saved fold and order preferences are not touched.
   */
  searchActive: boolean;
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
  /**
   * A sidebar search query is active. The projection then shows every group open and in full,
   * disables reordering, and reads the saved collapse state without applying it.
   */
  searchActive?: boolean;
  /** Search rank per workspace key (0 is the best match). Orders rows inside each group. */
  rankByWorkspaceKey?: ReadonlyMap<string, number>;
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
  /** The agent each workspace matched through while a search is active. */
  matchedAgentByWorkspaceKey?: ReadonlyMap<string, CommandCenterWorkspaceAgent>;
};
