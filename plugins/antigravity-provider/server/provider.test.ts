import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it } from "vitest";
import { antigravityLoadReplayEndsAtResponse, createAntigravityProvider } from "./provider.js";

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

it("does not reuse a catalog cached before its modes carried permissionTier and icons", async () => {
  const { launch } = await launchAgent("");
  const options = { scope: "global" as const, force: false, launch };
  const unclassified = runAcpProvider({
    id: "antigravity",
    label: "Antigravity",
    command: ["agy", "acp"],
  });
  const baseKey = await unclassified.getCatalogCacheKey!(options);
  const key = await createAntigravityProvider().getCatalogCacheKey!(options);
  expect(key).toBeDefined();
  expect(key).not.toBe(baseKey);
  expect(key).not.toBe(`mode-tiers:2:${baseKey}`);
  expect(await createAntigravityProvider().getCatalogCacheKey!(options)).toBe(key);
});

it("decorates discovered and session modes with explicit permissionTier, icons, and neutral colorTier on auto", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    const configOptions = [
      { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini",
        options: [{ value: "gemini", name: "Gemini" }] },
      { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default",
        options: [
          { value: "default", name: "Default" },
          { value: "plan", name: "Plan" },
          { value: "accept-edits", name: "Accept Edits" },
          { value: "auto", name: "Auto" },
          { value: "unknown-future", name: "Unknown Future" },
        ] },
    ];
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (method === "initialize") send({ id, result: { protocolVersion: 1 } });
      else if (method === "session/new") {
        send({ id, result: { sessionId: "native", configOptions } });
        send({ method: "session/update", params: { sessionId: "native", update: {
          sessionUpdate: "available_commands_update", availableCommands: [] } } });
      } else if (method === "session/close") {
        send({ id, result: {} });
      }
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["session.configure"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  const assertDecoratedModes = (modes: readonly unknown[]) => {
    expect(modes).toEqual([
      { id: "default", label: "Default", permissionTier: "safe", icon: "Shield" },
      { id: "plan", label: "Plan", permissionTier: "safe", icon: "ShieldEllipsis" },
      { id: "accept-edits", label: "Accept Edits", permissionTier: "moderate", icon: "ShieldPlus" },
      {
        id: "auto",
        label: "Auto",
        permissionTier: "dangerous",
        isUnattended: false,
        icon: "ShieldAlert",
      },
      { id: "unknown-future", label: "Unknown Future" },
      {
        id: "full-access",
        label: "Full access",
        description: "Approve tool requests without asking.",
        icon: "ShieldOff",
        colorTier: "dangerous",
        permissionTier: "dangerous",
        isUnattended: true,
      },
    ]);
  };
  try {
    await connection.send({ type: "catalog", requestId: "catalog", cwd: directory });
    await expect
      .poll(() =>
        events.find((event) => event.type === "catalog" || event.type === "request.failed"),
      )
      .toMatchObject({ type: "catalog" });
    const catalogEvent = events.find((event) => event.type === "catalog");
    if (catalogEvent?.type !== "catalog") throw new Error("Expected catalog event");
    assertDecoratedModes(catalogEvent.catalog.modes);

    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "test",
      history: "skip",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect
      .poll(() =>
        events.find((event) => event.type === "session.config" || event.type === "request.failed"),
      )
      .toMatchObject({ type: "session.config" });
    const configEvent = events.find((event) => event.type === "session.config");
    if (configEvent?.type !== "session.config") throw new Error("Expected session.config event");
    assertDecoratedModes(configEvent.config.modes);
  } finally {
    await connection.close();
  }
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

describe("agy --version that fails once", () => {
  // The first probe misbehaves, later probes print a release. Same binary, so the stat key is stable.
  const flakyVersionAgent = (firstProbe: string) => `
    const { existsSync, writeFileSync } = require("node:fs");
    if (process.argv.includes("--version")) {
      const marker = process.env.CAPTURE + ".probed";
      if (!existsSync(marker)) {
        writeFileSync(marker, "");
        ${firstProbe}
      }
      console.log("1.5.30");
    }
  `;

  it("reads the version on the next check after a probe that exited 0 with no output", async () => {
    const { launch } = await launchAgent(flakyVersionAgent("process.exit(0);"));
    const provider = createAntigravityProvider();
    expect(await provider.status!({ launch })).toMatchObject({ available: false });
    expect(await provider.status!({ launch })).toMatchObject({ available: true });
  });

  it("reads the version on the next check after a probe that exited non-zero", async () => {
    const { launch } = await launchAgent(flakyVersionAgent("process.exit(1);"));
    const provider = createAntigravityProvider();
    expect(await provider.status!({ launch })).toMatchObject({ available: false });
    expect(await provider.status!({ launch })).toMatchObject({ available: true });
  });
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
        mcp: { server: "paseo", tool: "send_agent_prompt" },
        detail: { type: "unknown", input: { agentId: "agent-1", prompt: "Hello" }, output: null },
      });
      expect(completed.paseo.detail).not.toHaveProperty("input.toolSummary");
      expect(completed.mcp).toMatchObject({
        name: "local_tools.echo_message",
        mcp: { server: "local_tools", tool: "echo_message" },
        detail: { type: "unknown", input: { message: "hello" }, output: null },
      });
      expect(completed.mcp.detail).not.toHaveProperty("input.toolSummary");
      expect(completed.ambiguous).toMatchObject({
        name: "mcp_paseo_get_agent_status",
        detail: { type: "unknown", input: { agentId: "agent-1" }, output: null },
      });
      // Two servers could own this name, so Paseo claims neither.
      expect(completed.ambiguous).not.toHaveProperty("mcp");
      expect(completed.shell).not.toHaveProperty("mcp");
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

it("reports recurring schedule wakeups as background work, blocks runtime cleanup while active, and settles after usage_update", async () => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    let wakeStage = null;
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
          const args = { CronExpression: "*/15 * * * *", Prompt: "check status" };
          update({
            sessionUpdate: "tool_call", toolCallId: "cron-1", name: "schedule",
            status: "in_progress", kind: "other", title: "Run schedule", rawInput: args,
          });
          update({ sessionUpdate: "usage_update", used: 1000, size: 1048576 });
          send({ id, result: { stopReason: "end_turn" } });
          // First emit an out-of-turn daemon registration (must NOT activate background work),
          // then run a real scheduled wakeup after a short delay.
          setTimeout(() => {
            update({
              sessionUpdate: "tool_call", toolCallId: "daemon-1", name: "run_command",
              status: "in_progress", kind: "execute", title: "Dev server",
              rawInput: { CommandLine: "npm run dev", IsDaemon: true },
            });
          }, 30);
          setTimeout(() => {
            update({
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "Checking scheduled status..." },
            });
            update({
              sessionUpdate: "tool_call", toolCallId: "wake-cmd", name: "run_command",
              status: "in_progress", kind: "execute", title: "Run git status",
              rawInput: { CommandLine: "git status" },
            });
          }, 90);
          setTimeout(() => {
            update({
              sessionUpdate: "tool_call_update", toolCallId: "wake-cmd",
              status: "completed", rawOutput: { stdout: "clean" },
            });
            update({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Scheduled check passed." },
            });
            update({ sessionUpdate: "usage_update", used: 1500, size: 1048576 });
          }, 260);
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
    capabilities: ["prompt.message", "session.background_work", "session.can_stop_runtime"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  const askCanStop = async (requestId: string): Promise<boolean> => {
    await connection.send({ type: "session.can_stop_runtime", requestId, sessionId: "test" });
    await expect
      .poll(() =>
        events.find(
          (event) => event.type === "session.can_stop_runtime" && event.requestId === requestId,
        ),
      )
      .toBeDefined();
    const reply = events.find(
      (event) => event.type === "session.can_stop_runtime" && event.requestId === requestId,
    );
    if (reply?.type !== "session.can_stop_runtime") throw new Error("Expected can_stop_runtime");
    return reply.canStop;
  };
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
        input: { type: "message", content: [{ type: "text", text: "Schedule check" }] },
      },
    });
    await expect
      .poll(() => events)
      .toContainEqual({
        type: "session.turn",
        sessionId: "test",
        turnId: "acp:schedule-turn",
        state: "completed",
      });
    // Daemon registration alone must not activate background work or block runtime cleanup.
    await expect
      .poll(() =>
        events.some(
          (event) =>
            event.type === "timeline.item" &&
            event.item.type === "tool_call" &&
            event.item.id === "daemon-1",
        ),
      )
      .toBe(true);
    expect(events.filter((event) => event.type === "session.background_work")).toEqual([]);
    expect(await askCanStop("stop-idle")).toBe(true);

    // Once the scheduled wakeup starts, background work becomes active and blocks cleanup.
    await expect
      .poll(() => events.filter((event) => event.type === "session.background_work"))
      .toEqual([
        {
          type: "session.background_work",
          sessionId: "test",
          items: [{ id: "acp:out-of-turn", kind: "other", description: "Antigravity" }],
        },
      ]);
    expect(await askCanStop("stop-active")).toBe(false);

    // After the tool finishes, the reply streams, and usage_update arrives, it settles quickly.
    await expect
      .poll(() => events.filter((event) => event.type === "session.background_work"), {
        timeout: 3_000,
      })
      .toEqual([
        {
          type: "session.background_work",
          sessionId: "test",
          items: [{ id: "acp:out-of-turn", kind: "other", description: "Antigravity" }],
        },
        {
          type: "session.background_work",
          sessionId: "test",
          items: [],
        },
      ]);
    expect(await askCanStop("stop-settled")).toBe(true);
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

