import { describe, expect, test, vi } from "vitest";

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import type { AgentPersistenceHandle, AgentSession } from "../../agent-sdk-types.js";
import { withStoredClaudePersistenceMetadata } from "../../../persistence-hooks.js";
import { AgentManager } from "../../agent-manager.js";
import type { ProviderRuntimeSettings } from "../../provider-launch-config.js";
import { buildDefaultPaseoSystemPrompt } from "../../system-prompt.js";
import { ClaudeAgentClient } from "./agent.js";
import type { ClaudeQueryInput } from "./query.js";
import { FakeClaudeSdk } from "./test-rewind-claude-sdk.js";

interface Launch {
  systemPrompt: unknown;
  resume: string | undefined;
  sessionId: string | undefined;
}

interface Harness {
  client: ClaudeAgentClient;
  rewindSdk: FakeClaudeSdk;
  launches: Launch[];
  userMessageIds: string[];
  /** Session id Claude Code reports for a launch; defaults to the one Paseo asked for. */
  reportSessionId: (launch: Launch) => string;
  /** Make the next launch fail while resolving the Claude binary inside buildOptions. */
  failNextBinaryResolution: boolean;
  /** Make the next launch fail inside the query factory. */
  failNextLaunch: boolean;
  /** Make the next launch fail while applying its flag settings, after the query started. */
  failNextFlagSettings: boolean;
  /** Runs while a launch applies its flag settings, to hold the launch open. */
  onFlagSettings?: () => Promise<void>;
}

