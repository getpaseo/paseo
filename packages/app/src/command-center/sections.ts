import type { PlacedRow } from "@/search";
import type { CommandCenterContribution, CommandCenterSublist } from "./contributions";
import {
  buildContributionSections,
  LEADING_SECTION_BAND,
  PINNED_SECTION_BAND,
  REMOTE_SECTION_BAND,
  type CommandCenterFileResult,
  type CommandCenterResult,
  type CommandCenterResultSection,
  type CommandCenterWorkspaceResult,
} from "./results";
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
  moreArchivedAgents: string;
  moreArchivedWorkspaces: string;
  files: string;
}

export interface CommandCenterSectionsInput {
  tab: CommandCenterTab;
  /** Active drill-down sub-list, or null when viewing the root tabs. */
  sublist?: CommandCenterSublist | null;
  query: string;
  rankWorkspaces: WorkspaceRanker;
  workspaces: readonly CommandCenterWorkspaceResult[];
  /**
   * The archived rows the search placed, in place order. All and Workspaces list them after
   * their workspaces; Archived lists only them. Empty when the view did not search the archive.
   */
  archived: readonly PlacedRow<CommandCenterResult>[];
  /** A line under the last archived row, such as saying the list was cut. */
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

/** Active workspaces only; archived results follow in their own sections. */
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
 * Placed archived rows as sections, below every local one. Consecutive rows from one source are
 * one section, so a late row never lands inside an earlier run. A kind's first run takes its own
 * title and a later run the "more" title. Outside Archived, archived workspaces are titled
 * Archived; on Archived, they are titled only below archived agents, so agents landing after
 * them never put a title above rows already placed.
 */
function archivedSections(input: CommandCenterSectionsInput): CommandCenterResultSection[] {
  const runs: { source: string; results: CommandCenterResult[] }[] = [];
  for (const row of input.archived) {
    const last = runs.at(-1);
    if (last?.source === row.source) last.results.push(row.value);
    else runs.push({ source: row.source, results: [row.value] });
  }
  const archivedTab = !input.sublist && input.tab === "archived";
  const titles = input.titles;
  const seen = new Set<string>();
  let agentsAbove = false;
  const sections = runs.map<CommandCenterResultSection>((run, index) => {
    const first = !seen.has(run.source);
    seen.add(run.source);
    let title: string | undefined;
    if (run.results[0].kind === "archived-agent") {
      title = first ? titles.archivedAgents : titles.moreArchivedAgents;
      agentsAbove = true;
    } else if (!first) {
      title = titles.moreArchivedWorkspaces;
    } else if (!archivedTab) {
      title = titles.archived;
    } else if (agentsAbove) {
      title = titles.archivedWorkspaces;
    }
    return {
      id: `archived:${index}:${run.source}`,
      band: REMOTE_SECTION_BAND,
      rank: index,
      title,
      results: run.results,
    };
  });
  const last = sections.at(-1);
  if (last && input.archivedFootnote) {
    sections[sections.length - 1] = { ...last, footnote: input.archivedFootnote };
  }
  return sections;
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
      return [...actions, workspacesSection(input), ...archivedSections(input)];
    }
    case "workspaces":
      return [workspacesSection(input), ...archivedSections(input)];
    case "archived":
      return archivedSections(input);
    case "actions":
      return buildContributionSections(input.contributions, input.query, {
        includeQueryOnly: true,
      });
  }
}