// agy names an MCP call either in `name` (1.5.25) or inside a `call_mcp_tool` wrapper (1.5.16,
// #11125), and sends the same shape on the call and on the permission request for it.
it.each([
  {
    wire: "a qualified name",
    call: {
      name: "mcp_test_mcp_echo_ping",
      kind: "other",
      title: "Run mcp_test_mcp_echo_ping",
      rawInput: { message: "hello", toolSummary: "Echo ping test" },
    },
  },
  {
    wire: "a call_mcp_tool wrapper",
    call: {
      name: "call_mcp_tool",
      kind: "execute",
      title: "MCP Tool echo_ping",
      rawInput: { ServerName: "test_mcp", ToolName: "echo_ping", Arguments: { message: "hello" } },
    },
  },
])("asks to run an MCP tool sent as $wire by its server and tool", async ({ call }) => {
  const { directory, launch } = await launchAgent(`
    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    const toolCall = { toolCallId: "ping", ...${JSON.stringify(call)} };
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
      if (method === "session/new") {
        const modes = { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] };
        send({ id, result: { sessionId: "agy-mcp", modes } });
        send({ method: "session/update", params: { sessionId: "agy-mcp", update: { sessionUpdate: "available_commands_update", availableCommands: [] } } });
      }
      if (method === "session/prompt") {
        send({ id: "permission-1", method: "session/request_permission", params: {
          sessionId: "agy-mcp",
          toolCall,
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        } });
      }
      if (method === "session/set_mode" || method === "session/close") send({ id, result: {} });
    });
  `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["prompt.message", "permission"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "test",
      history: "skip",
      config: {
        cwd: directory,
        env: {},
        mode: "default",
        mcpServers: { test_mcp: { type: "stdio", command: "echo-mcp" } },
        settings: {},
        persist: false,
      },
    });
    await expect.poll(() => events.find((event) => event.type === "session.ready")).toBeDefined();
    await connection.send({
      type: "session.prompt",
      sessionId: "test",
      prompt: {
        clientMessageId: "ping-turn",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Ping" }] },
      },
    });
    await expect
      .poll(() => events.find((event) => event.type === "session.permission"))
      .toMatchObject({
        request: {
          name: "test_mcp.echo_ping",
          kind: "tool",
          mcp: { server: "test_mcp", tool: "echo_ping" },
          detail: { type: "unknown", input: { message: "hello" } },
        },
      });
  } finally {
    await connection.close();
  }
});

