import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
} from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createAntigravityProvider,
  normalizeAntigravityListedCwd,
  wrapListedSessionCwdConnection,
  type ListedCwdStatResult,
} from "./provider.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

async function launchAgent(source: string) {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-acp-"));
  directories.push(directory);
  const executable = path.join(directory, "agy.cjs");
  await writeFile(executable, source);
  return {
    directory,
    executable,
    launch: {
      command: process.execPath,
      args: [executable, "acp"],
      env: { CAPTURE: path.join(directory, "requests.ndjson") },
    },
  };
}

it("uses clean agy acp command without --disable-telemetry and on_demand catalog refresh", () => {
  const provider = createAntigravityProvider();
  expect(provider.command).toEqual(["agy", "acp"]);
  expect(provider.catalogRefresh).toBe("on_demand");
});

it("rejects agy versions older than 1.5.1 without spawning agy acp", async () => {
  const { launch } = await launchAgent(`
    const { appendFileSync } = require("node:fs");
    appendFileSync(process.env.CAPTURE, JSON.stringify(process.argv.slice(2)) + "\\n");
    if (process.argv.includes("acp")) process.exit(1);
    if (process.argv.includes("--version")) console.log("1.5.0");
  `);
  const provider = createAntigravityProvider();
  expect(await provider.status!({ launch })).toEqual({
    available: false,
    diagnostic: [
      "Antigravity CLI 1.5.0 is older than 1.5.1. Update Antigravity CLI to 1.5.1 or later (earlier versions restrict model access for ACP clients).",
      "SSH session: no",
      "Sign-in: can differ from agy over SSH",
    ].join("\n"),
  });
  const invocations = (await readFile(launch.env.CAPTURE, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  expect(invocations).toHaveLength(1);
  expect(invocations[0]).toContain("--version");
  expect(invocations[0]).not.toContain("acp");
});

it("memoizes agy --version by binary stat across repeated status() checks", async () => {
  const { executable, launch } = await launchAgent(`
    const { appendFileSync } = require("node:fs");
    appendFileSync(process.env.CAPTURE, JSON.stringify(process.argv.slice(2)) + "\\n");
    if (process.argv.includes("--version")) console.log("1.5.18");
  `);
  const provider = createAntigravityProvider();
  expect(await provider.status!({ launch })).toMatchObject({ available: true });
  expect(await provider.status!({ launch })).toMatchObject({ available: true });
  const beforeModify = (await readFile(launch.env.CAPTURE, "utf8")).trim().split("\n");
  expect(beforeModify).toHaveLength(1);

  // Modifying the binary invalidates the stat-keyed memoization.
  await writeFile(
    executable,
    `
    const { appendFileSync } = require("node:fs");
    appendFileSync(process.env.CAPTURE, JSON.stringify(process.argv.slice(2)) + "\\n");
    if (process.argv.includes("--version")) console.log("1.5.0");
  `,
  );
  expect(await provider.status!({ launch })).toMatchObject({
    available: false,
    diagnostic: expect.stringContaining("1.5.0 is older than 1.5.1"),
  });
  const afterModify = (await readFile(launch.env.CAPTURE, "utf8")).trim().split("\n");
  expect(afterModify).toHaveLength(2);
});

const versionedCliAgent = `
  if (process.argv.includes("--version")) {
    console.log("1.5.18");
    process.exit(0);
  }
  process.exit(1);
`;

describe("diagnostic", () => {
  it("says agy runs outside an SSH session when the daemon has no SSH variables", async () => {
    const { launch } = await launchAgent(versionedCliAgent);
    expect(await createAntigravityProvider().status!({ launch })).toEqual({
      available: true,
      diagnostic: "SSH session: no\nSign-in: can differ from agy over SSH",
    });
  });

  it.each(["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"])(
    "says agy runs in an SSH session when the daemon has %s",
    async (variable) => {
      const { launch } = await launchAgent(versionedCliAgent);
      const env = { ...launch.env, [variable]: "set" };
      expect(await createAntigravityProvider().status!({ launch: { ...launch, env } })).toEqual({
        available: true,
        diagnostic: `SSH session: yes (${variable})\nSign-in: can differ from agy outside SSH`,
      });
    },
  );

  it("says whether agy runs in an SSH session when --version fails", async () => {
    const { launch } = await launchAgent(`process.exit(1);`);
    const env = { ...launch.env, SSH_CONNECTION: "set" };
    expect(await createAntigravityProvider().status!({ launch: { ...launch, env } })).toEqual({
      available: false,
      diagnostic: [
        "Antigravity CLI did not report its version. Install Antigravity 1.5.1 or later.",
        "SSH session: yes (SSH_CONNECTION)",
        "Sign-in: can differ from agy outside SSH",
      ].join("\n"),
    });
  });
});

it("publishes Antigravity skills separately from built-in commands", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (method === "initialize") {
        send({ id, result: { protocolVersion: 1 } });
      }
      if (method === "session/new") {
        send({ id, result: { sessionId: "native", modes: {
          currentModeId: "default", availableModes: [{ id: "default", name: "Default" }],
        } } });
        send({ method: "session/update", params: { sessionId: "native", update: {
          sessionUpdate: "available_commands_update",
          availableCommands: ["goal", "compact", "schedule", "browser", "plan", "grill-me",
            "teamwork", "learn", "boost", "agy-customizations", "antigravity-guide", "diagnose"]
            .map(name => ({ name, description: name })),
        } } });
      }
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: [],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "new",
      sessionId: "test",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect
      .poll(() =>
        events.find(
          (event) => event.type === "session.commands" || event.type === "request.failed",
        ),
      )
      .toMatchObject({ type: "session.commands" });
    await expect
      .poll(() => events.find((event) => event.type === "session.commands")?.commands)
      .toEqual([
        ...[
          "goal",
          "compact",
          "schedule",
          "browser",
          "plan",
          "grill-me",
          "teamwork",
          "learn",
          "boost",
        ].map((name) => ({ name, description: name, kind: "command" })),
        ...["agy-customizations", "antigravity-guide", "diagnose"].map((name) => ({
          name,
          description: name,
          kind: "skill",
        })),
      ]);
  } finally {
    await connection.close();
  }
});

it.each([true, false])(
  "loads a saved stream-JSON session with ACP system prompt support %s",
  async (supportsSystemPrompt) => {
    const { directory, launch } = await launchAgent(`
      if (process.argv.includes("--version")) {
        console.log("1.5.18");
        process.exit(0);
      }
      const { appendFileSync } = require("node:fs");
      const { createInterface } = require("node:readline");
      const configOptions = [
        { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon",
          options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }, { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" }, { value: "gemini-4-neon-high", name: "Gemini 4 Neon High" }] },
        { id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: "low",
          options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
        { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "accept-edits",
          options: [{ value: "default", name: "Default" }, { value: "accept-edits", name: "Accept edits" }] },
      ];
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      createInterface({ input: process.stdin }).on("line", (line) => {
        appendFileSync(process.env.CAPTURE, line + "\\n");
        const { id, method, params } = JSON.parse(line);
        switch (method) {
          case "initialize":
            send({ id, result: { protocolVersion: 1, agentCapabilities: {
              loadSession: true,
              _meta: { antigravity: { systemPrompt: { append: ${supportsSystemPrompt} } } },
            } } });
            break;
          case "session/load":
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Saved reply" },
            } } });
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "tool_call", toolCallId: "write", name: "write_file", title: "File notes.txt",
              status: "completed", kind: "edit", rawInput: { Path: "/repo/notes.txt", Content: "hello" },
            } } });
            send({ id, result: { configOptions } });
            break;
          case "session/set_config_option":
            configOptions.find(option => option.id === params.configId).currentValue = params.value;
            send({ id, result: { configOptions } });
            break;
          case "session/close":
            send({ id, result: {} });
            break;
        }
      });
    `);
    const provider = createAntigravityProvider();
    expect(await provider.status!({ launch })).toMatchObject({ available: true });
    const connection = await provider.connect({
      launch,
      clientInfo: { name: "paseo", title: "Paseo", version: "0.17.5" },
      versions: [1],
      capabilities: ["session.configure", "session.persistence"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "restore",
        sessionId: "test",
        history: "replay",
        persistence: { version: 1, data: { conversationId: "saved-conversation" } },
        config: {
          cwd: directory,
          model: "gemini-3.8-flash-high",
          mode: "full-access",
          systemPrompt: "A test system instruction",
          env: {},
          mcpServers: {},
          settings: {},
          persist: true,
        },
      });
      await expect
        .poll(
          () =>
            events.find(
              (event) => event.type === "session.ready" || event.type === "request.failed",
            ),
          { timeout: 3_000 },
        )
        .toMatchObject({ type: "session.ready" });
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.opened",
          persistence: { version: 1, data: { sessionId: "saved-conversation" } },
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          item: expect.objectContaining({ type: "assistant_message", text: "Saved reply" }),
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.config",
          config: expect.objectContaining({
            mode: "full-access",
            modes: expect.arrayContaining([
              expect.objectContaining({ id: "full-access", isUnattended: true }),
            ]),
            model: "gemini-3.8-flash",
            thinkingOption: "high",
          }),
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          item: expect.objectContaining({
            type: "tool_call",
            detail: { type: "write", filePath: "/repo/notes.txt", content: "hello" },
          }),
        }),
      );
      await connection.send({
        type: "session.configure",
        requestId: "native-model",
        sessionId: "test",
        changes: { model: "gemini-4-neon-high" },
      });
      await expect
        .poll(() =>
          events.find(
            (event) =>
              event.type === "session.config" && event.config.model === "gemini-4-neon-high",
          ),
        )
        .toBeDefined();
      const requests = (await readFile(launch.env.CAPTURE, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const initialize = requests.find((request) => request.method === "initialize");
      expect(initialize.params.clientInfo).toEqual({
        name: "paseo",
        title: "Paseo",
        version: "0.17.5",
      });
      const load = requests.find((request) => request.method === "session/load");
      expect(load.params.sessionId).toBe("saved-conversation");
      expect(load.params._meta).toEqual(
        supportsSystemPrompt
          ? { antigravity: { systemPrompt: { append: "A test system instruction" } } }
          : undefined,
      );
    } finally {
      await connection.close();
    }
  },
);

