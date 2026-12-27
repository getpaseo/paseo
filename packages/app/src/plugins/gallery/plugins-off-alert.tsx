import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useToast } from "@/contexts/toast-api-context";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import type { PluginHost } from "./plugin-hosts";
import { toErrorMessage } from "@/utils/error-messages";

/** Says that installed plugins are not running on this host, with the switch that runs them. */
export function PluginsOffAlert({ host }: { host: PluginHost }) {
  const { t } = useTranslation();
  const toast = useToast();
  const { patchConfig } = useDaemonConfig(host.serverId);
  const [enabling, setEnabling] = useState(false);
  const enable = useCallback(async () => {
    setEnabling(true);
    try {
      await patchConfig({ pluginsEnabled: true });
    } catch (error) {
      toast.error(toErrorMessage(error));
    } finally {
      setEnabling(false);
    }
  }, [patchConfig, toast]);
  if (host.state !== "ready" || host.pluginsEnabled !== false) return null;
  return (
    <View style={styles.block}>
      <Alert
        size="sm"
        variant="warning"
        title={t("settings.plugins.gallery.disabled.title", { host: host.label })}
        testID="plugins-off"
      >
        {host.canManage ? (
          <Button variant="outline" onPress={enable} loading={enabling}>
            {t("settings.plugins.actions.enable")}
          </Button>
        ) : null}
      </Alert>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  block: { marginBottom: theme.spacing[6] },
}));
