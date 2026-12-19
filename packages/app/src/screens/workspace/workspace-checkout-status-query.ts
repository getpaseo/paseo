import {
  type CheckoutStatusClient,
  type CheckoutStatusPayload,
  fetchCheckoutStatus,
} from "@/git/checkout-status-cache";
import { checkoutStatusQueryKey } from "@/git/query-keys";
import { canCreateWorkspaceTerminal } from "@/screens/workspace/terminals/state";

export interface WorkspaceCheckoutStatusQueryInput {
  client: CheckoutStatusClient | null;
  isConnected: boolean;
  isRouteFocused: boolean;
  normalizedServerId: string;
  normalizedWorkspaceId: string;
  workspaceDirectory: string | null;
  disconnectedMessage: string;
}

export interface WorkspaceCheckoutStatusQuerySpec {
  queryKey: ReturnType<typeof checkoutStatusQueryKey>;
  enabled: boolean;
  activeQueryIdentity: string | null;
  staleTime: number;
  refetchOnMount: "always";
  refetchOnReconnect: false;
  refetchOnWindowFocus: false;
  queryFn: () => Promise<CheckoutStatusPayload>;
}

export interface WorkspaceCheckoutStatusFocusTracker {
  shouldRefetchOnFocusTransition: (nextActiveIdentity: string | null) => boolean;
}

export function buildWorkspaceCheckoutStatusQuerySpec(
  input: WorkspaceCheckoutStatusQueryInput,
): WorkspaceCheckoutStatusQuerySpec {
  const enabled = canCreateWorkspaceTerminal({
    isRouteFocused: input.isRouteFocused,
    client: input.client,
    isConnected: input.isConnected,
    workspaceDirectory: input.workspaceDirectory,
  });
  const queryTarget =
    input.workspaceDirectory ?? `missing-workspace-directory:${input.normalizedWorkspaceId}`;
  return {
    queryKey: checkoutStatusQueryKey(input.normalizedServerId, queryTarget),
    enabled,
    activeQueryIdentity: enabled ? `${input.normalizedServerId}\0${queryTarget}` : null,
    staleTime: Infinity,
    refetchOnMount: "always",
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      if (!input.client || !input.workspaceDirectory) {
        throw new Error(input.disconnectedMessage);
      }
      return await fetchCheckoutStatus({
        client: input.client,
        serverId: input.normalizedServerId,
        cwd: input.workspaceDirectory,
      });
    },
  };
}

/**
 * Tracks the focused checkout query identity for a mounted workspace screen.
 * Retained deck screens stay mounted while hidden longer than the daemon's
 * 5-minute demand lease; returning focus must refetch without double-fetching
 * on initial mount.
 */
export function createWorkspaceCheckoutStatusFocusTracker(
  initialActiveIdentity: string | null,
): WorkspaceCheckoutStatusFocusTracker {
  let lastFocusedIdentity = initialActiveIdentity;
  return {
    shouldRefetchOnFocusTransition(nextActiveIdentity: string | null): boolean {
      if (nextActiveIdentity === null) {
        lastFocusedIdentity = null;
        return false;
      }
      if (lastFocusedIdentity === nextActiveIdentity) {
        return false;
      }
      lastFocusedIdentity = nextActiveIdentity;
      return true;
    },
  };
}

export function isWorkspaceCheckoutStatusLoading(input: {
  enabled: boolean;
  data: CheckoutStatusPayload | undefined;
  isError: boolean;
}): boolean {
  return input.enabled && input.data === undefined && !input.isError;
}
