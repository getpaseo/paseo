import { memo, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import Summary from "lucide-react-native/icons/summary";
import { useDisclosureHold } from "@/agent-stream/disclosure";
import { ExpandableBadge } from "@/components/message";
import { StatusBadge } from "@/components/ui/status-badge";
import { useOverviewSummaryLabel } from "@/tool-calls/detail-level/overview/label";
import type { TurnSummaryItem } from "@/types/stream";

/**
 * The row a collapsed turn leaves under its user message (or at the start of a split turn),
 * styled like a tool-call group. Pressing it opens the turn's rows beneath it.
 */
export const TurnSummaryLine = memo(function TurnSummaryLine({
  item,
  onExpandedChange,
}: {
  item: TurnSummaryItem;
  onExpandedChange: (hostId: string, expanded: boolean) => void;
}) {
  const { t } = useTranslation();
  const label = useOverviewSummaryLabel(item.tools) || t("turnSummary.details");
  const partialLabel = item.isPartial ? t("turnSummary.partial") : undefined;
  const renderPartialBadge = useMemo(
    () =>
      partialLabel
        ? () => (
            <StatusBadge
              label={partialLabel}
              size="xs"
              variant="muted"
              testID="turn-summary-partial"
            />
          )
        : undefined,
    [partialLabel],
  );
  const hold = useDisclosureHold();
  const toggle = useCallback(
    () => hold(() => onExpandedChange(item.hostId, !item.expanded)),
    [hold, onExpandedChange, item.expanded, item.hostId],
  );

  return (
    <ExpandableBadge
      testID="turn-summary"
      label={label}
      renderQualifier={renderPartialBadge}
      icon={Summary}
      isExpanded={item.expanded}
      onToggle={toggle}
      borderlessWhenExpanded
    />
  );
});
