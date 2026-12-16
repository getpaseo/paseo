import type {
  McpServerApproval,
  McpServerCredential,
  McpServerStatus,
} from "@getpaseo/protocol/messages";

export function fakeStatus(overrides: Partial<McpServerStatus> = {}): McpServerStatus {
  return {
    enabled: true,
    tunnel: null,
    publicUrl: null,
    mcpUrls: ["http://127.0.0.1:6767/mcp"],
    auth: { bearerTokens: true, oauth: false, defaultPermissions: [] },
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
    mcpUrls: [`${url}/mcp`, "http://127.0.0.1:6767/mcp"],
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
    authKind: "token",
    redirectHost: null,
    ...overrides,
  };
}

export function fakeApproval(id = "approval-1", overrides: Partial<McpServerApproval> = {}) {
  const approval: McpServerApproval = {
    id,
    clientName: "Claude",
    redirectHost: "claude.ai",
    verificationCode: "123-456",
    createdAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2026-01-01T00:03:00.000Z",
    ...overrides,
  };
  return approval;
}
