import { useMemo } from "react";
import { type FilePanel, useFilePanelChoiceSnapshot, useTabFilePanelChoice } from "@/file-panels";
import { useInstalledPlugin } from "@/plugins/registry";
import type { InstalledPlugin } from "@/plugins/types";
import { resolvePluginWorkspacePanel } from "@/plugins/workspace-panels/resolution";
import { deriveWorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import type { SplitPane } from "@/stores/workspace-layout-store";
import type { WorkspaceTab, WorkspaceTabTarget } from "@/workspace-tabs/model";
import type { WorkspaceRef } from "@/workspace/ref";

export function resolveActiveExplorerPanelMinWidth(input: {
  target: WorkspaceTabTarget | null;
  plugin: InstalledPlugin | null;
  filePanel: FilePanel | null;
}): number | undefined {
  if (!input.target) return undefined;
  if (input.target.kind === "plugin") {
    return resolvePluginWorkspacePanel(input.plugin, input.target)?.minWidth;
  }
  if (input.target.kind === "file" && input.filePanel && !input.filePanel.builtin) {
    return input.filePanel.contribution.minWidth;
  }
  return undefined;
}

/**
 * Resolves the registered `minWidth` for the active Explorer tab across plugin workspace panels,
 * plugin agent panels, and plugin file panels.
 */
export function useExplorerActivePanelMinWidth(input: {
  workspace: WorkspaceRef | null;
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
  const installedPlugin = useInstalledPlugin(
    input.workspace?.serverId ?? "",
    pluginTarget?.pluginId ?? "",
  );

  const fileIdentity = useMemo(
    () =>
      input.workspace && activeTarget?.target.kind === "file"
        ? {
            workspace: input.workspace,
            tabId: activeTarget.tabId,
          }
        : null,
    [activeTarget, input.workspace],
  );
  const fileChoice = useTabFilePanelChoice(fileIdentity);
  const { activePanel } = useFilePanelChoiceSnapshot(fileChoice);

  return resolveActiveExplorerPanelMinWidth({
    target: activeTarget?.target ?? null,
    plugin: installedPlugin,
    filePanel: activePanel,
  });
}