const completedToolCalls = [
  {
    toolCallId: "shell",
    name: "run_command",
    kind: "execute",
    rawInput: {
      CommandLine: "printf test; exit 7",
      WaitMsBeforeAsync: 5000,
      toolSummary: "Run exit code test",
    },
    rawOutput: { output: "Command exited with code 7.\n\nCommand output:\ntest", exit_code: 7 },
  },
  {
    toolCallId: "read",
    name: "read_file",
    kind: "read",
    locations: [{ path: "/repo/probe.txt" }],
    rawInput: { Path: "/repo/probe.txt", StartLine: 2, EndLine: 2 },
  },
  {
    toolCallId: "write",
    name: "write_file",
    kind: "edit",
    locations: [{ path: "/repo/probe.txt" }],
    rawInput: { Path: "/repo/probe.txt", Content: "alpha\nbeta\ngamma\n", Overwrite: true },
    rawOutput: {},
    content: [{ type: "diff", path: "/repo/probe.txt", newText: "alpha\nbeta\ngamma\n" }],
  },
  {
    toolCallId: "edit",
    name: "edit_file",
    kind: "edit",
    locations: [{ path: "/repo/probe.txt" }],
    rawInput: { Path: "/repo/probe.txt", Target: "beta", Replacement: "delta" },
    rawOutput: {},
    content: [
      {
        type: "diff",
        path: "/repo/probe.txt",
        oldText: "alpha\nbeta\ngamma\n",
        newText: "alpha\ndelta\ngamma\n",
      },
    ],
  },
  {
    toolCallId: "web",
    name: "search_web",
    kind: "search",
    rawInput: { query: "IANA example domains" },
  },
  {
    toolCallId: "paseo",
    name: "mcp_paseo_send_agent_prompt",
    kind: "other",
    rawInput: { agentId: "agent-1", prompt: "Hello", toolSummary: "Send message" },
  },
  {
    toolCallId: "mcp",
    name: "mcp_local_tools_echo_message",
    kind: "other",
    rawInput: { message: "hello", toolSummary: "Echo message hello" },
  },
  {
    toolCallId: "ambiguous",
    name: "mcp_paseo_get_agent_status",
    kind: "other",
    rawInput: { agentId: "agent-1", toolSummary: "Get agent status" },
  },
];

