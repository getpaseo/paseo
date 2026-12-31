import { MAX_TYPO_RESULTS, type NameTypoMatcher } from "./name-typo";
import { compareMatchClasses, type MatchClass } from "@getpaseo/protocol/search/text-match";
import {
  compareByRecency,
  compareCommandCenterScores,
  scoreSearchFields,
  searchFieldsMatchClass,
  type CommandCenterScore,
  type CommandCenterSearchFields,
  type CommandCenterWorkspaceAgent,
  type CommandCenterWorkspaceResult,
} from "./results";

/** A change-request query: an optional `pr`/`mr` word, an optional `#`/`!`, a number. */
const CHANGE_REQUEST_QUERY = /^(?:(?:pr|mr)\s*)?[#!]?(\d+)$/i;

/**
 * Parse a change-request-shaped query into its number.
 *
 * Accepts `42`, `#42`, `!42`, `pr 42`, `pr42`, `PR #42`, `mr!42`, and so on.
 * Returns null for anything else, including text queries that merely contain
 * digits (`fix-42-retries`), so those fall through to normal text matching.
 */
function parseChangeRequestQuery(query: string): number | null {
  const match = CHANGE_REQUEST_QUERY.exec(query.trim());
  if (!match) return null;
  const number = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(number) ? number : null;
}

/** Within a match class, a match on the workspace's own text ranks ahead of one through an agent. */
const OWN_MATCH = 0;
const AGENT_MATCH = 1;

/**
 * The workspaces this device visited, most recent first. A workspace outside it
 * is unvisited as far as ranking knows, and orders by its status recency after every visited one.
 */
export type WorkspaceVisitOrder = readonly { serverId: string; workspaceId: string }[];

const NO_VISITS: WorkspaceVisitOrder = [];

/** Position in the visit order; a workspace outside it comes after every visited one. */
type VisitRanks = ReadonlyMap<string, number>;

function visitKey(workspace: { serverId: string; workspaceId: string }): string {
  return `${workspace.serverId}:${workspace.workspaceId}`;
}

/** Visited workspaces come first, most recently visited first; two unvisited workspaces tie. */
function visitComparator(visits: VisitRanks) {
  return (left: CommandCenterWorkspaceResult, right: CommandCenterWorkspaceResult): number => {
    const leftRank = visits.get(visitKey(left)) ?? Number.POSITIVE_INFINITY;
    const rightRank = visits.get(visitKey(right)) ?? Number.POSITIVE_INFINITY;
    // Infinity - Infinity is NaN, so equal ranks are decided here.
    return leftRank === rightRank ? 0 : leftRank - rightRank;
  };
}

/** Visit order first, then status recency for workspaces the visit order does not separate. */
function visitThenRecencyComparator(visits: VisitRanks) {
  const compareByVisit = visitComparator(visits);
  return (left: CommandCenterWorkspaceResult, right: CommandCenterWorkspaceResult): number =>
    compareByVisit(left, right) || compareByRecency(left, right);
}

/** How a row matched: its class decides first, its score within the class. */
interface Candidate {
  matchClass: MatchClass;
  score: CommandCenterScore;
}

interface ScoredWorkspace {
  workspace: CommandCenterWorkspaceResult;
  via: typeof OWN_MATCH | typeof AGENT_MATCH;
  /** The match the row shows, which is also the one it ranks by. */
  candidate: Candidate | null;
  agent: CommandCenterWorkspaceAgent | null;
  changeRequestHit: boolean;
}

function ownSearchFields(workspace: CommandCenterWorkspaceResult) {
  return { visible: [workspace.title, workspace.subtitle], hidden: [] };
}

/** An agent is found through its own title and its workspace's text together. */
function agentSearchFields(
  workspace: CommandCenterWorkspaceResult,
  agent: CommandCenterWorkspaceAgent,
) {
  return { visible: [workspace.title, workspace.subtitle, agent.title], hidden: [] };
}

function scoreCandidate(query: string, fields: CommandCenterSearchFields): Candidate | null {
  const score = scoreSearchFields(query, fields);
  const matchClass = searchFieldsMatchClass(query, fields);
  return score && matchClass ? { matchClass, score } : null;
}

function compareCandidates(left: Candidate, right: Candidate): number {
  return (
    compareMatchClasses(left.matchClass, right.matchClass) ||
    compareCommandCenterScores(left.score, right.score)
  );
}

/**
 * Change-request hits first; then match class, the workspace's own text
 * ahead of an agent, and recency. Positional sub-tiers inside a match class are deliberately
 * omitted so workspaces do not flip mid-word as a prefix finishes a word or title.
 */
function compareScoredWorkspaces(
  compareByVisitThenRecency: (
    left: CommandCenterWorkspaceResult,
    right: CommandCenterWorkspaceResult,
  ) => number,
  left: ScoredWorkspace,
  right: ScoredWorkspace,
): number {
  if (left.changeRequestHit !== right.changeRequestHit) {
    return left.changeRequestHit ? -1 : 1;
  }
  if (left.candidate && right.candidate) {
    const classDelta = compareMatchClasses(left.candidate.matchClass, right.candidate.matchClass);
    if (classDelta !== 0) return classDelta;
  }
  if (left.via !== right.via) return left.via - right.via;
  return compareByVisitThenRecency(left.workspace, right.workspace);
}

interface AgentMatch extends Candidate {
  agent: CommandCenterWorkspaceAgent;
}

/**
 * The workspace's best-matching agent. Each agent is scored together with the workspace's
 * text, so a query split across the two finds it. Agents arrive most recent first, so a tie
 * keeps the newer one.
 */
function agentMatch(workspace: CommandCenterWorkspaceResult, query: string): AgentMatch | null {
  let best: AgentMatch | null = null;
  for (const agent of workspace.agents) {
    const candidate = scoreCandidate(query, agentSearchFields(workspace, agent));
    if (candidate && (!best || compareCandidates(candidate, best) < 0)) {
      best = { agent, ...candidate };
    }
  }
  return best;
}

export interface WorkspaceRanker {
  (input: {
    workspaces: readonly CommandCenterWorkspaceResult[];
    query: string;
    visitOrder?: WorkspaceVisitOrder;
  }): readonly CommandCenterWorkspaceResult[];
  typos(
    workspaces: readonly CommandCenterWorkspaceResult[],
    strongIds: ReadonlySet<string>,
    matchesName: NameTypoMatcher,
    visitOrder?: WorkspaceVisitOrder,
  ): readonly CommandCenterWorkspaceResult[];
}

/**
 * Rank workspaces for a query, best match first. A workspace matches on its own title, project,
 * branch and change request, or on those together with the title of one of its agents. It is
 * matched through an agent only when the agent matches in a closer class than its own text
 * (see `MatchClass`), never on a change-request hit; such a match comes back naming that agent,
 * and opens it. Each row ranks by the match it shows.
 *
 * An empty query lists every workspace: those this device visited first, most recently visited
 * first, then the rest by status recency. A query keeps its relevance order and uses the visit
 * order only to separate workspaces that match equally well.
 *
 * The ranker remembers the row it made for each workspace and agent, so a row matched through
 * the same agent is the same object on every keystroke and its list row does not re-render.
 * It also remembers its last ranking of each list: the sections rebuild when any of their
 * sources changes, such as archived matches landing after a keystroke, and the active
 * workspaces need not be ranked again for the same query.
 */
export function createWorkspaceRanker(): WorkspaceRanker {
  const viaAgent = new WeakMap<
    CommandCenterWorkspaceResult,
    Map<string, CommandCenterWorkspaceResult>
  >();

  function matchedThrough(
    workspace: CommandCenterWorkspaceResult,
    agent: CommandCenterWorkspaceAgent,
  ): CommandCenterWorkspaceResult {
    let rows = viaAgent.get(workspace);
    if (!rows) {
      rows = new Map();
      viaAgent.set(workspace, rows);
    }
    let row = rows.get(agent.id);
    if (!row) {
      row = { ...workspace, matchedAgent: agent, run: () => workspace.openAgent(agent.id) };
      rows.set(agent.id, row);
    }
    return row;
  }

  interface Ranking {
    query: string;
    visitOrder: WorkspaceVisitOrder;
    ranked: readonly CommandCenterWorkspaceResult[];
  }
  const searchRankings = new WeakMap<readonly CommandCenterWorkspaceResult[], Ranking>();
  const recentRankings = new WeakMap<readonly CommandCenterWorkspaceResult[], Ranking>();

  const rankWorkspaces: WorkspaceRanker = ({ workspaces, query, visitOrder = NO_VISITS }) => {
    const rankings = query.trim() ? searchRankings : recentRankings;
    const last = rankings.get(workspaces);
    if (last?.query === query && last.visitOrder === visitOrder) return last.ranked;
    const ranked = rank(workspaces, query, visitOrder);
    rankings.set(workspaces, { query, visitOrder, ranked });
    return ranked;
  };

  rankWorkspaces.typos = (workspaces, strongIds, matchesName, visitOrder) => {
    const rows: CommandCenterWorkspaceResult[] = [];
    for (const workspace of rankWorkspaces({ workspaces, query: "", visitOrder })) {
      if (strongIds.has(workspace.id)) continue;
      if (matchesName(workspace.title)) {
        rows.push(workspace);
      } else {
        const agent = workspace.agents.find((candidate) =>
          matchesName(workspace.title, candidate.title),
        );
        if (agent) rows.push(matchedThrough(workspace, agent));
      }
      if (rows.length === MAX_TYPO_RESULTS) break;
    }
    return rows;
  };
  return rankWorkspaces;

  function rank(
    workspaces: readonly CommandCenterWorkspaceResult[],
    query: string,
    visitOrder: WorkspaceVisitOrder,
  ): CommandCenterWorkspaceResult[] {
    const visits: VisitRanks = new Map(
      visitOrder.map((visit, position) => [visitKey(visit), position]),
    );
    const compareByVisitThenRecency = visitThenRecencyComparator(visits);
    if (!query.trim()) return [...workspaces].sort(compareByVisitThenRecency);

    const changeRequestNumber = parseChangeRequestQuery(query);
    const matches: ScoredWorkspace[] = [];
    for (const workspace of workspaces) {
      const changeRequestHit =
        changeRequestNumber !== null && workspace.changeRequestNumber === changeRequestNumber;
      const own = scoreCandidate(query, ownSearchFields(workspace));
      // A change-request hit is the workspace's own answer to the query.
      const throughAgent = changeRequestHit ? null : agentMatch(workspace, query);
      // An agent is named only when it matches in a closer class than the workspace's own text.
      if (
        throughAgent &&
        (!own || compareMatchClasses(throughAgent.matchClass, own.matchClass) < 0)
      ) {
        matches.push({
          workspace,
          via: AGENT_MATCH,
          candidate: throughAgent,
          agent: throughAgent.agent,
          changeRequestHit,
        });
      } else if (own || changeRequestHit) {
        matches.push({ workspace, via: OWN_MATCH, candidate: own, agent: null, changeRequestHit });
      }
    }
    matches.sort((left, right) => compareScoredWorkspaces(compareByVisitThenRecency, left, right));
    return matches.map((match) =>
      match.agent ? matchedThrough(match.workspace, match.agent) : match.workspace,
    );
  }
}
