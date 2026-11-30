import { useCallback } from "react";
import { View } from "react-native";
import { useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { LocationField } from "@/add-project-flow/location-field";
import { SettingsRow } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useRecommendedProjectPaths } from "@/stores/session-store-hooks";

// COMPAT(defaultProjectLocationSetting): added in v0.18.3, remove gate after 2027-06-01.
export function DefaultProjectLocationRow({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const isConnected = useHostRuntimeIsConnected(serverId);
  const isSupported = useHostFeature(serverId, "defaultProjectLocationSetting");
  const { config, patchConfig } = useDaemonConfig(serverId);
  const recommendedPaths = useRecommendedProjectPaths(serverId);
  const mutation = useMutation({
    mutationFn: async (next: string) => {
      const result = await patchConfig({ defaultProjectLocation: next });
      if (!result) {
        throw new Error(t("workspace.terminal.hostDisconnected"));
      }
      return result;
    },
  });

  const configured = config?.defaultProjectLocation?.trim() ?? "";
  const hasValue = configured.length > 0;

  const handleSelect = useCallback(
    (next: string) => {
      if (next.trim() === configured) return;
      mutation.mutate(next);
    },
    [configured, mutation],
  );

  const handleClear = useCallback(() => {
    mutation.mutate("");
  }, [mutation]);

  if (!isConnected || !isSupported || !config) return null;

  const title = t("settings.host.workspaces.defaultProjectLocation.title");

  return (
    <SettingsRow
      label={title}
      hint={t("settings.host.workspaces.defaultProjectLocation.hint")}
      error={mutation.error?.message}
      errorTestID="host-page-default-project-location-error"
      testID="host-page-default-project-location-card"
    >
      <View style={styles.controls}>
        <LocationField
          hostId={serverId}
          location={configured}
          destination={hasValue ? configured : t("settings.shortcuts.unassigned")}
          recommendedPaths={recommendedPaths}
          onChange={handleSelect}
          disabled={mutation.isPending}
          label={title}
          accessibilityLabel={title}
          title={title}
          variant="badge"
          testID="host-page-default-project-location-picker"
        />
        {hasValue ? (
          <Button
            variant="outline"
            onPress={handleClear}
            disabled={mutation.isPending}
            testID="host-page-default-project-location-clear"
          >
            {t("settings.host.workspaces.defaultProjectLocation.clear")}
          </Button>
        ) : null}
      </View>
    </SettingsRow>
  );
}

const styles = StyleSheet.create((theme) => ({
  controls: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flexShrink: 1,
  },
}));
