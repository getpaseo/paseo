import { useCallback, useState } from "react";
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

function normalizeLocationForComparison(value: string): string {
  const normalized = shortenPath(value.trim())
    .replace(/^[A-Za-z]:\\Users\\[^\\]+/u, "~")
    .replace(/\\/gu, "/");
  if (normalized.length > 1 && normalized !== "~/" && !/^[A-Za-z]:\/$/u.test(normalized)) {
    return normalized.replace(/\/+$/u, "");
  }
  return normalized;
}

function doesWorktreesRootNeedRestart(input: {
  configured: string;
  active: string;
  clearedCustomRoot: boolean;
}): boolean {
  if (!input.active) return false;
  if (!input.configured) return input.clearedCustomRoot;
  return (
    normalizeLocationForComparison(input.configured) !==
    normalizeLocationForComparison(input.active)
  );
}

// COMPAT(worktreesRootSetting): added in v0.18.3, remove gate after 2027-06-01.
export function WorktreesRootRow({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const isConnected = useHostRuntimeIsConnected(serverId);
  const isSupported = useHostFeature(serverId, "worktreesRootSetting");
  const { config, patchConfig } = useDaemonConfig(serverId);
  const recommendedPaths = useRecommendedProjectPaths(serverId);
  const [clearedCustomRoot, setClearedCustomRoot] = useState(false);

  const configured = config?.worktreesRoot?.trim() ?? "";
  const active = config?.activeWorktreesRoot?.trim() ?? "";
  const hasValue = configured.length > 0;

  const mutation = useMutation({
    mutationFn: async (next: { value: string; clearedMatchingActive: boolean }) => {
      const result = await patchConfig({ worktreesRoot: next.value });
      if (!result) {
        throw new Error(t("workspace.terminal.hostDisconnected"));
      }
      return result;
    },
    onSuccess: (_result, variables) => {
      if (variables.value.trim().length > 0) {
        setClearedCustomRoot(false);
      } else {
        setClearedCustomRoot(variables.clearedMatchingActive);
      }
    },
  });

  const handleSelect = useCallback(
    (next: string) => {
      if (next.trim() === configured) return;
      mutation.mutate({ value: next, clearedMatchingActive: false });
    },
    [configured, mutation],
  );

  const handleClear = useCallback(() => {
    const clearedMatchingActive = Boolean(
      configured &&
      active &&
      normalizeLocationForComparison(configured) === normalizeLocationForComparison(active),
    );
    mutation.mutate({ value: "", clearedMatchingActive });
  }, [active, configured, mutation]);

  if (!isConnected || !isSupported || !config) return null;

  const title = t("settings.host.workspaces.worktreesRoot.title");
  const needsRestart = doesWorktreesRootNeedRestart({
    configured,
    active,
    clearedCustomRoot,
  });
  const hint = needsRestart
    ? t("settings.host.workspaces.worktreesRoot.restartNeeded")
    : t("settings.host.workspaces.worktreesRoot.hint");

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
