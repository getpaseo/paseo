import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import pino from "pino";
import semver from "semver";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeAll, describe, expect, test } from "vitest";

import type { AgentTimelineItem } from "../agent/agent-sdk-types.js";
import {
  MIN_SUPPORTED_OMP_VERSION,
  OmpAgentClient,
  formatOmpVersionSupport,
} from "../agent/providers/omp/agent.js";
import { OMP_DISCOVERABLE_HOST_TOOLS_MIN_VERSION } from "../agent/providers/omp/host-tools.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { ownerRequest } from "../test-utils/owner-request.js";
import { createRealProviderClients, getRealProviderConfig } from "./real-provider-test-config.js";

const execFileAsync = promisify(execFile);
const TIMEOUT_MS = 300_000;
const MODEL = getRealProviderConfig("omp").model;
const SHELL_TOOL_PATTERN = /(?:bash|shell|%!)/i;
const roots = new Set<string>();

interface Harness {
  daemon: TestPaseoDaemon;
  client: DaemonClient;
  cwd: string;
  paseoHomeRoot: string;
  workDir: string;
}

async function preflight(): Promise<void> {
  const command = process.env.OMP_COMMAND?.trim() || "omp";
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(command, ["--version"], {
      timeout: 10_000,
    }));
  } catch (error) {
    throw new Error(`OMP real E2E gate requires an executable OMP binary (${command})`, {
      cause: error,
    });
  }
  const support = formatOmpVersionSupport(stdout);
  if (!support.includes("supported")) {
    throw new Error(`OMP real E2E gate requires OMP >= ${MIN_SUPPORTED_OMP_VERSION}: ${support}`);
  }
}

// OMP exits at startup when no model is usable at all, so the home offers one offline
// model, and an agent on any other provider's model has no credentials.
function createOfflineOmpHome(
  options: { baseUrl?: string; askTimeoutSeconds?: number } = {},
): string {
  const baseUrl = options.baseUrl ?? "http://127.0.0.1:9/v1";
  const home = mkdtempSync(path.join(tmpdir(), "paseo-real-omp-offline-"));
  roots.add(home);
  const agentDir = path.join(home, ".omp", "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    path.join(agentDir, "models.yml"),
    [
      "providers:",
      "  offline:",
      `    baseUrl: ${baseUrl}`,
      "    api: openai-completions",
      "    auth: none",
      "    models:",
      "      - id: offline-1",
      "        name: Offline",
      "        api: openai-completions",
      "        reasoning: false",
      "        input: [text]",
      "        contextWindow: 128000",
      "        maxTokens: 4096",
      "        cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}",
      "",
    ].join("\n"),
  );
  if (options.askTimeoutSeconds !== undefined) {
    writeFileSync(
      path.join(agentDir, "config.yml"),
      `ask:\n  timeout: ${options.askTimeoutSeconds}\n`,
    );
  }
  return home;
}

async function createHarness(options: { ompHome?: string } = {}): Promise<Harness> {
  const cwd = mkdtempSync(path.join(tmpdir(), "paseo-real-omp-"));
  const paseoHomeRoot = mkdtempSync(path.join(tmpdir(), "paseo-real-omp-home-"));
  const workDir = mkdtempSync(path.join(tmpdir(), "paseo-real-omp-static-"));
  for (const root of [cwd, paseoHomeRoot, workDir]) roots.add(root);
  const logger = pino({ level: process.env.OMP_E2E_LOG_LEVEL ?? "silent" });
  const daemon = await createTestPaseoDaemon({
    agentClients: options.ompHome
      ? {
          omp: new OmpAgentClient({
            logger,
            runtimeSettings: {
              env: { HOME: options.ompHome, ANTHROPIC_API_KEY: "", ANTHROPIC_OAUTH_TOKEN: "" },
            },
          }),
        }
      : createRealProviderClients(["omp"], logger),
    providerOverrides: { omp: { enabled: true } },
    logger,
    paseoHomeRoot,
    workDir,
    cleanup: false,
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.1.45",
  });
  await client.connect();
  await client.fetchAgents({
    subscribe: {},
  });
  return { daemon, client, cwd, paseoHomeRoot, workDir };
}

async function installedOmpVersion(): Promise<string | null> {
  const command = process.env.OMP_COMMAND?.trim() || "omp";
  const { stdout } = await execFileAsync(command, ["--version"], { timeout: 10_000 });
  return semver.coerce(stdout)?.version ?? null;
}

interface ScriptedModel {
  baseUrl: string;
  close(): Promise<void>;
}

async function readBody(request: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of request) body += String(chunk);
  return body;
}

