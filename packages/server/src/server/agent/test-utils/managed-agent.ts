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
  runtimeInfo?: ManagedAgent["runtimeInfo"];
  attention?: ManagedAgent["attention"];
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

/** A `ManagedAgent` as the agent manager would hand it to storage. Every override applies. */
export function createManagedAgent(overrides: ManagedAgentOverrides = {}): ManagedAgent {
  const now = overrides.updatedAt ?? new Date("2025-01-01T00:00:00.000Z");
  const provider = overrides.provider ?? "claude";
  const cwd = overrides.cwd ?? "/tmp/project";
  const lifecycle = overrides.lifecycle ?? "idle";
  const config: AgentSessionConfig = {
    provider,
    cwd,
    modeId: "plan",
    model: "gpt-5.1",
    ...overrides.config,
  };
  const session = lifecycle === "closed" ? null : (overrides.session ?? ({} as AgentSession));
  const activeForegroundTurnId =
    overrides.activeForegroundTurnId ?? (lifecycle === "running" ? "test-turn-id" : null);
  return {
    id: "agent-test",
    capabilities: buildDefaultCapabilities(),
    createdAt: now,
    updatedAt: now,
    availableModes: [],
    currentModeId: config.modeId ?? null,
    pendingPermissions: new Map<string, AgentPermissionRequest>(),
    foregroundTurnWaiters: new Set(),
    unsubscribeSession: null,
    timeline: [],
    attention: { requiresAttention: false },
    runtimeInfo: {
      provider,
      sessionId: "session-123",
      model: config.model ?? null,
      modeId: config.modeId ?? null,
    },
    persistence: null,
    lastUserMessageAt: now,
    ...overrides,
    provider,
    cwd,
    lifecycle,
    config,
    session,
    activeForegroundTurnId,
  } as ManagedAgent;
}
