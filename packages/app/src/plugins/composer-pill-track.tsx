import { useMemo, type RefObject } from "react";
import type { View } from "react-native";
import { useHosts } from "@/runtime/host-runtime";
import type { RegisteredPluginButton } from "./buttons/model";
import { ThemedPluginButton, usePluginComposerPillButtons } from "./buttons/view";
import {
  ThemedComposerPillItemHost,
  usePluginComposerPillItemTargets,
  type ComposerPillItemTarget,
} from "./composer-pill-items";
import { sortByComposerPillOrder, type ComposerPillOrderSlot } from "./composer-pill-order";
import { pluginThemeMapping } from "./item-host";

type OrderedComposerPill =
  | { kind: "item"; order: number | undefined; target: ComposerPillItemTarget }
  | { kind: "button"; order: number | undefined; entry: RegisteredPluginButton };

/**
 * Renders both declarative (`addComposerPillItem`) and imperative (`addComposerPill`) pills for a
 * composer track slot, merged in ascending `order` with declarative items ahead of imperative ones
 * on ties. Mounts no wrapper views so empty slots or `null`-returning pills leave no gap.
 */
export function PluginComposerTrackPills({
  serverId,
  workspaceId,
  agentId,
  compact,
  fallbackAnchorRef,
  slot,
}: {
  serverId: string;
  workspaceId: string;
  agentId: string;
  compact: boolean;
  fallbackAnchorRef?: RefObject<View | null>;
  slot?: ComposerPillOrderSlot;
}) {
  const itemTargets = usePluginComposerPillItemTargets(serverId, slot);
  const buttonEntries = usePluginComposerPillButtons(serverId, workspaceId, agentId, slot);
  const hosts = useHosts();
  const hostLabel = hosts.find((host) => host.serverId === serverId)?.label ?? serverId;
  const ordered = useMemo<readonly OrderedComposerPill[]>(
    () =>
      sortByComposerPillOrder(
        [
          ...itemTargets.map((target) => ({
            kind: "item" as const,
            order: target.item.order,
            target,
          })),
          ...buttonEntries.map((entry) => ({
            kind: "button" as const,
            order: entry.order,
            entry,
          })),
        ],
        (pill) => pill.order,
      ),
    [buttonEntries, itemTargets],
  );

  return ordered.map((pill) =>
    pill.kind === "item" ? (
      <ThemedComposerPillItemHost
        key={`item:${pill.target.plugin.id}/${pill.target.item.id}:${workspaceId}:${agentId}`}
        plugin={pill.target.plugin}
        item={pill.target.item}
        workspaceId={workspaceId}
        agentId={agentId}
        fallbackAnchorRef={fallbackAnchorRef}
        uniProps={pluginThemeMapping}
      />
    ) : (
      <ThemedPluginButton
        key={`button:${pill.entry.key}`}
        entry={pill.entry}
        compact={compact}
        hostLabel={hostLabel}
        uniProps={pluginThemeMapping}
      />
    ),
  );
}
