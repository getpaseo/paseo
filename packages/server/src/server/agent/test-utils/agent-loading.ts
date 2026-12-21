/** Test stand-in for `AgentManager.ensureAgentInitialized` backed by a live-agent lookup. */
export function createTestEnsureAgentInitialized<T>(
  getAgent: (agentId: string) => T | null | undefined,
): (agentId: string, initialize: () => Promise<T>) => Promise<T> {
  return async (agentId, initialize) => getAgent(agentId) ?? initialize();
}
