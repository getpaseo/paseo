import HeartPulse from "lucide-react-native/icons/heart-pulse";
import { memo } from "react";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import {
  type WorkspaceRowBadgeIconProps,
  WorkspaceRowBadgeView,
} from "@/components/sidebar/workspace-row-badge";

const ThemedHeartPulse = withUnistyles(HeartPulse);

function renderHeartPulse(uniProps: WorkspaceRowBadgeIconProps) {
  return <ThemedHeartPulse uniProps={uniProps} />;
}

/**
 * How many heartbeats the workspace's agents have: a row badge with a heart pulse and the number,
 * in the muted tone. A heartbeat is recurring and never makes a workspace wait, so it stays quiet
 * beside the blue running and waiting marks.
 *
 * It reads one number from the workspace descriptor. Whether to draw it at all (the "Heartbeats"
 * row item, and a count above zero) and where it sits on the row are the row's decisions.
 */
export const WorkspaceHeartbeatCount = memo(function WorkspaceHeartbeatCount({
  count,
  testID,
}: {
  count: number;
  testID?: string;
}) {
  const { t } = useTranslation();
  return (
    <WorkspaceRowBadgeView
      icon={renderHeartPulse}
      label={String(count)}
      tone="muted"
      accessibilityLabel={t("sidebar.heartbeatCount", { count })}
      testID={testID}
    />
  );
});
