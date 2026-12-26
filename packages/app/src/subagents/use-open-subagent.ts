import { useCallback } from "react";
import { useSettings } from "@/hooks/use-settings";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import { openWorkspaceTargetAtLocation } from "@/workspace-tabs/open-beside";

export function useOpenSubagent(workspaceKey: string, parentTabId: string) {
  const location = useSettings((settings) => settings.subagentOpenLocation);
  return useCallback(
    (target: WorkspaceTabTarget) =>
      openWorkspaceTargetAtLocation({ workspaceKey, parentTabId, target, location }),
    [workspaceKey, parentTabId, location],
  );
}
