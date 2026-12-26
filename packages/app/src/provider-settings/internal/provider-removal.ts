import { useState } from "react";
import {
  useMutation,
  useMutationState,
  useQueryClient,
  type MutationState,
} from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { dropProvidersSnapshotEntry } from "@/data/providers-snapshot";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import type { ProviderEntry } from "./provider-config";

// The list row that starts a Remove and the page open beside it are not the same component, so
// both read it from the mutation.
function removalKey(serverId: string) {
  return ["provider-removal", serverId] as const;
}

/** Removes a provider from the host's config, and then from the cached list. */
export function useRemoveFromHost(serverId: string): (entry: ProviderEntry) => Promise<void> {
  const { patchConfig } = useDaemonConfig(serverId);
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { mutateAsync } = useMutation({
    mutationKey: removalKey(serverId),
    // The host may be on this machine or the local network while the browser reports offline.
    networkMode: "always",
    mutationFn: async (entry: ProviderEntry) => {
      const saved = await patchConfig({ removeProviders: [entry.provider] });
      if (!saved) throw new Error(t("workspace.terminal.hostDisconnected"));
      // The host can answer before it has told the list.
      dropProvidersSnapshotEntry({ queryClient, serverId, providerId: entry.provider });
    },
  });
  return mutateAsync;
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
    filters: { mutationKey: removalKey(serverId) },
    // Only `useRemoveFromHost` writes under this key.
    select: (mutation) => mutation.state as MutationState<void, Error, ProviderEntry>,
  });
  const latest = removals.findLast((removal) => removal.variables?.provider === providerId);
  // A removal that finished before this opened is history: the provider is just not there.
  const [finishedBefore] = useState(() =>
    latest?.status === "success" ? latest.submittedAt : null,
  );
  if (!latest) return null;
  const succeeded = latest.status === "success" && !listed && latest.submittedAt !== finishedBefore;
  return latest.status === "pending" || succeeded ? (latest.variables ?? null) : null;
}
