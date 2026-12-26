import { expect, test } from "vitest";
import type { AgentSlashCommand } from "./agent/agent-sdk-types.js";
import { createTestAgentClients } from "./test-utils/fake-agent-client.js";
import { createTestPaseoDaemon, DaemonClient } from "./test-utils/index.js";

// What V8 throws when a reply outgrows its maximum string length, without allocating 512 MB.
const unserializableCommand: AgentSlashCommand & { toJSON(): never } = {
  name: "oversized",
  description: "",
  argumentHint: "",
  toJSON() {
    throw new RangeError("Invalid string length");
  },
};

test("answers a request whose response cannot be serialized with a structured rpc_error", async () => {
  const agentClients = createTestAgentClients();
  agentClients.codex.listCommands = async () => [unserializableCommand];
  const daemon = await createTestPaseoDaemon({ agentClients });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });

  try {
    await client.connect();

    await expect(
      client.listCommands({
        agentId: "draft",
        draftConfig: { provider: "codex", cwd: daemon.workDir, model: "test-model" },
      }),
    ).rejects.toMatchObject({
      name: "DaemonRpcError",
      code: "response_serialization_failed",
      userMessage: "Response could not be serialized: Invalid string length",
    });
  } finally {
    await client.close();
    await daemon.close();
  }
});
