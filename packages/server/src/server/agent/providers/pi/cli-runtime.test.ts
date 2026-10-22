import { mkdir, mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { setImmediate as waitForImmediate } from "node:timers/promises";
import pino from "pino";
import { describe, expect, onTestFinished, test, vi } from "vitest";

import { PiRpcAgentClient } from "./agent.js";
import { PiCliRuntime } from "./cli-runtime.js";
import type { PiRuntimeLaunch } from "./runtime.js";

type PiChild = ChildProcessWithoutNullStreams & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  killedSignals: Array<NodeJS.Signals | number | undefined>;
};

function createPiChild(): PiChild {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    killedSignals: [],
  }) as PiChild;
  child.kill = ((signal?: NodeJS.Signals | number) => {
    child.killedSignals.push(signal);
    queueMicrotask(() => child.emit("exit", null, signal ?? null));
    return true;
  }) as ChildProcessWithoutNullStreams["kill"];
  return child;
}

function createRuntime(
  child: PiChild,
  launches: PiRuntimeLaunch[] = [],
  options?: { commandsRpcName?: string; requestTimeoutMs?: number },
): PiCliRuntime {
  return new PiCliRuntime({
    logger: pino({ level: "silent" }),
    command: ["pi"],
    commandsRpcName: options?.commandsRpcName,
    requestTimeoutMs: options?.requestTimeoutMs,
    spawnProcess: (launch) => {
      launches.push(launch);
      return child;
    },
  });
}

function onPiCommand(child: PiChild, handler: (command: Record<string, unknown>) => void): void {
  let buffer = "";
  child.stdin.on("data", (chunk) => {
    buffer += chunk.toString();
    for (;;) {
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex === -1) break;
      const line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      handler(JSON.parse(line) as Record<string, unknown>);
    }
  });
}

/** Kill the child the moment it receives `type`, so the request is in flight when it dies. */
function exitOnCommand(child: PiChild, type: string): void {
  onPiCommand(child, (command) => {
    if (command.type === type) {
      child.emit("exit", 1, null);
    }
  });
}

function replyToCommands(
  child: PiChild,
  handler: (command: Record<string, unknown>) => unknown,
): void {
  onPiCommand(child, (command) => {
    try {
      const result = handler(command);
      child.stdout.write(
        `${JSON.stringify({
          id: command.id,
          type: "response",
          command: command.type,
          success: true,
          data: result,
        })}\n`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      child.stdout.write(
        `${JSON.stringify({
          id: command.id,
          type: "response",
          command: command.type,
          success: false,
          error: message,
        })}\n`,
      );
    }
  });
}

function capturePendingCommand(child: PiChild, type: string): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    onPiCommand(child, (command) => {
      if (command.type === type) {
        resolve(command);
      }
    });
  });
}

function writePiResponse(
  child: PiChild,
  command: Record<string, unknown>,
  data: unknown = {},
): void {
  child.stdout.write(
    `${JSON.stringify({
      id: command.id,
      type: "response",
      command: command.type,
      success: true,
      data,
    })}\n`,
  );
}

