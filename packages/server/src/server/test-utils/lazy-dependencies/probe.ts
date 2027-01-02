// Boots a daemon in a fresh process, then makes the first use of each deferred dependency twice at
// once. Prints which of those packages were loaded after boot and after each use.
//
// argv: none. Run with `--import ./record-module-urls.mjs --import tsx`.
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import pino from "pino";

import { getStructuredAgentResponse } from "../../agent/agent-response-loop.js";
import { connectMcpServer } from "../../agent/mcp-client-connection.js";
import { ClaudeAgentClient } from "../../agent/providers/claude/agent.js";
import { discoverClaudeModels } from "../../agent/providers/claude/model-discovery.js";
import { parseOmpHtmlForm } from "../../agent/providers/omp/html-form.js";
import { structuredOutput } from "../../agent/providers/opencode/v2/structured-output.js";
import { renderPairingQr } from "../../pairing-qr.js";
import { OpenAITTS } from "../../speech/providers/openai/tts.js";
import { createTestAgentClients } from "../fake-agent-client.js";
import { ownerRequest } from "../owner-request.js";
import { createTestPaseoDaemon } from "../paseo-daemon.js";
import {
  DEFERRED_DEPENDENCIES,
  type DeferredDependency,
  type FirstUse,
  type LazyDependencyReport,
} from "./report.js";

declare const resolvedModuleUrls: Set<string>;

const logger = pino({ level: "silent" });
const fakeClaude = fileURLToPath(new URL("./fake-claude-cli.mjs", import.meta.url));
const echoMcpServer = fileURLToPath(
  new URL("../../../../scripts/mcp-echo-test-server.mjs", import.meta.url),
);

function loadedDependencies(): DeferredDependency[] {
  const urls = [...resolvedModuleUrls];
  return DEFERRED_DEPENDENCIES.filter((dependency) =>
    urls.some((url) => url.includes(`/node_modules/${dependency}/`)),
  );
}

const report: LazyDependencyReport = { atBoot: [], firstUses: {} };

async function firstUse(name: string, run: () => Promise<unknown>): Promise<void> {
  const before = new Set(loadedDependencies());
  const results = await Promise.all([run(), run()]);
  const loaded = loadedDependencies().filter((dependency) => !before.has(dependency));
  report.firstUses[name] = { loaded, results } satisfies FirstUse;
}

const speechServer = createServer((_request, response) => {
  response.setHeader("content-type", "audio/pcm");
  response.end(Buffer.from([1, 0, 2, 0]));
});
speechServer.listen(0, "127.0.0.1");
await once(speechServer, "listening");
const speechBaseUrl = `http://127.0.0.1:${(speechServer.address() as AddressInfo).port}/v1`;

// Claude and OMP stay the real providers; Codex is faked so the timeline has an agent to search.
const daemon = await createTestPaseoDaemon({
  agentClients: { codex: createTestAgentClients().codex! },
  openai: {
    stt: { apiKey: "sk-test" },
    dictationStt: { apiKey: "sk-test" },
    tts: { apiKey: "sk-test", baseUrl: speechBaseUrl },
  },
  speech: {
    providers: {
      dictationStt: { provider: "openai", explicit: true, enabled: true },
      voiceTurnDetection: { provider: "local", explicit: true, enabled: false },
      voiceStt: { provider: "openai", explicit: true, enabled: true },
      voiceTts: { provider: "openai", explicit: true, enabled: true },
    },
  },
});
report.atBoot = loadedDependencies();

const claude = new ClaudeAgentClient({
  logger,
  runtimeSettings: { command: { mode: "replace", argv: [process.execPath, fakeClaude] } },
});
const claudeSession = await claude.createSession({ provider: "claude", cwd: tmpdir() });

await firstUse("claude", async () => {
  const [commands, discovery] = await Promise.all([
    claudeSession.listCommands!(),
    discoverClaudeModels({ resolveBinary: async () => fakeClaude, env: process.env }),
  ]);
  return {
    command: commands.some((command) => command.name === "fake-command"),
    models: discovery.models.map((model) => model.value),
  };
});
await claudeSession.close();

const tts = new OpenAITTS(
  { apiKey: "sk-test", baseUrl: speechBaseUrl, model: "tts-1", voice: "alloy" },
  logger,
);
await firstUse("openai speech", async () => {
  const { stream } = await tts.synthesizeSpeech("hello");
  return Buffer.concat(await stream.toArray()).length;
});

await firstUse("pairing QR", async () => {
  const qr = await renderPairingQr("https://app.paseo.sh/#offer=test");
  return qr.split("\n").length > 10;
});

await firstUse("structured response", () =>
  getStructuredAgentResponse({
    caller: async () => '{"title":"done"}',
    prompt: "name it",
    schema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
  }),
);

await firstUse("OpenCode structured output", async () => structuredOutput(true).schema);

const agent = await daemon.daemon.agentManager.createAgent(
  { provider: "codex", cwd: daemon.workDir },
  undefined,
  { workspaceId: undefined },
);
await daemon.daemon.agentManager.appendTimelineItem(agent.id, {
  type: "assistant_message",
  text: "**needle** and `needle`",
});
await firstUse("timeline search", async () => {
  const result = await daemon.daemon.agentManager.searchTimeline(agent.id, { query: "needle" });
  return result.locations.map((location) => location.count);
});

await firstUse("OMP form", async () => {
  const form = parseOmpHtmlForm('<form><input type="text" name="answer"></form>');
  return form.fields.map((field) => field.name);
});

await firstUse("MCP client", async () => {
  const connection = await connectMcpServer({
    config: { type: "stdio", command: process.execPath, args: [echoMcpServer] },
    cwd: tmpdir(),
    env: process.env,
    clientName: "lazy-dependencies",
  });
  try {
    const result = await connection.callTool("paseo_roundtrip_text", { text: "hi" });
    return result.content;
  } finally {
    await connection.close();
  }
});

await firstUse("MCP server", async () => {
  const response = await fetch(`http://127.0.0.1:${daemon.port}/_internal/mcp/agents`, {
    ...ownerRequest(daemon.ownerEndpoint!),
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "lazy-dependencies", version: "1.0.0" },
      },
    }),
  });
  const body = await response.text();
  return { status: response.status, initialized: body.includes('"serverInfo"') };
});

speechServer.close();
await daemon.close();
process.stdout.write(`\n${JSON.stringify(report)}\n`, () => process.exit(0));
