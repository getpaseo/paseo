import { existsSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { beforeAll, beforeEach, expect, test } from "vitest";
import pino from "pino";

import { createPaseoDaemon } from "../bootstrap.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { PiRpcAgentClient } from "../agent/providers/pi/agent.js";
import {
  canRunRealProvider,
  getRealProviderRuntimeSettings,
  getRealProviderConfig,
} from "./real-provider-test-config.js";

process.env.PASEO_SUPERVISED = "0";

let canRun = false;
beforeAll(async () => {
  canRun = await canRunRealProvider("pi");
});
beforeEach((context) => {
  if (!canRun) context.skip();
});

async function getAvailablePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

test("real Pi agent calls a Paseo tool when Pi has no codemode extension", async () => {
  const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-pi-tools-home-"));
  const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-pi-tools-cwd-"));
  // Pi without its codemode extension: declared tools are the only way to reach an MCP tool.
  const piAgentDir = await mkdtemp(path.join(os.tmpdir(), "paseo-pi-tools-agent-"));
  // Without a stored login, Pi falls back to credentials from the environment.
  const storedAuthPath = path.join(homedir(), ".pi", "agent", "auth.json");
  if (existsSync(storedAuthPath)) {
    await copyFile(storedAuthPath, path.join(piAgentDir, "auth.json"));
  }
  await writeFile(
    path.join(piAgentDir, "settings.json"),
    JSON.stringify({ extensions: ["-builtin:codemode"] }),
  );
  const port = await getAvailablePort();
  const logger = pino({ level: "silent" });
  const daemon = await createPaseoDaemon(
    {
      listen: `127.0.0.1:${port}`,
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: true,
      mcpInjectIntoAgents: true,
      mcpDebug: false,
      agentClients: {
        pi: new PiRpcAgentClient({
          logger,
          runtimeSettings: {
            env: {
              ...getRealProviderRuntimeSettings("pi").env,
              PI_CODING_AGENT_DIR: piAgentDir,
            },
          },
        }),
      },
      agentStoragePath: path.join(paseoHome, "agents"),
    },
    logger,
  );
  await daemon.start();
  const client = new DaemonClient({ url: `ws://127.0.0.1:${port}/ws` });
  try {
    await client.connect();
    const agent = await daemon.agentManager.createAgent(
      { ...getRealProviderConfig("pi"), cwd: agentCwd },
      undefined,
      { workspaceId: undefined },
    );
    await daemon.agentManager.runAgent(
      agent.id,
      "Call the list_agents tool directly as a tool call. Do not write a codemode script. If you have no tool named list_agents, reply NOTOOL.",
    );
    const timeline = await client.fetchAgentTimeline(agent.id, {
      direction: "tail",
      limit: 0,
      projection: "canonical",
    });
    const toolCalls = timeline.entries
      .map((entry) => entry.item)
      .filter((item) => item.type === "tool_call");
    expect(toolCalls.map((c) => c.name)).toContain("mcp__paseo__list_agents");
  } finally {
    await client.close().catch(() => undefined);
    await daemon.stop();
    await rm(paseoHome, { recursive: true, force: true });
    await rm(agentCwd, { recursive: true, force: true });
    await rm(piAgentDir, { recursive: true, force: true });
  }
}, 240_000);