it.each(["live", "replay"] as const)(
  "maps Antigravity tool calls in %s timelines",
  async (source) => {
    const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    const tools = ${JSON.stringify(completedToolCalls)};
    const modes = { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] };
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      const update = (update) => send({ method: "session/update", params: { sessionId: params.sessionId ?? "agy-session", update } });
      switch (method) {
        case "initialize":
          send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
          break;
        case "session/new":
          send({ id, result: { sessionId: "agy-session", modes } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
          break;
        case "session/load":
        case "session/prompt":
          for (const { rawOutput, content, ...tool } of tools) {
            const completed = { status: "completed", rawOutput, content };
            if (method === "session/load") {
              update({ sessionUpdate: "tool_call", title: tool.name, ...tool, ...completed });
            } else {
              update({ sessionUpdate: "tool_call", title: tool.name, ...tool, status: "in_progress" });
              update({ sessionUpdate: "tool_call_update", toolCallId: tool.toolCallId, ...completed });
            }
          }
          send({ id, result: method === "session/load" ? { modes } : { stopReason: "end_turn" } });
          break;
        case "session/close":
          send({ id, result: {} });
          break;
      }
    });
  `);
    const connection = await createAntigravityProvider().connect({
      launch,
      versions: [1],
      capabilities: ["session.persistence", "prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open",
        sessionId: "test",
        history: source === "replay" ? "replay" : "skip",
        persistence:
          source === "replay" ? { version: 1, data: { sessionId: "agy-session" } } : undefined,
        config: {
          cwd: directory,
          env: {},
          mcpServers: {
            paseo_get: { type: "stdio", command: "other-server" },
            local_tools: { type: "stdio", command: "echo-mcp" },
          },
          settings: {},
          persist: true,
        },
      });
      await expect
        .poll(
          () =>
            events.find(
              (event) => event.type === "session.ready" || event.type === "request.failed",
            ),
          { timeout: 4_000 },
        )
        .toMatchObject({ type: "session.ready" });
      if (source === "live") {
        await connection.send({
          type: "session.prompt",
          sessionId: "test",
          prompt: {
            clientMessageId: "exercise-tools",
            delivery: "auto",
            input: { type: "message", content: [{ type: "text", text: "Exercise tools" }] },
          },
        });
      }
      const calls = () =>
        events.flatMap((event) =>
          event.type === "timeline.item" && event.item.type === "tool_call" ? [event.item] : [],
        );
      await expect
        .poll(() => calls().filter((call) => call.status === "completed").length)
        .toBe(completedToolCalls.length);
      const completed = Object.fromEntries(calls().map((call) => [call.id, call]));
      expect(completed.shell.detail).toEqual({
        type: "shell",
        command: "printf test; exit 7",
        output: "Command exited with code 7.\n\nCommand output:\ntest",
        exitCode: 7,
      });
      expect(completed.read.detail).toEqual({
        type: "read",
        filePath: "/repo/probe.txt",
        offset: 2,
        limit: 1,
      });
      expect(completed.write.detail).toEqual({
        type: "write",
        filePath: "/repo/probe.txt",
        content: "alpha\nbeta\ngamma\n",
      });
      expect(completed.edit.detail).toEqual({
        type: "edit",
        filePath: "/repo/probe.txt",
        oldString: "alpha\nbeta\ngamma\n",
        newString: "alpha\ndelta\ngamma\n",
      });
      expect(completed.web.detail).toEqual({
        type: "search",
        toolName: "web_search",
        query: "IANA example domains",
      });
      expect(completed.paseo).toMatchObject({
        name: "paseo.send_agent_prompt",
        detail: { type: "unknown", input: { agentId: "agent-1", prompt: "Hello" }, output: null },
      });
      expect(completed.paseo.detail).not.toHaveProperty("input.toolSummary");
      expect(completed.mcp).toMatchObject({
        name: "local_tools.echo_message",
        detail: { type: "unknown", input: { message: "hello" }, output: null },
      });
      expect(completed.mcp.detail).not.toHaveProperty("input.toolSummary");
      expect(completed.ambiguous).toMatchObject({
        name: "mcp_paseo_get_agent_status",
        detail: { type: "unknown", input: { agentId: "agent-1" }, output: null },
      });
      if (source === "live") {
        expect(calls()).toContainEqual(
          expect.objectContaining({
            id: "shell",
            status: "running",
            detail: { type: "shell", command: "printf test; exit 7" },
          }),
        );
      }
    } finally {
      await connection.close();
    }
  },
);

// agy 1.5.14 lists `thought_level` only for the selected model and omits it for Orchestrator.
it("offers each model its own thinking options and opens Orchestrator with its default", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const levels = (...values) => values.map((value) => ({ value, name: value }));
    const thinking = {
      "gemini-4-neon": { currentValue: "high", options: levels("low", "medium", "high", "xhigh") },
      "gemini-4-carbon": { currentValue: "high", options: levels("low", "medium", "high") },
      "claude-opus-5-5": { currentValue: "medium", options: levels("low", "medium", "high") },
    };
    let model = "gemini-4-neon";
    const configOptions = () => [
      { id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
      ] },
      ...(thinking[model] ? [{ id: "thought_level", name: "Thinking", category: "thought_level", type: "select", ...thinking[model] }] : []),
      { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default",
        options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }] },
    ];
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
      if (method === "session/new") {
        model = "gemini-4-neon";
        send({ id, result: { sessionId: "native", configOptions: configOptions() } });
      }
      if (method === "session/set_config_option") {
        if (params.configId === "thought_level" && !thinking[model]) {
          send({ id, error: { code: -32602, message: "unknown config option" } });
          return;
        }
        if (params.configId === "model") model = params.value;
        else if (params.configId === "thought_level") thinking[model].currentValue = params.value;
        send({ id, result: { configOptions: configOptions() } });
      }
      if (method === "session/close") send({ id, result: {} });
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["session.configure"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({ type: "catalog", requestId: "catalog", cwd: directory });
    await expect
      .poll(() =>
        events.find((event) => event.type === "catalog" || event.type === "request.failed"),
      )
      .toMatchObject({ type: "catalog" });
    const catalog = events.find((event) => event.type === "catalog");
    if (catalog?.type !== "catalog") throw new Error("Expected a catalog");
    expect(catalog.catalog.defaultMode).toBe("full-access");
    const thinkingByModel = Object.fromEntries(
      catalog.catalog.models.map((model) => [
        model.id,
        {
          options: model.thinkingOptions?.map((option) => option.id),
          default: model.defaultThinkingOptionId,
        },
      ]),
    );
    expect(thinkingByModel).toEqual({
      "gemini-4-neon": { options: ["low", "medium", "high", "xhigh"], default: "high" },
      "gemini-4-carbon": { options: ["low", "medium", "high"], default: "high" },
      "gemini-pro-orchestrator-neon": { options: [], default: undefined },
      "claude-opus-5-5": { options: ["low", "medium", "high"], default: "medium" },
    });

    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "orchestrator",
      history: "skip",
      config: {
        cwd: directory,
        model: "gemini-pro-orchestrator-neon",
        mode: "full-access",
        thinkingOption: thinkingByModel["gemini-pro-orchestrator-neon"]!.default,
        env: {},
        mcpServers: {},
        settings: {},
        persist: true,
      },
    });
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              (event.type === "session.ready" && event.sessionId === "orchestrator") ||
              (event.type === "request.failed" && event.requestId === "open"),
          ),
        { timeout: 3_000 },
      )
      .toMatchObject({ type: "session.ready" });
  } finally {
    await connection.close();
  }
});

describe("installation", () => {
  const signal = new AbortController().signal;

  it("reports the version agy prints and links its install docs", async () => {
    // A real `agy acp --version` starts the ACP server, so the fake refuses it.
    const { launch } = await launchAgent(`
      const args = process.argv.slice(2);
      if (args.includes("acp")) process.exit(1);
      if (args[0] === "--version") console.log("Antigravity CLI 1.6.2");
    `);
    const installation = createAntigravityProvider().installation!;
    expect(installation.installUrl).toBe("https://antigravity.google/docs/getting-started?tab=cli");
    expect(installation.update).toBeUndefined();
    await expect(
      installation.inspect!({ launch: { ...launch, resolved: true }, signal }),
    ).resolves.toEqual({
      status: "installed",
      version: "1.6.2",
    });
  });

  it("is not installed when the executable does not resolve", async () => {
    const launch = { command: "agy", args: ["acp"], env: {}, resolved: false };
    await expect(
      createAntigravityProvider().installation!.inspect!({ launch, signal }),
    ).resolves.toEqual({ status: "not_installed" });
  });
});

it("completes the turn when a recurring schedule stays in progress after end_turn", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      const update = (update) => send({ method: "session/update", params: { sessionId: "agy-session", update } });
      switch (method) {
        case "initialize":
          send({ id, result: { protocolVersion: 1 } });
          break;
        case "session/new":
          send({ id, result: { sessionId: "agy-session", modes: {
            currentModeId: "default", availableModes: [{ id: "default", name: "Default" }],
          } } });
          update({ sessionUpdate: "available_commands_update", availableCommands: [] });
          break;
        case "session/prompt": {
          const args = { CronExpression: "*/15 * * * *", Prompt: "ping" };
          update({ sessionUpdate: "usage_update", used: 12725, size: 1048576 });
          update({
            sessionUpdate: "tool_call", toolCallId: "cron", name: "schedule",
            args, status: "in_progress", kind: "other", title: "Run schedule", rawInput: args,
          });
          update({ sessionUpdate: "usage_update", used: 12915, size: 1048576 });
          send({ id, result: { stopReason: "end_turn" } });
          break;
        }
        case "session/close":
          send({ id, result: {} });
          break;
      }
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "test",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect
      .poll(() => events)
      .toContainEqual(expect.objectContaining({ type: "session.ready", sessionId: "test" }));
    await connection.send({
      type: "session.prompt",
      sessionId: "test",
      prompt: {
        clientMessageId: "schedule-turn",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Schedule a recurring ping" }] },
      },
    });
    await expect
      .poll(() => events)
      .toContainEqual(
        expect.objectContaining({
          type: "timeline.item",
          item: expect.objectContaining({ type: "tool_call", id: "cron", status: "running" }),
        }),
      );
    await expect
      .poll(() => events)
      .toContainEqual({
        type: "session.turn",
        sessionId: "test",
        turnId: "acp:schedule-turn",
        state: "completed",
      });
  } finally {
    await connection.close();
  }
});

it("keeps a turn open for backgrounded run_command calls but not IsDaemon commands", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    let turn = 0;
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      switch (method) {
        case "initialize":
          send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
          break;
        case "session/new":
          send({ id, result: { sessionId: "agy-session", configOptions: [
            { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default",
              options: [{ value: "default", name: "Default" }] },
          ] } });
          break;
        case "session/prompt":
          turn += 1;
          if (turn === 1) {
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "tool_call", toolCallId: "daemon-1", name: "run_command",
              title: "Dev server", status: "in_progress", rawInput: { CommandLine: "npm run dev", IsDaemon: true },
            } } });
            send({ id, result: { stopReason: "end_turn" } });
          } else {
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "tool_call", toolCallId: "bg-1", name: "run_command",
              title: "Background build", status: "in_progress", rawInput: { CommandLine: "sleep 1" },
            } } });
            send({ id, result: { stopReason: "end_turn" } });
            setTimeout(() => {
              send({ method: "session/update", params: { sessionId: params.sessionId, update: {
                sessionUpdate: "tool_call_update", toolCallId: "bg-1", status: "completed",
              } } });
              send({ method: "session/update", params: { sessionId: params.sessionId, update: {
                sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Build finished." },
              } } });
              send({ method: "session/update", params: { sessionId: params.sessionId, update: {
                sessionUpdate: "usage_update", used: 50, size: 1000,
              } } });
            }, 80);
          }
          break;
        case "session/close":
          send({ id, result: {} });
          break;
      }
    });
  `);
  const provider = createAntigravityProvider();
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
      requestId: "open-1",
      sessionId: "agy-test",
      history: "skip",
      config: {
        cwd: directory,
        env: {},
        mcpServers: {},
        settings: {},
        persist: false,
      },
    });
    await expect
      .poll(() => events.find((event) => event.type === "session.ready"), { timeout: 3_000 })
      .toBeDefined();

    // Turn 1: IsDaemon: true completes immediately on end_turn.
    await connection.send({
      type: "session.prompt",
      sessionId: "agy-test",
      prompt: {
        clientMessageId: "daemon-turn",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "start dev server" }] },
      },
    });
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              event.type === "session.turn" &&
              event.turnId === "acp:daemon-turn" &&
              event.state === "completed",
          ),
        { timeout: 3_000 },
      )
      .toBeDefined();

    // Turn 2: non-daemon background command keeps turn open until completion + reply + usage_update.
    await connection.send({
      type: "session.prompt",
      sessionId: "agy-test",
      prompt: {
        clientMessageId: "bg-turn",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "run build" }] },
      },
    });
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              event.type === "timeline.item" &&
              event.item.type === "tool_call" &&
              event.item.id === "bg-1" &&
              event.item.status === "running",
          ),
        { timeout: 3_000 },
      )
      .toBeDefined();
    expect(
      events.some(
        (event) =>
          event.type === "session.turn" &&
          event.turnId === "acp:bg-turn" &&
          event.state === "completed",
      ),
    ).toBe(false);
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              event.type === "session.turn" &&
              event.turnId === "acp:bg-turn" &&
              event.state === "completed",
          ),
        { timeout: 3_000 },
      )
      .toBeDefined();
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "timeline.item",
        item: expect.objectContaining({ type: "assistant_message", text: "Build finished." }),
      }),
    );
  } finally {
    await connection.close();
  }
});

