import { useWaitForWorkspaceSwitch } from "@/mobile-panels/switch-cover";
import type { WorkspacePaneState } from "@/screens/workspace/workspace-pane-state";

/**
 * What a host read that a chat does not show waits for, so a switch into a chat reveals first.
 * Nothing to wait for when the active tab is something else, which may need the answer to draw.
 */
export function useWaitBeforeChatReads(
  focusedPane: WorkspacePaneState,
): (() => Promise<void>) | undefined {
  const waitForSwitch = useWaitForWorkspaceSwitch();
  return focusedPane.activeTab?.descriptor.target.kind === "agent" ? waitForSwitch : undefined;
}
