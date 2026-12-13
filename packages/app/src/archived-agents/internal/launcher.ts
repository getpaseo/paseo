import { useMemo } from "react";
import type { ArchivedAgent } from "./fetch";
import { ARCHIVED_AGENTS_MENU_LIMIT } from "./menu";
import { useArchivedAgents, type WorkspaceRef } from "./use-archived-agents";

/** Maximum archived agents shown on the empty new-tab launcher. */
export const ARCHIVED_AGENTS_LAUNCHER_LIMIT = 3;

export interface ArchivedAgentsLauncher {
  agents: readonly ArchivedAgent[];
  hasMore: boolean;
  pending: boolean;
  error: string | null;
}

/**
 * Latest archived agents for the empty new-tab screen: shares the menu's query cache so opening
 * either surface warms the other, then caps display at 3 rows.
 */
export function useArchivedAgentsLauncher(
  workspace: WorkspaceRef | null,
  enabled: boolean,
): ArchivedAgentsLauncher {
  const list = useArchivedAgents({
    workspace,
    pageSize: ARCHIVED_AGENTS_MENU_LIMIT,
    enabled,
  });
  const agents = useMemo(() => list.agents.slice(0, ARCHIVED_AGENTS_LAUNCHER_LIMIT), [list.agents]);
  const hasMore = list.agents.length > ARCHIVED_AGENTS_LAUNCHER_LIMIT;
  return {
    agents,
    hasMore,
    pending: list.pending,
    error: list.error,
  };
}
