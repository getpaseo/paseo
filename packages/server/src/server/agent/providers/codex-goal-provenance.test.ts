import { createTempDirSync, removeTempDirSync } from "../../../test-utils/temp-dir.js";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test, vi } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";
import { CodexAppServerAgentClient } from "./codex-app-server-agent.js";
import { AgentManager } from "../agent-manager.js";
import { prepareAgentMessage, formatAgentMessage } from "../agent-messages/index.js";

// A protocol peer exercises the public session interface without a Codex install.
test("only marks goal commands from a person as user edits", async () => {
  const root = createTempDirSync(".dev-goal-protocol-");
  const script = path.join(root, "codex.cjs");
  const capture = path.join(root, "requests.jsonl");
  writeFileSync(
    script,
    `
const fs = require("node:fs");
const readline = require("node:readline");
if (process.argv.includes("--version")) {
  console.log("codex-cli 0.162.1");
  process.exit(0);
}
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  fs.appendFileSync(process.env.CAPTURE, JSON.stringify(request) + "\\n");
  let result = {};
  if (request.method === "initialize") result = { userAgent: "codex-cli/0.162.1" };
  if (request.method === "thread/start") result = { thread: { id: "goal-thread" } };
  if (request.method === "thread/loaded/list") result = { data: ["goal-thread"] };
  process.stdout.write(JSON.stringify({ id: request.id, result }) + "\\n");
});
`,
  );
  const client = new CodexAppServerAgentClient(createTestLogger(), {
    command: { mode: "replace", argv: [process.execPath, script] },
    env: { CODEX_HOME: root, CAPTURE: capture },
  });
  const manager = new AgentManager({
    clients: { codex: client },
    logger: createTestLogger(),
  });
  let agentId: string | undefined;
  try {
    const agent = await manager.createAgent(
      {
        provider: "codex",
        cwd: root,
        model: "test-model",
        thinkingOptionId: "low",
      },
      undefined,
      { workspaceId: undefined },
    );
    agentId = agent.id;
    const commands = [
      prepareAgentMessage("/goal delegated", {
        kind: "agent-message",
        agentId: "sender",
      }).prompt,
      formatAgentMessage({
        id: "scheduled",
        source: { kind: "schedule" },
        text: "/goal scheduled",
      }),
    ];
    let count = 0;
    for (const command of [
      ...commands,
      "/goal ship feature",
      "/goal pause",
      "/goal resume",
      "/goal clear",
    ]) {
      expect(await manager.tryRunOutOfBand(agent.id, command)).toBe(true);
      count++;
      await vi.waitFor(() => expect(mutations()).toHaveLength(count), {
        timeout: 5000,
      });
    }
    function mutations() {
      return readFileSync(capture, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((request) => request.method.startsWith("thread/goal/"))
        .map(({ method, params }) => ({ method, params }));
    }
    expect(mutations()).toEqual([
      ...["delegated", "scheduled"].map((objective) => ({
        method: "thread/goal/set",
        params: { threadId: "goal-thread", objective, status: "active" },
      })),
      {
        method: "thread/goal/set",
        params: {
          threadId: "goal-thread",
          origin: "user",
          objective: "ship feature",
          status: "active",
        },
      },
      {
        method: "thread/goal/set",
        params: { threadId: "goal-thread", origin: "user", status: "paused" },
      },
      {
        method: "thread/goal/set",
        params: { threadId: "goal-thread", origin: "user", status: "active" },
      },
      {
        method: "thread/goal/clear",
        params: { threadId: "goal-thread", origin: "user" },
      },
    ]);
  } finally {
    try {
      if (agentId) await manager.closeAgent(agentId);
    } finally {
      removeTempDirSync(root);
    }
  }
});
