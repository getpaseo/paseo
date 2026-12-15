import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import {
  query as sdkQuery,
  type Options,
  type Query,
  type SpawnOptions as ClaudeSpawnOptions,
  type SpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, test, vi } from "vitest";

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import * as spawnUtils from "../../../../utils/spawn.js";
import { ClaudeAgentClient } from "./agent.js";
import type { ClaudeQueryInput } from "./query.js";

function createQueryMock(events: unknown[]): Query {
  let index = 0;
  return {
    next: vi.fn(async () =>
      index < events.length
        ? { done: false, value: events[index++] }
        : { done: true, value: undefined },
    ),
    return: vi.fn(async () => ({ done: true, value: undefined })),
    interrupt: vi.fn(async () => undefined),
    close: vi.fn(() => undefined),
    setPermissionMode: vi.fn(async () => undefined),
    setModel: vi.fn(async () => undefined),
    supportedModels: vi.fn(async () => [{ value: "opus", displayName: "Opus" }]),
    supportedCommands: vi.fn(async () => []),
    rewindFiles: vi.fn(async () => ({ canRewind: true })),
    [Symbol.asyncIterator]() {
      return this;
    },
  } as Query;
}

function createChildProcessStub(): ChildProcess & { killSignals: (NodeJS.Signals | number)[] } {
  const child = new EventEmitter() as ChildProcess & {
    killSignals: (NodeJS.Signals | number)[];
  };
  child.stderr = new EventEmitter() as ChildProcess["stderr"];
  child.killSignals = [];
  // A real child dies when signalled; without this teardown waits out its timeouts.
  child.kill = ((signal?: NodeJS.Signals | number) => {
    child.killSignals.push(signal ?? "SIGTERM");
    child.emit("exit", null, typeof signal === "string" ? signal : "SIGTERM");
    return true;
  }) as ChildProcess["kill"];
  return child;
}

const SPAWN_OPTIONS: ClaudeSpawnOptions = {
  command: "node",
  args: ["claude.js"],
  cwd: process.cwd(),
  env: {},
  signal: new AbortController().signal,
};

