import { EventEmitter } from "node:events";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import type {
  Options,
  Query,
  SpawnOptions as ClaudeSpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, test, vi } from "vitest";

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import * as spawnUtils from "../../../../utils/spawn.js";
import type { AgentStreamEvent } from "../../agent-sdk-types.js";
import { ClaudeAgentClient } from "./agent.js";
import type { ClaudeQueryInput } from "./query.js";

interface QueryMockOptions {
  // Runs while the session retires this query, modelling a process that dies as
  // part of the retirement handshake.
  onReturn?: () => void;
  // Awaited once the scripted events run out, so the query stays open the way a
  // real one does. Resolving it with a value delivers one more event.
  tail?: Promise<unknown>;
}

function createQueryMock(events: unknown[], options: QueryMockOptions = {}): Query {
  let index = 0;
  return {
    next: vi.fn(async () => {
      if (index < events.length) {
        return { done: false, value: events[index++] };
      }
      const late = await options.tail;
      if (late !== undefined) {
        options.tail = undefined;
        return { done: false, value: late };
      }
      return { done: true, value: undefined };
    }),
    return: vi.fn(async () => {
      options.onReturn?.();
      return { done: true, value: undefined };
    }),
    interrupt: vi.fn(async () => undefined),
    close: vi.fn(() => undefined),
    setPermissionMode: vi.fn(async () => undefined),
    setModel: vi.fn(async () => undefined),
    applyFlagSettings: vi.fn(async () => undefined),
    supportedModels: vi.fn(async () => [{ value: "opus", displayName: "Opus" }]),
    supportedCommands: vi.fn(async () => []),
    rewindFiles: vi.fn(async () => ({ canRewind: true })),
    [Symbol.asyncIterator]() {
      return this;
    },
  } as Query;
}

function createAcknowledgingQuery(prompt: ClaudeQueryInput["prompt"], events: unknown[]): Query {
  if (typeof prompt === "string") throw new Error("Expected a streaming prompt");
  const submitted = prompt[Symbol.asyncIterator]().next();
  const query = createQueryMock([
    { ...(events[0] as object), claude_code_version: "2.1.310" },
    ...events.slice(1),
  ]);
  const nextEvent = query.next.bind(query);
  let acknowledged = false;
  query.next = async () => {
    if (acknowledged) return nextEvent();
    acknowledged = true;
    const { value } = await submitted;
    return {
      done: false,
      value: { type: "command_lifecycle", command_uuid: value.uuid, state: "started" },
    } as Awaited<ReturnType<Query["next"]>>;
  };
  return query;
}

function createChildProcessStub(): ChildProcess & { killSignals: (NodeJS.Signals | number)[] } {
  const child = new EventEmitter() as ChildProcess & {
    killSignals: (NodeJS.Signals | number)[];
  };
  child.stderr = new EventEmitter() as ChildProcess["stderr"];
  child.killSignals = [];
  // A real child dies when signalled; without this the teardown path waits out
  // its full graceful + force timeout on every test.
  child.kill = ((signal?: NodeJS.Signals | number) => {
    child.killSignals.push(signal ?? "SIGTERM");
    child.emit("exit", null, typeof signal === "string" ? signal : "SIGTERM");
    return true;
  }) as ChildProcess["kill"];
  return child;
}

const COMPLETED_TURN_EVENTS = [
  {
    type: "system",
    subtype: "init",
    session_id: "claude-runtime-exit-session",
    permissionMode: "default",
    model: "opus",
  },
  { type: "assistant", message: { content: "SPAWNED" } },
  {
    type: "result",
    subtype: "success",
    usage: { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 1 },
    total_cost_usd: 0,
  },
];

const RUNNING_WORKFLOW_TURN_EVENTS = [
  COMPLETED_TURN_EVENTS[0],
  {
    type: "assistant",
    message: {
      content: [
        {
          type: "tool_use",
          id: "toolu_workflow",
          name: "Workflow",
          input: { workflow: "spec" },
        },
      ],
    },
  },
  {
    type: "system",
    subtype: "task_started",
    task_id: "wf-1",
    tool_use_id: "toolu_workflow",
    task_type: "local_workflow",
    description: "Run the spec workflow",
  },
  {
    type: "system",
    subtype: "task_updated",
    task_id: "wf-1",
    patch: { status: "running", is_backgrounded: true },
  },
  COMPLETED_TURN_EVENTS[2],
];

const BACKGROUND_SHELL_TURN_EVENTS = [
  COMPLETED_TURN_EVENTS[0],
  {
    type: "system",
    subtype: "background_tasks_changed",
    tasks: [
      { task_id: "bash-1", task_type: "local_bash", description: "sleep 20" },
      { task_id: "wf-1", task_type: "local_workflow", description: "Run the spec workflow" },
    ],
    uuid: "00000000-0000-4000-8000-000000000001",
    session_id: "claude-runtime-exit-session",
  },
  COMPLETED_TURN_EVENTS[1],
  COMPLETED_TURN_EVENTS[2],
];

