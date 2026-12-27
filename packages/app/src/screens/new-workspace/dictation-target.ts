import { router, type Href } from "expo-router";
import { useEffect, useMemo, useRef } from "react";
import type { DictationTarget } from "@/dictation";
import { useStableEvent } from "@/hooks/use-stable-event";
import { formatLaunchTarget, type LaunchTarget } from "@/new-workspace-launch/target";
import { buildNewWorkspaceRoute, type NewWorkspaceRouteOptions } from "@/utils/host-routes";

/**
 * The text input New workspace is showing. Chat and the terminal prompt are separate inputs, so a
 * transcript never crosses into the one the user switched to. Neither depends on the chosen host:
 * the prompt stays when the host changes, and so does a dictation into it. What was about to be
 * sent does depend on it, along with the project and the launch target.
 */
export function useNewWorkspaceDictationTarget({
  draftKeys,
  launchTarget,
  selectLaunchTarget,
  currentRoute,
  selection,
}: {
  draftKeys: Record<LaunchTarget["kind"], string>;
  launchTarget: LaunchTarget;
  selectLaunchTarget: (target: LaunchTarget) => void;
  /** The route this screen is showing. */
  currentRoute: NewWorkspaceRouteOptions;
  /** What the user chose since, which only this screen's state holds. */
  selection: Omit<NewWorkspaceRouteOptions, "draftId" | "launch">;
}): DictationTarget {
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const draftKey = draftKeys[launchTarget.kind];
  // The route to this selection names everything that decides where sending goes.
  const selectedRoute = buildNewWorkspaceRoute({
    ...selection,
    draftId: currentRoute.draftId,
    launch: formatLaunchTarget(launchTarget),
  });

  const open = useStableEvent((target: LaunchTarget) => {
    // Settings and other pages open on top of this screen, which keeps its state beneath them.
    if (isMountedRef.current) {
      selectLaunchTarget(target);
      router.dismissTo(buildNewWorkspaceRoute(currentRoute) as Href);
      return;
    }
    router.navigate(
      buildNewWorkspaceRoute({
        ...selection,
        draftId: currentRoute.draftId,
        launch: formatLaunchTarget(target),
      }) as Href,
    );
  });

  return useMemo(
    () => ({
      key: draftKey,
      sendsTo: selectedRoute,
      open: () => open(launchTarget),
    }),
    [draftKey, launchTarget, open, selectedRoute],
  );
}
