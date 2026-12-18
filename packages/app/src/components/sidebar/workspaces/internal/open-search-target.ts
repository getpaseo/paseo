import { Keyboard } from "react-native";
import type { CommandCenterWorkspaceAgent } from "@/command-center/results";
import { isNative } from "@/constants/platform";
import { navigateToAgent } from "@/utils/navigate-to-agent";

/**
 * Opens the agent a sidebar search matched, on that agent's tab. A workspace switch never carries
 * an agent target, so this is the one place the sidebar opens an agent. Navigation already shows
 * the mobile agent panel, which closes the sidebar overlay; what a compact native layout still
 * owes, as a workspace switch does, is dismissing the search field's keyboard.
 */
export function openMatchedAgent(input: {
  serverId: string;
  workspaceId: string;
  agent: CommandCenterWorkspaceAgent;
  isCompact: boolean;
}): void {
  if (input.isCompact && isNative) {
    Keyboard.dismiss();
  }
  navigateToAgent({
    serverId: input.serverId,
    agentId: input.agent.id,
    workspaceId: input.workspaceId,
  });
}
