import {
  matchMcpServerPermissionPreset,
  type DaemonPermission,
  type McpServerCredential,
  type McpServerPermissionPreset,
  type McpServerStatus,
} from "@getpaseo/protocol/messages";

export type McpUrlKind = "public" | "tunnel" | "network" | "local";

function matchesOrigin(url: string, base: string | null | undefined): boolean {
  if (!base) return false;
  try {
    return new URL(url).origin === new URL(base).origin;
  } catch {
    return false;
  }
}

/**
 * The daemon's own local MCP URL from `status.mcpUrls`, or null when none is listed.
 * `mcpUrls` orders public URL, tunnel URL, LAN URLs, and finally the local daemon URL.
 */
export function localMcpUrl(status: McpServerStatus): string | null {
  for (let i = status.mcpUrls.length - 1; i >= 0; i -= 1) {
    const url = status.mcpUrls[i];
    if (!matchesOrigin(url, status.publicUrl) && !matchesOrigin(url, status.tunnel?.url)) {
      return url;
    }
  }
  return null;
}

/** Which of the owner's addresses an MCP URL is, for its label in settings. */
export function mcpUrlKind(status: McpServerStatus, url: string): McpUrlKind {
  if (matchesOrigin(url, status.publicUrl)) return "public";
  if (matchesOrigin(url, status.tunnel?.url)) return "tunnel";
  if (url === localMcpUrl(status)) return "local";
  return "network";
}

/** The MCP URL behind the owner's custom URL, listed while the server is on. */
export function customMcpUrl(status: McpServerStatus): string | null {
  return status.mcpUrls.find((url) => mcpUrlKind(status, url) === "public") ?? null;
}

/** The addresses on this host's own networks: the local URL and any LAN URLs. */
export function hostMcpUrls(status: McpServerStatus): string[] {
  return status.mcpUrls.filter((url) => {
    const kind = mcpUrlKind(status, url);
    return kind === "local" || kind === "network";
  });
}

/** Whether Bearer tokens or OAuth is on. A tunnel needs one of them. */
export function isAuthenticated(status: McpServerStatus): boolean {
  return status.auth.bearerTokens || status.auth.oauth === true;
}

/**
 * What the tunnel row shows. A saved tunnel is either waiting for the server, on its way up,
 * reachable, or failed. It never reads as stopped while the server is on: the server reopens a
 * tunnel the host closed, so a closed tunnel without an error is still connecting.
 */
export type TunnelView =
  | { kind: "none"; requiresAuth: boolean }
  | { kind: "waiting"; providerId: string }
  | { kind: "connecting"; providerId: string; url: string | null; reconnecting: boolean }
  | { kind: "ready"; providerId: string; url: string; ephemeral: boolean }
  | { kind: "failed"; providerId: string; error: string | null };

export function tunnelView(status: McpServerStatus): TunnelView {
  const { tunnel } = status;
  if (!tunnel) {
    return { kind: "none", requiresAuth: !isAuthenticated(status) };
  }
  const { providerId } = tunnel;
  if (!status.enabled) {
    return { kind: "waiting", providerId };
  }
  // COMPAT(closedTunnelError): hosts before v0.21.6 end a dropped tunnel as "closed" with its
  // error, remove after 2027-06-16.
  if (tunnel.state === "error" || (tunnel.state === "closed" && tunnel.error)) {
    return { kind: "failed", providerId, error: tunnel.error ?? tunnel.detail };
  }
  // Matched by origin, since the tunnel URL can also be the owner's custom URL.
  const url = status.mcpUrls.find((candidate) => matchesOrigin(candidate, tunnel.url)) ?? null;
  if (tunnel.state === "ready" && url) {
    return { kind: "ready", providerId, url, ephemeral: tunnel.stability === "ephemeral" };
  }
  return { kind: "connecting", providerId, url, reconnecting: tunnel.state === "reconnecting" };
}

export type CredentialAccess =
  | { kind: "preset"; preset: McpServerPermissionPreset }
  | { kind: "custom"; permissions: string };

/** A credential's access as the preset name the owner picked, or its raw permissions. */
export function credentialAccess(credential: McpServerCredential): CredentialAccess {
  const preset = matchMcpServerPermissionPreset(credential.permissions);
  return preset
    ? { kind: "preset", preset }
    : { kind: "custom", permissions: credential.permissions.join(", ") };
}

export type DefaultAccessSelection = "none" | McpServerPermissionPreset | "custom";

export function defaultAccessSelection(
  permissions: readonly DaemonPermission[],
): DefaultAccessSelection {
  if (permissions.length === 0) return "none";
  return matchMcpServerPermissionPreset(permissions) ?? "custom";
}
