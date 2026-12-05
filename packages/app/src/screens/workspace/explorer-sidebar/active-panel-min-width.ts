import { useMemo } from "react";
import { useFilePanelChoiceSnapshot, useTabFilePanelChoice } from "@/file-panels";
import { useInstalledPlugin } from "@/plugins/registry";
import { resolvePluginWorkspacePanel } from "@/plugins/workspace-panels/resolution";
import { deriveWorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import type { SplitPane } from "@/stores/workspace-layout-store";
import type { WorkspaceTab } from "@/workspace-tabs/model";

/**
 * Resolves the registered `minWidth` for the active Explorer tab across plugin workspace panels,
 * plugin agent panels, and plugin file panels.
 */
export function useExplorerActivePanelMinWidth(input: {
  serverId: string;
  workspaceId: string;
  pane: SplitPane | null;
  tabs: WorkspaceTab[];
}): number | undefined {
  const activeTarget = useMemo(() => {
    if (!input.pane) return null;
    const activeTab = deriveWorkspacePaneState({ pane: input.pane, tabs: input.tabs }).activeTab;
    return activeTab
      ? { tabId: activeTab.descriptor.tabId, target: activeTab.descriptor.target }
      : null;
  }, [input.pane, input.tabs]);

  const pluginTarget = activeTarget?.target.kind === "plugin" ? activeTarget.target : null;
  const installedPlugin = useInstalledPlugin(input.serverId, pluginTarget?.pluginId ?? "");

  const fileIdentity = useMemo(
    () =>
      activeTarget?.target.kind === "file"
        ? {
            serverId: input.serverId,
            workspaceId: input.workspaceId,
            tabId: activeTarget.tabId,
          }
        : null,
    [activeTarget, input.serverId, input.workspaceId],
  );
  const fileChoice = useTabFilePanelChoice(fileIdentity);
  const { activePanel } = useFilePanelChoiceSnapshot(fileChoice);

  if (pluginTarget) {
    return resolvePluginWorkspacePanel(installedPlugin, pluginTarget)?.minWidth;
  }
  if (activeTarget?.target.kind === "file" && activePanel && !activePanel.builtin) {
    return activePanel.contribution.minWidth;
  }
  return undefined;
}
