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
