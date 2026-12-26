import type {
  AgentClient,
  ImportableProviderSession,
  ImportedProviderSession,
  ImportProviderSessionContext,
  ImportProviderSessionInput,
} from "../../agent/agent-sdk-types.js";
import { createTestAgentClient } from "../../test-utils/fake-agent-client.js";

/** A test provider that also lists the given sessions as persisted and imports them. */
export function createImportableAgentClient(
  provider: string,
  sessions: ReadonlyArray<{ providerHandleId: string; cwd: string }>,
): AgentClient {
  const client = createTestAgentClient(provider, {
    capabilities: { supportsSessionListing: true },
  });
  return Object.assign(client, {
    async listImportableSessions(): Promise<ImportableProviderSession[]> {
      return sessions.map(({ providerHandleId, cwd }) => ({
        providerHandleId,
        cwd,
        title: providerHandleId,
        firstPromptPreview: null,
        lastPromptPreview: null,
        lastActivityAt: new Date("2026-05-16T00:00:00.000Z"),
      }));
    },
    async importSession(
      { providerHandleId, cwd }: ImportProviderSessionInput,
      { config, launchContext }: ImportProviderSessionContext,
    ): Promise<ImportedProviderSession> {
      const persistence = { provider, sessionId: providerHandleId };
      const session = await client.resumeSession(persistence, { ...config, cwd }, launchContext);
      return { session, config, persistence, timeline: [] };
    },
  });
}
