import type { AgentProvider } from "../agent-sdk-types.js";
import type { AgentTimeline } from "../timeline/index.js";

/** Test stand-in for `AgentManager.ensureAgentInitialized` backed by a live-agent lookup. */
export function createTestEnsureAgentInitialized<T>(
  getAgent: (agentId: string) => T | null | undefined,
): (agentId: string, initialize: () => Promise<T>) => Promise<T> {
  return async (agentId, initialize) => getAgent(agentId) ?? initialize();
}

/** Seeds a committed provider-switch marker in the timeline to simulate a crash before storage update. */
export async function seedCommittedProviderSwitch(params: {
  timeline: AgentTimeline;
  agentId: string;
  messageId: string;
  fromProvider: AgentProvider;
  fromSessionId: string;
  toProvider: AgentProvider;
  toSessionId: string;
  toModeId?: string;
}): Promise<void> {
  const scope = { agentId: params.agentId };
  const fromPersistence = { provider: params.fromProvider, sessionId: params.fromSessionId };
  const targetPersistence = { provider: params.toProvider, sessionId: params.toSessionId };
  const context = {
    includedItems: 0,
    truncated: false,
    charCount: 0,
    budgetChars: 100_000,
  };
  await params.timeline.create(scope, { timestamp: "2026-01-01T00:00:00.000Z" });
  const intent = await params.timeline.beginProviderSwitch(scope, {
    messageId: params.messageId,
    fromProvider: params.fromProvider,
    fromPersistence,
    fromModel: null,
    toProvider: params.toProvider,
    toConfig: params.toModeId ? { modeId: params.toModeId } : {},
    targetPersistence,
    context,
  });
  await params.timeline.commitProviderSwitch(scope, intent.id, {
    markerEntry: {
      provider: params.toProvider,
      item: {
        type: "provider_switch",
        fromProvider: params.fromProvider,
        toProvider: params.toProvider,
        fromModel: null,
        toModel: null,
        fromSessionId: params.fromSessionId,
        toSessionId: params.toSessionId,
        context,
      },
    },
    targetPersistence,
  });
}
