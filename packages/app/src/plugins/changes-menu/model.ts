import type {
  PluginChangesComparison,
  PluginChangesMenuContext,
  PluginChangesMenuItemContribution,
  PluginSerializableIcon,
  PluginText,
} from "@getpaseo/plugin/client";
import type { InstalledPlugin } from "../types";

export interface ResolvedPluginChangesMenuItem {
  readonly key: string;
  readonly pluginId: string;
  readonly itemId: string;
  readonly title: string;
  readonly icon?: PluginSerializableIcon;
  readonly onPress: PluginChangesMenuItemContribution<PluginText>["onPress"];
}

export function resolveChangesComparison(
  mode: "uncommitted" | "base" | "all",
  baseRef?: string,
): PluginChangesComparison {
  if (mode === "uncommitted") {
    return {
      mode,
      base: { kind: "rev", rev: "HEAD" },
      head: { kind: "worktree" },
      mergeBase: false,
    };
  }
  const trimmedBaseRef = baseRef?.trim();
  return {
    mode,
    base: trimmedBaseRef ? { kind: "rev", rev: trimmedBaseRef } : { kind: "empty" },
    head: mode === "base" ? { kind: "rev", rev: "HEAD" } : { kind: "worktree" },
    mergeBase: Boolean(trimmedBaseRef),
  };
}

export function freezeChangesMenuContext(
  context: PluginChangesMenuContext,
): PluginChangesMenuContext {
  return Object.freeze({
    workspaceId: context.workspaceId,
    cwd: context.cwd,
    comparison: Object.freeze({
      mode: context.comparison.mode,
      base: Object.freeze({ ...context.comparison.base }),
      head: Object.freeze({ ...context.comparison.head }),
      mergeBase: context.comparison.mergeBase,
    }),
  });
}

export function resolvePluginChangesMenuItems({
  plugins,
  serverId,
  context,
}: {
  plugins: readonly InstalledPlugin[];
  serverId: string;
  context: PluginChangesMenuContext;
}): ResolvedPluginChangesMenuItem[] {
  const frozenContext = freezeChangesMenuContext(context);
  const resolved: ResolvedPluginChangesMenuItem[] = [];
  for (const plugin of plugins) {
    if (plugin.serverId !== serverId) continue;
    for (const item of plugin.changesMenuItems) {
      if (item.when) {
        let visible = false;
        try {
          visible = item.when(frozenContext) !== false;
        } catch (error) {
          console.warn(`[Plugins] Changes menu item ${plugin.id}/${item.id} when() failed`, error);
          continue;
        }
        if (!visible) continue;
      }
      let title: string;
      try {
        title = plugin.i18n.resolve(item.title, plugin.locale).trim();
      } catch (error) {
        console.warn(`[Plugins] Changes menu item ${plugin.id}/${item.id} title failed`, error);
        continue;
      }
      if (!title) continue;
      resolved.push({
        key: `${plugin.id}/${item.id}`,
        pluginId: plugin.id,
        itemId: item.id,
        title,
        ...(item.icon !== undefined ? { icon: item.icon } : {}),
        onPress: item.onPress,
      });
    }
  }
  return resolved;
}
