import type { AgentCapabilityFlags, AgentSession, AgentStreamEvent } from "../agent-sdk-types.js";

/** A session that is open and does nothing: every question has the answer of a session with no history. */
export function createIdleAgentSession(options: {
  provider: string;
  capabilities: AgentCapabilityFlags;
}): AgentSession {
  return {
    provider: options.provider,
    id: null,
    capabilities: options.capabilities,
    async run() {
      return { sessionId: "idle", finalText: "", timeline: [] };
    },
    async startTurn() {
      return { turnId: "idle" };
    },
    subscribe() {
      return () => {};
    },
    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield* [];
    },
    async getRuntimeInfo() {
      return { provider: options.provider, sessionId: null };
    },
    async getAvailableModes() {
      return [];
    },
    async getCurrentMode() {
      return null;
    },
    async setMode() {},
    getPendingPermissions() {
      return [];
    },
    async respondToPermission() {},
    describePersistence() {
      return null;
    },
    async interrupt() {},
    async close() {},
  };
}
