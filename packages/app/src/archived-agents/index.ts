/**
 * Archived agents: the agents a workspace closed, listed from its host so they can be opened
 * again. Integration points: the workspace header menu (`useArchivedAgentsMenu`) and the Command
 * Center Archived tab (`createArchivedAgentSource`).
 */
export type { ArchivedAgent } from "./internal/fetch";
export { archivedAgentsQueryKey } from "./internal/archive-changes";
export {
  useArchivedAgentChanges,
  useCanListArchivedAgents,
  type WorkspaceRef,
} from "./internal/use-archived-agents";
export {
  ARCHIVED_AGENTS_MENU_LIMIT,
  showAllArchivedAgents,
  useArchivedAgentsMenu,
  type ArchivedAgentsMenu,
} from "./internal/menu";
export { openArchivedAgent } from "./internal/open";
export { createArchivedAgentSource, type ArchivedAgentScope } from "./internal/source";
