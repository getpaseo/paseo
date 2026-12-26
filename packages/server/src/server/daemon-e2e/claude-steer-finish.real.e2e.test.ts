import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import pino from "pino";
import { expect, test, vi } from "vitest";
import { z } from "zod";

import { parseAgentMessage } from "../agent/agent-messages/index.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { ownerRequest } from "../test-utils/owner-request.js";
import { canRunRealProvider, createRealProviderClients } from "./real-provider-test-config.js";

const CallToolResultSchema = z.object({
  structuredContent: z.object({ agentId: z.string() }),
});

async function callAgentTool(
  port: number,
  ownerEndpoint: string,
  callerAgentId: string,
  name: string,
  args: Record<string, unknown>,
) {
  const url = new URL(`http://127.0.0.1:${port}/_internal/mcp/agents`);
  url.searchParams.set("callerAgentId", callerAgentId);
  const requestInit = ownerRequest(ownerEndpoint);
  const mcp = new Client({ name: "claude-steer-finish-test", version: "1.0.0" });
  try {
    await mcp.connect(
      new StreamableHTTPClientTransport(url, {
        requestInit,
      }),
    );
    return await mcp.callTool({ name, arguments: args });
  } finally {
    await mcp.close();
  }
}

test("notifies the parent after a Claude steer runs in its own turn", async ({ skip }) => {
  if (!(await canRunRealProvider("claude"))) return skip();
  const logger = pino({ level: "silent" });
  const cwd = mkdtempSync(path.join(tmpdir(), "daemon-real-claude-steer-finish-"));
  // Send the steer after Claude has written its first reply and entered the Stop hook.
  // Keep the first turn open until MCP accepts the steer.
  mkdirSync(path.join(cwd, ".claude"));
  writeFileSync(
    path.join(cwd, ".claude/settings.json"),
    JSON.stringify({
      hooks: {
        Stop: [
          {
            hooks: [
              {
                type: "command",
                command: "touch .stop-started && while [ ! -f .stop-release ]; do sleep 0.1; done",
                timeout: 45,
              },
            ],
          },
        ],
      },
    }),
  );
  const hookReleasePath = path.join(cwd, ".stop-release");
  const callerPrompts: string[] = [];
  const daemon = await createTestPaseoDaemon({
    agentClients: {
      ...createTestAgentClients({
        onStartTurn(prompt, config) {
          if (config.title === "Finish caller" && typeof prompt === "string")
            callerPrompts.push(prompt);
        },
      }),
      ...createRealProviderClients(["claude"], logger),
    },
    logger,
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  const token = `FINAL_${Date.now().toString(36)}`;

  try {
    await client.connect();
    const caller = await client.createAgent({
      provider: "codex",
      cwd,
      title: "Finish caller",
      modeId: "full-access",
    });
    const created = await callAgentTool(
      daemon.port,
      daemon.ownerEndpoint!,
      caller.id,
      "create_agent",
      {
        relationship: { kind: "subagent" },
        workspace: { kind: "current" },
        provider: "claude/haiku",
        title: "Claude child",
        settings: { modeId: "bypassPermissions" },
        initialPrompt: "Reply with exactly FIRST_DONE. Use no tools.",
      },
    );
    const childId = CallToolResultSchema.parse(created).structuredContent.agentId;
    await vi.waitFor(
      () => {
        expect(existsSync(path.join(cwd, ".stop-started"))).toBe(true);
        expect(daemon.daemon.agentManager.getAgent(childId)?.lifecycle).toBe("running");
      },
      { timeout: 45_000, interval: 50 },
    );

    const steer = await callAgentTool(
      daemon.port,
      daemon.ownerEndpoint!,
      caller.id,
      "send_agent_prompt",
      {
        agentId: childId,
        activeTurnBehavior: "steer",
        prompt: `Reply with exactly ${token}. Use no tools.`,
      },
    );
    expect(steer.isError).not.toBe(true);
    expect(steer.structuredContent).toMatchObject({ deliveryStatus: "queued" });
    writeFileSync(hookReleasePath, "");
    await vi.waitFor(
      async () => {
        const timeline = await client.fetchAgentTimeline(childId, { limit: 30 });
        const firstReply = timeline.entries.find(
          ({ item }) => item.type === "assistant_message" && item.text.includes("FIRST_DONE"),
        );
        const steerReply = timeline.entries.find(
          ({ item }) => item.type === "assistant_message" && item.text.includes(token),
        );
        expect(firstReply?.turnId).toBeTruthy();
        expect(steerReply?.turnId).toMatch(/^autonomous/);
        expect(steerReply?.turnId).not.toBe(firstReply?.turnId);
        expect(daemon.daemon.agentManager.getAgent(childId)?.lifecycle).toBe("idle");
      },
      { timeout: 50_000, interval: 250 },
    );

    await vi.waitFor(() => expect(callerPrompts).toHaveLength(2), {
      timeout: 5_000,
      interval: 100,
    });
    const [first, second] = callerPrompts.map((prompt) => parseAgentMessage(prompt)!);
    for (const notice of [first, second]) {
      expect(notice.source).toMatchObject({
        kind: "agent-notification",
        agentId: childId,
        event: "finished",
      });
    }
    expect(first.text).toContain("FIRST_DONE");
    expect(first.text).toContain("You will be notified again");
    expect(second.text).toContain(token);
    expect(second.text).not.toContain("You will be notified again");
  } finally {
    writeFileSync(hookReleasePath, "");
    await client.close();
    await daemon.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 120_000);
