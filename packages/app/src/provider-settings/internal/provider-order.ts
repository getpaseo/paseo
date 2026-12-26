import { useCallback, useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { PROVIDER_ID_PATTERN } from "@getpaseo/protocol/provider-config";
import { useToast } from "@/contexts/toast-api-context";
import { replaceProvidersSnapshotFetch } from "@/data/providers-snapshot";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient } from "@/runtime/host-runtime";

/**
 * A provider's place in the host's list, which config holds as `order` on its provider entry.
 */

/**
 * The host can store an order for this provider. A plugin may register an ID that config refuses,
 * and one such key fails the whole write, so it is left out and listed after the ordered ones.
 */
function canStoreOrder(providerId: string): boolean {
  return PROVIDER_ID_PATTERN.test(providerId);
}

interface DroppedOrder {
  serverId: string;
  providerIds: string[];
}

export interface ProviderOrder<Row> {
  /** `rows`, in the dropped order while it is being saved. */
  rows: Row[];
  /** The host applies a stored order. */
  canReorder: boolean;
  /** Saves the order of every listed provider in one config write. */
  reorder: (providerIds: string[]) => void;
}

export function useProviderOrder<Row extends { id: string }>(
  serverId: string,
  rows: Row[],
): ProviderOrder<Row> {
  const { t } = useTranslation();
  const toast = useToast();
  const queryClient = useQueryClient();
  const client = useHostRuntimeClient(serverId);
  const { patchConfig } = useDaemonConfig(serverId);
  const canReorder = useHostFeature(serverId, "providerOrder");
  const [dropped, setDropped] = useState<DroppedOrder | null>(null);

  const { mutate } = useMutation({
    // Writes run in the order of the drops, so the host keeps the last one.
    scope: { id: `provider-order:${serverId}` },
    // The host may be on this machine or the local network while the browser reports offline.
    networkMode: "always",
    mutationFn: async ({ providerIds }: DroppedOrder) => {
      const providers = Object.fromEntries(
        providerIds.filter(canStoreOrder).map((providerId, order) => [providerId, { order }]),
      );
      if (!client || !(await patchConfig({ providers }))) {
        throw new Error(t("workspace.terminal.hostDisconnected"));
      }
      // Read the host's list before letting go of the dropped order, so no row moves back while
      // the host's push is on its way. The order is saved either way.
      await replaceProvidersSnapshotFetch({ client, queryClient, serverId, cwd: null }).catch(
        () => {},
      );
    },
    onError: (error) => toast.error(error.message),
  });

  const reorder = useCallback(
    (providerIds: string[]) => {
      const next = { serverId, providerIds };
      setDropped(next);
      // Only the latest drop's callback runs, so an earlier write never lets go of a later one.
      mutate(next, { onSettled: () => setDropped(null) });
    },
    [mutate, serverId],
  );

  const arranged = useMemo(() => {
    if (dropped?.serverId !== serverId) return rows;
    const place = new Map(dropped.providerIds.map((id, index) => [id, index]));
    // A provider listed since the drop keeps its place at the end.
    const placeOf = (row: Row) => place.get(row.id) ?? place.size;
    return rows.toSorted((left, right) => placeOf(left) - placeOf(right));
  }, [dropped, rows, serverId]);

  return { rows: arranged, canReorder, reorder };
}