it("runs a wrapped session as [...wrap, agy, acp] with the session env", async () => {
  const { directory, launch: fixture } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (method === "initialize") send({ id, result: { protocolVersion: 1 } });
      if (method === "session/new") {
        send({ id, result: { sessionId: "native", configOptions: [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] }] } });
        send({ method: "session/update", params: { sessionId: "native", update: { sessionUpdate: "available_commands_update", availableCommands: [] } } });
      }
    });
  `);
  // Records what it was started with, then runs the rest: the provider's own launch.
  const launcher = path.join(directory, "launcher.cjs");
  const record = path.join(directory, "launch.json");
  await writeFile(
    launcher,
    `const { writeFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const [log, command, ...args] = process.argv.slice(2);
writeFileSync(log, JSON.stringify({ argv: process.argv.slice(2), hook: process.env.HOOK_ENV ?? null }));
const child = spawn(command, args, { stdio: "inherit" });
process.on("SIGTERM", () => child.kill("SIGTERM"));
child.on("exit", (code) => process.exit(code ?? 1));
`,
  );
  const provider = createAntigravityProvider();
  expect(provider.launchWrap).toBe(true);
  // The daemon resolves the registration's executable and passes its arguments as declared;
  // Node running the fake agent stands in for the resolved `agy`.
  const [executable, ...declaredArgs] = provider.command!;
  expect(executable).toBe("agy");
  const agentScript = fixture.args[0]!;
  const launch = { ...fixture, args: [agentScript, ...declaredArgs] };
  const connection = await provider.connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message", "session.launch_wrap"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "new",
      sessionId: "test",
      history: "skip",
      config: {
        cwd: directory,
        env: { HOOK_ENV: "final" },
        mcpServers: {},
        settings: {},
        persist: false,
        wrap: [process.execPath, launcher, record],
      },
    });
    await expect
      .poll(() =>
        events.find((event) => event.type === "session.ready" || event.type === "request.failed"),
      )
      .toMatchObject({ type: "session.ready" });
    const launched = JSON.parse(await readFile(record, "utf8"));
    expect(launched).toEqual({
      argv: [record, process.execPath, agentScript, "acp"],
      hook: "final",
    });
  } finally {
    await connection.close();
  }
});

it("advertises form elicitation and bridges Antigravity ask_question into a question card even in default Full access mode", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    let clientCapabilities = null;
    let promptId = null;
    createInterface({ input: process.stdin }).on("line", (line) => {
      const message = JSON.parse(line);
      if (message.method === "initialize") {
        clientCapabilities = message.params.clientCapabilities;
        send({ id: message.id, result: { protocolVersion: 1 } });
        return;
      }
      if (message.method === "session/new") {
        send({
          id: message.id,
          result: {
            sessionId: "agy-q",
            modes: {
              currentModeId: "default",
              availableModes: [{ id: "default", name: "Default" }],
            },
          },
        });
        send({
          method: "session/update",
          params: {
            sessionId: "agy-q",
            update: { sessionUpdate: "available_commands_update", availableCommands: [] },
          },
        });
        return;
      }
      if (message.method === "session/prompt") {
        promptId = message.id;
        if (!clientCapabilities?.elicitation?.form) {
          send({
            method: "session/update",
            params: {
              sessionId: "agy-q",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "- [1] Red\\n- [2] Blue" },
              },
            },
          });
          send({ id: message.id, result: { stopReason: "end_turn" } });
          return;
        }
        send({
          method: "session/update",
          params: {
            sessionId: "agy-q",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "ask-1",
              name: "ask_question",
              title: "Run ask_question",
              kind: "other",
              status: "in_progress",
              rawInput: {
                questions: [
                  { question: "Pick a color:", options: ["Red", "Blue"], is_multi_select: false },
                ],
              },
            },
          },
        });
        send({
          id: "elicit-1",
          method: "elicitation/create",
          params: {
            sessionId: "agy-q",
            toolCallId: "ask-1",
            mode: "form",
            message: "The agent has a question.",
            requestedSchema: {
              type: "object",
              properties: {
                q1: {
                  type: "string",
                  title: "Pick a color:",
                  oneOf: [
                    { const: "1", title: "Red" },
                    { const: "2", title: "Blue" },
                  ],
                },
                q1_other: {
                  type: "string",
                  title: "Other",
                  description: "Optional free-form answer to: Pick a color:",
                },
              },
            },
          },
        });
        return;
      }
      if (message.id === "elicit-1") {
        send({
          method: "session/update",
          params: {
            sessionId: "agy-q",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "ask-1",
              status: "completed",
            },
          },
        });
        send({
          method: "session/update",
          params: {
            sessionId: "agy-q",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Answer: " + JSON.stringify(message.result) },
            },
          },
        });
        send({ id: promptId, result: { stopReason: "end_turn" } });
        return;
      }
      if (message.method === "session/close") send({ id: message.id, result: {} });
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message", "permission", "session.configure"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "test",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect.poll(() => events.find((event) => event.type === "session.ready")).toBeDefined();
    await connection.send({
      type: "session.prompt",
      sessionId: "test",
      prompt: {
        clientMessageId: "ask-turn",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Ask me a color" }] },
      },
    });
    await expect
      .poll(() => events.find((event) => event.type === "session.permission"))
      .toMatchObject({
        type: "session.permission",
        request: {
          name: "ask_question",
          kind: "question",
          input: {
            questions: [
              expect.objectContaining({
                header: "Question",
                question: "Pick a color:",
                options: [{ label: "Red" }, { label: "Blue" }],
                allowOther: true,
                allowEmpty: false,
                placeholder: "Optional free-form answer to: Pick a color:",
              }),
            ],
          },
        },
      });
    const permission = events.find((event) => event.type === "session.permission");
    if (permission?.type !== "session.permission") throw new Error("Expected permission");
    await connection.send({
      type: "session.permission",
      sessionId: "test",
      permissionId: permission.request.id,
      response: { behavior: "allow", updatedInput: { answers: { Question: "Blue" } } },
    });
    await expect
      .poll(() =>
        events.find(
          (event) =>
            event.type === "session.permission_resolved" &&
            event.permissionId === permission.request.id,
        ),
      )
      .toBeDefined();
    await expect
      .poll(() =>
        events.find(
          (event) =>
            event.type === "timeline.item" &&
            event.item.type === "assistant_message" &&
            event.item.text.includes('"q1":"2"'),
        ),
      )
      .toBeDefined();
    await expect
      .poll(() =>
        events.find((event) => event.type === "session.turn" && event.state === "completed"),
      )
      .toBeDefined();
  } finally {
    await connection.close();
  }
});

it("marks a turn failed when agy streams a silent agent executor error and resolves with end_turn", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    let turn = 0;
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      switch (method) {
        case "initialize":
          send({ id, result: { protocolVersion: 1 } });
          break;
        case "session/new":
          send({ id, result: { sessionId: "native", configOptions: [
            { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default",
              options: [{ value: "default", name: "Default" }] },
          ] } });
          send({ method: "session/update", params: { sessionId: "native", update: {
            sessionUpdate: "available_commands_update", availableCommands: [],
          } } });
          break;
        case "session/prompt":
          turn += 1;
          if (turn === 1) {
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "\\n⚠ agent executor error: expected pending tool step at index 67, got status CORTEX_STEP_STATUS_DONE\\n" },
            } } });
            send({ id, result: { stopReason: "end_turn" } });
          } else if (turn === 2) {
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Checking files." },
            } } });
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "\\n⚠ agent executor error: generating and executing: Error 404, Message: model not exist, Status: NOT_FOUND, Details: []\\n" },
            } } });
            send({ id, result: { stopReason: "end_turn" } });
          } else if (turn === 3) {
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "\\n⚠ failed to construct executor: plan model not specified; you must specify a valid model\\n" },
            } } });
            send({ id, result: { stopReason: "end_turn" } });
          } else {
            send({ method: "session/update", params: { sessionId: params.sessionId, update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: "I investigated:\\n⚠ agent executor error: expected pending tool step at index 67, got status CORTEX_STEP_STATUS_DONE\\nRoot cause is fixed.",
              },
            } } });
            send({ id, result: { stopReason: "end_turn" } });
          }
          break;
        case "session/close":
          send({ id, result: {} });
          break;
      }
    });
  `);
  const provider = createAntigravityProvider();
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
      requestId: "open-1",
      sessionId: "agy-exec-err",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect
      .poll(() => events.find((event) => event.type === "session.ready"), { timeout: 3_000 })
      .toBeDefined();

    // Turn 1: standalone executor error chunk -> failed
    await connection.send({
      type: "session.prompt",
      sessionId: "agy-exec-err",
      prompt: {
        clientMessageId: "exec-err-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "run step" }] },
      },
    });
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              event.type === "session.turn" &&
              event.turnId === "acp:exec-err-1" &&
              event.state !== "started",
          ),
        { timeout: 3_000 },
      )
      .toEqual({
        type: "session.turn",
        sessionId: "agy-exec-err",
        turnId: "acp:exec-err-1",
        state: "failed",
        error: {
          message:
            "agent executor error: expected pending tool step at index 67, got status CORTEX_STEP_STATUS_DONE",
        },
      });

    // Turn 2: prose chunk followed by executor error chunk -> failed
    await connection.send({
      type: "session.prompt",
      sessionId: "agy-exec-err",
      prompt: {
        clientMessageId: "exec-err-2",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "stream crash" }] },
      },
    });
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              event.type === "session.turn" &&
              event.turnId === "acp:exec-err-2" &&
              event.state !== "started",
          ),
        { timeout: 3_000 },
      )
      .toEqual({
        type: "session.turn",
        sessionId: "agy-exec-err",
        turnId: "acp:exec-err-2",
        state: "failed",
        error: {
          message:
            "agent executor error: generating and executing: Error 404, Message: model not exist, Status: NOT_FOUND, Details: []",
        },
      });

    // Turn 3: executor construction error chunk -> failed
    await connection.send({
      type: "session.prompt",
      sessionId: "agy-exec-err",
      prompt: {
        clientMessageId: "exec-err-3",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "missing model" }] },
      },
    });
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              event.type === "session.turn" &&
              event.turnId === "acp:exec-err-3" &&
              event.state !== "started",
          ),
        { timeout: 3_000 },
      )
      .toEqual({
        type: "session.turn",
        sessionId: "agy-exec-err",
        turnId: "acp:exec-err-3",
        state: "failed",
        error: {
          message:
            "failed to construct executor: plan model not specified; you must specify a valid model",
        },
      });

    // Turn 4: multi-line explanation quoting the error -> completed
    await connection.send({
      type: "session.prompt",
      sessionId: "agy-exec-err",
      prompt: {
        clientMessageId: "exec-prose-3",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "explain error" }] },
      },
    });
    await expect
      .poll(
        () =>
          events.find(
            (event) =>
              event.type === "session.turn" &&
              event.turnId === "acp:exec-prose-3" &&
              event.state !== "started",
          ),
        { timeout: 3_000 },
      )
      .toEqual({
        type: "session.turn",
        sessionId: "agy-exec-err",
        turnId: "acp:exec-prose-3",
        state: "completed",
      });
  } finally {
    await connection.close();
  }
});

