import { useState } from "react";
import { useMutationState } from "@tanstack/react-query";
import type { ProviderEntry } from "./provider-config";

/**
 * Names the Removes on one host. The list row that starts one and the page open beside it are not
 * the same component, so both read it from here. A Remove's variables are the provider's entry.
 */
export function providerRemovalKey(serverId: string) {
  return ["provider-removal", serverId] as const;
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
  const removals = useMutationState({
    filters: { mutationKey: providerRemovalKey(serverId) },
    select: (mutation) => mutation.state,
  });
  const latest = removals.findLast(
    (removal) => (removal.variables as ProviderEntry).provider === providerId,
  );
  // A removal that finished before this opened is history: the provider is just not there.
  const [finishedBefore] = useState(() =>
    latest?.status === "success" ? latest.submittedAt : null,
  );
  if (!latest) return null;
  const succeeded = latest.status === "success" && !listed && latest.submittedAt !== finishedBefore;
  return latest.status === "pending" || succeeded ? (latest.variables as ProviderEntry) : null;
}