function sseChunk(delta: Record<string, unknown>, finishReason: string | null): string {
  const chunk = {
    id: "chatcmpl-scripted",
    object: "chat.completion.chunk",
    created: 0,
    model: "offline-1",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

/**
 * An OpenAI-compatible model that calls OMP's `ask` tool once with `html`, then
 * replies with the tool's result so the test can read what OMP received.
 */
async function startScriptedModel(options: {
  askHtml?: string;
  onSystemPrompt?: (text: string) => void;
}): Promise<ScriptedModel> {
  const server: Server = createServer((request, response) => {
    void readBody(request).then((body) => {
      const payload = JSON.parse(body || "{}") as {
        tools?: Array<{ function?: { name?: string } }>;
        messages?: Array<{ role?: string; content?: unknown }>;
      };
      const systemPrompt = payload.messages
        ?.filter((message) => message.role === "system")
        .map((message) => message.content)
        .join("\n");
      options.onSystemPrompt?.(systemPrompt ?? "");
      const toolMessage = payload.messages?.find((message) => message.role === "tool");
      const offersAsk = payload.tools?.some((tool) => tool.function?.name === "ask") ?? false;
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (options.askHtml !== undefined && !toolMessage && offersAsk) {
        response.write(
          sseChunk(
            {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "call_ask_1",
                  type: "function",
                  function: { name: "ask", arguments: JSON.stringify({ html: options.askHtml }) },
                },
              ],
            },
            null,
          ),
        );
        response.write(sseChunk({}, "tool_calls"));
      } else {
        const result = toolMessage ? JSON.stringify(toolMessage.content) : "ok";
        response.write(sseChunk({ role: "assistant", content: `ASK_RESULT ${result}` }, null));
        response.write(sseChunk({}, "stop"));
      }
      response.end("data: [DONE]\n\n");
      return undefined;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

const COLOR_FORM =
  '<form><fieldset><legend>Which color do you prefer?</legend><label><input type="radio" name="color" value="Red" checked> Red</label><label><input type="radio" name="color" value="Blue"> Blue</label></fieldset><label>Why? <input name="why"></label></form>';

async function skipUnlessOmpSendsForms(context: { skip: (note?: string) => void }): Promise<void> {
  const version = await installedOmpVersion();
  if (!version || semver.lt(version, "19.1.0")) {
    context.skip(`OMP ${version ?? "unknown"} sends field-by-field ask requests, not forms`);
  }
}

async function skipUnlessOmpLoadsToolsOnDemand(context: {
  skip: (note?: string) => void;
}): Promise<void> {
  const version = await installedOmpVersion();
  if (!version || semver.lt(version, OMP_DISCOVERABLE_HOST_TOOLS_MIN_VERSION)) {
    context.skip(`OMP ${version ?? "unknown"} registers every host tool as essential`);
  }
}

async function askWithForm(harness: Harness) {
  const agent = await harness.client.createAgent({
    cwd: harness.cwd,
    title: "html-ask-form",
    provider: "omp",
    model: "offline/offline-1",
    modeId: "full",
  });
  await harness.client.sendMessage(agent.id, "Ask me which color I prefer.");
  const pending = await harness.client.waitForAgentUpsert(
    agent.id,
    (snapshot) => snapshot.pendingPermissions.length > 0,
    60_000,
  );
  return { agentId: agent.id, permission: pending.pendingPermissions[0] };
}

async function closeHarness(harness: Harness): Promise<void> {
  await harness.client.close().catch(() => undefined);
  await harness.daemon.close().catch(() => undefined);
  for (const root of [harness.cwd, harness.paseoHomeRoot, harness.workDir]) {
    rmSync(root, { recursive: true, force: true });
    roots.delete(root);
  }
}

async function timeline(client: DaemonClient, agentId: string): Promise<AgentTimelineItem[]> {
  const result = await client.fetchAgentTimeline(agentId, {
    direction: "tail",
    limit: 0,
    projection: "canonical",
  });
  return result.entries.map((entry) => entry.item);
}

async function readAssistantText(harness: Harness, agentId: string): Promise<string> {
  const items = await timeline(harness.client, agentId);
  return items
    .filter((item) => item.type === "assistant_message")
    .map((item) => item.text)
    .join("");
}

function compactionFiller(records = 1200): string {
  const teas = ["assam", "darjeeling", "sencha", "oolong"];
  return Array.from(
    { length: records },
    (_, index) =>
      `Record ${String(index).padStart(5, "0")}: tea=${teas[index % teas.length]} origin=region-${index % 37} notes=lorem ipsum dolor sit amet`,
  ).join("\n");
}

function latestTools(items: AgentTimelineItem[]) {
  const latest = new Map<string, Extract<AgentTimelineItem, { type: "tool_call" }>>();
  for (const item of items) if (item.type === "tool_call") latest.set(item.callId, item);
  return [...latest.values()];
}

function toolResult(item: Extract<AgentTimelineItem, { type: "tool_call" }>): string {
  if (item.detail.type === "shell") return item.detail.output ?? "";
  if (item.detail.type === "fetch") return item.detail.result ?? "";
  if (item.detail.type === "plain_text") return item.detail.text ?? "";
  return "";
}

function completedTools(items: AgentTimelineItem[], pattern: RegExp) {
  return latestTools(items).filter(
    (item) => pattern.test(item.name) && item.status === "completed",
  );
}

interface OmpSessionEntry {
  type: string;
  customType?: string;
  data?: { wire?: { tools?: Array<{ name: string }> } };
  message?: {
    role?: string;
    toolName?: string;
    isError?: boolean;
    details?: {
      toolCommands?: Array<{ tool: string; mode: string; exitCode: number }>;
      cells?: Array<{ status?: string; statusEvents?: Array<{ op?: string }> }>;
    };
  };
}

async function ompSessionEntries(harness: Harness, agentId: string): Promise<OmpSessionEntry[]> {
  const sessionFile = (await harness.client.fetchAgent(agentId))?.agent.persistence?.nativeHandle;
  if (!sessionFile) throw new Error("Expected the OMP agent to persist a session file");
  return readFileSync(sessionFile, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as OmpSessionEntry);
}

/** The tools OMP put on the wire with the first request: its `committed-head` entry records them. */
function firstRequestToolNames(entries: OmpSessionEntry[]): string[] {
  const head = entries.find(
    (entry) => entry.type === "custom" && entry.customType === "committed-head",
  );
  if (!head) throw new Error("Expected OMP to record the tools of its first request");
  return (head.data?.wire?.tools ?? []).map((tool) => tool.name);
}

/**
 * How many times OMP dispatched `toolName` to Paseo and got a result. OMP reaches a host tool
 * three ways: a direct call, a `bash` tool command, or an `eval` cell calling `tool.<name>()`.
 * A failed call, such as `bash` running an unmounted name, is not a dispatch.
 */
function hostToolDispatches(entries: OmpSessionEntry[], toolName: string): number {
  let dispatches = 0;
  for (const entry of entries) {
    const result = entry.message;
    if (entry.type !== "message" || result?.role !== "toolResult" || result.isError) continue;
    if (result.toolName === toolName) dispatches += 1;
    for (const command of result.details?.toolCommands ?? []) {
      if (command.tool === toolName && command.mode === "execute" && command.exitCode === 0) {
        dispatches += 1;
      }
    }
    for (const cell of result.details?.cells ?? []) {
      if (cell.status === "complete") {
        dispatches += (cell.statusEvents ?? []).filter((event) => event.op === toolName).length;
      }
    }
  }
  return dispatches;
}

async function createAgent(harness: Harness, title: string, modeId = "full") {
  return await harness.client.createAgent({
    cwd: harness.cwd,
    title,
    provider: "omp",
    model: MODEL,
    modeId,
  });
}

async function promptAndFinish(harness: Harness, agentId: string, prompt: string) {
  await harness.client.sendMessage(agentId, prompt);
  const finish = await harness.client.waitForFinish(agentId, TIMEOUT_MS);
  expect(finish.status).toBe("idle");
  const items = await timeline(harness.client, agentId);
  expect(items.some((item) => item.type === "error")).toBe(false);
  expect(latestTools(items).every((item) => item.status !== "running")).toBe(true);
  return items;
}

async function waitForProviderSubagent(
  client: DaemonClient,
  parentAgentId: string,
  status: "running" | "completed",
): Promise<Awaited<ReturnType<DaemonClient["listProviderSubagents"]>>["subagents"][number]> {
  return await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (
      subagent: Awaited<ReturnType<DaemonClient["listProviderSubagents"]>>["subagents"][number],
    ): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      unsubscribe();
      resolve(subagent);
    };
    const unsubscribe = client.on("agent.provider_subagents.update", (message) => {
      if (
        message.payload.kind === "upsert" &&
        message.payload.subagent.parentAgentId === parentAgentId &&
        message.payload.subagent.status === status
      ) {
        finish(message.payload.subagent);
      }
    });
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      unsubscribe();
      reject(new Error(`Timed out waiting for OMP provider subagent status ${status}`));
    }, TIMEOUT_MS);
    void client
      .listProviderSubagents(parentAgentId)
      .then(({ subagents }) => {
        const match = subagents.find((subagent) => subagent.status === status);
        if (match) finish(match);
        return undefined;
      })
      .catch((error: unknown) => {
        if (settled) return undefined;
        settled = true;
        clearTimeout(timeout);
        unsubscribe();
        reject(error);
        return undefined;
      });
  });
}

