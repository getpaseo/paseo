/**
 * Archived agents: the agents a workspace closed, listed from its host so they can be opened
 * again. Integration points: the workspace header menu (`useArchivedAgentsMenu`) and Command
 * Center (`buildArchivedAgentsContribution`, `useArchivedAgentsCommandCenterList`).
 */
export type { ArchivedAgent } from "./internal/fetch";
export { useCanListArchivedAgents, type WorkspaceRef } from "./internal/use-archived-agents";
export {
  ARCHIVED_AGENTS_MENU_LIMIT,
  showAllArchivedAgents,
  useArchivedAgentsMenu,
  type ArchivedAgentsMenu,
} from "./internal/menu";
export {
  buildArchivedAgentsContribution,
  useArchivedAgentsCommandCenterList,
  type ArchivedAgentsCommandCenterList,
} from "./internal/command-center";
