import type { McpServerCredential, McpServerStatus } from "@getpaseo/protocol/messages";

export function fakeStatus(overrides: Partial<McpServerStatus> = {}): McpServerStatus {
  return {
    enabled: true,
    listener: {
      host: "127.0.0.1",
      port: 6770,
      state: "listening",
      url: "http://127.0.0.1:6770/mcp",
      error: null,
    },
    tunnel: null,
    publicUrl: null,
    mcpUrls: ["http://127.0.0.1:6770/mcp"],
    auth: { bearerTokens: true, defaultPermissions: [] },
    ...overrides,
  };
}

export function fakeTunnelStatus(
  url: string,
  stability: "stable" | "ephemeral" = "stable",
): McpServerStatus {
  return fakeStatus({
    tunnel: {
      providerId: "cloudflared",
      state: "ready",
      url,
      stability,
      detail: null,
      error: null,
    },
    mcpUrls: [`${url}/mcp`, "http://127.0.0.1:6770/mcp"],
  });
}

export function fakeCredential(overrides: Partial<McpServerCredential> = {}): McpServerCredential {
  return {
    id: "cred-1",
    label: "Claude Code",
    permissions: ["daemon.read", "workspace.read"],
    createdAt: "2026-01-01T00:00:00.000Z",
    lastUsedAt: null,
    expiresAt: null,
    ...overrides,
  };
}
