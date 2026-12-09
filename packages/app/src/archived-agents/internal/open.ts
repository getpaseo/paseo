import { navigateToAgent } from "@/utils/navigate-to-agent";
import type { ArchivedAgent } from "./fetch";

/** Opens an archived agent as a tab in its workspace, read-only, without unarchiving it. */
export function openArchivedAgent(agent: ArchivedAgent): void {
  navigateToAgent({
    serverId: agent.serverId,
    agentId: agent.id,
    workspaceId: agent.workspaceId,
    pin: true,
  });
}
