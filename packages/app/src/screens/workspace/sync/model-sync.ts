// What the mounted screen knows that the workspace's screen model cannot read for itself.
import { useEffect, useLayoutEffect } from "react";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useSettings } from "@/hooks/use-settings";
import type { WorkspaceTerminals } from "@/screens/workspace/terminals/use-workspace-terminals";
import {
  getWorkspaceDirectory,
  getWorkspaceScripts,
  isWorkspaceDirectoryMissing,
} from "@/screens/workspace/workspace-selectors";
import { useSessionStore } from "@/stores/session-store";
import { useHasHydratedWorkspaces, useWorkspace } from "@/stores/session-store-hooks";
import { useWorkspaceScreenModel } from "@/workspace/context";
import type { WorkspaceRef } from "@/workspace/ref";

export function useObserveTerminalCreateConditions(
  { serverId, workspaceId }: WorkspaceRef,
  canCreateNow: boolean,
): void {
  const model = useWorkspaceScreenModel();
  const descriptor = useWorkspace(serverId, workspaceId);
  const directory = getWorkspaceDirectory(descriptor);
  const hasHydratedWorkspaces = useHasHydratedWorkspaces(serverId);
  const readyDirectory = canCreateNow ? directory : null;
  const directoryUnavailable = hasHydratedWorkspaces && isWorkspaceDirectoryMissing(descriptor);
  useEffect(
    () => model.pendingCreations.observe({ readyDirectory, directoryUnavailable }),
    [model, readyDirectory, directoryUnavailable],
  );
}

export function useObserveWorkspaceScripts(
  { serverId, workspaceId }: WorkspaceRef,
  { liveTerminalIds, listedAt }: WorkspaceTerminals,
): void {
  const model = useWorkspaceScreenModel();
  const descriptor = useWorkspace(serverId, workspaceId);
  const clientGeneration = useSessionStore(
    (state) => state.sessions[serverId]?.clientGeneration ?? 0,
  );
  const directory = getWorkspaceDirectory(descriptor);
  const scripts = getWorkspaceScripts(descriptor);
  useEffect(
    () =>
      model.scripts.observe({
        scripts,
        clientGeneration,
        terminals: { directory, liveIds: liveTerminalIds, listedAt },
      }),
    [model, scripts, clientGeneration, directory, liveTerminalIds, listedAt],
  );
}

export function useBindWorkspaceScreen(
  { serverId, workspaceId }: WorkspaceRef,
  branchName: string | null,
): void {
  const model = useWorkspaceScreenModel();
  const directory = getWorkspaceDirectory(useWorkspace(serverId, workspaceId));
  const providers = useDaemonConfig(serverId).config?.providers;
  const openInSidePane = useSettings((settings) => settings.openInSidePane);
  // Layout effect: commands run from other layout effects and must find the screen bound.
  useLayoutEffect(
    () => model.bindScreen({ directory, branchName, providers, openInSidePane }),
    [model, directory, branchName, providers, openInSidePane],
  );
}
