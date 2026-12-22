import { useMemo, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/shallow";
import { useIsCompactFormFactor } from "@/constants/layout";
import { getIsElectron, isWeb } from "@/constants/platform";
import { isBuiltInDaemonOptionVisible } from "@/desktop/hooks/use-enable-built-in-daemon-option";
import { isElectronRuntime } from "@/desktop/host";
import { canManageAccess, canManageDaemon } from "@/devices/can-manage-access";
import { getExternalProtocolApprovalsHandle } from "@/external-protocol";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useIsLocalDaemon, useLocalDaemonServerIdState } from "@/hooks/use-is-local-daemon";
import { DEFAULT_LOCALE, parseAppLanguage, type SupportedLocale } from "@/i18n/locales";
import { supportsConfigurableComposerSendKeys, useHardwareKeyboardPresent } from "@/keyboard";
import { mcpServerModelFor } from "@/mcp-server/host";
import type { McpServerState } from "@/mcp-server/model";
import { isAuthenticated } from "@/mcp-server/presentation";
import { supportsPushNotifications } from "@/push-notifications";
import { selectHostFeature, type HostFeatureName } from "@/runtime/host-features";
import { useHostRuntimeIsConnected, useHosts } from "@/runtime/host-runtime";
import { canShowRemoteDaemonUpdate } from "@/screens/settings/host-page";
import { useSessionStore } from "@/stores/session-store";
import { resolveAppVersion } from "@/utils/app-version";
import { getShortcutOs } from "@/utils/shortcut-platform";
import type { SettingsSearchEnvironment } from "./catalog";
import { buildSettingsSearchItems, type SettingsSearchItem } from "./search";

const SEARCHED_HOST_FEATURES = [
  "daemonAccounts",
  "daemonPasswordManagement",
  "daemonToolsConfig",
  "mcpServer",
  "mcpServerOAuth",
  "metadataGenerationInstructions",
  "skillManagement",
  "speechSettings",
  "resumeOnStartupSetting",
  "idleRuntimeCleanupSetting",
] as const satisfies readonly HostFeatureName[];

const OFFLINE_MCP_STATE: McpServerState = { host: "offline" };

function noopSubscribe(): () => void {
  return () => undefined;
}

function getOfflineMcpState(): McpServerState {
  return OFFLINE_MCP_STATE;
}

function useOptionalMcpServerState(serverId: string | null): McpServerState {
  const model = serverId ? mcpServerModelFor(serverId) : null;
  return useSyncExternalStore(
    model ? model.subscribe : noopSubscribe,
    model ? model.getSnapshot : getOfflineMcpState,
    model ? model.getSnapshot : getOfflineMcpState,
  );
}

function resolveActiveLocale(language: string | undefined): SupportedLocale {
  const parsed = parseAppLanguage(language);
  if (parsed && parsed !== "system") return parsed;
  return DEFAULT_LOCALE;
}

export function useSettingsSearchItems(serverId: string | null): SettingsSearchItem[] {
  const { t, i18n } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const hardwareKeyboardPresent = useHardwareKeyboardPresent();
  const hosts = useHosts();
  const localDaemon = useLocalDaemonServerIdState();
  const hostConnected = useHostRuntimeIsConnected(serverId ?? "");
  const isLocalHost = useIsLocalDaemon(serverId ?? "");
  const { config: daemonConfig } = useDaemonConfig(serverId);
  const mcpServerState = useOptionalMcpServerState(serverId);
  const hostFeatures = useSessionStore(
    useShallow((state) =>
      SEARCHED_HOST_FEATURES.filter((feature) => selectHostFeature(state, serverId ?? "", feature)),
    ),
  );
  const hostMetadata = useSessionStore(
    useShallow((state) => {
      const serverInfo = state.sessions[serverId ?? ""]?.serverInfo;
      return {
        permissions: serverInfo?.permissions,
        daemonVersion: serverInfo?.version ?? null,
        supportsSelfUpdate: serverInfo?.features?.daemonSelfUpdate === true,
        desktopManaged: serverInfo?.desktopManaged === true,
      };
    }),
  );

  const canEnableBuiltInDaemon = isBuiltInDaemonOptionVisible(getIsElectron(), localDaemon, hosts);
  const canUpdateRemoteDaemon = canShowRemoteDaemonUpdate({
    isLocalHost,
    appVersion: resolveAppVersion(),
    daemonVersion: hostMetadata.daemonVersion,
    supportsSelfUpdate: hostMetadata.supportsSelfUpdate,
    desktopManaged: hostMetadata.desktopManaged,
  });
  const hasPreferredMetadataModel = (daemonConfig?.metadataGeneration.providers.length ?? 0) > 0;
  const mcpStatus =
    mcpServerState.host === "online" && mcpServerState.status.kind === "ready"
      ? mcpServerState.status.value
      : null;
  const mcpServerAuthOpen = mcpStatus !== null && !isAuthenticated(mcpStatus);
  const hasMcpServerUrls = mcpStatus !== null && mcpStatus.mcpUrls.length > 0;
  const hasMcpCustomUrl = Boolean(mcpStatus?.publicUrl);
  const activeLocale = resolveActiveLocale(i18n.resolvedLanguage ?? i18n.language);

  return useMemo(() => {
    const environment: SettingsSearchEnvironment = {
      isDesktopApp: isElectronRuntime(),
      isWeb,
      isWideLayout: !isCompact,
      hardwareKeyboardPresent,
      sendShortcutConfigurable: supportsConfigurableComposerSendKeys,
      pushNotifications: supportsPushNotifications,
      hasExternalAppLinks: getExternalProtocolApprovalsHandle() !== null,
      canEnableBuiltInDaemon,
      sendModifier: getShortcutOs() === "mac" ? "⌘" : "Ctrl",
      hasHost: serverId !== null,
      hostConnected,
      isLocalHost,
      canManageAccess: canManageAccess(hostMetadata.permissions),
      canManageDaemon: canManageDaemon(hostMetadata.permissions),
      canUpdateRemoteDaemon,
      hasPreferredMetadataModel,
      mcpServerAuthOpen,
      hasMcpServerUrls,
      hasMcpCustomUrl,
      supportsHostFeature: (feature) => hostFeatures.some((supported) => supported === feature),
    };
    return buildSettingsSearchItems({
      environment,
      t,
      tEnglish: i18n.getFixedT("en"),
      locale: activeLocale,
    });
  }, [
    activeLocale,
    canEnableBuiltInDaemon,
    canUpdateRemoteDaemon,
    hardwareKeyboardPresent,
    hasMcpCustomUrl,
    hasMcpServerUrls,
    hasPreferredMetadataModel,
    hostConnected,
    hostFeatures,
    hostMetadata.permissions,
    i18n,
    isCompact,
    isLocalHost,
    mcpServerAuthOpen,
    serverId,
    t,
  ]);
}
