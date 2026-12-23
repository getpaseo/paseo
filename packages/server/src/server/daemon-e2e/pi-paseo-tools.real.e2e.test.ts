import { existsSync } from "node:fs";
import net from "node:net";
import os, { homedir } from "node:os";
import path from "node:path";
import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { beforeAll, beforeEach, expect, test } from "vitest";
import pino from "pino";
import ts from "typescript";

import type { BrowserAutomationExecuteRequest } from "@getpaseo/protocol/browser-automation/rpc-schemas";
import { MCP_SERVER_PERMISSION_PRESETS, type AgentProfile } from "@getpaseo/protocol/messages";
import { createPaseoDaemon } from "../bootstrap.js";
import type { AgentClient, AgentProvider } from "../agent/agent-sdk-types.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { connectMcp } from "../test-utils/mcp-client.js";
import { PiRpcAgentClient } from "../agent/providers/pi/agent.js";
import {
  canRunRealProvider,
  getRealProviderConfig,
  getRealProviderRuntimeSettings,
} from "./real-provider-test-config.js";

process.env.PASEO_SUPERVISED = "0";

const TEST_BROWSER_ID = "11111111-1111-4111-8111-111111111111";
const TEST_FAILING_BROWSER_ID = "22222222-2222-4222-8222-222222222222";
const TEST_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

type StartedPaseoDaemon = Awaited<ReturnType<typeof createPaseoDaemon>>;
type CanonicalTimeline = Awaited<ReturnType<DaemonClient["fetchAgentTimeline"]>>;
type CanonicalToolCall = Extract<
  CanonicalTimeline["entries"][number]["item"],
  { type: "tool_call" }
>;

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

function registerStubBrowserHost(daemon: StartedPaseoDaemon, workspaceId: string): () => void {
  const respond = (request: BrowserAutomationExecuteRequest): void => {
    const { command } = request;
    if (command.command === "list_tabs") {
      daemon.browserToolsBroker.receiveResponse({
        type: "browser.automation.execute.response",
        payload: {
          requestId: request.requestId,
          ok: true,
          result: {
            command: "list_tabs",
            tabs: [
              {
                browserId: TEST_BROWSER_ID,
                workspaceId,
                url: "https://example.test",
                title: "Live E2E Tab",
                isActive: true,
                isLoading: false,
              },
            ],
          },
        },
      });
      return;
    }

    if (command.command === "screenshot") {
      if (command.args.browserId === TEST_FAILING_BROWSER_ID) {
        daemon.browserToolsBroker.receiveResponse({
          type: "browser.automation.execute.response",
          payload: {
            requestId: request.requestId,
            ok: false,
            error: {
              code: "browser_timeout",
              message: "Stub screenshot failure",
              retryable: true,
            },
          },
        });
        return;
      }

      daemon.browserToolsBroker.receiveResponse({
        type: "browser.automation.execute.response",
        payload: {
          requestId: request.requestId,
          ok: true,
          result: {
            command: "screenshot",
            browserId: command.args.browserId,
            mimeType: "image/png",
            dataBase64: TEST_PNG_BASE64,
            width: 1,
            height: 1,
          },
        },
      });
      return;
    }

    daemon.browserToolsBroker.receiveResponse({
      type: "browser.automation.execute.response",
      payload: {
        requestId: request.requestId,
        ok: false,
        error: {
          code: "browser_unsupported",
          message: `Stub browser host does not implement ${command.command}`,
          retryable: false,
        },
      },
    });
  };

  return daemon.browserToolsBroker.registerClient({
    id: "stub-browser-host-live-e2e",
    hostKind: "desktop app",
    label: "Live E2E Browser Host",
    supportedCommands: ["list_tabs", "screenshot"],
    sendBrowserAutomationRequest(request) {
      queueMicrotask(() => respond(request));
    },
  });
}

