import type { AgentSnapshotPayload, ProjectPlacementPayload } from "@getpaseo/protocol/messages";
import { scoreTextFields } from "@getpaseo/protocol/search/text-match";

export interface AgentHistorySearchCandidate {
  agent: AgentSnapshotPayload;
  project: ProjectPlacementPayload | null;
}

export interface AgentHistorySearchScope {
  /**
   * The results come from one workspace. Its name, branch and project are then the same on every
   * row, so matching them would keep every row; only titles are searched.
   */
  oneWorkspace: boolean;
}

/** Search the names people recall, never an incomplete subset of transcripts. */
export function matchesAgentHistoryQuery(
  query: string,
  { agent, project }: AgentHistorySearchCandidate,
  scope: AgentHistorySearchScope = { oneWorkspace: false },
): boolean {
  const title = agent.title ?? "";
  const fields = scope.oneWorkspace
    ? [title]
    : [
        project?.workspaceName ?? "",
        title,
        project?.checkout.currentBranch ?? "",
        project?.projectName ?? "",
      ];
  return scoreTextFields(query, fields, { typoTolerant: true }) !== null;
}
