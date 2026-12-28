import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { QueryClient } from "@tanstack/react-query";
import { useHostQuery, type HostQueryInput } from "@/data/host-query";
import { checkoutPrStatusQueryKey } from "@/git/query-keys";
import { normalizeForge } from "@/git/forge";
import { selectPrHintFromStatus, type PrHint } from "@/git/pr-hint";
import { type CheckoutPrStatusPayload, normalizeCheckoutPrStatusPayload } from "@/git/pr-status";

interface UseCheckoutPrStatusQueryOptions {
  serverId: string;
  cwd: string;
  enabled?: boolean;
}

export type { CheckoutPrStatusPayload } from "@/git/pr-status";
export { selectPrHintFromStatus, type PrHint } from "@/git/pr-hint";

function selectWorkspacePrHint(payload: CheckoutPrStatusPayload): PrHint | null {
  return selectPrHintFromStatus(payload.status, payload.forge);
}

export function getCachedCheckoutForge(queryClient: QueryClient, serverId: string, cwd: string) {
  const cached = queryClient.getQueryData<CheckoutPrStatusPayload>(
    checkoutPrStatusQueryKey(serverId, cwd),
  );
  return normalizeForge(cached?.forge);
}

export function checkoutPrStatusQueryInput({
  serverId,
  cwd,
  enabled = true,
}: UseCheckoutPrStatusQueryOptions): HostQueryInput<
  CheckoutPrStatusPayload,
  Error,
  CheckoutPrStatusPayload,
  ReturnType<typeof checkoutPrStatusQueryKey>
> {
  return {
    serverId,
    queryKey: checkoutPrStatusQueryKey(serverId, cwd),
    read: async (hostClient: DaemonClient) =>
      normalizeCheckoutPrStatusPayload(await hostClient.checkoutPrStatus(cwd)),
    enabled: Boolean(cwd) && enabled,
    dataShape: "value",
    staleTimeMs: "untilInvalidated",
    // Refetch on mount only after explicit invalidation (e.g. reconnect) — see
    // useCheckoutStatusQuery for the rationale.
    refetchOnMount: true,
  };
}

export function useCheckoutPrStatusQuery(options: UseCheckoutPrStatusQueryOptions) {
  const query = useHostQuery(checkoutPrStatusQueryInput(options));

  return {
    status: query.data?.status ?? null,
    githubFeaturesEnabled: query.data?.githubFeaturesEnabled ?? true,
    authState: query.data?.authState,
    forge: normalizeForge(query.data?.forge),
    // Null until a response arrives, so callers that can infer the forge from
    // the remote URL (e.g. web-URL grammar) don't act on the github default.
    resolvedForge: query.data === undefined ? null : normalizeForge(query.data.forge),
    payloadError: query.data?.error ?? null,
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    isError: query.isError,
    error: query.error,
  };
}

export function useWorkspacePrHint({
  serverId,
  cwd,
  enabled = true,
}: UseCheckoutPrStatusQueryOptions): PrHint | null {
  const query = useHostQuery<CheckoutPrStatusPayload, Error, PrHint | null>({
    serverId,
    queryKey: checkoutPrStatusQueryKey(serverId, cwd),
    read: async (hostClient) =>
      normalizeCheckoutPrStatusPayload(await hostClient.checkoutPrStatus(cwd)),
    enabled: Boolean(cwd) && enabled,
    dataShape: "value",
    staleTimeMs: "untilInvalidated",
    // Refetch on mount only after explicit invalidation (e.g. reconnect) — see
    // useCheckoutStatusQuery for the rationale.
    refetchOnMount: true,
    select: selectWorkspacePrHint,
  });

  return query.data ?? null;
}