async function findFilesContainingBytes(rootDir: string, needle: string): Promise<string[]> {
  const needleBytes = Buffer.from(needle, "utf8");
  const matches: string[] = [];

  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      const contents = await readFile(fullPath);
      if (contents.includes(needleBytes)) {
        matches.push(fullPath);
      }
    }
  }

  await walk(rootDir);
  return matches;
}

interface PiCodemodeResult {
  text: string;
  images: PiImageBlock[];
}

function findMarkedCodemodeResult<T>(
  results: readonly PiCodemodeResult[],
  prefix: string,
): { data: T; images: PiImageBlock[] } {
  for (const result of results) {
    for (const candidate of result.text.split("\n")) {
      const line = candidate.trim();
      if (line.startsWith(prefix)) {
        return { data: JSON.parse(line.slice(prefix.length)) as T, images: result.images };
      }
    }
  }
  throw new Error(
    `Missing marker ${prefix} in codemode results:\n${results.map((r) => r.text).join("\n---\n")}`,
  );
}

function parseApiReturnType(declaration: string, label: string): ts.TypeNode {
  const memberSource = declaration.replace(/^\s*tools\./m, "");
  const sourceFile = ts.createSourceFile(
    `${label}.d.ts`,
    `interface Api {\n${memberSource}\n}`,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const iface = sourceFile.statements.find(ts.isInterfaceDeclaration);
  const method = iface?.members.find(ts.isMethodSignature);
  const returnType = method?.type;
  expect(
    returnType &&
      ts.isTypeReferenceNode(returnType) &&
      ts.isIdentifier(returnType.typeName) &&
      returnType.typeName.text === "Promise" &&
      returnType.typeArguments?.length === 1,
    `${label} missing Promise<T> return type in:\n${declaration}`,
  ).toBe(true);
  const resolved = (returnType as ts.TypeReferenceNode).typeArguments![0];
  expect(resolved.kind, `${label} must not return unknown`).not.toBe(ts.SyntaxKind.UnknownKeyword);
  return resolved;
}

function getObjectProperty(node: ts.TypeNode, name: string): ts.PropertySignature | undefined {
  if (!ts.isTypeLiteralNode(node)) {
    return undefined;
  }
  return node.members.find(
    (member): member is ts.PropertySignature =>
      ts.isPropertySignature(member) &&
      member.name !== undefined &&
      (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)) &&
      member.name.text === name,
  );
}

function getRequiredObjectPropertyType(node: ts.TypeNode, name: string): ts.TypeNode {
  const prop = getObjectProperty(node, name);
  expect(prop, `Missing required property "${name}"`).toBeDefined();
  expect(prop?.questionToken, `Property "${name}" must be required`).toBeUndefined();
  expect(prop?.type, `Property "${name}" must declare a type`).toBeDefined();
  return prop!.type!;
}

function hasRequiredBooleanLiteralProperty(
  node: ts.TypeNode,
  name: string,
  value: boolean,
): boolean {
  const prop = getObjectProperty(node, name);
  if (!prop || prop.questionToken || !prop.type || !ts.isLiteralTypeNode(prop.type)) {
    return false;
  }
  return (
    prop.type.literal.kind === (value ? ts.SyntaxKind.TrueKeyword : ts.SyntaxKind.FalseKeyword)
  );
}

function isStringLiteralType(node: ts.TypeNode | undefined, value: string): boolean {
  return (
    !!node &&
    ts.isLiteralTypeNode(node) &&
    ts.isStringLiteral(node.literal) &&
    node.literal.text === value
  );
}

