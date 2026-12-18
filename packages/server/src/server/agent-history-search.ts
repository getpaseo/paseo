import type { AgentSnapshotPayload, ProjectPlacementPayload } from "@getpaseo/protocol/messages";
import {
  fuzzyPolicyForToken,
  scoreMatch,
  tokenizeQuery,
} from "@getpaseo/protocol/search/text-match";
import type { PersistedWorkspaceRecord } from "./workspace-registry.js";

export interface AgentHistorySearchCandidate {
  agent: { title?: AgentSnapshotPayload["title"] };
  project: ProjectPlacementPayload | null;
  /** Names a workspace without a project, which has no placement to read them from. */
  workspace?: Pick<PersistedWorkspaceRecord, "title" | "displayName" | "branch"> | null;
}

export interface AgentHistorySearchScope {
  /**
   * The results come from one workspace. Its name, branch and project are then the same on every
   * row, so matching them would keep every row; only titles are searched.
   */
  oneWorkspace: boolean;
}

const MAX_CACHED_PLACEMENTS = 512;
const NO_PLACEMENT = {};

function placementFields({ project, workspace }: AgentHistorySearchCandidate) {
  return {
    workspaceName: project?.workspaceName ?? workspace?.title ?? workspace?.displayName ?? null,
    currentBranch: project?.checkout.currentBranch ?? workspace?.branch ?? null,
    projectName: project?.projectName ?? null,
  };
}

/** Search the names people recall, never an incomplete subset of transcripts. */
export function prepareAgentHistoryQuery(
  query: string,
  scope: AgentHistorySearchScope = { oneWorkspace: false },
) {
  const tokens = tokenizeQuery(query).map((token) => ({
    token,
    options: { fuzzy: fuzzyPolicyForToken(token) },
  }));
  if (tokens.length === 0) return () => true;
  if (scope.oneWorkspace) {
    let previousTitle: string | null | undefined;
    let previousMatch = false;
    return ({ agent }: AgentHistorySearchCandidate): boolean => {
      const title = agent.title;
      if (!title) return false;
      if (previousTitle === title) return previousMatch;
      previousTitle = title;
      for (const { token, options } of tokens) {
        if (!scoreMatch(token, title, options)) {
          previousMatch = false;
          return false;
        }
      }
      previousMatch = true;
      return true;
    };
  }
  const titleTokensByPlacement = new Map<object, typeof tokens | null>();
  let previousTokens: typeof tokens | undefined;
  let previousTitle: string | null | undefined;
  let previousMatch = false;
  return (candidate: AgentHistorySearchCandidate): boolean => {
    const { agent } = candidate;
    const placement = candidate.project ?? candidate.workspace ?? NO_PLACEMENT;
    let titleTokens = titleTokensByPlacement.get(placement);
    if (titleTokens === undefined) {
      if (titleTokensByPlacement.size === MAX_CACHED_PLACEMENTS) titleTokensByPlacement.clear();
      // Keep the early exits for placements that occur only once.
      titleTokensByPlacement.set(placement, null);
      const { workspaceName, projectName, currentBranch } = placementFields(candidate);
      const { title } = agent;
      for (const { token, options } of tokens) {
        if (workspaceName && scoreMatch(token, workspaceName, options)) continue;
        if (title && scoreMatch(token, title, options)) continue;
        if (currentBranch && scoreMatch(token, currentBranch, options)) continue;
        if (!projectName || !scoreMatch(token, projectName, options)) return false;
      }
      return true;
    }
    if (titleTokens === null) {
      const { workspaceName, currentBranch, projectName } = placementFields(candidate);
      const fields = [workspaceName, currentBranch, projectName];
      titleTokens = tokens.filter(
        ({ token, options }) => !fields.some((field) => field && scoreMatch(token, field, options)),
      );
      titleTokensByPlacement.set(placement, titleTokens);
    }
    if (titleTokens.length === 0) return true;
    const title = agent.title;
    if (!title) return false;
    if (previousTokens === titleTokens && previousTitle === title) return previousMatch;
    previousTitle = title;
    previousTokens = titleTokens;
    if (titleTokens.length === 1) {
      const { token, options } = titleTokens[0]!;
      previousMatch = scoreMatch(token, title, options) !== null;
      return previousMatch;
    }
    for (const { token, options } of titleTokens) {
      if (!scoreMatch(token, title, options)) {
        previousMatch = false;
        return false;
      }
    }
    previousMatch = true;
    return true;
  };
}

export function matchesAgentHistoryQuery(
  query: string,
  candidate: AgentHistorySearchCandidate,
  scope: AgentHistorySearchScope = { oneWorkspace: false },
): boolean {
  return prepareAgentHistoryQuery(query, scope)(candidate);
}
