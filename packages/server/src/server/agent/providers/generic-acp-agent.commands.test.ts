import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, test } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";
import { AgentManager } from "../agent-manager.js";
import { buildProviderRegistry } from "../provider-registry.js";
import { GenericACPAgentClient } from "./generic-acp-agent.js";

describe("GenericACPAgentClient slash commands", () => {
  test("Cursor Auto lists advertised commands without saving a model switch", async () => {
    await withFakeACPAgent("commands-after-session-new", async (command, cwd) => {
      const logger = createTestLogger();
      const cursor = buildProviderRegistry(logger, {
        providerOverrides: { cursor: { extends: "acp", label: "Cursor", command } },
      }).cursor.createClient(logger);
      const manager = new AgentManager({ clients: { cursor }, logger });
      try {
        const commands = await manager.listDraftCommands({
          provider: "cursor",
          cwd,
          model: "default",
          providerOptions: { clientCapabilities: { terminal: false } },
          mcpServers: { local: { type: "stdio", command: "node", args: ["mcp.js"] } },
        });
        expect(commands).toMatchObject([{ name: "review" }, { name: "status" }]);
        expect(JSON.parse(await readFile(path.join(cwd, "settings.json"), "utf8"))).toMatchObject({
          terminal: false,
          mcpServers: [{ name: "local", command: "node", args: ["mcp.js"] }],
        });
        expect(await readdir(cwd)).not.toContain("model-switch");
      } finally {
        await manager.flushForShutdown();
      }
    });
  });

  test("preserves argument hints in commands advertised right after session/new", async () => {
    await withFakeACPAgent("commands-after-session-new", async (command, cwd) => {
      const client = new GenericACPAgentClient({
        logger: createTestLogger(),
        command,
        initialCommandsWaitTimeoutMs: 1_500,
      });
      const session = await client.createSession({ provider: "acp", cwd });
      try {
        const commands = [
          {
            name: "review",
            description: "Review the diff",
            argumentHint: "query",
            kind: "command",
          },
          { name: "status", description: "Show status", argumentHint: "", kind: "command" },
        ];
        await expect(session.listCommands?.()).resolves.toEqual(commands);
        await expect(session.listCommands?.()).resolves.toEqual(commands);
      } finally {
        await session.close();
      }
    });
  });

  test("answers with no commands for an agent that never advertises any", async () => {
    await withFakeACPAgent("silent", async (command, cwd) => {
      const client = new GenericACPAgentClient({
        logger: createTestLogger(),
        command,
        initialCommandsWaitTimeoutMs: 50,
      });
      const session = await client.createSession({ provider: "acp", cwd });
      try {
        await expect(session.listCommands?.()).resolves.toEqual([]);
      } finally {
        await session.close();
      }
    });
  });
});

async function withFakeACPAgent(
  mode: "commands-after-session-new" | "silent",
  run: (command: [string, ...string[]], cwd: string) => Promise<void>,
): Promise<void> {
  const testDir = await mkdtemp(path.join(tmpdir(), "paseo-acp-commands-"));
  try {
    const scriptPath = path.join(testDir, "fake-acp-agent.cjs");
    await writeFile(scriptPath, fakeACPAgentScript, "utf8");
    await run([process.execPath, scriptPath, mode], testDir);
  } finally {
    await rm(testDir, { recursive: true, force: true });
  }
}

const fakeACPAgentScript = `
const readline = require("node:readline");

const mode = process.argv[2];
let terminal;
const rl = readline.createInterface({ input: process.stdin });

function write(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
}

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    terminal = message.params.clientCapabilities.terminal;
    write({
      id: message.id,
      result: {
        protocolVersion: message.params?.protocolVersion ?? 1,
        agentCapabilities: { sessionCapabilities: { close: {} } },
      },
    });
    return;
  }

  if (message.method === "session/new") {
    require("node:fs").writeFileSync(require("node:path").join(__dirname, "settings.json"),
      JSON.stringify({ terminal, mcpServers: message.params.mcpServers }));
    if (mode === "commands-after-session-new") {
      process.stdout.write(
        [
          { id: message.id, result: { sessionId: "session-1", models: { currentModelId: "named", availableModels: [{ modelId: "named", name: "Named" }, { modelId: "default", name: "Auto" }] } } },
          {
            method: "session/update",
            params: {
              sessionId: "session-1",
              update: {
                sessionUpdate: "available_commands_update",
                availableCommands: [
                  { name: "review", description: "Review the diff", input: { hint: "query" } },
                  { name: "status", description: "Show status" },
                ],
              },
            },
          },
        ]
          .map((entry) => JSON.stringify({ jsonrpc: "2.0", ...entry }) + "\\n")
          .join(""),
      );
    } else {
      write({ id: message.id, result: { sessionId: "session-1" } });
    }
    return;
  }

  if (message.method === "session/set_model" || message.method === "session/set_config_option") {
    require("node:fs").writeFileSync(require("node:path").join(__dirname, "model-switch"), message.method);
  }
  if (message.id !== undefined) {
    write({ id: message.id, result: {} });
  }
});
`;