const MISSING_RESUMED_CONVERSATION_RESULT = {
  type: "result",
  subtype: "error_during_execution",
  errors: ["No conversation found with session ID: claude-runtime-exit-session"],
};

const SPAWN_OPTIONS: ClaudeSpawnOptions = {
  command: "node",
  args: ["claude.js"],
  cwd: process.cwd(),
  env: {},
  signal: new AbortController().signal,
};

describe("Claude runtime exit", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  test("reports a turn failure when the process dies while the session is idle", async () => {
    let capturedOptions: Options | undefined;
    const queryFactory = vi.fn(({ options }: ClaudeQueryInput) => {
      capturedOptions = options;
      return createQueryMock(COMPLETED_TURN_EVENTS);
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
      await session.run("start a background shell");
      capturedOptions?.spawnClaudeCodeProcess?.(SPAWN_OPTIONS);

      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));

      child.emit("exit", 1, null);

      const failure = events.find((event) => event.type === "turn_failed");
      expect(failure).toBeDefined();
      expect(failure && "error" in failure ? failure.error : "").toContain("background shells");
    } finally {
      await session.close();
    }
  });

  test("stays quiet when the idle process exits cleanly with nothing running", async () => {
    let capturedOptions: Options | undefined;
    const queryFactory = vi.fn(({ options, prompt }: ClaudeQueryInput) => {
      capturedOptions = options;
      return createAcknowledgingQuery(prompt, COMPLETED_TURN_EVENTS);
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
      await session.run("first turn");
      await expect.poll(() => session.canStopRuntime?.()).toBe(true);
      capturedOptions?.spawnClaudeCodeProcess?.(SPAWN_OPTIONS);

      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));

      child.emit("exit", 0, null);

      expect(events.some((event) => event.type === "turn_failed")).toBe(false);
    } finally {
      await session.close();
    }
  });

  test.each([0, 1])("fails a running workflow on idle exit with code %i", async (code) => {
    let capturedOptions: Options | undefined;
    const queryFactory = vi.fn(({ options, prompt }: ClaudeQueryInput) => {
      capturedOptions = options;
      return createAcknowledgingQuery(prompt, RUNNING_WORKFLOW_TURN_EVENTS);
    });
    const child = createChildProcessStub();
    vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(child);
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({ provider: "claude", cwd: process.cwd() });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    try {
      await session.run("run a workflow in the background");
      await expect.poll(() => session.canStopRuntime?.()).toBe(true);
      capturedOptions?.spawnClaudeCodeProcess?.(SPAWN_OPTIONS);
      child.emit("exit", code, null);

      expect(events.some((event) => event.type === "turn_failed")).toBe(true);
      const workflowUpserts = events
        .filter((event) => event.type === "provider_subagent")
        .map((event) => event.event)
        .filter((event) => event.type === "upsert" && event.id === "toolu_workflow");
      expect(workflowUpserts[0]).toMatchObject({ title: "Workflow", status: "running" });
      expect(workflowUpserts.at(-1)).toMatchObject({ status: "failed" });
    } finally {
      await session.close();
    }
  });

  test("stays quiet when the process exits during an intentional teardown", async () => {
    let capturedOptions: Options | undefined;
    const queryFactory = vi.fn(({ options }: ClaudeQueryInput) => {
      capturedOptions = options;
      return createQueryMock(COMPLETED_TURN_EVENTS);
    });
    const child = createChildProcessStub();
    vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(child);
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({ provider: "claude", cwd: process.cwd() });

    await session.run("start a background shell");
    capturedOptions?.spawnClaudeCodeProcess?.(SPAWN_OPTIONS);

    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await session.close();
    child.emit("exit", 0, null);

    expect(events.some((event) => event.type === "turn_failed")).toBe(false);
  });

  test("stays quiet when a query restart retires the process", async () => {
    let capturedOptions: Options | undefined;
    const child = createChildProcessStub();
    const queryFactory = vi.fn(({ options }: ClaudeQueryInput) => {
      capturedOptions = options;
      // A real query stays open between turns, so hold it open; the process
      // dies when the session retires it, as ending its stdin does in practice.
      return createQueryMock(RUNNING_WORKFLOW_TURN_EVENTS, {
        tail: new Promise<never>(() => undefined),
        onReturn: () => child.emit("exit", 0, null),
      });
    });
    vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(child);
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({ provider: "claude", cwd: process.cwd() });

    try {
      await session.run("first turn");
      capturedOptions?.spawnClaudeCodeProcess?.(SPAWN_OPTIONS);

      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));

      // Restarts the query on the next call, which retires the current process
      // while no turn is running.
      await session.setThinkingOption(null);
      await session.listCommands();

      expect(events.some((event) => event.type === "turn_failed")).toBe(false);
      expect(events).toContainEqual({
        type: "provider_subagent",
        provider: "claude",
        event: { type: "upsert", id: "toolu_workflow", status: "failed" },
      });
    } finally {
      await session.close();
    }
  });

  test("reports background tasks except subagents as background work", async () => {
    const queryFactory = vi.fn(() => createQueryMock(BACKGROUND_SHELL_TURN_EVENTS));
    vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(createChildProcessStub());
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({ provider: "claude", cwd: process.cwd() });

    try {
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));

      await session.run("start a background shell");

      expect(events).toContainEqual(
        expect.objectContaining({
          type: "background_work",
          provider: "claude",
          items: [{ id: "bash-1", kind: "shell", description: "sleep 20", canStop: true }],
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("empties background work when the process dies while idle", async () => {
    let capturedOptions: Options | undefined;
    const queryFactory = vi.fn(({ options }: ClaudeQueryInput) => {
      capturedOptions = options;
      return createQueryMock(BACKGROUND_SHELL_TURN_EVENTS);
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
      await session.run("start a background shell");
      capturedOptions?.spawnClaudeCodeProcess?.(SPAWN_OPTIONS);
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));

      child.emit("exit", 1, null);

      expect(events).toContainEqual(
        expect.objectContaining({ type: "background_work", provider: "claude", items: null }),
      );
    } finally {
      await session.close();
    }
  });

  test.each([0, 1])("reports idle exit code %i before clearing background work", async (code) => {
    let capturedOptions: Options | undefined;
    const queryFactory = vi.fn(({ options, prompt }: ClaudeQueryInput) => {
      capturedOptions = options;
      return createAcknowledgingQuery(prompt, BACKGROUND_SHELL_TURN_EVENTS);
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
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));
      await session.run("start a background shell");
      await expect
        .poll(() => events)
        .toContainEqual(expect.objectContaining({ type: "turn_completed" }));
      expect(await session.canStopRuntime?.()).toBe(false);
      capturedOptions?.spawnClaudeCodeProcess?.(SPAWN_OPTIONS);
      events.length = 0;

      child.emit("exit", code, null);

      // A watcher that sees the work end first takes the idle child for settled.
      expect(
        events
          .filter((event) => event.type === "turn_failed" || event.type === "background_work")
          .map((event) => event.type),
      ).toEqual(["turn_failed", "background_work"]);
      expect(session.hasPendingWakeup?.()).toBe(false);
    } finally {
      await session.close();
    }
  });

  test("empties background work when a query restart retires the process", async () => {
    let capturedOptions: Options | undefined;
    const child = createChildProcessStub();
    const queryFactory = vi.fn(({ options }: ClaudeQueryInput) => {
      capturedOptions = options;
      return createQueryMock(BACKGROUND_SHELL_TURN_EVENTS, {
        tail: new Promise<never>(() => undefined),
        onReturn: () => child.emit("exit", 0, null),
      });
    });
    vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(child);
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({ provider: "claude", cwd: process.cwd() });

    try {
      await session.run("start a background shell");
      capturedOptions?.spawnClaudeCodeProcess?.(SPAWN_OPTIONS);
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));

      await session.setThinkingOption(null);
      await session.listCommands();

      expect(events).toContainEqual(
        expect.objectContaining({ type: "background_work", provider: "claude", items: null }),
      );
    } finally {
      await session.close();
    }
  });

  test("keeps the process and its background work when the effort level changes", async () => {
    let capturedOptions: Options | undefined;
    const child = createChildProcessStub();
    const query = createQueryMock(BACKGROUND_SHELL_TURN_EVENTS, {
      tail: new Promise<never>(() => undefined),
      onReturn: () => child.emit("exit", 0, null),
    });
    const queryFactory = vi.fn(({ options }: ClaudeQueryInput) => {
      capturedOptions = options;
      return query;
    });
    vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(child);
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      thinkingOptionId: "low",
    });

    try {
      await session.run("start a background shell");
      capturedOptions?.spawnClaudeCodeProcess?.(SPAWN_OPTIONS);
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));

      await expect(session.setThinkingOption?.("high")).resolves.toBeUndefined();
      // A pending restart would be carried out here.
      await session.listCommands();

      expect(query.applyFlagSettings).toHaveBeenCalledWith({ effortLevel: "high" });
      expect(queryFactory).toHaveBeenCalledTimes(1);
      expect(query.return).not.toHaveBeenCalled();
      expect(child.killSignals).toEqual([]);
      expect(events).not.toContainEqual(
        expect.objectContaining({ type: "background_work", provider: "claude", items: null }),
      );
    } finally {
      await session.close();
    }
  });

  test("restarts with the new effort level when the running process does not take it", async () => {
    const efforts: Options["effort"][] = [];
    const queryFactory = vi.fn(({ options }: ClaudeQueryInput) => {
      efforts.push(options.effort);
      const query = createQueryMock(BACKGROUND_SHELL_TURN_EVENTS, {
        tail: new Promise<never>(() => undefined),
      });
      vi.mocked(query.applyFlagSettings).mockRejectedValue(new Error("unsupported"));
      return query;
    });
    vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(createChildProcessStub());
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      thinkingOptionId: "low",
    });

    try {
      await session.run("start a background shell");
      await session.setThinkingOption?.("high");
      await session.listCommands();

      expect(efforts).toEqual(["low", "high"]);
    } finally {
      await session.close();
    }
  });

  test("ignores background work a retired query reports after its restart", async () => {
    let capturedOptions: Options | undefined;
    let deliverLateEvent: ((event: unknown) => void) | undefined;
    let retiredQuery: Query | undefined;
    const child = createChildProcessStub();
    const queryFactory = vi.fn(({ options }: ClaudeQueryInput) => {
      capturedOptions = options;
      if (retiredQuery) {
        return createQueryMock([], { tail: new Promise<never>(() => undefined) });
      }
      retiredQuery = createQueryMock(BACKGROUND_SHELL_TURN_EVENTS, {
        tail: new Promise<unknown>((resolve) => {
          deliverLateEvent = resolve;
        }),
        onReturn: () => child.emit("exit", 0, null),
      });
      return retiredQuery;
    });
    vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(child);
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({ provider: "claude", cwd: process.cwd() });

    try {
      await session.run("start a background shell");
      capturedOptions?.spawnClaudeCodeProcess?.(SPAWN_OPTIONS);
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));

      await session.setThinkingOption(null);
      await session.listCommands();
      expect(queryFactory).toHaveBeenCalledTimes(2);

      // The retired query still had this queued when the restart emptied the list.
      deliverLateEvent?.(BACKGROUND_SHELL_TURN_EVENTS[1]);
      // One next() per scripted event and one for the late event; the pump stops
      // reading a query it no longer owns instead of routing that event.
      await vi.waitFor(() =>
        expect(retiredQuery?.next).toHaveBeenCalledTimes(BACKGROUND_SHELL_TURN_EVENTS.length + 1),
      );
      // Let a routed late event reach subscribers before checking the list.
      await new Promise<void>((resolve) => setImmediate(resolve));

      const backgroundWork = events.filter((event) => event.type === "background_work");
      expect(backgroundWork.at(-1)).toEqual(
        expect.objectContaining({ type: "background_work", provider: "claude", items: null }),
      );
    } finally {
      await session.close();
    }
  });

  test("tree-kills the retired process when the resumed conversation is gone", async () => {
    let capturedOptions: Options | undefined;
    let deliverMissingConversation: ((event: unknown) => void) | undefined;
    // A single query throughout, so the only path that can kill the child is the
    // missing-conversation recovery — not the restart path in ensureQuery().
    const queryFactory = vi.fn(({ options }: ClaudeQueryInput) => {
      capturedOptions = options;
      return createQueryMock(COMPLETED_TURN_EVENTS, {
        tail: new Promise<unknown>((resolve) => {
          deliverMissingConversation = resolve;
        }),
      });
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
      // Establishes the claude session id the next result fails to resume.
      await session.run("first turn");
      capturedOptions?.spawnClaudeCodeProcess?.(SPAWN_OPTIONS);

      deliverMissingConversation?.(MISSING_RESUMED_CONVERSATION_RESULT);

      // MCP children of the retired process outlive it unless the tree is killed.
      await vi.waitFor(() => expect(child.killSignals.length).toBeGreaterThan(0));
      expect(queryFactory).toHaveBeenCalledTimes(1);
    } finally {
      await session.close();
    }
  });

  async function runMissingResumedConversationCase(options?: {
    ambientConfigDir?: string;
    launchConfigDir?: string;
  }) {
    vi.stubEnv("CLAUDE_CONFIG_DIR", options?.ambientConfigDir);
    const queryFactory = vi.fn(() => createQueryMock([MISSING_RESUMED_CONVERSATION_RESULT]));
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.resumeSession(
      {
        provider: "claude",
        sessionId: "claude-runtime-exit-session",
        nativeHandle: "claude-runtime-exit-session",
        metadata: { cwd: process.cwd() },
      },
      undefined,
      options?.launchConfigDir === undefined
        ? undefined
        : { env: { CLAUDE_CONFIG_DIR: options.launchConfigDir } },
    );

    try {
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));

      let thrownError = "";
      try {
        await session.run("resume turn");
      } catch (error) {
        thrownError = error instanceof Error ? error.message : String(error);
      }

      const failure = events.find((event) => event.type === "turn_failed");
      return {
        thrownError,
        failure,
        sessionId: session.id,
        persistedSessionId: session.describePersistence()?.sessionId,
      };
    } finally {
      await session.close();
    }
  }

  test.each([
    {
      label: "custom launch CLAUDE_CONFIG_DIR overriding ambient env",
      ambientConfigDir: "/tmp/ambient-claude-config",
      launchConfigDir: "/tmp/custom-claude-config",
      expectedError:
        "No conversation found with session ID: claude-runtime-exit-session (Claude config dir: /tmp/custom-claude-config)",
    },
    {
      label: "ambient CLAUDE_CONFIG_DIR when launch env does not override it",
      ambientConfigDir: "/tmp/ambient-claude-config",
      launchConfigDir: undefined,
      expectedError:
        "No conversation found with session ID: claude-runtime-exit-session (Claude config dir: /tmp/ambient-claude-config)",
    },
    {
      label: "default ~/.claude config dir when CLAUDE_CONFIG_DIR is unset",
      ambientConfigDir: undefined,
      launchConfigDir: undefined,
      expectedError: `No conversation found with session ID: claude-runtime-exit-session (Claude config dir: ${join(homedir(), ".claude")})`,
    },
    {
      label: "empty CLAUDE_CONFIG_DIR without appending an empty suffix",
      ambientConfigDir: undefined,
      launchConfigDir: "",
      expectedError: "No conversation found with session ID: claude-runtime-exit-session",
    },
    {
      label:
        "path containing 'Code 2' and trailing space without synthesizing an exit code or trimming",
      ambientConfigDir: undefined,
      launchConfigDir: "/tmp/VS Code 2/claude ",
      expectedError:
        "No conversation found with session ID: claude-runtime-exit-session (Claude config dir: /tmp/VS Code 2/claude )",
    },
  ])(
    "reports missing resumed conversation with $label while keeping claudeSessionId",
    async ({ ambientConfigDir, launchConfigDir, expectedError }) => {
      const result = await runMissingResumedConversationCase({
        ambientConfigDir,
        launchConfigDir,
      });

      expect(result.thrownError).toBe(expectedError);
      expect(result.failure).toEqual(
        expect.objectContaining({
          type: "turn_failed",
          provider: "claude",
          error: expectedError,
        }),
      );
      expect(result.failure).not.toHaveProperty("code");
      expect(result.sessionId).toBe("claude-runtime-exit-session");
      expect(result.persistedSessionId).toBe("claude-runtime-exit-session");
    },
  );

  test("retains claudeSessionId across cleanup and retries with the same resume ID", async () => {
    const resumeOptions: Array<string | undefined> = [];
    const child = createChildProcessStub();
    vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(child);
    let callCount = 0;
    const queryFactory = vi.fn(({ options, prompt }: ClaudeQueryInput) => {
      resumeOptions.push(options.resume);
      callCount += 1;
      if (callCount === 1) {
        options.spawnClaudeCodeProcess?.(SPAWN_OPTIONS);
        return createQueryMock([MISSING_RESUMED_CONVERSATION_RESULT]);
      }
      return createAcknowledgingQuery(prompt, COMPLETED_TURN_EVENTS);
    });
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.resumeSession(
      {
        provider: "claude",
        sessionId: "claude-runtime-exit-session",
        nativeHandle: "claude-runtime-exit-session",
        metadata: { cwd: process.cwd() },
      },
      undefined,
      { env: { CLAUDE_CONFIG_DIR: "/tmp/custom-claude-config" } },
    );

    try {
      await expect(session.run("first attempt")).rejects.toThrow(
        "No conversation found with session ID: claude-runtime-exit-session (Claude config dir: /tmp/custom-claude-config)",
      );
      // Wait for query retirement and child cleanup to complete before retrying.
      await vi.waitFor(() => expect(child.killSignals.length).toBeGreaterThan(0));

      const retryResult = await session.run("retry after fixing config dir");
      expect(retryResult.sessionId).toBe("claude-runtime-exit-session");
      expect(resumeOptions).toEqual(["claude-runtime-exit-session", "claude-runtime-exit-session"]);
      expect(session.id).toBe("claude-runtime-exit-session");
      expect(session.describePersistence()?.sessionId).toBe("claude-runtime-exit-session");
    } finally {
      await session.close();
    }
  });

  test.each([
    {
      label: "omits diagnostic when stderr repeats the exact missing-session error",
      stderrLine: "No conversation found with session ID: claude-runtime-exit-session\n",
      expectedDiagnostic: undefined,
    },
    {
      label: "keeps distinct stderr diagnostic alongside the enriched error",
      stderrLine: "Additional CLI stderr detail\n",
      expectedDiagnostic: "Additional CLI stderr detail",
    },
  ])("$label", async ({ stderrLine, expectedDiagnostic }) => {
    const child = createChildProcessStub();
    vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(child);
    let deliverResult: ((event: unknown) => void) | undefined;
    const queryFactory = vi.fn(({ options }: ClaudeQueryInput) => {
      options.spawnClaudeCodeProcess?.(SPAWN_OPTIONS);
      return createQueryMock([], {
        tail: new Promise<unknown>((resolve) => {
          deliverResult = resolve;
        }),
      });
    });
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.resumeSession(
      {
        provider: "claude",
        sessionId: "claude-runtime-exit-session",
        nativeHandle: "claude-runtime-exit-session",
        metadata: { cwd: process.cwd() },
      },
      undefined,
      { env: { CLAUDE_CONFIG_DIR: "/tmp/custom-claude-config" } },
    );

    try {
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));

      const turn = session.run("resume turn");
      await vi.waitFor(() => expect(queryFactory).toHaveBeenCalledTimes(1));
      child.stderr?.emit("data", Buffer.from(stderrLine));
      deliverResult?.(MISSING_RESUMED_CONVERSATION_RESULT);

      await expect(turn).rejects.toThrow(
        "No conversation found with session ID: claude-runtime-exit-session (Claude config dir: /tmp/custom-claude-config)",
      );

      const failure = events.find((event) => event.type === "turn_failed");
      expect(failure).toEqual(
        expect.objectContaining({
          type: "turn_failed",
          provider: "claude",
          error:
            "No conversation found with session ID: claude-runtime-exit-session (Claude config dir: /tmp/custom-claude-config)",
        }),
      );
      expect(failure && "diagnostic" in failure ? failure.diagnostic : undefined).toBe(
        expectedDiagnostic,
      );
    } finally {
      await session.close();
    }
  });

  test("enriches missing-session SDK exit errors, drops duplicate stderr diagnostic, and keeps claudeSessionId", async () => {
    const child = createChildProcessStub();
    vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(child);
    let rejectStream: ((error: Error) => void) | undefined;
    const queryFactory = vi.fn(({ options }: ClaudeQueryInput) => {
      options.spawnClaudeCodeProcess?.(SPAWN_OPTIONS);
      return createQueryMock([], {
        tail: new Promise<never>((_resolve, reject) => {
          rejectStream = reject;
        }),
      });
    });
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.resumeSession(
      {
        provider: "claude",
        sessionId: "claude-runtime-exit-session",
        nativeHandle: "claude-runtime-exit-session",
        metadata: { cwd: process.cwd() },
      },
      undefined,
      { env: { CLAUDE_CONFIG_DIR: "/tmp/custom-claude-config" } },
    );

    try {
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));

      const turn = session.run("resume turn");
      await vi.waitFor(() => expect(queryFactory).toHaveBeenCalledTimes(1));
      child.stderr?.emit(
        "data",
        Buffer.from("No conversation found with session ID: claude-runtime-exit-session\n"),
      );
      rejectStream?.(
        new Error(
          "Claude Code returned an error result: No conversation found with session ID: claude-runtime-exit-session",
        ),
      );

      await expect(turn).rejects.toThrow(
        "Claude Code returned an error result: No conversation found with session ID: claude-runtime-exit-session (Claude config dir: /tmp/custom-claude-config)",
      );

      const failure = events.find((event) => event.type === "turn_failed");
      expect(failure).toEqual(
        expect.objectContaining({
          type: "turn_failed",
          provider: "claude",
          error:
            "Claude Code returned an error result: No conversation found with session ID: claude-runtime-exit-session (Claude config dir: /tmp/custom-claude-config)",
        }),
      );
      expect(failure).not.toHaveProperty("diagnostic");
      expect(session.id).toBe("claude-runtime-exit-session");
      expect(session.describePersistence()?.sessionId).toBe("claude-runtime-exit-session");
    } finally {
      await session.close();
    }
  });

  test("enriches missing-session errors thrown during query launch before the pump starts", async () => {
    const queryFactory = vi.fn(() => {
      throw new Error(
        "Claude Code returned an error result: No conversation found with session ID: claude-runtime-exit-session",
      );
    });
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.resumeSession(
      {
        provider: "claude",
        sessionId: "claude-runtime-exit-session",
        nativeHandle: "claude-runtime-exit-session",
        metadata: { cwd: process.cwd() },
      },
      undefined,
      { env: { CLAUDE_CONFIG_DIR: "/tmp/custom-claude-config" } },
    );

    try {
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));

      await expect(session.run("resume turn")).rejects.toThrow(
        "Claude Code returned an error result: No conversation found with session ID: claude-runtime-exit-session (Claude config dir: /tmp/custom-claude-config)",
      );

      const failure = events.find((event) => event.type === "turn_failed");
      expect(failure).toEqual(
        expect.objectContaining({
          type: "turn_failed",
          provider: "claude",
          error:
            "Claude Code returned an error result: No conversation found with session ID: claude-runtime-exit-session (Claude config dir: /tmp/custom-claude-config)",
        }),
      );
      expect(session.id).toBe("claude-runtime-exit-session");
      expect(session.describePersistence()?.sessionId).toBe("claude-runtime-exit-session");
    } finally {
      await session.close();
    }
  });

  test("promotes stderr missing-session reason into primary error when SDK only reports exit code", async () => {
    const child = createChildProcessStub();
    vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(child);
    let rejectStream: ((error: Error) => void) | undefined;
    const queryFactory = vi.fn(({ options }: ClaudeQueryInput) => {
      options.spawnClaudeCodeProcess?.(SPAWN_OPTIONS);
      return createQueryMock([], {
        tail: new Promise<never>((_resolve, reject) => {
          rejectStream = reject;
        }),
      });
    });
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.resumeSession(
      {
        provider: "claude",
        sessionId: "claude-runtime-exit-session",
        nativeHandle: "claude-runtime-exit-session",
        metadata: { cwd: process.cwd() },
      },
      undefined,
      { env: { CLAUDE_CONFIG_DIR: "/tmp/custom-claude-config" } },
    );

    try {
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));

      const turn = session.run("resume turn");
      await vi.waitFor(() => expect(queryFactory).toHaveBeenCalledTimes(1));
      child.stderr?.emit(
        "data",
        Buffer.from("No conversation found with session ID: claude-runtime-exit-session\n"),
      );
      rejectStream?.(new Error("Claude Code process exited with code 1"));

      await expect(turn).rejects.toThrow(
        "No conversation found with session ID: claude-runtime-exit-session (Claude config dir: /tmp/custom-claude-config)",
      );

      const failure = events.find((event) => event.type === "turn_failed");
      expect(failure).toEqual(
        expect.objectContaining({
          type: "turn_failed",
          provider: "claude",
          code: "1",
          error:
            "No conversation found with session ID: claude-runtime-exit-session (Claude config dir: /tmp/custom-claude-config)",
        }),
      );
      expect(failure).not.toHaveProperty("diagnostic");
    } finally {
      await session.close();
    }
  });

  test("strips only the promoted missing-session line when stderr also has a startup warning", async () => {
    const child = createChildProcessStub();
    vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(child);
    let rejectStream: ((error: Error) => void) | undefined;
    const queryFactory = vi.fn(({ options }: ClaudeQueryInput) => {
      options.spawnClaudeCodeProcess?.(SPAWN_OPTIONS);
      return createQueryMock([], {
        tail: new Promise<never>((_resolve, reject) => {
          rejectStream = reject;
        }),
      });
    });
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.resumeSession(
      {
        provider: "claude",
        sessionId: "claude-runtime-exit-session",
        nativeHandle: "claude-runtime-exit-session",
        metadata: { cwd: process.cwd() },
      },
      undefined,
      { env: { CLAUDE_CONFIG_DIR: "/tmp/custom-claude-config" } },
    );

    try {
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));

      const turn = session.run("resume turn");
      await vi.waitFor(() => expect(queryFactory).toHaveBeenCalledTimes(1));
      child.stderr?.emit(
        "data",
        Buffer.from(
          "Startup warning from CLI\nNo conversation found with session ID: claude-runtime-exit-session\n",
        ),
      );
      rejectStream?.(new Error("Claude Code process exited with code 1"));

      await expect(turn).rejects.toThrow(
        "No conversation found with session ID: claude-runtime-exit-session (Claude config dir: /tmp/custom-claude-config)",
      );

      const failure = events.find((event) => event.type === "turn_failed");
      expect(failure).toEqual(
        expect.objectContaining({
          type: "turn_failed",
          provider: "claude",
          code: "1",
          error:
            "No conversation found with session ID: claude-runtime-exit-session (Claude config dir: /tmp/custom-claude-config)",
          diagnostic: "Startup warning from CLI",
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("clears missing-session stderr so a subsequent idle crash reports the crash instead", async () => {
    const firstChild = createChildProcessStub();
    const secondChild = createChildProcessStub();
    let callCount = 0;
    let rejectFirst: ((error: Error) => void) | undefined;
    const queryFactory = vi.fn(({ options }: ClaudeQueryInput) => {
      callCount += 1;
      if (callCount === 1) {
        options.spawnClaudeCodeProcess?.(SPAWN_OPTIONS);
        return createQueryMock([], {
          tail: new Promise<never>((_resolve, reject) => {
            rejectFirst = reject;
          }),
        });
      }
      options.spawnClaudeCodeProcess?.(SPAWN_OPTIONS);
      return createQueryMock([], { tail: new Promise<never>(() => undefined) });
    });
    vi.spyOn(spawnUtils, "spawnProcess")
      .mockReturnValueOnce(firstChild)
      .mockReturnValueOnce(secondChild);
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.resumeSession(
      {
        provider: "claude",
        sessionId: "claude-runtime-exit-session",
        nativeHandle: "claude-runtime-exit-session",
        metadata: { cwd: process.cwd() },
      },
      undefined,
      { env: { CLAUDE_CONFIG_DIR: "/tmp/custom-claude-config" } },
    );

    try {
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));

      const turn = session.run("resume turn");
      await vi.waitFor(() => expect(queryFactory).toHaveBeenCalledTimes(1));
      firstChild.stderr?.emit(
        "data",
        Buffer.from("No conversation found with session ID: claude-runtime-exit-session\n"),
      );
      rejectFirst?.(new Error("Claude Code process exited with code 1"));
      await expect(turn).rejects.toThrow("No conversation found with session ID");

      await session.listCommands();
      secondChild.emit("exit", 1, null);

      const failures = events.filter((event) => event.type === "turn_failed");
      expect(failures).toHaveLength(2);
      expect(failures[1] && "error" in failures[1] ? failures[1].error : "").toContain(
        "Claude stopped unexpectedly",
      );
    } finally {
      await session.close();
    }
  });

  test("leaves a mid-turn crash to the query pump", async () => {
    let rejectStream: ((error: Error) => void) | undefined;
    const tail = new Promise<never>((_resolve, reject) => {
      rejectStream = reject;
    });
    let capturedOptions: Options | undefined;
    const queryFactory = vi.fn(({ options }: ClaudeQueryInput) => {
      capturedOptions = options;
      return createQueryMock(COMPLETED_TURN_EVENTS.slice(0, 2), { tail });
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
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));
      const turn = session.run("start a background shell");
      await vi.waitFor(() => expect(capturedOptions?.spawnClaudeCodeProcess).toBeDefined());
      capturedOptions?.spawnClaudeCodeProcess?.(SPAWN_OPTIONS);

      child.emit("exit", 1, null);
      rejectStream?.(new Error("Claude Code process exited with code 1"));
      await expect(turn).rejects.toThrow("exited with code 1");

      const failures = events.filter((event) => event.type === "turn_failed");
      expect(failures).toHaveLength(1);
      expect(failures[0] && "error" in failures[0] ? failures[0].error : "").toContain(
        "exited with code 1",
      );
    } finally {
      await session.close();
    }
  });
  test("waits for a stopped task notification after the stop request is accepted", async () => {
    let deliver!: (message: unknown) => void;
    const tail = new Promise<unknown>((resolve) => {
      deliver = resolve;
    });
    const query = createQueryMock(BACKGROUND_SHELL_TURN_EVENTS, { tail });
    query.stopTask = async () => {};
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory: () => query,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({ provider: "claude", cwd: process.cwd() });
    try {
      await session.run("start a background shell");
      let settled = false;
      const pending = session.stopBackgroundWork!("bash-1").then(() => {
        settled = true;
        return undefined;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      deliver({
        type: "system",
        subtype: "task_notification",
        task_id: "bash-1",
        status: "stopped",
        output_file: "",
        summary: "Stopped",
        uuid: "00000000-0000-4000-8000-000000000002",
        session_id: "claude-runtime-exit-session",
      });
      await pending;
      expect(settled).toBe(true);
      await expect(session.stopBackgroundWork!("wf-1")).rejects.toThrow();
    } finally {
      await session.close();
    }
  });
  test.each(["completed", "failed"])(
    "reports the task's %s outcome when it races a stop",
    async (status) => {
      let deliver!: (message: unknown) => void;
      const tail = new Promise<unknown>((resolve) => {
        deliver = resolve;
      });
      const query = createQueryMock(BACKGROUND_SHELL_TURN_EVENTS, { tail });
      query.stopTask = async () => {};
      const client = new ClaudeAgentClient({
        logger: createTestLogger(),
        queryFactory: () => query,
        resolveBinary: async () => "/test/claude/bin",
      });
      const session = await client.createSession({ provider: "claude", cwd: process.cwd() });
      try {
        await session.run("start a background shell");
        const result = session.stopBackgroundWork!("bash-1");
        deliver({
          type: "system",
          subtype: "task_notification",
          task_id: "bash-1",
          status,
          output_file: "",
          summary: "Finished",
          uuid: "00000000-0000-4000-8000-000000000003",
          session_id: "claude-runtime-exit-session",
        });
        await expect(result).rejects.toThrow(status);
      } finally {
        await session.close();
      }
    },
  );
});
