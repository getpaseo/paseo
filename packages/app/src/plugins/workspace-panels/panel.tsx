import { getComponentMountKey, usePanelTab } from "@/panels/panel-instance-attributes";
import type {
  PluginAgentPanelProps,
  PluginHostProps,
  PluginPanelTargetParams,
  PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import CircleAlert from "lucide-react-native/icons/circle-alert";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import invariant from "tiny-invariant";
import { useIsCompactFormFactor } from "@/constants/layout";
import { BottomSafeAreaInset } from "@/components/ui/bottom-safe-area-inset";
import { Button } from "@/components/ui/button";
import { usePaneContext, usePaneFocus } from "@/panels/pane-context";
import { definePanel, type PanelDescriptor } from "@/panels/panel-registry";
import { useHostRuntimeClient, useHosts } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceExists } from "@/stores/session-store-hooks";
import type { Theme } from "@/styles/theme";
import { normalizeWorkspaceOpaqueId } from "@/utils/workspace-identity";
import type { PluginWorkspaceTabTarget } from "@/workspace-tabs/model";
import { pluginExecutionApprovals, usePluginExecutionDecision } from "../execution-approval";
import { usePluginHostNavigation } from "../host-navigation";
import { usePluginOpenScreen } from "../navigation";
import { toPluginTheme } from "../theme";
import { pluginIconComponent } from "../icons";
import { useInstalledPlugin, usePluginCatalogEntry } from "../registry";
import { PluginInstallationProvider } from "../installation-provider";
import { PluginSurfaceScope } from "../shortcuts";
import { SurfaceErrorBoundary } from "../surface-error-boundary";
import type { EvaluatedPluginWorkspacePanelContribution } from "../types";
import {
  parseRegisteredPluginPanelParams,
  resolvePluginWorkspacePanel,
  type ParsedPluginPanelParams,
} from "./resolution";
import { resolvePluginPlatform } from "../platform";

const pluginThemeMapping = (theme: Theme) => ({
  theme: toPluginTheme(theme),
});

function MountedPluginPanel({
  contribution,
  parsed,
  theme,
  host,
  layout,
  navigation,
  openScreen,
  workspaceId,
  revision,
}: {
  contribution: EvaluatedPluginWorkspacePanelContribution;
  parsed: Extract<ParsedPluginPanelParams, { ok: true }>;
  theme: PluginTheme;
  host: PluginHostProps["host"];
  layout: PluginHostProps["layout"];
  navigation: PluginWorkspacePanelProps["navigation"];
  openScreen: PluginWorkspacePanelProps["openScreen"];
  workspaceId: string;
  revision: number;
}) {
  const tab = usePanelTab();
  const workspaceParams = useMemo<PluginPanelTargetParams>(
    () => Object.freeze({ ...parsed.params }),
    [parsed.params],
  );
  const agentParams = useMemo(
    () =>
      parsed.context === "agent"
        ? Object.freeze({ ...parsed.params, agentId: parsed.agentId })
        : null,
    [parsed],
  );

  if (contribution.context === "workspace") {
    const props: PluginWorkspacePanelProps<PluginPanelTargetParams> = {
      // COMPAT(pluginPanelFlatProps): added in v0.13.0, remove after 2027-04-23
      context: "workspace",
      params: workspaceParams,
      revision,
      tab,
      theme,
      host,
      layout,
      navigation,
      openScreen,
      workspaceId,
    };
    const Component = contribution.Component;
    return <Component {...props} />;
  }

  invariant(parsed.context === "agent" && agentParams, "PluginAgentPanel requires agent target");
  const props: PluginAgentPanelProps<PluginPanelTargetParams> = {
    // COMPAT(pluginPanelFlatProps): added in v0.13.0, remove after 2027-04-23
    context: "agent",
    params: agentParams,
    revision,
    tab,
    theme,
    host,
    layout,
    navigation,
    openScreen,
    workspaceId,
    // COMPAT(pluginPanelFlatProps): added in v0.13.0, remove after 2027-04-23
    agentId: parsed.agentId,
  };
  const Component = contribution.Component;
  return <Component {...props} />;
}

function ValidatedPluginPanel({
  contribution,
  target,
  theme,
  host,
  layout,
  navigation,
  openScreen,
  workspaceId,
  revision,
}: {
  contribution: EvaluatedPluginWorkspacePanelContribution;
  target: Extract<PluginWorkspaceTabTarget, { kind: "plugin" }>;
  theme: PluginTheme;
  host: PluginHostProps["host"];
  layout: PluginHostProps["layout"];
  navigation: PluginWorkspacePanelProps["navigation"];
  openScreen: PluginWorkspacePanelProps["openScreen"];
  workspaceId: string;
  revision: number;
}) {
  const parsed = useMemo(
    () => parseRegisteredPluginPanelParams(contribution, target),
    [contribution, target],
  );

  if (!parsed.ok) {
    return <PluginPanelUnavailable />;
  }

  return (
    <MountedPluginPanel
      key={getComponentMountKey(contribution.Component)}
      contribution={contribution}
      parsed={parsed}
      theme={theme}
      host={host}
      layout={layout}
      navigation={navigation}
      openScreen={openScreen}
      workspaceId={workspaceId}
      revision={revision}
    />
  );
}