it.each([
  {
    scenario: "an error frame without its leading newline",
    chunks: ["⚠ agent executor error: execution failed"],
    stopReason: "end_turn",
    expected: { state: "failed", error: { message: "agent executor error: execution failed" } },
  },
  {
    scenario: "a trailing error frame split across chunks",
    chunks: ["Checking files.", "\n⚠ agent executor ", "error: execution failed\n"],
    stopReason: "end_turn",
    expected: { state: "failed", error: { message: "agent executor error: execution failed" } },
  },
  {
    scenario: "a quoted error that starts its own chunk mid-line",
    chunks: ["The log said ", "⚠ agent executor error: example only"],
    stopReason: "end_turn",
    expected: { state: "completed" },
  },
  {
    scenario: "a reply after the error frame",
    chunks: ["\n⚠ agent executor error: execution failed\n", "Recovered."],
    stopReason: "end_turn",
    expected: { state: "completed" },
  },
  {
    scenario: "a cancelled prompt",
    chunks: ["\n⚠ agent executor error: execution failed\n"],
    stopReason: "cancelled",
    expected: { state: "canceled" },
  },
])("settles a prompt with $scenario", async ({ chunks, stopReason, expected }) => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialize") {
        send({ id, result: { protocolVersion: 1 } });
      } else if (method === "session/new") {
        send({ id, result: { sessionId: "native", configOptions: [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] }] } });
        send({ method: "session/update", params: { sessionId: "native", update: { sessionUpdate: "available_commands_update", availableCommands: [] } } });
      } else if (method === "session/prompt") {
        for (const text of ${JSON.stringify(chunks)}) {
          send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
        }
        send({ id, result: { stopReason: ${JSON.stringify(stopReason)} } });
      } else if (method === "session/close") {
        send({ id, result: {} });
      }
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "frame",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect.poll(() => events.some((event) => event.type === "session.ready")).toBe(true);
    await connection.send({
      type: "session.prompt",
      sessionId: "frame",
      prompt: {
        clientMessageId: "prompt",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "go" }] },
      },
    });
    await expect
      .poll(() =>
        events.find((event) => event.type === "session.turn" && event.state !== "started"),
      )
      .toMatchObject(expected);
  } finally {
    await connection.close();
  }
});

const childCallId = "277a0473-70f4-44e7-8ba7-2c24228b71df:call_8302772568382536906";

// Replays agy 1.5.21: a subagent's approval-gated run_command is relayed onto the parent session
// while the parent streams Markdown, splitting a link and a code span.
const relayingAgent = `
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    const update = (update) => send({ method: "session/update", params: { sessionId: "agy-parent", update } });
    const child = ${JSON.stringify(childCallId)};
    let promptId = null;
    createInterface({ input: process.stdin }).on("line", (line) => {
      const message = JSON.parse(line);
      if (message.method === "initialize") {
        send({ id: message.id, result: { protocolVersion: 1 } });
      } else if (message.method === "session/new") {
        send({ id: message.id, result: { sessionId: "agy-parent", modes: {
          currentModeId: "default", availableModes: [{ id: "default", name: "Default" }],
        } } });
        update({ sessionUpdate: "available_commands_update", availableCommands: [] });
      } else if (message.method === "session/prompt") {
        promptId = message.id;
        update({ sessionUpdate: "tool_call", toolCallId: "call_14389259621460517779", name: "invoke_subagent",
          title: "Invoke subagent", kind: "other", status: "in_progress", rawInput: { Prompt: "check host" } });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Compare against [local.txt](file:///tmp/agy-probe-1" } });
        update({ sessionUpdate: "tool_call", toolCallId: child, name: "run_command", title: "Run cat /etc/hostname",
          kind: "execute", status: "pending", rawInput: { CommandLine: "cat /etc/hostname" } });
        send({ id: "permission-1", method: "session/request_permission", params: {
          sessionId: "agy-parent",
          toolCall: { toolCallId: child },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject", kind: "reject_once" },
          ],
        } });
      } else if (message.id === "permission-1") {
        update({ sessionUpdate: "tool_call_update", toolCallId: child, status: "in_progress" });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "1541/local.txt) after \`SIG" } });
        update({ sessionUpdate: "tool_call_update", toolCallId: child, status: "completed",
          rawOutput: { output: "host\\n", exit_code: 0 } });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "INT\`." } });
        update({ sessionUpdate: "tool_call_update", toolCallId: "call_14389259621460517779", status: "completed" });
        send({ id: promptId, result: { stopReason: "end_turn" } });
      } else if (message.method === "session/set_mode" || message.method === "session/close") {
        send({ id: message.id, result: {} });
      }
    });
  `;

it.each([
  { mode: "full-access", asks: false },
  { mode: "default", asks: true },
])(
  "keeps relayed subagent tool calls off the parent timeline in $mode mode",
  async ({ mode, asks }) => {
    const { directory, launch } = await launchAgent(relayingAgent);
    const connection = await createAntigravityProvider().connect({
      launch,
      versions: [1],
      capabilities: ["prompt.message", "permission", "session.configure"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open",
        sessionId: "parent",
        history: "skip",
        config: { cwd: directory, mode, env: {}, mcpServers: {}, settings: {}, persist: false },
      });
      await expect.poll(() => events.find((event) => event.type === "session.ready")).toBeDefined();
      await connection.send({
        type: "session.prompt",
        sessionId: "parent",
        prompt: {
          clientMessageId: "turn",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Delegate and explain" }] },
        },
      });
      if (asks) {
        await expect
          .poll(() => events.find((event) => event.type === "session.permission"))
          .toMatchObject({
            request: { detail: { type: "shell", command: "cat /etc/hostname" } },
          });
        const permission = events.find((event) => event.type === "session.permission");
        if (permission?.type !== "session.permission") throw new Error("Expected permission");
        await connection.send({
          type: "session.permission",
          sessionId: "parent",
          permissionId: permission.request.id,
          response: { behavior: "allow" },
        });
      }
      await expect
        .poll(() =>
          events.find((event) => event.type === "session.turn" && event.state !== "started"),
        )
        .toMatchObject({ state: "completed" });

      expect(events.some((event) => event.type === "session.permission")).toBe(asks);
      const items = events.flatMap((event) => (event.type === "timeline.item" ? [event.item] : []));
      const messages = new Map<string, string>();
      for (const item of items)
        if (item.type === "assistant_message") messages.set(item.id, item.text);
      expect([...messages.values()]).toEqual([
        "Compare against [local.txt](file:///tmp/agy-probe-11541/local.txt) after `SIGINT`.",
      ]);
      expect(
        new Set(items.flatMap((item) => (item.type === "tool_call" ? [item.callId] : []))),
      ).toEqual(new Set(["call_14389259621460517779"]));
    } finally {
      await connection.close();
    }
  },
);

