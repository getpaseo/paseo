import type { PluginClientStateSource } from "@getpaseo/plugin/client/host";
import type { CommandCenterContribution } from "@/command-center/contributions";
import { getCommandCenterIcon } from "@/command-center/icon";
import { pluginIconComponent } from "../icons";
import type { InstalledPlugin } from "../types";
import {
  createPluginCapabilities,
  openPluginPanelFromLegacyCommand,
  type PluginNavigation,
} from "../actions";
import { pluginWorkspaceLayoutSource } from "../workspace-layout";

export interface PluginCommandCenterSource {
  plugins: readonly InstalledPlugin[];
  state: PluginClientStateSource;
  workspaceId: string | null;
  agentId: string | null;
  navigation: PluginNavigation;
  reportError(error: unknown): void;
}

export function buildPluginCommandCenterContributions(
  source: PluginCommandCenterSource,
): CommandCenterContribution[] {
  const contributions: CommandCenterContribution[] = [];
  for (const plugin of source.plugins) {
    for (const [rank, item] of plugin.commandCenterItems.entries()) {
      if (item.context === "workspace" && !source.workspaceId) continue;
      if (item.context === "agent" && (!source.workspaceId || !source.agentId)) continue;
      const run = async () => {
        const common = createPluginCapabilities(plugin, source.navigation);
        try {
          if (item.context === "global") {
            await item.onSelect({ context: "global", ...common });
            return;
          }
          const workspace = source.workspaceId
            ? source.state.getWorkspace(source.workspaceId)
            : null;
          if (!workspace) return;
          const workspaceLayout = pluginWorkspaceLayoutSource(plugin).layout(workspace.id);
          if (item.context === "workspace") {
            await item.onSelect({
              context: "workspace",
              ...common,
              workspace,
              workspaceLayout,
              openPanel(panelId, options) {
                openPluginPanelFromLegacyCommand({
                  plugin,
                  navigation: source.navigation,
                  panelId,
                  options,
                });
              },
            });
            return;
          }
          const agent = source.agentId ? source.state.getAgent(source.agentId) : null;
          if (!agent) return;
          await item.onSelect({
            context: "agent",
            ...common,
            workspace,
            agent,
            workspaceLayout,
            openPanel(panelId, options) {
              openPluginPanelFromLegacyCommand({
                plugin,
                navigation: source.navigation,
                panelId,
                agentId: agent.id,
                options,
              });
            },
          });
        } catch (error) {
          source.reportError(error);
        }
      };
      contributions.push({
        id: `${plugin.id}:${item.id}`,
        group: `plugin:${plugin.id}`,
        groupRank: 5,
        rank,
        keywords: item.keywords ?? [],
        visibility: "always",
        presentation: {
          kind: "action",
          title: plugin.i18n.resolve(item.title, plugin.locale),
          sectionTitle: plugin.id,
          icon: getCommandCenterIcon(pluginIconComponent(item.icon)),
        },
        run,
      });
    }
  }
  return contributions;
}
