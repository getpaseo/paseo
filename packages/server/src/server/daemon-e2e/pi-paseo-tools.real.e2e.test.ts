import { existsSync } from "node:fs";
import net from "node:net";
import os, { homedir } from "node:os";
import path from "node:path";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { beforeAll, beforeEach, expect, test } from "vitest";
import pino from "pino";

import type { AgentProfile } from "@getpaseo/protocol/messages";
import { createPaseoDaemon } from "../bootstrap.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { PiRpcAgentClient } from "../agent/providers/pi/agent.js";
import {
  canRunRealProvider,
  getRealProviderConfig,
  getRealProviderRuntimeSettings,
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
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

interface PiInitialDeclaredTools {
  toolNames: string[];
  declaredToolsJsonBytes: number;
  systemSections: Record<string, string>;
}

async function readPiSessionData(sessionFile: string): Promise<{
  initialDeclared: PiInitialDeclaredTools;
  codemodeOutputs: string[];
}> {
  const raw = await readFile(sessionFile, "utf8");
  let initialDeclared: PiInitialDeclaredTools | null = null;
  const codemodeOutputs: string[] = [];

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const entry = JSON.parse(trimmed) as {
      type?: string;
      message?: {
        role?: string;
        toolName?: string;
        toolsAdded?: Array<{ name?: string; [key: string]: unknown }>;
        sections?: Record<string, string>;
        content?: Array<{ type?: string; text?: string }>;
      };
    };
    if (entry.type !== "message") continue;
    if (initialDeclared === null && entry.message?.role === "system") {
      const toolsAdded = entry.message.toolsAdded ?? [];
      initialDeclared = {
        toolNames: toolsAdded
          .map((tool) => tool.name)
          .filter((name): name is string => typeof name === "string"),
        declaredToolsJsonBytes: Buffer.byteLength(JSON.stringify(toolsAdded), "utf8"),
        systemSections: entry.message.sections ?? {},
      };
      continue;
    }
    if (entry.message?.role === "toolResult" && entry.message.toolName === "codemode") {
      const text = (entry.message.content ?? [])
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text ?? "")
        .join("\n");
      codemodeOutputs.push(text);
    }
  }

  if (!initialDeclared) {
    throw new Error(`No initial system message found in Pi session file: ${sessionFile}`);
  }
  return { initialDeclared, codemodeOutputs };
}

interface RealPiHarnessOptions {
  piSettings?: Record<string, unknown>;
  extraPiArgs?: string[];
  agentProfiles?: AgentProfile[];
}

