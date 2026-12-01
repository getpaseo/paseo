import type {
  ExternalMcpApproval,
  ExternalMcpCredential,
  ExternalMcpStatus,
} from "@getpaseo/protocol/messages";

const LISTENER_URL = "http://127.0.0.1:6770/mcp";

export function fakeStatus(overrides: Partial<ExternalMcpStatus> = {}): ExternalMcpStatus {
  return {
    enabled: true,
    toolsEnabled: true,
    listener: { host: "127.0.0.1", port: 6770, state: "listening", url: LISTENER_URL, error: null },
    tunnel: null,
    publicUrl: null,
    mcpUrls: [LISTENER_URL],
    ...overrides,
  };
}

export function fakeTunnelStatus(
  url: string,
  stability: "ephemeral" | "stable",
): ExternalMcpStatus {
  return fakeStatus({
    tunnel: { providerId: "fake", state: "ready", url, stability, detail: null, error: null },
    mcpUrls: [`${url}/mcp`, LISTENER_URL],
  });
}

export function fakeApproval(id: string): ExternalMcpApproval {
  return {
    id,
    clientName: `App ${id}`,
    redirectHost: "app.example",
    verificationCode: "123-456",
    createdAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2026-01-01T00:03:00.000Z",
  };
}

export function fakeCredential(
  overrides: Partial<ExternalMcpCredential> = {},
): ExternalMcpCredential {
  return {
    id: "cred-1",
    label: "Claude",
    authKind: "oauth",
    permissions: ["daemon.read", "workspace.read"],
    createdAt: "2026-01-01T00:00:00.000Z",
    lastUsedAt: null,
    expiresAt: null,
    redirectHost: "claude.ai",
    ...overrides,
  };
}
