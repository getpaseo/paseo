import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Text } from "react-native";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  mutedIconColorMapping,
  useIconButtonChromeGlyphSize,
} from "@/components/ui/icon-button-chrome";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { useIsCompactFormFactor } from "@/constants/layout";

const ThemedRotateCw = withUnistyles(RotateCw);
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);

/**
 * Refreshes every report on the host; spins while a refresh is in flight. On compact it sits in the
 * header's island, so its highlight is round.
 */
export function UsageRefreshButton({
  busy,
  disabled = false,
  disabledTooltip,
  onRefresh,
}: {
  busy: boolean;
  disabled?: boolean;
  disabledTooltip?: string;
  onRefresh: () => void;
}) {
  const { t } = useTranslation();
  const compact = useIsCompactFormFactor();
  const iconSize = useIconButtonChromeGlyphSize("small", compact);
  const tooltip = useMemo(
    () =>
      disabled && !busy && disabledTooltip ? (
        <Text style={styles.tooltipText}>{disabledTooltip}</Text>
      ) : undefined,
    [busy, disabled, disabledTooltip],
  );
  return (
    <ToolbarButton
      label={t("providerUsage.refreshAll")}
      tooltip={tooltip}
      compact={compact}
      disabled={busy || disabled}
      onPress={onRefresh}
      testID="usage-refresh-all"
    >
      {busy ? (
        <ThemedLoadingSpinner size={iconSize} uniProps={mutedIconColorMapping} />
      ) : (
        <ThemedRotateCw size={iconSize} uniProps={mutedIconColorMapping} />
      )}
    </ToolbarButton>
  );
}

const styles = StyleSheet.create((theme) => ({
  tooltipText: {
    color: theme.colors.popoverForeground,
    fontSize: theme.fontSize.sm,
  },
}));
