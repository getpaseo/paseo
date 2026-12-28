import { canManageWorkspaceLaunches } from "../workspace-launches-capability";
// What the full and compact headers both bind from the enclosing workspace.
import { useMemo, useSyncExternalStore } from "react";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { hasUnhealthyScripts, useWorkspaceScriptActions } from "@/screens/workspace/scripts";
import type { WorkspaceHeaderWorkspaceActions } from "@/screens/workspace/workspace-header-menu";
import { WorkspaceHeaderProjectRow } from "@/screens/workspace/workspace-header-project-row";
import {
  getWorkspaceDirectory,
  getWorkspaceScripts,
} from "@/screens/workspace/workspace-selectors";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspace } from "@/stores/session-store-hooks";
import { useWorkspaceRef, useWorkspaceScreenModel } from "@/workspace/context";
import type { WorkspaceRef } from "@/workspace/ref";
import type { WorkspaceScreenModel } from "@/workspace/screen-model";
import type { WorkspaceHeaderFields } from "./header-fields";

/**
 * The workspace actions both header menus list, bound explicitly so portaled menu surfaces
 * (such as `VerticalBarSlot`, which renders outside workspace providers) can mount lazily.
 */
export function useHeaderMenuActionsForWorkspace({
  workspace,
  model,
  currentBranchName,
  showWorkspaceSetup,
  onOpenSetupTab,
}: {
  workspace: WorkspaceRef;
  model: WorkspaceScreenModel;
  currentBranchName: string | null;
  showWorkspaceSetup: boolean;
  onOpenSetupTab: () => void;
}): WorkspaceHeaderWorkspaceActions {
  const { serverId, workspaceId } = workspace;
  const { commands, dialogs } = model;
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

/** The workspace actions both header menus list. */
export function useHeaderMenuActions(input: {
  currentBranchName: string | null;
  showWorkspaceSetup: boolean;
  onOpenSetupTab: () => void;
}): WorkspaceHeaderWorkspaceActions {
  const workspace = useWorkspaceRef();
  const model = useWorkspaceScreenModel();
  return useHeaderMenuActionsForWorkspace({ ...input, workspace, model });
}

/** The project row under both headers' titles. */
export function useHeaderProjectRow({ subtitle, isSubtitleDistinct }: WorkspaceHeaderFields) {
  const { serverId } = useWorkspaceRef();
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

/** Primitive selector for the closed compact menu's unhealthy-service dot. */
export function useWorkspaceScriptsNeedAttention(serverId: string, workspaceId: string): boolean {
  return useSessionStore((state) =>
    hasUnhealthyScripts(getWorkspaceScripts(state.sessions[serverId]?.workspaces.get(workspaceId))),
  );
}

/** Explicit-props scripts binding for portaled surfaces outside workspace providers. */
export function useHeaderScriptsForWorkspace({
  workspace,
  model,
  liveTerminalIds,
}: {
  workspace: WorkspaceRef;
  model: WorkspaceScreenModel;
  liveTerminalIds: readonly string[];
}) {
  const { serverId, workspaceId } = workspace;
  const { commands, scripts } = model;
  const operationsState = useSyncExternalStore(scripts.subscribe, scripts.getSnapshot);
  const client = useHostRuntimeClient(serverId);
  const actions = useWorkspaceScriptActions({
    operations: scripts,
    operationsState,
    client,
    serverId,
  });
  const descriptor = useWorkspace(serverId, workspaceId);
  const available = useSessionStore((state) =>
    canManageWorkspaceLaunches(state.sessions[serverId]?.serverInfo),
  );
  const workspaceScripts = getWorkspaceScripts(descriptor);
  return useMemo(
    () => ({
      actions,
      scripts: workspaceScripts,
      serverId,
      workspaceId,
      launches: available ? (descriptor?.launches ?? []) : [],
      onScriptTerminalStarted: scripts.recordStartedTerminal,
      onLaunchTerminalStarted: scripts.recordStartedTerminal,
      liveTerminalIds,
      onViewTerminal: scripts.viewTerminal,
      onOpenUrlInBrowserTab: commands.create.browserUrl,
    }),
    [
      actions,
      workspaceScripts,
      liveTerminalIds,
      scripts,
      commands,
      available,
      descriptor,
      serverId,
      workspaceId,
    ],
  );
}

/** What a header's scripts surface binds to: the full header's button or the compact menu's page. */
export function useHeaderScripts(liveTerminalIds: readonly string[]) {
  const workspace = useWorkspaceRef();
  const model = useWorkspaceScreenModel();
  return useHeaderScriptsForWorkspace({ workspace, model, liveTerminalIds });
}