function getDiscriminatedOkBranches(
  typeNode: ts.TypeNode,
  label: string,
): { okTrue: ts.TypeLiteralNode; okFalse: ts.TypeLiteralNode } {
  expect(ts.isUnionTypeNode(typeNode), `${label} must return a discriminated union`).toBe(true);
  const branches = (typeNode as ts.UnionTypeNode).types;
  expect(branches, `${label} must have exactly 2 union branches`).toHaveLength(2);
  const okTrue = branches.filter(
    (branch): branch is ts.TypeLiteralNode =>
      ts.isTypeLiteralNode(branch) && hasRequiredBooleanLiteralProperty(branch, "ok", true),
  );
  const okFalse = branches.filter(
    (branch): branch is ts.TypeLiteralNode =>
      ts.isTypeLiteralNode(branch) && hasRequiredBooleanLiteralProperty(branch, "ok", false),
  );
  expect(okTrue, `${label} expected one required ok: true branch`).toHaveLength(1);
  expect(okFalse, `${label} expected one required ok: false branch`).toHaveLength(1);
  return { okTrue: okTrue[0], okFalse: okFalse[0] };
}

interface PiInitialDeclaredTools {
  toolNames: string[];
  declaredToolsJsonBytes: number;
  systemSections: Record<string, string>;
}

interface PiImageBlock {
  data: string;
  mimeType?: string;
}

interface PiSessionMessagePart {
  type?: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

interface PiSessionEntry {
  type?: string;
  message?: {
    role?: string;
    toolName?: string;
    toolsAdded?: Array<{ name?: string; [key: string]: unknown }>;
    sections?: Record<string, string>;
    content?: PiSessionMessagePart[];
  };
}

async function readPiSessionData(sessionFile: string): Promise<{
  initialDeclared: PiInitialDeclaredTools;
  codemodeResults: PiCodemodeResult[];
}> {
  const raw = await readFile(sessionFile, "utf8");
  let initialDeclared: PiInitialDeclaredTools | null = null;
  const codemodeResults: PiCodemodeResult[] = [];

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const entry = JSON.parse(trimmed) as PiSessionEntry;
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
      const textParts: string[] = [];
      const images: PiImageBlock[] = [];
      for (const part of entry.message.content ?? []) {
        if (part.type === "text" && typeof part.text === "string") {
          textParts.push(part.text);
        } else if (part.type === "image" && typeof part.data === "string") {
          images.push({
            data: part.data,
            ...(typeof part.mimeType === "string" ? { mimeType: part.mimeType } : {}),
          });
        }
      }
      codemodeResults.push({ text: textParts.join("\n"), images });
    }
  }

  if (!initialDeclared) {
    throw new Error(`No initial system message found in Pi session file: ${sessionFile}`);
  }
  return { initialDeclared, codemodeResults };
}

interface BrowserScenarioOptions {
  registerHost: (daemon: StartedPaseoDaemon, workspaceId: string) => () => void;
  inspect: (ctx: {
    daemon: StartedPaseoDaemon;
    client: DaemonClient;
    agentCwd: string;
    port: number;
    workspaceId: string;
    timeline: CanonicalTimeline;
    toolCalls: readonly CanonicalToolCall[];
  }) => Promise<void>;
  afterStop?: (paseoHome: string) => Promise<void>;
}

interface RealPiHarnessOptions {
  piSettings?: Record<string, unknown>;
  extraPiArgs?: string[];
  agentProfiles?: AgentProfile[];
  extraAgentClients?: Partial<Record<AgentProvider, AgentClient>>;
  browserScenario?: BrowserScenarioOptions;
}

async function preparePiAgentDir(
  piAgentDir: string,
  piSettings?: Record<string, unknown>,
): Promise<void> {
  const storedAuthPath = path.join(homedir(), ".pi", "agent", "auth.json");
  if (existsSync(storedAuthPath)) {
    await copyFile(storedAuthPath, path.join(piAgentDir, "auth.json"));
  }
  const storedModelsPath = path.join(homedir(), ".pi", "agent", "models.json");
  if (existsSync(storedModelsPath)) {
    await copyFile(storedModelsPath, path.join(piAgentDir, "models.json"));
  }
  if (piSettings) {
    await writeFile(path.join(piAgentDir, "settings.json"), JSON.stringify(piSettings), "utf8");
  }
}