it("matches the live Antigravity ACP Server agentInfo for >=1.5.15 and rejects older or other servers", () => {
  expect(
    antigravityLoadReplayEndsAtResponse({ name: "Antigravity ACP Server", version: "1.5.30" }),
  ).toBe(true);
  expect(
    antigravityLoadReplayEndsAtResponse({ name: "Antigravity ACP Server", version: "1.5.15" }),
  ).toBe(true);
  expect(
    antigravityLoadReplayEndsAtResponse({
      name: "Antigravity ACP Server",
      version: "1.5.17-beta.1",
    }),
  ).toBe(true);
  expect(
    antigravityLoadReplayEndsAtResponse({ name: "Antigravity ACP Server", version: "2.0.0" }),
  ).toBe(true);
  expect(
    antigravityLoadReplayEndsAtResponse({ name: "Antigravity ACP Server", version: "1.5.14" }),
  ).toBe(false);
  expect(antigravityLoadReplayEndsAtResponse({ name: "Other ACP Server", version: "1.5.30" })).toBe(
    false,
  );
  expect(antigravityLoadReplayEndsAtResponse(undefined)).toBe(false);
});

it("delivers post-load updates as live rows when initialize reports Antigravity ACP Server 1.5.30", async () => {
  const { directory, launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method } = JSON.parse(line);
        if (method === "initialize") {
          send({
            id,
            result: {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true },
              agentInfo: { name: "Antigravity ACP Server", version: "1.5.30" },
            },
          });
        } else if (method === "session/load") {
          const configOptions = [
            {
              id: "mode",
              name: "Mode",
              category: "mode",
              type: "select",
              currentValue: "default",
              options: [{ value: "default", name: "Default" }],
            },
          ];
          const commands = JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "native-restore",
              update: {
                sessionUpdate: "available_commands_update",
                availableCommands: [],
              },
            },
          });
          const replay = JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "native-restore",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "saved history" },
              },
            },
          });
          const loaded = JSON.stringify({ jsonrpc: "2.0", id, result: { configOptions } });
          const live = JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "native-restore",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "live after load" },
              },
            },
          });
          process.stdout.write(replay + "\\n" + commands + "\\n" + loaded + "\\n" + live + "\\n");
        } else if (method === "session/set_config_option") {
          send({ id, result: { configOptions: [] } });
        } else if (method === "session/close") {
          send({ id, result: {} });
        }
      });
    `);
  const connection = await createAntigravityProvider().connect({
    launch,
    versions: [1],
    capabilities: ["session.configure", "session.persistence"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "s-restore",
      persistence: { version: 1, data: { conversationId: "native-restore" } },
      history: "skip",
      config: {
        cwd: directory,
        env: {},
        mode: "default",
        mcpServers: {},
        settings: {},
        persist: true,
      },
    });
    const findSessionTerminal = () =>
      events.find((event) => event.type === "session.ready" || event.type === "request.failed");
    const findLiveReply = () =>
      events.find(
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "assistant_message" &&
          event.item.text === "live after load",
      );
    await expect.poll(findSessionTerminal, { timeout: 3_000 }).toMatchObject({
      type: "session.ready",
    });
    await expect.poll(findLiveReply, { timeout: 3_000 }).toBeDefined();
    expect(
      events.some(
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "assistant_message" &&
          event.item.text.includes("saved history"),
      ),
    ).toBe(false);
  } finally {
    await connection.close();
  }
});
