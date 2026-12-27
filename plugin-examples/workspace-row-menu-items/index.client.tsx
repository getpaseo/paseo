import { usePaseo, useWorkspace } from "@getpaseo/plugin/client";
import type {
  PluginClientContext,
  PluginWorkspaceRowBadgeItemProps,
  PluginWorkspaceRowMenuItemProps,
} from "@getpaseo/plugin/client";
import { WorkspaceRowBadge, WorkspaceRowMenuItem } from "@getpaseo/plugin/client/ui";
import { useCallback } from "react";

const FLAG = "workspace-row-menu-items.follow-up";

function useFlagged(workspaceId: string) {
  return useWorkspace(workspaceId, (workspace) => workspace.metadata[FLAG] === true) ?? false;
}

function FollowUpMenuItem({ workspaceId }: PluginWorkspaceRowMenuItemProps) {
  const paseo = usePaseo();
  const flagged = useFlagged(workspaceId);
  const toggle = useCallback(
    () => paseo.workspaces.ref(workspaceId).setMetadata({ [FLAG]: flagged ? null : true }),
    [flagged, paseo, workspaceId],
  );
  return (
    <WorkspaceRowMenuItem
      icon={flagged ? "FlagOff" : "Flag"}
      label={flagged ? "Clear follow-up flag" : "Flag for follow-up"}
      onSelect={toggle}
    />
  );
}

function FollowUpBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
  return useFlagged(workspaceId) ? <WorkspaceRowBadge icon="Flag" label="Follow up" /> : null;
}

export default function contribute(client: PluginClientContext) {
  client.addWorkspaceRowMenuItem({
    id: "follow-up",
    title: "Flag for follow-up",
    button: { icon: "Flag" },
    Component: FollowUpMenuItem,
  });
  client.addWorkspaceRowBadgeItem({
    id: "follow-up",
    title: "Follow-up flag",
    icon: "Flag",
    Component: FollowUpBadge,
  });
  return () => {};
}
