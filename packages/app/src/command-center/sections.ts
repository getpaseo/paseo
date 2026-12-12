import type { CommandCenterContribution, CommandCenterSublist } from "./contributions";
import {
  buildContributionSections,
  LEADING_SECTION_BAND,
  PINNED_SECTION_BAND,
  scoreSearchFields,
  type CommandCenterArchivedAgentResult,
  type CommandCenterFileResult,
  type CommandCenterResultSection,
  type CommandCenterWorkspaceResult,
} from "./results";
import { buildFarSearchSourceSections, type CommandCenterSearchSource } from "./search-sources";
import type { CommandCenterTab } from "./tabs";
import type { WorkspaceRanker } from "./workspace-search";

/**
 * How many workspaces All leads with before anything is typed. Background workspaces are left
 * out, as the sidebar leaves them out by default.
 */
const RECENT_WORKSPACE_LIMIT = 3;

export interface CommandCenterSectionTitles {
  recentWorkspaces: string;
  workspaces: string;
  archived: string;
  archivedAgents: string;
  archivedWorkspaces: string;
  files: string;
}

export interface CommandCenterSectionsInput {
  tab: CommandCenterTab;
  /** Active drill-down sub-list, or null when viewing the root tabs. */
  sublist?: CommandCenterSublist | null;
  query: string;
  rankWorkspaces: WorkspaceRanker;
  projects?: readonly CommandCenterContribution[];
  workspaces: readonly CommandCenterWorkspaceResult[];
  /** Warm recent archived slice searched synchronously at 0ms in the near band. */
  warmArchivedWorkspaces?: readonly CommandCenterWorkspaceResult[];
  /**
   * Archived workspaces the hosts found: for the query at root, where there are none without
   * one, and for the archived sub-list, which lists the latest without a query.
   */
  archivedWorkspaces: readonly CommandCenterWorkspaceResult[];
  /**
   * The host matched the archived workspaces for this exact query. Its search forgives typos,
   * so its matches stay even when the client cannot score them. Results from the previous
   * query must match on their own.
   */
  archivedMatchedByHost: boolean;
  /** Closes the archived sub-list when the hosts hold more than it lists. */
  archivedFootnote?: string;
  /**
   * The sidebar's Show background preference. Without a query, Workspaces lists background
   * workspaces only when the sidebar does; a query finds them either way.
   */
  showBackground: boolean;
  /** The open workspace's result ID. Recent workspaces leaves it out: the user is already there. */
  currentWorkspaceId: string | null;
  contributions: readonly CommandCenterContribution[];
  files: readonly CommandCenterFileResult[];
  /** The open workspace's archived agents, as its host matched them for the query. */
  archivedAgents?: readonly CommandCenterArchivedAgentResult[];
  /** Host answered for the current query on archived agents; retained rows otherwise filter synchronously. */
  archivedAgentsMatchedByHost?: boolean;
  /**
   * The Archived tab's unqueried archived agents or archived workspaces have not answered yet.
   * Without a query the tab lists nothing until both have, so one list never paints alone and
   * then moves when the other lands.
   */
  archivedListsPending?: boolean;
  /** Additional far-band remote search sources rendered strictly below local sections. */
  farSearchSources?: readonly CommandCenterSearchSource[];
  titles: CommandCenterSectionTitles;
}

function recentWorkspacesSection(input: CommandCenterSectionsInput): CommandCenterResultSection {
  const recent = input
    .rankWorkspaces(input.workspaces, "")
    .filter((workspace) => workspace.id !== input.currentWorkspaceId && !workspace.background)
    .slice(0, RECENT_WORKSPACE_LIMIT);
  return {
    id: "recent-workspaces",
    band: LEADING_SECTION_BAND,
    rank: 0,
    title: input.titles.recentWorkspaces,
    results: recent,
  };
}

/** Active workspaces only; archived results live in their own section strictly after them. */
function workspacesSection(input: CommandCenterSectionsInput): CommandCenterResultSection {
  const listed =
    input.query.trim() || input.showBackground
      ? input.workspaces
      : input.workspaces.filter((workspace) => !workspace.background);
  return {
    id: "workspaces",
    band: PINNED_SECTION_BAND,
    rank: 2,
    title: input.titles.workspaces,
    results: input.rankWorkspaces(listed, input.query),
  };
}

/**
 * Archived workspaces: warm local slice matched synchronously first (0px shift on arrival),
 * followed by deduplicated deep hits from the host.
 */
