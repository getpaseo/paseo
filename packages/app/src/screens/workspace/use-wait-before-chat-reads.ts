import { useWaitForWorkspaceSwitch } from "@/mobile-panels/switch-cover";
import type { WorkspacePaneState } from "@/screens/workspace/workspace-pane-state";

/** Whether the active tab is a chat, which draws nothing from the reads a switch can hold. */
export function showsChat(focusedPane: WorkspacePaneState): boolean {
  return focusedPane.activeTab?.descriptor.target.kind === "agent";
}

/**
 * What a host read that a chat does not show waits for, so a switch into a chat reveals first.
 * Nothing to wait for when the active tab is something else, which may need the answer to draw.
 */
export function useWaitBeforeChatReads(
  focusedPane: WorkspacePaneState,
): (() => Promise<void>) | undefined {
  const waitForSwitch = useWaitForWorkspaceSwitch();
  return showsChat(focusedPane) ? waitForSwitch : undefined;
}
