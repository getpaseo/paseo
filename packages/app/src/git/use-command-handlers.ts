import { useCallback } from "react";
import { type ActionHandler, useActionHandler } from "@/actions";
import { useGetCurrentRouteLocation } from "@/navigation/route-location";
import type { GitActions } from "@/git/policy";
import { useGitActionRunner } from "@/git/use-actions";

/**
 * Runs the `paseo.git.*` actions against one workspace's Git actions, so a shortcut or a
 * dispatch does exactly what the same button or menu row does.
 */
export function useGitCommandHandlers(
  gitActions: GitActions,
  workspace: { serverId: string | null; workspaceId: string | null },
): void {
  const { serverId, workspaceId } = workspace;
  const runGitAction = useGitActionRunner();
  const getRouteLocation = useGetCurrentRouteLocation();

  const handle = useCallback<ActionHandler>(
    ({ actionId }) => {
      const action = gitActions.secondary.find((candidate) => candidate.commandId === actionId);
      if (!action) return { handled: false };
      runGitAction(action);
    },
    [gitActions, runGitAction],
  );

  // The workspace given here can trail the route by a frame after a switch. An action must never
  // run on the checkout the user just left.
  const isEnabled = useCallback(() => {
    const active = getRouteLocation().activeWorkspace;
    return active?.serverId === serverId && active?.workspaceId === workspaceId;
  }, [getRouteLocation, serverId, workspaceId]);

  // Only what this checkout lists, so a shortcut for an absent action is never taken.
  const commandIds = gitActions.secondary.flatMap((action) => action.commandId ?? []);
  useActionHandler(commandIds, handle, { enabled: isEnabled });
}
