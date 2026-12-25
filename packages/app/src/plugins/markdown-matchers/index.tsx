import { useMemo, type ReactNode } from "react";
import type { PluginMarkdownMatcherPressContext } from "@getpaseo/plugin/client";
import {
  HostMarkdownMatchersContext,
  type HostMarkdownMatcherSet,
} from "@/components/markdown/host-matchers";
import { useCloseEnclosingMenu } from "@/components/ui/menu";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useUnchangedValue } from "@/hooks/use-unchanged-value";
import { createMarkdownMatchers, type HostMarkdownMatcher } from "@/markdown-matchers";
import { useCloseSheet } from "@/screens/workspace/sheet-pane/exit";
import {
  createPluginAgentActionContext,
  createPluginCapabilities,
  createPluginWorkspaceActionContext,
} from "../actions";
import { createPluginClientStateSource } from "../client-state/source";
import { createPluginNavigation, usePluginNavigate } from "../navigation";
import { pluginRegistry, useInstalledPlugins } from "../registry";
import type { InstalledPlugin } from "../types";
import type { PluginMarkdownMatcher } from "./contribution";

/** Where the Markdown is shown. It decides which context a press receives. */
interface Place {
  serverId: string;
  workspaceId?: string;
  agentId?: string;
}

interface RegisteredMatcher extends HostMarkdownMatcher {
  readonly contribution: PluginMarkdownMatcher;
}

/** A publish copies every plugin, so only a new contribution is a change. */
function isSameMatchers(a: readonly RegisteredMatcher[], b: readonly RegisteredMatcher[]): boolean {
  return (
    a.length === b.length &&
    a.every((matcher, index) => matcher.contribution === b[index].contribution)
  );
}

function useRegisteredMatchers(serverId: string): readonly RegisteredMatcher[] {
  const plugins = useInstalledPlugins();
  const registered = useMemo(
    () =>
      plugins
        .filter((plugin) => plugin.serverId === serverId)
        .flatMap((plugin) =>
          plugin.markdownMatchers.map((contribution) => ({
            pluginId: plugin.id,
            id: contribution.id,
            pattern: contribution.pattern,
            style: contribution.style,
            contribution,
          })),
        ),
    [plugins, serverId],
  );
  return useUnchangedValue(registered, isSameMatchers);
}

/** The narrowest context the place still has: agent, then workspace, then global. */
function pressContext(
  plugin: InstalledPlugin,
  { serverId, workspaceId, agentId }: Place,
  deps: Parameters<typeof createPluginNavigation>[1],
) {
  const navigation = createPluginNavigation({ serverId, workspaceId: workspaceId ?? null }, deps);
  if (workspaceId) {
    const state = createPluginClientStateSource(serverId);
    const input = { plugin, navigation, state, workspaceId };
    const context =
      (agentId ? createPluginAgentActionContext({ ...input, agentId }) : null) ??
      createPluginWorkspaceActionContext(input);
    if (context) return context;
  }
  return { context: "global" as const, ...createPluginCapabilities(plugin, navigation) };
}

/** Gives the Markdown below the matchers of the host's plugins. */
export function PluginMarkdownMatchers({ children, ...place }: Place & { children: ReactNode }) {
  const { serverId } = place;
  const registered = useRegisteredMatchers(serverId);
  const navigate = usePluginNavigate();
  const closeSheet = useCloseSheet();
  const closeMenu = useCloseEnclosingMenu();
  // A press may go somewhere else, which must not happen under the sheet or popover it was in.
  const beforeNavigate = useStableEvent(() => {
    closeMenu();
    closeSheet();
  });
  const press = useStableEvent((matcher: RegisteredMatcher, text: string) => {
    const plugin = pluginRegistry
      .getSnapshot()
      .find((candidate) => candidate.serverId === serverId && candidate.id === matcher.pluginId);
    if (!plugin) return;
    const context: PluginMarkdownMatcherPressContext = {
      ...pressContext(plugin, place, { navigate, beforeNavigate }),
      match: { text },
    };
    return matcher.contribution.onPress(context);
  });
  const value = useMemo<HostMarkdownMatcherSet | null>(
    () =>
      registered.length === 0
        ? null
        : { serverId, matchers: createMarkdownMatchers(registered, press) },
    [serverId, registered, press],
  );
  return (
    <HostMarkdownMatchersContext.Provider value={value}>
      {children}
    </HostMarkdownMatchersContext.Provider>
  );
}
