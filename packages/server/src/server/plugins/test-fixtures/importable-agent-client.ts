import type { AgentClient } from "../../agent/agent-sdk-types.js";
import { createTestAgentClient } from "../../test-utils/fake-agent-client.js";

/** A fake provider that lists the given sessions and imports any handle it is asked for. */
export function createImportableAgentClient(
  provider: string,
  sessions: ReadonlyArray<{ providerHandleId: string; cwd: string }> = [],
): AgentClient {
  const base: AgentClient = createTestAgentClient(provider);
  return Object.assign(base, {
    capabilities: { ...base.capabilities, supportsSessionListing: true },
    listImportableSessions: async () =>
      sessions.map((session) => ({
        ...session,
        title: session.providerHandleId,
        firstPromptPreview: null,
        lastPromptPreview: null,
        lastActivityAt: new Date("2026-01-01T00:00:00.000Z"),
      })),
    importSession: async (
      input: { providerHandleId: string },
      context: Parameters<NonNullable<AgentClient["importSession"]>>[1],
    ) => ({
      session: await base.createSession(context.config, context.launchContext),
      config: context.storedConfig,
      persistence: { provider, sessionId: input.providerHandleId },
      timeline: [],
    }),
  });
}
