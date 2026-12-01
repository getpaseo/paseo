import {
  matchExternalMcpPermissionPreset,
  type ExternalMcpCredential,
  type ExternalMcpStatus,
} from "@getpaseo/protocol/messages";

export type McpUrlKind = "public" | "tunnel" | "network" | "local";

/** Which of the owner's addresses an MCP URL is, for its label in settings. */
export function mcpUrlKind(status: ExternalMcpStatus, url: string): McpUrlKind {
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
  | { kind: "preset"; preset: "read" | "orchestrate" | "full" }
  | { kind: "custom"; permissions: string };

/** A credential's access as the preset name the owner picked, or its raw permissions. */
export function credentialAccess(credential: ExternalMcpCredential): CredentialAccess {
  const preset = matchExternalMcpPermissionPreset(credential.permissions);
  return preset
    ? { kind: "preset", preset }
    : { kind: "custom", permissions: credential.permissions.join(", ") };
}
