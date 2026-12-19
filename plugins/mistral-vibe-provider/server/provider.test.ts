import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import type { ProviderEvent, ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it } from "vitest";
import { createMistralVibeProvider } from "./provider.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

interface FakeVibeScriptOptions {
  sessionId?: string;
  modes?: unknown;
  configOptions?: unknown;
  logRequests?: boolean;
  onSessionNewBody?: string;
  onPromptBody?: string;
}

function createFakeVibeScript(options: FakeVibeScriptOptions = {}): string {
  const sessionId = options.sessionId ?? "vibe-session-1";
  return `
    const fs = require("node:fs");
    const path = require("node:path");
    const { createInterface } = require("node:readline");
    const logFile = path.join(__dirname, "capture.ndjson");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    const modes = ${JSON.stringify(options.modes ?? null)};
    const configOptions = ${JSON.stringify(options.configOptions ?? [])};
    createInterface({ input: process.stdin }).on("line", (line) => {
      const message = JSON.parse(line);
      if (${JSON.stringify(Boolean(options.logRequests))}) {
        fs.appendFileSync(logFile, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
      }
      if (message.method === "initialize") {
        send({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: message.params.protocolVersion,
            agentCapabilities: { loadSession: true },
          },
        });
      } else if (message.method === "session/new") {
        send({
          jsonrpc: "2.0",
          id: message.id,
          result: { sessionId: ${JSON.stringify(sessionId)}, modes, configOptions },
        });
        ${options.onSessionNewBody ?? 'send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "' + sessionId + '", update: { sessionUpdate: "available_commands_update", availableCommands: [] } } });'}
      } else if (message.method === "session/prompt") {
        const sessionId = message.params.sessionId;
        ${options.onPromptBody ?? 'send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });'}
      } else if (message.method === "session/set_config_option") {
        throw new Error("Unexpected session/set_config_option during discovery");
      } else if (message.method === "session/close") {
        send({ jsonrpc: "2.0", id: message.id, result: {} });
      }
    });
  `;
}

async function launchAgent(source: string): Promise<{
  directory: string;
  launch: ProviderLaunch;
}> {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-mistral-vibe-acp-"));
  directories.push(directory);
  const executable = path.join(directory, "vibe-acp.cjs");
  await writeFile(executable, source);
  return {
    directory,
    launch: {
      command: process.execPath,
      args: [executable],
      env: {},
    },
  };
}

function isCatalogEvent(
  event: ProviderEvent,
): event is Extract<ProviderEvent, { type: "catalog" }> {
  return event.type === "catalog";
}

function isSessionOpened(event: ProviderEvent): boolean {
  return event.type === "session.opened";
}

function isSessionReady(event: ProviderEvent): boolean {
  return event.type === "session.ready";
}

function isTurnCompleted(event: ProviderEvent): boolean {
  return event.type === "session.turn" && event.state === "completed";
}

