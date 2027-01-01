import type { PluginClientStateSource } from "@getpaseo/plugin/client/host";
import type {
  CommandCenterActionPresentation,
  CommandCenterContribution,
} from "@/command-center/contributions";
import { getCommandCenterIcon } from "@/command-center/icon";
import { pluginIconComponent } from "../icons";
import type { InstalledPlugin, PluginActionEntry } from "../types";
import {
  createPluginCapabilities,
  openPluginPanelFromLegacyCommand,
  type PluginNavigation,
} from "../actions";
import { pluginWorkspaceLayoutSource } from "../workspace-layout";
import { pluginRegistryId } from "../shortcuts";
import type { ShortcutKey } from "@/utils/format-shortcut";

export interface PluginCommandCenterSource {
  plugins: readonly InstalledPlugin[];
  state: PluginClientStateSource;
  workspaceId: string | null;
  agentId: string | null;
  navigation: PluginNavigation;
  reportError(error: unknown): void;
  /** The plugin's display name, the title of its group. */
  pluginName(pluginId: string): string;
  /** The keys a row shows for a registry action id, if it has any. */
  shortcutKeys(actionId: string): ShortcutKey[][] | null;
  /** Whether a registry action can run now; a row for one that cannot is left out. */
  canDispatch(actionId: string): boolean;
  /** Runs a registry action the way its keys do. */
  dispatch(actionId: string): void;
}

const actionsByIdCache = new WeakMap<
  readonly PluginActionEntry[],
  Map<string, PluginActionEntry>
>();

function getActionsById(actions: readonly PluginActionEntry[]): Map<string, PluginActionEntry> {
  let byId = actionsByIdCache.get(actions);
  if (byId) return byId;
  byId = new Map<string, PluginActionEntry>();
  for (let i = 0; i < actions.length; i++) {
    const action = actions[i]!;
    if (!byId.has(action.id)) {
      byId.set(action.id, action);
    }
  }
  actionsByIdCache.set(actions, byId);
  return byId;
}

function isContextAvailable(
  context: "global" | "workspace" | "agent",
  source: PluginCommandCenterSource,
): boolean {
  if (context === "workspace") return Boolean(source.workspaceId);
  if (context === "agent") return Boolean(source.workspaceId && source.agentId);
  return true;
}

function buildActionPresentation(
  plugin: InstalledPlugin,
  action: PluginActionEntry,
  actionId: string,
  sectionTitle: string,
  source: PluginCommandCenterSource,
): CommandCenterActionPresentation {
  const presentation: CommandCenterActionPresentation = {
    kind: "action",
    title: plugin.i18n.resolve(action.title, plugin.locale),
    sectionTitle,
  };
  if (action.icon !== undefined) {
    presentation.icon = getCommandCenterIcon(pluginIconComponent(action.icon));
  }
  const shortcutKeys = source.shortcutKeys(actionId);
  if (shortcutKeys) {
    presentation.shortcutKeys = shortcutKeys;
  }
  return presentation;
}

export function buildPluginCommandCenterContributions(
  source: PluginCommandCenterSource,
): CommandCenterContribution[] {
  const contributions: CommandCenterContribution[] = [];
  for (const plugin of source.plugins) {
    const items = plugin.commandCenterItems;
    if (items.length === 0) continue;
    const group = `plugin:${plugin.id}`;
    let actionsById: Map<string, PluginActionEntry> | undefined;
    let sectionTitle: string | undefined;
    for (let rank = 0; rank < items.length; rank++) {
      const item = items[rank]!;
      if ("action" in item) {
        actionsById ??= getActionsById(plugin.actions);
        const action = actionsById.get(item.action);
        if (!action || !isContextAvailable(action.context, source)) continue;
        const actionId = pluginRegistryId(plugin.id, action.id);
        if (!source.canDispatch(actionId)) continue;
        sectionTitle ??= source.pluginName(plugin.id);
        contributions.push({
          id: `${plugin.id}:${item.id}`,
          group,
          groupRank: 5,
          rank,
          keywords: item.keywords ?? [],
          visibility: "always",
          presentation: buildActionPresentation(plugin, action, actionId, sectionTitle, source),
          run: () => source.dispatch(actionId),
        });
        continue;
      }
      if (!isContextAvailable(item.context, source)) continue;
      sectionTitle ??= source.pluginName(plugin.id);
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
        group,
        groupRank: 5,
        rank,
        keywords: item.keywords ?? [],
        visibility: "always",
        presentation: {
          kind: "action",
          title: plugin.i18n.resolve(item.title, plugin.locale),
          sectionTitle,
          icon: getCommandCenterIcon(pluginIconComponent(item.icon)),
        },
        run,
      });
    }
  }
  return contributions;
}
