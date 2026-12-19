// What the mounted screen knows that the workspace's screen model cannot read for itself.
import { useEffect, useLayoutEffect } from "react";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useSettings } from "@/hooks/use-settings";
import type { useWorkspaceTerminals } from "@/screens/workspace/terminals/use-workspace-terminals";
import {
  getWorkspaceDirectory,
  getWorkspaceScripts,
} from "@/screens/workspace/workspace-selectors";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspace } from "@/stores/session-store-hooks";
import { useWorkspaceScreenModel } from "@/workspace/context";
import type { WorkspaceRef } from "@/workspace/ref";

export function useObserveTerminalCreateConditions(
  { serverId, workspaceId }: WorkspaceRef,
  canCreateNow: boolean,
): void {
  const model = useWorkspaceScreenModel();
  const descriptor = useWorkspace(serverId, workspaceId);
  const directory = getWorkspaceDirectory(descriptor);
  const hasHydratedWorkspaces = useSessionStore(
    (state) => state.sessions[serverId]?.hasHydratedWorkspaces ?? false,
  );
  const readyDirectory = canCreateNow ? directory : null;
  const directoryUnavailable = hasHydratedWorkspaces && Boolean(descriptor) && !directory;
  useEffect(
    () => model.terminals.observe({ readyDirectory, directoryUnavailable }),
    [model, readyDirectory, directoryUnavailable],
  );
}

export function useObserveWorkspaceScripts(
  { serverId, workspaceId }: WorkspaceRef,
  terminals: Pick<ReturnType<typeof useWorkspaceTerminals>, "liveTerminalIds" | "query">,
): void {
  const model = useWorkspaceScreenModel();
  const descriptor = useWorkspace(serverId, workspaceId);
  const directory = getWorkspaceDirectory(descriptor);
  const scripts = getWorkspaceScripts(descriptor);
  const { liveTerminalIds } = terminals;
  const listedAt = terminals.query.dataUpdatedAt;
  useEffect(
    () =>
      model.scripts.observe({
        scripts,
        terminals: { directory, liveIds: liveTerminalIds, listedAt },
      }),
    [model, scripts, directory, liveTerminalIds, listedAt],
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
