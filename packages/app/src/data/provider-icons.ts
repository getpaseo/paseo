import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import { createStore } from "zustand/vanilla";

export type SnapshotProviderIcon = string | { extends: string };

export const providerSnapshotIcons = createStore<
  ReadonlyMap<string, ReadonlyMap<string, SnapshotProviderIcon>>
>(() => new Map());

export function replaceProviderSnapshotIcons(
  serverId: string,
  entries: readonly Pick<ProviderSnapshotEntry, "provider" | "iconSvg" | "extends">[],
): void {
  providerSnapshotIcons.setState((previous) => {
    const previousIcons = previous.get(serverId);
    const icons = new Map<string, SnapshotProviderIcon>();
    for (const entry of entries) {
      if (entry.iconSvg) {
        icons.set(entry.provider, entry.iconSvg);
      } else if (entry.extends) {
        // Subscribers select this object by reference, so an unchanged base keeps the old one.
        const previousIcon = previousIcons?.get(entry.provider);
        const unchanged =
          typeof previousIcon === "object" && previousIcon.extends === entry.extends;
        icons.set(entry.provider, unchanged ? previousIcon : { extends: entry.extends });
      }
    }
    return new Map(previous).set(serverId, icons);
  }, true);
}
