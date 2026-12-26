import type { Agent } from "@/stores/session-store";

/** An idle, listed agent. Tests pass only the fields their case is about. */
export function makeWorkspaceTabAgent(overrides: Partial<Agent> & Pick<Agent, "id">): Agent {
  const createdAt = overrides.createdAt ?? new Date("2026-03-04T00:00:00.000Z");
  return {
    serverId: "srv",
    provider: "codex",
    status: "idle",
    turn: { phase: "idle", cancellationRequestId: null },
    createdAt,
    updatedAt: createdAt,
    lastUserMessageAt: null,
    lastActivityAt: createdAt,
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    runtimeInfo: { provider: "codex", sessionId: null },
    title: null,
    cwd: "/repo",
    model: null,
    thinkingOptionId: null,
    parentAgentId: null,
    labels: {},
    requiresAttention: false,
    attentionReason: null,
    attentionTimestamp: null,
    archivedAt: null,
    background: false,
    ...overrides,
  };
}
