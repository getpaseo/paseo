import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { pluginExecutionApprovals } from "./execution-approval";

export function BlockedPluginState({ serverId, pluginId }: { serverId: string; pluginId: string }) {
  const { t } = useTranslation();
  const allowPlugin = useCallback(() => {
    pluginExecutionApprovals.setDecision(serverId, pluginId, "approved");
  }, [pluginId, serverId]);

  return (
    <View style={styles.blockedState} testID="plugin-blocked-state">
      <Text style={styles.blockedText}>{t("settings.plugins.clientExecution.surfaceBlocked")}</Text>
      <Button variant="outline" onPress={allowPlugin} testID="plugin-blocked-allow">
        {t("settings.plugins.clientExecution.allowAction")}
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  blockedState: {
    padding: theme.spacing[6],
    alignItems: "flex-start",
    gap: theme.spacing[3],
  },
  blockedText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
}));
