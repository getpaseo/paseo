interface ScriptHostSession {
  serverInfo?: { features?: { workspaceScriptTunnels?: boolean } | null } | null;
}

/**
 * Whether the host can expose a script through a tunnel. A daemon that lists tunnel providers
 * but not script tunnels cannot, so the provider list alone never turns the controls on.
 */
export function supportsWorkspaceScriptTunnels(session: ScriptHostSession | undefined): boolean {
  // COMPAT(workspaceScriptTunnels): added in v0.19.0, remove gate after 2027-06-01.
  return session?.serverInfo?.features?.workspaceScriptTunnels === true;
}

export type TunnelProvidersLoad = "none" | "request" | "refetch";

/**
 * What opening a tunnel menu does about the provider list: nothing without script tunnels or a
 * client, the first request, or a refetch of a stale or failed list that is not already loading.
 */
export function resolveTunnelProvidersLoad(input: {
  supportsTunnels: boolean;
  hasClient: boolean;
  requested: boolean;
  isFetching: boolean;
  needsRefresh: boolean;
}): TunnelProvidersLoad {
  if (!input.supportsTunnels || !input.hasClient) {
    return "none";
  }
  if (!input.requested) {
    return "request";
  }
  return !input.isFetching && input.needsRefresh ? "refetch" : "none";
}
