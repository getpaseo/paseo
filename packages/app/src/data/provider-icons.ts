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
  const icons = new Map<string, SnapshotProviderIcon>();
  for (const entry of entries) {
    if (entry.iconSvg) {
      icons.set(entry.provider, entry.iconSvg);
    } else if (entry.extends) {
      icons.set(entry.provider, { extends: entry.extends });
    }
  }
  providerSnapshotIcons.setState((previous) => new Map(previous).set(serverId, icons), true);
}
