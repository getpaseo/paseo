import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { ownerRequest } from "../test-utils/owner-request.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

test("list_models uses the caller's workspace and keeps top-level discovery global", async () => {
  const agentClients = createTestAgentClients();
  const provider = agentClients.opencode!;
  const fetchCatalog = provider.fetchCatalog.bind(provider);
  provider.fetchCatalog = async (options) => {
    const catalog = await fetchCatalog(options);
    const id =
      options.scope === "workspace" ? `model-for-${path.basename(options.cwd)}` : "global-model";
    return { ...catalog, models: [{ provider: "opencode", id, label: id, isDefault: true }] };
  };
  const daemon = await createTestPaseoDaemon({ agentClients });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  async function listModels(callerAgentId?: string) {
    const url = new URL(`http://127.0.0.1:${daemon.port}/_internal/mcp/agents`);
    if (callerAgentId) url.searchParams.set("callerAgentId", callerAgentId);
    const mcp = new Client({ name: "list-models-test", version: "0.0.0" });
    try {
      await mcp.connect(
        new StreamableHTTPClientTransport(url, {
          requestInit: ownerRequest(daemon.ownerEndpoint!),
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
    const cwdA = mkdtempSync(path.join(tmpdir(), "list-models-a-"));
    const cwdB = mkdtempSync(path.join(tmpdir(), "list-models-b-"));
    const agentA = await client.createAgent({
      provider: "claude",
      cwd: cwdA,
      modeId: "bypassPermissions",
    });
    const agentB = await client.createAgent({
      provider: "claude",
      cwd: cwdB,
      modeId: "bypassPermissions",
    });
    expect(await listModels(agentA.id)).toMatchObject({
      models: [{ id: `model-for-${path.basename(cwdA)}` }],
    });
    expect(await listModels(agentB.id)).toMatchObject({
      models: [{ id: `model-for-${path.basename(cwdB)}` }],
    });
    expect(await listModels()).toMatchObject({ models: [{ id: "global-model" }] });
  } finally {
    await client.close();
    await daemon.close();
  }
});
