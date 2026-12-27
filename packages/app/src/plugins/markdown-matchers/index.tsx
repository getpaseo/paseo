import { useMemo, useSyncExternalStore, type ReactNode } from "react";
import type { PluginMarkdownMatcherPressContext } from "@getpaseo/plugin/client";
import {
  HostMarkdownMatchersContext,
  type HostMarkdownMatcherSet,
} from "@/components/markdown/host-matchers";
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
import { pluginRegistry } from "../registry";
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

const NO_SUBSCRIBE = () => () => {};
const EMPTY_PLUGINS: InstalledPlugin[] = [];
const GET_EMPTY_PLUGINS = () => EMPTY_PLUGINS;
const EMPTY_MATCHERS: readonly RegisteredMatcher[] = [];

/** A publish copies every plugin, so only a new contribution is a change. */
function isSameMatchers(a: readonly RegisteredMatcher[], b: readonly RegisteredMatcher[]): boolean {
  return (
    a.length === b.length &&
    a.every((matcher, index) => matcher.contribution === b[index].contribution)
  );
}

function useRegisteredMatchers(serverId: string, enabled: boolean): readonly RegisteredMatcher[] {
  const plugins = useSyncExternalStore(
    enabled ? pluginRegistry.subscribe : NO_SUBSCRIBE,
    enabled ? pluginRegistry.getSnapshot : GET_EMPTY_PLUGINS,
    enabled ? pluginRegistry.getSnapshot : GET_EMPTY_PLUGINS,
  );
  const registered = useMemo(
    () =>
      enabled
        ? plugins
            .filter((plugin) => plugin.serverId === serverId)
            .flatMap((plugin) =>
              plugin.markdownMatchers.map((contribution) => ({
                pluginId: plugin.id,
                id: contribution.id,
                pattern: contribution.pattern,
                style: contribution.style,
                contribution,
              })),
            )
        : EMPTY_MATCHERS,
    [enabled, plugins, serverId],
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

/** Computes the matcher set for the host's plugins, or `null` when disabled or empty. */
export function usePluginMarkdownMatchers({
  enabled = true,
  ...place
}: Place & { enabled?: boolean }): HostMarkdownMatcherSet | null {
  const { serverId } = place;
  const registered = useRegisteredMatchers(serverId, enabled);
  const navigate = usePluginNavigate();
  const closeSheet = useCloseSheet();
  const press = useStableEvent((matcher: RegisteredMatcher, text: string, leave: () => void) => {
    // A press may go somewhere else, which must not happen under what it was pressed in.
    const beforeNavigate = () => {
      leave();
      closeSheet();
    };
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
  return useMemo<HostMarkdownMatcherSet | null>(
    () =>
      !enabled || registered.length === 0
        ? null
        : { serverId, matchers: createMarkdownMatchers(registered, press) },
    [enabled, serverId, registered, press],
  );
}

/** Gives the Markdown below the matchers of the host's plugins. */
export function PluginMarkdownMatchers({ children, ...place }: Place & { children: ReactNode }) {
  const value = usePluginMarkdownMatchers(place);
  return (
    <HostMarkdownMatchersContext.Provider value={value}>
      {children}
    </HostMarkdownMatchersContext.Provider>
  );
}