describe("PiCliRuntime", () => {
  test("passes configured runtime controls to the spawned RPC process", async () => {
    const source = `
      const readline = require("node:readline");
      readline.createInterface({ input: process.stdin }).on("line", (line) => {
        const command = JSON.parse(line);
        const env = {
          ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE ?? null,
          PASEO_NODE_ENV: process.env.PASEO_NODE_ENV ?? null,
        };
        console.log(JSON.stringify({ type: "response", id: command.id, success: true,
          data: { commands: [{ name: "env", description: JSON.stringify(env) }] } }));
      });
    `;
    const runtime = new PiCliRuntime({
      logger: pino({ level: "silent" }),
      command: [process.execPath, "-e", source, "--"],
      runtimeSettings: { env: { ELECTRON_RUN_AS_NODE: "1" } },
    });
    const session = await runtime.startSession({
      cwd: process.cwd(),
      env: { ELECTRON_RUN_AS_NODE: "session", PASEO_NODE_ENV: "development" },
    });
    try {
      expect(await session.getCommands()).toEqual([
        { name: "env", description: '{"ELECTRON_RUN_AS_NODE":"1","PASEO_NODE_ENV":null}' },
      ]);
    } finally {
      await session.close();
    }
  });

  test("starts pi in rpc mode and resolves command responses", async () => {
    const child = createPiChild();
    replyToCommands(child, (command) =>
      command.type === "get_state"
        ? {
            sessionId: "pi-session-1",
            thinkingLevel: "medium",
            isStreaming: false,
            isCompacting: false,
            messageCount: 0,
            pendingMessageCount: 0,
          }
        : {},
    );
    const launches: PiRuntimeLaunch[] = [];
    const runtime = createRuntime(child, launches);

    const session = await runtime.startSession({
      cwd: "/workspace/project",
      env: { HOME: "/fixture/pi-home" },
    });
    expect(session.environment).toBe(launches[0]?.env);
    expect(session.environment?.HOME).toBe("/fixture/pi-home");

    await expect(session.getState()).resolves.toMatchObject({
      sessionId: "pi-session-1",
      thinkingLevel: "medium",
    });
    expect(launches).toEqual([
      expect.objectContaining({
        cwd: "/workspace/project",
        argv: ["pi", "--mode", "rpc"],
      }),
    ]);
  });

  test("starts Pi behind the session's launch wrap and talks to it through the wrap", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-launch-wrap-"));
    try {
      const fakePi = path.join(root, "fake-pi.mjs");
      await writeFile(
        fakePi,
        [
          'import { createInterface } from "node:readline";',
          'createInterface({ input: process.stdin }).on("line", (line) => {',
          "  const command = JSON.parse(line);",
          '  const data = { sessionId: "wrapped", argv: process.argv.slice(2) };',
          '  process.stdout.write(JSON.stringify({ type: "response", id: command.id, command: command.type, success: true, data }) + "\\n");',
          "});",
          "",
        ].join("\n"),
      );
      const launcher = path.join(root, "launcher.mjs");
      await writeFile(
        launcher,
        [
          'import { spawn } from "node:child_process";',
          'import { writeFileSync } from "node:fs";',
          "const [command, ...args] = process.argv.slice(2);",
          'writeFileSync(new URL("./wrapped.json", import.meta.url), JSON.stringify([command, ...args]));',
          'const child = spawn(command, args, { stdio: "inherit" });',
          'child.on("exit", (code) => process.exit(code ?? 1));',
          "",
        ].join("\n"),
      );
      const runtime = new PiCliRuntime({
        logger: pino({ level: "silent" }),
        command: [process.execPath, fakePi],
      });

      const session = await runtime.startSession({
        cwd: root,
        wrap: [process.execPath, launcher],
      });
      try {
        await expect(session.getState()).resolves.toMatchObject({
          sessionId: "wrapped",
          argv: ["--mode", "rpc"],
        });
        expect(JSON.parse(await readFile(path.join(root, "wrapped.json"), "utf8"))).toEqual([
          process.execPath,
          fakePi,
          "--mode",
          "rpc",
        ]);
      } finally {
        await session.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("passes an MCP config path to Pi", async () => {
    const child = createPiChild();
    replyToCommands(child, () => ({}));
    const launches: PiRuntimeLaunch[] = [];
    const runtime = createRuntime(child, launches);

    await runtime.startSession({
      cwd: "/workspace/project",
      mcpConfigPath: "/tmp/paseo-pi-mcp/mcp.json",
    });

    expect(launches).toEqual([
      expect.objectContaining({
        cwd: "/workspace/project",
        mcpConfigPath: "/tmp/paseo-pi-mcp/mcp.json",
        argv: ["pi", "--mode", "rpc", "--mcp-config", "/tmp/paseo-pi-mcp/mcp.json"],
      }),
    ]);
  });

  test("uses the configured command when resuming a session", async () => {
    const child = createPiChild();
    replyToCommands(child, () => ({}));
    const launches: PiRuntimeLaunch[] = [];
    const runtime = new PiCliRuntime({
      logger: pino({ level: "silent" }),
      command: ["pi"],
      runtimeSettings: {
        command: {
          mode: "replace",
          argv: ["custom-pi"],
        },
      },
      spawnProcess: (launch) => {
        launches.push(launch);
        return child;
      },
    });

    await runtime.startSession({ cwd: "/workspace/project", session: "/tmp/pi-session.jsonl" });

    expect(launches).toEqual([
      expect.objectContaining({
        cwd: "/workspace/project",
        session: "/tmp/pi-session.jsonl",
        argv: ["custom-pi", "--mode", "rpc", "--session", "/tmp/pi-session.jsonl"],
      }),
    ]);
  });

  test("does not append rpc mode when the configured command already includes a mode flag", async () => {
    const child = createPiChild();
    replyToCommands(child, () => ({}));
    const launches: PiRuntimeLaunch[] = [];
    const runtime = new PiCliRuntime({
      logger: pino({ level: "silent" }),
      command: ["pi"],
      runtimeSettings: {
        command: {
          mode: "replace",
          argv: ["custom-pi", "--mode", "json"],
        },
      },
      spawnProcess: (launch) => {
        launches.push(launch);
        return child;
      },
    });

    await runtime.startSession({ cwd: "/workspace/project" });

    expect(launches).toEqual([
      expect.objectContaining({
        cwd: "/workspace/project",
        argv: ["custom-pi", "--mode", "json"],
      }),
    ]);
  });

  test("delivers events separately from command responses", async () => {
    const child = createPiChild();
    replyToCommands(child, () => ({ models: [] }));
    const session = await createRuntime(child).startSession({ cwd: "/workspace/project" });
    const events: unknown[] = [];
    session.onEvent((event) => events.push(event));

    child.stdout.write(`${JSON.stringify({ type: "turn_start" })}\n`);
    await session.getAvailableModels();

    expect(events).toEqual([{ type: "turn_start" }]);
  });

  test("lists commands through the default Pi get_commands RPC", async () => {
    const child = createPiChild();
    const commandTypes: string[] = [];
    replyToCommands(child, (command) => {
      commandTypes.push(String(command.type));
      return {
        commands: [{ name: "review", description: "Review changes", source: "extension" }],
      };
    });
    const session = await createRuntime(child).startSession({ cwd: "/workspace/project" });

    await expect(session.getCommands()).resolves.toEqual([
      { name: "review", description: "Review changes", source: "extension" },
    ]);
    expect(commandTypes).toEqual(["get_commands"]);
  });

  test("keeps unicode line separators inside one JSONL record", async () => {
    const child = createPiChild();
    replyToCommands(child, () => ({}));
    const session = await createRuntime(child).startSession({ cwd: "/workspace/project" });
    const events: unknown[] = [];
    session.onEvent((event) => events.push(event));

    child.stdout.write(`${JSON.stringify({ type: "message", text: "a\u2028b\u2029c" })}\n`);

    expect(events).toEqual([{ type: "message", text: "a\u2028b\u2029c" }]);
  });

  test("rejects pending commands when the Pi process exits", async () => {
    const child = createPiChild();
    const session = await createRuntime(child).startSession({ cwd: "/workspace/project" });

    const state = session.getState();
    child.stderr.write("boom");
    const environment = session.environment;
    child.emit("exit", 1, null);
    expect(session.environment).toBe(environment);
    expect(environment).toBeDefined();

    await expect(state).rejects.toThrow("boom");
  });

  test("rejects pending commands when the Pi session closes", async () => {
    const child = createPiChild();
    const session = await createRuntime(child).startSession({ cwd: "/workspace/project" });

    const state = session.getState();
    const rejection = expect(state).rejects.toThrow("Pi RPC session is closed");
    await session.close();

    await rejection;
  });

  test("uses the configured RPC timeout and attributes the pending phase", async () => {
    vi.useFakeTimers();
    const child = createPiChild();
    const session = await createRuntime(child, [], { requestTimeoutMs: 100 }).startSession({
      cwd: "/workspace/project",
    });

    try {
      const state = session.getState();
      const rejection = expect(state).rejects.toThrow(
        "Pi RPC request timed out phase=get_state elapsedMs=100 timeoutMs=100",
      );
      await vi.advanceTimersByTimeAsync(100);
      await rejection;
    } finally {
      vi.useRealTimers();
      await session.close();
    }
  });

  test("prompt waits beyond the control-plane timeout while Pi runs extension preflight", async () => {
    vi.useFakeTimers();
    const child = createPiChild();
    const pendingPrompt = capturePendingCommand(child, "prompt");
    const session = await createRuntime(child).startSession({ cwd: "/workspace/project" });

    try {
      const promptPromise = session.prompt("hello");
      void promptPromise.catch(() => {});
      const promptCommand = await pendingPrompt;
      // An extension asks the user a question before the run starts; they answer two minutes later.
      await vi.advanceTimersByTimeAsync(120_000);
      writePiResponse(child, promptCommand, {});

      await expect(promptPromise).resolves.toMatchObject({ requestId: promptCommand.id });
    } finally {
      vi.useRealTimers();
      await session.close();
    }
  });

  test("compact waits beyond the default control-plane timeout for a late response", async () => {
    vi.useFakeTimers();
    const child = createPiChild();
    const pendingCompact = capturePendingCommand(child, "compact");
    const session = await createRuntime(child).startSession({ cwd: "/workspace/project" });

    try {
      const compactPromise = session.compact("focus on tests");
      const compactCommand = await pendingCompact;
      await vi.advanceTimersByTimeAsync(35_000);

      expect(compactCommand).toMatchObject({
        type: "compact",
        customInstructions: "focus on tests",
        id: expect.any(String),
      });

      writePiResponse(child, compactCommand, {
        summary: "done",
        firstKeptEntryId: "entry-1",
        tokensBefore: 120_000,
        estimatedTokensAfter: 20_000,
      });

      await expect(compactPromise).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
      await session.close();
    }
  });

  test("compact without a wall-clock timeout rejects when the session closes", async () => {
    const child = createPiChild();
    const pendingCompact = capturePendingCommand(child, "compact");
    const session = await createRuntime(child).startSession({ cwd: "/workspace/project" });

    const compactPromise = session.compact();
    await pendingCompact;

    const rejection = expect(compactPromise).rejects.toThrow("Pi RPC session is closed");
    await session.close();

    await rejection;
  });

  test("disposes the Pi process", async () => {
    const child = createPiChild();
    const session = await createRuntime(child).startSession({ cwd: "/workspace/project" });

    await session.close();

    expect(child.killedSignals).toContain("SIGTERM");
  });

  test("queues a prompt that arrives while Pi runs a turn it started itself", async () => {
    // Pi starts runs on its own (an extension message, a background result) and reports
    // them only at agent_start. Until then it rejects a prompt without streamingBehavior.
    const child = createPiChild();
    replyToCommands(child, (command) => {
      if (command.type !== "prompt") return {};
      if (!command.streamingBehavior) {
        throw new Error(
          "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
        );
      }
      return { disposition: "queued" };
    });
    const session = await createRuntime(child).startSession({ cwd: "/workspace/project" });

    await expect(session.prompt("check the build")).resolves.toMatchObject({
      requestId: expect.any(String),
    });
  });

  test("sends the steer RPC frame", async () => {
    const child = createPiChild();
    replyToCommands(child, () => ({}));
    const session = await createRuntime(child).startSession({ cwd: "/workspace/project" });

    const steerCommand = capturePendingCommand(child, "steer");
    await session.steer("focus on error handling", [
      { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
    ]);

    expect(await steerCommand).toMatchObject({
      type: "steer",
      message: "focus on error handling",
      images: [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }],
    });
  });

  test("sends the steer RPC frame without images", async () => {
    const child = createPiChild();
    replyToCommands(child, () => ({}));
    const session = await createRuntime(child).startSession({ cwd: "/workspace/project" });

    const steerCommand = capturePendingCommand(child, "steer");
    await session.steer("focus on error handling");

    const command = await steerCommand;
    expect(command).toMatchObject({ type: "steer", message: "focus on error handling" });
    expect(command.images).toBeUndefined();
  });

  test.each([
    { disposition: "started", agentInvoked: true },
    { disposition: "queued", agentInvoked: true },
  ])(
    "maps a $disposition prompt disposition to agentInvoked $agentInvoked",
    async ({ disposition, agentInvoked }) => {
      const child = createPiChild();
      replyToCommands(child, (command) => (command.type === "prompt" ? { disposition } : {}));
      const session = await createRuntime(child).startSession({ cwd: "/workspace/project" });

      await expect(session.prompt("summarize README.md")).resolves.toMatchObject({ agentInvoked });
    },
  );

  test("preserves an explicit agentInvoked result in a prompt response", async () => {
    const child = createPiChild();
    replyToCommands(child, () => ({ disposition: "started", agentInvoked: false }));
    const session = await createRuntime(child).startSession({ cwd: "/workspace/project" });

    await expect(session.prompt("hello")).resolves.toEqual({
      requestId: expect.any(String),
      agentInvoked: false,
    });
  });

  test("completes when an input extension handles a prompt without a model run", async () => {
    const child = createPiChild();
    replyToCommands(child, (command) => {
      if (command.type === "prompt") {
        const notification = {
          type: "extension_ui_request",
          id: "handled",
          method: "notify",
          message: "Handled by extension",
        };
        child.stdout.write(`${JSON.stringify(notification)}\n`);
        return { disposition: "handled" };
      }
      return { sessionId: "pi-session-1", isStreaming: false };
    });
    const client = new PiRpcAgentClient({
      logger: pino({ level: "silent" }),
      runtime: createRuntime(child),
    });
    const session = await client.createSession({ provider: "pi", cwd: "/workspace/project" });
    onTestFinished(() => session.close());

    await expect(session.run("hello")).resolves.toMatchObject({
      timeline: expect.arrayContaining([
        expect.objectContaining({ type: "notification", message: "Handled by extension" }),
      ]),
    });
  });

  test("waits for the reply when a handled slash command starts a model run", async () => {
    const child = createPiChild();
    let isStreaming = false;
    replyToCommands(child, (command) => {
      if (command.type === "prompt") {
        isStreaming = true;
        return { disposition: "handled" };
      }
      return { sessionId: "pi-session-1", isStreaming };
    });
    const client = new PiRpcAgentClient({
      logger: pino({ level: "silent" }),
      runtime: createRuntime(child),
    });
    const session = await client.createSession({ provider: "pi", cwd: "/workspace/project" });
    onTestFinished(() => session.close());

    const reply = session.run("/ask hello");
    // Pi acknowledges the command while its model run is starting, before agent_start.
    await waitForImmediate();
    await waitForImmediate();
    child.stdout.write(`${JSON.stringify({ type: "agent_start" })}\n`);
    const message = { role: "assistant", content: [{ type: "text", text: "Hello" }] };
    const update = {
      type: "message_update",
      message,
      assistantMessageEvent: { type: "text_delta", delta: "Hello" },
    };
    child.stdout.write(`${JSON.stringify(update)}\n`);
    child.stdout.write(
      `${JSON.stringify({ type: "agent_end", messages: [message], willRetry: false })}\n`,
    );
    child.stdout.write(`${JSON.stringify({ type: "agent_settled" })}\n`);

    await expect(reply).resolves.toMatchObject({ finalText: "Hello" });
  });

  test("sends the clear_queue RPC frame", async () => {
    const child = createPiChild();
    replyToCommands(child, () => ({}));
    const session = await createRuntime(child).startSession({ cwd: "/workspace/project" });

    const clearQueueCommand = capturePendingCommand(child, "clear_queue");
    await session.clearQueue();

    expect(await clearQueueCommand).toMatchObject({ type: "clear_queue" });
  });

  test("falls back to get_state when get_session_stats is unsupported", async () => {
    const child = createPiChild();
    let commandSequence: string[] = [];
    replyToCommands(child, (command) => {
      commandSequence.push(String(command.type));
      if (command.type === "get_session_stats") {
        // Simulate older OMP binary that doesn't support this RPC
        throw new Error(`Unknown command: ${command.type}`);
      }
      // get_state returns contextUsage for fallback
      return {
        sessionId: "pi-session-1",
        thinkingLevel: "medium" as const,
        isStreaming: false,
        isCompacting: false,
        steeringMode: "one-at-a-time" as const,
        followUpMode: "one-at-a-time" as const,
        interruptMode: "immediate" as const,
        messageCount: 0,
        queuedMessageCount: 0,
        todoPhases: [],
        contextUsage: { tokens: 1_100, contextWindow: 200_000 },
      };
    });
    const session = await createRuntime(child).startSession({ cwd: "/workspace/project" });

    const stats = await session.getSessionStats();

    expect(stats.contextUsage).toEqual({
      tokens: 1_100,
      contextWindow: 200_000,
    });
    expect(commandSequence).toEqual(["get_session_stats", "get_state"]);
  });

  test("returns full stats from get_session_stats without falling back", async () => {
    const child = createPiChild();
    let fallbackCalled = false;
    replyToCommands(child, (command) => {
      if (command.type === "get_state") {
        fallbackCalled = true;
      }
      return {
        tokens: { input: 500, output: 300, cacheRead: 100 },
        cost: 0.02,
        contextUsage: { tokens: 800, contextWindow: 200_000 },
      };
    });
    const session = await createRuntime(child).startSession({ cwd: "/workspace/project" });

    const stats = await session.getSessionStats();

    expect(stats).toMatchObject({
      tokens: { input: 500, output: 300, cacheRead: 100 },
      cost: 0.02,
      contextUsage: { tokens: 800, contextWindow: 200_000 },
    });
    // Should NOT have called get_state as a fallback
    expect(fallbackCalled).toBe(false);
  });

  test("does not fall back when get_session_stats returns cost:0", async () => {
    const child = createPiChild();
    let fallbackCalled = false;
    replyToCommands(child, (command) => {
      if (command.type === "get_state") {
        fallbackCalled = true;
      }
      return {
        tokens: { input: 200, output: 100 },
        cost: 0,
        contextUsage: { tokens: 500, contextWindow: 200_000 },
      };
    });
    const session = await createRuntime(child).startSession({ cwd: "/workspace/project" });

    const stats = await session.getSessionStats();

    expect(stats.tokens).toEqual({ input: 200, output: 100 });
    expect(stats.cost).toBe(0);
    expect(stats.contextUsage).toEqual({ tokens: 500, contextWindow: 200_000 });
    // Should NOT have called get_state as a fallback
    expect(fallbackCalled).toBe(false);
  });

  test("returns empty object when both get_session_stats and get_state fail", async () => {
    const child = createPiChild();
    replyToCommands(child, (command) => {
      throw new Error(`Unknown command: ${command.type}`);
    });
    const session = await createRuntime(child).startSession({ cwd: "/workspace/project" });

    const stats = await session.getSessionStats();

    // Neither RPC returned usable data — should resolve with empty object
    expect(stats).toEqual({});
  });

  // A dead runtime owns no turn, so interrupting it is already satisfied. Rejecting here
  // makes AgentManager treat the interrupt as unacknowledged and refuse the stop, which
  // pins the agent at `running` until the daemon restarts. See issue #3749.
  test("abort and clearQueue resolve once the Pi process has exited", async () => {
    const child = createPiChild();
    const session = await createRuntime(child).startSession({ cwd: "/workspace/project" });

    child.emit("exit", 1, null);

    await expect(session.clearQueue()).resolves.toBeUndefined();
    await expect(session.abort()).resolves.toBeUndefined();
  });

  test("abort resolves when the Pi process exits while the abort is in flight", async () => {
    const child = createPiChild();
    const session = await createRuntime(child).startSession({ cwd: "/workspace/project" });
    exitOnCommand(child, "abort");

    await expect(session.abort()).resolves.toBeUndefined();
  });
});

async function createHistoryTestDirectory(prefix: string): Promise<string> {
  const artifacts = path.resolve(".artifacts/pi-timeline");
  await mkdir(artifacts, { recursive: true });
  return mkdtemp(path.join(artifacts, prefix));
}

test("reads complete persisted history instead of compacted RPC context", async () => {
  const root = await createHistoryTestDirectory("runtime-");
  const file = path.join(root, "session.jsonl");
  const records = [
    { type: "session", version: 3, id: "session" },
    {
      type: "message",
      id: "old-user",
      parentId: "system",
      message: { role: "user", content: "before compaction" },
    },
    {
      type: "message",
      id: "old-answer",
      parentId: "old-user",
      message: { role: "assistant", content: [{ type: "text", text: "old answer" }] },
    },
    { type: "compaction", id: "compact", parentId: "old-answer", summary: "summary" },
    {
      type: "message",
      id: "new-user",
      parentId: "compact",
      message: { role: "user", content: "after compaction" },
    },
  ];
  records.splice(1, 0, {
    type: "message",
    id: "system",
    parentId: null,
    message: { role: "system", content: "private instructions" },
  });
  const contents = records.map((row) => JSON.stringify(row)).join("\n");
  await writeFile(file, contents);
  const child = createPiChild();
  onPiCommand(child, (command) =>
    writePiResponse(
      child,
      command,
      command.type === "get_state" ? { sessionFile: file } : { messages: [records[5].message] },
    ),
  );
  const runtime = await createRuntime(child).startSession({ cwd: root });
  try {
    const history = await runtime.getHistory();
    expect(history.userEntries.map((entry) => entry.id)).toEqual(["old-user", "new-user"]);
    expect(history.messages).toEqual([records[2].message, records[3].message, records[5].message]);
    expect(await readFile(file, "utf8")).toBe(contents);
    await writeFile(
      file,
      contents +
        '\n{"type":"custom","id":"rewind","parentId":"old-answer","customType":"paseo_rewind"}',
    );
    expect((await runtime.getHistory()).userEntries.map((entry) => entry.id)).toEqual(["old-user"]);
    await writeFile(
      file,
      contents + '\n{"type":"custom","id":"rewind","parentId":null,"customType":"paseo_rewind"}',
    );
    expect((await runtime.getHistory()).messages).toEqual([]);
    await writeFile(file, contents + '\n{"type":"custom","id":"bad","parentId":"missing"}');
    await expect(runtime.getHistory()).rejects.toThrow("Missing Pi transcript ancestor");
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("permits the unpersisted empty new session but refuses a missing resumed transcript", async () => {
  const root = await createHistoryTestDirectory("empty-");
  const file = path.join(root, "not-created.jsonl");
  const child = createPiChild();
  onPiCommand(child, (command) =>
    writePiResponse(child, command, { sessionFile: file, messageCount: 0 }),
  );
  const runtime = createRuntime(child);
  const fresh = await runtime.startSession({ cwd: root });
  try {
    expect(await fresh.getHistory()).toEqual({ messages: [], userEntries: [] });
  } finally {
    await fresh.close();
  }
  const resumedChild = createPiChild();
  onPiCommand(resumedChild, (command) =>
    writePiResponse(resumedChild, command, { sessionFile: file, messageCount: 0 }),
  );
  const resumed = await createRuntime(resumedChild).startSession({ cwd: root, session: file });
  try {
    await expect(resumed.getHistory()).rejects.toThrow("ENOENT");
  } finally {
    await resumed.close();
    await rm(root, { recursive: true, force: true });
  }
});
