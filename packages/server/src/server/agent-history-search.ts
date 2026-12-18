import type { AgentSnapshotPayload, ProjectPlacementPayload } from "@getpaseo/protocol/messages";
import { matchAgentIdQuery, scoreTextFields } from "@getpaseo/protocol/search/text-match";

export interface AgentHistorySearchCandidate {
  agent: AgentSnapshotPayload;
  project: ProjectPlacementPayload;
}

export interface AgentHistorySearchScope {
  /**
   * The results come from one workspace. Its name, branch and project are then the same on every
   * row, so matching them would keep every row; only titles and agent IDs are searched.
   */
  oneWorkspace: boolean;
}

/** Search the names people recall (or a strict hex agent-ID prefix/substring), never transcripts. */
export function matchesAgentHistoryQuery(
  query: string,
  { agent, project }: AgentHistorySearchCandidate,
  scope: AgentHistorySearchScope = { oneWorkspace: false },
): boolean {
  if (matchAgentIdQuery(query, agent.id) !== null) return true;
  const title = agent.title ?? "";
  const fields = scope.oneWorkspace
    ? [title]
    : [
        project.workspaceName ?? "",
        title,
        project.checkout.currentBranch ?? "",
        project.projectName,
      ];
  return scoreTextFields(query, fields, { typoTolerant: true }) !== null;
}