function PluginPanelBody({ theme }: { theme: PluginTheme }) {
  const { t } = useTranslation();
  const { serverId, workspaceId, target, panelRevision } = usePaneContext();
  const { isInteractive } = usePaneFocus();
  invariant(target.kind === "plugin", "PluginPanel requires plugin target");
  const plugin = useInstalledPlugin(serverId, target.pluginId);
  const contribution = resolvePluginWorkspacePanel(plugin, target);
  const workspaceExists = useWorkspaceExists(serverId, workspaceId);
  const agentExists = useSessionStore((state) => {
    if (target.context !== "agent") return null;
    const session = state.sessions[serverId];
    const agent = session?.agents.get(target.agentId) ?? session?.agentDetails.get(target.agentId);
    return (
      Boolean(agent) &&
      normalizeWorkspaceOpaqueId(agent?.workspaceId) === normalizeWorkspaceOpaqueId(workspaceId)
    );
  });
  const client = useHostRuntimeClient(serverId);
  const compact = useIsCompactFormFactor();
  const hosts = useHosts();
  const hostLabel = hosts.find((host) => host.serverId === serverId)?.label ?? serverId;
  const host = useMemo(() => ({ id: serverId, label: hostLabel }), [hostLabel, serverId]);
  const layout = useMemo(() => ({ compact, platform: resolvePluginPlatform() }), [compact]);
  const navigation = usePluginHostNavigation(serverId);
  const openScreen = usePluginOpenScreen(plugin);
  const decision = usePluginExecutionDecision(serverId, target.pluginId);
  const catalogEntryExists = usePluginCatalogEntry(serverId, target.pluginId);
  const allowPlugin = useCallback(() => {
    pluginExecutionApprovals.setDecision(serverId, target.pluginId, "approved");
  }, [serverId, target.pluginId]);

  if (!workspaceExists || (target.context === "agent" && !agentExists)) {
    return <PluginPanelUnavailable />;
  }
  if (decision === "declined" && catalogEntryExists) {
    return (
      <View style={styles.unavailable}>
        <Text style={styles.unavailableText}>
          {t("settings.plugins.clientExecution.surfaceBlocked")}
        </Text>
        <Button variant="outline" onPress={allowPlugin} testID="plugin-panel-execution-allow">
          {t("settings.plugins.clientExecution.allowAction")}
        </Button>
      </View>
    );
  }
  if (!plugin || !contribution) {
    return <PluginPanelUnavailable />;
  }
  if (!client) {
    return <PluginPanelUnavailable message="Plugin host is offline." />;
  }

  return (
    <BottomSafeAreaInset style={styles.body} testID="plugin-panel-safe-area">
      <SurfaceErrorBoundary
        installation={plugin}
        Surface={contribution.Component}
        key={`${serverId}/${target.pluginId}/${target.panelId}/${target.context}`}
      >
        <PluginInstallationProvider plugin={plugin}>
          <PluginSurfaceScope active={isInteractive}>
            <ValidatedPluginPanel
              contribution={contribution}
              target={target}
              theme={theme}
              host={host}
              layout={layout}
              navigation={navigation}
              openScreen={openScreen}
              workspaceId={workspaceId}
              revision={panelRevision ?? 0}
            />
          </PluginSurfaceScope>
        </PluginInstallationProvider>
      </SurfaceErrorBoundary>
    </BottomSafeAreaInset>
  );
}

const ThemedPluginPanelBody = withUnistyles(PluginPanelBody);

function PluginPanel() {
  return <ThemedPluginPanelBody uniProps={pluginThemeMapping} />;
}

function PluginPanelUnavailable({
  message = "This plugin panel is unavailable.",
}: {
  message?: string;
}) {
  return (
    <View style={styles.unavailable}>
      <Text style={styles.unavailableText}>{message}</Text>
    </View>
  );
}

function usePluginPanelDescriptor(
  target: Extract<import("@/workspace-tabs/model").WorkspaceTabTarget, { kind: "plugin" }>,
  context: { serverId: string },
): PanelDescriptor {
  const plugin = useInstalledPlugin(context.serverId, target.pluginId);
  const panel = plugin?.workspacePanels.find(
    (contribution) => contribution.id === target.panelId && contribution.context === target.context,
  );
  if (!panel) {
    return {
      label: "Plugin unavailable",
      subtitle: target.pluginId,
      tooltip: "This plugin panel is unavailable",
      titleState: "ready",
      icon: CircleAlert,
      statusBucket: null,
    };
  }
  return {
    label: plugin!.i18n.resolve(panel.title, plugin!.locale),
    subtitle: target.pluginId,
    tooltip: plugin!.i18n.resolve(panel.title, plugin!.locale),
    titleState: "ready",
    icon: pluginIconComponent(panel.icon),
    statusBucket: null,
  };
}

export const pluginPanelRegistration = definePanel("plugin", {
  component: PluginPanel,
  useDescriptor: usePluginPanelDescriptor,
});

const styles = StyleSheet.create((theme) => ({
  body: {
    flex: 1,
    minHeight: 0,
  },
  unavailable: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[3],
    padding: theme.spacing[4],
    backgroundColor: theme.colors.surface0,
  },
  unavailableText: {
    color: theme.colors.foregroundMuted,
  },
}));
