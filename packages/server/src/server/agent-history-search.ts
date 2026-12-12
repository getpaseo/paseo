import type { AgentSnapshotPayload, ProjectPlacementPayload } from "@getpaseo/protocol/messages";
import {
  fuzzyPolicyForToken,
  scoreMatch,
  tokenizeQuery,
} from "@getpaseo/protocol/search/text-match";

export interface AgentHistorySearchCandidate {
  agent: { title?: AgentSnapshotPayload["title"] };
  project: ProjectPlacementPayload;
}

export interface AgentHistorySearchScope {
  /**
   * The results come from one workspace. Its name, branch and project are then the same on every
   * row, so matching them would keep every row; only titles are searched.
   */
  oneWorkspace: boolean;
}

const MAX_CACHED_PLACEMENTS = 512;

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
  const titleTokensByPlacement = new Map<ProjectPlacementPayload, typeof tokens | null>();
  let previousTokens: typeof tokens | undefined;
  let previousTitle: string | null | undefined;
  let previousMatch = false;
  return ({ agent, project }: AgentHistorySearchCandidate): boolean => {
    let titleTokens = titleTokensByPlacement.get(project);
    if (titleTokens === undefined) {
      if (titleTokensByPlacement.size === MAX_CACHED_PLACEMENTS) titleTokensByPlacement.clear();
      // Keep the early exits for placements that occur only once.
      titleTokensByPlacement.set(project, null);
      const { workspaceName, projectName, checkout } = project;
      const { title } = agent;
      const { currentBranch } = checkout;
      for (const { token, options } of tokens) {
        if (workspaceName && scoreMatch(token, workspaceName, options)) continue;
        if (title && scoreMatch(token, title, options)) continue;
        if (currentBranch && scoreMatch(token, currentBranch, options)) continue;
        if (!projectName || !scoreMatch(token, projectName, options)) return false;
      }
      return true;
    }
    if (titleTokens === null) {
      const fields = [project.workspaceName, project.checkout.currentBranch, project.projectName];
      titleTokens = tokens.filter(
        ({ token, options }) => !fields.some((field) => field && scoreMatch(token, field, options)),
      );
      titleTokensByPlacement.set(project, titleTokens);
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
