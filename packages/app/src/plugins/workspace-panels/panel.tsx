import { getComponentMountKey, usePanelTab } from "@/panels/panel-instance-attributes";
import type {
  PluginAgentPanelProps,
  PluginHostProps,
  PluginPanelTargetParams,
  PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { CircleAlert } from "lucide-react-native";
import { useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import invariant from "tiny-invariant";
import { useIsCompactFormFactor } from "@/constants/layout";
import { usePaneContext } from "@/panels/pane-context";
import { definePanel, type PanelDescriptor } from "@/panels/panel-registry";
import { useHostRuntimeClient, useHosts } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceExists } from "@/stores/session-store-hooks";
import type { Theme } from "@/styles/theme";
import { normalizeWorkspaceOpaqueId } from "@/utils/workspace-identity";
import type { PluginWorkspaceTabTarget } from "@/workspace-tabs/model";
import { usePluginHostNavigation } from "../host-navigation";
import { usePluginOpenScreen } from "../navigation";
import { toPluginTheme } from "../theme";
import { pluginIconComponent } from "../icons";
import { useInstalledPlugin } from "../registry";
import { PluginInstallationProvider } from "../installation-provider";
import { SurfaceErrorBoundary } from "../surface-error-boundary";
import type { EvaluatedPluginWorkspacePanelContribution } from "../types";
import {
  buildPluginPanelTarget,
  describePluginPanelParams,
  resolvePluginWorkspacePanel,
} from "./resolution";
import { resolvePluginPlatform } from "../platform";

const EMPTY_WORKSPACE_PARAMS: PluginPanelTargetParams = Object.freeze({});

const pluginThemeMapping = (theme: Theme) => ({
  theme: toPluginTheme(theme),
});

function MountedPluginPanel({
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
  target: PluginWorkspaceTabTarget;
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
    () => (target.params ? Object.freeze({ ...target.params }) : EMPTY_WORKSPACE_PARAMS),
    [target.params],
  );
  const targetAgentId = target.context === "agent" ? target.agentId : null;
  const agentParams = useMemo(
    () =>
      targetAgentId !== null ? Object.freeze({ ...target.params, agentId: targetAgentId }) : null,
    [target.params, targetAgentId],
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
  invariant(agentParams && targetAgentId, "PluginAgentPanel requires agent target");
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
    agentId: targetAgentId,
  };
  const Component = contribution.Component;
  return <Component {...props} />;
}

function PluginPanelBody({ theme }: { theme: PluginTheme }) {
  const { serverId, workspaceId, target, panelRevision } = usePaneContext();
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
  const validatedTarget = useMemo(() => {
    if (!contribution) return null;
    try {
      return buildPluginPanelTarget(
        target.pluginId,
        contribution,
        describePluginPanelParams(target),
      );
    } catch {
      return null;
    }
  }, [contribution, target]);

  if (!plugin || !contribution || !validatedTarget || !workspaceExists) {
    return <PluginPanelUnavailable />;
  }
  if (!client) {
    return <PluginPanelUnavailable message="Plugin host is offline." />;
  }
  if (contribution.context === "agent" && (!agentExists || validatedTarget.context !== "agent")) {
    return <PluginPanelUnavailable />;
  }

  return (
    <SurfaceErrorBoundary
      installation={plugin}
      Surface={contribution.Component}
      key={`${serverId}/${target.pluginId}/${target.panelId}/${target.context}`}
    >
      <PluginInstallationProvider plugin={plugin}>
        <MountedPluginPanel
          key={getComponentMountKey(contribution.Component)}
          contribution={contribution}
          target={validatedTarget}
          theme={theme}
          host={host}
          layout={layout}
          navigation={navigation}
          openScreen={openScreen}
          workspaceId={workspaceId}
          revision={panelRevision ?? 0}
        />
      </PluginInstallationProvider>
    </SurfaceErrorBoundary>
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
  unavailable: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: theme.spacing[4],
    backgroundColor: theme.colors.surface0,
  },
  unavailableText: {
    color: theme.colors.foregroundMuted,
  },
}));