beforeAll(preflight, 15_000);
afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots.clear();
});

async function waitForTimelineItem(
  client: DaemonClient,
  agentId: string,
  predicate: (item: AgentTimelineItem) => boolean,
): Promise<AgentTimelineItem> {
  const deadline = Date.now() + 60_000;
  let items: AgentTimelineItem[] = [];
  while (Date.now() < deadline) {
    items = await timeline(client, agentId);
    const item = items.find(predicate);
    if (item) return item;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for OMP timeline item: ${JSON.stringify(items)}`);
}

async function contextWindowUsedTokens(client: DaemonClient, agentId: string) {
  const result = await client.fetchAgent(agentId);
  return result?.agent.lastUsage?.contextWindowUsedTokens;
}

describe("daemon E2E (real OMP)", () => {
  test(
    "appends Paseo instructions to the discovered OMP workspace prompt",
    async () => {
      const prompts: string[] = [];
      const model = await startScriptedModel({ onSystemPrompt: (text) => prompts.push(text) });
      try {
        const harness = await createHarness({
          ompHome: createOfflineOmpHome({ baseUrl: model.baseUrl }),
        });
        try {
          const configDir = path.join(harness.cwd, ".omp");
          mkdirSync(configDir);
          writeFileSync(path.join(configDir, "APPEND_SYSTEM.md"), "OMP_WORKSPACE_PROMPT");
          const agent = await harness.client.createAgent({
            cwd: harness.cwd,
            title: "system prompts",
            provider: "omp",
            model: "offline/offline-1",
            systemPrompt: "PASEO_APPEND_PROMPT",
          });
          await harness.client.sendMessage(agent.id, "Say hi.");
          const finish = await harness.client.waitForFinish(agent.id, TIMEOUT_MS);
          expect(finish.status).toBe("idle");
          expect(prompts).toEqual([expect.stringContaining("PASEO_APPEND_PROMPT")]);
          expect(prompts[0]?.includes("OMP_WORKSPACE_PROMPT")).toBe(true);
        } finally {
          await closeHarness(harness);
        }
      } finally {
        await model.close();
      }
    },
    TIMEOUT_MS,
  );

  test(
    "puts only core Paseo host tools in the first OMP request",
    async (context) => {
      await skipUnlessOmpLoadsToolsOnDemand(context);
      const model = await startScriptedModel({});
      try {
        const harness = await createHarness({
          ompHome: createOfflineOmpHome({ baseUrl: model.baseUrl }),
        });
        try {
          const agent = await harness.client.createAgent({
            cwd: harness.cwd,
            title: "first-request-tools",
            provider: "omp",
            model: "offline/offline-1",
            modeId: "full",
          });
          await harness.client.sendMessage(agent.id, "Say hi.");
          const finish = await harness.client.waitForFinish(agent.id, TIMEOUT_MS);
          expect(finish.status).toBe("idle");

          const wireTools = firstRequestToolNames(await ompSessionEntries(harness, agent.id));
          expect(wireTools).toEqual(
            expect.arrayContaining(["create_agent", "send_agent_prompt", "list_agents"]),
          );
          expect(wireTools).not.toContain("create_workspace");
          expect(wireTools).not.toContain("list_hosts");
        } finally {
          await closeHarness(harness);
        }
      } finally {
        await model.close();
      }
    },
    TIMEOUT_MS,
  );

  test(
    "an idle out-of-band follow-up starts a turn",
    async () => {
      const harness = await createHarness();
      try {
        const agent = await createAgent(harness, "idle-follow-up");
        await harness.client.sendMessage(agent.id, "/follow-up Reply exactly IDLE_FOLLOWUP_OK");
        await expect
          .poll(() => readAssistantText(harness, agent.id), { timeout: 30_000 })
          .toContain("IDLE_FOLLOWUP_OK");
        const finish = await harness.client.waitForFinish(agent.id, TIMEOUT_MS);
        expect(finish.status).toBe("idle");
      } finally {
        await closeHarness(harness);
      }
    },
    TIMEOUT_MS,
  );

  test(
    "an agent-sent idle follow-up starts a turn and notifies its parent",
    async () => {
      const harness = await createHarness();
      const mcp = new Client({ name: "idle-follow-up-test", version: "1.0.0" });
      try {
        const parent = await createAgent(harness, "follow-up-parent");
        const child = await createAgent(harness, "follow-up-child");
        const requestInit = ownerRequest(harness.daemon.ownerEndpoint!);
        await mcp.connect(
          new StreamableHTTPClientTransport(
            new URL(
              `http://127.0.0.1:${harness.daemon.port}/_internal/mcp/agents?callerAgentId=${parent.id}`,
            ),
            { requestInit },
          ),
        );
        const response = await mcp.callTool({
          name: "send_agent_prompt",
          arguments: { agentId: child.id, prompt: "/follow-up Reply exactly MCP_IDLE_FOLLOWUP_OK" },
        });
        expect(response.isError).not.toBe(true);
        expect(response.structuredContent).toMatchObject({
          success: true,
          disposition: "out_of_band",
        });
        await expect
          .poll(() => readAssistantText(harness, child.id), { timeout: 30_000 })
          .toContain("MCP_IDLE_FOLLOWUP_OK");
        await expect
          .poll(
            async () => {
              const items = await timeline(harness.client, parent.id);
              let notifications = 0;
              for (const item of items) {
                if (
                  item.type === "tool_call" &&
                  item.name === "agent_finished" &&
                  item.callId.startsWith("paseo-agent-message:") &&
                  item.detail.type === "plain_text" &&
                  item.detail.text?.includes(child.id)
                )
                  notifications++;
              }
              return notifications;
            },
            { timeout: 15_000 },
          )
          .toBe(1);
      } finally {
        await mcp.close();
        await closeHarness(harness);
      }
    },
    TIMEOUT_MS,
  );

  test.each(["Reply with ok.", "/follow-up Reply with ok."])(
    "a rejected %s fails the turn with OMP's error",
    async (prompt) => {
      const harness = await createHarness({ ompHome: createOfflineOmpHome() });
      try {
        const agent = await harness.client.createAgent({
          cwd: harness.cwd,
          title: "no-credentials",
          provider: "omp",
          model: "anthropic/claude-haiku-4-5",
          modeId: "full",
        });
        await harness.client.sendMessage(agent.id, prompt);
        const finish = await harness.client.waitForFinish(agent.id, 60_000);
        expect(finish.status).toBe("error");
        expect(finish.error).toContain("No API key found for anthropic");
      } finally {
        await closeHarness(harness);
      }
    },
    TIMEOUT_MS,
  );

  test(
    "manual compact shows its progress and refreshes context usage",
    async () => {
      const harness = await createHarness();
      try {
        const agent = await createAgent(harness, "manual-compact");
        await promptAndFinish(harness, agent.id, "Reply exactly: ready");
        await promptAndFinish(
          harness,
          agent.id,
          `${compactionFiller(2500)}\n\nWhich tea is in record 00007? Reply with one word.`,
        );
        await promptAndFinish(harness, agent.id, "Reply exactly: after-filler");
        const usedBefore = await contextWindowUsedTokens(harness.client, agent.id);
        expect(usedBefore).toBeGreaterThan(20_000);

        await harness.client.sendMessage(agent.id, "/compact");
        await waitForTimelineItem(
          harness.client,
          agent.id,
          (item) => item.type === "compaction" && item.status === "completed",
        );

        expect(await timeline(harness.client, agent.id)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: "compaction", status: "loading", trigger: "manual" }),
            expect.objectContaining({ type: "compaction", status: "completed", trigger: "manual" }),
          ]),
        );
        await harness.client.waitForAgentUpsert(
          agent.id,
          (snapshot) =>
            (snapshot.lastUsage?.contextWindowUsedTokens ?? Infinity) < (usedBefore ?? 0),
          60_000,
        );
      } finally {
        await closeHarness(harness);
      }
    },
    TIMEOUT_MS,
  );

  test(
    "prompt, native tool, and resumed follow-up",
    async () => {
      const harness = await createHarness();
      try {
        const agent = await createAgent(harness, "prompt-tool-resume");
        await promptAndFinish(
          harness,
          agent.id,
          "Run exactly this bash command: printf 'OMP_FIRST\\n'",
        );
        const items = await promptAndFinish(harness, agent.id, "Reply exactly OMP_RESUMED");
        const outputs = completedTools(items, SHELL_TOOL_PATTERN).map(toolResult);
        expect(outputs).toEqual(expect.arrayContaining([expect.stringContaining("OMP_FIRST")]));
        const assistantText = items
          .filter((item) => item.type === "assistant_message")
          .map((item) => item.text);
        expect(assistantText).toEqual(
          expect.arrayContaining([expect.stringContaining("OMP_RESUMED")]),
        );
      } finally {
        await closeHarness(harness);
      }
    },
    TIMEOUT_MS,
  );

  test(
    "an OMP 19.1+ HTML ask form is answered from the question card",
    async (context) => {
      await skipUnlessOmpSendsForms(context);
      const model = await startScriptedModel({ askHtml: COLOR_FORM });
      const harness = await createHarness({
        ompHome: createOfflineOmpHome({ baseUrl: model.baseUrl }),
      });
      try {
        const { agentId, permission } = await askWithForm(harness);
        expect(permission).toMatchObject({
          kind: "question",
          input: {
            questions: [
              {
                question: "Which color do you prefer?",
                header: "color",
                options: [{ label: "Red", description: "Default" }, { label: "Blue" }],
              },
              { question: "Why?", header: "why", options: [] },
            ],
          },
        });
        await harness.client.respondToPermission(agentId, permission.id, {
          behavior: "allow",
          updatedInput: { answers: { color: "Blue", why: "calmer" } },
        });
        expect((await harness.client.waitForFinish(agentId, 60_000)).status).toBe("idle");
        const reply = await readAssistantText(harness, agentId);
        expect(reply).toContain("ASK_RESULT");
        expect(reply).toContain("Blue");
        expect(reply).toContain("calmer");
      } finally {
        await closeHarness(harness);
        await model.close();
      }
    },
    TIMEOUT_MS,
  );

  test(
    "an OMP 19.1+ HTML ask that times out in OMP closes its question card",
    async (context) => {
      await skipUnlessOmpSendsForms(context);
      const model = await startScriptedModel({ askHtml: COLOR_FORM });
      const harness = await createHarness({
        ompHome: createOfflineOmpHome({ baseUrl: model.baseUrl, askTimeoutSeconds: 2 }),
      });
      try {
        const { agentId } = await askWithForm(harness);
        // OMP submits the preselected answers itself and sends `cancel` for the open dialog.
        const settled = await harness.client.waitForAgentUpsert(
          agentId,
          (snapshot) => snapshot.status === "idle" && snapshot.pendingPermissions.length === 0,
          60_000,
        );
        expect(settled.pendingPermissions).toEqual([]);
        expect(await readAssistantText(harness, agentId)).toContain("Red");
      } finally {
        await closeHarness(harness);
        await model.close();
      }
    },
    TIMEOUT_MS,
  );

  test(
    "ask mode preserves multiline approval details",
    async () => {
      const harness = await createHarness();
      try {
        const agent = await createAgent(harness, "multiline-approval", "ask");
        await harness.client.sendMessage(
          agent.id,
          "Run exactly this bash command: printf 'line one\\nline two\\n'",
        );
        const pending = await harness.client.waitForAgentUpsert(
          agent.id,
          (snapshot) => snapshot.pendingPermissions.length > 0,
          TIMEOUT_MS,
        );
        const permission = pending.pendingPermissions[0];
        if (permission.detail?.type !== "shell") {
          throw new Error("Expected OMP shell permission detail");
        }
        expect(permission.detail.command).toContain("line one");
        expect(permission.detail.command).toContain("line two");
        await harness.client.respondToPermission(agent.id, permission.id, {
          behavior: "allow",
        });
        expect((await harness.client.waitForFinish(agent.id, TIMEOUT_MS)).status).toBe("idle");
        const output = completedTools(
          await timeline(harness.client, agent.id),
          SHELL_TOOL_PATTERN,
        ).map(toolResult);
        expect(output.join("\n")).toContain("line one");
        expect(output.join("\n")).toContain("line two");
      } finally {
        await closeHarness(harness);
      }
    },
    TIMEOUT_MS,
  );

  test(
    "active steer and interrupt",
    async () => {
      const harness = await createHarness();
      try {
        const agent = await createAgent(harness, "interrupt-steer");
        await harness.client.sendMessage(
          agent.id,
          "Run exactly this bash command: sleep 30; printf 'SHOULD_NOT_FINISH\\n'",
        );
        await harness.client.waitForAgentUpsert(
          agent.id,
          (snapshot) => snapshot.status === "running",
          TIMEOUT_MS,
        );
        await harness.client.sendMessage(
          agent.id,
          "/steer stop sleeping and run exactly this bash command: printf 'OMP_ACTIVE_STEER\\n'",
        );
        expect((await harness.client.waitForFinish(agent.id, TIMEOUT_MS)).status).toBe("idle");
        let items = await timeline(harness.client, agent.id);
        expect(completedTools(items, SHELL_TOOL_PATTERN).map(toolResult).join("\n")).toContain(
          "OMP_ACTIVE_STEER",
        );

        await harness.client.sendMessage(
          agent.id,
          "Run exactly this bash command: sleep 30; printf 'LATE\\n'",
        );
        await harness.client.waitForAgentUpsert(
          agent.id,
          (snapshot) => snapshot.status === "running",
          TIMEOUT_MS,
        );
        await harness.client.cancelAgent(agent.id);
        expect((await harness.client.waitForFinish(agent.id, TIMEOUT_MS)).status).not.toBe(
          "running",
        );
        items = await timeline(harness.client, agent.id);
        expect(
          completedTools(items, SHELL_TOOL_PATTERN).some((call) =>
            toolResult(call).includes("LATE"),
          ),
        ).toBe(false);
      } finally {
        await closeHarness(harness);
      }
    },
    TIMEOUT_MS,
  );

  test(
    "todo lifecycle",
    async () => {
      const harness = await createHarness();
      try {
        const agent = await createAgent(harness, "todo-lifecycle");
        const items = await promptAndFinish(
          harness,
          agent.id,
          "Create exactly these two todos in order: verify first child, verify second child. Complete both, without spawning a task.",
        );
        const snapshots = items.filter((item) => item.type === "todo").map((item) => item.items);
        const hasFreshPair = (snapshot: { completed: boolean }[]): boolean =>
          snapshot.length === 2 && snapshot.every((entry) => !entry.completed);
        expect(snapshots.some(hasFreshPair)).toBe(true);
        expect(snapshots.at(-1)).toEqual([
          { text: "verify first child", completed: true },
          { text: "verify second child", completed: true },
        ]);
      } finally {
        await closeHarness(harness);
      }
    },
    TIMEOUT_MS,
  );

  test(
    "subagent lifecycle streams descriptors and timeline on the parent",
    async () => {
      const harness = await createHarness();
      try {
        const parent = await createAgent(harness, "subagent-track");
        const run = harness.client.sendMessage(
          parent.id,
          "Use task to create exactly one child named TrackChild. It must run exactly this bash command: printf 'TRACK_CHILD_OK\\n'. Wait for it.",
        );
        const started = await waitForProviderSubagent(harness.client, parent.id, "running");
        expect(started.parentAgentId).toBe(parent.id);
        await run;
        expect((await harness.client.waitForFinish(parent.id, TIMEOUT_MS)).status).toBe("idle");
        const { subagents } = await harness.client.listProviderSubagents(parent.id);
        expect(subagents).toHaveLength(1);
        expect(subagents[0].status).toBe("completed");
        const childTimeline = await harness.client.fetchProviderSubagentTimeline(
          parent.id,
          subagents[0].id,
          {
            direction: "tail",
            limit: 0,
          },
        );
        expect(childTimeline.rows.length).toBeGreaterThan(0);
        const childToolOutput = childTimeline.rows
          .map((row) => row.item)
          .filter((item) => item.type === "tool_call")
          .map(toolResult)
          .join("\n");
        expect(childToolOutput).toContain("TRACK_CHILD_OK");
      } finally {
        await closeHarness(harness);
      }
    },
    TIMEOUT_MS,
  );

  test(
    "a completed child imports as a normal promptable OMP agent",
    async () => {
      const harness = await createHarness();
      try {
        const parent = await createAgent(harness, "child-import");
        await promptAndFinish(
          harness,
          parent.id,
          "Use task to create exactly one child named ImportChild. It must run exactly this bash command: printf 'IMPORT_CHILD_DONE\\n'. Wait for it.",
        );
        const completedChild = await waitForProviderSubagent(
          harness.client,
          parent.id,
          "completed",
        );
        expect(completedChild.parentAgentId).toBe(parent.id);
        const recent = await harness.client.fetchRecentProviderSessions({
          cwd: harness.cwd,
          providers: ["omp"],
        });
        const childSession = recent.entries.find(
          (entry) =>
            entry.providerId === "omp" &&
            (path.basename(entry.providerHandleId) === `${completedChild.id}.jsonl` ||
              entry.title?.includes("ImportChild") ||
              entry.firstPromptPreview?.includes("ImportChild") ||
              entry.lastPromptPreview?.includes("IMPORT_CHILD_DONE")),
        );
        if (!childSession) {
          throw new Error("Expected completed OMP child session to be importable");
        }
        const imported = await harness.client.importAgent({
          provider: "omp",
          sessionId: childSession.providerHandleId,
          cwd: harness.cwd,
        });
        expect(imported.id).not.toBe(parent.id);
        const items = await promptAndFinish(
          harness,
          imported.id,
          "Run exactly this bash command: printf 'IMPORTED_CHILD_RESUMED\\n'",
        );
        expect(completedTools(items, SHELL_TOOL_PATTERN).map(toolResult).join("\n")).toContain(
          "IMPORTED_CHILD_RESUMED",
        );
      } finally {
        await closeHarness(harness);
      }
    },
    TIMEOUT_MS,
  );

  test(
    "native Paseo host tools execute through RPC-UI",
    async () => {
      const harness = await createHarness();
      try {
        const agent = await createAgent(harness, "native-host-tool");
        const items = await promptAndFinish(
          harness,
          agent.id,
          "Use the Paseo host tool list_agents exactly once. Find the agent titled native-host-tool in the result, then reply exactly HOST_TOOL_OK:<its id>.",
        );
        // `list_agents` is a core tool, loaded up front. A model that also treats it as a mounted
        // `bash` command or reaches it from `eval` still dispatches it through the host tool.
        const entries = await ompSessionEntries(harness, agent.id);
        expect(hostToolDispatches(entries, "list_agents")).toBe(1);
        expect(
          items
            .filter((item) => item.type === "assistant_message")
            .map((item) => item.text.trim())
            .join("")
            .replace(/\s/g, ""),
        ).toContain(`HOST_TOOL_OK:${agent.id}`);
      } finally {
        await closeHarness(harness);
      }
    },
    TIMEOUT_MS,
  );

  test(
    "a discoverable Paseo host tool executes on demand",
    async (context) => {
      await skipUnlessOmpLoadsToolsOnDemand(context);
      const harness = await createHarness();
      try {
        const agent = await createAgent(harness, "discoverable-host-tool");
        const items = await promptAndFinish(
          harness,
          agent.id,
          "Use the Paseo host tool list_workspaces exactly once. Find the workspace whose cwd ends with the basename of your current working directory, then reply exactly WORKSPACE_OK:<its id>.",
        );
        const entries = await ompSessionEntries(harness, agent.id);
        expect(firstRequestToolNames(entries)).not.toContain("list_workspaces");
        expect(hostToolDispatches(entries, "list_workspaces")).toBeGreaterThanOrEqual(1);
        expect(
          items
            .filter((item) => item.type === "assistant_message")
            .map((item) => item.text)
            .join("")
            .replace(/\s/g, ""),
        ).toMatch(/WORKSPACE_OK:wks_[0-9a-f]+/);
      } finally {
        await closeHarness(harness);
      }
    },
    TIMEOUT_MS,
  );

  test(
    "a compaction shows as a compaction row after a daemon restart",
    async () => {
      const harness = await createHarness();
      let restarted: TestPaseoDaemon | null = null;
      let restartedClient: DaemonClient | null = null;
      try {
        const agent = await createAgent(harness, "compact-restart");
        await promptAndFinish(
          harness,
          agent.id,
          `${compactionFiller()}\n\nReply exactly OMP_COMPACT_FIRST`,
        );
        await promptAndFinish(harness, agent.id, "Reply exactly OMP_COMPACT_SECOND");
        await harness.client.sendMessage(agent.id, "/compact");
        await harness.client.waitForFinish(agent.id, TIMEOUT_MS);
        await promptAndFinish(harness, agent.id, "Reply exactly OMP_COMPACT_THIRD");

        await harness.client.close();
        await harness.daemon.close();
        restarted = await createTestPaseoDaemon({
          agentClients: createRealProviderClients(["omp"], pino({ level: "silent" })),
          providerOverrides: { omp: { enabled: true } },
          logger: pino({ level: "silent" }),
          paseoHomeRoot: harness.paseoHomeRoot,
          workDir: harness.workDir,
          cleanup: false,
        });
        restartedClient = new DaemonClient({ url: `ws://127.0.0.1:${restarted.port}/ws` });
        await restartedClient.connect();
        await restartedClient.fetchAgents({ subscribe: {} });
        const replayed = await timeline(restartedClient, agent.id);

        expect(
          latestTools(replayed)
            .map(toolResult)
            .filter((text) => text.includes("Unsupported history record")),
        ).toEqual([]);
        expect(replayed.filter((item) => item.type === "compaction")).toEqual([
          expect.objectContaining({ type: "compaction", status: "completed" }),
        ]);
      } finally {
        await restartedClient?.close().catch(() => undefined);
        await restarted?.close().catch(() => undefined);
        await closeHarness(harness);
      }
    },
    TIMEOUT_MS,
  );

  test(
    "native branch rewinds conversation history and keeps the session usable",
    async () => {
      const harness = await createHarness();
      try {
        const agent = await createAgent(harness, "native-branch");
        await promptAndFinish(harness, agent.id, "Reply exactly OMP_BRANCH_FIRST");
        await promptAndFinish(harness, agent.id, "Reply exactly OMP_BRANCH_REMOVED");
        const before = await timeline(harness.client, agent.id);
        const firstMessage = before.find(
          (item) => item.type === "user_message" && item.text.includes("OMP_BRANCH_FIRST"),
        );
        if (firstMessage?.type !== "user_message" || !firstMessage.messageId) {
          throw new Error("Expected the first OMP prompt to have a provider message id");
        }

        await harness.client.rewindAgent(agent.id, firstMessage.messageId, "conversation");
        const after = await timeline(harness.client, agent.id);
        expect(
          after.some(
            (item) => item.type === "user_message" && item.text.includes("OMP_BRANCH_REMOVED"),
          ),
        ).toBe(false);

        const continued = await promptAndFinish(
          harness,
          agent.id,
          "Reply exactly OMP_BRANCH_CONTINUED",
        );
        expect(
          continued
            .filter((item) => item.type === "assistant_message")
            .map((item) => item.text)
            .join(""),
        ).toContain("OMP_BRANCH_CONTINUED");
      } finally {
        await closeHarness(harness);
      }
    },
    TIMEOUT_MS,
  );
});
