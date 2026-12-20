// What the full and compact headers both bind from the enclosing workspace.
import { useMemo, useSyncExternalStore } from "react";
import { useIncomingWorkspace } from "@/mobile-panels/switch-cover";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useWorkspaceScriptActions } from "@/screens/workspace/scripts";
import type { WorkspaceHeaderWorkspaceActions } from "@/screens/workspace/workspace-header-menu";
import { WorkspaceHeaderProjectRow } from "@/screens/workspace/workspace-header-project-row";
import {
  getWorkspaceDirectory,
  getWorkspaceScripts,
} from "@/screens/workspace/workspace-selectors";
import { useWorkspace } from "@/stores/session-store-hooks";
import { useWorkspaceRef, useWorkspaceScreenModel } from "@/workspace/context";
import {
  deriveWorkspaceHeaderLabels,
  type WorkspaceHeaderFields,
  type WorkspaceHeaderLabels,
} from "./header-fields";

/** The workspace actions both header menus list. */
export function useHeaderMenuActions({
  currentBranchName,
  showWorkspaceSetup,
  onOpenSetupTab,
}: {
  currentBranchName: string | null;
  showWorkspaceSetup: boolean;
  onOpenSetupTab: () => void;
}): WorkspaceHeaderWorkspaceActions {
  const { serverId, workspaceId } = useWorkspaceRef();
  const { commands, dialogs } = useWorkspaceScreenModel();
  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const workspaceDirectory = getWorkspaceDirectory(useWorkspace(serverId, workspaceId));
  const canImport = Boolean(client && isConnected && workspaceDirectory);
  return useMemo(
    () => ({
      currentBranchName,
      showWorkspaceSetup,
      importAgentDisabled: !canImport,
      copyPathDisabled: !workspaceDirectory,
      onOpenImportSheet: dialogs.openImportSheet,
      onCopyWorkspacePath: commands.copy.workspacePath,
      onCopyBranchName: commands.copy.branchName,
      onOpenSetupTab,
    }),
    [
      currentBranchName,
      showWorkspaceSetup,
      canImport,
      workspaceDirectory,
      dialogs,
      commands,
      onOpenSetupTab,
    ],
  );
}

/**
 * How a header names the workspace a switch is taking the screen to, when that is not its own. The
 * switch says so before the route changes, so the title does not wait for the next workspace's panes.
 */
function useIncomingHeader(): { serverId: string; labels: WorkspaceHeaderLabels } | null {
  const workspace = useWorkspaceRef();
  const destination = useIncomingWorkspace();
  const incoming = destination === workspace ? null : destination;
  const descriptor = useWorkspace(incoming?.serverId ?? null, incoming?.workspaceId ?? null);
  return useMemo(
    () =>
      incoming
        ? { serverId: incoming.serverId, labels: deriveWorkspaceHeaderLabels(descriptor) }
        : null,
    [incoming, descriptor],
  );
}

/**
 * Which workspace a header names: its own, or the one a switch is heading to. The header's actions
 * stay with its own workspace.
 */
export function useNamedWorkspace(fields: WorkspaceHeaderFields) {
  const { serverId } = useWorkspaceRef();
  const incoming = useIncomingHeader();
  return incoming ?? { serverId, labels: fields };
}

/** The title a switch gives a header that shows none of its own. */
export function useIncomingTitle(): string | undefined {
  return useIncomingHeader()?.labels.title;
}

/** The project row under both headers' titles. */
export function useHeaderProjectRow(
  serverId: string,
  { subtitle, isSubtitleDistinct }: WorkspaceHeaderLabels,
) {
  return useMemo(
    () => (
      <WorkspaceHeaderProjectRow
        subtitle={subtitle}
        isSubtitleDistinct={isSubtitleDistinct}
        serverId={serverId}
      />
    ),
    [subtitle, isSubtitleDistinct, serverId],
  );
}

/** What a header's scripts surface binds to: the full header's button or the compact menu's page. */
export function useHeaderScripts(liveTerminalIds: readonly string[]) {
  const { serverId, workspaceId } = useWorkspaceRef();
  const { commands, scripts } = useWorkspaceScreenModel();
  const operationsState = useSyncExternalStore(scripts.subscribe, scripts.getSnapshot);
  const client = useHostRuntimeClient(serverId);
  const actions = useWorkspaceScriptActions({
    operations: scripts,
    operationsState,
    client,
    serverId,
  });
  const workspaceScripts = getWorkspaceScripts(useWorkspace(serverId, workspaceId));
  return useMemo(
    () => ({
      actions,
      scripts: workspaceScripts,
      liveTerminalIds,
      onViewTerminal: scripts.viewTerminal,
      onOpenUrlInBrowserTab: commands.create.browserUrl,
    }),
    [actions, workspaceScripts, liveTerminalIds, scripts, commands],
  );
}