interface FakeStatEntries {
  directories?: ReadonlySet<string>;
  files?: ReadonlySet<string>;
  errors?: ReadonlyMap<string, Error>;
}

const capturedRequestSchema = z.object({
  method: z.string(),
  params: z
    .object({
      cwd: z.string().optional(),
    })
    .optional(),
});

function makeErrnoError(code: string, target: string): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(`${code}: ${target}`);
  error.code = code;
  return error;
}

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function createFakeStat(entries: FakeStatEntries) {
  const calls: string[] = [];
  async function statPath(target: string): Promise<ListedCwdStatResult> {
    calls.push(target);
    const configuredError = entries.errors?.get(target);
    if (configuredError) throw configuredError;
    if (entries.directories?.has(target)) return { isDirectory: () => true };
    if (entries.files?.has(target)) return { isDirectory: () => false };
    throw makeErrnoError("ENOENT", target);
  }
  return { statPath, calls };
}

function createFakeConnection() {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const sentInputs: ProviderInput[] = [];
  let unsubscribedCount = 0;
  let closeCalls = 0;
  let closeResult: () => Promise<void> = async () => undefined;

  const connection: ProviderConnection = {
    version: 1,
    capabilities: ["session.list"],
    async send(input) {
      sentInputs.push(input);
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        if (listeners.delete(listener)) unsubscribedCount += 1;
      };
    },
    close() {
      closeCalls += 1;
      return closeResult();
    },
  };

  return {
    connection,
    emit(event: ProviderEvent) {
      for (const listener of Array.from(listeners)) listener(event);
    },
    getListenerCount: () => listeners.size,
    getUnsubscribedCount: () => unsubscribedCount,
    getCloseCalls: () => closeCalls,
    getSentInputs: () => sentInputs,
    setCloseResult(factory: () => Promise<void>) {
      closeResult = factory;
    },
  };
}

function findSessionsEvent(events: readonly ProviderEvent[]) {
  return events.find((event) => event.type === "sessions");
}

function findSessionOpenOutcome(events: readonly ProviderEvent[], requestId: string) {
  return events.find(
    (event) =>
      (event.type === "session.ready" || event.type === "request.failed") &&
      event.requestId === requestId,
  );
}

