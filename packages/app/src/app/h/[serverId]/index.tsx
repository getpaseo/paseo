import { useHostRouteServerId } from "@/navigation/host-route-context";
import {
  resolveHostIndexRoute,
  resolveWorkspaceSelectionStatus,
} from "@/navigation/host-runtime-bootstrap";
import { StartupRouteSurface } from "@/screens/startup-redirect-surface";
import { useHasHydratedWorkspaces, useWorkspaceExists } from "@/stores/session-store-hooks";
import {
  useIsLastWorkspaceSelectionHydrated,
  useLastWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";

export default function HostIndexRoute() {
  const serverId = useHostRouteServerId();
  const workspaceSelection = useLastWorkspaceSelection();
  const isWorkspaceSelectionLoaded = useIsLastWorkspaceSelectionHydrated();
  const workspaceSelectionWorkspaceId =
    workspaceSelection?.serverId === serverId ? workspaceSelection.workspaceId : null;
  const hasHydratedWorkspaces = useHasHydratedWorkspaces(serverId);
  const workspaceSelectionExists = useWorkspaceExists(serverId, workspaceSelectionWorkspaceId);

  const redirectHref =
    serverId && isWorkspaceSelectionLoaded
      ? resolveHostIndexRoute({
          serverId,
          workspaceSelection,
          workspaceSelectionStatus: resolveWorkspaceSelectionStatus({
            hasHydratedWorkspaces,
            workspaceExists: workspaceSelectionExists,
          }),
        })
      : null;

  return <StartupRouteSurface redirectHref={redirectHref} />;
}
