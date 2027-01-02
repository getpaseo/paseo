import { useCallback, useMemo } from "react";
import type { PluginHostProps, PluginOpenScreenInput } from "@getpaseo/plugin/client";
import type {
  HostLinkHoverCard,
  HostLinkHoverCardSet,
} from "@/components/markdown/host-link-hover-cards";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useUnchangedValue } from "@/hooks/use-unchanged-value";
import { inPrecedenceOrder } from "@/markdown-matchers";
import { useCloseSheet } from "@/screens/workspace/sheet-pane/exit";
import { markdownPlaceContext } from "../code-block-renderers/registry";
import { PluginInstallationProvider } from "../installation-provider";
import { usePluginHostProps } from "../item-host";
import { openPluginScreen, usePluginNavigate } from "../navigation";
import { useLeavePluginOverlay } from "../overlay-leave";
import { useInstalledPlugins } from "../registry";
import type { InstalledPlugin } from "../types";
import type { PluginLinkHoverCard } from "./contribution";

interface Target {
  readonly pluginId: string;
  readonly plugin: InstalledPlugin;
  readonly card: PluginLinkHoverCard;
}

const EMPTY_TARGETS: readonly Target[] = [];

/** A publish copies every plugin, so only a new contribution or language is a change. */
function isSameTargets(a: readonly Target[], b: readonly Target[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (target, index) =>
        target.card === b[index].card && target.plugin.locale === b[index].plugin.locale,
    )
  );
}

function useTargets(serverId: string, enabled: boolean): readonly Target[] {
  const plugins = useInstalledPlugins(enabled);
  const targets = useMemo(
    () =>
      enabled
        ? plugins
            .filter((plugin) => plugin.serverId === serverId)
            .flatMap((plugin) =>
              plugin.linkHoverCards.map((card) => ({ pluginId: plugin.id, plugin, card })),
            )
        : EMPTY_TARGETS,
    [enabled, plugins, serverId],
  );
  return useUnchangedValue(targets, isSameTargets);
}

/**
 * A plugin's card for one link. The sheet and overlay that `openScreen` leaves are read here,
 * where the link is drawn.
 */
function PluginLinkHoverCardView({
  target: { plugin, card },
  hostProps,
  workspaceId,
  agentId,
  href,
}: {
  target: Target;
  hostProps: PluginHostProps;
  workspaceId?: string;
  agentId?: string;
  href: string;
}) {
  const navigate = usePluginNavigate();
  const closeSheet = useCloseSheet();
  const leaveOverlay = useLeavePluginOverlay();
  // A screen covers what the link is in, so that goes first.
  const beforeNavigate = useStableEvent(() => {
    leaveOverlay();
    closeSheet();
  });
  const openScreen = useCallback(
    (screen: PluginOpenScreenInput) =>
      openPluginScreen({ plugin, screen, navigate, beforeNavigate }),
    [beforeNavigate, navigate, plugin],
  );
  const { Card } = card;
  return (
    <PluginInstallationProvider plugin={plugin}>
      <Card
        {...hostProps}
        {...markdownPlaceContext(workspaceId, agentId)}
        href={href}
        openScreen={openScreen}
      />
    </PluginInstallationProvider>
  );
}

/** Computes the cards of the host's plugins, or `null` when disabled or empty. */
export function usePluginLinkHoverCards({
  serverId,
  workspaceId,
  agentId,
  theme: currentTheme,
  enabled = true,
}: {
  serverId: string;
  workspaceId?: string;
  agentId?: string;
  theme: PluginHostProps["theme"] | null;
  enabled?: boolean;
}): HostLinkHoverCardSet | null {
  const targets = useTargets(serverId, enabled);
  // The mapping that provides the theme rebuilds it on every render.
  const theme = useUnchangedValue(currentTheme);
  const hostProps = usePluginHostProps(serverId, theme, enabled);
  return useMemo(() => {
    if (!enabled || !hostProps || targets.length === 0) return null;
    const cards = inPrecedenceOrder(targets).map((target) => {
      const hostCard: HostLinkHoverCard = {
        render: (href) => (
          <PluginLinkHoverCardView
            target={target}
            hostProps={hostProps}
            workspaceId={workspaceId}
            agentId={agentId}
            href={href}
          />
        ),
      };
      return { pattern: target.card.pattern, hostCard };
    });
    return {
      serverId,
      cardFor: (href) => cards.find(({ pattern }) => pattern.test(href))?.hostCard ?? null,
    };
  }, [agentId, enabled, hostProps, serverId, targets, workspaceId]);
}