/** A Claude query that stays open and answers every prompt, like a running Claude Code process. */
function createHarness(runtimeSettings?: ProviderRuntimeSettings): Harness {
  const harness = {
    launches: [] as Launch[],
    userMessageIds: [] as string[],
    reportSessionId: (launch: Launch) => launch.resume ?? launch.sessionId ?? "session-1",
    failNextBinaryResolution: false,
    failNextLaunch: false,
    failNextFlagSettings: false,
    rewindSdk: new FakeClaudeSdk(),
  } as Harness;
  let turn = 0;
  const queryFactory = vi.fn(({ prompt, options }: ClaudeQueryInput) => {
    if (harness.failNextLaunch) {
      harness.failNextLaunch = false;
      throw new Error("Claude Code failed to start");
    }
    const launch: Launch = {
      systemPrompt: options.systemPrompt,
      resume: options.resume,
      sessionId: options.sessionId,
    };
    harness.launches.push(launch);
    const sessionId = harness.reportSessionId(launch);
    const queued: Array<Record<string, unknown>> = [];
    const waiters: Array<() => void> = [];
    const closedRef = { value: false };
    const wake = () => waiters.shift()?.();
    const enqueue = (message: Record<string, unknown>) => {
      queued.push(message);
      wake();
    };
    void (async () => {
      for await (const sent of prompt as AsyncIterable<{ uuid?: unknown }>) {
        turn += 1;
        const userMessageId = String(sent.uuid);
        harness.userMessageIds.push(userMessageId);
        enqueue({
          type: "system",
          subtype: "init",
          session_id: sessionId,
          permissionMode: "default",
          model: "opus",
        });
        enqueue({
          type: "user",
          uuid: userMessageId,
          session_id: sessionId,
          message: { role: "user", content: [{ type: "text", text: "prompt" }] },
        });
        enqueue({
          type: "assistant",
          uuid: `assistant-${turn}`,
          session_id: sessionId,
          message: { id: `assistant-${turn}`, role: "assistant", content: "done" },
        });
        enqueue({
          type: "result",
          subtype: "success",
          session_id: sessionId,
          usage: { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 1 },
          total_cost_usd: 0,
        });
      }
      closedRef.value = true;
      wake();
    })();
    return {
      next: vi.fn(async () => {
        while (queued.length === 0 && !closedRef.value) {
          await new Promise<void>((resolve) => waiters.push(resolve));
        }
        return queued.length === 0
          ? { done: true, value: undefined }
          : { done: false, value: queued.shift() };
      }),
      return: vi.fn(async () => {
        closedRef.value = true;
        wake();
        return { done: true, value: undefined };
      }),
      interrupt: vi.fn(async () => undefined),
      close: vi.fn(() => {
        closedRef.value = true;
        wake();
      }),
      setPermissionMode: vi.fn(async () => undefined),
      setModel: vi.fn(async () => undefined),
      applyFlagSettings: vi.fn(async () => {
        if (harness.failNextFlagSettings) {
          harness.failNextFlagSettings = false;
          throw new Error("Claude Code rejected the flag settings");
        }
        await harness.onFlagSettings?.();
      }),
      supportedModels: vi.fn(async () => [{ value: "opus", displayName: "Opus" }]),
      supportedCommands: vi.fn(async () => []),
      rewindFiles: vi.fn(async () => ({ canRewind: true })),
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  });
  harness.client = new ClaudeAgentClient({
    logger: createTestLogger(),
    runtimeSettings,
    queryFactory: queryFactory as never,
    resolveBinary: async () => {
      if (harness.failNextBinaryResolution) {
        harness.failNextBinaryResolution = false;
        throw new Error("Claude Code binary not found");
      }
      return "/test/claude/bin";
    },
    rewindSdk: harness.rewindSdk,
  });
  return harness;
}

const kept = (append: string) => ({ type: "preset", preset: "claude_code", append });
const rerendered = (append: string) => ({
  type: "preset",
  preset: "claude_code",
  append,
  snapshot: false,
});

interface Append {
  plugin?: string[];
  daemon?: string;
}

async function createAndRun(harness: Harness, append: Append): Promise<AgentPersistenceHandle> {
  const session = await harness.client.createSession({
    provider: "claude",
    cwd: process.cwd(),
    pluginAppendSystemPrompt: append.plugin,
    daemonAppendSystemPrompt: append.daemon,
  });
  try {
    await session.run("first");
    return session.describePersistence()!;
  } finally {
    await session.close();
  }
}

/** One daemon launch: reopen from the stored handle, run a turn, return what it stores. */
async function resumeAndRun(
  harness: Harness,
  handle: AgentPersistenceHandle,
  append: Append,
): Promise<AgentPersistenceHandle> {
  // The daemon stores the handle as JSON and reopens with its metadata merged into the config.
  const stored = JSON.parse(JSON.stringify(handle)) as AgentPersistenceHandle;
  const session = await harness.client.resumeSession(stored, {
    ...stored.metadata,
    cwd: process.cwd(),
    pluginAppendSystemPrompt: append.plugin,
    daemonAppendSystemPrompt: append.daemon,
  });
  try {
    await session.run("resumed turn");
    return session.describePersistence()!;
  } finally {
    await session.close();
  }
}

/**
 * Resumes with Plugin B, lets that launch fail, then reopens with Plugin A from the handle
 * the session describes right after the failure.
 */
async function failThenReturnToA(
  harness: Harness,
  first: AgentPersistenceHandle,
  launch: { overrides?: Record<string, unknown>; arm?: () => void; error: string | RegExp },
): Promise<void> {
  const session = await harness.client.resumeSession(first, {
    ...first.metadata,
    cwd: process.cwd(),
    pluginAppendSystemPrompt: ["Plugin B"],
    ...launch.overrides,
  });
  let afterFailure: AgentPersistenceHandle | null = null;
  try {
    launch.arm?.();
    await expect(session.run("fails to launch")).rejects.toThrow(launch.error);
    afterFailure = session.describePersistence();
  } finally {
    await session.close();
  }
  expect(afterFailure?.metadata?.claudePromptSnapshot).toEqual(
    first.metadata?.claudePromptSnapshot,
  );
  // The handle keeps the failed launch's config; drop what made it fail, keep the receipt.
  const metadata = { ...afterFailure!.metadata };
  for (const key of Object.keys(launch.overrides ?? {})) delete metadata[key];
  await resumeAndRun(harness, { ...afterFailure!, metadata }, { plugin: ["Plugin A"] });
  expect(harness.launches.at(-1)?.systemPrompt).toEqual(kept("Plugin A"));
}

function launchPrompts(harness: Harness): unknown[] {
  return harness.launches.map((launch) => launch.systemPrompt);
}

describe("Claude prompt snapshot on resume", () => {
  test("a new conversation records the append for the session Claude Code reports", async () => {
    const harness = createHarness();
    const handle = await createAndRun(harness, { plugin: ["Plugin A"] });

    expect(launchPrompts(harness)).toEqual([kept("Plugin A")]);
    expect(handle.metadata?.claudePromptSnapshot).toEqual({
      sessionId: "session-1",
      appendHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  test("an unchanged append keeps the record across reopen and a query relaunch", async () => {
    const harness = createHarness();
    const first = await createAndRun(harness, { plugin: ["Plugin A"] });

    const session = await harness.client.resumeSession(first, {
      ...first.metadata,
      cwd: process.cwd(),
      pluginAppendSystemPrompt: ["Plugin A"],
    });
    try {
      await session.run("after reopen");
      await session.run("same process");
      // The open query answers both turns; only the thinking change relaunches it.
      expect(harness.launches).toHaveLength(2);
      // Default to an effort level relaunches the query; a move between two levels would not.
      await session.setThinkingOption?.("high");
      await session.run("after thinking change");

      expect(harness.launches.slice(1)).toEqual([
        { systemPrompt: kept("Plugin A"), resume: "session-1", sessionId: undefined },
        { systemPrompt: kept("Plugin A"), resume: "session-1", sessionId: undefined },
      ]);
      expect(session.describePersistence()?.metadata?.claudePromptSnapshot).toEqual(
        first.metadata?.claudePromptSnapshot,
      );
    } finally {
      await session.close();
    }
  });

  test("an empty append is recorded like any other", async () => {
    const harness = createHarness();
    const first = await createAndRun(harness, {});
    const unchanged = await resumeAndRun(harness, first, {});
    await resumeAndRun(harness, unchanged, { plugin: ["Plugin A"] });

    expect(launchPrompts(harness)).toEqual([kept(""), kept(""), rerendered("Plugin A")]);
  });

  test("a host opting into the default system prompt detaches an existing conversation", async () => {
    // The manager checks that Claude is installed; any executable stands in for it.
    const harness = createHarness({ command: { mode: "replace", argv: [process.execPath] } });
    const manager = new AgentManager({
      clients: { claude: harness.client },
      logger: createTestLogger(),
    });
    const agent = await manager.createAgent({ provider: "claude", cwd: process.cwd() }, undefined, {
      workspaceId: undefined,
    });
    try {
      await manager.runAgent(agent.id, "first");
      manager.setDefaultSystemPromptEnabled(true);
      await manager.reloadAgentSession(agent.id);
      await manager.runAgent(agent.id, "after opting in");

      expect(launchPrompts(harness)).toEqual([
        kept(""),
        rerendered(buildDefaultPaseoSystemPrompt({ orchestration: false, browser: false })),
      ]);
    } finally {
      await manager.closeAgent(agent.id);
    }
  });

  test("a changed daemon append detaches the session", async () => {
    const harness = createHarness();
    const first = await createAndRun(harness, { daemon: "Daemon v1" });
    const after = await resumeAndRun(harness, first, { daemon: "Daemon v2" });

    expect(launchPrompts(harness)).toEqual([kept("Daemon v1"), rerendered("Daemon v2")]);
    expect(after.metadata?.claudePromptSnapshot).toEqual({
      sessionId: "session-1",
      detached: true,
    });
  });

  test.each([
    { name: "A -> B -> B", third: "Plugin B" },
    { name: "A -> B -> A", third: "Plugin A" },
  ])("a detached session stays off the record ($name)", async ({ third }) => {
    const harness = createHarness();
    const first = await createAndRun(harness, { plugin: ["Plugin A"] });
    const second = await resumeAndRun(harness, first, { plugin: ["Plugin B"] });
    const after = await resumeAndRun(harness, second, { plugin: [third] });

    // Claude Code records nothing under snapshot: false, so its record still holds Plugin A.
    expect(launchPrompts(harness)).toEqual([
      kept("Plugin A"),
      rerendered("Plugin B"),
      rerendered(third),
    ]);
    expect(after.metadata?.claudePromptSnapshot).toEqual({
      sessionId: "session-1",
      detached: true,
    });
  });

  test("a handle without a receipt does not trust Claude Code's record", async () => {
    const harness = createHarness();
    // Sessions saved before the receipt existed, and imported Claude conversations.
    const after = await resumeAndRun(
      harness,
      { provider: "claude", sessionId: "session-1", metadata: { cwd: process.cwd() } },
      {},
    );

    expect(launchPrompts(harness)).toEqual([rerendered("")]);
    expect(after.metadata?.claudePromptSnapshot).toEqual({
      sessionId: "session-1",
      detached: true,
    });
  });

  test("a receipt for another session is ignored", async () => {
    const harness = createHarness();
    const first = await createAndRun(harness, { plugin: ["Plugin A"] });
    const moved = { ...first, sessionId: "other-session" };
    harness.reportSessionId = () => "other-session";
    await resumeAndRun(harness, moved, { plugin: ["Plugin A"] });

    expect(launchPrompts(harness)).toEqual([kept("Plugin A"), rerendered("Plugin A")]);
  });

  test("a launch that fails in the query factory leaves the receipt as it was", async () => {
    const harness = createHarness();
    const first = await createAndRun(harness, { plugin: ["Plugin A"] });
    await failThenReturnToA(harness, first, {
      arm: () => {
        harness.failNextLaunch = true;
      },
      error: "Claude Code failed to start",
    });
    expect(launchPrompts(harness)).toEqual([kept("Plugin A"), kept("Plugin A")]);
  });

  test("a launch that fails while preparing options leaves the receipt as it was", async () => {
    const harness = createHarness();
    const first = await createAndRun(harness, { plugin: ["Plugin A"] });
    await failThenReturnToA(harness, first, {
      arm: () => {
        harness.failNextBinaryResolution = true;
      },
      error: "Claude Code binary not found",
    });
    expect(launchPrompts(harness)).toEqual([kept("Plugin A"), kept("Plugin A")]);
  });

  test("a launch whose flag settings fail leaves the receipt as it was", async () => {
    const harness = createHarness();
    const first = await createAndRun(harness, { plugin: ["Plugin A"] });
    // A model with fast mode makes every launch apply its flag settings after the query starts.
    await failThenReturnToA(harness, first, {
      overrides: { model: "claude-opus-4-8" },
      arm: () => {
        harness.failNextFlagSettings = true;
      },
      error: "Claude Code rejected the flag settings",
    });
    // The failed launch started Claude Code with snapshot: false but sent it no prompt.
    expect(launchPrompts(harness)).toEqual([
      kept("Plugin A"),
      rerendered("Plugin B"),
      kept("Plugin A"),
    ]);
  });

  test("a retry after failed flag settings relaunches and detaches the resumed session", async () => {
    const harness = createHarness();
    const first = await createAndRun(harness, { plugin: ["Plugin A"] });
    const session = await harness.client.resumeSession(first, {
      ...first.metadata,
      cwd: process.cwd(),
      model: "claude-opus-4-8",
      pluginAppendSystemPrompt: ["Plugin B"],
    });
    let after: AgentPersistenceHandle | null = null;
    try {
      harness.failNextFlagSettings = true;
      await expect(session.run("fails to launch")).rejects.toThrow(
        "Claude Code rejected the flag settings",
      );
      // The same session retries with a new query instead of the half-set-up one.
      await session.run("retry");
      after = session.describePersistence();
    } finally {
      await session.close();
    }
    expect(after?.metadata?.claudePromptSnapshot).toEqual({
      sessionId: "session-1",
      detached: true,
    });

    await resumeAndRun(harness, after!, { plugin: ["Plugin A"] });
    expect(launchPrompts(harness)).toEqual([
      kept("Plugin A"),
      rerendered("Plugin B"),
      rerendered("Plugin B"),
      rerendered("Plugin A"),
    ]);
  });

  test("a retry after failed flag settings records a new conversation", async () => {
    const harness = createHarness();
    const session = await harness.client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-opus-4-8",
      pluginAppendSystemPrompt: ["Plugin B"],
    });
    let after: AgentPersistenceHandle | null = null;
    try {
      harness.failNextFlagSettings = true;
      await expect(session.run("fails to launch")).rejects.toThrow(
        "Claude Code rejected the flag settings",
      );
      await session.run("retry");
      after = session.describePersistence();
    } finally {
      await session.close();
    }
    expect(after?.metadata?.claudePromptSnapshot).toEqual({
      sessionId: "session-1",
      appendHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });

    await resumeAndRun(harness, after!, { plugin: ["Plugin B"] });
    expect(launchPrompts(harness)).toEqual([kept("Plugin B"), kept("Plugin B"), kept("Plugin B")]);
  });

  test("a turn waits for a launch that is still applying its flag settings", async () => {
    const harness = createHarness();
    let releaseFlagSettings!: () => void;
    let flagSettingsStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      flagSettingsStarted = resolve;
    });
    harness.onFlagSettings = () =>
      new Promise<void>((resolve) => {
        releaseFlagSettings = resolve;
        flagSettingsStarted();
      });
    const session = await harness.client.createSession({
      provider: "claude",
      cwd: process.cwd(),
      model: "claude-opus-4-8",
      pluginAppendSystemPrompt: ["Plugin A"],
    });
    try {
      // Listing commands launches the query; the turn arrives while its setup is pending.
      const commands = session.listCommands?.();
      await started;
      const turn = session.run("during setup");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(harness.userMessageIds).toHaveLength(0);

      releaseFlagSettings();
      await Promise.all([commands, turn]);
      expect(harness.userMessageIds).toHaveLength(1);
      expect(harness.launches).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  test("a receipt the client sent is not trusted without a stored one", async () => {
    const harness = createHarness();
    const first = await createAndRun(harness, { plugin: ["Plugin A"] });
    // resume_agent_request with an old handle and no stored record of the session.
    const fromClient = withStoredClaudePersistenceMetadata(first, null);
    await resumeAndRun(harness, fromClient, { plugin: ["Plugin A"] });

    expect(launchPrompts(harness)).toEqual([kept("Plugin A"), rerendered("Plugin A")]);
  });

  test("Claude Code switching to an unexpected session drops the receipt", async () => {
    const harness = createHarness();
    const first = await createAndRun(harness, { plugin: ["Plugin A"] });
    harness.reportSessionId = () => "restarted-session";
    const switched = await resumeAndRun(harness, first, { plugin: ["Plugin A"] });
    expect(switched.sessionId).toBe("restarted-session");
    expect(switched.metadata).not.toHaveProperty("claudePromptSnapshot");

    await resumeAndRun(harness, switched, { plugin: ["Plugin A"] });
    expect(launchPrompts(harness)).toEqual([
      kept("Plugin A"),
      kept("Plugin A"),
      rerendered("Plugin A"),
    ]);
  });

  test("a rewind fork carries the receipt to the forked session", async () => {
    const harness = createHarness();
    harness.rewindSdk.setNextSessionId("forked-session");
    const first = await createAndRun(harness, { plugin: ["Plugin A"] });
    const session = await harness.client.resumeSession(first, {
      ...first.metadata,
      cwd: process.cwd(),
      pluginAppendSystemPrompt: ["Plugin A"],
    });
    try {
      await session.run("second");
      await session.run("third");
      // Rewinding the third turn forks the conversation after the second.
      await session.revertConversation?.({ messageId: harness.userMessageIds[2]! });
      await session.run("after rewind");

      expect(harness.launches.at(-1)).toEqual({
        systemPrompt: kept("Plugin A"),
        resume: "forked-session",
        sessionId: undefined,
      });
      expect(session.describePersistence()?.metadata?.claudePromptSnapshot).toEqual({
        sessionId: "forked-session",
        appendHash: (first.metadata?.claudePromptSnapshot as { appendHash?: string } | undefined)
          ?.appendHash,
      });
    } finally {
      await session.close();
    }
  });

  test("a rewind to a fresh conversation starts a new receipt instead of the detached one", async () => {
    const harness = createHarness();
    const first = await createAndRun(harness, { plugin: ["Plugin A"] });
    const detached = await resumeAndRun(harness, first, { plugin: ["Plugin B"] });
    const session: AgentSession = await harness.client.resumeSession(detached, {
      ...detached.metadata,
      cwd: process.cwd(),
      pluginAppendSystemPrompt: ["Plugin B"],
    });
    try {
      await session.run("first turn of this launch");
      // No earlier answered turn in this launch, so the rewind starts a new conversation.
      await session.revertConversation?.({ messageId: harness.userMessageIds.at(-1)! });
      const fresh = session.describePersistence();
      expect(fresh?.metadata).not.toHaveProperty("claudePromptSnapshot");

      await session.run("new conversation");
      const freshLaunch = harness.launches.at(-1)!;
      expect(freshLaunch.systemPrompt).toEqual(kept("Plugin B"));
      expect(freshLaunch.resume).toBeUndefined();
      expect(session.describePersistence()?.metadata?.claudePromptSnapshot).toEqual({
        sessionId: freshLaunch.sessionId,
        appendHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
    } finally {
      await session.close();
    }
  });
});
