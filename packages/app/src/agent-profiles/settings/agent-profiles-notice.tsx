import type { ReactElement } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { settingsStyles } from "@/styles/settings";

/** Why profiles cannot be managed on a host that is found. */
export function unavailableMessageKey(isConnected: boolean) {
  return isConnected
    ? ("settings.host.agentProfiles.unsupported" as const)
    : ("settings.host.agentProfiles.unavailable" as const);
}

/** A card that says why there is nothing to show. */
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
        <Text style={styles.text}>{message}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: {
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[6],
    alignItems: "flex-start",
  },
  text: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
