import { memo } from "react";
import { withUnistyles } from "react-native-unistyles";
import {
  type WorkspaceRowBadgeIconProps,
  WorkspaceRowBadgeView,
} from "@/components/sidebar/workspace-row-badge";
import { WaitingRingIcon } from "@/components/status-ring/waiting";

const ThemedWaitingRingIcon = withUnistyles(WaitingRingIcon);

function renderWaitingRing(uniProps: WorkspaceRowBadgeIconProps) {
  return <ThemedWaitingRingIcon uniProps={uniProps} />;
}

/**
 * How much a workspace's agents are waiting on: a row badge with the waiting ring and the number,
 * in the "info" tone, which is the running blue the waiting ring is drawn in everywhere.
 *
 * It reads one number from the workspace descriptor. Whether to draw it at all (the "Waiting
 * count" row item, and a count above zero) and where it sits on the row are the row's decisions.
 */
export const WorkspaceWaitingCount = memo(function WorkspaceWaitingCount({
  count,
  testID,
}: {
  count: number;
  testID?: string;
}) {
  return (
    <WorkspaceRowBadgeView
      icon={renderWaitingRing}
      label={String(count)}
      tone="info"
      testID={testID}
    />
  );
});