function buildPiClient(
  logger: pino.Logger,
  piAgentDir: string,
  extraPiArgs?: string[],
): PiRpcAgentClient {
  const piBinary = process.env.PI_COMMAND ?? process.env.PI_ACP_PI_COMMAND ?? "pi";
  const baseRuntimeSettings = getRealProviderRuntimeSettings("pi");
  return new PiRpcAgentClient({
    logger,
    runtimeSettings: {
      ...baseRuntimeSettings,
      ...(extraPiArgs?.length
        ? { command: { mode: "replace", argv: [piBinary, ...extraPiArgs] } }
        : {}),
      env: {
        ...baseRuntimeSettings.env,
        PI_CODING_AGENT_DIR: piAgentDir,
      },
    },
  });
}

function extractToolCalls(timeline: CanonicalTimeline): CanonicalToolCall[] {
  const toolCalls: CanonicalToolCall[] = [];
  for (const entry of timeline.entries) {
    if (entry.item.type === "tool_call") {
      toolCalls.push(entry.item);
    }
  }
  return toolCalls;
}

async function runRealPiScenario(
  options: RealPiHarnessOptions,
  prompt: string,
): Promise<{
  initialDeclared: PiInitialDeclaredTools;
  toolCalls: CanonicalToolCall[];
  codemodeResults: PiCodemodeResult[];
}> {
  const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-pi-tools-home-"));
  const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-pi-tools-cwd-"));
  const piAgentDir = await mkdtemp(path.join(os.tmpdir(), "paseo-pi-tools-agent-"));
  await preparePiAgentDir(piAgentDir, options.piSettings);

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
      ...(options.browserScenario ? { browserToolsEnabled: true } : {}),
      ...(options.agentProfiles !== undefined ? { agentProfiles: options.agentProfiles } : {}),
      agentClients: {
        ...options.extraAgentClients,
        pi: buildPiClient(logger, piAgentDir, options.extraPiArgs),
      },
      agentStoragePath: path.join(paseoHome, "agents"),
    },
    logger,
  );
  await daemon.start();
  const client = new DaemonClient({ url: `ws://127.0.0.1:${port}/ws` });
  let unregisterBrowserHost: (() => void) | undefined;
  let bodyFailed = false;
  try {
    await client.connect();
    let workspaceId: string | undefined;
    if (options.browserScenario) {
      const created = await client.createWorkspace({
        source: { kind: "directory", path: agentCwd },
      });
      if (!created.workspace) {
        throw new Error("Expected created workspace for browser E2E scenario");
      }
      workspaceId = created.workspace.id;
      unregisterBrowserHost = options.browserScenario.registerHost(daemon, workspaceId);
    }
    const agent = await daemon.agentManager.createAgent(
      { ...getRealProviderConfig("pi"), cwd: agentCwd },
      undefined,
      { workspaceId },
    );
    await daemon.agentManager.runAgent(agent.id, prompt);
    const sessionFile = daemon.agentManager.getAgent(agent.id)?.persistence?.nativeHandle;
    if (!sessionFile) {
      throw new Error("Expected persisted Pi session handle");
    }
    const { initialDeclared, codemodeResults } = await readPiSessionData(sessionFile);
    const timeline = await client.fetchAgentTimeline(agent.id, {
      direction: "tail",
      limit: 0,
      projection: "canonical",
    });
    const toolCalls = extractToolCalls(timeline);
    if (options.browserScenario && workspaceId) {
      await options.browserScenario.inspect({
        daemon,
        client,
        agentCwd,
        port,
        workspaceId,
        timeline,
        toolCalls,
      });
    }
    return {
      initialDeclared,
      toolCalls,
      codemodeResults,
    };
  } catch (error) {
    bodyFailed = true;
    throw error;
  } finally {
    unregisterBrowserHost?.();
    await client.close().catch(() => undefined);
    await daemon.stop();
    try {
      // Preserve the original scenario failure if the live check already threw.
      if (!bodyFailed && options.browserScenario?.afterStop) {
        await options.browserScenario.afterStop(paseoHome);
      }
    } finally {
      await rm(paseoHome, { recursive: true, force: true });
      await rm(agentCwd, { recursive: true, force: true });
      await rm(piAgentDir, { recursive: true, force: true });
    }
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
  const { initialDeclared, toolCalls, codemodeResults } = await runRealPiScenario(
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

  const { data: parsedResult } = findMarkedCodemodeResult<{
    isObject: boolean;
    isProfilesArray: boolean;
    profileNames: string[];
    failedError: string | null;
  }>(codemodeResults, "PASEO_CODEMODE_RESULT=");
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

test("Scenario E: live Pi codemode api(), browser_screenshot image handoff, timeline scrubbing, and Streamable HTTP MCP", async () => {
  const { toolCalls, codemodeResults } = await runRealPiScenario(
    {
      piSettings: { extensions: ["-builtin:tool-search"] },
      extraAgentClients: {
        claude: createTestAgentClient("claude"),
      },
      browserScenario: {
        registerHost: registerStubBrowserHost,
        inspect: async ({
          daemon,
          client,
          agentCwd,
          port,
          workspaceId,
          timeline,
          toolCalls: inspectedToolCalls,
        }) => {
          // Paseo's canonical timeline must never retain raw PNG base64.
          expect(JSON.stringify(timeline)).not.toContain(TEST_PNG_BASE64);

          // Verify the canonical timeline keeps browser_screenshot's projected image scrubbed.
          const screenshotStructuredContents = inspectedToolCalls
            .filter((call) => call.name === "browser_screenshot" && call.status === "completed")
            .map((call) => {
              const detail = call.detail;
              if (
                detail?.type !== "unknown" ||
                !detail.output ||
                typeof detail.output !== "object" ||
                !("structuredContent" in detail.output)
              ) {
                return null;
              }
              return detail.output.structuredContent;
            });
          expect(screenshotStructuredContents).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                ok: true,
                image: { type: "image", data: "[image]", mimeType: "image/png" },
              }),
              expect.objectContaining({
                ok: false,
                error: expect.objectContaining({ code: "browser_timeout" }),
              }),
            ]),
          );
          const failedTimelineShot = screenshotStructuredContents.find(
            (item) =>
              typeof item === "object" && item !== null && "ok" in item && item.ok === false,
          );
          expect(failedTimelineShot).not.toHaveProperty("image");

          // Real Streamable HTTP MCP check on the outside /mcp endpoint.
          const mcpStatus = await client.configureMcpServer({ enabled: true });
          expect(mcpStatus.enabled).toBe(true);
          const { token: fullToken } = await client.createMcpServerToken({
            label: "Live E2E full",
            permissions: [...MCP_SERVER_PERMISSION_PRESETS.full],
          });
          const externalMcp = await connectMcp(`http://127.0.0.1:${port}/mcp`, fullToken);
          try {
            const listed = await externalMcp.listTools();
            expect(listed.tools.map((tool) => tool.name)).toEqual(
              expect.arrayContaining(["list_agents", "list_providers"]),
            );
            // Agent-only browser tools are excluded from outside /mcp clients.
            expect(listed.tools.map((tool) => tool.name)).not.toContain("browser_screenshot");
            for (const tool of listed.tools) {
              expect(tool, `/mcp ${tool.name} must omit outputSchema`).not.toHaveProperty(
                "outputSchema",
              );
            }

            const providersResult = await externalMcp.callTool({
              name: "list_providers",
              arguments: {},
            });
            expect(providersResult.isError).not.toBe(true);
            expect(providersResult.structuredContent).toMatchObject({
              providers: expect.arrayContaining([
                expect.objectContaining({ status: expect.any(String) }),
              ]),
            });

            const agentsResult = await externalMcp.callTool({
              name: "list_agents",
              arguments: {},
            });
            expect(agentsResult.isError).not.toBe(true);
            expect(agentsResult.structuredContent).toMatchObject({
              serverId: expect.any(String),
            });
          } finally {
            await externalMcp.close();
          }

          // Real Streamable HTTP MCP check on /_internal/mcp/agents for browser_screenshot.
          // Pi delivers tools natively without an HTTP MCP token, so probe with a stub HTTP-MCP agent.
          const mcpProbeAgent = await daemon.agentManager.createAgent(
            { provider: "claude", cwd: agentCwd },
            undefined,
            { workspaceId },
          );
          const agentToken = daemon.agentManager.getAgentMcpToken(mcpProbeAgent.id);
          if (!agentToken) {
            throw new Error(`Expected MCP token for agent ${mcpProbeAgent.id}`);
          }
          const agentMcp = await connectMcp(
            `http://127.0.0.1:${port}/_internal/mcp/agents`,
            agentToken,
          );
          try {
            const listed = await agentMcp.listTools();
            expect(listed.tools.map((tool) => tool.name)).toContain("browser_screenshot");
            for (const tool of listed.tools) {
              expect(
                tool,
                `/_internal/mcp/agents ${tool.name} must omit outputSchema`,
              ).not.toHaveProperty("outputSchema");
            }

            const shotResult = await agentMcp.callTool({
              name: "browser_screenshot",
              arguments: { browserId: TEST_BROWSER_ID },
            });
            expect(shotResult.isError).not.toBe(true);
            expect(shotResult.content).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  type: "image",
                  mimeType: "image/png",
                  data: TEST_PNG_BASE64,
                }),
              ]),
            );
            const shotStructured = JSON.stringify(shotResult.structuredContent ?? {});
            expect(shotStructured).not.toContain("dataBase64");
            expect(shotStructured).not.toContain(TEST_PNG_BASE64);
            expect(shotResult.structuredContent).not.toHaveProperty("image");
          } finally {
            await agentMcp.close();
          }
        },
        afterStop: async (paseoHome) => {
          // Scan persisted daemon files after daemon.stop() flushes storage.
          const leakedFiles = await findFilesContainingBytes(paseoHome, TEST_PNG_BASE64);
          expect(leakedFiles).toEqual([]);
        },
      },
    },
    [
      "Use the codemode tool once to run this exact JavaScript:",
      'const apiListAgents = await api("list_agents");',
      'const apiListProviders = await api("list_providers");',
      'const apiBrowserListTabs = await api("browser_list_tabs");',
      'const apiBrowserScreenshot = await api("browser_screenshot");',
      "const tabs = await tools.browser_list_tabs({});",
      `const shotOk = await tools.browser_screenshot({ browserId: "${TEST_BROWSER_ID}" });`,
      "if (shotOk.ok) image(shotOk.image);",
      `const shotFail = await tools.browser_screenshot({ browserId: "${TEST_FAILING_BROWSER_ID}" });`,
      'return "PASEO_BROWSER_E2E_RESULT=" + JSON.stringify({',
      "  apiListAgents,",
      "  apiListProviders,",
      "  apiBrowserListTabs,",
      "  apiBrowserScreenshot,",
      "  tabsOk: tabs?.ok,",
      "  tabCount: tabs?.ok ? tabs.result.tabs.length : null,",
      "  shotOk: shotOk?.ok,",
      '  shotOkHasImage: Boolean(shotOk?.ok && shotOk.image && typeof shotOk.image.data === "string"),',
      "  shotOkImageMimeType: shotOk?.ok ? shotOk.image?.mimeType : null,",
      '  shotOkResultHasDataBase64: Boolean(shotOk?.ok && "dataBase64" in shotOk.result),',
      "  shotFailOk: shotFail?.ok,",
      "  shotFailErrorCode: shotFail && !shotFail.ok ? shotFail.error?.code : null,",
      '  shotFailHasImage: "image" in (shotFail ?? {}),',
      "});",
      "Reply DONE afterward.",
    ].join("\n"),
  );

  expect(toolCalls.some((call) => call.name === "codemode" && call.status === "completed")).toBe(
    true,
  );
  expect(
    toolCalls.some(
      (call) =>
        call.name === "browser_list_tabs" &&
        call.status === "completed" &&
        call.mcp?.server === "paseo" &&
        call.mcp?.tool === "browser_list_tabs",
    ),
  ).toBe(true);
  expect(
    toolCalls.some(
      (call) =>
        call.name === "browser_screenshot" &&
        call.status === "completed" &&
        call.mcp?.server === "paseo" &&
        call.mcp?.tool === "browser_screenshot",
    ),
  ).toBe(true);

  const { data: parsed, images: markedResultImages } = findMarkedCodemodeResult<{
    apiListAgents: string;
    apiListProviders: string;
    apiBrowserListTabs: string;
    apiBrowserScreenshot: string;
    tabsOk: boolean;
    tabCount: number | null;
    shotOk: boolean;
    shotOkHasImage: boolean;
    shotOkImageMimeType: string | null;
    shotOkResultHasDataBase64: boolean;
    shotFailOk: boolean;
    shotFailErrorCode: string | null;
    shotFailHasImage: boolean;
  }>(codemodeResults, "PASEO_BROWSER_E2E_RESULT=");

  // Verify the exact PNG image block came from the same codemode call carrying the marker.
  expect(markedResultImages).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ mimeType: "image/png", data: TEST_PNG_BASE64 }),
    ]),
  );

  const listAgents = parseApiReturnType(parsed.apiListAgents, "list_agents");
  const serverIdProp = getObjectProperty(listAgents, "serverId");
  expect(serverIdProp?.questionToken, "list_agents serverId must be optional").toBeDefined();
  expect(serverIdProp?.type?.kind).toBe(ts.SyntaxKind.StringKeyword);

  const listProviders = parseApiReturnType(parsed.apiListProviders, "list_providers");
  const providersType = getRequiredObjectPropertyType(listProviders, "providers");
  expect(ts.isArrayTypeNode(providersType)).toBe(true);
  const providerElementType = (providersType as ts.ArrayTypeNode).elementType;
  getRequiredObjectPropertyType(providerElementType, "status");
  expect(getObjectProperty(providerElementType, "error")?.questionToken).toBeDefined();

  const listTabs = parseApiReturnType(parsed.apiBrowserListTabs, "browser_list_tabs");
  getDiscriminatedOkBranches(listTabs, "browser_list_tabs");

  const screenshot = parseApiReturnType(parsed.apiBrowserScreenshot, "browser_screenshot");
  const { okTrue: screenshotOkBranch, okFalse: screenshotFailBranch } = getDiscriminatedOkBranches(
    screenshot,
    "browser_screenshot",
  );
  const imageType = getRequiredObjectPropertyType(screenshotOkBranch, "image");
  expect(ts.isTypeLiteralNode(imageType)).toBe(true);
  expect(isStringLiteralType(getRequiredObjectPropertyType(imageType, "type"), "image")).toBe(true);
  expect(getRequiredObjectPropertyType(imageType, "data").kind).toBe(ts.SyntaxKind.StringKeyword);
  expect(
    isStringLiteralType(getRequiredObjectPropertyType(imageType, "mimeType"), "image/png"),
  ).toBe(true);
  // Checks both required `image:` and optional `image?:` on the ok: false branch.
  expect(getObjectProperty(screenshotFailBranch, "image")).toBeUndefined();
  const screenshotOkResult = getRequiredObjectPropertyType(screenshotOkBranch, "result");
  expect(getObjectProperty(screenshotOkResult, "dataBase64")).toBeUndefined();

  expect(parsed).toMatchObject({
    tabsOk: true,
    tabCount: 1,
    shotOk: true,
    shotOkHasImage: true,
    shotOkImageMimeType: "image/png",
    shotOkResultHasDataBase64: false,
    shotFailOk: false,
    shotFailErrorCode: "browser_timeout",
    shotFailHasImage: false,
  });
}, 240_000);
