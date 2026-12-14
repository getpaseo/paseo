import {
  matchMcpServerPermissionPreset,
  type DaemonPermission,
  type McpServerCredential,
  type McpServerPermissionPreset,
  type McpServerStatus,
} from "@getpaseo/protocol/messages";

export type McpUrlKind = "public" | "tunnel" | "network" | "local";

/** Which of the owner's addresses an MCP URL is, for its label in settings. */
export function mcpUrlKind(status: McpServerStatus, url: string): McpUrlKind {
  const origin = new URL(url).origin;
  if (status.publicUrl && origin === new URL(status.publicUrl).origin) return "public";
  if (status.tunnel?.url && origin === new URL(status.tunnel.url).origin) return "tunnel";
  if (url === status.listener.url) return "local";
  return "network";
}

/** A port typed by the owner, or null when it is not a usable TCP port. */
export function parsePort(text: string): number | null {
  if (!/^\d{1,5}$/u.test(text.trim())) return null;
  const port = Number(text.trim());
  return port >= 1 && port <= 65_535 ? port : null;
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
