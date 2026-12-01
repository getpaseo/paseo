import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test } from "vitest";
import { z } from "zod";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { parseAgentMessage } from "../agent/agent-messages/index.js";
import { OpenCodeBridge } from "../agent/providers/opencode/bridge.js";
import { V2Harness } from "../agent/providers/opencode/test-utils/v2-harness.js";
import { OpenCodeV2AgentClient } from "../agent/providers/opencode/v2/agent.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

test.each(["autonomous reply", "subagent completed", "subagent removed"] as const)(
  "OpenCode finish notifications follow an idle child through %s",
  async (ending) => {
    const artifacts = path.resolve(".artifacts");
    await mkdir(artifacts, { recursive: true });
    const cwd = await mkdtemp(path.join(artifacts, "opencode-finish-"));
    const logger = createTestLogger();
    const bridge = new OpenCodeBridge({ paseoHome: path.join(cwd, "bridge"), logger });
    const runtime = new V2Harness();
    runtime.autoComplete = false;
    const subagent = { ...runtime.info, id: "background-subagent", parentID: runtime.info.id };
    let subagentRunning = false;
    const active = runtime.api.session.active;
    runtime.api.session.active = async () => ({
      ...(await active()),
      ...(subagentRunning ? { [subagent.id]: { type: "running" as const } } : {}),
    });
    runtime.api.session.list = async (input) => ({
      data: input?.parentID === runtime.info.id && subagentRunning ? [subagent] : [],
      cursor: {},
    });
    runtime.api.session.get = async ({ sessionID }) =>
      sessionID === subagent.id ? subagent : runtime.info;
    runtime.api.model.list = async () => ({ location: runtime.info.location, data: [] });
    runtime.api.provider.list = async () => ({
      location: runtime.info.location,
      data: [{ id: "test", name: "Test", activation: "enabled", package: "test" }],
    });
    const received: string[] = [];
    const parentProvider = createTestAgentClient("claude", {
      onStartTurn(prompt) {
        if (typeof prompt !== "string") return;
        const message = parseAgentMessage(prompt);
        if (message.source?.kind === "agent-notification" && message.source.event === "finished")
          received.push(message.text);
      },
    });

    function finishTurn(text: string) {
      runtime.history.push({
        id: text,
        type: "assistant",
        agent: "build",
        model: { providerID: "test", id: "test" },
        time: { created: runtime.info.time.busy!, completed: runtime.info.time.busy! },
        content: [{ type: "text", text }],
        tokens: runtime.info.tokens,
        cost: 0,
      });
      runtime.finishExecution();
    }

    let daemon: Awaited<ReturnType<typeof createTestPaseoDaemon>> | undefined;
    let client: DaemonClient | undefined;
    const mcp = new Client({ name: "finish-test", version: "1" });
    try {
      await bridge.start();
      daemon = await createTestPaseoDaemon({
        logger,
        paseoHomeRoot: path.join(cwd, "daemon"),
        agentClients: {
          claude: parentProvider,
          opencode: new OpenCodeV2AgentClient({ logger, runtime: runtime.runtime, bridge }),
        },
      });
      client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
      await client.connect();
      const parent = await client.createAgent({
        provider: "claude",
        cwd,
        modeId: "bypassPermissions",
        title: "Caller",
      });
      await mcp.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${daemon.port}/mcp/agents?callerAgentId=${parent.id}`),
        ),
      );
      const created = await mcp.callTool({
        name: "create_agent",
        arguments: {
          relationship: { kind: "subagent" },
          workspace: { kind: "current" },
          provider: "opencode/test/test",
          title: "OpenCode child",
          initialPrompt: "Start a background subagent",
          notifyOnFinish: true,
        },
      });
      expect(created.isError, JSON.stringify(created.content)).not.toBe(true);
      const { agentId } = z.object({ agentId: z.string() }).parse(created.structuredContent);
      await expect.poll(() => runtime.prompts).toHaveLength(1);
      subagentRunning = true;
      runtime.push({
        id: "subagent-start",
        created: 2,
        type: "session.created",
        durable: { aggregateID: subagent.id, seq: 1, version: 1 },
        data: {
          sessionID: subagent.id,
          parentID: subagent.parentID,
          projectID: subagent.projectID,
          location: subagent.location,
          slug: subagent.id,
          version: "2.3.0",
        },
      });
      await expect
        .poll(async () => (await client!.listProviderSubagents(agentId)).subagents)
        .toEqual([expect.objectContaining({ status: "running" })]);

      finishTurn("Waiting for the subagent");
      await expect
        .poll(() => daemon!.daemon.agentManager.getAgent(agentId)?.lifecycle, { timeout: 8_000 })
        .toBe("idle");
      await expect.poll(() => received, { timeout: 8_000 }).toHaveLength(1);
      expect(received[0]).toContain("Waiting for the subagent");
      expect(received[0]).toContain("It still has background work that will wake it.");

      if (ending === "autonomous reply") {
        runtime.startExecution();
        await expect
          .poll(() => daemon!.daemon.agentManager.getAgent(agentId)?.lifecycle)
          .toBe("running");
      }
      subagentRunning = false;
      const settled = {
        id: "subagent-settled",
        created: 3,
        durable: { aggregateID: subagent.id, seq: 2, version: 1 as const },
        data: { sessionID: subagent.id },
      };
      runtime.push(
        ending === "subagent removed"
          ? { ...settled, type: "session.deleted" }
          : { ...settled, type: "session.execution.succeeded" },
      );
      if (ending === "autonomous reply") {
        await expect
          .poll(async () => (await client!.listProviderSubagents(agentId)).subagents)
          .toEqual([expect.objectContaining({ status: "completed" })]);
        finishTurn("Final subagent result");
      }

      await expect.poll(() => received, { timeout: 8_000 }).toHaveLength(2);
      expect(received[1]).toContain(
        ending === "autonomous reply" ? "Final subagent result" : "Waiting for the subagent",
      );
      expect(received[1]).not.toContain("It still has background work");
      expect(runtime.prompts).toHaveLength(1);
    } finally {
      await mcp.close();
      await client?.close();
      await daemon?.close();
      await bridge.close();
      await rm(cwd, { force: true, recursive: true });
    }
  },
  30_000,
);
