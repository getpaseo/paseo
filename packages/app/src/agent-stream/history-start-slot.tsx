import { memo } from "react";
import { useTranslation } from "react-i18next";
import { View, type ViewStyle } from "react-native";
import { withUnistyles } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import type { Theme } from "@/styles/theme";
import {
  isHistoryStartLoadingOperation,
  type HistoryStartPaginationState,
} from "./history-start-pagination";

export const HISTORY_START_SLOT_HEIGHT_PX = 32;

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const foregroundMutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});

const historyStartSlotStyle: ViewStyle = {
  alignItems: "center",
  justifyContent: "center",
  height: HISTORY_START_SLOT_HEIGHT_PX,
  flexShrink: 0,
};

export interface HistoryStartSlotProps {
  paginationState: HistoryStartPaginationState;
  hasOlderHistory: boolean;
  canLoadEarlier: boolean;
  onLoadEarlier: () => void;
  onRetry: () => void;
}

/**
 * Fixed-height slot above the first timeline row. Keeps the gutter stable (32px) while
 * transitioning between idle "Load earlier", an in-flight spinner, and failure "Retry".
 */
export const HistoryStartSlot = memo(function HistoryStartSlot({
  paginationState,
  hasOlderHistory,
  canLoadEarlier,
  onLoadEarlier,
  onRetry,
}: HistoryStartSlotProps) {
  const { t } = useTranslation();
  const isLoadingOperation = isHistoryStartLoadingOperation(paginationState);

  let content = null;
  if (isLoadingOperation) {
    content = (
      <View testID="load-older-history-spinner">
        <ThemedLoadingSpinner size="small" uniProps={foregroundMutedColorMapping} />
      </View>
    );
  } else if (hasOlderHistory && paginationState.status === "failed") {
    content = (
      <Button variant="ghost" size="sm" disabled={!canLoadEarlier} onPress={onRetry}>
        {t("paneFind.retry")}
      </Button>
    );
  } else if (hasOlderHistory) {
    content = (
      <Button variant="ghost" size="sm" disabled={!canLoadEarlier} onPress={onLoadEarlier}>
        {t("loadOlderHistory.action")}
      </Button>
    );
  }

  return (
    <View style={historyStartSlotStyle} testID="older-history-slot">
      {content}
    </View>
  );
});
