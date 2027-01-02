import type { ManagedAgent } from "../agent-manager.js";
import type {
  AgentPermissionRequest,
  AgentSession,
  AgentSessionConfig,
} from "../agent-sdk-types.js";

type ManagedAgentOverrides = Omit<
  Partial<ManagedAgent>,
  "config" | "pendingPermissions" | "session" | "activeForegroundTurnId"
> & {
  config?: Partial<AgentSessionConfig>;
  pendingPermissions?: Map<string, AgentPermissionRequest>;
  session?: AgentSession | null;
  activeForegroundTurnId?: string | null;
};

export function buildDefaultCapabilities() {
  return {
    supportsStreaming: true,
    supportsSessionPersistence: true,
    supportsDynamicModes: true,
    supportsMcpServers: true,
    supportsReasoningStream: true,
    supportsToolInvocations: true,
  };
}

/**
 * A `ManagedAgent` as the agent manager would hand it to storage. Every override applies unless the
 * lifecycle rules it out, such as a session on a closed agent.
 */
export function createManagedAgent(overrides: ManagedAgentOverrides = {}): ManagedAgent {
  const now = overrides.updatedAt ?? new Date("2025-01-01T00:00:00.000Z");
  const provider = overrides.provider ?? "claude";
  const cwd = overrides.cwd ?? "/tmp/project";
  const config: AgentSessionConfig = {
    provider,
    cwd,
    modeId: "plan",
    model: "gpt-5.1",
    ...overrides.config,
  };
  const agent = {
    id: "agent-test",
    capabilities: buildDefaultCapabilities(),
    createdAt: now,
    updatedAt: now,
    availableModes: [],
    currentModeId: config.modeId ?? null,
    pendingPermissions: new Map<string, AgentPermissionRequest>(),
    pendingPermissionTurnIds: new Map<string, string>(),
    bufferedPermissionResolutions: new Map(),
    inFlightPermissionResponses: new Set<string>(),
    policyAnsweredPermissions: new Set<string>(),
    pendingTurnClaim: null,
    activeTurnId: null,
    activeTurnStartedAt: null,
    turnCallers: new Map(),
    permissionCallers: new Map(),
    foregroundTurnWaiters: new Set<never>(),
    finalizedForegroundTurnIds: new Set<string>(),
    unsubscribeSession: null,
    attention: { requiresAttention: false as const },
    runtimeInfo: {
      provider,
      sessionId: "session-123",
      model: config.model ?? null,
      modeId: config.modeId ?? null,
    },
    persistence: null,
    lastUserMessageAt: now,
    labels: {},
    metadata: {},
    ...overrides,
    provider,
    cwd,
    config,
  };
  const session = overrides.session ?? ({} as AgentSession);
  switch (overrides.lifecycle) {
    case "closed":
      return { ...agent, lifecycle: "closed", session: null, activeForegroundTurnId: null };
    case "running": {
      // A default rather than `??`: a running agent can have no foreground turn.
      const { activeForegroundTurnId = "test-turn-id" } = overrides;
      return { ...agent, lifecycle: "running", session, activeForegroundTurnId };
    }
    case "error": {
      const lastError = overrides.lastError ?? "Test agent error";
      return { ...agent, lifecycle: "error", session, activeForegroundTurnId: null, lastError };
    }
    default: {
      const lifecycle = overrides.lifecycle ?? "idle";
      return { ...agent, lifecycle, session, activeForegroundTurnId: null };
    }
  }
}