async function runRealPiScenario(
  options: RealPiHarnessOptions,
  prompt: string,
): Promise<{
  initialDeclared: PiInitialDeclaredTools;
  toolCalls: Array<{
    name: string;
    status: string;
    mcp?: { server: string; tool: string };
  }>;
  codemodeOutputs: string[];
}> {
  const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-pi-tools-home-"));
  const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-pi-tools-cwd-"));
  const piAgentDir = await mkdtemp(path.join(os.tmpdir(), "paseo-pi-tools-agent-"));
  const storedAuthPath = path.join(homedir(), ".pi", "agent", "auth.json");
  if (existsSync(storedAuthPath)) {
    await copyFile(storedAuthPath, path.join(piAgentDir, "auth.json"));
  }
  const storedModelsPath = path.join(homedir(), ".pi", "agent", "models.json");
  if (existsSync(storedModelsPath)) {
    await copyFile(storedModelsPath, path.join(piAgentDir, "models.json"));
  }
  if (options.piSettings) {
    await writeFile(
      path.join(piAgentDir, "settings.json"),
      JSON.stringify(options.piSettings),
      "utf8",
    );
  }

  const port = await getAvailablePort();
  const logger = pino({ level: "silent" });
  const piBinary = process.env.PI_COMMAND ?? process.env.PI_ACP_PI_COMMAND ?? "pi";
  const baseRuntimeSettings = getRealProviderRuntimeSettings("pi");
  const daemon = await createPaseoDaemon(
    {
      listen: `127.0.0.1:${port}`,
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: true,
      mcpInjectIntoAgents: true,
      mcpDebug: false,
      ...(options.agentProfiles !== undefined ? { agentProfiles: options.agentProfiles } : {}),
      agentClients: {
        pi: new PiRpcAgentClient({
          logger,
          runtimeSettings: {
            ...baseRuntimeSettings,
            ...(options.extraPiArgs?.length
              ? { command: { mode: "replace", argv: [piBinary, ...options.extraPiArgs] } }
              : {}),
            env: {
              ...baseRuntimeSettings.env,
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
    await daemon.agentManager.runAgent(agent.id, prompt);
    const sessionFile = daemon.agentManager.getAgent(agent.id)?.persistence?.nativeHandle;
    if (!sessionFile) {
      throw new Error("Expected persisted Pi session handle");
    }
    const { initialDeclared, codemodeOutputs } = await readPiSessionData(sessionFile);
    const timeline = await client.fetchAgentTimeline(agent.id, {
      direction: "tail",
      limit: 0,
      projection: "canonical",
    });
    const toolCalls: Array<{
      name: string;
      status: string;
      mcp?: { server: string; tool: string };
    }> = [];
    for (const entry of timeline.entries) {
      if (entry.item.type !== "tool_call") continue;
      toolCalls.push(
        entry.item.mcp
          ? { name: entry.item.name, status: entry.item.status, mcp: entry.item.mcp }
          : { name: entry.item.name, status: entry.item.status },
      );
    }
    return { initialDeclared, toolCalls, codemodeOutputs };
  } finally {
    await client.close().catch(() => undefined);
    await daemon.stop();
    await rm(paseoHome, { recursive: true, force: true });
    await rm(agentCwd, { recursive: true, force: true });
    await rm(piAgentDir, { recursive: true, force: true });
  }
}

test("Scenario A: default Pi keeps Paseo tools deferred (zero initial schema bloat) and discovers list_agents via tool_search", async () => {
  const { initialDeclared, toolCalls } = await runRealPiScenario(
    {},
    "Use tool_search to find the Paseo list_agents tool, then call list_agents and reply DONE.",
  );

  expect(initialDeclared.toolNames).toContain("tool_search");
  expect(initialDeclared.toolNames).not.toContain("list_agents");
  expect(initialDeclared.toolNames).not.toContain("create_agent");
  expect(initialDeclared.toolNames.some((name) => name.startsWith("mcp__paseo__"))).toBe(false);
  expect(initialDeclared.toolNames.length).toBeLessThanOrEqual(6);
  expect(initialDeclared.declaredToolsJsonBytes).toBeLessThan(8_000);
  expect(initialDeclared.systemSections.paseo_tools).toContain("tool_search");

  expect(toolCalls.some((call) => call.name === "tool_search" && call.status === "completed")).toBe(
    true,
  );
  expect(
    toolCalls.some(
      (call) =>
        call.name === "list_agents" &&
        call.status === "completed" &&
        call.mcp?.server === "paseo" &&
        call.mcp?.tool === "list_agents",
    ),
  ).toBe(true);
}, 240_000);

test("Scenario B: Pi without codemode keeps Paseo tools deferred and discovers list_agents via tool_search", async () => {
  const { initialDeclared, toolCalls } = await runRealPiScenario(
    { piSettings: { extensions: ["-builtin:codemode"] } },
    "Use tool_search to find the Paseo list_agents tool, then call list_agents and reply DONE.",
  );

  expect(initialDeclared.toolNames).toContain("tool_search");
  expect(initialDeclared.toolNames).not.toContain("codemode");
  expect(initialDeclared.toolNames).not.toContain("list_agents");
  expect(initialDeclared.toolNames.some((name) => name.startsWith("mcp__paseo__"))).toBe(false);
  expect(initialDeclared.toolNames.length).toBeLessThanOrEqual(6);
  expect(initialDeclared.declaredToolsJsonBytes).toBeLessThan(8_000);
  expect(initialDeclared.systemSections.paseo_tools).toContain("tool_search");

  expect(toolCalls.some((call) => call.name === "tool_search" && call.status === "completed")).toBe(
    true,
  );
  expect(
    toolCalls.some(
      (call) =>
        call.name === "list_agents" &&
        call.status === "completed" &&
        call.mcp?.server === "paseo" &&
        call.mcp?.tool === "list_agents",
    ),
  ).toBe(true);
}, 240_000);

test("Scenario C: Pi with codemode active calls Paseo tools as structured objects and rejects on errors with zero initial schema bloat", async () => {
  const { initialDeclared, toolCalls, codemodeOutputs } = await runRealPiScenario(
    {
      piSettings: { extensions: ["-builtin:tool-search"] },
      agentProfiles: [
        {
          id: "prof-codemode",
          name: "Codemode Reviewer",
          provider: "pi",
          model: "openrouter/google/gemini-2.5-flash-lite",
          notes: "Seeded profile for codemode test",
        },
      ],
    },
    [
      "Use the codemode tool once to run this exact JavaScript:",
      "const res = await tools.list_profiles({});",
      "let failedError = null;",
      "try {",
      '  await tools.get_agent_status({ agentId: "missing-agent-id" });',
      "} catch (err) {",
      "  failedError = err instanceof Error ? err.message : String(err);",
      "}",
      'return "PASEO_CODEMODE_RESULT=" + JSON.stringify({',
      '  isObject: typeof res === "object" && res !== null,',
      "  isProfilesArray: Array.isArray(res?.profiles),",
      "  profileNames: (res?.profiles ?? []).map((p) => p.name),",
      "  failedError,",
      "});",
      "Reply DONE afterward.",
    ].join("\n"),
  );

  expect(initialDeclared.toolNames).toContain("codemode");
  expect(initialDeclared.toolNames).not.toContain("tool_search");
  expect(initialDeclared.toolNames).not.toContain("list_profiles");
  expect(initialDeclared.toolNames).not.toContain("list_agents");
  expect(initialDeclared.toolNames.some((name) => name.startsWith("mcp__paseo__"))).toBe(false);
  expect(initialDeclared.toolNames.length).toBeLessThanOrEqual(6);
  expect(initialDeclared.declaredToolsJsonBytes).toBeLessThan(8_000);
  expect(initialDeclared.systemSections.codemode).toContain("paseo");

  expect(toolCalls.some((call) => call.name === "codemode" && call.status === "completed")).toBe(
    true,
  );
  expect(
    toolCalls.some(
      (call) =>
        call.name === "list_profiles" &&
        call.status === "completed" &&
        call.mcp?.server === "paseo" &&
        call.mcp?.tool === "list_profiles",
    ),
  ).toBe(true);
  expect(
    toolCalls.some(
      (call) =>
        call.name === "get_agent_status" &&
        call.mcp?.server === "paseo" &&
        call.mcp?.tool === "get_agent_status",
    ),
  ).toBe(true);

  const codemodeResultPrefix = "PASEO_CODEMODE_RESULT=";
  const combinedCodemodeOutput = codemodeOutputs.join("\n");
  const resultLine = combinedCodemodeOutput
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.startsWith(codemodeResultPrefix));
  expect(resultLine, combinedCodemodeOutput).toBeDefined();
  const parsedResult = JSON.parse(resultLine!.slice(codemodeResultPrefix.length)) as {
    isObject: boolean;
    isProfilesArray: boolean;
    profileNames: string[];
    failedError: string | null;
  };
  expect(parsedResult).toMatchObject({
    isObject: true,
    isProfilesArray: true,
    profileNames: ["Codemode Reviewer"],
  });
  expect(parsedResult.failedError).toContain("Agent missing-agent-id not found");
}, 240_000);

test("Scenario D: Pi with --no-extensions falls back to activating Paseo tools directly and calls list_agents", async () => {
  const { initialDeclared, toolCalls } = await runRealPiScenario(
    { extraPiArgs: ["--no-extensions"] },
    "Call the list_agents tool directly and reply DONE.",
  );

  expect(initialDeclared.toolNames).not.toContain("tool_search");
  expect(initialDeclared.toolNames).not.toContain("codemode");
  expect(initialDeclared.toolNames).toContain("list_agents");
  expect(initialDeclared.toolNames.some((name) => name.startsWith("mcp__paseo__"))).toBe(false);
  expect(initialDeclared.declaredToolsJsonBytes).toBeGreaterThan(20_000);
  expect(initialDeclared.systemSections.paseo_tools).toBeUndefined();

  expect(
    toolCalls.some(
      (call) =>
        call.name === "list_agents" &&
        call.status === "completed" &&
        call.mcp?.server === "paseo" &&
        call.mcp?.tool === "list_agents",
    ),
  ).toBe(true);
}, 240_000);
