import type { AgentSnapshotPayload, ProjectPlacementPayload } from "@getpaseo/protocol/messages";
import { prepareTextFieldsMatcher } from "@getpaseo/protocol/search/text-match";
import type { PersistedWorkspaceRecord } from "./workspace-registry.js";

export interface AgentHistorySearchCandidate {
  agent: Pick<AgentSnapshotPayload, "title">;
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

/** Search the names people recall, never an incomplete subset of transcripts. */
export function prepareAgentHistoryQuery(
  query: string,
  scope: AgentHistorySearchScope = { oneWorkspace: false },
): (candidate: AgentHistorySearchCandidate) => boolean {
  const matches = prepareTextFieldsMatcher(query, { typoTolerant: true });
  return ({ agent, project, workspace }) => {
    const title = agent.title ?? "";
    const fields = scope.oneWorkspace
      ? [title]
      : [
          project?.workspaceName ?? workspace?.title ?? workspace?.displayName ?? "",
          title,
          project?.checkout.currentBranch ?? workspace?.branch ?? "",
          project?.projectName ?? "",
        ];
    return matches(fields);
  };
}
