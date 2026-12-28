import { expect } from "@playwright/test";
import { getE2EDaemonPort, getE2EMcpRequestInit } from "./daemon-port";
import { seedMockAgentWorkspace, type MockAgentWorkspace } from "./mock-agent";
import { seedWorkspace, type SeededWorkspace } from "./seed-client";
import { getServerId } from "./server-id";

const HOLD_WORKER_MS = 120_000;

export interface AwaitedWorker {
  agentId: string;
  workspaceId: string;
  /** Ends the worker's turn, which is how it reports back to the lead. */
  finish(): Promise<void>;
}

export interface LeadAwaitingWorkers {
  lead: MockAgentWorkspace;
  workers: AwaitedWorker[];
  cleanup(): Promise<void>;
}

/**
 * A lead agent with no turn running that started `workerCount` agents, each in a workspace of its
 * own, and asked to hear back from every one. It goes through the agent MCP endpoint as the lead,
 * the way a real lead starts workers, so the finish subscriptions are the real ones.
 */
export async function seedLeadAwaitingWorkers(workerCount: number): Promise<LeadAwaitingWorkers> {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } =
    await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const { z } = await import("zod");
  const lead = await seedMockAgentWorkspace({
    repoPrefix: "waiting-lead-",
    title: "Lead",
    initialPrompt: "Finish this turn.",
  });
  const workspaces: SeededWorkspace[] = [];
  const mcp = new Client({ name: "waiting-lead", version: "1" });
  const cleanup = async () => {
    await mcp.close().catch(() => undefined);
    await Promise.allSettled(workspaces.map((workspace) => workspace.cleanup()));
    await lead.cleanup();
  };
  try {
    await lead.client.waitForFinish(lead.agentId, 20_000);
    await lead.client.clearWorkspaceAttention(lead.workspaceId);
    await mcp.connect(
      new StreamableHTTPClientTransport(
        new URL(
          `http://127.0.0.1:${getE2EDaemonPort()}/_internal/mcp/agents?callerAgentId=${lead.agentId}`,
        ),
        { requestInit: getE2EMcpRequestInit() },
      ),
    );
    const workers: AwaitedWorker[] = [];
    for (let index = 1; index <= workerCount; index += 1) {
      const workspace = await seedWorkspace({ repoPrefix: `waiting-worker-${index}-` });
      workspaces.push(workspace);
      const response = await mcp.callTool({
        name: "create_agent",
        arguments: {
          serverId: getServerId(),
          workspaceId: workspace.workspaceId,
          title: `Worker ${index}`,
          provider: "mock/e2e-fast-stream",
          settings: { modeId: "load-test" },
          initialPrompt: `Please hold a running shell tool call for ${HOLD_WORKER_MS}ms.`,
          subscribe: true,
        },
      });
      expect(response, `create worker ${index}`).not.toMatchObject({ isError: true });
      const agentId = z.object({ agentId: z.string() }).parse(response.structuredContent).agentId;
      workers.push({
        agentId,
        workspaceId: workspace.workspaceId,
        finish: () => workspace.client.cancelAgent(agentId),
      });
    }
    return { lead, workers, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
