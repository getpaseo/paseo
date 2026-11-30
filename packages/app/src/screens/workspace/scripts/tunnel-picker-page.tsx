import { useCallback, useEffect, type ReactElement } from "react";
import { RotateCw } from "lucide-react-native";
import { withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import type { TunnelProviderInfo } from "@getpaseo/protocol/tunnels";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import type { Theme } from "@/styles/theme";
import { DropdownMenuHint, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import type { WorkspaceScriptActions } from "./use-workspace-script-actions";

type WorkspaceScript = WorkspaceDescriptor["scripts"][number];

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const ThemedRotateCw = withUnistyles(RotateCw);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const LOADING_ICON = <ThemedLoadingSpinner size={14} uniProps={mutedColorMapping} />;
const RETRY_ICON = <ThemedRotateCw size={14} uniProps={mutedColorMapping} />;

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
  const availability = provider.availability;
  const available = availability.status === "available";
  const description =
    availability.status === "available"
      ? (provider.description ?? availability.detail)
      : (availability.fixHint ?? availability.reason);
  const handleSelect = useCallback(() => {
    onOpen(script, provider.id);
  }, [onOpen, provider.id, script]);

  return (
    <DropdownMenuItem
      disabled={!available || isOpening}
      description={description}
      closeOnSelect={false}
      onSelect={handleSelect}
      testID={`workspace-scripts-tunnel-${script.scriptName}-provider-${provider.id}`}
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
