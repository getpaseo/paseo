import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import type { Theme } from "@/styles/theme";

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const foregroundMutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});

/**
 * A screen or pane waiting for its content. Every wait shows the same spinner in the same place,
 * so a wait that changes what it is waiting for changes only the words under it.
 */
export function LoadingState({
  title,
  description,
  testID,
}: {
  /** What the wait is for. Leave it out while the wait is too short to read. */
  title?: string;
  description?: string;
  testID?: string;
}) {
  return (
    <View style={styles.container} testID={testID}>
      <ThemedLoadingSpinner
        size="small"
        uniProps={foregroundMutedColorMapping}
        accessibilityLabel={title}
      />
      {title ? (
        <View style={styles.textStack}>
          <Text style={styles.title}>{title}</Text>
          {description ? <Text style={styles.description}>{description}</Text> : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[6],
  },
  textStack: {
    alignItems: "center",
    gap: theme.spacing[2],
    maxWidth: 520,
  },
  title: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    textAlign: "center",
  },
  description: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    textAlign: "center",
  },
}));