describe("createMistralVibeProvider", () => {
  it("registers default-on mistral-vibe provider with vibe-acp command and on_demand catalog", () => {
    const provider = createMistralVibeProvider();
    expect(provider.id).toBe("mistral-vibe");
    expect(provider.label).toBe("Mistral Vibe");
    expect(provider.command).toEqual(["vibe-acp"]);
    expect(provider.catalogRefresh).toBe("on_demand");
    expect(provider.requiresConfiguration).toBeUndefined();
    expect(provider.launchWrap).toBe(true);
  });

  it("folds mode metadata into the catalog cache key", async () => {
    const { launch } = await launchAgent("");
    const options = { scope: "global" as const, force: false, launch };
    const bare = runAcpProvider({
      id: "mistral-vibe",
      label: "Mistral Vibe",
      command: ["vibe-acp"],
    });
    const baseKey = await bare.getCatalogCacheKey!(options);
    const key = await createMistralVibeProvider().getCatalogCacheKey!(options);
    expect(key).toBeDefined();
    expect(key).not.toBe(baseKey);
    expect(await createMistralVibeProvider().getCatalogCacheKey!(options)).toBe(key);
  });

  it("decorates modes, reads _meta.thinking_levels without cycling models, waits for initial commands, and advertises elicitation", async () => {
    const modes = {
      currentModeId: "accept-edits",
      availableModes: [
        { id: "ask", name: "Ask", description: "Ask before running tools" },
        { id: "accept-edits", name: "Accept Edits", description: "Approve file edits" },
        { id: "smart-approve", name: "Smart Approve", description: "Classifier approval" },
        { id: "auto-approve", name: "Auto Approve", description: "Approve all tools" },
      ],
    };
    const configOptions = [
      {
        id: "mode",
        name: "Session Mode",
        category: "mode",
        type: "select",
        currentValue: "accept-edits",
        options: modes.availableModes.map((mode) => ({
          value: mode.id,
          name: mode.name,
          description: mode.description,
        })),
      },
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "devstral-2",
        options: [
          {
            value: "devstral-2",
            name: "Devstral 2",
            description: "mistralai/devstral-2",
            _meta: { thinking_levels: ["low", "high", "max"] },
          },
          {
            value: "devstral-small",
            name: "Devstral Small",
            description: "mistralai/devstral-small",
            _meta: { thinking_levels: ["off", "high"] },
          },
          {
            value: "non-thinking",
            name: "Plain",
            _meta: { thinking_levels: [] },
          },
        ],
      },
      {
        id: "thinking",
        name: "Thinking",
        category: "thought_level",
        type: "select",
        currentValue: "max",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
          { value: "max", name: "Max" },
        ],
      },
    ];
    const { directory, launch } = await launchAgent(
      createFakeVibeScript({
        sessionId: "vibe-session-1",
        modes,
        configOptions,
        logRequests: true,
        onSessionNewBody: `
          const commandsGate = path.join(__dirname, "release-commands.flag");
          const gateTimer = setInterval(() => {
            if (!fs.existsSync(commandsGate)) return;
            clearInterval(gateTimer);
            send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "vibe-session-1",
                update: {
                  sessionUpdate: "available_commands_update",
                  availableCommands: [
                    { name: "compact", description: "Compact conversation" },
                    { name: "help", description: "Show help" },
                    { name: "my-custom-skill", description: "Run custom skill" },
                  ],
                },
              },
            });
          }, 10);
        `,
      }),
    );

    const provider = createMistralVibeProvider({ initialCommandsTimeoutMs: 10_000 });
    const connection = await provider.connect({
      launch: { ...launch, env: { ...launch.env } },
      versions: [1],
      capabilities: ["prompt.message", "prompt.command", "session.configure", "permission"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    try {
      await connection.send({ type: "catalog", requestId: "catalog-1", cwd: directory });
      await expect.poll(() => events.find(isCatalogEvent), { timeout: 5_000 }).toBeDefined();
      const catalogEvent = events.find(isCatalogEvent)!;

      expect(catalogEvent.catalog.modes).toEqual([
        {
          id: "ask",
          label: "Ask",
          description: "Ask before running tools",
          permissionTier: "safe",
          colorTier: "safe",
          icon: "Shield",
        },
        {
          id: "accept-edits",
          label: "Accept Edits",
          description: "Approve file edits",
          permissionTier: "moderate",
          colorTier: "moderate",
          icon: "ShieldPlus",
        },
        {
          id: "smart-approve",
          label: "Smart Approve",
          description: "Classifier approval",
          permissionTier: "moderate",
          colorTier: "moderate",
          icon: "ShieldCheck",
        },
        {
          id: "auto-approve",
          label: "Auto Approve",
          description: "Approve all tools",
          permissionTier: "dangerous",
          colorTier: "dangerous",
          isUnattended: true,
          icon: "ShieldOff",
        },
      ]);

      expect(catalogEvent.catalog.models).toEqual([
        {
          id: "devstral-2",
          label: "Devstral 2",
          description: "mistralai/devstral-2",
          metadata: { thinking_levels: ["low", "high", "max"] },
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "high", label: "High" },
            { id: "max", label: "Max", isDefault: true },
          ],
          defaultThinkingOptionId: "max",
        },
        {
          id: "devstral-small",
          label: "Devstral Small",
          description: "mistralai/devstral-small",
          metadata: { thinking_levels: ["off", "high"] },
          thinkingOptions: [
            { id: "off", label: "Off" },
            { id: "high", label: "High" },
          ],
          defaultThinkingOptionId: undefined,
        },
        {
          id: "non-thinking",
          label: "Plain",
          metadata: { thinking_levels: [] },
          thinkingOptions: [],
          defaultThinkingOptionId: undefined,
        },
      ]);

      await connection.send({
        type: "session.open",
        requestId: "open-1",
        sessionId: "paseo-vibe-1",
        config: {
          cwd: directory,
          env: {},
          mcpServers: {},
          settings: {},
          persist: false,
        },
        history: "skip",
      });
      await expect.poll(() => events.some(isSessionOpened), { timeout: 5_000 }).toBe(true);
      expect(events.some(isSessionReady)).toBe(false);
      await writeFile(path.join(directory, "release-commands.flag"), "");
      await expect.poll(() => events.some(isSessionReady), { timeout: 5_000 }).toBe(true);

      const commandsIndex = events.findIndex((event) => event.type === "session.commands");
      const readyIndex = events.findIndex((event) => event.type === "session.ready");
      expect(commandsIndex).toBeGreaterThanOrEqual(0);
      expect(readyIndex).toBeGreaterThan(commandsIndex);

      const commandsEvent = events[commandsIndex];
      if (!commandsEvent || commandsEvent.type !== "session.commands") {
        throw new Error("Expected session.commands event");
      }
      expect(commandsEvent.commands).toEqual([
        { name: "compact", description: "Compact conversation", kind: "command" },
        { name: "help", description: "Show help", kind: "command" },
        { name: "my-custom-skill", description: "Run custom skill", kind: "skill" },
      ]);

      const captured = (await readFile(path.join(directory, "capture.ndjson"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { method: string; params?: Record<string, unknown> });

      const initCall = captured.find((entry) => entry.method === "initialize");
      expect(initCall?.params?.clientCapabilities).toMatchObject({
        elicitation: { form: {} },
      });
      expect(captured.some((entry) => entry.method === "session/set_config_option")).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it("accumulates appended shell output chunks from vibe-acp without dropping earlier output", async () => {
    const { directory, launch } = await launchAgent(
      createFakeVibeScript({
        sessionId: "vibe-shell-1",
        modes: {
          currentModeId: "auto-approve",
          availableModes: [{ id: "auto-approve", name: "Auto Approve" }],
        },
        onPromptBody: `
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "bash-1",
                title: "bash",
                kind: "execute",
                status: "in_progress",
                rawInput: { command: "printf 'line1\\n'; sleep 0.2; printf 'line2\\n'" },
              },
            },
          });
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "bash-1",
                kind: "execute",
                status: "in_progress",
                content: [{ type: "content", content: { type: "text", text: "line1\\n" } }],
              },
            },
          });
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "bash-1",
                kind: "execute",
                status: "in_progress",
                content: [{ type: "content", content: { type: "text", text: "line2\\n" } }],
              },
            },
          });
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "bash-1",
                kind: "execute",
                status: "in_progress",
                // Non-content status/title update must not duplicate the last chunk.
                title: "Running bash",
              },
            },
          });
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "bash-1",
                kind: "execute",
                status: "completed",
                content: null,
                rawOutput: {
                  stdout: "final transcript\\n",
                  stderr: "",
                  output: "final transcript\\n",
                  truncated: false,
                },
              },
            },
          });
          send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
        `,
      }),
    );

    const provider = createMistralVibeProvider();
    const connection = await provider.connect({
      launch,
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    try {
      await connection.send({
        type: "session.open",
        requestId: "open-shell",
        sessionId: "paseo-shell-1",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
        history: "skip",
      });
      await expect.poll(() => events.some(isSessionReady), { timeout: 5_000 }).toBe(true);

      await connection.send({
        type: "session.prompt",
        sessionId: "paseo-shell-1",
        prompt: {
          clientMessageId: "msg-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "run shell" }] },
        },
      });
      await expect.poll(() => events.some(isTurnCompleted), { timeout: 5_000 }).toBe(true);

      const shellOutputs = events
        .filter(
          (event): event is Extract<ProviderEvent, { type: "timeline.item" }> =>
            event.type === "timeline.item" &&
            event.item.type === "tool_call" &&
            event.item.callId === "bash-1" &&
            event.item.detail.type === "shell",
        )
        .map((event) => ({
          status: event.item.type === "tool_call" ? event.item.status : undefined,
          output:
            event.item.type === "tool_call" && event.item.detail.type === "shell"
              ? event.item.detail.output
              : undefined,
        }));

      expect(shellOutputs).toEqual([
        { status: "running", output: undefined },
        { status: "running", output: "line1\n" },
        { status: "running", output: "line1\nline2\n" },
        { status: "running", output: "line1\nline2\n" },
        { status: "completed", output: "final transcript\n" },
      ]);
    } finally {
      await connection.close();
    }
  });
});
