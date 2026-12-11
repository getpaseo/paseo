import { useMemo } from "react";
import { MIN_EXPLORER_SIDEBAR_WIDTH } from "@/components/explorer-sidebar-layout";
import { type FilePanel, useFilePanelChoiceSnapshot, useTabFilePanelChoice } from "@/file-panels";
import { useInstalledPlugin } from "@/plugins/registry";
import type { InstalledPlugin } from "@/plugins/types";
import { resolvePluginWorkspacePanel } from "@/plugins/workspace-panels/resolution";
import { deriveWorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import {
  collectAllTabs,
  findPaneById,
  selectExplorerSidebarPaneId,
  selectIsExplorerSidebarVisible,
  useWorkspaceLayoutStore,
  type SplitPane,
} from "@/stores/workspace-layout-store";
import type { WorkspaceTab, WorkspaceTabTarget } from "@/workspace-tabs/model";

const DEFAULT_EXPLORER_PREFERRED_WIDTH = 320;
const EMPTY_EXPLORER_TABS: WorkspaceTab[] = [];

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

  return resolveActiveExplorerPanelMinWidth({
    target: activeTarget?.target ?? null,
    plugin: installedPlugin,
    filePanel: activePanel,
  });
}

export interface ActiveWorkspaceExplorerIntent {
  readonly open: boolean;
  readonly preferredWidth: number;
  readonly minWidth: number;
}

/**
 * Single owner deriving the active workspace's trailing Explorer intent (open state, preferred
 * width, and active panel `minWidth`) for `ShellLayoutProvider`. `ExplorerFrame` consumes the
 * solved `trailing` geometry directly without re-deriving these inputs.
 */
export function useActiveWorkspaceExplorerIntent(input: {
  enabled: boolean;
}): ActiveWorkspaceExplorerIntent {
  const activeWorkspace = useActiveWorkspaceSelection();
  const activeWorkspaceKey = activeWorkspace
    ? `${activeWorkspace.serverId}:${activeWorkspace.workspaceId}`
    : null;
  const open = useWorkspaceLayoutStore((state) =>
    input.enabled && activeWorkspaceKey
      ? selectIsExplorerSidebarVisible(state, activeWorkspaceKey)
      : false,
  );
  const preferredWidth = useWorkspaceLayoutStore(
    (state) =>
      (activeWorkspaceKey
        ? state.explorerSidebarWidthByWorkspace[activeWorkspaceKey]
        : undefined) ?? DEFAULT_EXPLORER_PREFERRED_WIDTH,
  );
  const activeWorkspaceLayout = useWorkspaceLayoutStore((state) =>
    open && activeWorkspaceKey ? (state.layoutByWorkspace[activeWorkspaceKey] ?? null) : null,
  );
  const activeExplorerPaneId = useWorkspaceLayoutStore((state) =>
    open && activeWorkspaceKey ? selectExplorerSidebarPaneId(state, activeWorkspaceKey) : null,
  );
  const activeExplorerPane = useMemo(
    () =>
      activeWorkspaceLayout && activeExplorerPaneId
        ? findPaneById(activeWorkspaceLayout.root, activeExplorerPaneId)
        : null,
    [activeExplorerPaneId, activeWorkspaceLayout],
  );
  const activeExplorerTabs = useMemo(
    () =>
      activeWorkspaceLayout ? collectAllTabs(activeWorkspaceLayout.root) : EMPTY_EXPLORER_TABS,
    [activeWorkspaceLayout],
  );
  const minWidth =
    useExplorerActivePanelMinWidth({
      serverId: activeWorkspace?.serverId ?? "",
      workspaceId: activeWorkspace?.workspaceId ?? "",
      pane: activeExplorerPane,
      tabs: activeExplorerTabs,
    }) ?? MIN_EXPLORER_SIDEBAR_WIDTH;

  return { open, preferredWidth, minWidth };
}
