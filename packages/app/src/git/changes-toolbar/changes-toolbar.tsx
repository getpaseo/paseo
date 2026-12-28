import { ChangesToolbarRow } from "./toolbar-row";
import { ViewMenu } from "./view-menu";
import { View } from "react-native";
import { SidebarSurfaceProvider, useSidebarSurface } from "@/components/sidebar-surface";
import type { CheckoutStatusPayload } from "@/git/use-status-query";
import { BranchHeader } from "./branch-header";
import { ChangesRow, type ChangesComparison } from "./changes-row";
import { DiffTabToolbar } from "./diff-tab-toolbar";
import type { ChangesView } from "./changes-view";
import { PullRequestRow } from "./pull-request-row";

export interface ChangesToolbarProps {
  serverId: string;
  workspaceId: string;
  cwd: string;
  checkout: Extract<CheckoutStatusPayload, { isGit: true }>;
  comparison: ChangesComparison;
  view: ChangesView;
  compact: boolean;
  onOpenPullRequest: () => void;
}

/**
 * Everything about the checkout above its changed files: the branch and its next Git action, its
 * pull request, and which changes are listed. A Diff tab beside it shows only its diff controls.
 */
export function ChangesToolbar({
  serverId,
  workspaceId,
  cwd,
  checkout,
  comparison,
  view,
  compact,
  onOpenPullRequest,
}: ChangesToolbarProps) {
  const sidebarSurface = useSidebarSurface();
  if (view.kind === "diff-tab") {
    return (
      <SidebarSurfaceProvider surface="surface0">
        <DiffTabToolbar view={view} compact={compact} comparison={comparison} />
      </SidebarSurfaceProvider>
    );
  }
  return (
    <SidebarSurfaceProvider surface={view.kind === "tree" ? sidebarSurface : "surface0"}>
      <View>
        <BranchHeader
          serverId={serverId}
          workspaceId={workspaceId}
          cwd={cwd}
          checkout={checkout}
          compact={compact}
        />
        <PullRequestRow
          serverId={serverId}
          workspaceId={workspaceId}
          cwd={cwd}
          compact={compact}
          onOpen={onOpenPullRequest}
        />
        <ChangesRow
          serverId={serverId}
          workspaceId={workspaceId}
          cwd={cwd}
          checkout={checkout}
          comparison={comparison}
          view={view}
          compact={compact}
        />
      </View>
    </SidebarSurfaceProvider>
  );
}

export function LatestTurnToolbar({
  compact,
  ...comparison
}: Pick<ChangesComparison, "mode" | "onSelectMode" | "latestTurn"> & { compact: boolean }) {
  return (
    <ChangesToolbarRow compact={compact} testID="changes-header" trailing="label">
      <ViewMenu comparison={comparison} />
    </ChangesToolbarRow>
  );
}
