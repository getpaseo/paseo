import type { ReactElement } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { settingsStyles } from "@/styles/settings";

/** A card with one line saying why there are no profiles to work with. */
export function AgentProfilesNotice({
  message,
  testID,
}: {
  message: string;
  testID?: string;
}): ReactElement {
  return (
    <View style={settingsStyles.card} testID={testID}>
      <View style={styles.body}>
        <Text style={styles.message}>{message}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: {
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[6],
  },
  message: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