describe("Claude spawn override", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("bypasses the shell when spawning Claude Code", async () => {
    let capturedOptions: Options | undefined;
    const queryFactory = vi.fn(({ options }: ClaudeQueryInput) => {
      capturedOptions = options;
      return createQueryMock([
        {
          type: "system",
          subtype: "init",
          session_id: "claude-spawn-shell-regression-session",
          permissionMode: "default",
          model: "opus",
        },
        {
          type: "assistant",
          message: { content: "done" },
        },
        {
          type: "result",
          subtype: "success",
          usage: {
            input_tokens: 1,
            cache_read_input_tokens: 0,
            output_tokens: 1,
          },
          total_cost_usd: 0,
        },
      ]);
    });
    const spawnSpy = vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(createChildProcessStub());
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
    });

    try {
      await session.run("spawn shell regression");
      capturedOptions?.spawnClaudeCodeProcess?.({
        command: "node",
        args: ["claude.js", "--mcp-config", '{"mcpServers":{"paseo":{"type":"http"}}}'],
        cwd: process.cwd(),
        env: {},
        signal: new AbortController().signal,
      } satisfies ClaudeSpawnOptions);
    } finally {
      await session.close();
    }

    const claudeSpawnCall = spawnSpy.mock.calls.find(([, args]) => args[0] === "claude.js");
    expect(claudeSpawnCall).toBeDefined();
    const spawnOptions = claudeSpawnCall?.[2];
    expect(spawnOptions?.shell).toBe(false);
  });

  test.each(["2.1.326", undefined])(
    "keeps MCP credentials out of argv for Claude %s",
    async (version) => {
      let capturedOptions: Options | undefined;
      const queryFactory = vi.fn(({ options }: ClaudeQueryInput) => {
        capturedOptions = options;
        return createQueryMock([]);
      });
      const client = new ClaudeAgentClient({
        logger: createTestLogger(),
        queryFactory,
        resolveBinary: async () => "/test/claude/bin",
        resolveVersion: async () => {
          if (version === undefined) throw new Error("Unrecognized wrapper version");
          return version;
        },
      });
      const session = await client.createSession({
        provider: "claude",
        cwd: process.cwd(),
        mcpServers: {
          paseo: {
            type: "http",
            url: "http://127.0.0.1:6767/_internal/mcp/agents?callerAgentId=agent-1",
            headers: { Authorization: "Bearer secret-token" },
          },
        },
      });
      await (session as unknown as { ensureQuery(): Promise<unknown> }).ensureQuery();
      await session.close();
      if (!capturedOptions) {
        throw new Error("Claude query options were not captured");
      }

      // Feed Paseo's options to the real SDK and record the argv it would launch with.
      let launchArgs: string[] | undefined;
      let stdinText = "";
      const stdin = new PassThrough();
      stdin.on("data", (chunk: Buffer) => {
        stdinText += chunk.toString("utf8");
      });
      const abortController = new AbortController();
      const sdk = sdkQuery({
        prompt: "hello",
        options: {
          ...capturedOptions,
          abortController,
          spawnClaudeCodeProcess: (spawnOptions: ClaudeSpawnOptions): SpawnedProcess => {
            launchArgs = spawnOptions.args;
            const child = new EventEmitter() as EventEmitter & SpawnedProcess;
            Object.assign(child, {
              stdin,
              stdout: new PassThrough(),
              killed: false,
              exitCode: null,
              kill: () => true,
            });
            return child;
          },
        },
      });
      // The fake process never answers, so the first message never arrives; only the launch matters.
      void sdk.next().catch(() => undefined);
      try {
        await vi.waitFor(() => expect(launchArgs).toBeDefined());
        expect(launchArgs?.includes("--mcp-config")).toBe(false);
        expect(launchArgs?.some((arg) => arg.includes("secret-token"))).toBe(false);
        await vi.waitFor(() => {
          expect(stdinText).toContain("secret-token");
        });
      } finally {
        abortController.abort();
      }
    },
  );

  test("omits --mcp-config and --await-initialize when only in-process Paseo SDK tools are attached", async () => {
    let capturedOptions: Options | undefined;
    const queryFactory = vi.fn(({ options }: ClaudeQueryInput) => {
      capturedOptions = options;
      return createQueryMock([]);
    });
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
      resolveVersion: async () => "2.1.300",
    });
    const session = await client.createSession(
      { provider: "claude", cwd: process.cwd() },
      {
        paseoTools: {
          tools: new Map(),
          getTool: () => undefined,
          executeTool: async () => ({ content: [] }),
        },
      },
    );
    await (session as unknown as { ensureQuery(): Promise<unknown> }).ensureQuery();
    await session.close();
    if (!capturedOptions) {
      throw new Error("Claude query options were not captured");
    }

    let launchArgs: string[] | undefined;
    let stdinText = "";
    const stdin = new PassThrough();
    stdin.on("data", (chunk: Buffer) => {
      stdinText += chunk.toString("utf8");
    });
    const abortController = new AbortController();
    const sdk = sdkQuery({
      prompt: "hello",
      options: {
        ...capturedOptions,
        abortController,
        spawnClaudeCodeProcess: (spawnOptions: ClaudeSpawnOptions): SpawnedProcess => {
          launchArgs = spawnOptions.args;
          const child = new EventEmitter() as EventEmitter & SpawnedProcess;
          Object.assign(child, {
            stdin,
            stdout: new PassThrough(),
            killed: false,
            exitCode: null,
            kill: () => true,
          });
          return child;
        },
      },
    });
    void sdk.next().catch(() => undefined);
    try {
      await vi.waitFor(() => expect(launchArgs).toBeDefined());
      expect(launchArgs?.includes("--mcp-config")).toBe(false);
      expect(launchArgs?.includes("--await-initialize")).toBe(false);
      await vi.waitFor(() => {
        expect(stdinText).toContain('"sdkMcpServers":["paseo"]');
      });
      expect(stdinText).not.toContain('"mcpServers"');
    } finally {
      abortController.abort();
    }
  });

  test("falls back cleanly via real SDK query when a pre-2.1.326 binary omits mcp_servers_applied", async () => {
    const spawnCalls: Array<{ args: string[]; initRequest: Record<string, unknown> | null }> = [];
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      resolveBinary: async () => "/test/claude/bin",
      resolveVersion: async () => {
        throw new Error("Unable to parse Claude Code version from --version output");
      },
      queryFactory: ({ prompt, options }) =>
        sdkQuery({
          prompt,
          options: {
            ...options,
            spawnClaudeCodeProcess: (spawnOptions: ClaudeSpawnOptions): SpawnedProcess => {
              const call: { args: string[]; initRequest: Record<string, unknown> | null } = {
                args: [...spawnOptions.args],
                initRequest: null,
              };
              spawnCalls.push(call);
              const stdin = new PassThrough();
              const stdout = new PassThrough();
              const child = new EventEmitter() as EventEmitter & SpawnedProcess;
              let killed = false;
              let buffer = "";
              stdin.on("data", (chunk: Buffer) => {
                buffer += chunk.toString("utf8");
                let newline = buffer.indexOf("\n");
                while (newline >= 0) {
                  const line = buffer.slice(0, newline).trim();
                  buffer = buffer.slice(newline + 1);
                  if (line) {
                    const frame = JSON.parse(line) as {
                      type?: string;
                      request_id?: string;
                      request?: Record<string, unknown>;
                    };
                    if (
                      frame.type === "control_request" &&
                      frame.request?.subtype === "initialize"
                    ) {
                      call.initRequest = frame.request;
                      // Simulate pre-2.1.326 Claude Code: omits mcp_servers_applied and reports version 2.1.300.
                      stdout.write(
                        `${JSON.stringify({
                          type: "control_response",
                          response: {
                            subtype: "success",
                            request_id: frame.request_id,
                            response: {
                              commands: [{ name: "help", description: "Help" }],
                              models: [],
                              agents: [],
                              claude_code_version: "2.1.300",
                            },
                          },
                        })}\n`,
                      );
                    }
                  }
                  newline = buffer.indexOf("\n");
                }
              });
              Object.assign(child, {
                stdin,
                stdout,
                get killed() {
                  return killed;
                },
                exitCode: null,
                kill: () => {
                  if (!killed) {
                    killed = true;
                    stdout.end();
                    child.emit("exit", 0, null);
                  }
                  return true;
                },
              });
              return child;
            },
          },
        }),
    });

    const session = await client.createSession(
      {
        provider: "claude",
        cwd: process.cwd(),
        mcpServers: {
          docs: {
            type: "http",
            url: "http://127.0.0.1:9999/mcp",
            headers: { Authorization: "Bearer secret-token" },
          },
        },
      },
      {
        paseoTools: {
          tools: new Map(),
          getTool: () => undefined,
          executeTool: async () => ({ content: [] }),
        },
      },
    );
    const events: Array<{
      type: string;
      item?: { type: string; level?: string; message?: string };
    }> = [];
    session.subscribe((event) => {
      events.push(event as (typeof events)[number]);
    });
    try {
      const commands = await session.listCommands?.();
      expect(commands).toEqual(expect.arrayContaining([expect.objectContaining({ name: "help" })]));
      expect(spawnCalls).toHaveLength(2);
      // First attempt: no secret in argv, external docs sent via initialize
      expect(spawnCalls[0]?.args.includes("--mcp-config")).toBe(false);
      expect(spawnCalls[0]?.args.some((arg) => arg.includes("secret-token"))).toBe(false);
      expect(spawnCalls[0]?.initRequest?.mcpServers).toBeDefined();
      // Second attempt: no --mcp-config, no --await-initialize, no external mcpServers, keeps sdkMcpServers: ["paseo"]
      expect(spawnCalls[1]?.args.includes("--mcp-config")).toBe(false);
      expect(spawnCalls[1]?.args.includes("--await-initialize")).toBe(false);
      expect(spawnCalls[1]?.initRequest?.mcpServers).toBeUndefined();
      expect(spawnCalls[1]?.initRequest?.sdkMcpServers).toEqual(["paseo"]);
      expect(events).toContainEqual({
        type: "timeline",
        provider: "claude",
        item: {
          type: "notification",
          level: "warning",
          message: expect.stringMatching(/docs.*2\.1\.300.*2\.1\.326/s),
        },
      });
    } finally {
      await session.close();
    }
  });

  test("starts Claude Code behind the session's launch wrap", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "claude-launch-wrap-"));
    const launcher = path.join(root, "launcher.mjs");
    await writeFile(launcher, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
    let capturedOptions: Options | undefined;
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory: ({ options }: ClaudeQueryInput) => {
        capturedOptions = options;
        return createQueryMock([]);
      },
      resolveBinary: async () => "/test/claude/bin",
      resolveVersion: async () => "2.1.326",
    });
    const session = await client.createSession(
      { provider: "claude", cwd: root },
      { wrap: [process.execPath, launcher, "--sandbox"] },
    );
    try {
      await (session as unknown as { ensureQuery(): Promise<unknown> }).ensureQuery();
      const child = capturedOptions?.spawnClaudeCodeProcess?.({
        command: "/test/claude/bin",
        args: ["--output-format", "stream-json"],
        cwd: root,
        env: {},
        signal: new AbortController().signal,
      }) as ChildProcess | undefined;
      if (!child?.stdout) throw new Error("Claude Code was not spawned");
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      await new Promise((resolve) => child.once("close", resolve));
      expect(JSON.parse(stdout)).toEqual([
        "--sandbox",
        "/test/claude/bin",
        "--output-format",
        "stream-json",
      ]);
    } finally {
      await session.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

test("two concurrent launches share one Claude process, and close tears it down", async () => {
  // Reopening a chat lists its commands from both the app and plugins simultaneously.
  // Both are control-plane reads going through the same lazy launch. Without a single-flight
  // guard each spawned its own `claude`, and `close()` only tracked the second child: the first
  // one, and every MCP server under it, outlived the session.
  const launchedOptions: Options[] = [];
  const queryFactory = vi.fn(({ options }: ClaudeQueryInput) => {
    launchedOptions.push(options);
    return createQueryMock([]);
  });
  const child = createChildProcessStub();
  vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(child);
  const client = new ClaudeAgentClient({
    logger: createTestLogger(),
    queryFactory,
    resolveBinary: async () => "/test/claude/bin",
  });
  const session = await client.createSession({ provider: "claude", cwd: process.cwd() });

  try {
    const [first, second] = await Promise.all([session.listCommands!(), session.listCommands!()]);
    expect(first).toEqual(second);
    expect(queryFactory).toHaveBeenCalledTimes(1);

    // Spawn through the same port production uses, once per launched query.
    for (const options of launchedOptions) options.spawnClaudeCodeProcess?.(SPAWN_OPTIONS);
    expect(launchedOptions).toHaveLength(1);
  } finally {
    await session.close();
  }

  expect(child.killSignals.length).toBeGreaterThan(0);
});

test("a launch a restart superseded is retired before the caller runs on it", async () => {
  // `resolveThinkingConfig` reads the settings once, before the launch's options are fixed. A
  // setting written while that launch is in flight — a model or thinking switch, a rewind — is not
  // in it. Callers waiting on the launch must not run their turn on the stale options: the shared
  // launch is retired and replaced once, still single-flight.
  const launchedOptions: Options[] = [];
  let releaseLaunch: (() => void) | undefined;
  const launchGate = new Promise<void>((resolve) => {
    releaseLaunch = resolve;
  });
  let resolveBinaryEntered: (() => void) | undefined;
  const resolveBinaryStarted = new Promise<void>((resolve) => {
    resolveBinaryEntered = resolve;
  });
  const queryFactory = vi.fn(({ options }: ClaudeQueryInput) => {
    launchedOptions.push(options);
    return createQueryMock([]);
  });
  vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(createChildProcessStub());
  const client = new ClaudeAgentClient({
    logger: createTestLogger(),
    queryFactory,
    resolveBinary: async () => {
      resolveBinaryEntered?.();
      await launchGate;
      return "/test/claude/bin";
    },
  });
  const session = await client.createSession({ provider: "claude", cwd: process.cwd() });

  try {
    const first = session.listCommands!();
    await resolveBinaryStarted;
    await session.setThinkingOption!("high");
    const second = session.listCommands!();
    releaseLaunch?.();
    await Promise.all([first, second]);

    // The second launch is the one the setting asked for; the first ran on what it superseded.
    expect(launchedOptions.map((options) => options.effort)).toEqual([undefined, "high"]);
    expect(queryFactory).toHaveBeenCalledTimes(2);
  } finally {
    releaseLaunch?.();
    await session.close();
  }
});

test("a restart requested before the first launch does not spawn a second Claude", async () => {
  // The thinking and model setters mark a restart even when no query exists yet. The first launch
  // reads those settings, so its options already carry them: treating the mark as pending would
  // retire the fresh query and spawn a second `claude`.
  const launchedOptions: Options[] = [];
  const queryFactory = vi.fn(({ options }: ClaudeQueryInput) => {
    launchedOptions.push(options);
    return createQueryMock([]);
  });
  const child = createChildProcessStub();
  vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(child);
  const client = new ClaudeAgentClient({
    logger: createTestLogger(),
    queryFactory,
    resolveBinary: async () => "/test/claude/bin",
  });
  const session = await client.createSession({ provider: "claude", cwd: process.cwd() });

  try {
    await session.setThinkingOption!("high");
    const [first, second] = await Promise.all([session.listCommands!(), session.listCommands!()]);

    expect(first).toEqual(second);
    expect(launchedOptions.map((options) => options.effort)).toEqual(["high"]);
    expect(queryFactory).toHaveBeenCalledTimes(1);
  } finally {
    await session.close();
  }
});

test("a launch that throws does not leave the session refusing option changes", async () => {
  // A queryFactory that throws — or options the SDK rejects — must still clear the launch flag,
  // otherwise `applyOptions` refuses every non-live option change for the rest of the session.
  let launches = 0;
  const launchedOptions: Options[] = [];
  const queryFactory = vi.fn(({ options }: ClaudeQueryInput) => {
    launches += 1;
    launchedOptions.push(options);
    if (launches === 1) throw new Error("claude could not start");
    return createQueryMock([]);
  });
  const child = createChildProcessStub();
  vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(child);
  const client = new ClaudeAgentClient({
    logger: createTestLogger(),
    queryFactory,
    resolveBinary: async () => "/test/claude/bin",
  });
  const session = await client.createSession({ provider: "claude", cwd: process.cwd() });

  try {
    await expect(session.listCommands!()).rejects.toThrow("claude could not start");

    // Non-live options apply on the next launch, so this must not be refused.
    await expect(session.applyOptions!({ allowedTools: ["Read"] })).resolves.toBeUndefined();
    // A later launch works, and it carries the change.
    await expect(session.listCommands!()).resolves.toContainEqual(
      expect.objectContaining({ name: "rewind" }),
    );
    expect(queryFactory).toHaveBeenCalledTimes(2);
    expect(launchedOptions.at(-1)?.allowedTools).toEqual(["Read"]);
  } finally {
    await session.close();
  }
});
