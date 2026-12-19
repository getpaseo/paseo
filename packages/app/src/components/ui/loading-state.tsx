import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import type { Theme } from "@/styles/theme";

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const foregroundMutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});

/**
 * A screen or pane waiting for its content. Shows one centered spinner with no visible text so
 * switching between cache, host, and fill waits never shifts its position.
 */
export function LoadingState({
  accessibilityLabel,
  testID,
  hideSpinner = false,
}: {
  /** What the wait is for, announced by screen readers only. */
  accessibilityLabel?: string;
  testID?: string;
  /**
   * Preserves the centered container and testID without mounting a spinner when a persistent
   * center host already owns the visible wait.
   */
  hideSpinner?: boolean;
}) {
  return (
    <View
      style={styles.container}
      testID={testID}
      accessibilityLabel={hideSpinner ? accessibilityLabel : undefined}
    >
      {hideSpinner ? null : (
        <ThemedLoadingSpinner
          size="small"
          uniProps={foregroundMutedColorMapping}
          accessibilityLabel={accessibilityLabel}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: theme.spacing[6],
  },
}));