function archivedSection(input: CommandCenterSectionsInput): CommandCenterResultSection {
  if (!input.query.trim()) {
    return {
      id: "archived",
      band: PINNED_SECTION_BAND,
      rank: 3,
      title: input.titles.archived,
      results: [],
    };
  }
  const warmMatched = input.rankWorkspaces(input.warmArchivedWorkspaces ?? [], input.query, {
    typoTolerant: true,
  });
  const serverById = new Map(
    input.archivedWorkspaces.map((workspace) => [workspace.id, workspace]),
  );
  const enrichedWarm = warmMatched.map((warmRow) => {
    const serverSource = serverById.get(warmRow.id);
    if (!serverSource) return warmRow;
    // Keep the warm row's position (0px shift) while upgrading to the server's fuller agent list.
    return (
      input.rankWorkspaces([serverSource], input.query, {
        keepUnmatched: input.archivedMatchedByHost,
        typoTolerant: true,
      })[0] ?? warmRow
    );
  });
  const warmMatchedIds = new Set(warmMatched.map((workspace) => workspace.id));
  const tailCandidates = input.archivedWorkspaces.filter(
    (workspace) => !warmMatchedIds.has(workspace.id),
  );
  const tailMatched = input.rankWorkspaces(tailCandidates, input.query, {
    keepUnmatched: input.archivedMatchedByHost,
    typoTolerant: true,
  });
  return {
    id: "archived",
    band: PINNED_SECTION_BAND,
    rank: 3,
    title: input.titles.archived,
    results: [...enrichedWarm, ...tailMatched],
  };
}

function filesSection(
  input: CommandCenterSectionsInput,
  options: { hideTitle?: boolean } = {},
): CommandCenterResultSection {
  // File rows are matched by the daemon, so they carry no client-side score and cannot be
  // relevance-compared against the rows that do. Pinning them keeps the section comparator
  // total: band is decided before any score is read.
  return {
    id: "files",
    band: PINNED_SECTION_BAND,
    rank: 4,
    title: options.hideTitle ? undefined : input.titles.files,
    results: input.files,
  };
}

function byLatestActivity(
  left: CommandCenterWorkspaceResult,
  right: CommandCenterWorkspaceResult,
): number {
  return (right.activityAt?.getTime() ?? 0) - (left.activityAt?.getTime() ?? 0);
}

function archivedAgentsForTab(
  input: CommandCenterSectionsInput,
): readonly CommandCenterArchivedAgentResult[] {
  const agents = input.archivedAgents ?? [];
  if (agents.length === 0) return [];
  const hasQuery = Boolean(input.query.trim());
  if (!hasQuery || input.archivedAgentsMatchedByHost !== false) return agents;
  return agents.filter(
    (agent) =>
      scoreSearchFields(
        input.query,
        { visible: [agent.title], hidden: [] },
        { typoTolerant: true },
      ) !== null,
  );
}

/**
 * Inside a workspace with matching archived agents, lists them first under Archived agents and
 * places Archived workspaces below. Outside a workspace (or when none match), lists only
 * archived workspaces with no redundant section header.
 */
function archivedTabSections(input: CommandCenterSectionsInput): CommandCenterResultSection[] {
  const hasQuery = Boolean(input.query.trim());
  if (!hasQuery && input.archivedListsPending) return [];
  const keepUnmatched = !hasQuery || input.archivedMatchedByHost;
  const agents = archivedAgentsForTab(input);
  const workspaces = Array.from(
    input.rankWorkspaces(input.archivedWorkspaces, input.query, {
      keepUnmatched,
      typoTolerant: hasQuery,
    }),
  ).sort(byLatestActivity);
  return [
    {
      id: "archived-agents",
      band: PINNED_SECTION_BAND,
      rank: 0,
      title: input.titles.archivedAgents,
      results: agents,
    },
    {
      id: "archived-workspaces",
      band: PINNED_SECTION_BAND,
      rank: 1,
      title: agents.length > 0 ? input.titles.archivedWorkspaces : undefined,
      // `Array.from` copies before sorting: Hermes has no `toSorted`.
      results: workspaces,
      footnote: input.archivedFootnote,
    },
  ];
}

/**
 * The sections the current Command Center view shows. When a sub-list is active it owns the
 * whole list; otherwise All mixes top-level results and leads with recent workspaces until
 * something is typed, while Workspaces, Archived, and Actions list their own kind.
 */
export function buildCommandCenterSections(
  input: CommandCenterSectionsInput,
): CommandCenterResultSection[] {
  if (input.sublist) {
    if (input.sublist.kind === "workspace-files") {
      return [filesSection(input, { hideTitle: true })];
    }
    return buildContributionSections(input.sublist.items, input.query, {
      includeQueryOnly: true,
      hideSectionTitle: true,
    });
  }
  switch (input.tab) {
    case "all": {
      const actions = buildContributionSections(input.contributions, input.query);
      if (!input.query.trim()) return [recentWorkspacesSection(input), ...actions];
      const projects = buildContributionSections(input.projects ?? [], input.query);
      return [
        ...actions,
        ...projects,
        workspacesSection(input),
        archivedSection(input),
        ...buildFarSearchSourceSections(input.farSearchSources ?? []),
      ];
    }
    case "workspaces": {
      const farSections = input.query.trim()
        ? buildFarSearchSourceSections(input.farSearchSources ?? [])
        : [];
      return [workspacesSection(input), archivedSection(input), ...farSections];
    }
    case "archived":
      return archivedTabSections(input);
    case "actions":
      return buildContributionSections(input.contributions, input.query, {
        includeQueryOnly: true,
      });
  }
}
