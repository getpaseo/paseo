import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import { createStore } from "zustand/vanilla";

export type SnapshotIcon = string | { baseProvider: string };

export const providerSnapshotIcons = createStore<
  ReadonlyMap<string, ReadonlyMap<string, SnapshotIcon>>
>(() => new Map());

export function replaceProviderSnapshotIcons(
  serverId: string,
  entries: readonly Pick<ProviderSnapshotEntry, "provider" | "iconSvg" | "baseProvider">[],
): void {
  const icons = new Map<string, SnapshotIcon>();
  for (const entry of entries) {
    if (entry.iconSvg) icons.set(entry.provider, entry.iconSvg);
    else if (entry.baseProvider) icons.set(entry.provider, { baseProvider: entry.baseProvider });
  }
  providerSnapshotIcons.setState((previous) => new Map(previous).set(serverId, icons), true);
}
