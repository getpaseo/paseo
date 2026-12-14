import { useCallback, useEffect, useMemo, type ReactElement } from "react";
import { Text, View } from "react-native";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import type { TunnelProviderInfo } from "@getpaseo/protocol/tunnels";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import type { Theme } from "@/styles/theme";
import { DropdownMenuHint, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { SettingsInfoTip } from "@/components/settings/headings/settings-info-tip";
import type { WorkspaceScriptActions } from "./use-workspace-script-actions";

type WorkspaceScript = WorkspaceDescriptor["scripts"][number];

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const ThemedRotateCw = withUnistyles(RotateCw);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const LOADING_ICON = <ThemedLoadingSpinner size={14} uniProps={mutedColorMapping} />;
const RETRY_ICON = <ThemedRotateCw size={14} uniProps={mutedColorMapping} />;

function providerDetail(provider: TunnelProviderInfo): string | null {
  const { availability } = provider;
  if (availability.status === "available") {
    return provider.description ?? availability.detail ?? null;
  }
  return availability.fixHint
    ? `${availability.reason}\n${availability.fixHint}`
    : availability.reason;
}

/**
 * One provider: its name, and for one that cannot run, a short status. Everything longer — what
 * the provider does, why it is unavailable, how to fix it — sits behind the info tip, so the
 * flyout stays a narrow list of names.
 */
function TunnelProviderOption({
  script,
  provider,
  isOpening,
  onOpen,
}: {
  script: WorkspaceScript;
  provider: TunnelProviderInfo;
  isOpening: boolean;
  onOpen: (script: WorkspaceScript, providerId: string) => void;
}): ReactElement {
  const { t } = useTranslation();
  const available = provider.availability.status === "available";
  const detail = providerDetail(provider);
  const testID = `workspace-scripts-tunnel-${script.scriptName}-provider-${provider.id}`;
  const handleSelect = useCallback(() => {
    onOpen(script, provider.id);
  }, [onOpen, provider.id, script]);

  const trailing = useMemo(() => {
    if (available && !detail) return null;
    return (
      <View style={styles.trailing}>
        {available ? null : (
          <Text style={styles.status} numberOfLines={1}>
            {t("workspace.scripts.tunnel.unavailable")}
          </Text>
        )}
        {detail ? (
          <SettingsInfoTip title={provider.label} info={detail} testID={`${testID}-info`} />
        ) : null}
      </View>
    );
  }, [available, detail, provider.label, t, testID]);

  return (
    <DropdownMenuItem
      disabled={!available || isOpening}
      trailing={trailing}
      closeOnSelect={false}
      onSelect={handleSelect}
      testID={testID}
    >
      {provider.label}
    </DropdownMenuItem>
  );
}

/**
 * Shared tunnel provider picker page rendered inside both the desktop Scripts popover flyout
 * and the compact Workspace actions bottom sheet.
 */
export function TunnelProvidersPage({
  script,
  actions,
}: {
  script: WorkspaceScript;
  actions: WorkspaceScriptActions;
}): ReactElement {
  const { t } = useTranslation();
  const { loadTunnelProviders, openTunnel } = actions;

  useEffect(() => {
    loadTunnelProviders();
  }, [loadTunnelProviders]);

  const isOpening = actions.isOpeningTunnel(script.scriptName);

  if (
    actions.tunnelProvidersStatus === "loading" ||
    (actions.tunnelProvidersStatus === "idle" && actions.tunnelProviders.length === 0)
  ) {
    return (
      <DropdownMenuItem
        disabled
        leading={LOADING_ICON}
        testID={`workspace-scripts-tunnel-${script.scriptName}-loading`}
      >
        {t("workspace.scripts.tunnel.loadingProviders")}
      </DropdownMenuItem>
    );
  }

  if (actions.tunnelProvidersStatus === "error") {
    return (
      <DropdownMenuItem
        leading={RETRY_ICON}
        description={actions.tunnelProvidersError ?? undefined}
        closeOnSelect={false}
        onSelect={loadTunnelProviders}
        testID={`workspace-scripts-tunnel-${script.scriptName}-retry`}
      >
        {t("workspace.scripts.tunnel.retry")}
      </DropdownMenuItem>
    );
  }

  if (actions.tunnelProviders.length === 0) {
    return <DropdownMenuHint>{t("workspace.scripts.tunnel.noProviders")}</DropdownMenuHint>;
  }

  return (
    <>
      {actions.tunnelProviders.map((provider) => (
        <TunnelProviderOption
          key={provider.id}
          script={script}
          provider={provider}
          isOpening={isOpening}
          onOpen={openTunnel}
        />
      ))}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  trailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  status: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
}));
