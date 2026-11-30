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
import { shortenPath } from "@/utils/shorten-path";

// COMPAT(worktreesRootSetting): added in v0.18.3, remove gate after 2027-06-01.
export function WorktreesRootRow({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const isConnected = useHostRuntimeIsConnected(serverId);
  const isSupported = useHostFeature(serverId, "worktreesRootSetting");
  const { config, patchConfig } = useDaemonConfig(serverId);
  const recommendedPaths = useRecommendedProjectPaths(serverId);

  const configured = config?.worktreesRoot?.trim() ?? "";
  const active = config?.activeWorktreesRoot?.trim() ?? "";
  const hasValue = configured.length > 0;

  const mutation = useMutation({
    mutationFn: async (next: string) => {
      const result = await patchConfig({ worktreesRoot: next });
      if (!result) {
        throw new Error(t("workspace.terminal.hostDisconnected"));
      }
      return result;
    },
  });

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

  const title = t("settings.host.workspaces.worktreesRoot.title");
  // The daemon reads the root once at startup, so show the root in use next to the saved one.
  const hint = t("settings.host.workspaces.worktreesRoot.hint", { path: shortenPath(active) });

  return (
    <SettingsRow
      label={title}
      hint={hint}
      error={mutation.error?.message}
      errorTestID="host-page-worktrees-root-error"
      testID="host-page-worktrees-root-card"
    >
      <View style={styles.controls}>
        <LocationField
          hostId={serverId}
          location={configured}
          destination={hasValue ? configured : active}
          recommendedPaths={recommendedPaths}
          onChange={handleSelect}
          disabled={mutation.isPending}
          label={title}
          accessibilityLabel={title}
          title={title}
          variant="badge"
          testID="host-page-worktrees-root-picker"
        />
        {hasValue ? (
          <Button
            variant="outline"
            onPress={handleClear}
            disabled={mutation.isPending}
            testID="host-page-worktrees-root-clear"
          >
            {t("settings.host.workspaces.worktreesRoot.clear")}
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
