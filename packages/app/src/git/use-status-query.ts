import { useHostQuery } from "@/data/host-query";
import { checkoutStatusQueryKey } from "@/git/query-keys";
import { fetchCheckoutStatus } from "./checkout-status-cache";

export type { CheckoutStatusPayload } from "./checkout-status-cache";

export const CHECKOUT_STATUS_STALE_TIME = 15_000;

interface UseCheckoutStatusQueryOptions {
  serverId: string;
  cwd: string;
}

export function useCheckoutStatusQuery({ serverId, cwd }: UseCheckoutStatusQueryOptions) {
  const query = useHostQuery({
    serverId,
    queryKey: checkoutStatusQueryKey(serverId, cwd),
    read: async (hostClient) => await fetchCheckoutStatus({ client: hostClient, serverId, cwd }),
    enabled: Boolean(cwd),
    dataShape: "value",
    staleTimeMs: "untilInvalidated",
    // Freshness is push-driven (checkout_status_update applied globally); with
    // staleTime: Infinity, refetchOnMount only fires after an explicit invalidation
    // (e.g. reconnect), which is exactly when the push stream may have been missed.
    refetchOnMount: true,
  });

  return {
    status: query.data ?? null,
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    isError: query.isError,
    error: query.error,
    refetch: query.refetch,
  };
}

/**
 * Subscribe to checkout status updates from the React Query cache without
 * initiating a fetch. Useful for list rows where a parent component prefetches
 * only the visible agents.
 */
export function useCheckoutStatusCacheOnly({ serverId, cwd }: UseCheckoutStatusQueryOptions) {
  return useHostQuery({
    serverId,
    queryKey: checkoutStatusQueryKey(serverId, cwd),
    read: async (hostClient) => await fetchCheckoutStatus({ client: hostClient, serverId, cwd }),
    enabled: false,
    dataShape: "value",
    staleTimeMs: CHECKOUT_STATUS_STALE_TIME,
    refetchOnMount: false,
  });
}
