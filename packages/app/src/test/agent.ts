import type { Agent } from "@/stores/session-store";
import { TURN_LIVENESS_IDLE } from "@/timeline/turn-liveness";

export interface TestIdleAgentInput {
  serverId: string;
  id: string;
  workspaceId: string;
  title: string;
  cwd?: string;
  model?: string | null;
  runtimeInfo?: Agent["runtimeInfo"];
}

export function createTestIdleAgent(input: TestIdleAgentInput): Agent {
  const now = new Date();
  return {
    serverId: input.serverId,
    id: input.id,
    provider: "claude",
    status: "idle",
    cwd: input.cwd ?? "/repo/paseo",
    workspaceId: input.workspaceId,
    title: input.title,
    model: input.model ?? null,
    ...(input.runtimeInfo ? { runtimeInfo: input.runtimeInfo } : {}),
    turn: TURN_LIVENESS_IDLE,
    createdAt: now,
    updatedAt: now,
    lastUserMessageAt: null,
    lastActivityAt: now,
    persistence: null,
    parentAgentId: null,
    labels: {},
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: true,
    },
    currentModeId: "default",
    availableModes: [],
    pendingPermissions: [],
  };
}
