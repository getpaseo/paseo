import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, test } from "vitest";
import { readLocalCredential } from "../local-credential.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

test("list_models uses the caller's workspace and keeps top-level discovery global", async () => {
  const agentClients = createTestAgentClients();
  const provider = agentClients.opencode!;
  const fetchCatalog = provider.fetchCatalog.bind(provider);
  provider.fetchCatalog = async (options) => {
    const catalog = await fetchCatalog(options);
    const id = options.scope === "workspace" ? "project-model" : "global-model";
    return { ...catalog, models: [{ provider: "opencode", id, label: id, isDefault: true }] };
  };
  const daemon = await createTestPaseoDaemon({ agentClients });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  async function listModels(callerAgentId?: string) {
    const url = new URL(`http://127.0.0.1:${daemon.port}/mcp/agents`);
    if (callerAgentId) url.searchParams.set("callerAgentId", callerAgentId);
    const mcp = new Client({ name: "list-models-test", version: "0.0.0" });
    try {
      await mcp.connect(
        new StreamableHTTPClientTransport(url, {
          requestInit: {
            headers: { Authorization: `Bearer ${readLocalCredential(daemon.paseoHome)}` },
          },
        }),
      );
      const response = await mcp.callTool({
        name: "list_models",
        arguments: { provider: "opencode" },
      });
      return response.structuredContent;
    } finally {
      await mcp.close();
    }
  }
  try {
    await client.connect();
    const agent = await client.createAgent({
      provider: "claude",
      cwd: daemon.paseoHome,
      modeId: "bypassPermissions",
    });
    expect(await listModels()).toMatchObject({ models: [{ id: "global-model" }] });
    expect(await listModels(agent.id)).toMatchObject({ models: [{ id: "project-model" }] });
  } finally {
    await client.close();
    await daemon.close();
  }
});
