import { useEffect, useState } from "react";
import { create } from "zustand";
import type { ProviderEntry } from "./provider-config";

/** A Remove the user confirmed. It is done once the host has answered. */
interface Removal {
  entry: ProviderEntry;
  done: boolean;
}

// Shared, because the list row that starts a removal and the page open beside it are not the same
// component, and the provider leaves the host's list before the removal answers.
const useRemovals = create<Record<string, Removal | undefined>>(() => ({}));

function removalKey(serverId: string, providerId: string): string {
  return JSON.stringify([serverId, providerId]);
}

export function recordRemoval(serverId: string, removal: Removal): void {
  useRemovals.setState({ [removalKey(serverId, removal.entry.provider)]: removal });
}

export function forgetRemoval(serverId: string, providerId: string): void {
  useRemovals.setState({ [removalKey(serverId, providerId)]: undefined });
}

/**
 * The provider being removed, as it was when the user confirmed. It stays once the removal
 * succeeds, because whatever shows the provider closes next and keeps showing it until then, and
 * ends when the host lists the provider again, as when the user adds it back.
 */
export function useProviderRemoval({
  serverId,
  providerId,
  listed,
}: {
  serverId: string;
  providerId: string;
  /** The host's list has the provider. */
  listed: boolean;
}): ProviderEntry | null {
  const removal = useRemovals((removals) => removals[removalKey(serverId, providerId)]);
  // A removal that finished before this opened is history: the provider is just not there.
  const [finishedBefore] = useState(() => (removal?.done ? removal : undefined));
  const relisted = listed && removal?.done === true;
  useEffect(() => {
    if (relisted) forgetRemoval(serverId, providerId);
  }, [providerId, relisted, serverId]);
  if (!removal || removal === finishedBefore) return null;
  return removal.entry;
}