describe("normalizeAntigravityListedCwd", () => {
  it("repairs Windows leading-slash drive paths and UNC slash paths without filesystem I/O", async () => {
    const { statPath, calls } = createFakeStat({});
    await expect(
      normalizeAntigravityListedCwd("/D:/Gits/paseo", { platform: "win32", statPath }),
    ).resolves.toBe("D:\\Gits\\paseo");
    await expect(
      normalizeAntigravityListedCwd("/D:\\Gits\\paseo\\", { platform: "win32", statPath }),
    ).resolves.toBe("D:\\Gits\\paseo");
    await expect(
      normalizeAntigravityListedCwd("/D:", { platform: "win32", statPath }),
    ).resolves.toBe("D:\\");
    await expect(
      normalizeAntigravityListedCwd("/D:/", { platform: "win32", statPath }),
    ).resolves.toBe("D:\\");
    await expect(
      normalizeAntigravityListedCwd("//server/share/repo/", { platform: "win32", statPath }),
    ).resolves.toBe("\\\\server\\share\\repo");
    await expect(
      normalizeAntigravityListedCwd("//server/share/", { platform: "win32", statPath }),
    ).resolves.toBe("\\\\server\\share\\");
    await expect(
      normalizeAntigravityListedCwd("/D:/Gits/paseo", { platform: "linux", statPath }),
    ).resolves.toBe("/D:/Gits/paseo");
    await expect(
      normalizeAntigravityListedCwd("//server/share/repo", { platform: "linux", statPath }),
    ).resolves.toBe("//server/share/repo");
    expect(calls).toEqual([]);
  });

  it("converts file:// URIs once without running ambiguous percent-decoding afterward", async () => {
    const { statPath, calls } = createFakeStat({});
    await expect(
      normalizeAntigravityListedCwd("file:///D:/Gits/paseo/", { platform: "win32", statPath }),
    ).resolves.toBe("D:\\Gits\\paseo");
    await expect(
      normalizeAntigravityListedCwd("file:///D%3A/Gits/My%20Repo", { platform: "win32", statPath }),
    ).resolves.toBe("D:\\Gits\\My Repo");
    await expect(
      normalizeAntigravityListedCwd("file:///d%3a/", { platform: "win32", statPath }),
    ).resolves.toBe("d:\\");
    await expect(
      normalizeAntigravityListedCwd("file://server/share/foo%20bar/", {
        platform: "win32",
        statPath,
      }),
    ).resolves.toBe("\\\\server\\share\\foo bar");
    await expect(
      normalizeAntigravityListedCwd("file:///D:/Gits/a%2520b", { platform: "win32", statPath }),
    ).resolves.toBe("D:\\Gits\\a%20b");
    await expect(
      normalizeAntigravityListedCwd("file://bad-url/%ZZ", { platform: "win32", statPath }),
    ).resolves.toBe("file://bad-url/%ZZ");
    expect(calls).toEqual([]);
  });

  it("normalizes percent-encoded Windows drive colons and UTF-8 segments before statting", async () => {
    const { statPath } = createFakeStat({
      directories: new Set([
        "D:\\Gits\\paseo",
        "d:\\",
        "D:\\Gits\\My Repo 中文",
        "/repo/My Repo 中文",
      ]),
    });
    await expect(
      normalizeAntigravityListedCwd("/D%3A/Gits/paseo", { platform: "win32", statPath }),
    ).resolves.toBe("D:\\Gits\\paseo");
    await expect(
      normalizeAntigravityListedCwd("/d%3a", { platform: "win32", statPath }),
    ).resolves.toBe("d:\\");
    await expect(
      normalizeAntigravityListedCwd("/D:/Gits/My%20Repo%20%E4%B8%AD%E6%96%87", {
        platform: "win32",
        statPath,
      }),
    ).resolves.toBe("D:\\Gits\\My Repo 中文");
    await expect(
      normalizeAntigravityListedCwd("/repo/My%20Repo%20%E4%B8%AD%E6%96%87", {
        platform: "linux",
        statPath,
      }),
    ).resolves.toBe("/repo/My Repo 中文");
  });

  it("preserves literal percent directories, double-encoded names, and special URL characters", async () => {
    const { statPath } = createFakeStat({
      directories: new Set([
        "D:\\Gits\\foo%20bar",
        "D:\\Gits\\foo bar",
        "D:\\Gits\\a%20b",
        "D:\\Gits\\a b",
        "D:\\Gits\\c#?+d",
      ]),
    });
    await expect(
      normalizeAntigravityListedCwd("/D:/Gits/foo%20bar", { platform: "win32", statPath }),
    ).resolves.toBe("D:\\Gits\\foo%20bar");
    await expect(
      normalizeAntigravityListedCwd("/D:/Gits/a%2520b", { platform: "win32", statPath }),
    ).resolves.toBe("D:\\Gits\\a%20b");
    await expect(
      normalizeAntigravityListedCwd("/D:/Gits/c%23%3F+d", { platform: "win32", statPath }),
    ).resolves.toBe("D:\\Gits\\c#?+d");
  });

  it("handles malformed escapes, deleted paths, regular files, permission errors, and unexpected errors", async () => {
    const { statPath, calls } = createFakeStat({
      directories: new Set(["/repo/long name", "/repo/invalid name", "/repo/file-or-dir raw"]),
      files: new Set(["/repo/file-or-dir%20raw", "/repo/only file"]),
      errors: new Map([
        ["/repo/secret%20dir", makeErrnoError("EACCES", "/repo/secret%20dir")],
        ["/repo/perm%20dir", makeErrnoError("EPERM", "/repo/perm%20dir")],
        ["/repo/decoded denied", makeErrnoError("EACCES", "/repo/decoded denied")],
        ["/repo/decoded perm", makeErrnoError("EPERM", "/repo/decoded perm")],
        ["/repo/long%20name", makeErrnoError("ENAMETOOLONG", "/repo/long%20name")],
        ["/repo/invalid%20name", makeErrnoError("EINVAL", "/repo/invalid%20name")],
        ["/repo/bad%20io", makeErrnoError("EIO", "/repo/bad%20io")],
        ["/repo/type%20err", new TypeError("invalid stat target")],
      ]),
    });
    await expect(
      normalizeAntigravityListedCwd("/D:/Gits/bad%ZZ%20name", { platform: "win32", statPath }),
    ).resolves.toBe("D:\\Gits\\bad%ZZ%20name");
    await expect(
      normalizeAntigravityListedCwd("/D:/Gits/%E0%A4%A", { platform: "win32", statPath }),
    ).resolves.toBe("D:\\Gits\\%E0%A4%A");
    await expect(
      normalizeAntigravityListedCwd("/D:/Gits/%FF", { platform: "win32", statPath }),
    ).resolves.toBe("D:\\Gits\\%FF");
    expect(calls).toEqual([]);

    await expect(
      normalizeAntigravityListedCwd("/repo/secret%20dir", { platform: "linux", statPath }),
    ).resolves.toBe("/repo/secret%20dir");
    await expect(
      normalizeAntigravityListedCwd("/repo/perm%20dir", { platform: "linux", statPath }),
    ).resolves.toBe("/repo/perm%20dir");
    await expect(
      normalizeAntigravityListedCwd("/repo/decoded%20denied", { platform: "linux", statPath }),
    ).resolves.toBe("/repo/decoded%20denied");
    await expect(
      normalizeAntigravityListedCwd("/repo/decoded%20perm", { platform: "linux", statPath }),
    ).resolves.toBe("/repo/decoded%20perm");
    await expect(
      normalizeAntigravityListedCwd("/repo/long%20name", { platform: "linux", statPath }),
    ).resolves.toBe("/repo/long name");
    await expect(
      normalizeAntigravityListedCwd("/repo/invalid%20name", { platform: "linux", statPath }),
    ).resolves.toBe("/repo/invalid name");
    await expect(
      normalizeAntigravityListedCwd("/repo/file-or-dir%20raw", { platform: "linux", statPath }),
    ).resolves.toBe("/repo/file-or-dir raw");
    await expect(
      normalizeAntigravityListedCwd("/D:/Gits/deleted%20repo", { platform: "win32", statPath }),
    ).resolves.toBe("D:\\Gits\\deleted%20repo");
    await expect(
      normalizeAntigravityListedCwd("/repo/only%20file", { platform: "linux", statPath }),
    ).resolves.toBe("/repo/only%20file");
    await expect(
      normalizeAntigravityListedCwd("/repo/bad%20io", { platform: "linux", statPath }),
    ).rejects.toThrow("EIO");
    await expect(
      normalizeAntigravityListedCwd("/repo/type%20err", { platform: "linux", statPath }),
    ).rejects.toThrow(TypeError);
  });

  it("preserves a symlink-to-directory path without dereferencing it to its target", async () => {
    const workspaceRoot = await mkdtemp(path.join(tmpdir(), "paseo-agy-symlink-"));
    directories.push(workspaceRoot);
    const targetDir = path.join(workspaceRoot, "Target Project");
    const linkDir = path.join(workspaceRoot, "Linked Project 中文");
    await mkdir(targetDir, { recursive: true });
    await symlink(targetDir, linkDir, process.platform === "win32" ? "junction" : "dir");
    const strippedLinkUrl = pathToFileURL(linkDir).href.replace(/^file:\/\//, "");

    await expect(normalizeAntigravityListedCwd(strippedLinkUrl)).resolves.toBe(linkDir);
  });
});

describe("wrapListedSessionCwdConnection", () => {
  it("delivers plain and structurally repaired sessions synchronously without stat calls", () => {
    const fake = createFakeConnection();
    const { statPath, calls } = createFakeStat({});
    const wrapped = wrapListedSessionCwdConnection(fake.connection, {
      platform: "win32",
      statPath,
    });
    const received: ProviderEvent[] = [];
    wrapped.onEvent((event) => received.push(event));

    fake.emit({
      type: "sessions",
      requestId: "r1",
      sessions: [{ persistence: { version: 1, data: { sessionId: "s1" } }, cwd: "/D:/Gits/paseo" }],
    });

    expect(received).toEqual([
      {
        type: "sessions",
        requestId: "r1",
        sessions: [
          { persistence: { version: 1, data: { sessionId: "s1" } }, cwd: "D:\\Gits\\paseo" },
        ],
      },
    ]);
    expect(calls).toEqual([]);
  });

  it("skips normalization when no listeners are active and does not replay skipped events", () => {
    const fake = createFakeConnection();
    const { statPath, calls } = createFakeStat({ directories: new Set(["/repo/My Dir"]) });
    const wrapped = wrapListedSessionCwdConnection(fake.connection, {
      platform: "linux",
      statPath,
    });

    const unsub = wrapped.onEvent(() => {});
    unsub();

    fake.emit({
      type: "sessions",
      requestId: "list-nobody",
      sessions: [{ persistence: { version: 1, data: { sessionId: "s1" } }, cwd: "/repo/My%20Dir" }],
    });
    expect(calls).toEqual([]);

    const laterEvents: ProviderEvent[] = [];
    wrapped.onEvent((event) => laterEvents.push(event));
    expect(laterEvents).toEqual([]);

    fake.emit({
      type: "catalog",
      requestId: "cat-1",
      catalog: { models: [], modes: [] },
    });
    expect(laterEvents).toEqual([
      { type: "catalog", requestId: "cat-1", catalog: { models: [], modes: [] } },
    ]);
  });

  it("normalizes once for multiple listeners, preserves order and lifetimes, forwards send, and returns to sync", async () => {
    const fake = createFakeConnection();
    const statStarted = createDeferred();
    const releaseStat = createDeferred();
    const statCalls: string[] = [];
    async function statPath(target: string): Promise<ListedCwdStatResult> {
      statCalls.push(target);
      if (target === "D:\\Gits\\My%20Repo") {
        statStarted.resolve();
        await releaseStat.promise;
        throw makeErrnoError("ENOENT", target);
      }
      if (target === "D:\\Gits\\My Repo") return { isDirectory: () => true };
      throw makeErrnoError("ENOENT", target);
    }
    const wrapped = wrapListedSessionCwdConnection(fake.connection, {
      platform: "win32",
      statPath,
    });

    const firstEvents: ProviderEvent[] = [];
    const secondEvents: ProviderEvent[] = [];
    const lateEvents: ProviderEvent[] = [];
    const resubscribedEvents: ProviderEvent[] = [];
    function resubHandler(event: ProviderEvent) {
      resubscribedEvents.push(event);
    }

    wrapped.onEvent((event) => firstEvents.push(event));
    wrapped.onEvent((event) => secondEvents.push(event));
    const unsubResub = wrapped.onEvent(resubHandler);
    expect(fake.getListenerCount()).toBe(1);

    fake.emit({
      type: "sessions",
      requestId: "list-1",
      sessions: [
        { persistence: { version: 1, data: { sessionId: "s1" } }, cwd: "/D:/Gits/My%20Repo" },
      ],
    });
    fake.emit({
      type: "catalog",
      requestId: "cat-1",
      catalog: { models: [], modes: [] },
    });

    await statStarted.promise;

    // send() forwards immediately even while normalization is blocked.
    await wrapped.send({ type: "catalog", requestId: "cat-send" });
    expect(fake.getSentInputs()).toEqual([{ type: "catalog", requestId: "cat-send" }]);

    // Unsubscribe and resubscribe with the same callback during in-flight stat; add a late listener.
    unsubResub();
    wrapped.onEvent(resubHandler);
    wrapped.onEvent((event) => lateEvents.push(event));
    expect(fake.getListenerCount()).toBe(1);

    expect(firstEvents).toEqual([]);
    releaseStat.resolve();

    await expect.poll(() => firstEvents).toHaveLength(2);
    expect(firstEvents.map((e) => e.type)).toEqual(["sessions", "catalog"]);
    expect(firstEvents[0]).toEqual({
      type: "sessions",
      requestId: "list-1",
      sessions: [
        { persistence: { version: 1, data: { sessionId: "s1" } }, cwd: "D:\\Gits\\My Repo" },
      ],
    });
    expect(secondEvents).toEqual(firstEvents);
    expect(resubscribedEvents).toEqual([]);
    expect(lateEvents).toEqual([]);
    expect(statCalls).toEqual(["D:\\Gits\\My%20Repo", "D:\\Gits\\My Repo"]);

    // Drain the async lane's finally handler before verifying synchronous delivery returns.
    await setImmediate();
    fake.emit({
      type: "sessions",
      requestId: "list-sync",
      sessions: [{ persistence: { version: 1, data: { sessionId: "s2" } }, cwd: "/D:/Gits/paseo" }],
    });
    const expectedSyncEvent: ProviderEvent = {
      type: "sessions",
      requestId: "list-sync",
      sessions: [
        { persistence: { version: 1, data: { sessionId: "s2" } }, cwd: "D:\\Gits\\paseo" },
      ],
    };
    expect(firstEvents[2]).toEqual(expectedSyncEvent);
    expect(resubscribedEvents).toEqual([expectedSyncEvent]);
    expect(lateEvents).toEqual([expectedSyncEvent]);
    expect(statCalls).toEqual(["D:\\Gits\\My%20Repo", "D:\\Gits\\My Repo"]);
  });

  it("closes immediately without waiting for pending stat, suppresses late delivery, and preserves close errors", async () => {
    const fake = createFakeConnection();
    const rawStatStarted = createDeferred();
    const releaseRawStat = createDeferred();
    const decodedStatCompleted = createDeferred();
    const statCalls: string[] = [];
    async function statPath(target: string): Promise<ListedCwdStatResult> {
      statCalls.push(target);
      if (target === "/repo/My%20Dir") {
        rawStatStarted.resolve();
        await releaseRawStat.promise;
        throw makeErrnoError("ENOENT", target);
      }
      if (target === "/repo/My Dir") {
        decodedStatCompleted.resolve();
        return { isDirectory: () => true };
      }
      throw makeErrnoError("ENOENT", target);
    }
    const wrapped = wrapListedSessionCwdConnection(fake.connection, {
      platform: "linux",
      statPath,
    });

    const received: ProviderEvent[] = [];
    wrapped.onEvent((event) => received.push(event));
    fake.emit({
      type: "sessions",
      requestId: "list-close",
      sessions: [{ persistence: { version: 1, data: { sessionId: "s1" } }, cwd: "/repo/My%20Dir" }],
    });

    await rawStatStarted.promise;

    const transportError = new Error("transport close failed");
    fake.setCloseResult(() => Promise.reject(transportError));

    const closeA = wrapped.close();
    const closeB = wrapped.close();
    await expect(closeA).rejects.toThrow("transport close failed");
    await expect(closeB).rejects.toThrow("transport close failed");
    expect(fake.getCloseCalls()).toBe(1);
    expect(fake.getUnsubscribedCount()).toBe(1);

    releaseRawStat.resolve();
    await decodedStatCompleted.promise;
    await setImmediate();
    expect(statCalls).toEqual(["/repo/My%20Dir", "/repo/My Dir"]);
    expect(received).toEqual([]);
  });

  it("emits a single request.failed for a mixed failing batch and isolates async listener throws", async () => {
    const fake = createFakeConnection();
    async function statPath(target: string): Promise<ListedCwdStatResult> {
      if (target === "/repo/boom%20io") throw makeErrnoError("EIO", target);
      if (target === "/repo/ok name") return { isDirectory: () => true };
      throw makeErrnoError("ENOENT", target);
    }
    const wrapped = wrapListedSessionCwdConnection(fake.connection, {
      platform: "linux",
      statPath,
    });

    const healthyEvents: ProviderEvent[] = [];
    wrapped.onEvent((event) => {
      if (event.type === "sessions") throw new Error("listener exploded");
    });
    wrapped.onEvent((event) => healthyEvents.push(event));

    fake.emit({
      type: "sessions",
      requestId: "list-mixed-err",
      sessions: [
        { persistence: { version: 1, data: { sessionId: "s0" } }, cwd: "/repo/ok%20name" },
        { persistence: { version: 1, data: { sessionId: "s1" } }, cwd: "/repo/boom%20io" },
      ],
    });
    fake.emit({
      type: "sessions",
      requestId: "list-ok",
      sessions: [
        { persistence: { version: 1, data: { sessionId: "s2" } }, cwd: "/repo/ok%20name" },
      ],
    });
    fake.emit({
      type: "catalog",
      requestId: "cat-after",
      catalog: { models: [], modes: [] },
    });

    await expect.poll(() => healthyEvents).toHaveLength(3);
    expect(healthyEvents[0]).toEqual({
      type: "request.failed",
      requestId: "list-mixed-err",
      error: { message: "EIO: /repo/boom%20io" },
    });
    expect(healthyEvents[1]).toEqual({
      type: "sessions",
      requestId: "list-ok",
      sessions: [{ persistence: { version: 1, data: { sessionId: "s2" } }, cwd: "/repo/ok name" }],
    });
    expect(healthyEvents[2]).toEqual({
      type: "catalog",
      requestId: "cat-after",
      catalog: { models: [], modes: [] },
    });
  });
});

describe("session listing and load with agy file://-stripped cwds", () => {
  it("normalizes listed cwds, preserves symlink paths, and reopens with the native directory path", async () => {
    const workspaceRoot = await mkdtemp(path.join(tmpdir(), "paseo-agy-list-"));
    directories.push(workspaceRoot);
    const projectDir = path.join(workspaceRoot, "My Project 中文");
    const symlinkDir = path.join(workspaceRoot, "My Link 中文");
    await mkdir(projectDir, { recursive: true });
    await symlink(projectDir, symlinkDir, process.platform === "win32" ? "junction" : "dir");
    const strippedProjectCwd = pathToFileURL(projectDir).href.replace(/^file:\/\//, "");
    const strippedSymlinkCwd = pathToFileURL(symlinkDir).href.replace(/^file:\/\//, "");

    const { launch } = await launchAgent(`
      const { appendFileSync } = require("node:fs");
      const { createInterface } = require("node:readline");
      const projectCwd = ${JSON.stringify(strippedProjectCwd)};
      const symlinkCwd = ${JSON.stringify(strippedSymlinkCwd)};
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      createInterface({ input: process.stdin }).on("line", (line) => {
        const msg = JSON.parse(line);
        appendFileSync(process.env.CAPTURE, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
        if (msg.method === "initialize") {
          send({
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
            },
          });
        }
        if (msg.method === "session/list") {
          send({
            id: msg.id,
            result: {
              sessions: [
                { sessionId: "sess-1", cwd: projectCwd, title: "Listed chat" },
                { sessionId: "sess-2", cwd: symlinkCwd, title: "Symlink chat" },
              ],
            },
          });
        }
        if (msg.method === "session/load") {
          send({
            id: msg.id,
            result: {
              configOptions: [
                {
                  id: "mode",
                  name: "Mode",
                  category: "mode",
                  type: "select",
                  currentValue: "default",
                  options: [{ value: "default", name: "Default" }],
                },
              ],
            },
          });
        }
        if (msg.method === "session/set_config_option" || msg.method === "session/close") {
          send({ id: msg.id, result: {} });
        }
      });
    `);

    const connection = await createAntigravityProvider().connect({
      launch,
      versions: [1],
      capabilities: ["prompt.message", "session.list", "session.persistence"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({ type: "sessions", requestId: "list-req" });
      await expect
        .poll(() => findSessionsEvent(events), { timeout: 3_000 })
        .toEqual({
          type: "sessions",
          requestId: "list-req",
          sessions: [
            {
              persistence: { version: 1, data: { sessionId: "sess-1" } },
              cwd: projectDir,
              title: "Listed chat",
            },
            {
              persistence: { version: 1, data: { sessionId: "sess-2" } },
              cwd: symlinkDir,
              title: "Symlink chat",
            },
          ],
        });

      const listed = findSessionsEvent(events);
      if (listed?.type !== "sessions") throw new Error("Expected sessions event");
      const first = listed.sessions[0]!;

      await connection.send({
        type: "session.open",
        requestId: "open-req",
        sessionId: "paseo-sess-1",
        persistence: first.persistence,
        history: "replay",
        config: {
          cwd: first.cwd,
          env: {},
          mcpServers: {},
          settings: {},
          persist: true,
        },
      });
      await expect
        .poll(() => findSessionOpenOutcome(events, "open-req"), { timeout: 3_000 })
        .toEqual({
          type: "session.ready",
          requestId: "open-req",
          sessionId: "paseo-sess-1",
        });

      const recorded = (await readFile(launch.env.CAPTURE, "utf8"))
        .trim()
        .split("\n")
        .map((line) => capturedRequestSchema.parse(JSON.parse(line)));
      const loadCall = recorded.find((entry) => entry.method === "session/load");
      expect(loadCall?.params?.cwd).toBe(projectDir);
    } finally {
      await connection.close();
    }
  });
});
