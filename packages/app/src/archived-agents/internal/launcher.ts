import { useMemo } from "react";
import type { ArchivedAgent } from "./fetch";
import { useLatestArchivedAgents } from "./head";
import { ARCHIVED_AGENTS_PREVIEW_LIMIT } from "../limits";
import type { WorkspaceRef } from "./use-archived-agents";

/** Maximum archived agents shown on the empty new-tab launcher. */
export const ARCHIVED_AGENTS_LAUNCHER_LIMIT = 3;

export interface ArchivedAgentsLauncher {
  agents: readonly ArchivedAgent[];
  hasMore: boolean;
  pending: boolean;
  error: string | null;
}

/**
 * Latest archived agents for the empty new-tab screen: reads the same head as the menu, so opening
 * either surface warms the other, then caps display at 3 rows. No workspace lists none.
 */
export function useArchivedAgentsLauncher(workspace: WorkspaceRef | null): ArchivedAgentsLauncher {
  const list = useLatestArchivedAgents(workspace, ARCHIVED_AGENTS_PREVIEW_LIMIT);
  const agents = useMemo(() => list.agents.slice(0, ARCHIVED_AGENTS_LAUNCHER_LIMIT), [list.agents]);
  return {
    agents,
    hasMore: list.agents.length > ARCHIVED_AGENTS_LAUNCHER_LIMIT,
    pending: list.pending,
    error: list.error,
  };
}
