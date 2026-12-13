import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { CommandCenterArchivedAgentResult } from "@/command-center/results";
import { clearCommandCenterFocusRestoreElement } from "@/utils/command-center-focus-restore";
import { openArchivedAgent } from "./open";
import { useArchivedAgents, type WorkspaceRef } from "./use-archived-agents";

/** One page of the Command Center list. Reaching its end asks the host for the next. */
const ARCHIVED_AGENTS_PAGE_SIZE = 50;
const NO_RESULTS: CommandCenterArchivedAgentResult[] = [];

export interface ArchivedAgentsCommandCenterList {
  /** Latest archive first, as the host matched them. */
  results: readonly CommandCenterArchivedAgentResult[];
  pending: boolean;
  matchedByHost: boolean;
  error: string | null;
  loadMore(): void;
}

/** The open workspace's archived agents as Command Center rows, searched on its host. */
export function useArchivedAgentsCommandCenterList(input: {
  workspace: WorkspaceRef | null;
  query: string;
  enabled: boolean;
}): ArchivedAgentsCommandCenterList {
  const { t } = useTranslation();
  const list = useArchivedAgents({
    workspace: input.workspace,
    query: input.query,
    pageSize: ARCHIVED_AGENTS_PAGE_SIZE,
    enabled: input.enabled,
  });
  const fallbackTitle = t("agentList.fallbackTitle");
  const results = useMemo(() => {
    if (list.agents.length === 0) return NO_RESULTS;
    return list.agents.map<CommandCenterArchivedAgentResult>((agent) => ({
      kind: "archived-agent",
      id: `archived-agent:${agent.serverId}:${agent.id}`,
      serverId: agent.serverId,
      workspaceId: agent.workspaceId,
      agentId: agent.id,
      provider: agent.provider,
      title: agent.title || fallbackTitle,
      activityAt: agent.archivedAt,
      run: () => {
        clearCommandCenterFocusRestoreElement();
        openArchivedAgent(agent);
      },
    }));
  }, [fallbackTitle, list.agents]);
  return {
    results,
    pending: list.pending,
    matchedByHost: list.matchedByHost,
    error: list.error,
    loadMore: list.loadMore,
  };
}
