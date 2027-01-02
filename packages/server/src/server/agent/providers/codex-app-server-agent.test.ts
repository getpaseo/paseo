import { describe, expect, test, vi } from "vitest";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { buildVoiceModeToolPolicy } from "../../voice-config.js";
import { EventEmitter } from "node:events";
import { type Dirent, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { CodexInstructionSnapshot } from "./codex/instruction-snapshot.js";

import type {
  AgentClient,
  AgentLaunchContext,
  AgentPermissionRequest,
  AgentSession,
  AgentSessionConfig,
  AgentSlashCommand,
  AgentStreamEvent,
  AgentTimelineItem,
} from "../agent-sdk-types.js";
import {
  buildCodexAppServerEnv,
  CodexAppServerAgentClient,
  CodexAppServerAgentSession,
  codexMicrosoftStoreBinaryCandidates,
  codexAppServerTurnInputFromPrompt,
  listCodexSkills,
  mapCodexPatchNotificationToToolCall,
  mapCodexPlanUpdateToTodo,
  mapCodexPlanToToolCall,
  normalizeCodexOutputSchema,
  threadItemToTimeline,
  toAgentUsage,
} from "./codex-app-server-agent.js";
import { projectTimelineRows } from "../timeline-projection.js";
import { AgentTimeline, type TimelineEntry } from "../timeline/index.js";

describe("Codex prompt hook rejection", () => {
  test.each([
    { status: "blocked", entryKind: "feedback" },
    { status: "stopped", entryKind: "stop" },
  ])(
    "shows a $status queued follow-up without failing accepted work in the same turn",
    async ({ status, entryKind }) => {
      const appServer = createFakeCodexAppServer({
        "turn/steer": () => ({ turn: { id: "native-A" } }),
      });
      const { session, paseoTurnId } = await startPublicSteeringSession(appServer);
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));
      try {
        await session.steerActiveTurn!("Allowed follow-up", { expectedTurnId: paseoTurnId });
        await session.steerActiveTurn!("Rejected follow-up", { expectedTurnId: paseoTurnId });
        appServer.completesHook({
          threadId: "thread-1",
          turnId: "native-A",
          eventName: "userPromptSubmit",
          status: "completed",
          entries: [],
        });
        appServer.completesHook({
          threadId: "thread-1",
          turnId: "native-A",
          eventName: "userPromptSubmit",
          status,
          entries: [{ kind: entryKind, text: "Follow-up rejected" }],
        });
        appServer.says({ threadId: "thread-1", text: "Accepted work completed" });
        const completion = waitForNextTurnCompletion(session);
        appServer.completeTurn();
        await expect(completion).resolves.toMatchObject({ type: "turn_completed" });
        expect(events).toContainEqual(
          expect.objectContaining({
            type: "timeline",
            item: expect.objectContaining({
              type: "assistant_message",
              text: "Accepted work completed",
            }),
          }),
        );
        expect(events).toContainEqual({
          type: "timeline",
          provider: "codex",
          item: { type: "notification", level: "error", message: "Follow-up rejected" },
          turnId: paseoTurnId,
        });
        appServer.assertNoErrors();
      } finally {
        await session.close();
      }
    },
  );

  test.each([
    ["First reason", "", "First reason"],
    ["", "Later reason", "Later reason"],
    ["First reason", "Later reason", "First reason"],
  ])(
    "retains the first supplied rejection reason for %j then %j",
    async (first, second, expected) => {
      const appServer = createFakeCodexAppServer();
      const { session } = await startPublicSteeringSession(appServer);
      try {
        for (const text of [first, second]) {
          appServer.completesHook({
            threadId: "thread-1",
            turnId: "native-A",
            eventName: "userPromptSubmit",
            status: "stopped",
            entries: [{ kind: "stop", text }],
          });
        }
        const completion = waitForNextTurnCompletion(session);
        appServer.completeTurn();
        await expect(completion).resolves.toMatchObject({ type: "turn_failed", error: expected });
        appServer.assertNoErrors();
      } finally {
        await session.close();
      }
    },
  );

  test.each([
    { order: "before", steps: ["reject", "accept"] },
    { order: "after", steps: ["accept", "reject"] },
  ] as const)(
    "keeps an accepted input successful when rejected input arrives $order it, even without a reply",
    async ({ steps }) => {
      const appServer = createFakeCodexAppServer();
      const { session } = await startPublicSteeringSession(appServer);
      try {
        function rejectInput(): void {
          appServer.completesHook({
            threadId: "thread-1",
            turnId: "native-A",
            eventName: "userPromptSubmit",
            status: "blocked",
            entries: [{ kind: "feedback", text: "Rejected follow-up" }],
          });
        }
        function acceptInput(): void {
          appServer.acceptsUserMessage({
            threadId: "thread-1",
            turnId: "native-A",
            itemId: "accepted-input",
            text: "Accepted prompt",
          });
        }
        const actions = { accept: acceptInput, reject: rejectInput };
        for (const step of steps) actions[step]();
        const completion = waitForNextTurnCompletion(session);
        appServer.completeTurn();
        await expect(completion).resolves.toMatchObject({ type: "turn_completed" });
        appServer.assertNoErrors();
      } finally {
        await session.close();
      }
    },
  );

  test.each([
    { status: "interrupted", expected: { type: "turn_canceled", reason: "interrupted" } },
    { status: "failed", expected: { type: "turn_failed", error: "Native failure" } },
  ] as const)(
    "preserves native $status outcomes after a rejected prompt",
    async ({ status, expected }) => {
      const appServer = createFakeCodexAppServer();
      const { session } = await startPublicSteeringSession(appServer);
      try {
        appServer.completesHook({
          threadId: "thread-1",
          turnId: "native-A",
          eventName: "userPromptSubmit",
          status: "blocked",
          entries: [{ kind: "feedback", text: "Rejected prompt" }],
        });
        const completion = waitForNextTurnCompletion(session);
        appServer.completeTurn({ status, error: { message: "Native failure" } });
        await expect(completion).resolves.toMatchObject(expected);
        appServer.assertNoErrors();
      } finally {
        await session.close();
      }
    },
  );

  test.each([
    { threadId: "thread-1", turnId: "older-turn" },
    { threadId: "child-thread", turnId: "native-A" },
  ])("does not count foreign input as accepted work: $threadId $turnId", async (input) => {
    const appServer = createFakeCodexAppServer();
    const { session } = await startPublicSteeringSession(appServer);
    try {
      appServer.acceptsUserMessage({ ...input, itemId: "foreign-input", text: "Unrelated input" });
      appServer.completesHook({
        threadId: "thread-1",
        turnId: "native-A",
        eventName: "userPromptSubmit",
        status: "blocked",
        entries: [{ kind: "feedback", text: "Rejected prompt" }],
      });
      const completion = waitForNextTurnCompletion(session);
      appServer.completeTurn();
      await expect(completion).resolves.toMatchObject({
        type: "turn_failed",
        error: "Rejected prompt",
      });
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test.each([
    {
      housekeeping: "compaction",
      setup(appServer: FakeCodexAppServer) {
        appServer.startsCompaction({ threadId: "thread-1", itemId: "pre-prompt-compaction" });
        appServer.completesCompaction({ threadId: "thread-1", itemId: "pre-prompt-compaction" });
      },
    },
    {
      housekeeping: "hook context",
      setup(appServer: FakeCodexAppServer) {
        appServer.addsHookContext({
          threadId: "thread-1",
          turnId: "native-A",
          itemId: "hook-context",
          text: "Housekeeping context",
        });
      },
    },
  ])("does not count pre-prompt $housekeeping as accepted task work", async ({ setup }) => {
    const appServer = createFakeCodexAppServer();
    const { session } = await startPublicSteeringSession(appServer);
    try {
      setup(appServer);
      appServer.completesHook({
        threadId: "thread-1",
        turnId: "native-A",
        eventName: "userPromptSubmit",
        status: "blocked",
        entries: [{ kind: "feedback", text: "Rejected after compaction" }],
      });
      const completion = waitForNextTurnCompletion(session);
      appServer.completeTurn();
      await expect(completion).resolves.toMatchObject({
        type: "turn_failed",
        error: "Rejected after compaction",
      });
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test.each([
    { status: "blocked", entryKind: "feedback" },
    { status: "stopped", entryKind: "stop" },
  ])(
    "fails a fully $status manager run and permits a corrected submission",
    async ({ status, entryKind }) => {
      const appServer = createFakeCodexAppServer();
      const client = asInstalledClient(createProviderWithFakeAppServer(appServer));
      const manager = new AgentManager({ clients: { codex: client }, logger: createTestLogger() });
      const agent = await manager.resumeAgentFromPersistence(
        { provider: "codex", sessionId: "thread-1" },
        createConfig({ cwd: process.cwd() }),
      );
      try {
        const run = manager.runAgent(agent.id, "Disallowed prompt", {
          clientMessageId: "blocked-prompt",
        });
        const failure = expect(run).rejects.toThrow("Remove the disallowed text and retry.");
        await appServer.waitForTurnStart();
        appServer.startsTurn({ threadId: "thread-1", turnId: "native-A" });
        appServer.completesHook({
          threadId: "thread-1",
          turnId: "native-A",
          eventName: "userPromptSubmit",
          status,
          entries: [{ kind: entryKind, text: "Remove the disallowed text and retry." }],
        });
        appServer.completeTurn();
        await failure;

        expect(await readAllAgentTimelineItems(manager, agent.id)).toEqual([
          {
            type: "user_message",
            text: "Disallowed prompt",
            messageId: "blocked-prompt",
            clientMessageId: "blocked-prompt",
          },
          {
            type: "notification",
            level: "error",
            message: "Remove the disallowed text and retry.",
          },
          {
            type: "assistant_message",
            text: "[System Error] Remove the disallowed text and retry.",
          },
        ]);
        expect(manager.hasInFlightRun(agent.id)).toBe(false);
        expect(manager.getAgent(agent.id)?.lastError).toBe("Remove the disallowed text and retry.");

        const retry = manager.runAgent(agent.id, "Corrected prompt", {
          clientMessageId: "corrected-prompt",
        });
        await appServer.waitForTurnStart(2);
        appServer.startsTurn({ threadId: "thread-1", turnId: "native-B" });
        appServer.says({ threadId: "thread-1", text: "Accepted" });
        appServer.completeTurn();
        await expect(retry).resolves.toMatchObject({ finalText: "Accepted", canceled: false });
        expect(manager.hasInFlightRun(agent.id)).toBe(false);
        appServer.assertNoErrors();
      } finally {
        await manager.closeAgent(agent.id);
      }
    },
  );

  test("a late child hook does not keep an idle runtime alive", async () => {
    const appServer = createFakeCodexAppServer();
    const { session } = await startPublicSteeringSession(appServer);
    try {
      const completion = waitForNextTurnCompletion(session);
      appServer.completeTurn();
      await completion;
      appServer.completesHook({
        threadId: "child-thread",
        turnId: "child-turn",
        eventName: "userPromptSubmit",
        status: "blocked",
        entries: [],
      });
      const warning = waitForNextEvent(
        session,
        "timeline",
        ({ item }) => item.type === "notification" && item.message === "After child hook",
      );
      appServer.warns({ threadId: "thread-1", message: "After child hook" });
      await warning;
      expect(await session.canStopRuntime!()).toBe(true);
    } finally {
      await session.close();
    }
  });

  test.each([
    { status: "blocked", kind: "feedback" },
    { status: "stopped", kind: "stop" },
  ])("shows $status feedback and accepts the next turn", async ({ status, kind }) => {
    const appServer = createFakeCodexAppServer();
    const { session, paseoTurnId } = await startPublicSteeringSession(appServer);
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    try {
      appServer.completesHook({
        threadId: "thread-1",
        turnId: "native-A",
        eventName: "userPromptSubmit",
        status,
        entries: [{ kind, text: "Remove the disallowed text and retry." }],
      });
      const completion = waitForNextTurnCompletion(session);
      appServer.completeTurn();
      await completion;

      expect(events).toEqual([
        {
          type: "timeline",
          provider: "codex",
          item: {
            type: "notification",
            level: "error",
            message: "Remove the disallowed text and retry.",
          },
          turnId: paseoTurnId,
        },
        {
          type: "turn_failed",
          provider: "codex",
          error: "Remove the disallowed text and retry.",
          turnId: paseoTurnId,
        },
      ]);

      events.length = 0;
      const replacement = await session.startTurn("Allowed replacement prompt");
      appServer.startsTurn({ threadId: "thread-1", turnId: "native-B" });
      appServer.says({ threadId: "thread-1", text: "Accepted" });
      const replacementCompletion = waitForNextTurnCompletion(session);
      appServer.completeTurn();
      await replacementCompletion;

      expect(events.filter((event) => event.type.startsWith("turn_"))).toEqual([
        { type: "turn_started", provider: "codex", turnId: replacement.turnId },
        { type: "turn_completed", provider: "codex", usage: undefined, turnId: replacement.turnId },
      ]);
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test.each([
    { eventName: "preToolUse", status: "blocked", turnId: "native-A", threadId: "thread-1" },
    {
      eventName: "userPromptSubmit",
      status: "completed",
      turnId: "native-A",
      threadId: "thread-1",
    },
    { eventName: "userPromptSubmit", status: "failed", turnId: "native-A", threadId: "thread-1" },
    {
      eventName: "userPromptSubmit",
      status: "blocked",
      turnId: "older-turn",
      threadId: "thread-1",
    },
    { eventName: "userPromptSubmit", status: "blocked", turnId: null, threadId: "thread-1" },
    {
      eventName: "userPromptSubmit",
      status: "blocked",
      turnId: "native-A",
      threadId: "child-thread",
    },
  ])(
    "does not fail the foreground turn for an unrelated hook: $eventName $status $turnId $threadId",
    async ({ eventName, status, turnId, threadId }) => {
      const appServer = createFakeCodexAppServer();
      const { session, paseoTurnId } = await startPublicSteeringSession(appServer);
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));
      try {
        appServer.completesHook({
          threadId,
          turnId,
          eventName,
          status,
          entries: [{ kind: "feedback", text: "Unrelated feedback" }],
        });
        const completion = waitForNextTurnCompletion(session);
        appServer.completeTurn();
        await completion;
        expect(events).toEqual([
          { type: "turn_completed", provider: "codex", turnId: paseoTurnId, usage: undefined },
        ]);
        appServer.assertNoErrors();
      } finally {
        await session.close();
      }
    },
  );

  test("provides an actionable failure when the blocking hook has no feedback", async () => {
    const appServer = createFakeCodexAppServer();
    const { session, paseoTurnId } = await startPublicSteeringSession(appServer);
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    try {
      appServer.completesHook({
        threadId: "thread-1",
        turnId: "native-A",
        eventName: "userPromptSubmit",
        status: "blocked",
        entries: [],
      });
      const completion = waitForNextTurnCompletion(session);
      appServer.completeTurn();
      await completion;
      expect(events).toEqual([
        {
          type: "timeline",
          provider: "codex",
          item: {
            type: "notification",
            level: "error",
            message: "Prompt rejected by a UserPromptSubmit hook.",
          },
          turnId: paseoTurnId,
        },
        {
          type: "turn_failed",
          provider: "codex",
          error: "Prompt rejected by a UserPromptSubmit hook.",
          turnId: paseoTurnId,
        },
      ]);
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });
});

describe("mapCodexPlanUpdateToTodo", () => {
  test("preserves checklist progress without creating a plan card", () => {
    expect(
      mapCodexPlanUpdateToTodo([
        { step: "Inspect", status: "completed" },
        { step: "Implement", status: "inProgress" },
        { step: "Verify", status: "pending" },
      ]),
    ).toEqual({
      type: "todo",
      items: [
        { id: "0", text: "Inspect", status: "completed", completed: true },
        { id: "1", text: "Implement", status: "in_progress", completed: false },
        { id: "2", text: "Verify", status: "pending", completed: false },
      ],
    });
  });
});

describe("Codex executable discovery", () => {
  test("only considers sorted Codex Store packages", () => {
    const entries = [
      { name: "Other.App_1", isDirectory: () => true },
      { name: "OpenAI.Codex_z", isDirectory: () => true },
      { name: "OpenAI.Codex_a", isDirectory: () => true },
      { name: "OpenAI.Codex_file", isDirectory: () => false },
    ] as unknown as Dirent[];

    expect(codexMicrosoftStoreBinaryCandidates("C:\\Packages", entries)).toEqual([
      path.join(
        "C:\\Packages",
        "OpenAI.Codex_a",
        "LocalCache",
        "Local",
        "OpenAI",
        "Codex",
        "bin",
        "codex.exe",
      ),
      path.join(
        "C:\\Packages",
        "OpenAI.Codex_z",
        "LocalCache",
        "Local",
        "OpenAI",
        "Codex",
        "bin",
        "codex.exe",
      ),
    ]);
  });
});

import { CodexAppServerClient } from "./codex/app-server-transport.js";
import { readCodexThreadHistory } from "./codex/thread-history.js";
import {
  createCodexAppServerChildProcess,
  createFakeCodexAppServer,
  fakeCodexThreadHistory,
  type FakeCodexAppServer,
  waitForNextEvent,
  waitForNextTurnCompletion,
  waitForNextPermission,
  waitForNextTimelineItem,
  waitForProviderSubagent,
  waitForTimelineToolCall,
} from "./codex/test-utils/fake-app-server.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { asInternals as castInternals, createStub } from "../../test-utils/class-mocks.js";
import { AgentManager } from "../agent-manager.js";
import { buildDefaultPaseoSystemPrompt } from "../system-prompt.js";
import { TestAgentStorage as AgentStorage } from "../../test-utils/agent-storage.js";
import { buildProviderRegistry } from "../provider-registry.js";
import { isolatePaseoHome } from "../../../test-utils/isolated-paseo-home.js";
import { mergeToolCallItems } from "../timeline-projection.js";
import { readAllAgentTimelineItems, readAllTimelineRows } from "../timeline/testing.js";

isolatePaseoHome();

interface CollaborationModeRecord {
  name: string;
  mode?: string | null;
  model?: string | null;
  reasoning_effort?: string | null;
  developer_instructions?: string | null;
}

interface CodexSessionTestAccess {
  codexUserMessageTurns(): {
    resolve(messageId: string): { index: number; turnId: string | null } | null;
    count(): number;
  };
  ensureThreadLoaded(): Promise<void>;
  handleToolApprovalRequest(params: unknown): Promise<unknown>;
  handleNotification(method: string, params: unknown): Promise<void>;
  refreshResolvedCollaborationMode(): void;
  serviceTier: "fast" | null;
  planModeEnabled: boolean;
  collaborationModes: CollaborationModeRecord[];
  config: AgentSessionConfig;
}

interface CodexClientLike {
  request: (method: string, ...rest: unknown[]) => Promise<unknown>;
}

type CodexTestSession = AgentSession & {
  connectionState: "disconnected" | "history-ready" | "connected";
  currentThreadId: string | null;
  attachedThreadId: string | null;
  savedThreadId: string | null;
  activeForegroundTurnId: string | null;
  client: CodexClientLike | null;
};

type TurnTerminalEvent = Extract<
  AgentStreamEvent,
  { type: "turn_completed" | "turn_failed" | "turn_canceled" }
>;

const ONE_BY_ONE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X1r0AAAAASUVORK5CYII=";
const CODEX_PROVIDER = "codex";

function createConfig(overrides: Partial<AgentSessionConfig> = {}): AgentSessionConfig {
  return {
    provider: CODEX_PROVIDER,
    cwd: "/tmp/codex-question-test",
    modeId: "auto",
    model: "gpt-5.4",
    ...overrides,
  };
}

function createSession(
  configOverrides: Partial<AgentSessionConfig> = {},
  options: { goalsEnabled?: boolean; autoReviewEnabled?: boolean } = {},
): CodexTestSession {
  const session = new CodexAppServerAgentSession(
    createConfig(configOverrides),
    null,
    createTestLogger(),
    () => {
      throw new Error("Test session cannot spawn Codex app-server");
    },
    {},
    false,
    options.goalsEnabled === true,
    options.autoReviewEnabled === true,
  ) as CodexTestSession;
  session.connectionState = "connected";
  session.currentThreadId = "test-thread";
  session.attachedThreadId = "test-thread";
  session.savedThreadId = "test-thread";
  castInternals<{ instructionSnapshot: { recordNewThread(id: string): void } }>(
    session,
  ).instructionSnapshot.recordNewThread("test-thread");
  session.activeForegroundTurnId = "test-turn";
  return session;
}

/** The manager checks for a `codex` binary, which a fake app server has no use for. */
function asInstalledClient(provider: CodexAppServerAgentClient): AgentClient {
  return {
    provider: "codex",
    capabilities: provider.capabilities,
    isAvailable: async () => true,
    fetchCatalog: async () => ({ models: [], modes: [] }),
    createSession: (...args) => provider.createSession(...args),
    resumeSession: (...args) => provider.resumeSession(...args),
  };
}

function createProviderWithFakeAppServer(
  appServer: FakeCodexAppServer | (() => FakeCodexAppServer),
  options?: {
    runtimeSettings?: ConstructorParameters<typeof CodexAppServerAgentClient>[1];
    providerInstance?: { id: string; label: string; extends: string | null };
  },
): CodexAppServerAgentClient {
  const provider = new CodexAppServerAgentClient(createTestLogger(), options?.runtimeSettings, {
    providerInstance: options?.providerInstance,
    appServerProcess: createFakeCodexAppServerProcess(() =>
      typeof appServer === "function" ? appServer().child : appServer.child,
    ),
  });
  const internals = castInternals<{
    goalsEnabledPromise: Promise<boolean> | null;
    autoReviewEnabledPromise: Promise<boolean> | null;
  }>(provider);
  internals.goalsEnabledPromise = Promise.resolve(false);
  internals.autoReviewEnabledPromise = Promise.resolve(false);
  return provider;
}

function createFakeCodexAppServerProcess(spawn: () => ChildProcessWithoutNullStreams) {
  return {
    resolvePrefix: async () => ({ command: "codex", args: [] }),
    spawn: () => spawn(),
  };
}

test.each(["create", "resume"] as const)(
  "keeps Paseo caller identity in the Codex shell policy on %s",
  async (operation) => {
    const appServer = createFakeCodexAppServer();
    const processPort = createFakeCodexAppServerProcess(() => appServer.child);
    let spawnArgs: string[] | undefined;
    const provider = new CodexAppServerAgentClient(createTestLogger(), undefined, {
      appServerProcess: {
        ...processPort,
        spawn: ({ args }) => {
          spawnArgs = args;
          return appServer.child;
        },
      },
    });
    const internals = castInternals<{
      goalsEnabledPromise: Promise<boolean> | null;
      autoReviewEnabledPromise: Promise<boolean> | null;
    }>(provider);
    internals.goalsEnabledPromise = Promise.resolve(false);
    internals.autoReviewEnabledPromise = Promise.resolve(false);
    const agentId = "00000000-0000-4000-8000-000000000301";
    const launchContext = { agentId, env: { PASEO_AGENT_ID: agentId } };
    const session =
      operation === "create"
        ? await provider.createSession(createConfig(), launchContext)
        : await provider.resumeSession(
            { sessionId: "saved-thread" },
            createConfig(),
            launchContext,
          );
    try {
      expect(spawnArgs).toEqual([
        "app-server",
        "-c",
        `shell_environment_policy.set.PASEO_AGENT_ID="${agentId}"`,
      ]);
    } finally {
      await session.close();
    }
  },
);

async function startPublicSteeringSession(
  appServer: FakeCodexAppServer,
  resolveSlashCommandInvocation?: (prompt: AgentPromptInput) => Promise<{
    commandName: string;
    args?: string;
  } | null>,
): Promise<{ session: AgentSession; paseoTurnId: string }> {
  const session = new CodexAppServerAgentSession(
    createConfig({ cwd: "/workspace/project" }),
    null,
    createTestLogger(),
    async () => appServer.child,
    { resolveSlashCommandInvocation },
  );
  const started = await session.startTurn("first");
  await appServer.waitForTurnStart();
  appServer.startsTurn({ threadId: "thread-1", turnId: "native-A" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { session, paseoTurnId: started.turnId };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe("Codex file-change approvals", () => {
  test("file-change approval includes the matching patch when notifications are still queued", async () => {
    const appServer = createFakeCodexAppServer();
    const { session } = await startPublicSteeringSession(appServer);
    try {
      for (const [id, filePath, diff] of [
        ["file-alpha", "/workspace/project/alpha.txt", "@@ -1 +1 @@\n-blue\n+green\n"],
        ["file-beta", "/workspace/project/beta.txt", "@@ -1 +1 @@\n-small\n+large\n"],
      ]) {
        appServer.startsFileChange({
          threadId: "thread-1",
          turnId: "native-A",
          callId: id,
          path: filePath,
          diff,
        });
      }
      const permission = waitForNextPermission(session);
      appServer.requestFileChangeApproval({
        itemId: "file-alpha",
        threadId: "thread-1",
        turnId: "native-A",
        reason: "Apply the patch",
      });

      expect((await permission).request).toEqual({
        id: "permission-file-alpha",
        provider: "codex",
        name: "CodexFileChange",
        kind: "tool",
        title: "Apply file changes: alpha.txt",
        description: "Apply the patch",
        detail: {
          type: "edit",
          filePath: "alpha.txt",
          unifiedDiff: "@@ -1 +1 @@\n-blue\n+green\n",
        },
        metadata: { itemId: "file-alpha", threadId: "thread-1", turnId: "native-A" },
      });

      await session.respondToPermission("permission-file-alpha", { behavior: "allow" });
      await expect(appServer.waitForApprovalDecision("file-alpha")).resolves.toEqual({
        decision: "accept",
      });
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });
});

describe("Codex denied command and file-change approvals", () => {
  type ToolCallRow = Extract<AgentTimelineItem, { type: "tool_call" }>;

  // Folds tool-call updates the way the daemon's timeline does, one row per call id.
  function toolCallRows(events: AgentStreamEvent[]): ToolCallRow[] {
    const rows = new Map<string, ToolCallRow>();
    for (const event of events) {
      if (event.type !== "timeline" || event.item.type !== "tool_call") continue;
      const existing = rows.get(event.item.callId);
      rows.set(event.item.callId, existing ? mergeToolCallItems(existing, event.item) : event.item);
    }
    return [...rows.values()];
  }

  test.each([
    {
      kind: "command",
      itemId: "exec-denied",
      name: "shell",
      detail: { type: "shell", command: "rm -rf build" },
      starts: (appServer: FakeCodexAppServer) =>
        appServer.startsTerminalCommand({
          threadId: "thread-1",
          turnId: "native-A",
          itemId: "exec-denied",
          command: "rm -rf build",
        }),
      requestsApproval: (appServer: FakeCodexAppServer) =>
        appServer.requestCommandApproval({
          itemId: "exec-denied",
          threadId: "thread-1",
          turnId: "native-A",
          command: "rm -rf build",
          cwd: "/workspace/project",
          reason: "Remove the build directory",
        }),
      declines: (appServer: FakeCodexAppServer) =>
        appServer.declinesCommand({
          threadId: "thread-1",
          turnId: "native-A",
          itemId: "exec-denied",
          command: "rm -rf build",
        }),
    },
    {
      kind: "file change",
      itemId: "patch-denied",
      name: "apply_patch",
      detail: {
        type: "edit",
        filePath: "alpha.txt",
        unifiedDiff: "@@ -1 +1 @@\n-blue\n+green\n",
      },
      starts: (appServer: FakeCodexAppServer) =>
        appServer.startsFileChange({
          threadId: "thread-1",
          turnId: "native-A",
          callId: "patch-denied",
          path: "/workspace/project/alpha.txt",
          diff: "@@ -1 +1 @@\n-blue\n+green\n",
        }),
      requestsApproval: (appServer: FakeCodexAppServer) =>
        appServer.requestFileChangeApproval({
          itemId: "patch-denied",
          threadId: "thread-1",
          turnId: "native-A",
          reason: "Apply the patch",
        }),
      declines: (appServer: FakeCodexAppServer) =>
        appServer.declinesFileChange({
          threadId: "thread-1",
          turnId: "native-A",
          callId: "patch-denied",
          path: "/workspace/project/alpha.txt",
          diff: "@@ -1 +1 @@\n-blue\n+green\n",
        }),
    },
  ])(
    "denying a $kind leaves one failed row",
    async ({ itemId, name, detail, starts, requestsApproval, declines }) => {
      const appServer = createFakeCodexAppServer();
      const { session } = await startPublicSteeringSession(appServer);
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));
      try {
        starts(appServer);
        const permission = waitForNextPermission(session);
        requestsApproval(appServer);
        const { request } = await permission;

        await session.respondToPermission(request.id, {
          behavior: "deny",
          message: "Denied by user",
        });
        await expect(appServer.waitForApprovalDecision(itemId)).resolves.toEqual({
          decision: "decline",
        });
        const turnCompleted = waitForNextEvent(session, "turn_completed");
        declines(appServer);
        appServer.completeTurn({ threadId: "thread-1" });
        await turnCompleted;

        expect(toolCallRows(events)).toEqual([
          expect.objectContaining({
            callId: itemId,
            name,
            status: "failed",
            error: { message: "Denied by user" },
            detail: expect.objectContaining(detail),
            metadata: expect.objectContaining({ permissionRequestId: request.id, denied: true }),
          }),
        ]);
        appServer.assertNoErrors();
      } finally {
        await session.close();
      }
    },
  );

  test("an unsettled denial reason does not carry into the next turn", async () => {
    const appServer = createFakeCodexAppServer();
    const { session } = await startPublicSteeringSession(appServer);
    const command = { threadId: "thread-1", itemId: "exec-1", command: "echo first" };
    try {
      const permission = waitForNextPermission(session);
      appServer.requestCommandApproval({
        ...command,
        turnId: "native-A",
        cwd: "/workspace/project",
        reason: "Run the first command",
      });
      const { request } = await permission;
      await session.respondToPermission(request.id, {
        behavior: "deny",
        message: "Denied in the first turn",
      });
      await expect(appServer.waitForApprovalDecision(command.itemId)).resolves.toEqual({
        decision: "decline",
      });

      const completed = waitForNextEvent(session, "turn_completed");
      appServer.completeTurn({ threadId: "thread-1" });
      await completed;

      await session.startTurn("second");
      const started = waitForNextEvent(session, "turn_started");
      appServer.startsTurn({ threadId: "thread-1", turnId: "native-B" });
      await started;

      const settled = waitForTimelineToolCall(session, command.itemId);
      appServer.declinesCommand({ ...command, turnId: "native-B", command: "echo second" });
      await expect(settled).resolves.toMatchObject({
        item: {
          callId: command.itemId,
          status: "failed",
          error: { message: "Tool call failed" },
        },
      });
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("denying a request without a Codex item keeps its row on the permission id", async () => {
    const appServer = createFakeCodexAppServer();
    const { session } = await startPublicSteeringSession(appServer);
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    try {
      const permission = waitForNextPermission(session);
      appServer.requestMcpElicitation({
        threadId: "thread-1",
        turnId: "native-A",
        serverName: "browser",
        message: "Allow the browser to open this page?",
        requestedSchema: { type: "object", properties: {} },
      });
      const { request } = await permission;

      await session.respondToPermission(request.id, {
        behavior: "deny",
        message: "Denied by user",
      });
      await expect(appServer.waitForMcpElicitationDecision()).resolves.toMatchObject({
        action: "decline",
      });

      expect(toolCallRows(events)).toEqual([
        expect.objectContaining({
          callId: request.id,
          status: "failed",
          error: { message: "Denied by user" },
        }),
      ]);
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });
});

const legacyInterrupt = {
  "turn/interrupt": (params: unknown) =>
    (params as { turnId: string }).turnId
      ? {}
      : {
          __jsonRpcError: {
            code: -32600,
            message: "no active turn to interrupt",
          },
        },
};

async function interruptBeforeIdentification(
  session: CodexAppServerAgentSession,
  appServer: ReturnType<typeof createFakeCodexAppServer>,
) {
  const requests = (method: string) =>
    appServer.requests().filter((request) => request.method === method);
  let settled = false;
  const interrupt = session.interrupt().finally(() => {
    settled = true;
  });
  void interrupt.catch(() => undefined);
  await appServer.waitForInterruptRejection();
  expect(settled).toBe(false);
  appServer.startsTurn({ threadId: "thread-1", turnId: "native-late" });
  await expect
    .poll(() => requests("turn/interrupt").map((request) => request.params))
    .toEqual([
      { threadId: "thread-1", turnId: "" },
      { threadId: "thread-1", turnId: "native-late" },
    ]);
  appServer.completeTurn({ status: "interrupted" });
  await interrupt;
}

describe("Codex active-turn steering admission", () => {
  test("steers a foreground prompt accepted into an already running autonomous turn", async () => {
    const appServer = createFakeCodexAppServer({
      "turn/start": () => ({ turn: { id: "native-goal" } }),
      "turn/steer": () => ({ turnId: "native-goal" }),
    });
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      { provider: "codex", sessionId: "thread-1" },
      createTestLogger(),
      async () => appServer.child,
    );
    try {
      await session.connect();
      const started = waitForNextEvent(session, "turn_started");
      appServer.startsTurn({ threadId: "thread-1", turnId: "native-goal" });
      await started;

      const { turnId } = await session.startTurn("FIRST");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await expect(session.steerActiveTurn("SECOND", { expectedTurnId: turnId })).resolves.toEqual({
        status: "accepted",
      });
      expect(await appServer.waitForRequest("turn/steer")).toMatchObject({
        threadId: "thread-1",
        expectedTurnId: "native-goal",
      });
      appServer.assertNoErrors();
    } finally {
      vi.useRealTimers();
      await session.close();
    }
  });

  test("uses the accepted native id after the notification wait expires", async () => {
    const appServer = createFakeCodexAppServer({
      "turn/start": () => ({ turn: { id: "native-accepted" } }),
      "turn/steer": () => ({ turnId: "native-accepted" }),
    });
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );
    try {
      const { turnId } = await session.startTurn("FIRST");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const steer = session.steerActiveTurn("SECOND", {
        expectedTurnId: turnId,
      });
      await vi.advanceTimersByTimeAsync(1_999);
      expect(appServer.requests().some(({ method }) => method === "turn/steer")).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(steer).resolves.toEqual({ status: "accepted" });
      expect(await appServer.waitForRequest("turn/steer")).toMatchObject({
        threadId: "thread-1",
        expectedTurnId: "native-accepted",
      });
      appServer.assertNoErrors();
    } finally {
      vi.useRealTimers();
      await session.close();
    }
  });

  test("times out a steer without losing late identification for Stop or later turns", async () => {
    const appServer = createFakeCodexAppServer({
      "turn/start": () => ({ turn: { id: "" } }),
      "turn/steer": () => ({ turnId: "native-next" }),
      ...legacyInterrupt,
    });
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );
    try {
      const first = await session.startTurn("FIRST");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const refused = session.steerActiveTurn("TOO EARLY", {
        expectedTurnId: first.turnId,
      });
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(refused).resolves.toEqual({ status: "unavailable" });
      expect(appServer.requests().filter(({ method }) => method === "turn/steer")).toEqual([]);
      vi.useRealTimers();

      await interruptBeforeIdentification(session, appServer);
      const second = await session.startTurn("NEXT");
      const started = waitForNextEvent(session, "turn_started");
      appServer.startsTurn({ threadId: "thread-1", turnId: "native-next" });
      await started;
      await expect(
        session.steerActiveTurn("STALE", { expectedTurnId: first.turnId }),
      ).resolves.toEqual({ status: "unavailable" });
      await expect(
        session.steerActiveTurn("FOLLOW UP", { expectedTurnId: second.turnId }),
      ).resolves.toEqual({ status: "accepted" });
      appServer.assertNoErrors();
    } finally {
      vi.useRealTimers();
      await session.close();
    }
  });

  test("steers an accepted turn whose native id arrives after startTurn returns", async () => {
    const appServer = createFakeCodexAppServer({
      "turn/steer": () => ({ turn: { id: "native-A" } }),
    });
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );
    try {
      const { turnId } = await session.startTurn("FIRST");
      const steer = session.steerActiveTurn("SECOND", { expectedTurnId: turnId });
      appServer.startsTurn({ threadId: "thread-1", turnId: "native-A" });

      await expect(steer).resolves.toEqual({ status: "accepted" });
      expect(
        appServer.requests().filter((request) => request.method === "turn/start"),
      ).toHaveLength(1);
      expect(appServer.requests().filter((request) => request.method === "turn/interrupt")).toEqual(
        [],
      );
      expect(appServer.requests().find((request) => request.method === "turn/steer")).toMatchObject(
        {
          params: {
            threadId: "thread-1",
            expectedTurnId: "native-A",
            input: [{ type: "text", text: "SECOND" }],
          },
        },
      );
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("releases a waiting steer when the accepted turn ends before identification", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );
    try {
      const { turnId } = await session.startTurn("FIRST");
      const steer = session.steerActiveTurn("SECOND", { expectedTurnId: turnId });
      appServer.completeTurn();

      await expect(steer).resolves.toEqual({ status: "unavailable" });
      expect(appServer.requests().filter((request) => request.method === "turn/steer")).toEqual([]);
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("a steer without the clearing contract leaves permissions open", async () => {
    const appServer = createFakeCodexAppServer({
      "turn/steer": () => ({ turn: { id: "native-A" } }),
    });
    const { session, paseoTurnId } = await startPublicSteeringSession(appServer);
    castInternals<{ emitSyntheticPlanApprovalRequest: (planText: string) => void }>(
      session,
    ).emitSyntheticPlanApprovalRequest("Ship the thing");

    await expect(
      session.steerActiveTurn!("background notification", { expectedTurnId: paseoTurnId }),
    ).resolves.toEqual({ status: "accepted" });
    expect(session.getPendingPermissions()).toHaveLength(1);

    const requestId = session.getPendingPermissions()[0]!.id;
    await session.respondToPermission(requestId, { behavior: "deny", message: "test cleanup" });
    await session.close();
    appServer.assertNoErrors();
  });

  test("a clearing steer denies every pending permission through its provider handler", async () => {
    const appServer = createFakeCodexAppServer({
      "turn/steer": () => ({ turn: { id: "native-A" } }),
    });
    const { session, paseoTurnId } = await startPublicSteeringSession(appServer);
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    const commandPermission = waitForNextPermission(session);
    appServer.requestCommandApproval({
      itemId: "command-1",
      threadId: "thread-1",
      turnId: "native-A",
      command: "git status",
      cwd: "/workspace/project",
      reason: "Needs approval",
    });
    await commandPermission;

    const filePermission = waitForNextPermission(session);
    appServer.requestFileChangeApproval({
      itemId: "file-1",
      threadId: "thread-1",
      turnId: "native-A",
      reason: "Apply the patch",
    });
    await filePermission;

    const questionPermission = waitForNextPermission(session);
    appServer.requestUserInput({
      itemId: "question-1",
      threadId: "thread-1",
      turnId: "native-A",
      questions: [
        {
          id: "choice",
          header: "Choice",
          question: "Which option?",
          options: [{ label: "One" }, { label: "Two" }],
        },
      ],
    });
    await questionPermission;

    const mcpPermission = waitForNextPermission(session);
    appServer.requestMcpElicitation({
      threadId: "thread-1",
      turnId: "native-A",
      serverName: "browser",
      message: "Open this page?",
      requestedSchema: { type: "object", properties: {} },
    });
    await mcpPermission;

    castInternals<{ emitSyntheticPlanApprovalRequest: (planText: string) => void }>(
      session,
    ).emitSyntheticPlanApprovalRequest("Ship the thing");
    expect(session.getPendingPermissions()).toHaveLength(5);

    await expect(
      session.steerActiveTurn!("review this instead", {
        expectedTurnId: paseoTurnId,
        clearPendingPermissions: true,
      }),
    ).resolves.toEqual({ status: "accepted" });

    expect(session.getPendingPermissions()).toEqual([]);
    await expect(appServer.waitForApprovalDecision("command-1")).resolves.toEqual({
      decision: "decline",
    });
    await expect(appServer.waitForApprovalDecision("file-1")).resolves.toEqual({
      decision: "decline",
    });
    await expect(appServer.waitForApprovalDecision("question-1")).resolves.toEqual({ answers: {} });
    await expect(appServer.waitForMcpElicitationDecision()).resolves.toEqual({
      action: "decline",
      content: null,
      _meta: null,
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "timeline",
        item: expect.objectContaining({
          name: "plan_approval",
          detail: { type: "plan", text: "Ship the thing" },
          metadata: expect.objectContaining({ approved: false }),
        }),
      }),
    );
    await session.close();
    appServer.assertNoErrors();
  });

  test("does not steer B when A completes while command resolution is pending", async () => {
    const commandResolution = deferred<{ commandName: string } | null>();
    const resolverEntered = deferred<void>();
    const appServer = createFakeCodexAppServer();
    const { session, paseoTurnId } = await startPublicSteeringSession(appServer, async (prompt) => {
      if (prompt !== "/held") return null;
      resolverEntered.resolve();
      return commandResolution.promise;
    });

    const steer = session.steerActiveTurn!("/held", {
      expectedTurnId: paseoTurnId,
      clientMessageId: "steer-A",
    });
    await resolverEntered.promise;
    appServer.completeTurn({ threadId: "thread-1" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const startedB = await session.startTurn("second");
    appServer.startsTurn({ threadId: "thread-1", turnId: "native-B" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 0));
    commandResolution.resolve(null);

    await expect(steer).resolves.toEqual({ status: "unavailable" });
    expect(startedB.turnId).not.toBe(paseoTurnId);
    expect(appServer.requests().filter((request) => request.method === "turn/steer")).toEqual([]);
    await session.close();
    appServer.assertNoErrors();
  });

  test("returns unavailable when a steered prompt mentions an enabled Codex skill inline", async () => {
    const appServer = createFakeCodexAppServer({
      "skills/list": () => ({
        data: [
          {
            cwd: "/workspace/project",
            skills: [
              {
                name: "marker-skill",
                description: "Marker skill.",
                path: "/workspace/skills/marker-skill/SKILL.md",
              },
            ],
            errors: [],
          },
        ],
      }),
      "turn/steer": () => ({ turn: { id: "native-A" } }),
    });
    const { session, paseoTurnId } = await startPublicSteeringSession(appServer);
    try {
      await expect(
        session.steerActiveTurn!("Answer briefly. /marker-skill", {
          expectedTurnId: paseoTurnId,
        }),
      ).resolves.toEqual({ status: "unavailable" });
      expect(appServer.requests().filter((request) => request.method === "turn/steer")).toEqual([]);
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("returns unavailable when a steered prompt with attachments mentions an enabled Codex skill", async () => {
    const appServer = createFakeCodexAppServer({
      "skills/list": () => ({
        data: [
          {
            cwd: "/workspace/project",
            skills: [
              {
                name: "marker-skill",
                description: "Marker skill.",
                path: "/workspace/skills/marker-skill/SKILL.md",
              },
            ],
            errors: [],
          },
        ],
      }),
      "turn/steer": () => ({ turn: { id: "native-A" } }),
    });
    const { session, paseoTurnId } = await startPublicSteeringSession(appServer);
    try {
      await expect(
        session.steerActiveTurn!(
          [
            {
              type: "text",
              mimeType: "text/plain",
              contextKind: "chat_history",
              text: "Earlier turn context",
            },
            { type: "text", text: "Check this with /marker-skill." },
          ],
          { expectedTurnId: paseoTurnId },
        ),
      ).resolves.toEqual({ status: "unavailable" });
      expect(appServer.requests().filter((request) => request.method === "turn/steer")).toEqual([]);
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("steers normally without listing skills when the prompt only contains a file path", async () => {
    const appServer = createFakeCodexAppServer({
      "skills/list": () => ({
        data: [
          {
            cwd: "/workspace/project",
            skills: [
              {
                name: "docs",
                description: "Docs skill.",
                path: "/workspace/skills/docs/SKILL.md",
              },
            ],
            errors: [],
          },
        ],
      }),
      "turn/steer": () => ({ turn: { id: "native-A" } }),
    });
    const { session, paseoTurnId } = await startPublicSteeringSession(appServer);
    const skillListsBeforeSteer = appServer
      .requests()
      .filter((request) => request.method === "skills/list").length;
    try {
      await expect(
        session.steerActiveTurn!("Check /docs/api.md next", {
          expectedTurnId: paseoTurnId,
        }),
      ).resolves.toEqual({ status: "accepted" });
      expect(
        appServer.requests().filter((request) => request.method === "skills/list").length,
      ).toBe(skillListsBeforeSteer);
      expect(appServer.requests().find((request) => request.method === "turn/steer")).toMatchObject(
        {
          params: {
            input: [{ type: "text", text: "Check /docs/api.md next", text_elements: [] }],
          },
        },
      );
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("does not steer B when A completes while skill lookup is pending", async () => {
    const skillLookup = deferred<{ data: [] }>();
    const skillLookupEntered = deferred<void>();
    let holdSkillLookup = false;
    const appServer = createFakeCodexAppServer({
      "skills/list": () => {
        if (!holdSkillLookup) {
          return { data: [] };
        }
        skillLookupEntered.resolve();
        return skillLookup.promise;
      },
      "turn/steer": () => ({ turn: { id: "native-B" } }),
    });
    const { session, paseoTurnId } = await startPublicSteeringSession(appServer);
    holdSkillLookup = true;
    try {
      const steer = session.steerActiveTurn!("Check /unknown-token", {
        expectedTurnId: paseoTurnId,
        clientMessageId: "steer-skill-race",
      });
      await skillLookupEntered.promise;
      appServer.completeTurn({ threadId: "thread-1" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setTimeout(resolve, 0));
      const startedB = await session.startTurn("second");
      appServer.startsTurn({ threadId: "thread-1", turnId: "native-B" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setTimeout(resolve, 0));
      skillLookup.resolve({ data: [] });

      await expect(steer).resolves.toEqual({ status: "unavailable" });
      expect(startedB.turnId).not.toBe(paseoTurnId);
      expect(appServer.requests().filter((request) => request.method === "turn/steer")).toEqual([]);
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("returns unavailable when steering a built-in /compact command", async () => {
    const appServer = createFakeCodexAppServer({
      "turn/steer": () => ({ turn: { id: "native-A" } }),
    });
    const { session, paseoTurnId } = await startPublicSteeringSession(appServer);
    try {
      await expect(
        session.steerActiveTurn!("/compact", { expectedTurnId: paseoTurnId }),
      ).resolves.toEqual({ status: "unavailable" });
      expect(appServer.requests().filter((request) => request.method === "turn/steer")).toEqual([]);
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test.each([
    ["method unavailable", -32601, "method not found", undefined, "unavailable"],
    ["no active turn", -32600, "no active turn to steer", undefined, "unavailable"],
    [
      "expected turn mismatch",
      -32600,
      "expected active turn id `native-A` but found `native-B`",
      undefined,
      "unavailable",
    ],
    [
      "output schema mismatch",
      -32600,
      "active turn uses a different output schema",
      undefined,
      "unavailable",
    ],
    [
      "review turn",
      -32600,
      "cannot steer a review turn",
      { codexErrorInfo: { activeTurnNotSteerable: { turnKind: "review" } } },
      "unavailable",
    ],
    ["unknown invalid request", -32600, "input must not be empty", undefined, "throws"],
  ] as const)("classifies JSON-RPC $0", async (_name, code, message, data, expected) => {
    const appServer = createFakeCodexAppServer({
      "turn/steer": () => ({ __jsonRpcError: { code, message, ...(data ? { data } : {}) } }),
    });
    const { session, paseoTurnId } = await startPublicSteeringSession(appServer);
    const steer = session.steerActiveTurn!("follow up", {
      expectedTurnId: paseoTurnId,
      clientMessageId: "steer-frame",
    });
    if (expected === "unavailable") {
      await expect(steer).resolves.toEqual({ status: "unavailable" });
    } else {
      await expect(steer).rejects.toThrow(message);
    }
    await session.close();
    appServer.assertNoErrors();
  });

  test("leaves a JSON-RPC server error ambiguous", async () => {
    const appServer = createFakeCodexAppServer({
      "turn/steer": () => ({
        __jsonRpcError: { code: -32000, message: "connection lost" },
      }),
    });
    const { session, paseoTurnId } = await startPublicSteeringSession(appServer);
    await expect(
      session.steerActiveTurn!("follow up", {
        expectedTurnId: paseoTurnId,
        clientMessageId: "steer-transport",
      }),
    ).rejects.toThrow("connection lost");
    await session.close();
  });

  test("rejects an in-flight steer when the app-server transport disconnects", async () => {
    const appServer = createFakeCodexAppServer({
      "turn/steer": () => new Promise<void>(() => undefined),
    });
    const { session, paseoTurnId } = await startPublicSteeringSession(appServer);
    const steer = session.steerActiveTurn!("follow up", {
      expectedTurnId: paseoTurnId,
      clientMessageId: "steer-disconnect",
    });
    await appServer.waitForRequest("turn/steer");
    appServer.disconnect();

    await expect(steer).rejects.toThrow("Codex app-server exited");
    expect(appServer.requests().filter((request) => request.method === "turn/steer")).toHaveLength(
      1,
    );
    await session.close();
  });

  test("correlates untagged steered user_message echoes back to their clientMessageId", async () => {
    const appServer = createFakeCodexAppServer({
      "turn/steer": () => ({ turn: { id: "native-A" } }),
    });
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );
    try {
      const { turnId } = await session.startTurn("first", { clientMessageId: "client-initial" });
      await appServer.waitForTurnStart();
      appServer.startsTurn({ threadId: "thread-1", turnId: "native-A" });

      const initialEcho = waitForNextTimelineItem(session, "user_message");
      emitCodexUserMessage(appServer, { id: "codex-msg-1", text: "first", turnId: "native-A" });
      await expect(initialEcho).resolves.toMatchObject({
        item: {
          type: "user_message",
          messageId: "codex-msg-1",
          clientMessageId: "client-initial",
          text: "first",
        },
      });

      await expect(
        session.steerActiveTurn("follow up", {
          expectedTurnId: turnId,
          clientMessageId: "client-steer-1",
        }),
      ).resolves.toEqual({ status: "accepted" });
      await expect(
        session.steerActiveTurn("follow up", {
          expectedTurnId: turnId,
          clientMessageId: "client-steer-2",
        }),
      ).resolves.toEqual({ status: "accepted" });

      const firstSteerEcho = waitForNextTimelineItem(session, "user_message");
      emitCodexUserMessage(appServer, {
        id: "codex-msg-2",
        text: "follow up",
        turnId: "native-A",
      });
      await expect(firstSteerEcho).resolves.toMatchObject({
        item: {
          type: "user_message",
          messageId: "codex-msg-2",
          clientMessageId: "client-steer-1",
          text: "follow up",
        },
      });

      const secondSteerEcho = waitForNextTimelineItem(session, "user_message");
      emitCodexUserMessage(appServer, {
        id: "codex-msg-3",
        text: "follow up",
        turnId: "native-A",
      });
      await expect(secondSteerEcho).resolves.toMatchObject({
        item: {
          type: "user_message",
          messageId: "codex-msg-3",
          clientMessageId: "client-steer-2",
          text: "follow up",
        },
      });
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("keeps a steer's clientMessageId off the first prompt's echo while that echo is pending", async () => {
    const appServer = createFakeCodexAppServer({
      "turn/steer": () => ({ turn: { id: "native-A" } }),
    });
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );
    try {
      const { turnId } = await session.startTurn("first", { clientMessageId: "client-initial" });
      await appServer.waitForTurnStart();
      appServer.startsTurn({ threadId: "thread-1", turnId: "native-A" });
      await expect(
        session.steerActiveTurn("follow up", {
          expectedTurnId: turnId,
          clientMessageId: "client-steer",
        }),
      ).resolves.toEqual({ status: "accepted" });

      const firstEcho = waitForNextTimelineItem(session, "user_message");
      emitCodexUserMessage(appServer, { id: "codex-msg-1", text: "first", turnId: "native-A" });
      await expect(firstEcho).resolves.toMatchObject({
        item: { messageId: "codex-msg-1", clientMessageId: "client-initial" },
      });

      const steerEcho = waitForNextTimelineItem(session, "user_message");
      emitCodexUserMessage(appServer, { id: "codex-msg-2", text: "follow up", turnId: "native-A" });
      await expect(steerEcho).resolves.toMatchObject({
        item: { messageId: "codex-msg-2", clientMessageId: "client-steer" },
      });
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("correlates an untagged steer echo that arrives before turn/steer resolves", async () => {
    const steerAck = deferred<{ turn: { id: string } }>();
    const appServer = createFakeCodexAppServer({
      "turn/steer": () => steerAck.promise,
    });
    const { session, paseoTurnId } = await startPublicSteeringSession(appServer);
    try {
      const steer = session.steerActiveTurn!("early echo", {
        expectedTurnId: paseoTurnId,
        clientMessageId: "client-steer-early",
      });
      await appServer.waitForRequest("turn/steer");

      const earlyEcho = waitForNextTimelineItem(session, "user_message");
      emitCodexUserMessage(appServer, {
        id: "codex-msg-early",
        text: "early echo",
        turnId: "native-A",
      });
      await expect(earlyEcho).resolves.toMatchObject({
        item: {
          type: "user_message",
          messageId: "codex-msg-early",
          clientMessageId: "client-steer-early",
          text: "early echo",
        },
      });

      steerAck.resolve({ turn: { id: "native-A" } });
      await expect(steer).resolves.toEqual({ status: "accepted" });
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("drops pending steer correlation on rejection and turn completion", async () => {
    let steerAttempts = 0;
    const appServer = createFakeCodexAppServer({
      "turn/steer": () => {
        steerAttempts += 1;
        if (steerAttempts === 1) {
          return {
            __jsonRpcError: { code: -32600, message: "no active turn to steer" },
          };
        }
        return { turn: { id: "native-A" } };
      },
    });
    const { session, paseoTurnId } = await startPublicSteeringSession(appServer);
    try {
      await expect(
        session.steerActiveTurn!("same text", {
          expectedTurnId: paseoTurnId,
          clientMessageId: "client-rejected",
        }),
      ).resolves.toEqual({ status: "unavailable" });

      await expect(
        session.steerActiveTurn!("same text", {
          expectedTurnId: paseoTurnId,
          clientMessageId: "client-accepted",
        }),
      ).resolves.toEqual({ status: "accepted" });

      // The rejected steer must not claim this echo before completion clears pending entries.
      const acceptedEcho = waitForNextTimelineItem(session, "user_message");
      emitCodexUserMessage(appServer, {
        id: "codex-msg-accepted",
        text: "same text",
        turnId: "native-A",
      });
      await expect(acceptedEcho).resolves.toMatchObject({
        item: { type: "user_message", clientMessageId: "client-accepted" },
      });

      // Accepted steer that never echoes before the turn completes must not leak into the next turn.
      await expect(
        session.steerActiveTurn!("same text", {
          expectedTurnId: paseoTurnId,
          clientMessageId: "client-unconsumed",
        }),
      ).resolves.toEqual({ status: "accepted" });

      appServer.completeTurn();
      await new Promise<void>((resolve) => setImmediate(resolve));

      await session.startTurn("same text");
      await appServer.waitForTurnStart();
      appServer.startsTurn({ threadId: "thread-1", turnId: "native-B" });

      const nextTurnEcho = waitForNextTimelineItem(session, "user_message");
      emitCodexUserMessage(appServer, {
        id: "codex-msg-next",
        text: "same text",
        turnId: "native-B",
      });
      const event = await nextTurnEcho;
      expect(event.item).toMatchObject({
        type: "user_message",
        messageId: "codex-msg-next",
        text: "same text",
      });
      expect(
        event.item.type === "user_message" ? event.item.clientMessageId : undefined,
      ).toBeUndefined();
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });
});

async function startCompactionTurnTest(): Promise<{
  appServer: FakeCodexAppServer;
  session: AgentSession;
  events: AgentStreamEvent[];
  terminalEvent: Promise<TurnTerminalEvent>;
}> {
  const appServer = createFakeCodexAppServer();
  const session = new CodexAppServerAgentSession(
    createConfig({ cwd: "/workspace/project" }),
    null,
    createTestLogger(),
    async () => appServer.child,
  );
  const events: AgentStreamEvent[] = [];
  const terminalEvent = new Promise<TurnTerminalEvent>((resolve) => {
    session.subscribe((event) => {
      const isCompaction = event.type === "timeline" && event.item.type === "compaction";
      const isTerminal =
        event.type === "turn_completed" ||
        event.type === "turn_failed" ||
        event.type === "turn_canceled";
      if (isCompaction || isTerminal) {
        events.push(event);
      }
      if (isTerminal) {
        resolve(event);
      }
    });
  });

  await session.startTurn("exercise compaction lifecycle");
  appServer.startsTurn({ threadId: "thread-1", turnId: "codex-turn-1" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  return { appServer, session, events, terminalEvent };
}

async function startStatusNoticeTurnTest(): Promise<{
  appServer: FakeCodexAppServer;
  session: AgentSession;
  events: AgentStreamEvent[];
  terminalEvent: Promise<TurnTerminalEvent>;
}> {
  const appServer = createFakeCodexAppServer();
  const session = new CodexAppServerAgentSession(
    createConfig({ cwd: "/workspace/project" }),
    null,
    createTestLogger(),
    async () => appServer.child,
  );
  const events: AgentStreamEvent[] = [];
  const terminalEvent = new Promise<TurnTerminalEvent>((resolve) => {
    session.subscribe((event) => {
      const isStatusNotice =
        event.type === "timeline" &&
        (event.item.type === "notification" ||
          (event.item.type === "tool_call" && event.item.name === "codex_retry"));
      const isTerminal =
        event.type === "turn_completed" ||
        event.type === "turn_failed" ||
        event.type === "turn_canceled";
      if (isStatusNotice || isTerminal) {
        events.push(event);
      }
      if (isTerminal) {
        resolve(event);
      }
    });
  });

  await session.startTurn("exercise status notices");
  appServer.startsTurn({ threadId: "thread-1", turnId: "codex-turn-1" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  return { appServer, session, events, terminalEvent };
}

function describeStatusNotice(event: AgentStreamEvent): string {
  if (event.type !== "timeline") {
    return event.type;
  }
  if (event.item.type === "notification") {
    return `${event.item.level}: ${event.item.message}`;
  }
  if (event.item.type === "tool_call" && event.item.detail.type === "plain_text") {
    return `${event.item.status}: ${event.item.detail.label}`;
  }
  return event.item.type;
}

function archivedThreadHandle() {
  return {
    sessionId: "archived-thread-id",
    metadata: {
      cwd: "/tmp/codex-question-test",
      modeId: "auto",
      model: "gpt-5.4",
    },
  };
}

function archivedThreadErrorMessage(threadId: string): string {
  return (
    `session ${threadId} is archived. ` +
    `Run \`codex unarchive ${threadId}\` to unarchive it first.`
  );
}

function codexUserItem(id: string, text: string) {
  return { type: "userMessage", id, content: [{ type: "text", text }] };
}

function codexAgentItem(text: string) {
  return { type: "agentMessage", id: `agent-${text}`, text };
}

// An AgentManager over a real Codex provider whose every spawn gets a fresh fake
// app-server serving `threads` from thread/read.
function createReopenableCodexAgent(
  threads: Record<string, unknown[]>,
  registry?: AgentStorage,
  history?: ReturnType<typeof fakeCodexThreadHistory>,
) {
  const appServers: FakeCodexAppServer[] = [];
  const provider = new CodexAppServerAgentClient(createTestLogger(), undefined, {
    appServerProcess: createFakeCodexAppServerProcess(() => {
      const appServer = createFakeCodexAppServer({
        "thread/read": (params) => {
          const { threadId } = params as { threadId: string };
          return { thread: { id: threadId, turns: threads[threadId] ?? [] } };
        },
        ...history,
      });
      appServers.push(appServer);
      return appServer.child;
    }),
  });
  const internals = castInternals<{
    goalsEnabledPromise: Promise<boolean> | null;
    autoReviewEnabledPromise: Promise<boolean> | null;
  }>(provider);
  internals.goalsEnabledPromise = Promise.resolve(false);
  internals.autoReviewEnabledPromise = Promise.resolve(false);

  // The fake app-server stands in for the Codex CLI, which test machines may not have.
  const client: AgentClient = {
    provider: "codex",
    capabilities: provider.capabilities,
    isAvailable: async () => true,
    fetchCatalog: async () => ({ models: [], modes: [] }),
    createSession: async () => {
      throw new Error("Unexpected create");
    },
    resumeSession: (...args) => provider.resumeSession(...args),
  };
  const manager = new AgentManager({
    clients: { codex: client },
    registry,
    logger: createTestLogger(),
  });
  const agentId = "00000000-0000-4000-8000-000000000001";
  const handle = { provider: "codex", sessionId: "saved-thread" };
  const config = createConfig({ cwd: process.cwd() });

  async function open(): Promise<void> {
    await manager.resumeAgentFromPersistence(handle, config, agentId);
  }

  return {
    manager,
    agentId,
    handle,
    config,
    appServers,
    latestAppServer: () => appServers[appServers.length - 1],
    threadMethods: (index: number) =>
      appServers[index]
        .requests()
        .map((request) => request.method)
        .filter((method) => typeof method === "string" && method.startsWith("thread/")),
    // Cold-loads the agent, closes its runtime, and reopens it while Paseo keeps its timeline.
    async loadCloseAndReopen(): Promise<AgentTimelineItem[]> {
      await open();
      const projected = await readAllAgentTimelineItems(manager, agentId);
      await manager.closeAgent(agentId);
      await open();
      return projected;
    },
    async close(): Promise<void> {
      await manager.closeAgent(agentId);
      for (const appServer of appServers) appServer.assertNoErrors();
    },
  };
}

function asInternals(session: CodexTestSession): CodexSessionTestAccess {
  return castInternals<CodexSessionTestAccess>(session);
}

function markdownImageSource(markdown: string): string {
  const match = markdown.trim().match(/^!\[[^\]]*]\((.*)\)$/);
  if (!match) {
    throw new Error(`Expected markdown image, got: ${markdown}`);
  }
  const source = match[1].replace(/\\\)/g, ")");
  return source.startsWith("file://") ? fileURLToPath(source) : source;
}

function latestBackgroundWork(events: AgentStreamEvent[]) {
  return events.findLast((event) => event.type === "background_work");
}

function hasBackgroundListRequest(appServer: FakeCodexAppServer, threadId: string) {
  return appServer
    .requests()
    .some(
      (request) =>
        request.method === "thread/backgroundTerminals/list" &&
        (request.params as { threadId: string }).threadId === threadId,
    );
}

function emitCodexUserMessage(
  appServer: FakeCodexAppServer,
  input: { id: string; text: string; threadId?: string; turnId?: string },
): void {
  appServer.child.stdout.write(
    `${JSON.stringify({
      method: "item/started",
      params: {
        threadId: input.threadId ?? "thread-1",
        ...(input.turnId ? { turnId: input.turnId } : {}),
        item: {
          type: "userMessage",
          id: input.id,
          content: [{ type: "text", text: input.text }],
        },
      },
    })}\n`,
  );
}

type CapturedFakeCodexRecord = Record<string, unknown>;

async function runCustomCodexProviderTurn(
  providerId: string,
  baseUrl: string,
): Promise<CapturedFakeCodexRecord[]> {
  const tempDir = await mkdtemp(path.join(tmpdir(), "codex-custom-provider-"));
  const fakeAppServerPath = path.join(tempDir, "fake-codex-app-server.cjs");
  const capturedRequestsPath = path.join(tempDir, "requests.jsonl");
  writeFileSync(
    fakeAppServerPath,
    `
const fs = require("node:fs");

const capturePath = process.env.PASEO_FAKE_CODEX_CAPTURE;
if (process.argv.includes("--version")) {
  console.log("codex-cli 0.128.0");
  process.exit(0);
}
let buffer = "";

fs.appendFileSync(capturePath, JSON.stringify({
  kind: "env",
  OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
  OPENAI_API_KEY: process.env.OPENAI_API_KEY,
}) + "\\n");

function record(method, params) {
  fs.appendFileSync(capturePath, JSON.stringify({ kind: "request", method, params }) + "\\n");
}

function resultFor(method) {
  if (method === "initialize") return {};
  if (method === "collaborationMode/list") return { data: [] };
  if (method === "skills/list") return { data: [] };
  if (method === "config/read") return { config: {} };
  if (method === "getUserSavedConfig") return { config: {} };
  if (method === "model/list") return { data: [{ id: "custom-model", isDefault: true }] };
  if (method === "thread/start") return { thread: { id: "thread-1" } };
  if (method === "turn/start") return {};
  return {};
}

process.stdin.on("data", (chunk) => {
  buffer += chunk.toString();
  for (;;) {
    const newlineIndex = buffer.indexOf("\\n");
    if (newlineIndex === -1) break;
    const line = buffer.slice(0, newlineIndex).trim();
    buffer = buffer.slice(newlineIndex + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    record(message.method, message.params);
    process.stdout.write(JSON.stringify({ id: message.id, result: resultFor(message.method) }) + "\\n");
  }
});
`,
  );

  const registry = buildProviderRegistry(createTestLogger(), {
    providerOverrides: {
      [providerId]: {
        extends: "codex",
        label: "Custom Codex",
        command: [process.execPath, fakeAppServerPath],
        env: {
          OPENAI_API_KEY: "sk-custom",
          OPENAI_BASE_URL: baseUrl,
          PASEO_FAKE_CODEX_CAPTURE: capturedRequestsPath,
        },
      },
    },
  });
  const session = await registry[providerId].createClient(createTestLogger()).createSession({
    provider: providerId,
    cwd: "/workspace/project",
    modeId: "auto",
    model: "custom-model",
  });

  try {
    await session.startTurn("use the custom endpoint");
    return readFileSync(capturedRequestsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as CapturedFakeCodexRecord);
  } finally {
    await session.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function withCustomCodexProviderHome<T>(
  run: (input: {
    session: AgentSession;
    readCaptured: () => CapturedFakeCodexRecord[];
  }) => Promise<T>,
  providerPrompts: Record<string, string> = {},
): Promise<T> {
  const tempDir = await mkdtemp(path.join(tmpdir(), "codex-provider-home-"));
  const daemonCodexHome = path.join(tempDir, "daemon-codex-home");
  const providerCodexHome = path.join(tempDir, "provider-codex-home");
  const fakeAppServerPath = path.join(tempDir, "fake-codex-app-server.cjs");
  const capturedRequestsPath = path.join(tempDir, "requests.jsonl");
  mkdirSync(path.join(daemonCodexHome, "prompts"), { recursive: true });
  mkdirSync(path.join(providerCodexHome, "prompts"), { recursive: true });
  writeFileSync(
    path.join(daemonCodexHome, "prompts", "probe-default.md"),
    "---\ndescription: Daemon home prompt\n---\nfrom the daemon home\n",
  );
  writeFileSync(
    path.join(providerCodexHome, "prompts", "probe-profile.md"),
    "---\ndescription: Provider home prompt\n---\nfrom the provider home\n",
  );
  for (const [name, content] of Object.entries(providerPrompts)) {
    writeFileSync(path.join(providerCodexHome, "prompts", `${name}.md`), content);
  }
  writeFileSync(
    fakeAppServerPath,
    `
const fs = require("node:fs");

const capturePath = process.env.PASEO_FAKE_CODEX_CAPTURE;
if (process.argv.includes("--version")) {
  console.log("codex-cli 0.128.0");
  process.exit(0);
}
let buffer = "";

fs.appendFileSync(capturePath, JSON.stringify({ kind: "env", CODEX_HOME: process.env.CODEX_HOME }) + "\\n");

function resultFor(method) {
  if (method === "collaborationMode/list") return { data: [] };
  if (method === "skills/list") return { data: [] };
  if (method === "model/list") return { data: [{ id: "profile-model", isDefault: true }] };
  if (method === "thread/start") return { thread: { id: "thread-1" } };
  return {};
}

process.stdin.on("data", (chunk) => {
  buffer += chunk.toString();
  for (;;) {
    const newlineIndex = buffer.indexOf("\\n");
    if (newlineIndex === -1) break;
    const line = buffer.slice(0, newlineIndex).trim();
    buffer = buffer.slice(newlineIndex + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    fs.appendFileSync(capturePath, JSON.stringify({ kind: "request", method: message.method, params: message.params }) + "\\n");
    process.stdout.write(JSON.stringify({ id: message.id, result: resultFor(message.method) }) + "\\n");
  }
});
`,
  );

  vi.stubEnv("CODEX_HOME", daemonCodexHome);
  const registry = buildProviderRegistry(createTestLogger(), {
    providerOverrides: {
      "profile-codex": {
        extends: "codex",
        label: "Profile Codex",
        command: [process.execPath, fakeAppServerPath],
        env: {
          CODEX_HOME: providerCodexHome,
          PASEO_FAKE_CODEX_CAPTURE: capturedRequestsPath,
        },
      },
    },
  });
  const session = await registry["profile-codex"].createClient(createTestLogger()).createSession({
    provider: "profile-codex",
    cwd: tempDir,
    modeId: "auto",
  });

  try {
    expect(session.usageSession?.()).toMatchObject({
      provider: "codex",
      env: { CODEX_HOME: providerCodexHome },
    });
    expect(session.usageSession?.()?.sessionKey).toBe(session.usageSession?.()?.sessionKey);
    return await run({
      session,
      readCaptured: () =>
        readFileSync(capturedRequestsPath, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as CapturedFakeCodexRecord),
    });
  } finally {
    await session.close();
    expect(session.usageSession?.()).toBeNull();
    vi.unstubAllEnvs();
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function listPromptCommandsFromCustomCodexHome(): Promise<string[]> {
  return withCustomCodexProviderHome(async ({ session }) => {
    const commands = await session.listCommands!();
    return commands.map((command) => command.name).filter((name) => name.startsWith("prompts:"));
  });
}

async function runPromptFromCustomCodexHome(
  prompt: string,
  providerPrompts: Record<string, string> = {},
): Promise<CapturedFakeCodexRecord[]> {
  return withCustomCodexProviderHome(async ({ session, readCaptured }) => {
    await session.startTurn(prompt);
    return readCaptured();
  }, providerPrompts);
}

async function expandCustomPrompt(template: string, args: string): Promise<string> {
  const records = await runPromptFromCustomCodexHome(`/prompts:template ${args}`, { template });
  const turnStart = records.find((record) => record.method === "turn/start");
  const params = turnStart?.params as { input: Array<{ text: string }> };
  return params.input[0].text;
}

function capturedThreadStartConfig(records: CapturedFakeCodexRecord[]): unknown {
  const threadStart = records.find((record) => record.method === "thread/start");
  const params = threadStart?.params as Record<string, unknown> | undefined;
  return params?.config;
}

async function listCommandsFromFakeCodex(
  skills: unknown[],
  filesystemSkills: Array<{ name: string; description: string }> = [],
): Promise<AgentSlashCommand[]> {
  const tempDir = await mkdtemp(path.join(tmpdir(), "codex-command-list-"));
  const projectCwd = path.join(tempDir, "project");
  const fakeCodexPath = path.join(tempDir, "fake-codex.cjs");
  mkdirSync(projectCwd, { recursive: true });
  for (const skill of filesystemSkills) {
    const skillDir = path.join(projectCwd, ".codex", "skills", skill.name);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      path.join(skillDir, "SKILL.md"),
      `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n`,
    );
  }
  writeFileSync(
    fakeCodexPath,
    `
if (process.argv.includes("--version")) {
  console.log("codex-cli 0.120.0");
  process.exit(0);
}
let buffer = "";

function resultFor(method, params) {
  if (method === "initialize") return {};
  if (method === "collaborationMode/list") return { data: [] };
  if (method === "model/list") return { data: [] };
  if (method === "skills/list") {
    const cwds = params && params.cwds;
    const projectCwd = ${JSON.stringify(projectCwd)};
    if (!Array.isArray(cwds) || cwds.length !== 1 || cwds[0] !== projectCwd) {
      return { data: [] };
    }
    return {
      data: [
        {
          cwd: projectCwd,
          skills: ${JSON.stringify(skills)},
          errors: [],
        },
      ],
    };
  }
  throw new Error("Unexpected Codex request: " + method);
}

process.stdin.on("data", (chunk) => {
  buffer += chunk.toString();
  for (;;) {
    const newlineIndex = buffer.indexOf("\\n");
    if (newlineIndex === -1) break;
    const line = buffer.slice(0, newlineIndex).trim();
    buffer = buffer.slice(newlineIndex + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (typeof message.id !== "number") continue;
    try {
      process.stdout.write(JSON.stringify({ id: message.id, result: resultFor(message.method, message.params) }) + "\\n");
    } catch (error) {
      process.stdout.write(JSON.stringify({ id: message.id, error: { message: error.message } }) + "\\n");
    }
  }
});
`,
  );

  const client = new CodexAppServerAgentClient(createTestLogger(), {
    command: { mode: "replace", argv: [process.execPath, fakeCodexPath] },
  });
  const session = await client.createSession(createConfig({ cwd: projectCwd }));
  try {
    return await session.listCommands();
  } finally {
    await session.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
}

describe("Codex app-server provider", () => {
  test.each([
    { persistSession: false, goalsEnabled: false },
    { persistSession: true, goalsEnabled: true },
  ])(
    "exposes goals only for saved Codex sessions ($persistSession)",
    async ({ persistSession, goalsEnabled }) => {
      const appServer = createFakeCodexAppServer({
        "skills/list": () => ({ data: [] }),
      });
      const launches: string[][] = [];
      const client = new CodexAppServerAgentClient(
        createTestLogger(),
        {
          command: {
            mode: "replace",
            argv: [process.execPath, "-e", 'console.log("codex-cli 0.171.0")', "--"],
          },
        },
        {
          appServerProcess: {
            resolvePrefix: async () => ({ command: "codex", args: [] }),
            spawn: ({ args }) => {
              launches.push(args);
              return appServer.child;
            },
          },
        },
      );
      const session = await client.createSession(createConfig(), undefined, { persistSession });
      try {
        const commands = await session.listCommands();
        expect({
          launch: launches,
          listed: commands.some((command) => command.name === "goal"),
          handled: session.tryHandleOutOfBand("/goal review the changes") !== null,
        }).toEqual({
          launch: [goalsEnabled ? ["app-server", "--enable", "goals"] : ["app-server"]],
          listed: goalsEnabled,
          handled: goalsEnabled,
        });
      } finally {
        await session.close();
      }
    },
  );

  test.each([
    ["0.114.0", "auto"],
    ["0.128.0", "auto-review"],
  ])("reads the wrapped Codex version %s to select the default mode", async (version, mode) => {
    const client = new CodexAppServerAgentClient(createTestLogger(), {
      command: {
        mode: "replace",
        argv: [
          process.execPath,
          "-e",
          "if (process.argv[1] === '--version') console.log(process.env.WRAPPED_CODEX_VERSION)",
          "--",
        ],
      },
      env: { WRAPPED_CODEX_VERSION: "codex-cli " + version },
    });
    await expect(client.resolveDefaultModeId({ config: createConfig({}) })).resolves.toBe(mode);
  });

  test("reads the wrapped Codex version without the environment the instance unsets", async () => {
    vi.stubEnv("AMBIENT_CODEX_VERSION", "codex-cli 0.114.0");
    try {
      const client = new CodexAppServerAgentClient(createTestLogger(), {
        command: {
          mode: "replace",
          argv: [
            process.execPath,
            "-e",
            "if (process.argv[1] === '--version') console.log(process.env.AMBIENT_CODEX_VERSION ?? 'codex-cli 0.128.0')",
            "--",
          ],
        },
        unsetEnv: ["AMBIENT_CODEX_VERSION"],
      });
      await expect(client.resolveDefaultModeId({ config: createConfig({}) })).resolves.toBe(
        "auto-review",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test("getAvailableModes includes auto-review when the Codex version supports it", async () => {
    const session = createSession({}, { autoReviewEnabled: true });

    await expect(session.getAvailableModes()).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "auto-review",
          label: "Auto-review",
        }),
      ]),
    );
  });

  test("getAvailableModes excludes auto-review when the Codex version is too old", async () => {
    const session = createSession({}, { autoReviewEnabled: false });

    await expect(session.getAvailableModes()).resolves.not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "auto-review" })]),
    );
  });

  test("setMode auto-review sends approvalsReviewer to thread/start", async () => {
    const requests: Array<{ method: string; params: unknown }> = [];
    const session = createSession(
      { modeId: "auto", thinkingOptionId: "medium" },
      { autoReviewEnabled: true },
    );
    session.currentThreadId = null;
    session.activeForegroundTurnId = null;
    session.client = {
      request: vi.fn(async (method: string, params: unknown) => {
        requests.push({ method, params });
        if (method === "thread/start") {
          return { thread: { id: "auto-review-thread" } };
        }
        if (method === "turn/start") {
          return {};
        }
        throw new Error(`Unexpected request: ${method}`);
      }),
    };

    await session.setMode("auto-review");
    await session.startTurn("trigger thread creation");

    const startCall = requests.find((req) => req.method === "thread/start");
    expect(startCall?.params).toMatchObject({
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
      approvalsReviewer: "auto_review",
    });
  });

  test("Default Permissions pins the user as approvals reviewer on thread/start", async () => {
    const requests: Array<{ method: string; params: unknown }> = [];
    const session = createSession(
      { modeId: "auto", thinkingOptionId: "medium" },
      { autoReviewEnabled: true },
    );
    session.currentThreadId = null;
    session.activeForegroundTurnId = null;
    session.client = {
      request: vi.fn(async (method: string, params: unknown) => {
        requests.push({ method, params });
        if (method === "thread/start") {
          return { thread: { id: "default-mode-thread" } };
        }
        if (method === "turn/start") {
          return {};
        }
        throw new Error(`Unexpected request: ${method}`);
      }),
    };

    await session.startTurn("trigger thread creation");

    const startCall = requests.find((req) => req.method === "thread/start");
    expect(startCall?.params).toMatchObject({
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
      approvalsReviewer: "user",
    });
  });

  test("switching from auto-review back to Default returns approvals to the user", async () => {
    const session = createSession({ modeId: "auto-review" }, { autoReviewEnabled: true });
    const request = vi.fn(async (method: string) => {
      if (method === "thread/loaded/list") {
        return { data: ["test-thread"] };
      }
      if (method === "turn/start") {
        return {};
      }
      throw new Error(`Unexpected request: ${method}`);
    });
    session.activeForegroundTurnId = null;
    session.client = createStub<CodexClientLike>({ request });

    await session.setMode("auto");
    await session.startTurn("needs approval");

    const turnStartCall = request.mock.calls.find(([method]) => method === "turn/start");
    expect(turnStartCall?.[1]).toEqual(
      expect.objectContaining({
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
      }),
    );
  });

  test("Read-only pins the user as approvals reviewer on thread/start", async () => {
    const requests: Array<{ method: string; params: unknown }> = [];
    const session = createSession(
      { modeId: "read-only", thinkingOptionId: "medium" },
      { autoReviewEnabled: true },
    );
    session.currentThreadId = null;
    session.activeForegroundTurnId = null;
    session.client = {
      request: vi.fn(async (method: string, params: unknown) => {
        requests.push({ method, params });
        if (method === "thread/start") {
          return { thread: { id: "read-only-thread" } };
        }
        if (method === "turn/start") {
          return {};
        }
        throw new Error(`Unexpected request: ${method}`);
      }),
    };

    await session.startTurn("trigger thread creation");

    const startCall = requests.find((req) => req.method === "thread/start");
    expect(startCall?.params).toMatchObject({
      approvalPolicy: "on-request",
      sandbox: "read-only",
      approvalsReviewer: "user",
    });
  });

  test("setMode and setThinkingOption return a next-turn notice while a turn is active", async () => {
    const session = createSession({ modeId: "auto", thinkingOptionId: "medium" });

    await expect(session.setMode("full-access")).resolves.toEqual({
      type: "warning",
      message: "Permission mode applies next turn",
    });
    await expect(session.setThinkingOption?.("high")).resolves.toEqual({
      type: "warning",
      message: "Thinking level applies next turn",
    });

    session.activeForegroundTurnId = null;

    await expect(session.setMode("auto")).resolves.toBeUndefined();
    await expect(session.setThinkingOption?.("low")).resolves.toBeUndefined();
  });

  test.each(["auto_review", "guardian_subagent"])(
    "parses %s thread/start response as auto-review mode",
    async (approvalsReviewer) => {
      const session = createSession(
        { modeId: "auto", thinkingOptionId: "medium" },
        { autoReviewEnabled: true },
      );
      session.currentThreadId = null;
      session.activeForegroundTurnId = null;
      session.client = {
        request: vi.fn(async (method: string) => {
          if (method === "thread/start") {
            return {
              thread: { id: "auto-review-thread" },
              approvalPolicy: "on-request",
              sandbox: { type: "workspaceWrite", networkAccess: false },
              approvalsReviewer,
            };
          }
          if (method === "turn/start") {
            return {};
          }
          throw new Error(`Unexpected request: ${method}`);
        }),
      };

      await session.startTurn("trigger thread creation");

      await expect(session.getCurrentMode()).resolves.toBe("auto-review");
    },
  );

  test("turn/start forwards approvalsReviewer while in auto-review mode", async () => {
    const session = createSession({ modeId: "auto-review" }, { autoReviewEnabled: true });
    const request = vi.fn(async (method: string) => {
      if (method === "thread/loaded/list") {
        return { data: ["test-thread"] };
      }
      if (method === "turn/start") {
        return {};
      }
      throw new Error(`Unexpected request: ${method}`);
    });
    session.activeForegroundTurnId = null;
    session.client = createStub<CodexClientLike>({ request });

    await session.startTurn("needs approval");

    const turnStartCall = request.mock.calls.find(([method]) => method === "turn/start");
    expect(turnStartCall?.[1]).toEqual(
      expect.objectContaining({
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
      }),
    );
  });

  test("omitted mode preserves Codex resolved approval and sandbox config", async () => {
    const session = createSession({ modeId: undefined });
    const request = vi.fn(async (method: string) => {
      if (method === "thread/loaded/list") return { data: ["test-thread"] };
      if (method === "turn/start") return {};
      throw new Error(`Unexpected request: ${method}`);
    });
    session.activeForegroundTurnId = null;
    session.client = createStub<CodexClientLike>({ request });

    await session.startTurn("inherit config");

    const turnStart = request.mock.calls.find(([method]) => method === "turn/start")?.[1];
    expect(turnStart).not.toHaveProperty("approvalPolicy");
    expect(turnStart).not.toHaveProperty("sandboxPolicy");
    expect(turnStart).not.toHaveProperty("approvalsReviewer");
  });

  test("carries the complete native workspace-write policy including writable roots", async () => {
    const session = createSession({
      modeId: undefined,
      providerOptions: {
        sandbox_mode: "workspace-write",
        sandbox_workspace_write: {
          writable_roots: ["/var/cache/npm", "/tmp/build-cache"],
          network_access: true,
          exclude_slash_tmp: true,
          exclude_tmpdir_env_var: true,
        },
      },
    });
    const request = vi.fn(async (method: string) => {
      if (method === "thread/loaded/list") return { data: ["test-thread"] };
      if (method === "turn/start") return {};
      throw new Error(`Unexpected request: ${method}`);
    });
    session.activeForegroundTurnId = null;
    session.client = createStub<CodexClientLike>({ request });

    await session.startTurn("use writable roots");

    const turnStart = request.mock.calls.find(([method]) => method === "turn/start")?.[1];
    expect(turnStart).toMatchObject({
      sandboxPolicy: {
        type: "workspaceWrite",
        writableRoots: ["/var/cache/npm", "/tmp/build-cache"],
        networkAccess: true,
        excludeSlashTmp: true,
        excludeTmpdirEnvVar: true,
      },
      config: {
        sandbox_mode: "workspace-write",
        sandbox_workspace_write: {
          writable_roots: ["/var/cache/npm", "/tmp/build-cache"],
        },
      },
    });
  });

  test("preserves cwd-resolved Codex writable roots under an explicit workflow mode", async () => {
    const appServer = createFakeCodexAppServer({
      "config/read": () => ({
        config: {
          sandbox_workspace_write: {
            writable_roots: ["/var/cache/npm"],
            network_access: true,
            exclude_slash_tmp: true,
            exclude_tmpdir_env_var: true,
          },
        },
      }),
    });
    const session = new CodexAppServerAgentSession(
      createConfig({ modeId: "auto" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    try {
      await session.connect();
      await session.startTurn("keep native roots");

      await expect(appServer.waitForTurnStart()).resolves.toMatchObject({
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots: ["/var/cache/npm"],
          networkAccess: true,
          excludeSlashTmp: true,
          excludeTmpdirEnvVar: true,
        },
      });
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("reopening drops disabled plugin instructions and starts with fresh collaboration settings", async () => {
    const modes = {
      data: [
        {
          name: "Code",
          mode: "default",
          model: null,
          reasoning_effort: null,
        },
      ],
    };
    const firstServer = createFakeCodexAppServer({ "collaborationMode/list": () => modes });
    const first = await createProviderWithFakeAppServer(firstServer).createSession(
      createConfig({ pluginAppendSystemPrompt: ["Plugin instructions"] }),
    );
    await first.startTurn("first");
    const firstTurn = await firstServer.waitForTurnStart();
    expect(
      firstServer.requests().find((request) => request.method === "thread/start")?.params,
    ).toMatchObject({ developerInstructions: "Plugin instructions" });
    expect(firstTurn).toMatchObject({
      collaborationMode: {
        settings: { developer_instructions: null },
      },
    });
    const started = waitForNextEvent(first, "thread_started");
    firstServer.startsTurn({ threadId: "thread-1" });
    await started;
    const handle = first.describePersistence()!;
    expect(handle.metadata).not.toHaveProperty("pluginAppendSystemPrompt");
    await first.close();

    const secondServer = createFakeCodexAppServer({ "collaborationMode/list": () => modes });
    const resumed = await createProviderWithFakeAppServer(secondServer).resumeSession(handle, {
      pluginAppendSystemPrompt: undefined,
    });
    try {
      const resume = secondServer.requests().find((request) => request.method === "thread/resume");
      expect(resume?.params).not.toHaveProperty("developerInstructions");
      await resumed.startTurn("after disable");
      const secondTurn = await secondServer.waitForTurnStart();
      expect(secondTurn).not.toHaveProperty("developerInstructions");
      expect(secondTurn).toMatchObject({
        collaborationMode: { settings: { developer_instructions: null } },
      });
      firstServer.assertNoErrors();
      secondServer.assertNoErrors();
    } finally {
      await resumed.close();
    }
  });

  test.each(["thread/start", "thread/resume"] as const)(
    "%s appends plugin instructions to the developer instructions configured in Codex",
    async (method) => {
      const appServer = createFakeCodexAppServer({
        "config/read": () => ({ config: { developer_instructions: "Configured role" } }),
      });
      const provider = createProviderWithFakeAppServer(appServer);
      const config = { pluginAppendSystemPrompt: ["Plugin instructions"] };
      const session =
        method === "thread/start"
          ? await provider.createSession(createConfig(config))
          : await provider.resumeSession({ sessionId: "saved-thread" }, config);
      try {
        await session.startTurn("hello");
        await appServer.waitForTurnStart();
        expect(
          appServer.requests().find((request) => request.method === method)?.params,
        ).toMatchObject({ developerInstructions: "Configured role\n\nPlugin instructions" });
        appServer.assertNoErrors();
      } finally {
        await session.close();
      }
    },
  );

  test("reopen injects current instructions once, including an explicit empty snapshot", async () => {
    const handlers = {
      initialize: () => ({ userAgent: "codex/0.165.0" }),
      "thread/inject_items": () => ({}),
    };
    const firstServer = createFakeCodexAppServer(handlers);
    const first = await createProviderWithFakeAppServer(firstServer).createSession(
      createConfig({ pluginAppendSystemPrompt: ["Old plugin"] }),
    );
    await first.startTurn("first");
    const started = waitForNextEvent(first, "thread_started");
    firstServer.startsTurn({ threadId: "thread-1" });
    await started;
    expect(
      firstServer.requests().filter((request) => request.method === "thread/inject_items"),
    ).toEqual([]);
    const original = first.describePersistence()!;
    expect(original.metadata).toHaveProperty("paseoInstructionReceipt");
    await first.close();

    const changedServer = createFakeCodexAppServer(handlers);
    const changed = await createProviderWithFakeAppServer(changedServer).resumeSession(original, {
      pluginAppendSystemPrompt: ["New plugin"],
    });
    const injected = changedServer
      .requests()
      .filter((request) => request.method === "thread/inject_items");
    expect(injected).toHaveLength(1);
    expect(JSON.stringify(injected[0]?.params)).toContain("New plugin");
    const changedHandle = changed.describePersistence()!;
    expect(changedHandle.metadata?.paseoInstructionReceipt).not.toEqual(
      original.metadata?.paseoInstructionReceipt,
    );
    await changed.close();

    const sameServer = createFakeCodexAppServer(handlers);
    const same = await createProviderWithFakeAppServer(sameServer).resumeSession(changedHandle, {
      pluginAppendSystemPrompt: ["New plugin"],
    });
    expect(
      sameServer.requests().filter((request) => request.method === "thread/inject_items"),
    ).toEqual([]);
    await same.close();

    const emptyServer = createFakeCodexAppServer(handlers);
    const empty = await createProviderWithFakeAppServer(emptyServer).resumeSession(changedHandle, {
      pluginAppendSystemPrompt: undefined,
    });
    const removal = emptyServer
      .requests()
      .filter((request) => request.method === "thread/inject_items");
    expect(removal).toHaveLength(1);
    expect(JSON.stringify(removal[0]?.params)).toContain('\\"instructions\\":\\"\\"');
    await empty.close();
  });

  test("a host opting into the default system prompt injects it on the next resume", async () => {
    let server = createFakeCodexAppServer();
    const client = asInstalledClient(createProviderWithFakeAppServer(() => server));
    const manager = new AgentManager({ clients: { codex: client }, logger: createTestLogger() });
    const agent = await manager.createAgent(createConfig({ cwd: process.cwd() }), undefined, {
      workspaceId: undefined,
    });
    const reload = async () => {
      server = createFakeCodexAppServer();
      await manager.reloadAgentSession(agent.id);
      return server.requests().filter((request) => request.method === "thread/inject_items");
    };

    const run = manager.runAgent(agent.id, "first");
    await server.waitForTurnStart();
    server.startsTurn({ threadId: "thread-1" });
    server.completeTurn();
    await run;

    manager.setDefaultSystemPromptEnabled(true);
    const injected = await reload();

    expect(injected).toHaveLength(1);
    expect(JSON.stringify(injected[0]?.params)).toContain(
      buildDefaultPaseoSystemPrompt({ orchestration: false, browser: false }),
    );
    expect(await reload()).toEqual([]);
    await manager.closeAgent(agent.id);
  });

  test("requires a compatible Codex version before creating a thread with plugin instructions", async () => {
    const appServer = createFakeCodexAppServer({
      initialize: () => ({ userAgent: "codex/0.120.0" }),
    });
    await expect(
      createProviderWithFakeAppServer(appServer).createSession(
        createConfig({ pluginAppendSystemPrompt: ["Plugin instructions"] }),
      ),
    ).rejects.toThrow("Update Codex to 0.121.0 or newer");
  });

  test("retries an instruction snapshot when injection fails", async () => {
    const snapshot = new CodexInstructionSnapshot("current", undefined);
    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error("connection lost"))
      .mockResolvedValue({});
    await expect(snapshot.apply("thread-1", request, true)).rejects.toThrow("connection lost");
    expect(snapshot.describe("thread-1")).toBeUndefined();
    await snapshot.apply("thread-1", request, true);
    expect(snapshot.describe("thread-1")).toEqual({
      threadId: "thread-1",
      digest: expect.any(String),
    });
    await snapshot.apply("thread-1", request, true);
    expect(request).toHaveBeenCalledTimes(2);
  });

  test("keeps built-in Plan instructions while sending plugin instructions to the thread", async () => {
    const appServer = createFakeCodexAppServer({
      "collaborationMode/list": () => ({
        data: [
          { name: "Plan", mode: "plan", model: null, reasoning_effort: "medium" },
          { name: "Default", mode: "default", model: null, reasoning_effort: null },
        ],
      }),
    });
    const session = await createProviderWithFakeAppServer(appServer).createSession(
      createConfig({
        pluginAppendSystemPrompt: ["Plugin instructions"],
        providerOptions: { plan_mode: true },
      }),
    );
    try {
      await session.startTurn("make a plan");
      const start = appServer.requests().find((request) => request.method === "thread/start");
      expect(start?.params).toMatchObject({ developerInstructions: "Plugin instructions" });
      expect(await appServer.waitForTurnStart()).toMatchObject({
        collaborationMode: { mode: "plan", settings: { developer_instructions: null } },
      });
      expect(
        appServer.requests().find((request) => request.method === "turn/start")?.params,
      ).not.toHaveProperty("developerInstructions");
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test.each([
    { instructions: undefined, expected: undefined },
    { instructions: ["Current plugin"], expected: "Current plugin" },
  ])(
    "rebuilds restored instructions with an unavailable collaboration catalog: $expected",
    async ({ instructions, expected }) => {
      const appServer = createFakeCodexAppServer({
        "collaborationMode/list": () => ({ data: [] }),
        "thread/resume": () => ({
          thread: { id: "saved-thread" },
          collaborationMode: {
            mode: "default",
            settings: {
              model: "gpt-5.4",
              reasoning_effort: "medium",
              developer_instructions: "Old plugin",
            },
          },
        }),
      });
      const session = await createProviderWithFakeAppServer(appServer).resumeSession(
        { sessionId: "saved-thread" },
        { pluginAppendSystemPrompt: instructions },
      );
      try {
        const resume = appServer.requests().find((request) => request.method === "thread/resume");
        if (expected) expect(resume?.params).toMatchObject({ developerInstructions: expected });
        else expect(resume?.params).not.toHaveProperty("developerInstructions");
        await session.startTurn("after reopen");
        const turn = await appServer.waitForTurnStart();
        expect(turn).toMatchObject({
          collaborationMode: {
            mode: "default",
            settings: { model: "gpt-5.4", developer_instructions: null },
          },
        });
        appServer.assertNoErrors();
      } finally {
        await session.close();
      }
    },
  );

  test("keeps the default effort when a session without one is resumed after a restart", async () => {
    const beforeRestart = createFakeCodexAppServer();
    const firstSession = await createProviderWithFakeAppServer(beforeRestart).createSession(
      createConfig({ thinkingOptionId: undefined }),
    );
    const firstTurn = await firstSession.startTurn("first turn");
    await expect(beforeRestart.waitForTurnStart()).resolves.toMatchObject({ effort: "medium" });
    const saved = waitForNextEvent(firstSession, "thread_started");
    beforeRestart.startsTurn({ threadId: "thread-1" });
    await saved;
    const handle = firstSession.describePersistence()!;
    await firstSession.close();

    const afterRestart = createFakeCodexAppServer();
    // The daemon resumes with the stored agent config, which never recorded an effort.
    const resumed = await createProviderWithFakeAppServer(afterRestart).resumeSession(handle, {
      model: "gpt-5.4",
      thinkingOptionId: undefined,
    });

    try {
      await expect(resumed.getRuntimeInfo()).resolves.toMatchObject({
        thinkingOptionId: "medium",
      });
      const resumedTurn = await resumed.startTurn("turn after restart");
      expect(resumedTurn.turnId).not.toBe(firstTurn.turnId);
      await expect(afterRestart.waitForTurnStart()).resolves.toMatchObject({ effort: "medium" });
      beforeRestart.assertNoErrors();
      afterRestart.assertNoErrors();
    } finally {
      await resumed.close();
    }
  });

  test.each([undefined, "configured-model"])(
    "import resolves model %s before the first collaboration turn",
    async (configuredModel) => {
      const appServer = createFakeCodexAppServer({
        "config/read": () => ({
          config: { model: configuredModel, model_reasoning_effort: "low" },
        }),
        "collaborationMode/list": () => ({
          data: [{ name: "Code", mode: "default", model: null, reasoning_effort: null }],
        }),
      });
      const provider = createProviderWithFakeAppServer(appServer);
      const config = createConfig({ model: undefined, thinkingOptionId: undefined });
      const imported = await provider.importSession(
        { providerHandleId: "native-thread", cwd: config.cwd! },
        { config, storedConfig: config },
      );

      try {
        await imported.session.startTurn("first follow-up after import");
        await expect(appServer.waitForTurnStart()).resolves.toMatchObject({
          threadId: "native-thread",
          model: configuredModel ?? "gpt-5.4",
          effort: "low",
          collaborationMode: {
            mode: "default",
            settings: { model: configuredModel ?? "gpt-5.4", reasoning_effort: "low" },
          },
        });
        appServer.assertNoErrors();
      } finally {
        await imported.session.close();
      }
    },
  );

  test.each([
    { name: "Compare two projects", expectedTitle: "Compare two projects" },
    { name: "  升级多智能体协作配置  ", expectedTitle: "升级多智能体协作配置" },
    { name: null, expectedTitle: undefined },
    { name: "   ", expectedTitle: undefined },
  ])("imports the native Codex thread name: $name", async ({ name, expectedTitle }) => {
    const appServer = createFakeCodexAppServer({
      "thread/resume": () => ({
        thread: { id: "native-thread", name },
        model: "gpt-5.4",
        reasoningEffort: "medium",
      }),
    });
    const provider = createProviderWithFakeAppServer(appServer);
    const config = createConfig({ model: undefined, thinkingOptionId: undefined });
    const imported = await provider.importSession(
      { providerHandleId: "native-thread", cwd: config.cwd! },
      { config, storedConfig: config },
    );

    try {
      expect(imported.config.title).toBe(expectedTitle);
      appServer.assertNoErrors();
    } finally {
      await imported.session.close();
    }
  });

  test("provider persistence leaves options owned by the stored agent config", async () => {
    const appServer = createFakeCodexAppServer();
    const provider = createProviderWithFakeAppServer(appServer);
    const session = await provider.createSession(
      createConfig({ providerOptions: { sandbox_mode: "read-only", approval_policy: "never" } }),
    );
    try {
      await session.startTurn("persist the configured session");
      await appServer.waitForTurnStart();
      const saved = waitForNextEvent(session, "thread_started");
      appServer.startsTurn({ threadId: "thread-1" });
      await saved;
      const handle = session.describePersistence()!;
      expect(handle.metadata).not.toHaveProperty("providerOptions");
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("reports a new thread only after Codex announces its first turn", async () => {
    const appServer = createFakeCodexAppServer();
    const session = await createProviderWithFakeAppServer(appServer).createSession(createConfig());
    try {
      // Codex has started the thread but writes its rollout at the first turn, so another
      // app-server could not resume it yet.
      await expect(session.getRuntimeInfo()).resolves.toMatchObject({ sessionId: null });
      expect(session.describePersistence()).toBeNull();
      expect(
        appServer.requests().filter((request) => request.method === "thread/start"),
      ).toHaveLength(1);

      await session.startTurn("first prompt");
      await appServer.waitForTurnStart();
      expect(session.describePersistence()).toBeNull();

      const saved = waitForNextEvent(session, "thread_started");
      appServer.startsTurn({ threadId: "thread-1" });
      await expect(saved).resolves.toMatchObject({
        type: "thread_started",
        provider: "codex",
        sessionId: "thread-1",
      });
      expect(session.describePersistence()).toMatchObject({
        sessionId: "thread-1",
        nativeHandle: "thread-1",
      });
      await expect(session.getRuntimeInfo()).resolves.toMatchObject({ sessionId: "thread-1" });
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("reports a resumed thread before its next turn", async () => {
    const appServer = createFakeCodexAppServer();
    const session = await createProviderWithFakeAppServer(appServer).resumeSession(
      { provider: "codex", sessionId: "saved-thread" },
      createConfig(),
    );
    try {
      expect(session.describePersistence()).toMatchObject({ sessionId: "saved-thread" });
      await expect(session.getRuntimeInfo()).resolves.toMatchObject({ sessionId: "saved-thread" });
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("skips reading history for a new thread until Codex announces its first turn", async () => {
    let persisted = false;
    const appServer = createFakeCodexAppServer({
      "thread/read": (params) => {
        const { includeTurns } = params as { includeTurns?: boolean };
        if (!includeTurns) {
          return { thread: { id: "thread-1", historyMode: "paginated" } };
        }
        return {
          __jsonRpcError: {
            code: -32601,
            message: "list_turns is not supported yet",
          },
        };
      },
      "thread/items/list": () => {
        if (!persisted) {
          return {
            __jsonRpcError: {
              code: -32601,
              message: "thread/items/list is not supported yet",
            },
          };
        }
        return {
          data: [
            {
              turnId: "turn-1",
              item: {
                type: "agentMessage",
                id: "msg-1",
                text: "First reply.",
                timestamp: "2026-05-01T10:00:00.000Z",
              },
            },
          ],
          nextCursor: null,
        };
      },
    });
    const session = await createProviderWithFakeAppServer(appServer).createSession(createConfig());
    try {
      // Materialize the in-memory thread before any turn has been saved, matching what
      // refreshAgentFromPersistence -> reopenAgentSession + reconcileProviderHistory does.
      await expect(session.getRuntimeInfo()).resolves.toMatchObject({ sessionId: null });
      expect(session.describePersistence()).toBeNull();

      await expect(Array.fromAsync(session.streamHistory())).resolves.toEqual([]);
      expect(
        appServer
          .requests()
          .filter(
            (request) => request.method === "thread/read" || request.method === "thread/items/list",
          ),
      ).toHaveLength(0);

      await session.startTurn("first prompt");
      await appServer.waitForTurnStart();
      const saved = waitForNextEvent(session, "thread_started");
      persisted = true;
      appServer.startsTurn({ threadId: "thread-1" });
      await saved;

      await expect(Array.fromAsync(session.streamHistory())).resolves.toEqual([
        {
          type: "timeline",
          provider: "codex",
          timestamp: "2026-05-01T10:00:00.000Z",
          item: {
            type: "assistant_message",
            text: "First reply.",
            messageId: "msg-1",
          },
        },
      ]);
      expect(
        appServer.requests().filter((request) => request.method === "thread/items/list"),
      ).toHaveLength(1);
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("injects MCP servers as per-server dotted overrides so alias -c mcp_servers.* entries survive", async () => {
    const appServer = createFakeCodexAppServer();
    const session = await createProviderWithFakeAppServer(appServer).createSession(
      createConfig({
        mcpServers: {
          paseo: {
            type: "http",
            url: "http://127.0.0.1:6767/_internal/mcp/agents?callerAgentId=agent-1",
          },
          "plugin-tool": { type: "stdio", command: "node", args: ["server.js"] },
        },
      }),
    );
    try {
      await session.startTurn("hello");
      const threadStart = appServer.requests().find((req) => req.method === "thread/start");
      const startConfig = (threadStart?.params as { config?: Record<string, unknown> } | undefined)
        ?.config;
      expect(startConfig).toEqual({
        "mcp_servers.paseo": {
          url: "http://127.0.0.1:6767/_internal/mcp/agents?callerAgentId=agent-1",
        },
        "mcp_servers.plugin-tool": {
          command: "node",
          args: ["server.js"],
        },
      });
      expect(startConfig).not.toHaveProperty("mcp_servers");
      appServer.completeTurn();
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("omits mcp_servers from thread/start config when mcpServers is empty", async () => {
    const appServer = createFakeCodexAppServer();
    const session = await createProviderWithFakeAppServer(appServer).createSession(
      createConfig({ mcpServers: {} }),
    );
    try {
      await session.startTurn("hello");
      const threadStart = appServer.requests().find((req) => req.method === "thread/start");
      expect(
        (threadStart?.params as { config?: Record<string, unknown> } | undefined)?.config,
      ).toBeUndefined();
      appServer.completeTurn();
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("falls back to whole-table mcp_servers when an injected server name contains a dot", async () => {
    const appServer = createFakeCodexAppServer();
    const session = await createProviderWithFakeAppServer(appServer).createSession(
      createConfig({
        mcpServers: {
          paseo: {
            type: "http",
            url: "http://127.0.0.1:6767/_internal/mcp/agents?callerAgentId=agent-1",
          },
          "my.dotted": { type: "http", url: "http://127.0.0.1:8080/mcp" },
        },
      }),
    );
    try {
      await session.startTurn("hello");
      const threadStart = appServer.requests().find((req) => req.method === "thread/start");
      const startConfig = (threadStart?.params as { config?: Record<string, unknown> } | undefined)
        ?.config;
      expect(startConfig).toEqual({
        mcp_servers: {
          paseo: {
            url: "http://127.0.0.1:6767/_internal/mcp/agents?callerAgentId=agent-1",
          },
          "my.dotted": {
            url: "http://127.0.0.1:8080/mcp",
          },
        },
      });
      expect(Object.keys(startConfig ?? {})).toEqual(["mcp_servers"]);
      appServer.completeTurn();
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("preapproves the paseo speak tool in voice mode without restricting the server", async () => {
    const appServer = createFakeCodexAppServer();
    const session = await createProviderWithFakeAppServer(appServer).createSession(
      createConfig({
        modeId: "auto",
        mcpServers: {
          paseo: {
            type: "http",
            url: "http://127.0.0.1:6767/_internal/mcp/agents?callerAgentId=agent-1",
          },
        },
        toolPolicy: buildVoiceModeToolPolicy(undefined),
      }),
    );
    try {
      await session.startTurn("say hello");
      const threadStart = appServer.requests().find((req) => req.method === "thread/start");
      const startConfig = (threadStart?.params as { config?: Record<string, unknown> } | undefined)
        ?.config;
      expect(startConfig).toEqual({
        "mcp_servers.paseo": {
          url: "http://127.0.0.1:6767/_internal/mcp/agents?callerAgentId=agent-1",
          tools: { speak: { approval_mode: "approve" } },
        },
      });
      expect(startConfig).not.toHaveProperty("mcp_servers");
      expect(startConfig?.["mcp_servers.paseo"]).not.toHaveProperty("enabled_tools");
      expect(startConfig?.["mcp_servers.paseo"]).not.toHaveProperty("default_tools_approval_mode");
      appServer.completeTurn();
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("preapproves granted tools without narrowing the injected Codex MCP server", async () => {
    const session = createSession({
      modeId: undefined,
      providerOptions: { sandbox_mode: "read-only" },
      mcpServers: {
        hub: { type: "http", url: "http://127.0.0.1/hub" },
      },
      toolPolicy: {
        preapproved: [{ kind: "mcp", server: "hub", tool: "finish_execution" }],
      },
    });
    const request = vi.fn(async (method: string) => {
      if (method === "thread/loaded/list") return { data: ["test-thread"] };
      if (method === "turn/start") return {};
      throw new Error(`Unexpected request: ${method}`);
    });
    session.activeForegroundTurnId = null;
    session.client = createStub<CodexClientLike>({ request });

    await session.startTurn("finish");

    const turnStart = request.mock.calls.find(([method]) => method === "turn/start")?.[1] as {
      sandboxPolicy?: unknown;
      config?: Record<string, unknown>;
    };
    expect(turnStart).toMatchObject({
      sandboxPolicy: { type: "readOnly" },
      config: {
        sandbox_mode: "read-only",
        "mcp_servers.hub": {
          url: "http://127.0.0.1/hub",
          tools: { finish_execution: { approval_mode: "approve" } },
        },
      },
    });
    expect(turnStart.config?.["mcp_servers.hub"]).not.toHaveProperty("enabled_tools");
    expect(turnStart.config).not.toHaveProperty("mcp_servers");
    expect(
      (turnStart.config?.["mcp_servers.hub"] as { tools?: Record<string, unknown> } | undefined)
        ?.tools,
    ).not.toHaveProperty("reply");
  });

  test("passes ephemeral: true to thread/start when constructed as ephemeral", async () => {
    const requests: Array<{ method: string; params: unknown }> = [];
    const fakeClient: CodexClientLike = {
      async request(method: string, params?: unknown) {
        requests.push({ method, params });
        if (method === "thread/start") {
          return { thread: { id: "ephemeral-thread" } };
        }
        return null;
      },
    };

    const session = new CodexAppServerAgentSession(
      createConfig({ thinkingOptionId: "medium" }),
      null,
      createTestLogger(),
      () => {
        throw new Error("Test session cannot spawn Codex app-server");
      },
      {},
      true,
    );
    castInternals<{ client: CodexClientLike }>(session).client = fakeClient;

    await castInternals<{ ensureThread: () => Promise<void> }>(session).ensureThread();

    const startCall = requests.find((req) => req.method === "thread/start");
    expect(startCall).toBeDefined();
    expect(startCall?.params).toMatchObject({ ephemeral: true });
  });

  test("omits ephemeral from thread/start by default", async () => {
    const requests: Array<{ method: string; params: unknown }> = [];
    const fakeClient: CodexClientLike = {
      async request(method: string, params?: unknown) {
        requests.push({ method, params });
        if (method === "thread/start") {
          return { thread: { id: "persistent-thread" } };
        }
        return null;
      },
    };

    const session = new CodexAppServerAgentSession(
      createConfig({ thinkingOptionId: "medium" }),
      null,
      createTestLogger(),
      () => {
        throw new Error("Test session cannot spawn Codex app-server");
      },
    );
    castInternals<{ client: CodexClientLike }>(session).client = fakeClient;

    await castInternals<{ ensureThread: () => Promise<void> }>(session).ensureThread();

    const startCall = requests.find((req) => req.method === "thread/start");
    expect(startCall).toBeDefined();
    expect((startCall!.params as Record<string, unknown>).ephemeral).toBeUndefined();
  });

  test("disposes an unresponsive app-server child with SIGKILL", async () => {
    vi.useFakeTimers();
    const child = new EventEmitter() as ChildProcessWithoutNullStreams;
    child.stdin = new PassThrough() as ChildProcessWithoutNullStreams["stdin"];
    child.stdout = new PassThrough() as ChildProcessWithoutNullStreams["stdout"];
    child.stderr = new PassThrough() as ChildProcessWithoutNullStreams["stderr"];
    child.exitCode = null;
    child.signalCode = null;
    child.kill = vi.fn((signal) => {
      if (signal === "SIGKILL") {
        child.signalCode = "SIGKILL";
        child.emit("exit", null, "SIGKILL");
      }
      return true;
    }) as ChildProcessWithoutNullStreams["kill"];
    const client = new CodexAppServerClient(child, createTestLogger());

    try {
      const disposePromise = client.dispose();
      expect(child.kill).toHaveBeenCalledWith("SIGTERM");

      await vi.advanceTimersByTimeAsync(2_000);
      expect(child.kill).toHaveBeenCalledWith("SIGKILL");

      await vi.advanceTimersByTimeAsync(1_000);
      await expect(disposePromise).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("round-trips server-initiated command approvals through the real app-server transport", async () => {
    const appServer = createFakeCodexAppServer({
      initialize: () => ({}),
      "collaborationMode/list": () => ({ data: [] }),
      "skills/list": () => ({ data: [] }),
    });
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    await session.connect();
    appServer.assertNoErrors();

    const permissionRequested = waitForNextPermission(session);
    appServer.requestCommandApproval({
      itemId: "exec-approval-1",
      threadId: "thread-1",
      turnId: "turn-1",
      command: "git restore README.md",
      cwd: "/workspace/project",
      reason: "requires escalated permissions",
    });

    const permissionEvent = await permissionRequested;
    expect(permissionEvent.request).toMatchObject({
      id: "permission-exec-approval-1",
      provider: "codex",
      name: "CodexBash",
      kind: "tool",
      title: "Run command: git restore README.md",
      description: "requires escalated permissions",
      input: {
        command: "git restore README.md",
        cwd: "/workspace/project",
      },
      metadata: {
        itemId: "exec-approval-1",
        threadId: "thread-1",
        turnId: "turn-1",
      },
    });

    await session.respondToPermission(permissionEvent.request.id, { behavior: "allow" });

    await expect(appServer.waitForCommandApprovalDecision("exec-approval-1")).resolves.toEqual({
      decision: "accept",
    });
    appServer.assertNoErrors();
    await session.close();
  });

  test("answers each concurrent command approval callback that shares one item", async () => {
    const appServer = createFakeCodexAppServer({
      initialize: () => ({}),
      "collaborationMode/list": () => ({ data: [] }),
      "skills/list": () => ({ data: [] }),
    });
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );
    const requested: AgentPermissionRequest[] = [];
    session.subscribe((event) => {
      if (event.type === "permission_requested") requested.push(event.request);
    });

    try {
      await session.connect();

      const firstPermission = waitForNextPermission(session);
      appServer.requestCommandApproval({
        itemId: "shared-item",
        approvalId: "callback-a",
        threadId: "thread-1",
        turnId: "turn-1",
        command: "git add a.txt",
        cwd: "/workspace/project",
        reason: "subcommand a",
      });
      await firstPermission;
      const secondPermission = waitForNextPermission(session);
      appServer.requestCommandApproval({
        itemId: "shared-item",
        approvalId: "callback-b",
        threadId: "thread-1",
        turnId: "turn-1",
        command: "git add b.txt",
        cwd: "/workspace/project",
        reason: "subcommand b",
      });
      await secondPermission;

      expect(requested.map((request) => request.input?.command)).toEqual([
        "git add a.txt",
        "git add b.txt",
      ]);
      expect(new Set(requested.map((request) => request.id)).size).toBe(2);
      expect(session.getPendingPermissions()).toHaveLength(2);

      await session.respondToPermission(requested[0]!.id, { behavior: "allow" });
      await session.respondToPermission(requested[1]!.id, {
        behavior: "deny",
        message: "not b",
      });

      await expect(appServer.waitForCommandApprovalDecision("callback-a")).resolves.toEqual({
        decision: "accept",
      });
      await expect(appServer.waitForCommandApprovalDecision("callback-b")).resolves.toEqual({
        decision: "decline",
      });
      expect(session.getPendingPermissions()).toHaveLength(0);
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("shows a successful shell command that produces no output", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    try {
      await session.connect();
      const nextTimelineItem = waitForNextTimelineItem(session);

      appServer.completesSilentCommand({
        threadId: "thread-1",
        callId: "silent-merge",
        command: "gh pr merge 2030 --squash",
        cwd: "/workspace/project",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.says({ threadId: "thread-1", text: "Merged." });
      await new Promise<void>((resolve) => setImmediate(resolve));

      await expect(nextTimelineItem).resolves.toEqual({
        type: "timeline",
        provider: "codex",
        item: {
          type: "tool_call",
          callId: "silent-merge",
          name: "shell",
          status: "completed",
          error: null,
          detail: {
            type: "shell",
            command: "gh pr merge 2030 --squash",
            cwd: "/workspace/project",
            exitCode: 0,
          },
        },
      });
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("shows a silent shell command from legacy live notifications", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    try {
      await session.connect();
      const nextTimelineItem = waitForNextTimelineItem(session);

      appServer.completesSilentLegacyCommand({
        threadId: "thread-1",
        callId: "legacy-silent-merge",
        command: "gh pr merge 2030 --squash",
        cwd: "/workspace/project",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));

      await expect(nextTimelineItem).resolves.toEqual({
        type: "timeline",
        provider: "codex",
        item: {
          type: "tool_call",
          callId: "legacy-silent-merge",
          name: "shell",
          status: "completed",
          error: null,
          detail: {
            type: "shell",
            command: "gh pr merge 2030 --squash",
            cwd: "/workspace/project",
            exitCode: 0,
          },
        },
      });
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("shows the exact bytes Codex writes into an existing terminal", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    try {
      await session.connect();
      const nextTimelineItem = waitForNextTimelineItem(session);

      appServer.typesIntoTerminal({
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "interactive-shell",
        processId: "4242",
        text: "gh pr merge 2030 --squash\n",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));

      await expect(nextTimelineItem).resolves.toEqual({
        type: "timeline",
        provider: "codex",
        item: {
          type: "tool_call",
          callId: "terminal-session-4242-1",
          name: "terminal",
          status: "completed",
          error: null,
          detail: {
            type: "plain_text",
            text: "gh pr merge 2030 --squash\n",
            icon: "square_terminal",
          },
          metadata: {
            processId: "4242",
          },
        },
      });

      const relabeledTerminal = waitForTimelineToolCall(session, "terminal-session-4242-1");
      appServer.runsLegacyCommand({
        threadId: "thread-1",
        callId: "interactive-shell",
        command: "sleep 30",
        output: "Process running with session id 4242",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));

      await expect(relabeledTerminal).resolves.toEqual({
        type: "timeline",
        provider: "codex",
        item: {
          type: "tool_call",
          callId: "terminal-session-4242-1",
          name: "terminal",
          status: "completed",
          error: null,
          detail: {
            type: "plain_text",
            label: "sleep 30",
            text: "gh pr merge 2030 --squash\n",
            icon: "square_terminal",
          },
          metadata: {
            processId: "4242",
          },
        },
      });
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test.each(["python3 -i", "/usr/bin/zsh -lc 'python3 -i'"])(
    "labels a terminal write started as %s with the command that started the terminal",
    async (command) => {
      const appServer = createFakeCodexAppServer();
      const session = new CodexAppServerAgentSession(
        createConfig({ cwd: "/workspace/project" }),
        null,
        createTestLogger(),
        async () => appServer.child,
      );

      try {
        await session.connect();
        appServer.startsTerminalCommand({
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "interactive-shell",
          processId: "73",
          command,
        });
        await new Promise<void>((resolve) => setImmediate(resolve));

        const terminalWrite = waitForTimelineToolCall(session, "terminal-session-73-1");
        appServer.typesIntoTerminal({
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "interactive-shell",
          processId: "73",
          text: "print(1)\n",
        });
        await new Promise<void>((resolve) => setImmediate(resolve));

        await expect(terminalWrite).resolves.toMatchObject({
          item: {
            callId: "terminal-session-73-1",
            name: "terminal",
            detail: { type: "plain_text", label: "python3 -i", text: "print(1)\n" },
            metadata: { processId: "73" },
          },
        });
        appServer.assertNoErrors();
      } finally {
        await session.close();
      }
    },
  );

  test("keeps repeated writes to one terminal as separate timeline rows", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    try {
      await session.connect();

      const firstTimelineItem = waitForNextTimelineItem(session);
      appServer.typesIntoTerminal({
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "interactive-shell",
        processId: "4242",
        text: "git status\n",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));

      await firstTimelineItem;
      const secondTimelineItem = waitForNextTimelineItem(session);
      appServer.typesIntoTerminal({
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "interactive-shell",
        processId: "4242",
        text: "git push\n",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));

      const [first, second] = await Promise.all([firstTimelineItem, secondTimelineItem]);
      expect(first.item).toMatchObject({
        type: "tool_call",
        callId: "terminal-session-4242-1",
        detail: { type: "plain_text", text: "git status\n" },
      });
      expect(second.item).toMatchObject({
        type: "tool_call",
        callId: "terminal-session-4242-2",
        detail: { type: "plain_text", text: "git push\n" },
      });
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("surfaces an MCP elicitation and returns Codex's required approval action", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    await session.connect();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    const permissionRequested = waitForNextPermission(session);
    appServer.requestMcpElicitation({
      threadId: "thread-1",
      turnId: "turn-1",
      serverName: "browser",
      message: "Allow the browser to open this page?",
      requestedSchema: {
        type: "object",
        properties: {},
      },
    });

    const permission = await permissionRequested;
    expect(permission.request).toEqual({
      id: expect.any(String),
      provider: "codex",
      name: "CodexMcpElicitation",
      kind: "tool",
      title: "MCP approval: browser",
      description: "Allow the browser to open this page?",
      input: {
        mode: "openai/form",
        requestedSchema: {
          type: "object",
          properties: {},
        },
        url: null,
      },
      metadata: {
        threadId: "thread-1",
        turnId: "turn-1",
        serverName: "browser",
        elicitationId: null,
      },
    });
    await session.respondToPermission(permission.request.id, { behavior: "allow" });

    await expect(appServer.waitForMcpElicitationDecision()).resolves.toEqual({
      action: "accept",
      content: {},
      _meta: null,
    });
    appServer.resolvesMcpElicitation();

    await vi.waitFor(() => {
      expect(events).toContainEqual({
        type: "permission_resolved",
        provider: "codex",
        requestId: permission.request.id,
        resolution: { behavior: "allow" },
      });
    });
    expect(events).not.toContainEqual({
      type: "permission_resolved",
      provider: "codex",
      requestId: permission.request.id,
      resolution: { behavior: "deny", interrupt: true },
    });
    await session.close();
  });

  test("asks to run an MCP tool by its server and tool", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );
    await session.connect();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    const mcp = { server: "test_mcp", tool: "echo_ping" };

    try {
      const permissionRequested = waitForNextPermission(session);
      appServer.requestMcpElicitation({
        threadId: "thread-1",
        turnId: "turn-1",
        serverName: "test_mcp",
        message: 'Allow the test_mcp MCP server to run tool "echo_ping"?',
        requestedSchema: { type: "object", properties: {} },
        _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "echo_ping" },
      });
      const { request } = await permissionRequested;
      expect(request).toMatchObject({ name: "test_mcp.echo_ping", kind: "tool", mcp });

      await session.respondToPermission(request.id, { behavior: "deny" });

      expect(events).toContainEqual(
        expect.objectContaining({
          item: expect.objectContaining({ name: "test_mcp.echo_ping", mcp, status: "failed" }),
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("offers the persistence choices from a Codex MCP elicitation and returns the selected one", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    await session.connect();
    const permissionRequested = waitForNextPermission(session);
    appServer.requestMcpElicitation({
      threadId: "thread-1",
      turnId: "turn-1",
      serverName: "computer-use",
      message: "Allow Computer Use to use Safari?",
      requestedSchema: { type: "object", properties: {} },
      _meta: { connector_id: "computer-use", persist: ["session", "always", "forever"] },
    });

    const permission = await permissionRequested;
    expect(permission.request.actions).toEqual([
      { id: "deny", label: "Deny", behavior: "deny", variant: "danger", intent: "dismiss" },
      {
        id: "mcp_persist_session",
        label: "Allow for this session",
        behavior: "allow",
        variant: "secondary",
      },
      { id: "mcp_persist_always", label: "Always allow", behavior: "allow", variant: "secondary" },
      { id: "allow_once", label: "Allow once", behavior: "allow", variant: "primary" },
    ]);
    await session.respondToPermission(permission.request.id, {
      behavior: "allow",
      selectedActionId: "mcp_persist_always",
    });

    await expect(appServer.waitForMcpElicitationDecision()).resolves.toEqual({
      action: "accept",
      content: {},
      _meta: { persist: "always" },
    });
    appServer.resolvesMcpElicitation();
    appServer.assertNoErrors();
    await session.close();
  });

  test("offers a single persistence choice from a Codex MCP elicitation", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    await session.connect();
    const permissionRequested = waitForNextPermission(session);
    appServer.requestMcpElicitation({
      threadId: "thread-1",
      turnId: "turn-1",
      serverName: "computer-use",
      message: "Allow Computer Use to use Safari?",
      requestedSchema: { type: "object", properties: {} },
      _meta: { connector_id: "computer-use", persist: "session" },
    });

    const permission = await permissionRequested;
    expect(permission.request.actions).toEqual([
      { id: "deny", label: "Deny", behavior: "deny", variant: "danger", intent: "dismiss" },
      {
        id: "mcp_persist_session",
        label: "Allow for this session",
        behavior: "allow",
        variant: "secondary",
      },
      { id: "allow_once", label: "Allow once", behavior: "allow", variant: "primary" },
    ]);
    await session.respondToPermission(permission.request.id, {
      behavior: "allow",
      selectedActionId: "mcp_persist_session",
    });

    await expect(appServer.waitForMcpElicitationDecision()).resolves.toEqual({
      action: "accept",
      content: {},
      _meta: { persist: "session" },
    });
    appServer.resolvesMcpElicitation();
    appServer.assertNoErrors();
    await session.close();
  });

  test("replies without persistence when the user allows a Codex MCP elicitation once", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    await session.connect();
    const permissionRequested = waitForNextPermission(session);
    appServer.requestMcpElicitation({
      threadId: "thread-1",
      turnId: "turn-1",
      serverName: "computer-use",
      message: "Allow Computer Use to use Safari?",
      requestedSchema: { type: "object", properties: {} },
      _meta: { connector_id: "computer-use", persist: ["session", "always"] },
    });

    const permission = await permissionRequested;
    await session.respondToPermission(permission.request.id, {
      behavior: "allow",
      selectedActionId: "allow_once",
    });

    await expect(appServer.waitForMcpElicitationDecision()).resolves.toEqual({
      action: "accept",
      content: {},
      _meta: null,
    });
    appServer.resolvesMcpElicitation();
    appServer.assertNoErrors();
    await session.close();
  });

  test("initializes Codex app-server without making Paseo the request originator", async () => {
    let initializeParams: unknown;
    const appServer = createFakeCodexAppServer({
      initialize: (params) => {
        initializeParams = params;
        return {};
      },
      "collaborationMode/list": () => ({ data: [] }),
      "skills/list": () => ({ data: [] }),
    });
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    await session.connect();

    expect(initializeParams).toEqual({
      clientInfo: {
        name: "codex_app_server_daemon",
        title: "Codex App Server Daemon",
        version: "0.0.0",
      },
      capabilities: { experimentalApi: true, mcpServerOpenaiFormElicitation: true },
    });
    appServer.assertNoErrors();
    await session.close();
  });

  test("resumed session exposes usage before connecting and not after close", async () => {
    let spawns = 0;
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      { sessionId: "saved-thread" },
      createTestLogger(),
      async () => {
        spawns++;
        throw new Error("unexpected spawn");
      },
      { environment: { HOME: "/fixture/codex", CODEX_HOME: "/fixture/profile" } },
    );
    expect(session.usageSession()).toMatchObject({
      provider: "codex",
      env: { CODEX_HOME: "/fixture/profile" },
      launch: { command: "codex", args: [], env: { CODEX_HOME: "/fixture/profile" } },
      sessionKey: expect.any(String),
    });
    expect(spawns).toBe(0);
    await session.close();
    expect(session.usageSession()).toBeNull();
  });

  test("exposes replacement wrapper launch on usageSession", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
      {
        environment: { HOME: "/fixture/codex" },
        runtimeSettings: {
          command: { mode: "replace", argv: ["/opt/homebrew/bin/teamcodex", "run", "--"] },
        },
      },
    );

    expect(session.usageSession()).toMatchObject({
      provider: "codex",
      launch: {
        command: "/opt/homebrew/bin/teamcodex",
        args: ["run", "--"],
        env: { HOME: "/fixture/codex" },
      },
    });
    await session.close();
  });

  test("resumes a thread another connection loaded, once per connection", async () => {
    const threadRequests: string[] = [];
    const appServer = createFakeCodexAppServer({
      "thread/loaded/list": () => ({ data: ["thread-1"] }),
      "thread/resume": () => {
        threadRequests.push("thread/resume");
        return {};
      },
      "turn/start": () => {
        threadRequests.push("turn/start");
        return { turn: { id: `turn-${threadRequests.length}` } };
      },
    });
    const session = await createProviderWithFakeAppServer(appServer).resumeSession({
      ...archivedThreadHandle(),
      sessionId: "thread-1",
    });

    try {
      for (const prompt of ["first", "second"]) {
        await session.startTurn(prompt);
        const completed = waitForNextEvent(session, "turn_completed");
        appServer.completeTurn({ threadId: "thread-1" });
        await completed;
      }

      expect(threadRequests).toEqual(["thread/resume", "turn/start", "turn/start"]);
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test.each(["completion", "delta"])(
    "preserves a %s received during active thread read",
    async (notification) => {
      const threadId = "thread-active";
      const itemId = "message";
      const appServer = createFakeCodexAppServer({
        "thread/loaded/list": () => ({ data: [threadId] }),
        "thread/resume": () => ({ thread: { id: threadId, status: { type: "active" } } }),
        "thread/read": () => {
          if (notification === "completion") appServer.completeTurn({ threadId });
          else appServer.streamsText({ threadId, itemId, delta: "Hello" });
          return { thread: { id: threadId, turns: [{ id: "turn", status: "inProgress" }] } };
        },
      });
      const session = await createProviderWithFakeAppServer(appServer).resumeSession({
        ...archivedThreadHandle(),
        sessionId: threadId,
      });
      try {
        const events: AgentStreamEvent[] = [];
        session.subscribe((event) => events.push(event));
        if (notification === "completion") {
          expect(events.map((event) => event.type)).not.toContain("turn_started");
        } else {
          const done = waitForNextEvent(session, "turn_completed");
          appServer.says({ threadId, itemId, text: "Hello world", chunks: [] });
          appServer.completeTurn({ threadId });
          await done;
          expect(
            events
              .flatMap((event) =>
                event.type === "timeline" && event.item.type === "assistant_message"
                  ? [event.item.text]
                  : [],
              )
              .join(""),
          ).toBe("Hello world");
        }
      } finally {
        await session.close();
      }
    },
  );

  test("restores an in-progress turn when resuming an active thread and allows interrupting it", async () => {
    const readParams: unknown[] = [];
    const interruptParams: unknown[] = [];
    const events: string[] = [];
    const appServer = createFakeCodexAppServer({
      "thread/loaded/list": () => ({ data: ["thread-active"] }),
      "thread/resume": () => ({
        thread: {
          id: "thread-active",
          status: { type: "active", activeFlags: [] },
          turns: [],
        },
      }),
      "thread/read": (params) => {
        readParams.push(params);
        return {
          thread: {
            id: "thread-active",
            status: { type: "active", activeFlags: [] },
            turns: [{ id: "turn-active-1", status: "inProgress" }],
          },
        };
      },
      "turn/interrupt": (params) => {
        interruptParams.push(params);
        setTimeout(() => {
          appServer.completeTurn({ threadId: "thread-active", status: "interrupted" });
        }, 0);
        return {};
      },
    });
    const session = await createProviderWithFakeAppServer(appServer).resumeSession({
      ...archivedThreadHandle(),
      sessionId: "thread-active",
    });

    try {
      const unsubscribe = session.subscribe((event) => {
        events.push(event.type);
      });
      expect(events).toContain("turn_started");
      expect(readParams).toEqual([{ threadId: "thread-active", includeTurns: true }]);

      const canceled = waitForNextEvent(session, "turn_canceled");
      await session.interrupt();
      await canceled;
      unsubscribe();
      expect(interruptParams).toEqual([{ threadId: "thread-active", turnId: "turn-active-1" }]);
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("does not call thread/read when resuming an idle thread", async () => {
    const readParams: unknown[] = [];
    const events: string[] = [];
    const appServer = createFakeCodexAppServer({
      "thread/loaded/list": () => ({ data: ["thread-idle"] }),
      "thread/resume": () => ({
        thread: {
          id: "thread-idle",
          status: { type: "idle" },
          turns: [],
        },
      }),
      "thread/read": (params) => {
        readParams.push(params);
        return { thread: { id: "thread-idle", turns: [] } };
      },
    });
    const session = await createProviderWithFakeAppServer(appServer).resumeSession({
      ...archivedThreadHandle(),
      sessionId: "thread-idle",
    });

    try {
      const unsubscribe = session.subscribe((event) => {
        events.push(event.type);
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      unsubscribe();
      expect(readParams).toEqual([]);
      expect(events).not.toContain("turn_started");
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("loads archived Codex history without resuming the native thread", async () => {
    const threadRequests: string[] = [];
    const appServer = createFakeCodexAppServer({
      "thread/loaded/list": () => {
        threadRequests.push("thread/loaded/list");
        return { data: [] };
      },
      "thread/resume": () => {
        threadRequests.push("thread/resume");
        return Promise.reject(new Error(archivedThreadErrorMessage("archived-thread-id")));
      },
      "thread/read": () => {
        threadRequests.push("thread/read");
        return { thread: { turns: [] } };
      },
    });
    const provider = createProviderWithFakeAppServer(appServer);

    const session = await provider.resumeSession(archivedThreadHandle(), undefined, undefined, {
      purpose: "history",
    });

    expect(threadRequests).toEqual(["thread/read", "thread/read"]);
    await session.close();
    appServer.assertNoErrors();
  });

  test("lets idle cleanup release a session opened only to read its history", async () => {
    let spawns = 0;
    const appServer = createFakeCodexAppServer({
      "thread/resume": () =>
        Promise.reject(new Error(archivedThreadErrorMessage("archived-thread-id"))),
      "thread/read": () => ({ thread: { turns: [] } }),
    });
    const provider = new CodexAppServerAgentClient(createTestLogger(), undefined, {
      appServerProcess: createFakeCodexAppServerProcess(() => {
        spawns += 1;
        return appServer.child;
      }),
    });
    const internals = castInternals<{
      goalsEnabledPromise: Promise<boolean> | null;
      autoReviewEnabledPromise: Promise<boolean> | null;
    }>(provider);
    internals.goalsEnabledPromise = Promise.resolve(false);
    internals.autoReviewEnabledPromise = Promise.resolve(false);

    const session = await provider.resumeSession(archivedThreadHandle(), undefined, undefined, {
      purpose: "history",
    });

    expect(await session.canStopRuntime!()).toBe(true);
    expect(spawns).toBe(1);
    await session.close();
    appServer.assertNoErrors();
  });

  test.each(["interactive", "history"] as const)(
    "spawns a wrapped %s resume through the launch wrap",
    async (purpose) => {
      const spawned: Array<{ command: string; args: string[]; wrap?: readonly string[] }> = [];
      let resumes = 0;
      // History reads the archived thread; an interactive resume unarchives it and resumes again.
      const appServer = createFakeCodexAppServer({
        "thread/loaded/list": () => ({ data: [] }),
        "thread/resume": () =>
          resumes++ === 0
            ? Promise.reject(new Error(archivedThreadErrorMessage("archived-thread-id")))
            : { thread: { id: "archived-thread-id" } },
        "thread/unarchive": () => ({ thread: { id: "archived-thread-id" } }),
        "thread/read": () => ({ thread: { turns: [] } }),
      });
      const provider = new CodexAppServerAgentClient(createTestLogger(), undefined, {
        appServerProcess: {
          resolvePrefix: async () => ({
            command: "/opt/codex/bin/codex",
            args: ["--profile", "x"],
          }),
          spawn: ({ command, args, options }) => {
            spawned.push({ command, args, wrap: options.wrap });
            return appServer.child;
          },
        },
      });
      const internals = castInternals<{
        goalsEnabledPromise: Promise<boolean> | null;
        autoReviewEnabledPromise: Promise<boolean> | null;
      }>(provider);
      internals.goalsEnabledPromise = Promise.resolve(false);
      internals.autoReviewEnabledPromise = Promise.resolve(false);

      const session = await provider.resumeSession(
        archivedThreadHandle(),
        undefined,
        { wrap: ["/opt/sandbox/bin/run", "--profile", "a b"] },
        { purpose },
      );

      expect(spawned.length).toBeGreaterThan(0);
      for (const input of spawned) {
        expect(input).toEqual({
          command: "/opt/codex/bin/codex",
          args: ["--profile", "x", "app-server"],
          wrap: ["/opt/sandbox/bin/run", "--profile", "a b"],
        });
      }
      await session.close();
      appServer.assertNoErrors();
    },
  );

  test("emits usage_observed on account/rateLimits/updated", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );
    const observed: Extract<AgentStreamEvent, { type: "usage_observed" }>[] = [];
    session.subscribe((event) => {
      if (event.type === "usage_observed") observed.push(event);
    });

    await session.connect();
    appServer.child.stdout.write(
      `${JSON.stringify({
        method: "account/rateLimits/updated",
        params: {
          rateLimits: {
            limitId: "codex",
            limitName: null,
            planType: "pro",
            primary: { usedPercent: 31, windowDurationMins: 300, resetsAt: 1795725600 },
            secondary: { usedPercent: 64, windowDurationMins: 10080, resetsAt: 1795917600 },
            credits: { hasCredits: true, unlimited: false, balance: "19.5" },
          },
        },
      })}\n`,
    );

    await expect.poll(() => observed.length).toBe(1);
    expect(observed[0]).toEqual({
      type: "usage_observed",
      provider: "codex",
      sourceId: "codex",
      planLabel: "pro",
      windows: [
        {
          id: "five_hour",
          label: "5-hour",
          shortLabel: "5h",
          summary: true,
          usedPct: 31,
          remainingPct: 69,
          durationSeconds: 18_000,
          resetsAt: "2026-11-26T20:40:00.000Z",
          tone: "ok",
        },
        {
          id: "weekly",
          label: "Weekly",
          shortLabel: "wk",
          summary: true,
          usedPct: 64,
          remainingPct: 36,
          durationSeconds: 604_800,
          resetsAt: "2026-11-29T02:00:00.000Z",
          tone: "ok",
        },
      ],
      balances: [
        {
          id: "credits",
          label: "Credits",
          remaining: 19.5,
          unit: "credits",
          tone: "ok",
        },
      ],
    });
    appServer.assertNoErrors();
    await session.close();
  });

  test("unarchives Codex when an active Paseo agent resumes an archived thread", async () => {
    const threadRequests: string[] = [];
    let resumeAttempts = 0;
    const appServer = createFakeCodexAppServer({
      "thread/loaded/list": () => {
        threadRequests.push("thread/loaded/list");
        return { data: [] };
      },
      "thread/resume": () => {
        threadRequests.push("thread/resume");
        resumeAttempts += 1;
        if (resumeAttempts === 1) {
          return Promise.reject(new Error(archivedThreadErrorMessage("archived-thread-id")));
        }
        return { thread: { id: "archived-thread-id" } };
      },
      "thread/unarchive": () => {
        threadRequests.push("thread/unarchive");
        return { thread: { id: "archived-thread-id" } };
      },
      "thread/read": () => {
        threadRequests.push("thread/read");
        return { thread: { turns: [] } };
      },
    });
    const provider = createProviderWithFakeAppServer(appServer);

    const session = await provider.resumeSession(archivedThreadHandle());

    expect(threadRequests).toEqual([
      "thread/loaded/list",
      "thread/resume",
      "thread/unarchive",
      "thread/resume",
    ]);
    await session.close();
    appServer.assertNoErrors();
  });

  test("keys send history by the resumed writer, not the persisted thread id", async () => {
    let loaded = false;
    const first = createFakeCodexAppServer({
      "thread/loaded/list": () => ({ data: loaded ? ["saved-thread"] : [] }),
    });
    const second = createFakeCodexAppServer();
    let child = first.child;
    const session = new CodexAppServerAgentSession(
      createConfig(),
      { sessionId: "saved-thread" },
      createTestLogger(),
      async () => child,
    );
    try {
      const writer = await session.prepareHistoryForSend();
      expect(writer?.()).toBe(true);
      loaded = true;
      expect(await session.prepareHistoryForSend()).toBe(writer);
      loaded = false;
      const [a, b] = await Promise.all([
        session.prepareHistoryForSend(),
        session.prepareHistoryForSend(),
      ]);
      expect(a).toBe(b);
      expect(a?.()).toBe(true);
      expect(writer?.()).toBe(false);
      expect(first.requests().filter((r) => r.method === "thread/resume")).toHaveLength(2);
      first.disconnect();
      child = second.child;
      await expect.poll(() => a?.()).toBe(false);
      const replacement = await session.prepareHistoryForSend();
      expect(replacement).not.toBe(writer);
      expect(replacement?.()).toBe(true);
      expect(writer?.()).toBe(false);
      await expect(
        session.startTurn("stale", undefined, () => {
          if (!writer?.()) throw new Error("writer changed");
        }),
      ).rejects.toThrow("writer changed");
      expect(second.requests().some((r) => r.method === "turn/start")).toBe(false);
      for (const server of [first, second]) {
        expect(server.requests().filter((r) => r.method === "thread/items/list")).toHaveLength(0);
        server.assertNoErrors();
      }
    } finally {
      await session.close();
    }
  });

  test("resumes a Codex thread without asking for its turns", async () => {
    const appServer = createFakeCodexAppServer();
    const provider = createProviderWithFakeAppServer(appServer);

    const session = await provider.resumeSession({ sessionId: "saved-thread" });

    expect(
      appServer
        .requests()
        .filter((request) => request.method === "thread/resume")
        .map((request) => request.params),
    ).toEqual([expect.objectContaining({ threadId: "saved-thread", excludeTurns: true })]);
    await session.close();
    appServer.assertNoErrors();
  });

  test("passes a cwd override when loading a persisted Codex thread", async () => {
    const appServer = createFakeCodexAppServer();
    const provider = createProviderWithFakeAppServer(appServer);
    const cwd = "/workspace/new-directory";
    const session = await provider.resumeSession(
      { sessionId: "saved-thread", metadata: { cwd: "/workspace/old-directory" } },
      { cwd },
    );

    try {
      const resume = appServer.requests().find((request) => request.method === "thread/resume");
      expect(resume?.params).toMatchObject({ threadId: "saved-thread", cwd });
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("reopening a custom-provider agent resumes its thread on the selected model", async () => {
    const appServer = createFakeCodexAppServer({
      "thread/read": () => ({ thread: { id: "saved-thread", modelProvider: "local" } }),
    });
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project", model: "qwen4" }),
      { provider: "codex", sessionId: "saved-thread" },
      createTestLogger(),
      async () => appServer.child,
      {
        customCodexConfig: {
          model_provider: "local",
          model_providers: {
            local: {
              name: "Local",
              base_url: "http://127.0.0.1:8080/v1",
              requires_openai_auth: false,
              wire_api: "responses",
            },
          },
        },
      },
    );

    try {
      await session.connect();
      const resume = appServer.requests().find((request) => request.method === "thread/resume");
      expect(resume?.params).toMatchObject({
        threadId: "saved-thread",
        modelProvider: "local",
        model: "qwen4",
      });
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("reopening an agent whose timeline Paseo still holds does not read Codex history", async () => {
    const codex = createReopenableCodexAgent({
      "saved-thread": [
        { id: "turn-1", items: [codexUserItem("user-1", "Hello"), codexAgentItem("Hi there.")] },
      ],
    });
    try {
      const projected = await codex.loadCloseAndReopen();

      expect(projected).toEqual([
        expect.objectContaining({ type: "user_message", messageId: "user-1", text: "Hello" }),
        expect.objectContaining({ type: "assistant_message", text: "Hi there." }),
      ]);
      // Background terminal observation is independent of conversation history loading.
      const historyMethods = (index: number) =>
        codex
          .threadMethods(index)
          .filter(
            (method) =>
              method !== "thread/backgroundTerminals/list" && method !== "thread/inject_items",
          );
      expect(historyMethods(0)).toEqual([
        "thread/loaded/list",
        "thread/resume",
        "thread/read",
        "thread/read",
      ]);
      expect(historyMethods(1)).toEqual(["thread/loaded/list", "thread/resume"]);
      expect(await readAllAgentTimelineItems(codex.manager, codex.agentId)).toEqual(projected);
    } finally {
      await codex.close();
    }
  });

  test.each([
    ["active", false],
    ["unfinished item", false],
    ["unfinished previous reply", false],
    ["unfinished previous reply", true],
    ["wrong metadata thread", false],
    ["wrong page thread", false],
    ["active", true],
    ["unfinished item", true],
    ["wrong final page thread", true],
  ] as const)(
    "keeps a missing reply retryable when unverified (%s, empty last page: %s)",
    async (scenario, emptyLastPage) => {
      let state: "initial" | "pending" | "settled" = "initial";
      const codex = createReopenableCodexAgent({}, undefined, {
        "thread/read": () => ({
          thread: {
            id:
              state === "pending" && scenario === "wrong metadata thread"
                ? "other"
                : "saved-thread",
            historyMode: "paginated",
            status: { type: state === "pending" && scenario === "active" ? "active" : "idle" },
          },
        }),
        "thread/items/list": (params) => {
          const { cursor } = params as { cursor?: string };
          const b = { turnId: "b", completedAtMs: 1000 };
          const c = { turnId: "c", completedAtMs: 2000 };
          const prompt = { ...b, item: codexUserItem("b", "B?") };
          if (state === "initial") return { data: [prompt] };
          if (!cursor) {
            return {
              threadId:
                state === "pending" && scenario === "wrong page thread" ? "other" : "saved-thread",
              data: [
                prompt,
                {
                  ...b,
                  item: {
                    ...codexAgentItem("B."),
                    type: emptyLastPage ? "AgentMessage" : "agentMessage",
                  },
                  completedAtMs:
                    state === "pending" && scenario === "unfinished previous reply" ? null : 1000,
                },
              ],
              nextCursor: "c",
            };
          }
          if (cursor === "end") {
            return {
              threadId:
                state === "pending" && scenario === "wrong final page thread"
                  ? "other"
                  : "saved-thread",
              data: [],
            };
          }
          return {
            nextCursor: emptyLastPage ? "end" : null,
            data: [
              { ...c, item: codexUserItem("c", "C?") },
              {
                ...c,
                item: codexAgentItem("C."),
                completedAtMs: state === "pending" && scenario === "unfinished item" ? null : 2000,
              },
            ],
          };
        },
        "thread/turns/list": () => ({
          data: ["c", "b"].map((id) => ({ id, status: "completed" })),
        }),
      });
      const { manager, agentId } = codex;
      try {
        const initial = await codex.loadCloseAndReopen();
        state = "pending";
        const replay = manager.reconcileProviderHistory(agentId);
        if (scenario.startsWith("wrong")) await expect(replay).rejects.toThrow(/different thread/);
        else expect(await replay).toMatchObject({ kind: "diverged" });
        expect(await readAllAgentTimelineItems(manager, agentId)).toEqual(initial);
        const methods = () =>
          codex
            .latestAppServer()
            .requests()
            .map((request) => request.method);
        expect(methods()).not.toContain("turn/start");
        expect(methods()).not.toContain("thread/turns/list");
        state = "settled";
        expect(await manager.reconcileProviderHistory(agentId)).toMatchObject({ kind: "appended" });
        expect(methods().filter((method) => method === "thread/turns/list")).toHaveLength(1);
        expect(await manager.reconcileProviderHistory(agentId)).toMatchObject({
          kind: "unchanged",
        });
        expect(await readAllAgentTimelineItems(manager, agentId)).toMatchObject([
          { text: "B?" },
          { text: "B." },
          { text: "C?" },
          { text: "C." },
        ]);
      } finally {
        await codex.close();
      }
    },
  );

  test.each(["read failed", "repeated history cursor"])(
    "preserves the last item before propagating a pagination error (%s)",
    async (failure) => {
      const item = codexAgentItem("B.");
      const history = await readCodexThreadHistory(
        {
          request: async (method, params) => {
            if (method === "thread/read") return { thread: { historyMode: "paginated" } };
            if (!(params as { cursor?: string }).cursor) {
              return { data: [{ item, turnId: "b", completedAtMs: 1000 }], nextCursor: "next" };
            }
            if (failure === "read failed") throw new Error(failure);
            return { data: [], nextCursor: "next" };
          },
        },
        "saved-thread",
        { verifyReply: true },
      );
      const seen: unknown[] = [];
      const consume = async () => {
        for await (const row of history.rows) seen.push([row.item, row.verifyLatestTurn]);
      };
      await expect(consume()).rejects.toThrow(failure);
      expect(seen).toEqual([[item, undefined]]);
    },
  );

  test.each(["completed", "interrupted", "failed"])(
    "retries a prompt-only next turn after it is %s",
    async (status) => {
      let state: "initial" | "partial" | "pending" | "settled" = "initial";
      const codex = createReopenableCodexAgent({}, undefined, {
        "thread/read": () => ({
          thread: { id: "saved-thread", historyMode: "paginated", status: { type: "idle" } },
        }),
        "thread/items/list": (params) => {
          const b = { turnId: "b", completedAtMs: 1000 };
          const c = { turnId: "c", completedAtMs: 2000 };
          if (state === "partial") {
            if ((params as { cursor?: string }).cursor)
              return { data: [{ ...c, item: codexUserItem("c", "C?") }] };
            return {
              data: [
                { ...b, item: codexUserItem("b", "B?") },
                { ...b, completedAtMs: null, item: codexAgentItem("partial B") },
              ],
              nextCursor: "c",
            };
          }
          return {
            data: [
              { ...b, item: codexUserItem("b", "B?") },
              ...(state === "initial"
                ? []
                : [
                    { ...b, item: codexAgentItem("B.") },
                    { ...c, item: codexUserItem("c", "C?") },
                    ...(state === "settled" && status === "completed"
                      ? [{ ...c, item: codexAgentItem("C.") }]
                      : []),
                  ]),
            ],
          };
        },
        "thread/turns/list": () => ({
          data: [
            { id: "c", status: state === "pending" ? "inProgress" : status },
            { id: "b", status: "completed" },
          ],
        }),
      });
      const { manager, agentId } = codex;
      try {
        const initial = await codex.loadCloseAndReopen();
        state = "partial";
        expect(await manager.reconcileProviderHistory(agentId)).toMatchObject({ kind: "diverged" });
        expect(await readAllAgentTimelineItems(manager, agentId)).toEqual(initial);
        state = "pending";
        expect(await manager.reconcileProviderHistory(agentId)).toMatchObject({ kind: "diverged" });
        expect(await readAllAgentTimelineItems(manager, agentId)).toEqual(initial);
        state = "settled";
        expect(await manager.reconcileProviderHistory(agentId)).toMatchObject({ kind: "appended" });
        expect(await manager.reconcileProviderHistory(agentId)).toMatchObject({
          kind: "unchanged",
        });
        expect(await readAllAgentTimelineItems(manager, agentId)).toMatchObject([
          { text: "B?" },
          { text: "B." },
          { text: "C?" },
          ...(status === "completed" ? [{ text: "C." }] : []),
        ]);
      } finally {
        await codex.close();
      }
    },
  );

  test.each([
    ["completed", "b"],
    ["failed", "b"],
    ["interrupted", "b"],
    ["failed", "c"],
    ["interrupted", "c"],
    ["commentary", "c"],
  ] as const)("reconciles adjacent replies after %s on turn %s", async (outcome, target) => {
    const turns: unknown[] = [{ id: "b", items: [codexUserItem("b", "B")] }];
    const codex = createReopenableCodexAgent({ "saved-thread": turns });
    const { manager, agentId } = codex;
    try {
      const initial = await codex.loadCloseAndReopen();
      const continued = ["b", "c"].map((id) => ({
        id,
        status: id === "b" ? "inProgress" : "completed",
        items: [codexUserItem(id, id.toUpperCase()), codexAgentItem(id)],
      }));
      turns.splice(0, 1, ...continued);
      expect(await manager.reconcileProviderHistory(agentId)).toMatchObject({ kind: "diverged" });
      expect(await readAllAgentTimelineItems(manager, agentId)).toEqual(initial);
      continued[0].status = "completed";
      if (outcome === "commentary") {
        Object.assign(continued[1].items[1], { phase: "commentary" });
        continued[1].status = "inProgress";
        expect(await manager.reconcileProviderHistory(agentId)).toMatchObject({ kind: "diverged" });
        expect(await readAllAgentTimelineItems(manager, agentId)).toEqual(initial);
        continued[1].status = "completed";
      } else {
        continued[target === "b" ? 0 : 1].status = outcome;
      }
      expect(await manager.reconcileProviderHistory(agentId)).toMatchObject({ kind: "appended" });
      expect(await manager.reconcileProviderHistory(agentId)).toMatchObject({ kind: "unchanged" });
      const page = await manager.fetchTimeline(agentId);
      expect(page.rows.flatMap(({ item }) => ("text" in item ? [item.text] : []))).toEqual([
        "B",
        ...(outcome === "completed" ? ["b"] : []),
        "C",
        "c",
      ]);
      for (const row of page.rows) expect(row).not.toHaveProperty("historyReply");
    } finally {
      await codex.close();
    }
  });

  test.each(["completed", "failed", "interrupted"])(
    "keeps commentary out of the gap and appends only the next %s reply",
    async (status) => {
      const turns: unknown[] = [{ id: "b", items: [codexUserItem("b", "B")] }];
      const codex = createReopenableCodexAgent({ "saved-thread": turns });
      const { manager, agentId } = codex;
      try {
        const initial = await codex.loadCloseAndReopen();
        const next = { id: "c", status, items: [codexUserItem("c", "C")] as unknown[] };
        turns.splice(
          0,
          1,
          {
            id: "b",
            status: "completed",
            items: [codexUserItem("b", "B"), { ...codexAgentItem("working"), phase: "commentary" }],
          },
          next,
        );
        expect(await manager.reconcileProviderHistory(agentId)).toMatchObject({ kind: "diverged" });
        expect(await readAllAgentTimelineItems(manager, agentId)).toEqual(initial);
        next.items.push(codexAgentItem("c"));
        expect(await manager.reconcileProviderHistory(agentId)).toMatchObject({ kind: "appended" });
        expect(await manager.reconcileProviderHistory(agentId)).toMatchObject({
          kind: "unchanged",
        });
        expect(await readAllAgentTimelineItems(manager, agentId)).toMatchObject([
          { text: "B" },
          { text: "C" },
          { text: "c" },
        ]);
      } finally {
        await codex.close();
      }
    },
  );

  test("appends an unfinished paginated turn when the earlier answer is already present", async () => {
    const turns = [{ id: "b", items: [codexUserItem("b", "B?"), codexAgentItem("B.")] }];
    const codex = createReopenableCodexAgent(
      {},
      undefined,
      fakeCodexThreadHistory({ "saved-thread": { historyMode: "paginated", turns } }),
    );
    const { manager, agentId } = codex;
    try {
      await codex.loadCloseAndReopen();
      turns.push({ id: "c", items: [codexUserItem("c", "C?"), codexAgentItem("C.")] });
      expect(await manager.reconcileProviderHistory(agentId)).toMatchObject({ kind: "appended" });
      expect(await readAllAgentTimelineItems(manager, agentId)).toMatchObject([
        { text: "B?" },
        { text: "B." },
        { text: "C?" },
        { text: "C." },
      ]);
    } finally {
      await codex.close();
    }
  });

  test("persists an acknowledged instruction snapshot before a turn on repeated opens", async () => {
    const artifactDir = path.resolve(process.cwd(), "../../.artifacts");
    mkdirSync(artifactDir, { recursive: true });
    const dir = await mkdtemp(path.join(artifactDir, "codex-receipt-"));
    const storage = new AgentStorage(dir, createTestLogger());
    const codex = createReopenableCodexAgent({}, storage);
    try {
      let handle = codex.handle;
      for (let i = 0; i < 3; i++) {
        await codex.manager.resumeAgentFromPersistence(handle, codex.config, codex.agentId);
        await storage.flush();
        const saved = await storage.get(codex.agentId);
        expect(saved?.persistence?.metadata?.paseoInstructionReceipt).toEqual(expect.any(Object));
        handle = saved!.persistence!;
        await codex.manager.closeAgent(codex.agentId);
      }
      expect(
        codex.appServers
          .flatMap((server) => server.requests())
          .filter((request) => request.method === "thread/inject_items"),
      ).toHaveLength(1);
    } finally {
      if (codex.manager.getAgent(codex.agentId)) await codex.manager.closeAgent(codex.agentId);
      await storage.flush();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each([
    ["completed", "final_answer"],
    ["failed", "final_answer"],
    ["interrupted", "final_answer"],
    ["completed", "commentary"],
    ["failed", "commentary"],
    ["interrupted", "commentary"],
  ])("blocks an unverified last answer until the turn is %s (%s)", async (status, phase) => {
    const turn = { id: "b", items: [codexUserItem("b", "B")] as unknown[], status: "inProgress" };
    const codex = createReopenableCodexAgent({ "saved-thread": [turn] });
    const { manager, agentId } = codex;
    try {
      const initial = await codex.loadCloseAndReopen();
      turn.items.push({ ...codexAgentItem("answer"), phase });
      await expect(manager.prepareHistoryForSend(agentId)).rejects.toThrow(/Cannot verify/);
      expect(await readAllAgentTimelineItems(manager, agentId)).toEqual(initial);
      turn.status = status;
      const ready = await manager.prepareHistoryForSend(agentId);
      expect(typeof ready).toBe("function");
      expect(await readAllAgentTimelineItems(manager, agentId)).toMatchObject([
        ...initial,
        ...(status === "completed" && phase === "final_answer" ? [{ text: "answer" }] : []),
      ]);
    } finally {
      await codex.close();
    }
  });

  test("does not use an empty turn to certify an earlier commentary before sending", async () => {
    const turn = { id: "b", items: [codexUserItem("b", "B")] as unknown[], status: "inProgress" };
    const turns = [turn];
    const codex = createReopenableCodexAgent({ "saved-thread": turns });
    const { manager, agentId } = codex;
    try {
      const initial = await codex.loadCloseAndReopen();
      turn.items.push({ ...codexAgentItem("working"), phase: "commentary" });
      turns.push({ id: "empty", items: [], status: "completed" });
      await expect(manager.prepareHistoryForSend(agentId)).rejects.toThrow(/Cannot verify/);
      expect(await readAllAgentTimelineItems(manager, agentId)).toEqual(initial);
    } finally {
      await codex.close();
    }
  });

  test("rejects a rewound prompt before sending and retries on a clean fork", async () => {
    const first = { id: "a", items: [codexUserItem("a", "A"), codexAgentItem("first")] };
    const second = { id: "b", items: [codexUserItem("b", "B"), codexAgentItem("second")] };
    const fork = [first];
    const codex = createReopenableCodexAgent({
      "saved-thread": [first, second],
      "forked-thread": fork,
    });
    const { manager, agentId } = codex;
    try {
      await codex.loadCloseAndReopen();
      await manager.rewind(agentId, "b", "conversation");
      const before = await readAllAgentTimelineItems(manager, agentId);
      fork.push(second);
      await expect(manager.prepareHistoryForSend(agentId)).rejects.toThrow(/rewound prompt/);
      expect(await readAllAgentTimelineItems(manager, agentId)).toEqual(before);
      fork.pop();
      expect(typeof (await manager.prepareHistoryForSend(agentId))).toBe("function");
    } finally {
      await codex.close();
    }
  });

  test("rewinds an agent reopened without reading its Codex history", async () => {
    const firstTurn = {
      id: "turn-1",
      items: [codexUserItem("user-1", "First"), codexAgentItem("First answer.")],
    };
    const codex = createReopenableCodexAgent({
      "saved-thread": [
        firstTurn,
        { id: "turn-2", items: [codexUserItem("user-2", "Second"), codexAgentItem("Second.")] },
      ],
      "forked-thread": [firstTurn],
    });
    try {
      await codex.loadCloseAndReopen();

      await codex.manager.rewind(codex.agentId, "user-2", "conversation");

      expect(codex.latestAppServer().recordedRollbacks).toEqual([
        { threadId: "forked-thread", numTurns: 1 },
      ]);
      expect(await readAllAgentTimelineItems(codex.manager, codex.agentId)).toEqual([
        expect.objectContaining({ type: "user_message", messageId: "user-1", text: "First" }),
        expect.objectContaining({ type: "assistant_message", text: "First answer." }),
      ]);
    } finally {
      await codex.close();
    }
  });

  test("keeps a reopened agent's interaction with an earlier sub-agent on its original card", async () => {
    const codex = createReopenableCodexAgent({
      "saved-thread": [
        {
          id: "turn-1",
          items: [
            codexUserItem("user-1", "Delegate"),
            {
              type: "subAgentActivity",
              id: "spawn-child",
              kind: "started",
              agentThreadId: "child-thread",
              agentPath: "/root/child",
            },
          ],
        },
      ],
      "child-thread": [{ id: "child-turn-1", items: [codexAgentItem("Child started.")] }],
    });
    try {
      await codex.loadCloseAndReopen();
      const appServer = codex.latestAppServer();

      const run = codex.manager.runAgent(codex.agentId, "Ask the child again");
      await appServer.waitForTurnStart();
      appServer.startsTurn({ threadId: "saved-thread", turnId: "turn-2" });
      appServer.beginsSubAgentActivity({
        callId: "interact-child",
        threadId: "child-thread",
        parentThreadId: "saved-thread",
        kind: "interacted",
        agentPath: "/root/child",
      });
      appServer.says({ threadId: "child-thread", itemId: "child-reply", text: "Child replied." });
      appServer.completesSubAgentActivity({
        callId: "interact-child",
        threadId: "child-thread",
        parentThreadId: "saved-thread",
        kind: "interacted",
        agentPath: "/root/child",
      });
      appServer.completeTurn({ threadId: "saved-thread" });
      await run;

      const toolCalls = (await readAllAgentTimelineItems(codex.manager, codex.agentId)).filter(
        (item) => item.type === "tool_call",
      );
      expect(new Set(toolCalls.map((item) => item.callId))).toEqual(new Set(["spawn-child"]));
      expect(toolCalls.at(-1)).toMatchObject({ callId: "spawn-child", status: "completed" });
      expect(await codex.manager.getProviderSubagent(codex.agentId, "child-thread")).toMatchObject({
        toolCallId: "spawn-child",
        status: "completed",
      });
      expect(
        (await codex.manager.fetchProviderSubagentTimeline(codex.agentId, "child-thread")).rows.map(
          (row) => row.item,
        ),
      ).toEqual([
        expect.objectContaining({ type: "assistant_message", text: "Child started." }),
        expect.objectContaining({ type: "assistant_message", text: "Child replied." }),
      ]);
    } finally {
      await codex.close();
    }
  });

  test("closes Codex app-server when an interactive resume fails", async () => {
    const appServer = createFakeCodexAppServer({
      "thread/resume": () => Promise.reject(new Error("thread resume failed")),
    });
    const killSpy = vi.spyOn(appServer.child, "kill");
    const provider = createProviderWithFakeAppServer(appServer);

    await expect(provider.resumeSession(archivedThreadHandle())).rejects.toThrow(
      "thread resume failed",
    );

    expect(killSpy).toHaveBeenCalledWith("SIGTERM");
    appServer.assertNoErrors();
  });

  test("closes Codex app-server when archived history hydration fails", async () => {
    const appServer = createFakeCodexAppServer({
      "thread/resume": () =>
        Promise.reject(new Error(archivedThreadErrorMessage("archived-thread-id"))),
      "thread/read": () => Promise.reject(new Error("thread history is unavailable")),
    });
    const killSpy = vi.spyOn(appServer.child, "kill");
    const provider = createProviderWithFakeAppServer(appServer);

    await expect(
      provider.resumeSession(archivedThreadHandle(), undefined, undefined, { purpose: "history" }),
    ).rejects.toThrow("thread history is unavailable");

    expect(killSpy).toHaveBeenCalledWith("SIGTERM");
    appServer.assertNoErrors();
  });

  test("unarchives a persisted Codex thread through app-server", async () => {
    const threadRequests: Array<{ method: string; params: unknown }> = [];
    const appServer = createFakeCodexAppServer({
      "thread/unarchive": (params) => {
        threadRequests.push({ method: "thread/unarchive", params });
        return { thread: { id: "native-thread-id" } };
      },
    });
    const provider = new CodexAppServerAgentClient(createTestLogger(), undefined, {
      appServerProcess: createFakeCodexAppServerProcess(() => appServer.child),
    });

    await provider.unarchiveNativeSession({
      provider: "codex",
      sessionId: "persisted-thread-id",
      nativeHandle: "native-thread-id",
    });

    expect(threadRequests).toEqual([
      { method: "thread/unarchive", params: { threadId: "native-thread-id" } },
    ]);
    appServer.assertNoErrors();
  });

  test("archives the persisted native thread without opening an interactive session", async () => {
    const threadRequests: Array<{ method: string; params: unknown }> = [];
    const appServer = createFakeCodexAppServer({
      "thread/archive": (params) => {
        threadRequests.push({ method: "thread/archive", params });
        return { thread: { id: "native-thread-id" } };
      },
    });
    const provider = new CodexAppServerAgentClient(createTestLogger(), undefined, {
      appServerProcess: createFakeCodexAppServerProcess(() => appServer.child),
    });

    await provider.archiveNativeSession({
      provider: "codex",
      sessionId: "persisted-thread-id",
      nativeHandle: "native-thread-id",
    });

    expect(threadRequests).toEqual([
      { method: "thread/archive", params: { threadId: "native-thread-id" } },
    ]);
    appServer.assertNoErrors();
  });

  test("unarchives a persisted Codex thread using sessionId when nativeHandle is absent", async () => {
    const threadRequests: Array<{ method: string; params: unknown }> = [];
    const appServer = createFakeCodexAppServer({
      "thread/unarchive": (params) => {
        threadRequests.push({ method: "thread/unarchive", params });
        return { thread: { id: "persisted-thread-id" } };
      },
    });
    const provider = new CodexAppServerAgentClient(createTestLogger(), undefined, {
      appServerProcess: createFakeCodexAppServerProcess(() => appServer.child),
    });

    await provider.unarchiveNativeSession({
      provider: "codex",
      sessionId: "persisted-thread-id",
    });

    expect(threadRequests).toEqual([
      { method: "thread/unarchive", params: { threadId: "persisted-thread-id" } },
    ]);
    appServer.assertNoErrors();
  });

  const missingRollout = "no archived rollout found for thread id target";

  test("rejects stale archived metadata and lets a later unarchive retry succeed", async () => {
    const handle = { provider: "codex", sessionId: "target" } as const;
    const error = { code: -32600, message: missingRollout };
    const missing = createFakeCodexAppServer({
      "thread/unarchive": () => ({ __jsonRpcError: error }),
      "thread/read": () => ({ thread: { id: "target", path: "/archived_sessions/lost.jsonl" } }),
      "thread/list": () => ({ data: [] }),
    });
    const restored = createFakeCodexAppServer({
      "thread/unarchive": () => ({ thread: { id: "target" } }),
    });
    const spawn = vi.fn().mockReturnValueOnce(missing.child).mockReturnValueOnce(restored.child);
    const provider = new CodexAppServerAgentClient(createTestLogger(), undefined, {
      appServerProcess: createFakeCodexAppServerProcess(spawn),
    });

    await expect(provider.unarchiveNativeSession(handle)).rejects.toMatchObject(error);
    await provider.unarchiveNativeSession(handle);
    const methods = (server: FakeCodexAppServer) =>
      server
        .requests()
        .map(({ method }) => method)
        .filter((name) => String(name).startsWith("thread/"));
    expect(methods(missing)).toEqual(["thread/unarchive", "thread/list"]);
    expect(methods(restored)).toEqual(["thread/unarchive"]);
    missing.assertNoErrors();
    restored.assertNoErrors();
  });

  const page = (id: string, nextCursor?: string) => ({ data: [{ id }], nextCursor });
  test.each([
    { reason: "another thread", message: missingRollout + "-other", pages: [] },
    { reason: "another error", message: "permission denied", pages: [] },
    { reason: "unexpected prefix", message: `unrelated: ${missingRollout}`, pages: [] },
    { reason: "list error", pages: [{ __jsonRpcError: { code: -32000, message: "cannot list" } }] },
    { reason: "malformed result", pages: [{ data: { id: "target" } }] },
    { reason: "wrong id", pages: [page("target-other")] },
    { reason: "invalid id", pages: [{ data: [{ id: ["target"] }], nextCursor: "more" }] },
    { reason: "empty page", pages: [{ data: [], nextCursor: "more" }] },
    { reason: "repeated cursor", pages: [page("a", "1"), page("b", "1")] },
    { reason: "repeated rows", pages: [page("a", "1"), page("a", "2")] },
    { reason: "scan limit", pages: ["1", "2", "3", "4", "5"].map((id) => page(id, id)) },
  ])(
    "preserves the original unarchive error on $reason",
    async ({ message = missingRollout, pages }) => {
      let requests = 0;
      const appServer = createFakeCodexAppServer({
        "thread/unarchive": () => ({ __jsonRpcError: { code: -32600, message } }),
        "thread/list": () => pages[requests++] ?? page("target"),
      });
      await expect(
        createProviderWithFakeAppServer(appServer).unarchiveNativeSession({
          provider: "codex",
          sessionId: "target",
        }),
      ).rejects.toMatchObject({ code: -32600, message });
      expect(requests).toBe(pages.length);
      appServer.assertNoErrors();
    },
  );

  test("finds an active native thread even when Codex ignores includedThreadIds", async () => {
    const filter = {
      limit: 100,
      archived: false,
      includedThreadIds: ["target"],
      modelProviders: [],
    };
    const appServer = createFakeCodexAppServer({
      "thread/unarchive": () => {
        throw new Error(`failed to unarchive thread: ${missingRollout}`);
      },
      "thread/list": (params) =>
        (params as { cursor?: string }).cursor === "older"
          ? { data: [{ id: "target" }], nextCursor: "unused" }
          : { data: [{ id: "target-other" }], nextCursor: "older" },
    });
    await createProviderWithFakeAppServer(appServer).unarchiveNativeSession({
      provider: "codex",
      sessionId: "persisted-id",
      nativeHandle: "target",
    });
    const requests = appServer.requests().filter(({ method }) => method === "thread/list");
    expect(requests.map(({ params }) => params)).toMatchObject([
      filter,
      { ...filter, cursor: "older" },
    ]);
    appServer.assertNoErrors();
  });

  test.each(["rewind", "resume", "newer replay"] as const)(
    "a delayed replay cannot replace turn indexes or child routes after %s",
    async (change) => {
      const reading = deferred<void>();
      const release = deferred<void>();
      let version = "initial";
      const appServer = createFakeCodexAppServer({
        "thread/loaded/list": () => ({
          data: change === "resume" && version === "new" ? [] : ["thread-1", "forked-thread"],
        }),
        "thread/read": async (params) => {
          const { threadId } = params as { threadId: string };
          const snapshot = version;
          const child = threadId.startsWith("child-");
          if (snapshot === "stale" && child === (change !== "rewind")) {
            reading.resolve();
            await release.promise;
          }
          const turns = child
            ? []
            : [
                {
                  id: `turn-${snapshot}`,
                  items: [
                    codexUserItem(snapshot, snapshot),
                    {
                      type: "subAgentActivity",
                      id: `spawn-${snapshot}`,
                      kind: "started",
                      agentThreadId: `child-${snapshot}`,
                      agentPath: "/root/child",
                    },
                  ],
                },
              ];
          return { thread: { id: threadId, turns } };
        },
      });
      const session = new CodexAppServerAgentSession(
        createConfig(),
        { sessionId: "thread-1" },
        createTestLogger(),
        async () => appServer.child,
      );
      try {
        const writer = await session.prepareHistoryForSend();
        await Array.fromAsync(session.streamHistory());
        const state = castInternals<
          CodexSessionTestAccess & {
            subAgentCallIdByChildThreadId: Map<string, string>;
          }
        >(session);
        version = "stale";
        const stale = expect(Array.fromAsync(session.streamHistory())).rejects.toThrow(
          /Codex writer changed|Codex history replay superseded/,
        );
        await reading.promise;
        expect(state.subAgentCallIdByChildThreadId.get("child-initial")).toBe("spawn-initial");
        version = "new";
        if (change === "rewind") {
          await session.revertConversation({ messageId: "initial" });
        } else {
          if (change === "resume") await session.prepareHistoryForSend();
          await Array.fromAsync(session.streamHistory());
        }
        expect(writer?.()).toBe(change === "newer replay");
        release.resolve();
        await stale;
        expect(state.codexUserMessageTurns().resolve("new")).toEqual({
          index: 0,
          turnId: "turn-new",
        });
        expect(state.codexUserMessageTurns().resolve("stale")).toBeNull();
        expect([...state.subAgentCallIdByChildThreadId]).toEqual([["child-new", "spawn-new"]]);
        appServer.assertNoErrors();
      } finally {
        release.resolve();
        await session.close();
      }
    },
  );

  test("a rewind retires the resumed writer before the next send", async () => {
    const appServer = createFakeCodexAppServer({
      "thread/loaded/list": () => ({ data: ["thread-1", "forked-thread"] }),
    });
    const session = new CodexAppServerAgentSession(
      createConfig(),
      { sessionId: "thread-1" },
      createTestLogger(),
      async () => appServer.child,
    );
    try {
      const writer = await session.prepareHistoryForSend();
      expect(writer?.()).toBe(true);
      await session.startTurn("first");
      emitCodexUserMessage(appServer, { id: "first", text: "first", turnId: "turn-first" });
      appServer.completeTurn();
      await expect.poll(() => session.canStopRuntime()).toBe(true);
      await session.revertConversation({ messageId: "first" });
      expect(writer?.()).toBe(false);
      expect(await session.prepareHistoryForSend()).toBeUndefined();
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("rewinds the conversation to a freshly emitted Codex user message id", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    await session.startTurn("remember first");
    emitCodexUserMessage(appServer, { id: "codex-first", text: "remember first" });
    appServer.completeTurn();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    await session.startTurn("remember second");
    emitCodexUserMessage(appServer, { id: "codex-second", text: "remember second" });
    appServer.completeTurn();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));

    await session.revertConversation({ messageId: "codex-first" });

    expect(appServer.recordedRollbacks).toEqual([{ threadId: "forked-thread", numTurns: 2 }]);
    await expect(session.getRuntimeInfo()).resolves.toMatchObject({
      sessionId: "forked-thread",
    });
    appServer.assertNoErrors();
    await session.close();
  });

  function readLegacyThread(params: unknown) {
    const { threadId } = params as { threadId: string };
    return { thread: { id: threadId, historyMode: "legacy", turns: [] } };
  }

  test("rewinds a legacy conversation with a bounded fork on Codex without thread/rollback", async () => {
    const appServer = createFakeCodexAppServer({
      initialize: () => ({ userAgent: "paseo/0.159.0 (Ubuntu 26.4.0; x86_64) (paseo; 0)" }),
      "thread/read": readLegacyThread,
      "thread/rollback": () => ({
        __jsonRpcError: {
          code: -32600,
          message: "Invalid request: unknown variant `thread/rollback`",
        },
      }),
    });
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    await session.startTurn("remember first");
    emitCodexUserMessage(appServer, {
      id: "codex-first",
      text: "remember first",
      turnId: "turn-first",
    });
    appServer.completeTurn();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    await session.startTurn("remember second");
    emitCodexUserMessage(appServer, {
      id: "codex-second",
      text: "remember second",
      turnId: "turn-second",
    });
    appServer.completeTurn();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));

    await session.revertConversation({ messageId: "codex-second" });

    const forkRequests = appServer
      .requests()
      .filter((request) => request.method === "thread/fork")
      .map((request) => request.params);
    expect(forkRequests).toEqual([
      {
        threadId: "thread-1",
        beforeTurnId: "turn-second",
        cwd: "/workspace/project",
        model: "gpt-5.4",
        serviceTier: null,
        excludeTurns: true,
        persistExtendedHistory: true,
      },
    ]);
    expect(appServer.recordedRollbacks).toEqual([]);
    await expect(session.getRuntimeInfo()).resolves.toMatchObject({
      sessionId: "forked-thread",
    });
    appServer.assertNoErrors();
    await session.close();
  });

  test("a steered prompt's rewind reports the native turn the fork removed, and the timeline keeps what Codex kept", async () => {
    const appServer = createFakeCodexAppServer({
      initialize: () => ({ userAgent: "paseo/0.159.0 (Ubuntu 26.4.0; x86_64) (paseo; 0)" }),
      "thread/read": readLegacyThread,
      "thread/rollback": () => ({
        __jsonRpcError: {
          code: -32600,
          message: "Invalid request: unknown variant `thread/rollback`",
        },
      }),
    });
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    await session.startTurn("remember zero");
    emitCodexUserMessage(appServer, {
      id: "codex-zero",
      text: "remember zero",
      turnId: "turn-zero",
    });
    appServer.completeTurn();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    await session.startTurn("remember first");
    emitCodexUserMessage(appServer, {
      id: "codex-first",
      text: "remember first",
      turnId: "turn-first",
    });
    // A steer joins the running native turn.
    emitCodexUserMessage(appServer, {
      id: "codex-second",
      text: "remember second",
      turnId: "turn-first",
    });
    appServer.completeTurn();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));

    const cut = await session.revertConversation({ messageId: "codex-second" });

    expect(
      appServer
        .requests()
        .filter((request) => request.method === "thread/fork")
        .map((request) => (request.params as { beforeTurnId?: string }).beforeTurnId),
    ).toEqual(["turn-first"]);
    expect(cut).toEqual({ kind: "after", retainedMessageId: "codex-zero" });

    const timeline = new AgentTimeline();
    const scope = { agentId: "agent" };
    await timeline.create(scope);
    await timeline.append(scope, [
      prompt("zero"),
      { ...prompt("queued"), providerMessageId: "codex-zero" },
      { item: { type: "assistant_message", text: "reply zero" } },
      prompt("first"),
      prompt("second"),
      { item: { type: "assistant_message", text: "reply second" } },
    ]);
    const intent = await timeline.beginRewind(scope, "second");
    await timeline.recordRewindCut(scope, intent.id, cut);
    await timeline.completeRewind(scope, intent.id);
    expect((await readAllTimelineRows(timeline, scope)).map((row) => row.item)).toEqual([
      { type: "user_message", text: "zero", messageId: "zero" },
      { type: "user_message", text: "queued", messageId: "queued" },
      { type: "assistant_message", text: "reply zero" },
    ]);
    appServer.assertNoErrors();
    await session.close();

    function prompt(name: string): TimelineEntry {
      return {
        item: { type: "user_message", text: name, messageId: name },
        providerMessageId: `codex-${name}`,
      };
    }
  });

  test("keeps a background terminal controllable on its original thread after rewind", async () => {
    let live = true;
    const appServer = createFakeCodexAppServer({
      initialize: () => ({ userAgent: "paseo/0.159.0 (Ubuntu 26.4.0; x86_64) (paseo; 0)" }),
      "thread/read": readLegacyThread,
      "thread/backgroundTerminals/list": (params) => {
        const threadId = (params as { threadId: string }).threadId;
        if (threadId === "thread-1" && live)
          return { data: [{ processId: "12", command: "sleep 180" }], nextCursor: null };
        if (threadId === "forked-thread")
          return { data: [{ processId: "12", command: "sleep 99" }], nextCursor: null };
        return { data: [], nextCursor: null };
      },
      "thread/backgroundTerminals/terminate": (params) => {
        expect(params).toMatchObject({ threadId: "thread-1", processId: "12" });
        live = false;
        return { terminated: true };
      },
    });
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    try {
      await session.startTurn("first");
      emitCodexUserMessage(appServer, { id: "first", text: "first", turnId: "turn-first" });
      appServer.completeTurn();
      await vi.waitFor(() =>
        expect(latestBackgroundWork(events)).toMatchObject({
          items: [{ command: "sleep 180" }],
        }),
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      await session.startTurn("second");
      emitCodexUserMessage(appServer, { id: "second", text: "second", turnId: "turn-second" });
      appServer.completeTurn();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
      await session.revertConversation({ messageId: "second" });
      await session.startTurn("continue");
      appServer.startsTerminalCommand({
        threadId: "forked-thread",
        turnId: "turn-next",
        itemId: "new",
        processId: "12",
        command: "sleep 99",
      });
      await vi.waitFor(() =>
        expect(hasBackgroundListRequest(appServer, "forked-thread")).toBe(true),
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(latestBackgroundWork(events)).toMatchObject({ items: [{ command: "sleep 180" }] });
      appServer.completeTurn({ threadId: "forked-thread" });
      await vi.waitFor(() =>
        expect(latestBackgroundWork(events)).toMatchObject({
          items: [{ command: "sleep 180" }, { command: "sleep 99" }],
        }),
      );
      const items = latestBackgroundWork(events)?.items;
      expect(items).toHaveLength(2);
      expect(items![0].id).not.toBe(items![1].id);
      await session.stopBackgroundWork(items![0].id);
      expect(latestBackgroundWork(events)).toMatchObject({
        items: [{ command: "sleep 99" }],
      });
    } finally {
      await session.close();
    }
  });

  test("rewinds a paginated conversation through the public session capability", async () => {
    const appServer = createFakeCodexAppServer({
      ...fakeCodexThreadHistory({
        "thread-1": { historyMode: "paginated", turns: [] },
        "forked-thread": { historyMode: "paginated", turns: [] },
      }),
      "thread/rollback": () => {
        throw new Error("paginated threads do not support thread/rollback");
      },
    });
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    await session.startTurn("remember first");
    emitCodexUserMessage(appServer, {
      id: "codex-first",
      text: "remember first",
      turnId: "turn-first",
    });
    appServer.completeTurn();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    await session.startTurn("remember second");
    emitCodexUserMessage(appServer, {
      id: "codex-second",
      text: "remember second",
      turnId: "turn-second",
    });
    appServer.completeTurn();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));

    await session.revertConversation({ messageId: "codex-first" });

    const forkRequests = appServer
      .requests()
      .filter((request) => request.method === "thread/fork")
      .map((request) => request.params);
    expect(forkRequests).toEqual([
      {
        threadId: "thread-1",
        beforeTurnId: "turn-first",
        cwd: "/workspace/project",
        model: "gpt-5.4",
        serviceTier: null,
        excludeTurns: true,
        persistExtendedHistory: true,
      },
    ]);
    expect(appServer.recordedRollbacks).toEqual([]);
    await expect(session.getRuntimeInfo()).resolves.toMatchObject({
      sessionId: "forked-thread",
    });
    appServer.assertNoErrors();
    await session.close();
  });

  test.each(["legacy", "paginated"] as const)(
    "rewinds a %s thread onto a fork that keeps the custom provider and runtime MCP servers",
    async (historyMode) => {
      const appServer = createFakeCodexAppServer(
        historyMode === "paginated"
          ? fakeCodexThreadHistory({
              "thread-1": { historyMode: "paginated", turns: [] },
              "forked-thread": { historyMode: "paginated", turns: [] },
            })
          : undefined,
      );
      const customCodexConfig = {
        model_provider: "codex-custom",
        model_providers: {
          "codex-custom": {
            name: "Custom Codex",
            base_url: "https://custom-relay.example.com/v1",
            env_key: "OPENAI_API_KEY",
            requires_openai_auth: false,
            wire_api: "responses",
          },
        },
      };
      const session = new CodexAppServerAgentSession(
        createConfig({
          cwd: "/workspace/project",
          systemPrompt: "Agent instructions",
          daemonAppendSystemPrompt: "Daemon instructions",
          pluginAppendSystemPrompt: ["Plugin instructions"],
          mcpServers: {
            paseo: {
              type: "http",
              url: "http://127.0.0.1:6767/_internal/mcp/agents?callerAgentId=agent-1",
            },
          },
        }),
        null,
        createTestLogger(),
        async () => appServer.child,
        { customCodexConfig },
      );

      await session.startTurn("remember first");
      emitCodexUserMessage(appServer, {
        id: "codex-first",
        text: "remember first",
        turnId: "turn-first",
      });
      appServer.completeTurn();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
      await session.startTurn("remember second");
      emitCodexUserMessage(appServer, {
        id: "codex-second",
        text: "remember second",
        turnId: "turn-second",
      });
      appServer.completeTurn();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));

      await session.revertConversation({ messageId: "codex-first" });

      const forkRequest = appServer.requests().find((request) => request.method === "thread/fork");
      expect(forkRequest?.params).toMatchObject({
        developerInstructions: "Agent instructions\n\nDaemon instructions\n\nPlugin instructions",
      });
      const rewindRequests = appServer
        .requests()
        .filter((request) =>
          ["thread/fork", "thread/rollback", "thread/inject_items"].includes(
            String(request.method),
          ),
        );
      expect(rewindRequests.map((request) => request.method)).toEqual(
        historyMode === "legacy"
          ? ["thread/fork", "thread/rollback", "thread/inject_items"]
          : ["thread/fork", "thread/inject_items"],
      );
      expect(rewindRequests.at(-1)?.params).toMatchObject({ threadId: "forked-thread" });
      expect(JSON.stringify(rewindRequests.at(-1)?.params)).toContain("Plugin instructions");
      const forkConfigs = appServer
        .requests()
        .filter((request) => request.method === "thread/fork")
        .map((request) => (request.params as { config?: unknown }).config);
      expect(forkConfigs).toEqual([
        expect.objectContaining({
          ...customCodexConfig,
          "mcp_servers.paseo": expect.objectContaining({
            url: "http://127.0.0.1:6767/_internal/mcp/agents?callerAgentId=agent-1",
          }),
        }),
      ]);
      expect(forkConfigs[0]).not.toHaveProperty("mcp_servers");
      appServer.assertNoErrors();
      await session.close();
    },
  );

  test("correlates a Codex user message with the submitting client message", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    await session.startTurn("remember this", { clientMessageId: "client-message" });
    await asInternals(session).handleNotification("turn/started", {
      threadId: "thread-1",
      turn: { id: "turn-1" },
    });
    const userMessage = waitForNextTimelineItem(session, "user_message");
    emitCodexUserMessage(appServer, { id: "codex-message", text: "remember this" });

    await expect(userMessage).resolves.toMatchObject({
      item: {
        type: "user_message",
        messageId: "codex-message",
        clientMessageId: "client-message",
      },
    });
    // The first turn of a new thread also reports the thread, now that Codex has saved it.
    expect(events.slice(0, 3).map((event) => event.type)).toEqual([
      "thread_started",
      "turn_started",
      "timeline",
    ]);
    appServer.completeTurn();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    await session.close();
  });

  test("configures Codex app-server to use a custom provider base URL", async () => {
    const capturedRequests = await runCustomCodexProviderTurn(
      "codex-iisb",
      "https://custom-relay.example.com",
    );

    expect(capturedRequests[0]).toEqual({
      kind: "env",
      OPENAI_API_KEY: "sk-custom",
      OPENAI_BASE_URL: "https://custom-relay.example.com",
    });
    expect(capturedThreadStartConfig(capturedRequests)).toEqual({
      model_provider: "paseo:codex-iisb",
      model_providers: {
        "paseo:codex-iisb": {
          name: "Custom Codex",
          base_url: "https://custom-relay.example.com/v1",
          env_key: "OPENAI_API_KEY",
          requires_openai_auth: false,
          wire_api: "responses",
        },
        "codex-iisb": {
          name: "Custom Codex",
          base_url: "https://custom-relay.example.com/v1",
          env_key: "OPENAI_API_KEY",
          requires_openai_auth: false,
          wire_api: "responses",
        },
      },
    });
  });

  test("does not append v1 twice for custom Codex provider base URLs", async () => {
    const capturedRequests = await runCustomCodexProviderTurn(
      "codex-custom",
      "https://custom-relay.example.com/v1/",
    );

    expect(capturedThreadStartConfig(capturedRequests)).toEqual({
      model_provider: "paseo:codex-custom",
      model_providers: {
        "paseo:codex-custom": expect.objectContaining({
          base_url: "https://custom-relay.example.com/v1",
        }),
        "codex-custom": expect.objectContaining({
          base_url: "https://custom-relay.example.com/v1",
        }),
      },
    });
  });

  test("namespaces provider ids that collide with Codex built-ins", async () => {
    // `ollama` is a reserved Codex provider id: without namespacing, Codex rejects
    // the generated config outright and the agent never starts.
    const capturedRequests = await runCustomCodexProviderTurn("ollama", "https://ollama.com");

    expect(capturedThreadStartConfig(capturedRequests)).toEqual({
      model_provider: "paseo:ollama",
      model_providers: {
        "paseo:ollama": expect.objectContaining({
          base_url: "https://ollama.com/v1",
        }),
      },
    });
  });

  test("resumeSession does not replace a persisted Codex thread when app-server resume fails", async () => {
    const threadRequests: string[] = [];
    const appServer = createFakeCodexAppServer({
      "thread/loaded/list": () => {
        threadRequests.push("thread/loaded/list");
        return { data: [] };
      },
      "thread/resume": () => {
        threadRequests.push("thread/resume");
        return Promise.reject(new Error("no tool-call found for thread id archived-thread-id"));
      },
      "thread/start": () => {
        threadRequests.push("thread/start");
        return { thread: { id: "replacement-empty-thread-id" } };
      },
      "thread/read": () => {
        threadRequests.push("thread/read");
        return { thread: { turns: [] } };
      },
      getUserSavedConfig: () => {
        threadRequests.push("getUserSavedConfig");
        return { config: {} };
      },
      "config/read": () => {
        threadRequests.push("config/read");
        return { config: {} };
      },
      "model/list": () => {
        threadRequests.push("model/list");
        return {
          data: [{ id: "gpt-5.4", isDefault: true, defaultReasoningEffort: "medium" }],
        };
      },
    });
    const provider = createProviderWithFakeAppServer(appServer);

    const outcome = await Promise.race([
      provider
        .resumeSession({
          sessionId: "archived-thread-id",
          metadata: {
            cwd: "/tmp/codex-question-test",
            modeId: "auto",
            model: "gpt-5.4",
          },
        })
        .then(
          () => "resolved" as const,
          (error) => {
            expect(error).toBeInstanceOf(Error);
            expect((error as Error).message).toContain(
              "no tool-call found for thread id archived-thread-id",
            );
            return "rejected" as const;
          },
        ),
      new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 500)),
    ]);

    if (outcome === "timed_out") {
      appServer.child.kill("SIGTERM");
      throw new Error(`resumeSession timed out; thread requests: ${threadRequests.join(", ")}`);
    }

    expect(threadRequests).toEqual([
      "model/list",
      "config/read",
      "thread/loaded/list",
      "thread/resume",
    ]);
    expect(outcome).toBe("rejected");
    appServer.assertNoErrors();
  });

  test("lists repo skills using WorkspaceGitService repo-root resolution", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "codex-skills-"));
    const cwd = path.join(tempDir, "repo", "packages", "app");
    const repoSkillDir = path.join(tempDir, "repo", ".codex", "skills", "shipper");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(repoSkillDir, { recursive: true });
    writeFileSync(
      path.join(repoSkillDir, "SKILL.md"),
      "---\nname: shipper\ndescription: Ship changes carefully.\n---\n",
    );
    const workspaceGitService = {
      resolveRepoRoot: vi.fn().mockResolvedValue(path.join(tempDir, "repo")),
    };

    try {
      await expect(
        listCodexSkills(cwd, path.join(tempDir, "codex-home"), workspaceGitService),
      ).resolves.toContainEqual({
        name: "shipper",
        description: "Ship changes carefully.",
        argumentHint: "",
        kind: "skill",
      });
      expect(workspaceGitService.resolveRepoRoot).toHaveBeenCalledWith(cwd);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("a derived codex profile discovers repo skills through the registry's WorkspaceGitService", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "codex-derived-skills-"));
    const repoRoot = path.join(tempDir, "repo");
    const cwd = path.join(repoRoot, "packages", "app");
    const skillDir = path.join(repoRoot, ".codex", "skills", "derived-shipper");
    const fakeAppServerPath = path.join(tempDir, "fake-codex-app-server.cjs");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: derived-shipper\ndescription: Ship from a derived profile.\n---\n",
    );
    // Codex's own skills/list fails, so the client falls back to filesystem discovery.
    writeFileSync(
      fakeAppServerPath,
      `
if (process.argv.includes("--version")) {
  console.log("codex-cli 0.128.0");
  process.exit(0);
}
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString();
  for (;;) {
    const newlineIndex = buffer.indexOf("\\n");
    if (newlineIndex === -1) break;
    const line = buffer.slice(0, newlineIndex).trim();
    buffer = buffer.slice(newlineIndex + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    const reply =
      message.method === "skills/list"
        ? { id: message.id, error: { message: "skills unavailable" } }
        : { id: message.id, result: message.method === "model/list" || message.method === "collaborationMode/list" ? { data: [] } : {} };
    process.stdout.write(JSON.stringify(reply) + "\\n");
  }
});
`,
    );

    try {
      const registry = buildProviderRegistry(createTestLogger(), {
        workspaceGitService: { resolveRepoRoot: async () => repoRoot },
        providerOverrides: {
          "codex-work": {
            extends: "codex",
            label: "Codex Work",
            command: [process.execPath, fakeAppServerPath],
            env: { CODEX_HOME: path.join(tempDir, "codex-home") },
          },
        },
      });
      const session = await registry["codex-work"]
        .createClient(createTestLogger())
        .createSession(createConfig({ cwd, provider: "codex-work" }));

      try {
        await expect(session.listCommands!()).resolves.toContainEqual({
          name: "derived-shipper",
          description: "Ship from a derived profile.",
          argumentHint: "",
          kind: "skill",
        });
      } finally {
        await session.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  const logger = createTestLogger();

  test("extracts context window usage from snake_case token payloads", () => {
    expect(
      toAgentUsage({
        model_context_window: 200000,
        last: {
          total_tokens: 50000,
          inputTokens: 30000,
          cachedInputTokens: 5000,
          outputTokens: 15000,
        },
      }),
    ).toEqual({
      inputTokens: 30000,
      cachedInputTokens: 5000,
      outputTokens: 15000,
      contextWindowMaxTokens: 200000,
      contextWindowUsedTokens: 50000,
    });
  });

  test("extracts context window usage from camelCase token payloads", () => {
    expect(
      toAgentUsage({
        modelContextWindow: 200000,
        last: {
          totalTokens: 50000,
          inputTokens: 30000,
          cachedInputTokens: 5000,
          outputTokens: 15000,
        },
      }),
    ).toEqual({
      inputTokens: 30000,
      cachedInputTokens: 5000,
      outputTokens: 15000,
      contextWindowMaxTokens: 200000,
      contextWindowUsedTokens: 50000,
    });
  });

  test("keeps existing usage behavior when context window fields are missing", () => {
    expect(
      toAgentUsage({
        last: {
          inputTokens: 30000,
          cachedInputTokens: 5000,
          outputTokens: 15000,
        },
      }),
    ).toEqual({
      inputTokens: 30000,
      cachedInputTokens: 5000,
      outputTokens: 15000,
    });
  });

  test("excludes invalid context window values", () => {
    expect(
      toAgentUsage({
        model_context_window: Number.NaN,
        modelContextWindow: "200000",
        last: {
          total_tokens: Number.NaN,
          totalTokens: "50000",
          inputTokens: 30000,
          cachedInputTokens: 5000,
          outputTokens: 15000,
        },
      }),
    ).toEqual({
      inputTokens: 30000,
      cachedInputTokens: 5000,
      outputTokens: 15000,
    });
  });

  test("normalizes raw output schemas for Codex structured outputs", () => {
    const input = {
      type: "object",
      properties: {
        findings: {
          type: "array",
          items: {
            type: "object",
            properties: {
              severity: { type: "string" },
              summary: { type: "string" },
            },
            required: ["severity"],
          },
        },
        overall: { type: "string" },
      },
      required: ["overall"],
    };

    const normalized = normalizeCodexOutputSchema(input);

    expect(normalized).toEqual({
      type: "object",
      properties: {
        findings: {
          type: "array",
          items: {
            type: "object",
            properties: {
              severity: { type: "string" },
              summary: { type: "string" },
            },
            required: ["severity", "summary"],
            additionalProperties: false,
          },
        },
        overall: { type: "string" },
      },
      required: ["overall", "findings"],
      additionalProperties: false,
    });
    expect(input).toEqual({
      type: "object",
      properties: {
        findings: {
          type: "array",
          items: {
            type: "object",
            properties: {
              severity: { type: "string" },
              summary: { type: "string" },
            },
            required: ["severity"],
          },
        },
        overall: { type: "string" },
      },
      required: ["overall"],
    });
  });

  test("keeps an output field named properties as a field", () => {
    const input = {
      type: "object",
      properties: { properties: { type: "string" } },
      required: ["properties"],
      additionalProperties: false,
    };

    expect(normalizeCodexOutputSchema(input)).toEqual(input);
  });

  test("normalizes schemas under keywords and leaves literal values alone", () => {
    const literal = { type: "object", properties: { type: "string" } };
    const input = {
      type: "object",
      properties: {
        result: { $ref: "#/$defs/result" },
        choice: { anyOf: [{ type: "object", properties: { id: { type: "string" } } }] },
      },
      $defs: {
        properties: { type: "string" },
        result: {
          type: "object",
          properties: { value: { type: "string" } },
          default: literal,
          examples: [literal],
          enum: [literal],
          const: literal,
        },
      },
    };

    expect(normalizeCodexOutputSchema(input)).toEqual({
      type: "object",
      properties: {
        result: { $ref: "#/$defs/result" },
        choice: {
          anyOf: [
            {
              type: "object",
              properties: { id: { type: "string" } },
              required: ["id"],
              additionalProperties: false,
            },
          ],
        },
      },
      required: ["result", "choice"],
      additionalProperties: false,
      $defs: {
        properties: { type: "string" },
        result: {
          type: "object",
          properties: { value: { type: "string" } },
          default: literal,
          examples: [literal],
          enum: [literal],
          const: literal,
          required: ["value"],
          additionalProperties: false,
        },
      },
    });
  });

  test("passes a normalized output schema to turn/start", async () => {
    const session = createSession();
    const request = vi.fn(async (method: string) => {
      if (method === "thread/loaded/list") {
        return { data: ["test-thread"] };
      }
      if (method === "turn/start") {
        return {};
      }
      throw new Error(`Unexpected request: ${method}`);
    });

    session.activeForegroundTurnId = null;
    session.client = createStub<CodexClientLike>({ request });

    await session.startTurn("Return JSON", {
      outputSchema: {
        type: "object",
        properties: {
          summary: { type: "string" },
        },
      },
    });

    const turnStartCall = request.mock.calls.find(([method]) => method === "turn/start");
    expect(turnStartCall?.[1]).toEqual(
      expect.objectContaining({
        outputSchema: {
          type: "object",
          properties: {
            summary: { type: "string" },
          },
          required: ["summary"],
          additionalProperties: false,
        },
      }),
    );
  });

  test("resolves Codex skill slash commands into app-server skill input", async () => {
    const session = createSession();
    const request = vi.fn(async (method: string) => {
      if (method === "skills/list") {
        return {
          data: [
            {
              cwd: "/tmp/codex-question-test",
              skills: [
                {
                  name: "paseo-implement",
                  description: "Execute an existing Paseo plan.",
                  path: "/tmp/skills/paseo-implement/SKILL.md",
                },
              ],
              errors: [],
            },
          ],
        };
      }
      if (method === "thread/loaded/list") {
        return { data: ["test-thread"] };
      }
      if (method === "turn/start") {
        return {};
      }
      throw new Error(`Unexpected request: ${method}`);
    });

    session.activeForegroundTurnId = null;
    session.client = createStub<CodexClientLike>({ request });

    await session.startTurn("/paseo-implement in a worktree, remember to use Claude for the UI");

    const turnStartCall = request.mock.calls.find(([method]) => method === "turn/start");
    expect(turnStartCall?.[1]).toEqual(
      expect.objectContaining({
        input: [
          {
            type: "skill",
            name: "paseo-implement",
            path: "/tmp/skills/paseo-implement/SKILL.md",
          },
          {
            type: "text",
            text: "$paseo-implement in a worktree, remember to use Claude for the UI",
            text_elements: [],
          },
        ],
      }),
    );
  });

  test("resolves inline, repeated, and punctuated Codex skill mentions into app-server skill input", async () => {
    const appServer = createFakeCodexAppServer({
      "skills/list": () => ({
        data: [
          {
            cwd: "/workspace/project",
            skills: [
              {
                name: "marker-skill",
                description: "Marker skill.",
                path: "/workspace/skills/marker-skill/SKILL.md",
              },
              {
                name: "second-skill",
                description: "Second skill.",
                path: "/workspace/skills/second-skill/SKILL.md",
              },
            ],
            errors: [],
          },
        ],
      }),
    });
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );
    try {
      await session.startTurn(
        "Answer briefly using /marker-skill, then /second-skill. Re-check /marker-skill!",
      );

      const turnStart = appServer.requests().find((request) => request.method === "turn/start");
      expect(turnStart?.params).toEqual(
        expect.objectContaining({
          input: [
            {
              type: "skill",
              name: "marker-skill",
              path: "/workspace/skills/marker-skill/SKILL.md",
            },
            {
              type: "skill",
              name: "second-skill",
              path: "/workspace/skills/second-skill/SKILL.md",
            },
            {
              type: "text",
              text: "Answer briefly using $marker-skill, then $second-skill. Re-check $marker-skill!",
              text_elements: [],
            },
          ],
        }),
      );
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("resolves Codex skill mentions in prompts carrying attachments without touching chat_history or attachment text", async () => {
    const appServer = createFakeCodexAppServer({
      "skills/list": () => ({
        data: [
          {
            cwd: "/workspace/project",
            skills: [
              {
                name: "marker-skill",
                description: "Marker skill.",
                path: "/workspace/skills/marker-skill/SKILL.md",
              },
              {
                name: "history-skill",
                description: "History skill.",
                path: "/workspace/skills/history-skill/SKILL.md",
              },
            ],
            errors: [],
          },
        ],
      }),
    });
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );
    try {
      await session.startTurn([
        {
          type: "text",
          mimeType: "text/plain",
          contextKind: "chat_history",
          text: "Previous conversation mentioned /history-skill",
        },
        {
          type: "text",
          text: "/marker-skill inspect this screenshot",
        },
        {
          type: "image",
          mimeType: "image/png",
          data: ONE_BY_ONE_PNG_BASE64,
        },
        {
          type: "text",
          mimeType: "text/plain",
          title: "Snippet",
          text: "Attached note mentioning /history-skill",
        },
      ]);

      const turnStart = appServer.requests().find((request) => request.method === "turn/start");
      const input = (turnStart?.params as { input?: Array<Record<string, unknown>> })?.input ?? [];
      const localImage = input.find((item) => item.type === "localImage");
      try {
        expect(input).toEqual([
          {
            type: "skill",
            name: "marker-skill",
            path: "/workspace/skills/marker-skill/SKILL.md",
          },
          {
            type: "text",
            text: "Previous conversation mentioned /history-skill",
            text_elements: [],
          },
          {
            type: "text",
            text: "$marker-skill inspect this screenshot",
            text_elements: [],
          },
          {
            type: "localImage",
            path: expect.any(String),
          },
          {
            type: "text",
            text: "Attached note mentioning /history-skill",
            text_elements: [],
          },
        ]);
        appServer.assertNoErrors();
      } finally {
        if (typeof localImage?.path === "string") {
          rmSync(localImage.path, { force: true });
        }
      }
    } finally {
      await session.close();
    }
  });

  test("leaves file paths like /docs/api.md untouched and skips skills/list when no mention candidate exists", async () => {
    const appServer = createFakeCodexAppServer({
      "skills/list": () => ({
        data: [
          {
            cwd: "/workspace/project",
            skills: [
              {
                name: "docs",
                description: "Docs skill.",
                path: "/workspace/skills/docs/SKILL.md",
              },
            ],
            errors: [],
          },
        ],
      }),
    });
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );
    try {
      await session.connect();
      const skillListsBeforeTurn = appServer
        .requests()
        .filter((request) => request.method === "skills/list").length;

      await session.startTurn("Check /docs/api.md before replying.");

      expect(
        appServer.requests().filter((request) => request.method === "skills/list").length,
      ).toBe(skillListsBeforeTurn);
      const turnStart = appServer.requests().find((request) => request.method === "turn/start");
      expect(turnStart?.params).toEqual(
        expect.objectContaining({
          input: [
            {
              type: "text",
              text: "Check /docs/api.md before replying.",
              text_elements: [],
            },
          ],
        }),
      );
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("does not resolve disabled Codex skills mentioned inline", async () => {
    const appServer = createFakeCodexAppServer({
      "skills/list": () => ({
        data: [
          {
            cwd: "/workspace/project",
            skills: [
              {
                name: "disabled-skill",
                description: "Disabled skill.",
                path: "/workspace/skills/disabled-skill/SKILL.md",
                enabled: false,
              },
            ],
            errors: [],
          },
        ],
      }),
    });
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );
    try {
      await session.startTurn("Use /disabled-skill please.");

      const turnStart = appServer.requests().find((request) => request.method === "turn/start");
      expect(turnStart?.params).toEqual(
        expect.objectContaining({
          input: [
            {
              type: "text",
              text: "Use /disabled-skill please.",
              text_elements: [],
            },
          ],
        }),
      );
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("resolves Codex skill mentions in /prompts:* arguments while keeping saved template text literal", async () => {
    const codexHome = await mkdtemp(path.join(tmpdir(), "codex-custom-prompt-skill-"));
    mkdirSync(path.join(codexHome, "prompts"), { recursive: true });
    writeFileSync(
      path.join(codexHome, "prompts", "review.md"),
      "---\ndescription: Review with args\n---\n\nKeep /docs literal and review: $ARGUMENTS\n",
      "utf8",
    );
    const appServer = createFakeCodexAppServer({
      "skills/list": () => ({
        data: [
          {
            cwd: "/workspace/project",
            skills: [
              {
                name: "marker-skill",
                description: "Marker skill.",
                path: "/workspace/skills/marker-skill/SKILL.md",
              },
              {
                name: "docs",
                description: "Docs skill.",
                path: "/workspace/skills/docs/SKILL.md",
              },
            ],
            errors: [],
          },
        ],
      }),
    });
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
      { codexHome },
    );
    try {
      await session.startTurn("/prompts:review Use /marker-skill.");

      const turnStart = appServer.requests().find((request) => request.method === "turn/start");
      expect(turnStart?.params).toEqual(
        expect.objectContaining({
          input: [
            {
              type: "skill",
              name: "marker-skill",
              path: "/workspace/skills/marker-skill/SKILL.md",
            },
            {
              type: "text",
              text: expect.stringContaining("Keep /docs literal and review: Use $marker-skill."),
              text_elements: [],
            },
          ],
        }),
      );
      appServer.assertNoErrors();
    } finally {
      await session.close();
      rmSync(codexHome, { recursive: true, force: true });
    }
  });

  test("lists project skill commands when app-server receives the project cwd in cwds", async () => {
    const commands = await listCommandsFromFakeCodex([
      {
        name: "project-skill-discovery-regression",
        description: "A skill discovered from this project.",
        path: "/tmp/codex-question-test/.agents/skills/project-skill-discovery-regression/SKILL.md",
      },
    ]);

    // This wrapped CLI predates support for goals.
    expect(commands.map((command) => command.name)).not.toContain("goal");
    expect(commands).toContainEqual({
      name: "project-skill-discovery-regression",
      description: "A skill discovered from this project.",
      argumentHint: "",
      kind: "skill",
    });
  });

  test("lists custom prompts from the CODEX_HOME a custom provider runs Codex with", async () => {
    await expect(listPromptCommandsFromCustomCodexHome()).resolves.toEqual([
      "prompts:probe-profile",
    ]);
  });

  test("runs a custom prompt from the CODEX_HOME a custom provider runs Codex with", async () => {
    const records = await runPromptFromCustomCodexHome("/prompts:probe-profile");

    expect(records.find((record) => record.kind === "env")?.CODEX_HOME).toMatch(
      /provider-codex-home$/,
    );
    const turnStart = records.find((record) => record.method === "turn/start");
    expect(JSON.stringify(turnStart?.params)).toContain("from the provider home");
  });

  test("inserts custom prompt arguments literally", async () => {
    await expect(
      expandCustomPrompt("Implement this exact request: $ARGUMENTS", "Preserve $1 unchanged"),
    ).resolves.toBe("Implement this exact request: Preserve $1 unchanged");
    await expect(
      expandCustomPrompt("Treat this as literal replacement text: $VALUE.", 'VALUE="$&"'),
    ).resolves.toBe("Treat this as literal replacement text: $&.");
    await expect(expandCustomPrompt("$1 then $2", '"$2" two')).resolves.toBe("$2 then two");
    await expect(expandCustomPrompt("$A and $B", 'A="$B" B=b')).resolves.toBe("$B and b");
    await expect(
      expandCustomPrompt("$ARGUMENTS", "keep __CODEX_DOLLAR_PLACEHOLDER__ as typed"),
    ).resolves.toBe("keep __CODEX_DOLLAR_PLACEHOLDER__ as typed");
  });

  test("expands custom prompt placeholders and escapes", async () => {
    await expect(
      expandCustomPrompt("$1/$2 $NAME costs $$5, all: $ARGUMENTS, $MISSING", "one NAME=n two"),
    ).resolves.toBe("one/two n costs $5, all: one NAME=n two, $MISSING");
    await expect(
      expandCustomPrompt("$$ARGUMENTS $$1 $$NAME $9|$NAME_SUFFIX", "first NAME=value"),
    ).resolves.toBe("$ARGUMENTS $1 $NAME |$NAME_SUFFIX");
  });

  test("deduplicates Codex skill slash commands returned from multiple skill roots", async () => {
    const commands = await listCommandsFromFakeCodex([
      {
        name: "paseo",
        description: "Shared orchestration skill.",
        path: "/Users/test/.agents/skills/paseo/SKILL.md",
      },
      {
        name: "paseo",
        description: "Shared orchestration skill.",
        path: "/Users/test/.codex/skills/paseo/SKILL.md",
      },
    ]);

    expect(commands.filter((command) => command.name === "paseo")).toEqual([
      {
        name: "paseo",
        description: "Shared orchestration skill.",
        argumentHint: "",
        kind: "skill",
      },
    ]);
  });

  test("omits disabled Codex skills from slash commands", async () => {
    const commands = await listCommandsFromFakeCodex([
      {
        name: "enabled-skill",
        description: "An enabled skill.",
        path: "/tmp/skills/enabled-skill/SKILL.md",
        enabled: true,
      },
      {
        name: "disabled-skill",
        description: "A disabled skill.",
        path: "/tmp/skills/disabled-skill/SKILL.md",
        enabled: false,
      },
      {
        name: "legacy-skill",
        description: "Skill without enabled field (older Codex).",
        path: "/tmp/skills/legacy-skill/SKILL.md",
      },
    ]);

    const skillCommands = commands.filter((command) => command.kind === "skill");
    expect(skillCommands.map((command) => command.name).sort()).toEqual([
      "enabled-skill",
      "legacy-skill",
    ]);
    expect(skillCommands.find((command) => command.name === "disabled-skill")).toBeUndefined();
  });

  test("does not rediscover disabled Codex skills through filesystem fallback", async () => {
    const commands = await listCommandsFromFakeCodex(
      [
        {
          name: "disabled-skill",
          description: "A disabled skill.",
          path: "/tmp/skills/disabled-skill/SKILL.md",
          enabled: false,
        },
      ],
      [{ name: "disabled-skill", description: "A disabled skill." }],
    );

    expect(commands).not.toContainEqual(
      expect.objectContaining({ name: "disabled-skill", kind: "skill" }),
    );
  });

  test("maps image prompt blocks to Codex localImage input", async () => {
    const input = await codexAppServerTurnInputFromPrompt(
      [
        { type: "text", text: "hello" },
        { type: "image", mimeType: "image/png", data: ONE_BY_ONE_PNG_BASE64 },
      ],
      logger,
    );
    const localImage = input.find((item) => (item as { type?: string })?.type === "localImage") as
      | { type: "localImage"; path?: string }
      | undefined;
    expect(localImage?.path).toBeTypeOf("string");
    if (localImage?.path) {
      expect(existsSync(localImage.path)).toBe(true);
      rmSync(localImage.path, { force: true });
    }
  });

  test("maps github_pr prompt attachments to Codex text input", async () => {
    const input = await codexAppServerTurnInputFromPrompt(
      [
        {
          type: "github_pr",
          mimeType: "application/github-pr",
          number: 123,
          title: "Fix race in worktree setup",
          url: "https://github.com/getpaseo/paseo/pull/123",
          body: "Review body",
          baseRefName: "main",
          headRefName: "fix/worktree-race",
        },
      ],
      logger,
    );

    expect(input).toEqual([
      {
        type: "text",
        text_elements: [],
        text: expect.stringContaining("GitHub PR #123: Fix race in worktree setup"),
      },
    ]);
  });

  test("passes Codex skill prompt blocks through to Codex app-server input", async () => {
    const input = await codexAppServerTurnInputFromPrompt(
      [
        { type: "skill", name: "fix-build", path: "/tmp/skills/fix-build/SKILL.md" },
        { type: "text", text: "keep this build moving" },
      ],
      logger,
    );

    expect(input).toEqual([
      { type: "skill", name: "fix-build", path: "/tmp/skills/fix-build/SKILL.md" },
      { type: "text", text: "keep this build moving", text_elements: [] },
    ]);
  });

  test("separates Codex text prompts from rendered attachment text", async () => {
    const input = await codexAppServerTurnInputFromPrompt(
      [
        { type: "text", text: "Please review this" },
        {
          type: "github_issue",
          mimeType: "application/github-issue",
          number: 456,
          title: "Attachment spacing",
          url: "https://github.com/getpaseo/paseo/issues/456",
        },
      ],
      logger,
    );

    expect(input).toEqual([
      { type: "text", text: "Please review this", text_elements: [] },
      {
        type: "text",
        text: expect.stringMatching(/^\n\nGitHub Issue #456: Attachment spacing/),
        text_elements: [],
      },
    ]);
  });

  test("does not prefix Codex attachment-only prompts with a blank line", async () => {
    const input = await codexAppServerTurnInputFromPrompt(
      [
        {
          type: "github_issue",
          mimeType: "application/github-issue",
          number: 456,
          title: "Attachment spacing",
          url: "https://github.com/getpaseo/paseo/issues/456",
        },
      ],
      logger,
    );

    expect(input).toEqual([
      {
        type: "text",
        text: expect.stringMatching(/^GitHub Issue #456: Attachment spacing/),
        text_elements: [],
      },
    ]);
  });

  test("maps patch notifications with array-style changes and alias diff keys", () => {
    const item = mapCodexPatchNotificationToToolCall({
      callId: "patch-array-alias",
      changes: [
        {
          path: "/tmp/repo/src/array-alias.ts",
          kind: "modify",
          unified_diff: "@@\n-old\n+new\n",
        },
      ],
      cwd: "/tmp/repo",
      running: false,
    });

    expect(item.detail.type).toBe("edit");
    if (item.detail.type === "edit") {
      expect(item.detail.filePath).toBe("src/array-alias.ts");
      expect(item.detail.unifiedDiff).toContain("-old");
      expect(item.detail.unifiedDiff).toContain("+new");
      expect(item.detail.newString).toBeUndefined();
    }
  });

  test.each([
    ["patch_apply_begin", undefined, "running", null],
    ["patch_apply_end", true, "completed", null],
    ["patch_apply_end", false, "failed", { message: "Cannot apply patch" }],
  ] as const)(
    "maps both files from legacy %s notifications (success: %s)",
    async (type, success, status, error) => {
      const appServer = createFakeCodexAppServer();
      const session = new CodexAppServerAgentSession(
        createConfig({ cwd: "/tmp/repo" }),
        null,
        createTestLogger(),
        async () => appServer.child,
      );
      try {
        await session.connect();
        const nextTimelineItem = waitForNextTimelineItem(session);
        appServer.child.stdout.write(
          `${JSON.stringify({
            method: `codex/event/${type}`,
            params: {
              conversationId: "thread-1",
              msg: {
                type,
                call_id: "patch-array-alias",
                changes: [
                  {
                    path: "/tmp/repo/src/array-alias.ts",
                    kind: "modify",
                    unified_diff: "@@\n-old\n+new\n",
                  },
                  {
                    path: "/tmp/repo/src/second.ts",
                    kind: "modify",
                    unified_diff: "@@\n-before\n+after\n",
                  },
                ],
                success,
                stderr: "Cannot apply patch",
              },
            },
          })}\n`,
        );

        await expect(nextTimelineItem).resolves.toEqual({
          type: "timeline",
          provider: "codex",
          item: {
            type: "tool_call",
            callId: "patch-array-alias",
            name: "apply_patch",
            status,
            error,
            detail: {
              type: "edit",
              filePath: "src/array-alias.ts",
              unifiedDiff: [
                "diff --git a/src/array-alias.ts b/src/array-alias.ts",
                "--- a/src/array-alias.ts",
                "+++ b/src/array-alias.ts",
                "@@",
                "-old",
                "+new",
                "",
                "diff --git a/src/second.ts b/src/second.ts",
                "--- a/src/second.ts",
                "+++ b/src/second.ts",
                "@@",
                "-before",
                "+after",
              ].join("\n"),
            },
          },
        });
        appServer.assertNoErrors();
      } finally {
        await session.close();
      }
    },
  );

  test("maps Codex plan markdown to a synthetic plan tool call", () => {
    const item = mapCodexPlanToToolCall({
      callId: "plan-turn-1",
      text: "### Login Screen\n- Build layout\n- Add validation",
    });

    expect(item).toEqual({
      type: "tool_call",
      callId: "plan-turn-1",
      name: "plan",
      status: "completed",
      error: null,
      detail: {
        type: "plan",
        text: "### Login Screen\n- Build layout\n- Add validation",
      },
    });
  });

  test("maps patch notifications with object-style single change payloads", () => {
    const item = mapCodexPatchNotificationToToolCall({
      callId: "patch-object-single",
      changes: {
        path: "/tmp/repo/src/object-single.ts",
        kind: "modify",
        patch: "@@\n-before\n+after\n",
      },
      cwd: "/tmp/repo",
      running: false,
    });

    expect(item.detail.type).toBe("edit");
    if (item.detail.type === "edit") {
      expect(item.detail.filePath).toBe("src/object-single.ts");
      expect(item.detail.unifiedDiff).toContain("-before");
      expect(item.detail.unifiedDiff).toContain("+after");
      expect(item.detail.newString).toBeUndefined();
    }
  });

  test("maps patch notifications with file_path aliases in array-style changes", () => {
    const item = mapCodexPatchNotificationToToolCall({
      callId: "patch-array-file-path",
      changes: [
        {
          file_path: "/tmp/repo/src/alias-path.ts",
          type: "modify",
          diff: "@@\n-before\n+after\n",
        },
      ],
      cwd: "/tmp/repo",
      running: false,
    });

    expect(item.detail.type).toBe("edit");
    if (item.detail.type === "edit") {
      expect(item.detail.filePath).toBe("src/alias-path.ts");
      expect(item.detail.unifiedDiff).toContain("-before");
      expect(item.detail.unifiedDiff).toContain("+after");
      expect(item.detail.newString).toBeUndefined();
    }
  });

  test("builds app-server env from launch-context env overrides", () => {
    const launchContext: AgentLaunchContext = {
      env: {
        PASEO_AGENT_ID: "00000000-0000-4000-8000-000000000301",
        PASEO_TEST_FLAG: "codex-launch-value",
      },
    };
    const env = buildCodexAppServerEnv(
      {
        env: {
          PASEO_AGENT_ID: "runtime-value",
          PASEO_TEST_FLAG: "runtime-test-value",
        },
      },
      launchContext.env,
    );

    expect(env.PASEO_AGENT_ID).toBe(launchContext.env?.PASEO_AGENT_ID);
    expect(env.PASEO_TEST_FLAG).toBe(launchContext.env?.PASEO_TEST_FLAG);
  });

  test("projects request_user_input into a question permission and running timeline tool call", () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    void asInternals(session).handleToolApprovalRequest({
      itemId: "call-question-1",
      threadId: "thread-1",
      turnId: "turn-1",
      questions: [
        {
          id: "favorite_drink",
          header: "Drink",
          question: "Which drink do you want?",
          options: [{ label: "Coffee", description: "Default" }, { label: "Tea" }],
        },
      ],
    });

    expect(events).toEqual([
      {
        type: "timeline",
        provider: "codex",
        turnId: "test-turn",
        item: {
          type: "tool_call",
          callId: "call-question-1",
          name: "request_user_input",
          status: "running",
          error: null,
          detail: {
            type: "plain_text",
            text: "Drink: Which drink do you want?\nOptions: Coffee, Tea",
            icon: "brain",
          },
          metadata: {
            questions: [
              {
                id: "favorite_drink",
                header: "Drink",
                question: "Which drink do you want?",
                options: [{ label: "Coffee", description: "Default" }, { label: "Tea" }],
              },
            ],
          },
        },
      },
      {
        type: "permission_requested",
        provider: "codex",
        turnId: "test-turn",
        request: {
          id: "permission-call-question-1",
          provider: "codex",
          name: "request_user_input",
          kind: "question",
          title: "Question",
          detail: {
            type: "plain_text",
            text: "Drink: Which drink do you want?\nOptions: Coffee, Tea",
            icon: "brain",
          },
          input: {
            questions: [
              {
                id: "favorite_drink",
                header: "Drink",
                question: "Which drink do you want?",
                options: [{ label: "Coffee", description: "Default" }, { label: "Tea" }],
              },
            ],
          },
          metadata: {
            itemId: "call-question-1",
            threadId: "thread-1",
            turnId: "turn-1",
            questions: [
              {
                id: "favorite_drink",
                header: "Drink",
                question: "Which drink do you want?",
                options: [{ label: "Coffee", description: "Default" }, { label: "Tea" }],
              },
            ],
          },
        },
      },
    ]);
  });

  test("converts Codex collab agent notifications through the normal timeline path", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("item/started", {
      threadId: "test-thread",
      item: {
        type: "collabAgentToolCall",
        id: "call-sub-agent-normal-path",
        tool: "spawnAgent",
        status: "inProgress",
        prompt: "Inspect the stream path.",
        receiverThreadIds: [],
        agentsStates: {},
      },
    });

    expect(events).toEqual([
      {
        type: "timeline",
        provider: "codex",
        turnId: "test-turn",
        item: {
          type: "tool_call",
          callId: "call-sub-agent-normal-path",
          name: "Sub-agent",
          status: "running",
          error: null,
          detail: {
            type: "sub_agent",
            subAgentType: "Sub-agent",
            description: "Inspect the stream path.",
            log: "",
            actions: [],
          },
        },
      },
    ]);
  });

  test("keeps child-thread Codex activity out of the parent sub-agent card", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("item/completed", {
      threadId: "test-thread",
      item: {
        type: "collabAgentToolCall",
        id: "call-sub-agent-child-activity",
        tool: "spawnAgent",
        status: "completed",
        prompt: "Report findings.",
        receiverThreadIds: ["child-thread-1"],
        agentsStates: {
          "child-thread-1": { status: "pendingInit", message: null },
        },
      },
    });
    await asInternals(session).handleNotification("item/agentMessage/delta", {
      threadId: "child-thread-1",
      itemId: "child-message-1",
      delta: "Found",
    });
    await asInternals(session).handleNotification("item/completed", {
      threadId: "child-thread-1",
      item: {
        type: "agentMessage",
        id: "child-message-1",
        text: "Found the path.",
      },
    });
    await asInternals(session).handleNotification("turn/completed", {
      threadId: "child-thread-1",
      turn: { status: "completed" },
    });

    const timelineEvents = events.filter((event) => event.type === "timeline");
    expect(timelineEvents.every((event) => event.item.type === "tool_call")).toBe(true);
    const finalItem = timelineEvents.at(-1)?.item;
    expect(finalItem).toMatchObject({
      type: "tool_call",
      callId: "call-sub-agent-child-activity",
      name: "Sub-agent",
      status: "completed",
      detail: {
        type: "sub_agent",
        subAgentType: "Sub-agent",
        description: "Report findings.",
        log: "",
        actions: [],
      },
    });

    const providerEvents = events.flatMap((event) =>
      event.type === "provider_subagent" ? [event.event] : [],
    );
    expect(providerEvents).toContainEqual(
      expect.objectContaining({
        type: "upsert",
        id: "child-thread-1",
        description: "Report findings.",
      }),
    );
    expect(providerEvents).toContainEqual({
      type: "timeline",
      id: "child-thread-1",
      item: {
        type: "assistant_message",
        messageId: "child-message-1",
        text: "Found",
      },
    });
    expect(providerEvents).toContainEqual({
      type: "timeline",
      id: "child-thread-1",
      item: {
        type: "assistant_message",
        messageId: "child-message-1",
        text: " the path.",
      },
    });
    expect(providerEvents.at(-1)).toMatchObject({
      type: "upsert",
      id: "child-thread-1",
      status: "completed",
    });
  });

  test("keeps a settled child completed until Codex starts another child turn", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    try {
      const resultPromise = session.run("Delegate the investigation.");
      await appServer.waitForTurnStart();

      appServer.startsSubAgent({
        callId: "call-settled-child",
        threadId: "settled-child-thread",
        agentPath: "/root/settled-child",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.completeTurn({ threadId: "settled-child-thread" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.says({
        threadId: "settled-child-thread",
        itemId: "late-child-message",
        text: "Late trailing output.",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));

      const providerUpserts = events.flatMap((event) =>
        event.type === "provider_subagent" && event.event.type === "upsert" ? [event.event] : [],
      );
      expect(providerUpserts.at(-1)).toMatchObject({
        id: "settled-child-thread",
        status: "completed",
      });
      expect(events.findLast((event) => event.type === "timeline")).toMatchObject({
        type: "timeline",
        item: { callId: "call-settled-child", status: "completed" },
      });

      appServer.completesSubAgentActivity({
        callId: "late-child-interaction",
        threadId: "settled-child-thread",
        agentPath: "/root/settled-child",
        kind: "interacted",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(
        events.findLast(
          (event) => event.type === "provider_subagent" && event.event.type === "upsert",
        ),
      ).toMatchObject({ event: { id: "settled-child-thread", status: "completed" } });

      appServer.startsTurn({
        threadId: "settled-child-thread",
        turnId: "next-child-turn",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(
        events.findLast(
          (event) => event.type === "provider_subagent" && event.event.type === "upsert",
        ),
      ).toMatchObject({ event: { id: "settled-child-thread", status: "running" } });

      appServer.completeTurn({ threadId: "settled-child-thread" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.completeTurn();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await resultPromise;
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("updates a registered child with its later native activity name", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("item/completed", {
      threadId: "test-thread",
      item: {
        type: "collabAgentToolCall",
        id: "call-native-name-later",
        tool: "spawnAgent",
        status: "completed",
        prompt: "Inspect the repository.",
        receiverThreadIds: ["child-native-name-later"],
        agentsStates: {
          "child-native-name-later": { status: "pendingInit", message: null },
        },
      },
    });
    await asInternals(session).handleNotification("item/started", {
      threadId: "test-thread",
      item: {
        type: "subAgentActivity",
        id: "activity-native-name-later",
        kind: "started",
        agentThreadId: "child-native-name-later",
        agentPath: "/root/research/investigator",
      },
    });

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "provider_subagent",
        provider: "codex",
        event: expect.objectContaining({
          type: "upsert",
          id: "child-native-name-later",
          title: "Research / Investigator",
        }),
      }),
    );
    expect(events.at(-1)).toMatchObject({
      type: "timeline",
      item: {
        callId: "call-native-name-later",
        detail: {
          type: "sub_agent",
          subAgentType: "Research / Investigator",
          description: "Inspect the repository.",
        },
      },
    });
  });

  test("renders child MCP image results in the provider subagent timeline", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    await asInternals(session).handleNotification("item/completed", {
      threadId: "test-thread",
      item: {
        type: "subAgentActivity",
        id: "spawn-image-child",
        kind: "started",
        agentThreadId: "image-child-thread",
        agentPath: "/root/image-child",
      },
    });

    await asInternals(session).handleNotification("item/completed", {
      threadId: "image-child-thread",
      item: {
        id: "child-mcp-image",
        type: "mcpToolCall",
        status: "completed",
        server: "paseo",
        tool: "browser_screenshot",
        arguments: {},
        result: {
          content: [{ type: "image", data: ONE_BY_ONE_PNG_BASE64, mimeType: "image/png" }],
        },
      },
    });

    const childItems = events.flatMap((event) =>
      event.type === "provider_subagent" &&
      event.event.type === "timeline" &&
      event.event.id === "image-child-thread"
        ? [event.event.item]
        : [],
    );
    expect(childItems).toHaveLength(2);
    expect(childItems[0]).toMatchObject({ type: "tool_call", callId: "child-mcp-image" });
    expect(childItems[1]).toMatchObject({ type: "assistant_message" });
    if (childItems[1]?.type !== "assistant_message") {
      throw new Error("Expected child image markdown");
    }
    const source = markdownImageSource(childItems[1].text);
    expect(existsSync(source)).toBe(true);
    rmSync(source, { force: true });
  });

  test("renders a child user message once across lifecycle notifications", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    await asInternals(session).handleNotification("item/completed", {
      threadId: "test-thread",
      item: {
        type: "subAgentActivity",
        id: "spawn-user-child",
        kind: "started",
        agentThreadId: "user-child-thread",
        agentPath: "/root/user-child",
      },
    });
    const childUserMessage = {
      type: "userMessage",
      id: "child-user-message",
      content: [{ type: "text", text: "Inspect this path." }],
    };

    await asInternals(session).handleNotification("item/started", {
      threadId: "user-child-thread",
      item: childUserMessage,
    });
    await asInternals(session).handleNotification("item/completed", {
      threadId: "user-child-thread",
      item: childUserMessage,
    });

    expect(
      events.filter(
        (event) =>
          event.type === "provider_subagent" &&
          event.event.type === "timeline" &&
          event.event.id === "user-child-thread" &&
          event.event.item.type === "user_message",
      ),
    ).toHaveLength(1);
  });

  test("keeps the parent running when a MultiAgentV2 sub-agent finishes", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    try {
      const resultPromise = session.run("Delegate the investigation, then report the result.");
      await appServer.waitForTurnStart();

      appServer.startsSubAgent({
        callId: "spawn-child-1",
        threadId: "child-thread-1",
        agentPath: "/root/child",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.says({
        threadId: "child-thread-1",
        itemId: "child-message-1",
        text: "Child findings.",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.completeTurn({ threadId: "child-thread-1" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.says({
        threadId: "thread-1",
        itemId: "parent-message-1",
        text: "Parent report.",
        chunks: ["Parent ", "report."],
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.completeTurn();
      await new Promise<void>((resolve) => setImmediate(resolve));

      const result = await resultPromise;
      expect(result.finalText).toBe("Parent report.");
      const assistantMessages = result.timeline.filter((item) => item.type === "assistant_message");
      expect(assistantMessages.map((item) => item.messageId)).toEqual([
        "parent-message-1",
        "parent-message-1",
      ]);
      expect(assistantMessages.map((item) => item.text).join("")).toBe("Parent report.");
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test.each([
    { boundary: "the first content delta", chunks: ["  ", "  ", "npm test"] },
    { boundary: "item completion", chunks: ["  ", "  "] },
  ])("preserves split indentation through $boundary", async ({ chunks }) => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    try {
      const resultPromise = session.run("Report twice, then finish.");
      await appServer.waitForTurnStart();

      appServer.says({
        threadId: "thread-1",
        itemId: "first-parent-message",
        text: "First report.",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.says({
        threadId: "thread-1",
        itemId: "second-parent-message",
        text: "    npm test",
        chunks,
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.completeTurn();
      await new Promise<void>((resolve) => setImmediate(resolve));

      const result = await resultPromise;
      expect(result.finalText).toBe("    npm test");
      expect(result.timeline.filter((item) => item.type === "assistant_message")).toEqual([
        { type: "assistant_message", messageId: "first-parent-message", text: "First report." },
        { type: "assistant_message", messageId: "second-parent-message", text: "    npm test" },
      ]);
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("returns only the latest id-less assistant item", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    try {
      const resultPromise = session.run("Report twice, then finish.");
      await appServer.waitForTurnStart();

      appServer.says({ threadId: "thread-1", text: "First report." });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.says({ threadId: "thread-1", text: "Second report." });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.completeTurn();
      await new Promise<void>((resolve) => setImmediate(resolve));

      const result = await resultPromise;
      expect(result.finalText).toBe("Second report.");
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("replays MultiAgentV2 child activity that arrives before its parent mapping", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    try {
      const resultPromise = session.run("Delegate the investigation, then report the result.");
      await appServer.waitForTurnStart();

      appServer.startsTurn({ threadId: "child-thread-early" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.says({
        threadId: "child-thread-early",
        itemId: "child-message-early",
        text: "Early child findings.",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.completeTurn({ threadId: "child-thread-early" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.startsSubAgent({
        callId: "spawn-child-early",
        threadId: "child-thread-early",
        agentPath: "/root/early-child",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.says({
        threadId: "thread-1",
        itemId: "parent-message-after-early-child",
        text: "Parent report after replay.",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.completeTurn();
      await new Promise<void>((resolve) => setImmediate(resolve));

      const result = await resultPromise;
      expect(result.finalText).toBe("Parent report after replay.");
      expect(result.timeline.filter((item) => item.type === "assistant_message")).toEqual([
        {
          type: "assistant_message",
          messageId: "parent-message-after-early-child",
          text: "Parent report after replay.",
        },
      ]);
      expect(result.timeline.findLast((item) => item.type === "tool_call")).toMatchObject({
        type: "tool_call",
        callId: "spawn-child-early",
        status: "completed",
        detail: { type: "sub_agent", log: "" },
      });
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "provider_subagent",
          event: expect.objectContaining({
            type: "timeline",
            id: "child-thread-early",
            item: expect.objectContaining({ type: "assistant_message" }),
          }),
        }),
      );
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("keeps MultiAgentV2 interaction and interruption on the original child card", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    try {
      const resultPromise = session.run("Delegate the investigation.");
      await appServer.waitForTurnStart();

      appServer.startsSubAgent({
        callId: "spawn-child-stable",
        threadId: "child-thread-stable",
        agentPath: "/root/stable-child",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.beginsSubAgentActivity({
        callId: "message-child-stable",
        threadId: "child-thread-stable",
        agentPath: "/root/stable-child",
        kind: "interacted",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.completesSubAgentActivity({
        callId: "message-child-stable",
        threadId: "child-thread-stable",
        agentPath: "/root/stable-child",
        kind: "interacted",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.says({
        threadId: "child-thread-stable",
        itemId: "stable-child-message",
        text: "Still on the same card.",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.beginsSubAgentActivity({
        callId: "interrupt-child-stable",
        threadId: "child-thread-stable",
        agentPath: "/root/stable-child",
        kind: "interrupted",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.completesSubAgentActivity({
        callId: "interrupt-child-stable",
        threadId: "child-thread-stable",
        agentPath: "/root/stable-child",
        kind: "interrupted",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.completeTurn();
      await new Promise<void>((resolve) => setImmediate(resolve));

      const result = await resultPromise;
      const toolCalls = result.timeline.filter((item) => item.type === "tool_call");
      expect(new Set(toolCalls.map((item) => item.callId))).toEqual(
        new Set(["spawn-child-stable"]),
      );
      expect(toolCalls.at(-1)).toMatchObject({
        callId: "spawn-child-stable",
        status: "canceled",
        detail: { type: "sub_agent", log: "" },
      });
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("does not reopen a completed MultiAgentV2 child on activity completion", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    try {
      const resultPromise = session.run("Delegate the investigation.");
      await appServer.waitForTurnStart();

      appServer.completeTurn({ threadId: "child-thread-fast" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      const activity = {
        callId: "spawn-child-fast",
        threadId: "child-thread-fast",
        agentPath: "/root/fast-child",
        kind: "started" as const,
      };
      appServer.beginsSubAgentActivity(activity);
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.completesSubAgentActivity(activity);
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.completeTurn();
      await new Promise<void>((resolve) => setImmediate(resolve));

      const result = await resultPromise;
      const toolCalls = result.timeline.filter((item) => item.type === "tool_call");
      expect(toolCalls.map((item) => item.status)).toEqual(["running", "completed"]);
      expect(toolCalls.at(-1)).toMatchObject({
        callId: "spawn-child-fast",
        status: "completed",
      });
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("preserves a completed child status when replaying a late compaction", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    try {
      const resultPromise = session.run("Delegate the investigation.");
      await appServer.waitForTurnStart();

      appServer.completeTurn({ threadId: "child-late-compaction" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.completesCompaction({
        threadId: "child-late-compaction",
        itemId: "late-child-compaction",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.startsSubAgent({
        callId: "spawn-child-late-compaction",
        threadId: "child-late-compaction",
        agentPath: "/root/late-compaction",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.completeTurn();
      await new Promise<void>((resolve) => setImmediate(resolve));

      const result = await resultPromise;
      const toolCalls = result.timeline.filter((item) => item.type === "tool_call");
      expect(toolCalls.map((item) => item.status)).toEqual(["running", "completed"]);
      expect(toolCalls.at(-1)).toMatchObject({
        callId: "spawn-child-late-compaction",
        status: "completed",
      });
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("routes legacy child tools to the child timeline", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    try {
      const resultPromise = session.run("Delegate the implementation.");
      await appServer.waitForTurnStart();

      appServer.startsSubAgent({
        callId: "spawn-legacy-tool-child",
        threadId: "legacy-tool-child",
        agentPath: "/root/legacy-tool-child",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      const command = {
        threadId: "legacy-tool-child",
        callId: "legacy-child-command",
        command: "printf child",
        output: "child output",
      };
      appServer.runsLegacyCommand(command);
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.completesCommand(command);
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.appliesLegacyPatch({
        threadId: "legacy-tool-child",
        callId: "legacy-child-patch",
        path: "/workspace/project/src/child.ts",
        diff: "@@\n-old\n+new\n",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.completeTurn({ threadId: "legacy-tool-child" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.completeTurn();
      await new Promise<void>((resolve) => setImmediate(resolve));

      const result = await resultPromise;
      const toolCalls = result.timeline.filter((item) => item.type === "tool_call");
      expect(new Set(toolCalls.map((item) => item.callId))).toEqual(
        new Set(["spawn-legacy-tool-child"]),
      );
      const finalToolCall = toolCalls.at(-1);
      expect(finalToolCall).toMatchObject({
        callId: "spawn-legacy-tool-child",
        status: "completed",
        detail: { type: "sub_agent", log: "" },
      });
      const childToolCalls = events.flatMap((event) =>
        event.type === "provider_subagent" &&
        event.event.type === "timeline" &&
        event.event.id === "legacy-tool-child" &&
        event.event.item.type === "tool_call"
          ? [event.event.item]
          : [],
      );
      expect(new Set(childToolCalls.map((item) => item.detail.type))).toEqual(
        new Set(["shell", "edit"]),
      );
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("keeps nested MultiAgentV2 output out of the root sub-agent card", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("item/completed", {
      threadId: "test-thread",
      item: {
        type: "subAgentActivity",
        id: "spawn-child-root",
        kind: "started",
        agentThreadId: "child-thread-root",
        agentPath: "/root/child",
      },
    });
    await asInternals(session).handleNotification("item/completed", {
      threadId: "child-thread-root",
      item: {
        type: "subAgentActivity",
        id: "spawn-grandchild",
        kind: "started",
        agentThreadId: "grandchild-thread",
        agentPath: "/root/child/grandchild",
      },
    });
    await asInternals(session).handleNotification("item/agentMessage/delta", {
      threadId: "grandchild-thread",
      itemId: "grandchild-message",
      delta: "Grandchild findings.",
    });
    await asInternals(session).handleNotification("turn/completed", {
      threadId: "grandchild-thread",
      turn: { status: "completed" },
    });

    const providerSubagents = events.flatMap((event) =>
      event.type === "provider_subagent" && event.event.type === "upsert" ? [event.event] : [],
    );
    expect(providerSubagents).toContainEqual(
      expect.objectContaining({
        id: "child-thread-root",
        parentSubagentId: null,
      }),
    );
    expect(providerSubagents).toContainEqual(
      expect.objectContaining({
        id: "grandchild-thread",
        parentSubagentId: "child-thread-root",
      }),
    );

    const beforeParentCompletes = events
      .filter((event) => event.type === "timeline" && event.item.type === "tool_call")
      .map((event) => event.item);
    expect(new Set(beforeParentCompletes.map((item) => item.callId))).toEqual(
      new Set(["spawn-child-root"]),
    );
    expect(beforeParentCompletes.at(-1)).toMatchObject({
      callId: "spawn-child-root",
      status: "running",
      detail: { type: "sub_agent", log: "" },
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "provider_subagent",
        event: {
          type: "timeline",
          id: "grandchild-thread",
          item: {
            type: "assistant_message",
            messageId: "grandchild-message",
            text: "Grandchild findings.",
          },
        },
      }),
    );

    await asInternals(session).handleNotification("turn/completed", {
      threadId: "child-thread-root",
      turn: { status: "completed" },
    });
    expect(events.at(-1)).toMatchObject({
      type: "timeline",
      item: { callId: "spawn-child-root", status: "completed" },
    });
  });

  test("keeps a nested child under its spawning parent after a root interaction", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("item/completed", {
      threadId: "test-thread",
      item: {
        type: "subAgentActivity",
        id: "spawn-child-root",
        kind: "started",
        agentThreadId: "child-thread-root",
        agentPath: "/root/child",
      },
    });
    await asInternals(session).handleNotification("item/completed", {
      threadId: "child-thread-root",
      item: {
        type: "subAgentActivity",
        id: "spawn-grandchild",
        kind: "started",
        agentThreadId: "grandchild-thread",
        agentPath: "/root/child/grandchild",
      },
    });
    await asInternals(session).handleNotification("item/completed", {
      threadId: "test-thread",
      item: {
        type: "collabAgentToolCall",
        id: "wait-for-grandchild",
        tool: "wait",
        status: "completed",
        receiverThreadIds: ["grandchild-thread"],
        agentsStates: {
          "grandchild-thread": { status: "running", message: null },
        },
      },
    });
    await asInternals(session).handleNotification("item/agentMessage/delta", {
      threadId: "grandchild-thread",
      itemId: "grandchild-after-wait",
      delta: "Still nested.",
    });

    const grandchildUpserts = events.flatMap((event) =>
      event.type === "provider_subagent" &&
      event.event.type === "upsert" &&
      event.event.id === "grandchild-thread"
        ? [event.event]
        : [],
    );
    expect(grandchildUpserts.map((event) => event.parentSubagentId)).toEqual([
      "child-thread-root",
      "child-thread-root",
    ]);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "provider_subagent",
        event: {
          type: "timeline",
          id: "grandchild-thread",
          item: {
            type: "assistant_message",
            messageId: "grandchild-after-wait",
            text: "Still nested.",
          },
        },
      }),
    );
  });

  test("never treats an unmapped foreign terminal as the root terminal", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("turn/completed", {
      threadId: "unmapped-child-thread",
      turn: { status: "completed" },
    });
    expect(events).toEqual([]);

    await asInternals(session).handleNotification("turn/completed", {
      threadId: "test-thread",
      turn: { status: "completed" },
    });
    expect(events.filter((event) => event.type === "turn_completed")).toHaveLength(1);

    await asInternals(session).handleNotification("turn/started", {
      threadId: "test-thread",
      turn: { id: "next-root-turn" },
    });
    await asInternals(session).handleNotification("item/completed", {
      threadId: "test-thread",
      item: {
        type: "subAgentActivity",
        id: "spawn-reused-foreign-thread",
        kind: "started",
        agentThreadId: "unmapped-child-thread",
        agentPath: "/root/reused-child",
      },
    });
    expect(events.at(-1)).toMatchObject({
      type: "timeline",
      item: { callId: "spawn-reused-foreign-thread", status: "running" },
    });
  });

  test.each([
    { exitCode: 1, stderr: "", message: "Command exited with code 1" },
    { exitCode: null, stderr: "", message: "Command failed" },
    { exitCode: 1, stderr: "Invocation denied", message: "Invocation denied" },
  ])("reports exec notification failure: $message", async ({ exitCode, stderr, message }) => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("codex/event/exec_command_begin", {
      msg: { type: "exec_command_begin", call_id: "search", command: "rg missing existing.txt" },
    });
    await asInternals(session).handleNotification("codex/event/exec_command_end", {
      msg: {
        type: "exec_command_end",
        call_id: "search",
        command: "rg missing existing.txt",
        aggregated_output: "diagnostic output",
        exit_code: exitCode,
        success: false,
        stderr,
      },
    });

    expect(events.at(-1)).toMatchObject({
      type: "timeline",
      item: {
        callId: "search",
        status: "failed",
        error: { message },
        detail: { type: "shell", command: "rg missing existing.txt", output: "diagnostic output" },
      },
    });
  });

  test("routes msg-scoped legacy Codex events to their child thread", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("item/completed", {
      threadId: "test-thread",
      item: {
        type: "subAgentActivity",
        id: "spawn-legacy-envelope-child",
        kind: "started",
        agentThreadId: "legacy-envelope-child",
        agentPath: "/root/legacy-envelope-child",
      },
    });
    await asInternals(session).handleNotification("codex/event/exec_command_begin", {
      msg: {
        type: "exec_command_begin",
        threadId: "legacy-envelope-child",
        call_id: "child-command",
        command: "pwd",
      },
    });
    await asInternals(session).handleNotification("codex/event/task_complete", {
      msg: {
        type: "task_complete",
        thread_id: "legacy-envelope-child",
      },
    });

    expect(
      events.some(
        (event) =>
          event.type === "timeline" &&
          event.item.type === "tool_call" &&
          event.item.callId === "child-command",
      ),
    ).toBe(false);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "provider_subagent",
        event: {
          type: "timeline",
          id: "legacy-envelope-child",
          item: expect.objectContaining({
            type: "tool_call",
            callId: "child-command",
            status: "running",
          }),
        },
      }),
    );
    expect(events.filter((event) => event.type === "turn_completed")).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({
      type: "timeline",
      item: {
        callId: "spawn-legacy-envelope-child",
        status: "completed",
      },
    });

    await asInternals(session).handleNotification("codex/event/task_complete", {
      msg: { type: "task_complete" },
    });
    expect(events.filter((event) => event.type === "turn_completed")).toHaveLength(1);
  });

  test("discovers a MultiAgentV2 child from a legacy-only lifecycle notification", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    try {
      const started = waitForNextEvent(session, "turn_started");
      const resultPromise = session.run("Delegate the investigation.");
      await appServer.waitForTurnStart();
      const child = waitForProviderSubagent(session, "legacy-only-child-thread");
      const spawn = waitForTimelineToolCall(session, "spawn-legacy-only-child");

      appServer.startsTurn({ threadId: "thread-1", turnId: "turn-with-legacy-only-child" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.startsLegacyOnlySubAgent({
        callId: "spawn-legacy-only-child",
        threadId: "legacy-only-child-thread",
        agentPath: "/root/legacy-only-child",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));

      await expect(child).resolves.toMatchObject({
        type: "provider_subagent",
        provider: "codex",
        turnId: (await started).turnId,
        event: {
          type: "upsert",
          id: "legacy-only-child-thread",
          status: "running",
        },
      });
      await expect(spawn).resolves.toMatchObject({
        type: "timeline",
        provider: "codex",
        turnId: (await started).turnId,
        item: {
          type: "tool_call",
          callId: "spawn-legacy-only-child",
          status: "running",
          detail: {
            type: "sub_agent",
            description: "legacy-only-child",
          },
        },
      });

      appServer.completeTurn();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await resultPromise;
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("does not kill app-server on a transient turn/interrupt RPC error", async () => {
    const appServer = createFakeCodexAppServer({
      "turn/interrupt": async () => ({
        __jsonRpcError: { code: -32603, message: "internal interrupt failure" },
      }),
    });
    const exitSignals: Array<NodeJS.Signals | null> = [];
    appServer.child.once("exit", (_code, signal) => exitSignals.push(signal));
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    try {
      const resultPromise = session.run("Wait for the child.");
      await appServer.waitForTurnStart();
      appServer.startsTurn({ threadId: "thread-1", turnId: "turn-waiting-for-child" });
      await new Promise<void>((resolve) => setImmediate(resolve));

      await expect(session.interrupt()).rejects.toThrow("internal interrupt failure");
      expect(exitSignals).toEqual([]);

      appServer.completeTurn();
      await resultPromise;
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("treats Codex already having no active turn as an acknowledged interrupt", async () => {
    const appServer = createFakeCodexAppServer({
      "turn/interrupt": () => ({
        __jsonRpcError: { code: -32600, message: "no active turn to interrupt" },
      }),
    });
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    try {
      const resultPromise = session.run("Wait for the child.");
      await appServer.waitForTurnStart();
      appServer.startsTurn({ threadId: "thread-1", turnId: "turn-already-idle" });
      await new Promise<void>((resolve) => setImmediate(resolve));

      await expect(session.interrupt()).resolves.toBeUndefined();

      appServer.completeTurn();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await resultPromise;
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("cancels startup with empty turnId before turn/started arrives", async () => {
    const interruptedTurns: unknown[] = [];
    const appServer = createFakeCodexAppServer({
      "turn/interrupt": async (params) => {
        interruptedTurns.push(params);
        return {};
      },
    });
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    try {
      const resultPromise = session.run("Start working.");
      await appServer.waitForTurnStart();

      let settled = false;
      const interruptPromise = session.interrupt().finally(() => {
        settled = true;
      });
      await appServer.waitForRequest("turn/interrupt");
      expect(interruptedTurns).toEqual([{ threadId: "thread-1", turnId: "" }]);
      // Startup interrupt reply alone does not settle until terminal turn/completed.
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      expect(settled).toBe(false);

      appServer.completeTurn({ status: "interrupted" });
      await interruptPromise;
      await resultPromise;
      expect(events).toContainEqual(expect.objectContaining({ type: "turn_canceled" }));
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("does not treat no active turn to interrupt during startup as idle", async () => {
    const appServer = createFakeCodexAppServer(legacyInterrupt);
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    try {
      const resultPromise = session.run("Start working.");
      await appServer.waitForTurnStart();

      await interruptBeforeIdentification(session, appServer);
      await resultPromise;
      expect(events).toContainEqual(expect.objectContaining({ type: "turn_canceled" }));
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("acknowledges interruption when the accepted turn terminates before identification", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    try {
      const resultPromise = session.run("Finish before identification.");
      await appServer.waitForTurnStart();
      const interruptPromise = session.interrupt();
      appServer.completeTurn();
      await new Promise<void>((resolve) => setImmediate(resolve));

      await expect(interruptPromise).resolves.toBeUndefined();
      await resultPromise;
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("acknowledges interruption before Codex initializes a thread", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );

    await expect(session.interrupt()).resolves.toBeUndefined();

    await session.close();
  });

  test("cancels a cold start before it can issue a native turn", async () => {
    const threadStart = deferred<{ thread: { id: string } }>();
    const appServer = createFakeCodexAppServer({
      "thread/start": () => threadStart.promise,
    });
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );
    const resultPromise = session.run("Start after the delayed thread.");

    try {
      await appServer.waitForRequest("thread/start");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let interruptSettled = false;
      const interruptPromise = session.interrupt().finally(() => {
        interruptSettled = true;
      });
      // Keep the rejection observed while advancing past the interrupt RPC grace.
      void interruptPromise.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(interruptSettled).toBe(false);

      threadStart.resolve({ thread: { id: "thread-1" } });
      await expect(interruptPromise).resolves.toBeUndefined();
      await expect(resultPromise).resolves.toMatchObject({ canceled: true, timeline: [] });
      expect(appServer.requests()).not.toContainEqual(
        expect.objectContaining({ method: "turn/start" }),
      );
      appServer.assertNoErrors();
    } finally {
      vi.useRealTimers();
      threadStart.resolve({ thread: { id: "thread-1" } });
      const nativeStart = await appServer.waitForTurnStart().catch(() => null);
      if (nativeStart) {
        appServer.startsTurn({ threadId: "thread-1", turnId: "cleanup-turn" });
        await new Promise<void>((resolve) => setImmediate(resolve));
        appServer.completeTurn();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      await resultPromise.catch(() => undefined);
      await session.close();
    }
  });

  test("interrupts an autonomous Codex turn identified by live notifications", async () => {
    const appServer = createFakeCodexAppServer({ "turn/interrupt": () => ({}) });
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      { provider: "codex", sessionId: "thread-1" },
      createTestLogger(),
      async () => appServer.child,
    );
    try {
      await session.connect();
      const started = waitForNextEvent(session, "turn_started");
      appServer.startsTurn({ threadId: "thread-1", turnId: "autonomous-turn" });
      await started;

      const interrupted = session.interrupt();
      expect(await appServer.waitForRequest("turn/interrupt")).toEqual({
        threadId: "thread-1",
        turnId: "autonomous-turn",
      });
      appServer.completeTurn({ status: "interrupted" });
      await interrupted;
    } finally {
      await session.close();
    }
  });

  test("never replaces the root identity with an early child thread start", async () => {
    const session = createSession();

    await asInternals(session).handleNotification("thread/started", {
      thread: { id: "child-thread-started-early" },
    });
    await asInternals(session).handleNotification("item/completed", {
      threadId: "test-thread",
      item: {
        type: "subAgentActivity",
        id: "spawn-child-thread-started-early",
        kind: "started",
        agentThreadId: "child-thread-started-early",
        agentPath: "/root/early-thread",
      },
    });

    expect(session.currentThreadId).toBe("test-thread");
  });

  test("does not leak aggregate child telemetry into the root timeline", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("item/completed", {
      threadId: "test-thread",
      item: {
        type: "subAgentActivity",
        id: "spawn-child-telemetry",
        kind: "started",
        agentThreadId: "child-thread-telemetry",
        agentPath: "/root/telemetry-child",
      },
    });
    const eventCountAfterSpawn = events.length;

    await asInternals(session).handleNotification("turn/plan/updated", {
      threadId: "child-thread-telemetry",
      plan: [{ step: "Child-only plan", status: "inProgress" }],
    });

    expect(events).toHaveLength(eventCountAfterSpawn);
  });

  test("keeps child context compaction on the child timeline", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("item/completed", {
      threadId: "test-thread",
      item: {
        type: "subAgentActivity",
        id: "spawn-child-compaction",
        kind: "started",
        agentThreadId: "child-thread-compaction",
        agentPath: "/root/compacting-child",
      },
    });
    await asInternals(session).handleNotification("item/started", {
      threadId: "child-thread-compaction",
      item: { type: "contextCompaction", id: "child-compaction" },
    });
    await asInternals(session).handleNotification("item/completed", {
      threadId: "child-thread-compaction",
      item: { type: "contextCompaction", id: "child-compaction" },
    });

    const timelineItems = events.flatMap((event) =>
      event.type === "timeline" ? [event.item] : [],
    );
    expect(timelineItems.every((item) => item.type === "tool_call")).toBe(true);
    expect(
      timelineItems.every(
        (item) => item.type === "tool_call" && item.callId === "spawn-child-compaction",
      ),
    ).toBe(true);
    expect(
      events.flatMap((event) =>
        event.type === "provider_subagent" && event.event.type === "timeline" ? [event.event] : [],
      ),
    ).toEqual([
      {
        type: "timeline",
        id: "child-thread-compaction",
        item: { type: "compaction", status: "loading" },
      },
      {
        type: "timeline",
        id: "child-thread-compaction",
        item: { type: "compaction", status: "completed" },
      },
    ]);
  });

  test("settles a child compaction once when the item completion is missing or duplicated", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    for (const child of ["compacted-child", "turn-ended-child"]) {
      await asInternals(session).handleNotification("item/completed", {
        threadId: "test-thread",
        item: {
          type: "subAgentActivity",
          id: `spawn-${child}`,
          kind: "started",
          agentThreadId: child,
          agentPath: `/root/${child}`,
        },
      });
      await asInternals(session).handleNotification("item/started", {
        threadId: child,
        item: { type: "contextCompaction", id: `${child}-compaction` },
      });
    }
    await asInternals(session).handleNotification("thread/compacted", {
      threadId: "compacted-child",
    });
    await asInternals(session).handleNotification("item/completed", {
      threadId: "compacted-child",
      item: { type: "contextCompaction", id: "compacted-child-compaction" },
    });
    await asInternals(session).handleNotification("turn/completed", {
      threadId: "turn-ended-child",
      turn: { status: "completed" },
    });

    const compactions = events.flatMap((event) =>
      event.type === "provider_subagent" && event.event.type === "timeline"
        ? [
            `${event.event.id} ${event.event.item.type === "compaction" ? event.event.item.status : ""}`,
          ]
        : [],
    );
    expect(compactions).toEqual([
      "compacted-child loading",
      "turn-ended-child loading",
      "compacted-child completed",
      "turn-ended-child completed",
    ]);
  });

  test("keeps the parent sub-agent running when a child command fails during the child turn", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("item/completed", {
      threadId: "test-thread",
      item: {
        type: "collabAgentToolCall",
        id: "call-sub-agent-child-command-failure",
        tool: "spawnAgent",
        status: "completed",
        prompt: "Fix the regression test-first.",
        receiverThreadIds: ["child-thread-1"],
        agentsStates: {
          "child-thread-1": { status: "running", message: null },
        },
      },
    });
    await asInternals(session).handleNotification("item/completed", {
      threadId: "child-thread-1",
      item: {
        type: "commandExecution",
        id: "child-failing-command",
        status: "failed",
        command: "npx vitest run packages/server/src/server/agent/providers/opencode-agent.test.ts",
        aggregatedOutput: "expected false to be true",
        exitCode: 1,
        error: { message: "Command failed" },
      },
    });

    expect(events.findLast((event) => event.type === "timeline")?.item).toMatchObject({
      type: "tool_call",
      callId: "call-sub-agent-child-command-failure",
      name: "Sub-agent",
      status: "running",
      error: null,
      detail: {
        type: "sub_agent",
        subAgentType: "Sub-agent",
        description: "Fix the regression test-first.",
      },
    });
  });

  test("does not synthesize a parent sub-agent failure from child error state alone", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("item/completed", {
      threadId: "test-thread",
      item: {
        type: "collabAgentToolCall",
        id: "call-sub-agent-transient-child-error",
        tool: "spawnAgent",
        status: "completed",
        prompt: "Validate the child agent result.",
        receiverThreadIds: ["child-thread-1"],
        agentsStates: {
          "child-thread-1": { status: "error", message: "Sub-agent failed" },
        },
      },
    });

    expect(events.at(-1)?.item).toMatchObject({
      type: "tool_call",
      callId: "call-sub-agent-transient-child-error",
      name: "Sub-agent",
      status: "running",
      error: null,
      detail: {
        type: "sub_agent",
        subAgentType: "Sub-agent",
        description: "Validate the child agent result.",
      },
    });
  });

  test("replays failed command exit codes and invocation errors from Codex history", async () => {
    const session = createSession();
    session.client = {
      request: async () => ({
        thread: {
          turns: [
            {
              items: [
                {
                  type: "commandExecution",
                  id: "history-exit",
                  status: "failed",
                  command: "rg missing existing.txt",
                  exitCode: 1,
                },
                {
                  type: "commandExecution",
                  id: "history-invocation",
                  status: "failed",
                  command: "pwd",
                  exitCode: -1,
                },
              ],
            },
          ],
        },
      }),
    };

    const history: AgentTimelineItem[] = [];
    for await (const event of session.streamHistory()) {
      if (event.type === "timeline") history.push(event.item);
    }

    expect(history).toMatchObject([
      {
        callId: "history-exit",
        status: "failed",
        error: { message: "Command exited with code 1" },
        detail: { type: "shell", exitCode: 1 },
      },
      { callId: "history-invocation", status: "failed", error: { message: "Tool call failed" } },
    ]);
  });

  test.each([
    { status: "completed", completed: true },
    { status: "failed", completed: false },
    { status: "interrupted", completed: false },
    { status: "inProgress", completed: false },
    { status: undefined, completed: false },
  ])("replays only confirmed Codex turn completion ($status)", async ({ status, completed }) => {
    const session = createSession();
    session.client = {
      request: async () => ({
        thread: {
          turns: [
            {
              id: "turn-b",
              status,
              completedAt: 1_778_833_094,
              items: [
                { type: "userMessage", id: "b", content: [{ type: "text", text: "B?" }] },
                { type: "agentMessage", id: "answer-b", text: "B." },
              ],
            },
          ],
        },
      }),
    };
    const history = await Array.fromAsync(session.streamHistory());
    expect(history.filter((event) => event.type === "turn_completed")).toEqual(
      completed ? [{ type: "turn_completed", provider: "codex", turnId: "turn-b" }] : [],
    );
  });

  test.each([
    ["legacy", "completed", "b", true],
    ["legacy", "interrupted", "b", false],
    ["legacy", "failed", "b", false],
    ["paginated", "completed", "b", true],
    ["paginated", "interrupted", "b", false],
    ["paginated", "failed", "b", false],
    ["paginated", "failed", "different", false],
    ["paginated", "inProgress", "b", false],
    ["paginated", "completed", "different", false],
  ] as const)(
    "checks both %s turns independently (%s, %s)",
    async (mode, status, previousId, both) => {
      const session = createSession();
      const turns = ["b", "c"].map((id) => ({
        id,
        status: id === "b" ? status : "completed",
        // Legacy completed turns can omit completedAt.
        completedAt: mode === "legacy" && id === "b" ? undefined : 1000,
        items: [codexUserItem(id, id), codexAgentItem(id.toUpperCase())],
      }));
      const probes: unknown[] = [];
      session.client = {
        request: async (method: string, params: unknown) => {
          if (method === "thread/read") return { thread: { historyMode: mode, turns } };
          if (method === "thread/turns/list") {
            probes.push(params);
            return {
              data: [
                { id: "c", status: "completed" },
                { id: previousId, status },
              ],
            };
          }
          if (method !== "thread/items/list") throw new Error(method);
          const first = !(params as { cursor?: string }).cursor;
          const turn = turns[first ? 0 : 1];
          return {
            data: turn.items.map((item) => ({ turnId: turn.id, item, completedAtMs: 1000 })),
            nextCursor: first ? "second" : null,
          };
        },
      };
      const history = await Array.fromAsync(session.streamHistory());
      expect(
        history.flatMap((event) => (event.type === "turn_completed" ? [event.turnId] : [])),
      ).toEqual(both ? ["b", "c"] : ["c"]);
      const terminal = history.filter(
        (event) => event.type === "turn_failed" || event.type === "turn_canceled",
      );
      if (previousId === "b" && (status === "failed" || status === "interrupted")) {
        expect(terminal).toMatchObject([
          { type: status === "failed" ? "turn_failed" : "turn_canceled", turnId: "b" },
        ]);
      } else expect(terminal).toEqual([]);
      expect(probes).toEqual(
        mode === "legacy" ? [] : [expect.objectContaining({ limit: 2, sortDirection: "desc" })],
      );
    },
  );

  test("only skips settled empty reasoning from the same turn when checking adjacent replies", async () => {
    const turns = ["b", "c", "d"].map((id) => ({ id, status: "completed" }));
    const prompt = (id: string) => ({
      turnId: id,
      item: codexUserItem(id, id),
      completedAtMs: 1000,
    });
    const reply = (id: string) => ({
      turnId: id,
      item: codexAgentItem(id.toUpperCase()),
      completedAtMs: 1000,
    });
    const item = { type: "reasoning", id: "r", summary: [], content: [] };
    const empty = { turnId: "c", item, completedAtMs: 1000 };
    let rows: unknown[] = [prompt("b")];
    const codex = createReopenableCodexAgent({}, undefined, {
      "thread/read": () => ({ thread: { historyMode: "paginated" } }),
      "thread/items/list": () => ({ data: rows }),
      "thread/turns/list": () => ({ data: turns.toReversed() }),
    });
    const { manager, agentId } = codex;
    const replay = (middle: unknown) => [
      prompt("b"),
      reply("b"),
      prompt("c"),
      middle,
      reply("c"),
      prompt("d"),
      reply("d"),
    ];
    try {
      const initial = await codex.loadCloseAndReopen();
      for (const middle of [
        { ...empty, turnId: "other" },
        { ...empty, completedAtMs: null },
        { ...empty, item: { ...item, type: "unknown" } },
        { ...empty, item: { ...item, content: null } },
        { ...empty, item: { ...item, summary: [""] } },
        { ...empty, item: { ...item, text: "unrecognized" } },
      ]) {
        rows = replay(middle);
        await expect(manager.prepareHistoryForSend(agentId)).rejects.toThrow(/Cannot verify/);
        expect(await readAllAgentTimelineItems(manager, agentId)).toEqual(initial);
      }
      rows = replay(empty);
      expect(typeof (await manager.prepareHistoryForSend(agentId))).toBe("function");
      expect(await manager.reconcileProviderHistory(agentId)).toMatchObject({ kind: "unchanged" });
      expect(await readAllAgentTimelineItems(manager, agentId)).toMatchObject(
        ["b", "B", "c", "C", "d", "D"].map((text) => ({ text })),
      );
    } finally {
      await codex.close();
    }
  });

  test.each([
    ["d", "prompt", "failed"],
    ["d", "prompt", "interrupted"],
    ["d", "prompt", "completed"],
    ["c", "final_answer", "failed"],
    ["d", "final_answer", "interrupted"],
    ["c", "commentary", "completed"],
    ["d", "commentary", "completed"],
  ] as const)(
    "waits for the terminal status of %s (%s, %s) before a multi-turn send",
    async (target, phase, outcome) => {
      const turns: unknown[] = [{ id: "b", items: [codexUserItem("b", "b")] }];
      const codex = createReopenableCodexAgent({ "saved-thread": turns });
      const { manager, agentId } = codex;
      try {
        const initial = await codex.loadCloseAndReopen();
        const replay = ["b", "c", "d"].map((id) => ({
          id,
          status: id === target ? "inProgress" : "completed",
          items: [
            codexUserItem(id, id),
            ...(id === target && phase === "prompt"
              ? []
              : [
                  {
                    ...codexAgentItem(id.toUpperCase()),
                    phase: id === target ? phase : "final_answer",
                  },
                ]),
          ],
        }));
        turns.splice(0, 1, ...replay);
        await expect(manager.prepareHistoryForSend(agentId)).rejects.toThrow(/Cannot verify/);
        expect(await readAllAgentTimelineItems(manager, agentId)).toEqual(initial);
        replay[target === "c" ? 1 : 2].status = outcome;
        expect(typeof (await manager.prepareHistoryForSend(agentId))).toBe("function");
        expect(await manager.reconcileProviderHistory(agentId)).toMatchObject({
          kind: "unchanged",
        });
        const texts = phase === "prompt" ? ["b", "B", "c", "C", "d"] : ["b", "c", "C", "d", "D"];
        expect(await readAllAgentTimelineItems(manager, agentId)).toMatchObject(
          texts.map((text) => ({ text })),
        );
      } finally {
        await codex.close();
      }
    },
  );

  test.each([
    [99, 0, false, [100]],
    [100, 0, false, [100, 1]],
    [101, 0, true, [100, 2]],
    [204, 0, true, [100, 100, 5]],
    [100, 135, true, [100, 1]],
    [2, 200, false, [100]],
  ] as const)(
    "checks a missing answer before %i follow-ups with %i older turns (send: %s)",
    async (followups, prefix, send, expectedLimits) => {
      const turns = Array.from({ length: prefix + followups + 1 }, (_, index) => ({
        id: String(index),
        status: "completed",
      }));
      const rows = turns.flatMap(({ id }) => [
        { turnId: id, completedAtMs: 1000, item: codexUserItem("prompt-" + id, "q" + id) },
        { turnId: id, completedAtMs: 1000, item: codexAgentItem("a" + id) },
      ]);
      let initial = true;
      let fault = false;
      const limits: number[] = [];
      const codex = createReopenableCodexAgent({}, undefined, {
        "thread/read": () => ({ thread: { historyMode: "paginated" } }),
        "thread/items/list": (params) => {
          const data = initial ? rows.slice(0, prefix * 2 + 1) : rows;
          const { cursor, limit } = params as { cursor?: string; limit: number };
          const start = Number(cursor ?? 0);
          const end = start + limit;
          return {
            data: data.slice(start, end),
            nextCursor: end < data.length ? String(end) : null,
          };
        },
        "thread/turns/list": (params) => {
          const { cursor, limit } = params as { cursor?: string; limit: number };
          const start = Number(cursor ?? 0);
          const end = start + limit;
          const data = (initial ? turns.slice(0, prefix + 1) : turns).toReversed();
          limits.push(limit);
          return {
            data: data.slice(fault && start ? start - 1 : start, end),
            nextCursor: end < data.length ? String(end) : null,
          };
        },
      });
      const { manager, agentId } = codex;
      try {
        const before = await codex.loadCloseAndReopen();
        expect(limits.length).toBeLessThanOrEqual(1);
        initial = false;
        if (followups >= 100) {
          fault = true;
          if (send)
            await expect(manager.prepareHistoryForSend(agentId)).rejects.toThrow(/Cannot verify/);
          else
            expect(await manager.reconcileProviderHistory(agentId)).toMatchObject({
              kind: "diverged",
            });
          expect(await readAllAgentTimelineItems(manager, agentId)).toEqual(before);
          fault = false;
        }
        limits.length = 0;
        if (send) expect(typeof (await manager.prepareHistoryForSend(agentId))).toBe("function");
        else
          expect(await manager.reconcileProviderHistory(agentId)).toMatchObject({
            kind: "appended",
          });
        expect(limits).toEqual(expectedLimits);
        limits.length = 0;
        expect(await manager.reconcileProviderHistory(agentId)).toMatchObject({
          kind: "unchanged",
        });
        expect(limits).toEqual([100]);
        expect(await readAllAgentTimelineItems(manager, agentId)).toMatchObject(
          turns.flatMap(({ id }) => [{ text: "q" + id }, { text: "a" + id }]),
        );
      } finally {
        await codex.close();
      }
    },
  );

  test.each(["legacy", "paginated"])(
    "verifies the entire adjacent %s reply suffix across reloads",
    async (mode) => {
      const turns = ["b", "c", "d"].map((id) => ({
        id,
        status: "completed",
        items: [codexUserItem(id, id), codexAgentItem(id.toUpperCase())],
      }));
      let initial = true;
      let incomplete = false;
      const visible = () =>
        initial ? [{ ...turns[0], items: turns[0].items.slice(0, 1) }] : turns;
      const codex = createReopenableCodexAgent({}, undefined, {
        "thread/read": () => ({ thread: { historyMode: mode, turns: visible() } }),
        "thread/items/list": (params) => {
          const { cursor } = params as { cursor?: string };
          const index = Number(cursor ?? 0);
          const turn = visible()[index];
          return {
            data: turn.items.map((item) => ({
              turnId: turn.id,
              item,
              completedAtMs: incomplete && turn.id === "b" ? null : 1000,
            })),
            nextCursor: index + 1 < visible().length ? String(index + 1) : null,
          };
        },
        "thread/turns/list": (params) => ({
          data: visible()
            .slice(-(params as { limit: number }).limit)
            .toReversed(),
        }),
      });
      const { manager, agentId } = codex;
      try {
        const before = await codex.loadCloseAndReopen();
        initial = false;
        turns[0].status = "inProgress";
        expect(await manager.reconcileProviderHistory(agentId)).toMatchObject({ kind: "diverged" });
        expect(await readAllAgentTimelineItems(manager, agentId)).toEqual(before);
        turns[0].status = "completed";
        if (mode === "paginated") {
          incomplete = true;
          expect(await manager.reconcileProviderHistory(agentId)).toMatchObject({
            kind: "diverged",
          });
          expect(await readAllAgentTimelineItems(manager, agentId)).toEqual(before);
          incomplete = false;
        }
        expect(await manager.reconcileProviderHistory(agentId)).toMatchObject({ kind: "appended" });
        expect(await manager.reconcileProviderHistory(agentId)).toMatchObject({
          kind: "unchanged",
        });
        expect(await readAllAgentTimelineItems(manager, agentId)).toMatchObject([
          { text: "b" },
          { text: "B" },
          { text: "c" },
          { text: "C" },
          { text: "d" },
          { text: "D" },
        ]);
      } finally {
        await codex.close();
      }
    },
  );

  test.each(["metadata", "legacy", "page", "status", "child"])(
    "rejects the entire replay when %s identifies a different thread",
    async (source) => {
      const session = createSession();
      const turn = {
        id: "b",
        status: "completed",
        items: [codexUserItem("b", "B"), codexAgentItem("answer")],
      };
      const child = {
        type: "subAgentActivity",
        id: "spawn-child",
        kind: "started",
        agentThreadId: "child-thread",
        agentPath: "/root/child",
      };
      session.client = {
        request: async (method: string, params: unknown) => {
          const { includeTurns, threadId, cursor } = params as {
            includeTurns?: boolean;
            threadId: string;
            cursor?: string;
          };
          if (method === "thread/read") {
            const wrong =
              source === (includeTurns ? "legacy" : "metadata") || threadId === "child-thread";
            return {
              thread: {
                ...(wrong ? { id: "other" } : {}),
                historyMode: source === "page" || source === "status" ? "paginated" : "legacy",
                turns: source === "child" ? [{ ...turn, items: [child] }] : [turn],
              },
            };
          }
          if (method === "thread/turns/list") return { threadId: "other", data: [turn] };
          if (method !== "thread/items/list") throw new Error(method);
          if (cursor) return { threadId: "other", data: [] };
          return {
            data: turn.items.map((item) => ({ item, turnId: "b", completedAtMs: 1000 })),
            nextCursor: source === "page" ? "next" : null,
          };
        },
      };
      const seen: AgentStreamEvent[] = [];
      const replay = async () => {
        for await (const event of session.streamHistory()) seen.push(event);
      };
      await expect(replay()).rejects.toThrow(/different thread/);
      expect(seen).toEqual([]);
    },
  );

  test.each(["failed", "interrupted", "commentary"])(
    "checks adjacent legacy replies without fabricating completion for %s",
    async (scenario) => {
      const session = createSession();
      const turns = ["b", "c"].map((id) => ({
        id,
        status:
          id === "c" && (scenario === "failed" || scenario === "interrupted")
            ? scenario
            : "completed",
        items: [
          codexUserItem(id, id),
          {
            ...codexAgentItem(id),
            phase: scenario === "commentary" && id === "c" ? "commentary" : "final_answer",
          },
        ],
      }));
      session.client = {
        request: async () => ({
          thread: { id: "test-thread", turns },
        }),
      };
      const history = await Array.fromAsync(session.streamHistory());
      const answers = history.filter(
        (event) => event.type === "timeline" && event.item.type === "assistant_message",
      );
      expect(answers).toHaveLength(2);
      for (const answer of answers) expect(answer).not.toHaveProperty("turnId");
      expect(answers.at(-1)).toMatchObject({
        historyReply: {
          messageId: "agent-c",
          status: scenario === "commentary" ? "completed_commentary" : "unsuccessful",
        },
      });
      const outcomes = history.filter((event) => event.type !== "timeline");
      if (scenario === "failed" || scenario === "interrupted") {
        expect(outcomes).toMatchObject([
          { type: scenario === "failed" ? "turn_failed" : "turn_canceled", turnId: "c" },
        ]);
      } else expect(outcomes).toEqual([]);
    },
  );

  test("an empty completed turn cannot certify an earlier interrupted reply", async () => {
    const session = createSession();
    session.client = {
      request: async () => ({
        thread: {
          turns: [
            {
              id: "interrupted",
              status: "interrupted",
              items: [
                { type: "userMessage", id: "b", content: [{ type: "text", text: "B?" }] },
                { type: "agentMessage", id: "answer-b", text: "partial" },
              ],
            },
            { id: "empty", status: "completed", items: [] },
          ],
        },
      }),
    };
    const history = await Array.fromAsync(session.streamHistory());
    expect(history.map((event) => event.type)).toEqual(["timeline", "timeline"]);
  });

  test.each([
    { id: "t", status: "completed", completed: true },
    { id: "newer", status: "completed", completed: false },
    { id: "t", status: "interrupted", completed: false },
    { id: "t", status: "inProgress", completed: false },
    { id: "t", status: undefined, completed: false },
  ])(
    "verifies paginated completion against the latest turn ($id, $status)",
    async ({ id, status, completed }) => {
      const session = createSession();
      const probes: unknown[] = [];
      session.client = {
        request: async (method: string, params: unknown) => {
          if (method === "thread/read") return { thread: { historyMode: "paginated" } };
          if (method === "thread/turns/list") {
            probes.push(params);
            if (!status) throw new Error("unsupported");
            return { data: [{ id, status }] };
          }
          if (method !== "thread/items/list") throw new Error(method);
          return {
            data: [
              {
                turnId: "t",
                completedAtMs: 1000,
                item: { type: "userMessage", id: "b", content: [{ type: "text", text: "B?" }] },
              },
              {
                turnId: "t",
                completedAtMs: 2000,
                item: { type: "agentMessage", id: "answer-b", text: "partial" },
              },
            ],
          };
        },
      };
      const history = await Array.fromAsync(session.streamHistory());
      expect(probes).toEqual([
        { threadId: "test-thread", limit: 1, sortDirection: "desc", itemsView: "notLoaded" },
      ]);
      expect(history.filter((event) => event.type === "turn_completed")).toEqual(
        completed ? [{ type: "turn_completed", provider: "codex", turnId: "t" }] : [],
      );
    },
  );

  test("loads Codex persisted history from the app-server thread", async () => {
    const session = createSession();
    const requests: Array<{ method: string; params: unknown }> = [];
    session.client = {
      request: vi.fn(async (method: string, params: unknown) => {
        requests.push({ method, params });
        if (method !== "thread/read") {
          return {};
        }
        return {
          thread: {
            turns: [
              {
                items: [
                  {
                    type: "agentMessage",
                    id: "message-history",
                    text: "History loaded.",
                    timestamp: "2026-05-01T10:00:00.000Z",
                  },
                  {
                    type: "contextCompaction",
                    id: "compact-history",
                    createdAt: "2026-05-01T10:00:01.000Z",
                  },
                ],
              },
            ],
          },
        };
      }),
    };

    const history: AgentStreamEvent[] = [];
    for await (const event of session.streamHistory()) {
      history.push(event);
    }

    expect(requests.map((request) => [request.method, request.params])).toEqual([
      ["thread/read", { threadId: "test-thread", includeTurns: false }],
      ["thread/read", { threadId: "test-thread", includeTurns: true }],
    ]);
    expect(history).toEqual([
      {
        type: "timeline",
        provider: "codex",
        timestamp: "2026-05-01T10:00:00.000Z",
        item: {
          type: "assistant_message",
          text: "History loaded.",
          messageId: "message-history",
        },
      },
      {
        type: "timeline",
        provider: "codex",
        timestamp: "2026-05-01T10:00:01.000Z",
        item: {
          type: "compaction",
          status: "completed",
        },
      },
    ]);
  });

  test("retains native turn ids from persisted user messages", async () => {
    const session = createSession();
    session.client = {
      request: vi.fn(async () => ({
        thread: {
          turns: [
            {
              id: "native-turn-1",
              items: [
                {
                  type: "userMessage",
                  id: "message-history",
                  content: [{ type: "text", text: "History prompt" }],
                },
              ],
            },
          ],
        },
      })),
    };

    await Array.fromAsync(session.streamHistory());

    expect(asInternals(session).codexUserMessageTurns().resolve("message-history")).toEqual({
      index: 0,
      turnId: "native-turn-1",
    });
  });

  test("loads mixed legacy and MultiAgentV2 sub-agent history", async () => {
    const session = createSession();
    session.client = {
      request: vi.fn(async (method: string, params: unknown) => {
        if (method !== "thread/read") {
          return {};
        }
        const threadId = (params as { threadId?: string }).threadId;
        if (threadId !== "test-thread") {
          return {
            thread: {
              turns: [
                {
                  items: [
                    {
                      type: "agentMessage",
                      id: `message-${threadId}`,
                      text: `History from ${threadId}`,
                    },
                  ],
                },
              ],
            },
          };
        }
        return {
          thread: {
            turns: [
              {
                items: [
                  {
                    type: "collabAgentToolCall",
                    id: "legacy-spawn-history",
                    tool: "spawnAgent",
                    status: "completed",
                    prompt: "Legacy child",
                    receiverThreadIds: ["legacy-child-thread"],
                    agentsStates: { "legacy-child-thread": { status: "completed" } },
                  },
                  {
                    type: "subAgentActivity",
                    id: "legacy-native-name-history",
                    kind: "started",
                    agentThreadId: "legacy-child-thread",
                    agentPath: "/root/sentinel_child",
                  },
                  {
                    type: "subAgentActivity",
                    id: "v2-spawn-history",
                    kind: "started",
                    agentThreadId: "v2-child-thread",
                    agentPath: "/root/v2-child",
                  },
                ],
              },
            ],
          },
        };
      }),
    };

    const history: AgentStreamEvent[] = [];
    for await (const event of session.streamHistory()) {
      history.push(event);
    }
    expect(
      history.flatMap((event) =>
        event.type === "provider_subagent" && event.event.type === "upsert" ? [event.event] : [],
      ),
    ).toMatchObject([
      {
        type: "upsert",
        id: "legacy-child-thread",
        status: "completed",
        title: "Sentinel child",
      },
      { type: "upsert", id: "v2-child-thread", status: "completed" },
    ]);
    expect(
      history.flatMap((event) =>
        event.type === "provider_subagent" && event.event.type === "timeline" ? [event.event] : [],
      ),
    ).toEqual([
      {
        type: "timeline",
        id: "legacy-child-thread",
        item: {
          type: "assistant_message",
          messageId: "message-legacy-child-thread",
          text: "History from legacy-child-thread",
        },
      },
      {
        type: "timeline",
        id: "v2-child-thread",
        item: {
          type: "assistant_message",
          messageId: "message-v2-child-thread",
          text: "History from v2-child-thread",
        },
      },
    ]);
    expect(
      history
        .filter((event) => event.type === "timeline" && event.item.type === "tool_call")
        .map((event) => event.item),
    ).toMatchObject([
      {
        callId: "legacy-spawn-history",
        status: "completed",
        detail: {
          type: "sub_agent",
          description: "Legacy child",
          subAgentType: "Sentinel child",
        },
      },
      {
        callId: "v2-spawn-history",
        status: "completed",
        detail: { type: "sub_agent", description: "v2-child" },
      },
    ]);

    const liveEvents: AgentStreamEvent[] = [];
    session.subscribe((event) => liveEvents.push(event));
    await asInternals(session).handleNotification("turn/started", {
      threadId: "v2-child-thread",
      turn: { id: "v2-child-turn-after-resume" },
    });
    await asInternals(session).handleNotification("item/completed", {
      threadId: "test-thread",
      item: {
        type: "subAgentActivity",
        id: "v2-interaction-after-resume",
        kind: "interacted",
        agentThreadId: "v2-child-thread",
        agentPath: "/root/v2-child",
      },
    });
    await asInternals(session).handleNotification("item/agentMessage/delta", {
      threadId: "v2-child-thread",
      itemId: "v2-child-message-after-resume",
      delta: "More findings after resume.",
    });

    const liveToolCalls = liveEvents.flatMap((event) =>
      event.type === "timeline" && event.item.type === "tool_call" ? [event.item] : [],
    );
    expect(new Set(liveToolCalls.map((item) => item.callId))).toEqual(
      new Set(["v2-spawn-history"]),
    );
    expect(liveToolCalls.at(-1)).toMatchObject({
      status: "running",
      detail: { type: "sub_agent", log: "" },
    });

    liveEvents.length = 0;
    await asInternals(session).handleNotification("turn/started", {
      threadId: "legacy-child-thread",
      turn: { id: "legacy-child-turn-after-resume" },
    });
    await asInternals(session).handleNotification("item/agentMessage/delta", {
      threadId: "legacy-child-thread",
      itemId: "legacy-child-message-after-resume",
      delta: "Legacy findings after resume.",
    });
    expect(liveEvents.findLast((event) => event.type === "timeline")).toMatchObject({
      type: "timeline",
      item: {
        callId: "legacy-spawn-history",
        status: "running",
        detail: { type: "sub_agent", log: "" },
      },
    });
  });

  test("restores nested MultiAgentV2 ownership from persisted child threads", async () => {
    const session = createSession();
    session.client = {
      request: vi.fn(async (method: string, params: unknown) => {
        if (method !== "thread/read") {
          return {};
        }
        const threadId = (params as { threadId?: string }).threadId;
        const itemsByThreadId = {
          "test-thread": [
            {
              type: "subAgentActivity",
              id: "spawn-persisted-child",
              kind: "started",
              agentThreadId: "persisted-child",
              agentPath: "/root/persisted-child",
            },
            {
              type: "collabAgentToolCall",
              id: "root-wait-grandchild",
              tool: "wait",
              status: "completed",
              receiverThreadIds: ["persisted-grandchild"],
              agentsStates: { "persisted-grandchild": { status: "completed" } },
            },
          ],
          "persisted-child": [
            {
              type: "subAgentActivity",
              id: "spawn-persisted-grandchild",
              kind: "started",
              agentThreadId: "persisted-grandchild",
              agentPath: "/root/persisted-child/grandchild",
            },
          ],
        } as const;
        const items = threadId ? itemsByThreadId[threadId as keyof typeof itemsByThreadId] : [];
        return {
          thread: {
            turns: items ? [{ items }] : [],
          },
        };
      }),
    };

    const history: AgentStreamEvent[] = [];
    for await (const event of session.streamHistory()) {
      history.push(event);
    }
    const upserts = history.flatMap((event) =>
      event.type === "provider_subagent" && event.event.type === "upsert" ? [event.event] : [],
    );
    expect(upserts).toEqual([
      expect.objectContaining({ id: "persisted-child", parentSubagentId: null }),
      expect.objectContaining({
        id: "persisted-grandchild",
        parentSubagentId: "persisted-child",
      }),
    ]);
  });

  test("coalesces persisted MultiAgentV2 activity for one child into one terminal card", async () => {
    const session = createSession();
    session.client = {
      request: vi.fn(async (method: string, params: unknown) => {
        if (method !== "thread/read") {
          return {};
        }
        if ((params as { threadId?: string }).threadId !== "test-thread") {
          return { thread: { turns: [] } };
        }
        return {
          thread: {
            turns: [
              {
                items: [
                  {
                    type: "subAgentActivity",
                    id: "child-started-history",
                    kind: "started",
                    agentThreadId: "history-child-thread",
                    agentPath: "/root/history-child",
                    timestamp: "2026-07-09T10:00:00.000Z",
                  },
                  {
                    type: "subAgentActivity",
                    id: "child-interacted-history",
                    kind: "interacted",
                    agentThreadId: "history-child-thread",
                    agentPath: "/root/history-child",
                    timestamp: "2026-07-09T10:01:00.000Z",
                  },
                  {
                    type: "subAgentActivity",
                    id: "child-interrupted-history",
                    kind: "interrupted",
                    agentThreadId: "history-child-thread",
                    agentPath: "/root/history-child",
                    timestamp: "2026-07-09T10:02:00.000Z",
                  },
                ],
              },
            ],
          },
        };
      }),
    };

    const history: AgentStreamEvent[] = [];
    for await (const event of session.streamHistory()) {
      history.push(event);
    }
    expect(history).toEqual([
      {
        type: "provider_subagent",
        provider: "codex",
        event: expect.objectContaining({
          type: "upsert",
          id: "history-child-thread",
          status: "canceled",
        }),
      },
      {
        type: "timeline",
        provider: "codex",
        timestamp: "2026-07-09T10:00:00.000Z",
        item: expect.objectContaining({
          type: "tool_call",
          callId: "child-started-history",
          status: "canceled",
          detail: expect.objectContaining({
            type: "sub_agent",
            description: "history-child",
          }),
        }),
      },
    ]);
  });

  test("does not import a parent interaction from child history as another sub-agent", async () => {
    const appServer = createFakeCodexAppServer({
      "thread/read": (params) => {
        const threadId = (params as { threadId?: string }).threadId;
        if (threadId === "test-thread") {
          return {
            thread: {
              turns: [
                {
                  items: [
                    {
                      type: "subAgentActivity",
                      id: "child-started",
                      kind: "started",
                      agentThreadId: "child-thread",
                      agentPath: "/root/child",
                    },
                  ],
                },
              ],
            },
          };
        }
        return {
          thread: {
            turns: [
              {
                items: [
                  {
                    type: "subAgentActivity",
                    id: "parent-interacted",
                    kind: "interacted",
                    agentThreadId: "test-thread",
                    agentPath: "/root",
                  },
                ],
              },
            ],
          },
        };
      },
    });
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      { sessionId: "test-thread" },
      createTestLogger(),
      async () => appServer.child,
    );

    try {
      await session.connect();

      const providerSubagentIds = new Set<string>();
      for await (const event of session.streamHistory()) {
        if (event.type === "provider_subagent" && event.event.type === "upsert") {
          providerSubagentIds.add(event.event.id);
        }
      }

      expect(providerSubagentIds).toEqual(new Set(["child-thread"]));
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("does not register a parent interaction on a child thread as another sub-agent", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );
    const providerSubagentIds = new Set<string>();
    session.subscribe((event) => {
      if (event.type === "provider_subagent" && event.event.type === "upsert") {
        providerSubagentIds.add(event.event.id);
      }
    });

    try {
      const resultPromise = session.run("Delegate the investigation.");
      await appServer.waitForTurnStart();

      const child = waitForProviderSubagent(session, "child-thread");
      appServer.startsSubAgent({
        callId: "child-started",
        threadId: "child-thread",
        agentPath: "/root/child",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      await child;
      appServer.beginsSubAgentActivity({
        callId: "parent-interacted",
        threadId: "thread-1",
        parentThreadId: "child-thread",
        kind: "interacted",
        agentPath: "/root",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.completeTurn();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await resultPromise;

      expect(providerSubagentIds).toEqual(new Set(["child-thread"]));
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("uses Codex turn timestamps for timestamp-less persisted history items", async () => {
    const session = createSession();
    session.client = {
      request: vi.fn(async (method: string) => {
        if (method !== "thread/read") {
          return {};
        }
        return {
          thread: {
            turns: [
              {
                startedAt: 1_778_832_941,
                completedAt: 1_778_833_094,
                items: [
                  {
                    type: "userMessage",
                    id: "user-history",
                    content: [{ type: "text", text: "Check OpenCode timestamps." }],
                  },
                  {
                    type: "agentMessage",
                    id: "message-history",
                    text: "History loaded.",
                  },
                ],
              },
            ],
          },
        };
      }),
    };

    const history: AgentStreamEvent[] = [];
    for await (const event of session.streamHistory()) {
      history.push(event);
    }

    expect(history).toEqual([
      {
        type: "timeline",
        provider: "codex",
        timestamp: "2026-05-15T08:15:41.000Z",
        item: {
          type: "user_message",
          text: "Check OpenCode timestamps.",
          messageId: "user-history",
        },
      },
      {
        type: "timeline",
        provider: "codex",
        timestamp: "2026-05-15T08:18:14.000Z",
        item: {
          type: "assistant_message",
          text: "History loaded.",
          messageId: "message-history",
        },
      },
    ]);
  });

  test("preserves Codex app-server assistant item ids in persisted history", async () => {
    const session = createSession();
    session.client = {
      request: vi.fn(async (method: string) => {
        if (method !== "thread/read") {
          return {};
        }
        return {
          thread: {
            turns: [
              {
                items: [
                  {
                    type: "agentMessage",
                    id: "before-tool-message",
                    text: "I checked the workspace.",
                  },
                  {
                    type: "agentMessage",
                    id: "after-tool-message",
                    text: "The tests are green.",
                  },
                ],
              },
            ],
          },
        };
      }),
    };

    const history: AgentStreamEvent[] = [];
    for await (const event of session.streamHistory()) {
      history.push(event);
    }

    expect(history).toEqual([
      {
        type: "timeline",
        provider: "codex",
        item: {
          type: "assistant_message",
          text: "I checked the workspace.",
          messageId: "before-tool-message",
        },
      },
      {
        type: "timeline",
        provider: "codex",
        item: {
          type: "assistant_message",
          text: "The tests are green.",
          messageId: "after-tool-message",
        },
      },
    ]);
  });

  test("captures live Codex user message ids from item events", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    const userMessageItem = {
      type: "userMessage",
      id: "codex-user-live-1",
      content: [{ type: "text", text: "Use the native Codex id." }],
    };

    await asInternals(session).handleNotification("item/started", {
      threadId: "test-thread",
      item: userMessageItem,
    });
    await asInternals(session).handleNotification("item/completed", {
      threadId: "test-thread",
      item: userMessageItem,
    });

    expect(events).toEqual([
      {
        type: "timeline",
        provider: "codex",
        turnId: "test-turn",
        item: {
          type: "user_message",
          text: "Use the native Codex id.",
          messageId: "codex-user-live-1",
        },
      },
    ]);
  });

  test("emits Codex context compaction markers from live thread items", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("item/started", {
      threadId: "test-thread",
      item: {
        type: "contextCompaction",
        id: "compact-live",
      },
    });
    await asInternals(session).handleNotification("item/completed", {
      threadId: "test-thread",
      item: {
        type: "contextCompaction",
        id: "compact-live",
      },
    });

    expect(events).toEqual([
      {
        type: "timeline",
        provider: "codex",
        turnId: "test-turn",
        item: {
          type: "compaction",
          status: "loading",
        },
      },
      {
        type: "timeline",
        provider: "codex",
        turnId: "test-turn",
        item: {
          type: "compaction",
          status: "completed",
        },
      },
    ]);
  });

  test("emits a Codex sleep item as a running tool call and settles it on completion", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    const item = { type: "sleep", id: "sleep-live", durationMs: 300_000 };

    await asInternals(session).handleNotification("item/started", {
      threadId: "test-thread",
      item,
    });
    await asInternals(session).handleNotification("item/completed", {
      threadId: "test-thread",
      item,
    });

    const sleepCall = (status: "running" | "completed") => ({
      type: "timeline",
      provider: "codex",
      turnId: "test-turn",
      item: {
        type: "tool_call",
        callId: "sleep-live",
        name: "sleep",
        status,
        error: null,
        detail: {
          type: "plain_text",
          label: "5m",
          text: status === "running" ? "Sleeping for 5m" : "Slept for 5m",
        },
      },
    });
    expect(events).toEqual([sleepCall("running"), sleepCall("completed")]);
  });

  test("replays Codex sleep items from history, leaving an unfinished sleep running", async () => {
    const session = createSession();
    session.client = {
      request: vi.fn(async (method: string) =>
        method === "thread/read"
          ? {
              thread: {
                turns: [
                  {
                    id: "turn-done",
                    completedAt: 1_780_000_000,
                    items: [{ type: "sleep", id: "sleep-done", durationMs: 90_000 }],
                  },
                  {
                    id: "turn-active",
                    completedAt: null,
                    items: [
                      { type: "sleep", id: "sleep-woke", durationMs: 60_000 },
                      { type: "agentMessage", id: "after-sleep", text: "Back." },
                      { type: "sleep", id: "sleep-active", durationMs: 3_600_000 },
                    ],
                  },
                ],
              },
            }
          : {},
      ),
    };

    const history: AgentStreamEvent[] = [];
    for await (const event of session.streamHistory()) {
      history.push(event);
    }

    expect(
      history.flatMap((event) =>
        event.type === "timeline" && event.item.type === "tool_call"
          ? [[event.item.callId, event.item.status, event.item.detail]]
          : [],
      ),
    ).toEqual([
      [
        "sleep-done",
        "completed",
        { type: "plain_text", label: "1m 30s", text: "Slept for 1m 30s" },
      ],
      ["sleep-woke", "completed", { type: "plain_text", label: "1m", text: "Slept for 1m" }],
      ["sleep-active", "running", { type: "plain_text", label: "1h", text: "Sleeping for 1h" }],
    ]);
  });

  test.each([
    [{ durationMs: 30_000 }, { label: "30s", text: "Slept for 30s" }],
    [{ durationMs: 900 }, { label: "<1s", text: "Slept for <1s" }],
    [{ durationMs: 3_599_000 }, { label: "59m 59s", text: "Slept for 59m 59s" }],
    [{ durationMs: 9_000_000 }, { label: "2h 30m", text: "Slept for 2h 30m" }],
    [{ durationMs: 7_200_000 }, { label: "2h", text: "Slept for 2h" }],
    [{ durationMs: 0 }, { text: "Slept" }],
    [{}, { text: "Slept" }],
  ])("describes a Codex sleep item %j as %j", async (fields, expected) => {
    const timelineItem = await threadItemToTimeline({ type: "sleep", id: "sleep-1", ...fields });

    expect(timelineItem).toMatchObject({
      type: "tool_call",
      callId: "sleep-1",
      name: "sleep",
      status: "completed",
    });
    expect(timelineItem?.type === "tool_call" && timelineItem.detail).toEqual({
      type: "plain_text",
      ...expected,
    });
  });

  test("completes a pending Codex compaction when its turn ends", async () => {
    const { appServer, session, events, terminalEvent } = await startCompactionTurnTest();

    try {
      appServer.startsCompaction({
        threadId: "thread-1",
        itemId: "compact-without-completion",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.completeTurn();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await terminalEvent;

      expect(
        events.map((event) =>
          event.type === "timeline" ? `${event.item.type}:${event.item.status}` : event.type,
        ),
      ).toEqual(["compaction:loading", "compaction:completed", "turn_completed"]);
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("does not complete a Codex compaction twice when its item finishes before the turn", async () => {
    const { appServer, session, events, terminalEvent } = await startCompactionTurnTest();

    try {
      appServer.startsCompaction({
        threadId: "thread-1",
        itemId: "compact-completed-normally",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.completesCompaction({
        threadId: "thread-1",
        itemId: "compact-completed-normally",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.completeTurn();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await terminalEvent;

      expect(
        events.map((event) =>
          event.type === "timeline" ? `${event.item.type}:${event.item.status}` : event.type,
        ),
      ).toEqual(["compaction:loading", "compaction:completed", "turn_completed"]);
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("does not let a late compaction completion consume the current pending item", async () => {
    const { appServer, session, events, terminalEvent } = await startCompactionTurnTest();

    try {
      appServer.startsCompaction({ threadId: "thread-1", itemId: "current-compaction" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.completesCompaction({ threadId: "thread-1", itemId: "older-compaction" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.completeTurn();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await terminalEvent;

      expect(
        events.map((event) =>
          event.type === "timeline" ? `${event.item.type}:${event.item.status}` : event.type,
        ),
      ).toEqual(["compaction:loading", "compaction:completed", "turn_completed"]);
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test.each([
    { status: "failed", terminalType: "turn_failed" },
    { status: "interrupted", terminalType: "turn_canceled" },
  ])("completes a pending compaction before a $status turn", async ({ status, terminalType }) => {
    const { appServer, session, events, terminalEvent } = await startCompactionTurnTest();

    try {
      appServer.startsCompaction({ threadId: "thread-1", itemId: `compact-${status}` });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.completeTurn({
        status,
        error: status === "failed" ? { message: "Compaction failed" } : null,
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      await terminalEvent;

      expect(
        events.map((event) =>
          event.type === "timeline" ? `${event.item.type}:${event.item.status}` : event.type,
        ),
      ).toEqual(["compaction:loading", "compaction:completed", terminalType]);
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test.each([
    { info: { httpConnectionFailed: { httpStatusCode: 503 } }, code: "httpConnectionFailed" },
    { info: "serverOverloaded", code: "serverOverloaded" },
    { info: null, code: undefined },
    { info: {}, code: undefined },
    { info: { one: 1, two: 2 }, code: undefined },
  ])(
    "forwards only the failure variant of $info as the turn_failed code",
    async ({ info, code }) => {
      const { appServer, session, terminalEvent } = await startCompactionTurnTest();

      try {
        appServer.completeTurn({
          status: "failed",
          error: { message: "Request failed.", codexErrorInfo: info },
        });
        const event = await terminalEvent;

        expect(event).toMatchObject({ type: "turn_failed", error: "Request failed." });
        expect((event as Extract<AgentStreamEvent, { type: "turn_failed" }>).code).toBe(code);
        appServer.assertNoErrors();
      } finally {
        await session.close();
      }
    },
  );

  test("emits and dedupes Codex thread/compacted notifications", async () => {
    const session = createSession();
    session.activeForegroundTurnId = null;
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("thread/compacted", {
      threadId: "test-thread",
      turnId: "legacy-compact-turn",
    });
    await asInternals(session).handleNotification("item/completed", {
      threadId: "test-thread",
      item: {
        type: "contextCompaction",
        id: "legacy-compact-item",
      },
    });

    expect(events).toEqual([
      {
        type: "timeline",
        provider: "codex",
        turnId: "legacy-compact-turn",
        item: {
          type: "compaction",
          status: "completed",
        },
      },
    ]);
  });

  test("emits consecutive Codex thread/compacted notifications", async () => {
    const session = createSession();
    session.activeForegroundTurnId = null;
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("thread/compacted", {
      threadId: "test-thread",
      turnId: "legacy-compact-turn-1",
    });
    await asInternals(session).handleNotification("thread/compacted", {
      threadId: "test-thread",
      turnId: "legacy-compact-turn-2",
    });

    expect(events).toEqual([
      {
        type: "timeline",
        provider: "codex",
        turnId: "legacy-compact-turn-1",
        item: {
          type: "compaction",
          status: "completed",
        },
      },
      {
        type: "timeline",
        provider: "codex",
        turnId: "legacy-compact-turn-2",
        item: {
          type: "compaction",
          status: "completed",
        },
      },
    ]);
  });

  test("shows Codex stream reconnects as one status line until the reply resumes", async () => {
    const { appServer, session, events, terminalEvent } = await startStatusNoticeTurnTest();

    try {
      for (const attempt of ["2/5", "3/5"]) {
        appServer.reportsTurnError({
          threadId: "thread-1",
          turnId: "codex-turn-1",
          message: `Reconnecting... ${attempt}`,
          additionalDetails: "stream disconnected before completion: idle timeout waiting for SSE",
          willRetry: true,
        });
      }
      // A message steered into the turn while it waits is not the stream coming back.
      emitCodexUserMessage(appServer, {
        id: "steer",
        text: "Still there?",
        turnId: "codex-turn-1",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(events.map(describeStatusNotice)).toEqual([
        "running: Reconnecting... 2/5",
        "running: Reconnecting... 3/5",
      ]);

      appServer.says({ threadId: "thread-1", itemId: "reply", text: "Back online." });
      await new Promise<void>((resolve) => setImmediate(resolve));
      appServer.completeTurn();
      await terminalEvent;

      expect(events.map(describeStatusNotice)).toEqual([
        "running: Reconnecting... 2/5",
        "running: Reconnecting... 3/5",
        "completed: Reconnected",
        "turn_completed",
      ]);
      const retryRows = events.flatMap((event) =>
        event.type === "timeline" && event.item.type === "tool_call" ? [event.item] : [],
      );
      expect(new Set(retryRows.map((row) => row.callId)).size).toBe(1);
      expect(retryRows[1]?.detail).toEqual({
        type: "plain_text",
        label: "Reconnecting... 3/5",
        text: "stream disconnected before completion: idle timeout waiting for SSE",
        icon: "sparkles",
      });
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("keeps one root reconnect row while a child completes", async () => {
    const { appServer, session, events, terminalEvent } = await startStatusNoticeTurnTest();
    try {
      appServer.reportsTurnError({
        threadId: "thread-1",
        turnId: "codex-turn-1",
        message: "Reconnecting... 1/2",
        willRetry: true,
      });
      // Codex reports a child's completion on the root thread, independently
      // of whether the root model stream has recovered.
      appServer.beginsSubAgentActivity({
        callId: "subagent-completed-child-turn",
        threadId: "child-thread",
        parentThreadId: "thread-1",
        agentPath: "/root/child",
        kind: "completed",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(events.map(describeStatusNotice)).toEqual(["running: Reconnecting... 1/2"]);

      appServer.reportsTurnError({
        threadId: "thread-1",
        turnId: "codex-turn-1",
        message: "Reconnecting... 2/2",
        willRetry: true,
      });
      appServer.says({ threadId: "thread-1", itemId: "reply", text: "Root recovered." });
      appServer.completeTurn();
      await terminalEvent;
      expect(events.map(describeStatusNotice)).toEqual([
        "running: Reconnecting... 1/2",
        "running: Reconnecting... 2/2",
        "completed: Reconnected",
        "turn_completed",
      ]);
      const rows = events.flatMap((event) =>
        event.type === "timeline" && event.item.type === "tool_call" ? [event.item] : [],
      );
      expect(new Set(rows.map((row) => row.callId)).size).toBe(1);
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("fails queued reconnect notices before reporting process disconnection", async () => {
    const { appServer, session, events, terminalEvent } = await startStatusNoticeTurnTest();
    try {
      for (const attempt of ["1/2", "2/2"]) {
        appServer.reportsTurnError({
          threadId: "thread-1",
          turnId: "codex-turn-1",
          message: `Reconnecting... ${attempt}`,
          willRetry: true,
        });
      }
      // Exit before the session's ordered notification queue has drained.
      appServer.disconnect();
      await terminalEvent;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(events.map(describeStatusNotice)).toEqual([
        "running: Reconnecting... 1/2",
        "running: Reconnecting... 2/2",
        "failed: Reconnecting... 2/2",
        "turn_failed",
      ]);
      const rows = events.flatMap((event) =>
        event.type === "timeline" && event.item.type === "tool_call" ? [event.item] : [],
      );
      expect(new Set(rows.map((row) => row.callId)).size).toBe(1);
      expect(new Set(events.map((event) => event.turnId)).size).toBe(1);
      expect(events[0]?.turnId).toBeTruthy();
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("cancels the reconnect row before closing its session", async () => {
    const { appServer, session, events } = await startStatusNoticeTurnTest();
    try {
      appServer.reportsTurnError({
        threadId: "thread-1",
        turnId: "codex-turn-1",
        message: "Reconnecting... 1/2",
        willRetry: true,
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      await session.close();
      expect(events.map(describeStatusNotice)).toEqual([
        "running: Reconnecting... 1/2",
        "canceled: Reconnecting... 1/2",
      ]);
      const rows = events.flatMap((event) =>
        event.type === "timeline" && event.item.type === "tool_call" ? [event.item] : [],
      );
      expect(new Set(rows.map((row) => row.callId)).size).toBe(1);
      // Closing again must not publish another terminal update.
      await session.close();
      expect(events).toHaveLength(2);
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("fails the reconnect status line with the turn when Codex stops retrying", async () => {
    const { appServer, session, events, terminalEvent } = await startStatusNoticeTurnTest();

    try {
      appServer.reportsTurnError({
        threadId: "thread-1",
        turnId: "codex-turn-1",
        message: "Reconnecting... 5/5",
        additionalDetails: "stream disconnected before completion: idle timeout waiting for SSE",
        willRetry: true,
      });
      appServer.reportsTurnError({
        threadId: "thread-1",
        turnId: "codex-turn-1",
        message: "stream disconnected before completion: idle timeout waiting for SSE",
        willRetry: false,
      });
      appServer.completeTurn({
        status: "failed",
        error: { message: "stream disconnected before completion: idle timeout waiting for SSE" },
      });
      await terminalEvent;

      expect(events.map(describeStatusNotice)).toEqual([
        "running: Reconnecting... 5/5",
        "failed: Reconnecting... 5/5",
        "turn_failed",
      ]);
      expect(events[1]).toMatchObject({
        item: { error: "stream disconnected before completion: idle timeout waiting for SSE" },
      });
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("shows each Codex warning once as a notice in the thread", async () => {
    const { appServer, session, events, terminalEvent } = await startStatusNoticeTurnTest();
    const missingMetadata =
      "Model metadata for `mock-model` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.";

    try {
      appServer.warns({ threadId: "thread-1", message: missingMetadata });
      appServer.warns({
        threadId: null,
        message: "Falling back from WebSockets to HTTPS transport.",
      });
      // Codex repeats the missing-metadata warning on every turn.
      appServer.warns({ threadId: "thread-1", message: missingMetadata });
      appServer.completeTurn();
      await terminalEvent;

      expect(events.map(describeStatusNotice)).toEqual([
        `warning: ${missingMetadata}`,
        "warning: Falling back from WebSockets to HTTPS transport.",
        "turn_completed",
      ]);
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("does not replace a persisted Codex thread when app-server resume fails", async () => {
    const session = createSession({ thinkingOptionId: "medium" });
    session.currentThreadId = "archived-thread-id";
    const requests: Array<{ method: string; params: unknown }> = [];
    session.client = {
      request: vi.fn(async (method: string, params: unknown) => {
        requests.push({ method, params });
        if (method === "thread/loaded/list") {
          return { data: [] };
        }
        if (method === "thread/resume") {
          throw new Error("no tool-call found for thread id archived-thread-id");
        }
        if (method === "thread/start") {
          return { thread: { id: "replacement-empty-thread-id" } };
        }
        return {};
      }),
    };

    await expect(asInternals(session).ensureThreadLoaded()).rejects.toThrow(
      "no tool-call found for thread id archived-thread-id",
    );

    expect(session.currentThreadId).toBe("archived-thread-id");
    expect(requests).toEqual([
      { method: "thread/loaded/list", params: {} },
      {
        method: "thread/resume",
        params: {
          threadId: "archived-thread-id",
          cwd: "/tmp/codex-question-test",
          excludeTurns: true,
        },
      },
    ]);
  });

  test("appends blank-line spacing to /goal status messages", async () => {
    const requests: Array<{ method: string; params: unknown }> = [];
    const session = createSession({}, { goalsEnabled: true });
    session.client = {
      request: vi.fn(async (method: string, params: unknown) => {
        requests.push({ method, params });
        if (method === "thread/loaded/list") {
          return { data: ["test-thread"] };
        }
        return {};
      }),
    };

    const handler = session.tryHandleOutOfBand?.("/goal ship feature");
    expect(handler).not.toBeNull();

    const events: AgentStreamEvent[] = [];
    await handler?.run({ emit: (event) => events.push(event) });

    expect(requests).toContainEqual({
      method: "thread/goal/set",
      params: {
        threadId: "test-thread",
        objective: "ship feature",
        status: "active",
      },
    });
    expect(events).toEqual([
      {
        type: "timeline",
        provider: "codex",
        item: {
          type: "assistant_message",
          text: "Goal set: ship feature\n\n",
        },
      },
    ]);
  });

  test("lists /compact and sends Codex compaction out of band", async () => {
    const requests: Array<{ method: string; params: unknown }> = [];
    const session = createSession();
    session.client = {
      request: vi.fn(async (method: string, params: unknown) => {
        requests.push({ method, params });
        if (method === "thread/loaded/list") {
          return { data: ["test-thread"] };
        }
        if (method === "skills/list") {
          return { data: [] };
        }
        return {};
      }),
    };

    await expect(session.listCommands?.()).resolves.toContainEqual({
      name: "compact",
      description: "Summarize conversation to prevent hitting the context limit",
      argumentHint: "",
      kind: "command",
    });

    const handler = session.tryHandleOutOfBand?.("/compact");
    expect(handler).not.toBeNull();

    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    await handler?.run({ emit: (event) => events.push(event) });
    await asInternals(session).handleNotification("item/started", {
      threadId: "test-thread",
      item: {
        type: "contextCompaction",
        id: "manual-compact",
      },
    });
    await asInternals(session).handleNotification("item/completed", {
      threadId: "test-thread",
      item: {
        type: "contextCompaction",
        id: "manual-compact",
      },
    });

    expect(requests).toContainEqual({
      method: "thread/compact/start",
      params: { threadId: "test-thread" },
    });
    expect(events).toEqual([
      {
        type: "timeline",
        provider: "codex",
        turnId: "test-turn",
        item: {
          type: "compaction",
          status: "loading",
          trigger: "manual",
        },
      },
      {
        type: "timeline",
        provider: "codex",
        turnId: "test-turn",
        item: {
          type: "compaction",
          status: "completed",
          trigger: "manual",
        },
      },
    ]);
  });

  test("maps question responses from headers back to question ids and completes the tool call", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    const pendingResponse = asInternals(session).handleToolApprovalRequest({
      itemId: "call-question-2",
      threadId: "thread-1",
      turnId: "turn-1",
      questions: [
        {
          id: "favorite_drink",
          header: "Drink",
          question: "Which drink do you want?",
          options: [{ label: "Coffee" }, { label: "Tea" }],
        },
      ],
    });

    await session.respondToPermission("permission-call-question-2", {
      behavior: "allow",
      updatedInput: {
        answers: {
          Drink: "Tea",
        },
      },
    });

    await expect(pendingResponse).resolves.toEqual({
      answers: {
        favorite_drink: { answers: ["Tea"] },
      },
    });
    expect(events.at(-2)).toEqual({
      type: "permission_resolved",
      provider: "codex",
      turnId: "test-turn",
      requestId: "permission-call-question-2",
      resolution: {
        behavior: "allow",
        updatedInput: {
          answers: {
            Drink: "Tea",
          },
        },
      },
    });
    expect(events.at(-1)).toEqual({
      type: "timeline",
      provider: "codex",
      turnId: "test-turn",
      item: {
        type: "tool_call",
        callId: "call-question-2",
        name: "request_user_input",
        status: "completed",
        error: null,
        detail: {
          type: "plain_text",
          text: "Drink: Which drink do you want?\nOptions: Coffee, Tea\n\nAnswers:\n\nfavorite_drink: Tea",
          icon: "brain",
        },
        metadata: {
          questions: [
            {
              id: "favorite_drink",
              header: "Drink",
              question: "Which drink do you want?",
              options: [{ label: "Coffee" }, { label: "Tea" }],
            },
          ],
          answers: {
            favorite_drink: ["Tea"],
          },
        },
      },
    });
  });

  test("emits a synthetic plan approval permission after a successful Codex plan turn", async () => {
    const session = createSession({
      providerOptions: { plan_mode: true, service_tier: "fast" },
    });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("turn/started", {
      turn: { id: "turn-plan-1" },
    });
    await asInternals(session).handleNotification("turn/plan/updated", {
      plan: [
        { step: "Inspect the existing auth flow", status: "completed" },
        { step: "Implement the button behavior", status: "pending" },
      ],
    });
    await asInternals(session).handleNotification("turn/completed", {
      turn: { status: "completed", error: null },
    });

    expect(events.at(-3)).toEqual({
      type: "timeline",
      provider: "codex",
      turnId: "test-turn",
      item: {
        type: "tool_call",
        callId: session.getPendingPermissions()[0]?.id,
        name: "plan_approval",
        status: "running",
        error: null,
        detail: {
          type: "plan",
          text: "- Inspect the existing auth flow\n- Implement the button behavior",
        },
      },
    });
    expect(events.at(-2)).toEqual({
      type: "permission_requested",
      provider: "codex",
      turnId: "test-turn",
      request: expect.objectContaining({
        provider: "codex",
        name: "CodexPlanApproval",
        kind: "plan",
        title: "Plan",
        input: {
          plan: "- Inspect the existing auth flow\n- Implement the button behavior",
        },
        actions: [
          expect.objectContaining({
            id: "dismiss",
            label: "Dismiss",
            behavior: "deny",
          }),
          expect.objectContaining({
            id: "implement",
            label: "Implement",
            behavior: "allow",
          }),
        ],
      }),
    });
    expect(events.at(-1)).toEqual({
      type: "turn_completed",
      provider: "codex",
      turnId: "test-turn",
      usage: undefined,
    });
  });

  test("does not complete Codex plan timeline cards while plan approval is pending", async () => {
    const session = createSession({
      providerOptions: { plan_mode: true, service_tier: "fast" },
    });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("turn/started", {
      turn: { id: "turn-plan-thread-item" },
    });
    await asInternals(session).handleNotification("item/completed", {
      item: {
        id: "plan-item-1",
        type: "plan",
        text: "- Inspect README\n- Add a short note",
      },
    });
    await asInternals(session).handleNotification("turn/completed", {
      turn: { status: "completed", error: null },
    });

    expect(events).not.toContainEqual(
      expect.objectContaining({
        type: "timeline",
        item: expect.objectContaining({
          type: "tool_call",
          status: "completed",
          detail: expect.objectContaining({ type: "plan" }),
        }),
      }),
    );
    expect(events.at(-2)).toEqual({
      type: "permission_requested",
      provider: "codex",
      turnId: "test-turn",
      request: expect.objectContaining({
        provider: "codex",
        name: "CodexPlanApproval",
        kind: "plan",
        input: {
          plan: "- Inspect README\n- Add a short note",
        },
      }),
    });
  });

  test("replaces a pending synthetic plan approval when a later plan completes", async () => {
    const session = createSession({
      providerOptions: { plan_mode: true },
    });

    await asInternals(session).handleNotification("turn/started", {
      turn: { id: "turn-plan-first" },
    });
    await asInternals(session).handleNotification("turn/plan/updated", {
      plan: [{ step: "Implement the first plan", status: "pending" }],
    });
    await asInternals(session).handleNotification("turn/completed", {
      turn: { status: "completed", error: null },
    });

    await asInternals(session).handleNotification("turn/started", {
      turn: { id: "turn-plan-second" },
    });
    await asInternals(session).handleNotification("turn/plan/updated", {
      plan: [{ step: "Implement the revised plan", status: "pending" }],
    });
    await asInternals(session).handleNotification("turn/completed", {
      turn: { status: "completed", error: null },
    });

    expect(session.getPendingPermissions()).toEqual([
      expect.objectContaining({
        kind: "plan",
        input: { plan: "- Implement the revised plan" },
      }),
    ]);
  });

  test("dismisses a pending synthetic plan approval after a new prompt is accepted", async () => {
    const session = createSession({
      providerOptions: { plan_mode: true },
    });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("turn/started", {
      turn: { id: "turn-plan-pending" },
    });
    await asInternals(session).handleNotification("turn/plan/updated", {
      plan: [{ step: "Implement the original plan", status: "pending" }],
    });
    await asInternals(session).handleNotification("turn/completed", {
      turn: { status: "completed", error: null },
    });
    const pendingPlan = session.getPendingPermissions()[0];
    expect(pendingPlan).toBeDefined();

    session.activeForegroundTurnId = null;
    session.client = createStub<CodexClientLike>({
      request: async (method) => {
        if (method === "thread/loaded/list") return { data: ["test-thread"] };
        if (method === "turn/start") return {};
        throw new Error(`Unexpected request: ${method}`);
      },
    });

    await session.startTurn("Revise the plan to include tests");

    expect(session.getPendingPermissions()).toEqual([]);
    expect(events).toContainEqual({
      type: "permission_resolved",
      provider: "codex",
      requestId: pendingPlan!.id,
      resolution: {
        behavior: "deny",
        message: "Dismissed by a new prompt",
      },
    });
  });

  test("makes the old plan non-actionable while a new prompt is being prepared", async () => {
    const session = createSession({
      providerOptions: { plan_mode: true },
    });

    await asInternals(session).handleNotification("turn/started", {
      turn: { id: "turn-plan-pending" },
    });
    await asInternals(session).handleNotification("turn/plan/updated", {
      plan: [{ step: "Implement the original plan", status: "pending" }],
    });
    await asInternals(session).handleNotification("turn/completed", {
      turn: { status: "completed", error: null },
    });
    const pendingPlan = session.getPendingPermissions()[0];
    expect(pendingPlan).toBeDefined();

    let continuePromptSetup: (() => void) | undefined;
    let markPromptSetupStarted: (() => void) | undefined;
    const promptSetupStarted = new Promise<void>((resolve) => {
      markPromptSetupStarted = resolve;
    });
    session.activeForegroundTurnId = null;
    session.client = createStub<CodexClientLike>({
      request: async (method) => {
        if (method === "thread/loaded/list") {
          markPromptSetupStarted?.();
          await new Promise<void>((resolve) => {
            continuePromptSetup = resolve;
          });
          return { data: ["test-thread"] };
        }
        if (method === "turn/start") return {};
        throw new Error(`Unexpected request: ${method}`);
      },
    });

    const startTurn = session.startTurn("Revise the plan");
    await promptSetupStarted;

    expect(session.getPendingPermissions()).toEqual([]);
    await expect(
      session.respondToPermission(pendingPlan!.id, {
        behavior: "allow",
        selectedActionId: "implement",
      }),
    ).rejects.toThrow(
      `No pending Codex app-server permission request with id '${pendingPlan!.id}'`,
    );

    continuePromptSetup?.();
    await startTurn;
  });

  test("does not dismiss a new plan approval emitted while a prompt is being accepted", async () => {
    const session = createSession({
      providerOptions: { plan_mode: true },
    });

    await asInternals(session).handleNotification("turn/started", {
      turn: { id: "turn-plan-pending" },
    });
    await asInternals(session).handleNotification("turn/plan/updated", {
      plan: [{ step: "Implement the original plan", status: "pending" }],
    });
    await asInternals(session).handleNotification("turn/completed", {
      turn: { status: "completed", error: null },
    });

    let acceptPrompt: (() => void) | undefined;
    let markPromptRequested: (() => void) | undefined;
    const promptRequested = new Promise<void>((resolve) => {
      markPromptRequested = resolve;
    });
    session.activeForegroundTurnId = null;
    session.client = createStub<CodexClientLike>({
      request: async (method) => {
        if (method === "thread/loaded/list") return { data: ["test-thread"] };
        if (method === "turn/start") {
          markPromptRequested?.();
          return await new Promise<void>((resolve) => {
            acceptPrompt = resolve;
          });
        }
        throw new Error(`Unexpected request: ${method}`);
      },
    });

    const startTurn = session.startTurn("Revise the plan");
    await promptRequested;
    await asInternals(session).handleNotification("turn/plan/updated", {
      plan: [{ step: "Implement the newer plan", status: "pending" }],
    });
    await asInternals(session).handleNotification("turn/completed", {
      turn: { status: "completed", error: null },
    });
    acceptPrompt?.();
    await startTurn;

    expect(session.getPendingPermissions()).toEqual([
      expect.objectContaining({ input: { plan: "- Implement the newer plan" } }),
    ]);
  });

  test("keeps a synthetic plan dismissed when a new prompt is rejected", async () => {
    const session = createSession({
      providerOptions: { plan_mode: true },
    });

    await asInternals(session).handleNotification("turn/started", {
      turn: { id: "turn-plan-pending" },
    });
    await asInternals(session).handleNotification("turn/plan/updated", {
      plan: [{ step: "Implement the original plan", status: "pending" }],
    });
    await asInternals(session).handleNotification("turn/completed", {
      turn: { status: "completed", error: null },
    });
    const pendingPlan = session.getPendingPermissions()[0];
    expect(pendingPlan).toBeDefined();

    session.activeForegroundTurnId = null;
    session.client = createStub<CodexClientLike>({
      request: async (method) => {
        if (method === "thread/loaded/list") return { data: ["test-thread"] };
        if (method === "turn/start") throw new Error("Prompt rejected");
        throw new Error(`Unexpected request: ${method}`);
      },
    });

    await expect(session.startTurn("Revise the plan")).rejects.toThrow("Prompt rejected");

    expect(session.getPendingPermissions()).toEqual([]);
  });

  test("emits imageView paths with spaces as valid assistant markdown images", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("item/completed", {
      item: {
        id: "image-view-1",
        type: "imageView",
        path: "/tmp/paseo image.png",
      },
    });

    expect(events).toEqual([
      {
        type: "timeline",
        provider: "codex",
        turnId: "test-turn",
        item: {
          type: "assistant_message",
          messageId: "tool-image:image-view-1:0",
          text: "\n\n![Image](file:///tmp/paseo%20image.png)\n\n",
        },
      },
    ]);
  });

  test.each([
    ["savedPath", { savedPath: "/tmp/generated-camel.png" }, "file:///tmp/generated-camel.png"],
    ["saved_path", { saved_path: "/tmp/generated-snake.png" }, "file:///tmp/generated-snake.png"],
  ])(
    "emits imageGeneration thread items with %s as assistant markdown images",
    async (_fieldName, imageFields, expectedPath) => {
      const session = createSession();
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));

      await asInternals(session).handleNotification("item/completed", {
        item: {
          id: `image-generation-${_fieldName}`,
          type: "imageGeneration",
          status: "completed",
          ...imageFields,
        },
      });

      expect(events).toEqual([
        {
          type: "timeline",
          provider: "codex",
          turnId: "test-turn",
          item: {
            type: "assistant_message",
            messageId: `tool-image:image-generation-${_fieldName}:0`,
            text: `\n\n![Image](${expectedPath})\n\n`,
          },
        },
      ]);
    },
  );

  // Executing many distinct regexes first makes V8 switch them to the native path that
  // overflows its stack on multi-megabyte input, which is how #12716 failed in the daemon.
  function warmUpDistinctRegexps(): void {
    for (let i = 0; i < 16_000; i += 1) {
      const pattern = new RegExp(`^${i}[A-Za-z0-9+/]+={0,2}$`);
      pattern.test("abc");
      pattern.test("abc");
    }
  }

  test("replays a saved imageGeneration with a large raw base64 result", async () => {
    warmUpDistinctRegexps();
    const session = createSession();
    const item = {
      type: "imageGeneration",
      id: "saved-image",
      status: "completed",
      savedPath: "/tmp/generated.png",
      result: "A".repeat(4_200_200),
    };
    session.client = {
      request: vi.fn(async () => ({ thread: { turns: [{ items: [item] }] } })),
    };

    await expect(Array.fromAsync(session.streamHistory())).resolves.toMatchObject([
      {
        type: "timeline",
        item: {
          type: "assistant_message",
          text: "\n\n![Image](file:///tmp/generated.png)\n\n",
        },
      },
    ]);
  });

  test("materializes a large raw base64 imageGeneration without a saved path", async () => {
    warmUpDistinctRegexps();
    const bytes = Buffer.alloc(3 * 1024 * 1024 + 1, 0xfb);
    const item = await threadItemToTimeline({
      type: "imageGeneration",
      id: "inline-image",
      status: "completed",
      result: bytes.toString("base64"),
    });
    if (item?.type !== "assistant_message") throw new Error("Expected a rendered image");
    const source = markdownImageSource(item.text);
    try {
      expect(readFileSync(source).equals(bytes)).toBe(true);
    } finally {
      rmSync(source, { force: true });
    }
  });

  test("materializes imageGeneration base64 results before rendering markdown", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("item/completed", {
      item: {
        id: "image-generation-base64",
        type: "imageGeneration",
        status: "completed",
        result: `data:image/png;base64,${ONE_BY_ONE_PNG_BASE64}`,
      },
    });

    expect(events).toHaveLength(1);
    const event = events[0];
    expect(event).toMatchObject({
      type: "timeline",
      provider: "codex",
      turnId: "test-turn",
      item: { type: "assistant_message" },
    });
    if (event?.type !== "timeline" || event.item.type !== "assistant_message") {
      throw new Error("Expected assistant timeline event");
    }
    expect(event.item.text).not.toContain("data:image");
    expect(event.item.text).not.toContain(ONE_BY_ONE_PNG_BASE64);
    const source = markdownImageSource(event.item.text);
    expect(source).toMatch(/paseo-attachments(?:-[^\\/]+)?[\\/].+\.png$/);
    expect(existsSync(source)).toBe(true);
    rmSync(source, { force: true });
  });

  test("mcpToolCall image content emits a completed tool call plus assistant markdown image", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => appServer.child,
    );
    const events: AgentStreamEvent[] = [];
    const timelineEvents: Array<Extract<AgentStreamEvent, { type: "timeline" }>> = [];
    const timelineItemsReceived = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        unsubscribe();
        reject(new Error("Timed out waiting for MCP image timeline events"));
      }, 1000);
      const unsubscribe = session.subscribe((event) => {
        events.push(event);
        if (event.type !== "timeline") {
          return;
        }
        timelineEvents.push(event);
        if (timelineEvents.length === 2) {
          clearTimeout(timeout);
          unsubscribe();
          resolve();
        }
      });
    });

    try {
      const { turnId } = await session.startTurn("capture a browser screenshot");
      appServer.child.stdout.write(
        `${JSON.stringify({
          method: "item/completed",
          params: {
            item: {
              id: "mcp-browser-screenshot",
              type: "mcpToolCall",
              status: "completed",
              server: "paseo",
              tool: "browser_screenshot",
              arguments: { browserId: "11111111-1111-4111-8111-111111111111" },
              result: {
                content: [
                  { type: "text", text: "Captured browser screenshot (1x1)." },
                  { type: "image", data: ONE_BY_ONE_PNG_BASE64, mimeType: "image/png" },
                ],
                structuredContent: {
                  ok: true,
                  result: {
                    command: "screenshot",
                    browserId: "11111111-1111-4111-8111-111111111111",
                    mimeType: "image/png",
                    width: 1,
                    height: 1,
                  },
                },
              },
            },
          },
        })}\n`,
      );

      await timelineItemsReceived;

      expect(timelineEvents).toEqual([
        {
          type: "timeline",
          provider: "codex",
          turnId,
          item: {
            type: "tool_call",
            callId: "mcp-browser-screenshot",
            name: "paseo.browser_screenshot",
            mcp: { server: "paseo", tool: "browser_screenshot" },
            status: "completed",
            error: null,
            detail: {
              type: "unknown",
              input: { browserId: "11111111-1111-4111-8111-111111111111" },
              output: {
                content: [
                  { type: "text", text: "Captured browser screenshot (1x1)." },
                  { type: "text", text: "[image]" },
                ],
                structuredContent: {
                  ok: true,
                  result: {
                    command: "screenshot",
                    browserId: "11111111-1111-4111-8111-111111111111",
                    mimeType: "image/png",
                    width: 1,
                    height: 1,
                  },
                },
              },
            },
          },
        },
        {
          type: "timeline",
          provider: "codex",
          turnId,
          item: expect.objectContaining({ type: "assistant_message" }),
        },
      ]);
      const imageEvent = timelineEvents[1];
      if (imageEvent.item.type !== "assistant_message") {
        throw new Error("Expected assistant image timeline event");
      }
      expect(JSON.stringify(events)).not.toContain(ONE_BY_ONE_PNG_BASE64);
      const source = markdownImageSource(imageEvent.item.text);
      expect(source).toMatch(/paseo-attachments(?:-[^\\/]+)?[\\/].+\.png$/);
      expect(existsSync(source)).toBe(true);
      rmSync(source, { force: true });
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  });

  test("ignores incomplete imageGeneration thread items without failing the turn", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    expect(
      async () =>
        await asInternals(session).handleNotification("item/completed", {
          item: {
            id: "image-generation-incomplete",
            type: "imageGeneration",
            status: "in_progress",
          },
        }),
    ).not.toThrow();
    await asInternals(session).handleNotification("turn/completed", {
      turn: { status: "completed", error: null },
    });

    expect(events).toEqual([
      {
        type: "turn_completed",
        provider: "codex",
        turnId: "test-turn",
        usage: undefined,
      },
    ]);
  });

  test.each([
    [
      "a usage limit",
      { type: "usageLimitExceeded", limitId: "image_gen", resetsAt: 1786150800 },
      { type: "usageLimitExceeded", limitId: "image_gen", resetsAt: 1786150800 },
    ],
    ["no failure details", null, { message: "Image generation failed" }],
  ])(
    "emits failed imageGeneration items with %s as failed tool calls",
    async (_label, failure, expectedError) => {
      const session = createSession();
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));

      await asInternals(session).handleNotification("item/completed", {
        item: {
          id: "image-generation-failed",
          type: "imageGeneration",
          status: "failed",
          revisedPrompt: "paint a blue whale",
          result: "",
          transparentBackground: null,
          failure,
          savedPath: null,
        },
      });

      expect(events).toEqual([
        {
          type: "timeline",
          provider: "codex",
          turnId: "test-turn",
          item: {
            type: "tool_call",
            callId: "image-generation-failed",
            name: "image_generation",
            status: "failed",
            error: expectedError,
            detail: {
              type: "unknown",
              input: { prompt: "paint a blue whale" },
              output: null,
            },
          },
        },
      ]);
    },
  );

  test("keeps failed imageGeneration items in persisted history", async () => {
    const session = createSession();
    session.client = {
      request: vi.fn(async () => ({
        thread: {
          turns: [
            {
              items: [
                {
                  type: "imageGeneration",
                  id: "image-generation-failed",
                  status: "failed",
                  revisedPrompt: "paint a blue whale",
                  result: "",
                  transparentBackground: null,
                  failure: { type: "usageLimitExceeded", limitId: "image_gen", resetsAt: null },
                  savedPath: null,
                },
              ],
            },
          ],
        },
      })),
    };

    const history: AgentStreamEvent[] = [];
    for await (const event of session.streamHistory()) {
      history.push(event);
    }

    expect(history).toEqual([
      {
        type: "timeline",
        provider: "codex",
        item: {
          type: "tool_call",
          callId: "image-generation-failed",
          name: "image_generation",
          status: "failed",
          error: { type: "usageLimitExceeded", limitId: "image_gen", resetsAt: null },
          detail: {
            type: "unknown",
            input: { prompt: "paint a blue whale" },
            output: null,
          },
        },
      },
    ]);
  });

  test("emits usage_updated on token usage updates and keeps usage on turn completion", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("thread/tokenUsage/updated", {
      tokenUsage: {
        model_context_window: 200000,
        last: {
          total_tokens: 50000,
          inputTokens: 30000,
          cachedInputTokens: 5000,
          outputTokens: 15000,
        },
      },
    });
    await asInternals(session).handleNotification("turn/completed", {
      turn: { status: "completed", error: null },
    });

    expect(events).toContainEqual({
      type: "usage_updated",
      provider: "codex",
      turnId: "test-turn",
      usage: {
        inputTokens: 30000,
        cachedInputTokens: 5000,
        outputTokens: 15000,
        contextWindowMaxTokens: 200000,
        contextWindowUsedTokens: 50000,
      },
    });
    expect(events.at(-1)).toEqual({
      type: "turn_completed",
      provider: "codex",
      turnId: "test-turn",
      usage: {
        inputTokens: 30000,
        cachedInputTokens: 5000,
        outputTokens: 15000,
        contextWindowMaxTokens: 200000,
        contextWindowUsedTokens: 50000,
      },
    });
  });

  test("streams Codex assistant message deltas and does not replay completed text", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("item/agentMessage/delta", {
      itemId: "assistant-item-1",
      delta: "Hel",
    });
    await asInternals(session).handleNotification("item/agentMessage/delta", {
      itemId: "assistant-item-1",
      delta: "lo",
    });
    await asInternals(session).handleNotification("item/completed", {
      item: {
        id: "assistant-item-1",
        type: "agentMessage",
        text: "Hello",
      },
    });

    expect(events).toEqual([
      {
        type: "timeline",
        provider: "codex",
        turnId: "test-turn",
        item: { type: "assistant_message", text: "Hel", messageId: "assistant-item-1" },
      },
      {
        type: "timeline",
        provider: "codex",
        turnId: "test-turn",
        item: { type: "assistant_message", text: "lo", messageId: "assistant-item-1" },
      },
    ]);
  });

  test("emits only the missing assistant suffix when completed text extends streamed deltas", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("item/agentMessage/delta", {
      itemId: "assistant-item-2",
      delta: "Hel",
    });
    await asInternals(session).handleNotification("item/agentMessage/delta", {
      itemId: "assistant-item-2",
      delta: "lo",
    });
    await asInternals(session).handleNotification("item/completed", {
      item: {
        id: "assistant-item-2",
        type: "agentMessage",
        text: "Hello!",
      },
    });

    expect(events).toEqual([
      {
        type: "timeline",
        provider: "codex",
        turnId: "test-turn",
        item: { type: "assistant_message", text: "Hel", messageId: "assistant-item-2" },
      },
      {
        type: "timeline",
        provider: "codex",
        turnId: "test-turn",
        item: { type: "assistant_message", text: "lo", messageId: "assistant-item-2" },
      },
      {
        type: "timeline",
        provider: "codex",
        turnId: "test-turn",
        item: { type: "assistant_message", text: "!", messageId: "assistant-item-2" },
      },
    ]);
  });

  test("does not prepend a markdown divider when a new Codex assistant item starts", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("item/agentMessage/delta", {
      itemId: "assistant-item-3",
      delta:
        "I’m in the waiting phase now. The next read is intentionally delayed so we get meaningful CI state instead of churn.",
    });
    await asInternals(session).handleNotification("item/completed", {
      item: {
        id: "assistant-item-3",
        type: "agentMessage",
        text: "I’m in the waiting phase now. The next read is intentionally delayed so we get meaningful CI state instead of churn.",
      },
    });
    await asInternals(session).handleNotification("item/agentMessage/delta", {
      itemId: "assistant-item-4",
      delta:
        "CI is still cooking. I’m staying on the current run rather than jumping around, because the first red job will tell us exactly whether anything else needs work.",
    });

    expect(events).toEqual([
      {
        type: "timeline",
        provider: "codex",
        turnId: "test-turn",
        item: {
          type: "assistant_message",
          messageId: "assistant-item-3",
          text: "I’m in the waiting phase now. The next read is intentionally delayed so we get meaningful CI state instead of churn.",
        },
      },
      {
        type: "timeline",
        provider: "codex",
        turnId: "test-turn",
        item: {
          type: "assistant_message",
          messageId: "assistant-item-4",
          text: "CI is still cooking. I’m staying on the current run rather than jumping around, because the first red job will tell us exactly whether anything else needs work.",
        },
      },
    ]);
  });

  test("streams Codex reasoning deltas and does not replay completed reasoning", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("item/reasoning/summaryTextDelta", {
      itemId: "reasoning-item-1",
      delta: "Think",
    });
    await asInternals(session).handleNotification("item/reasoning/summaryTextDelta", {
      itemId: "reasoning-item-1",
      delta: "ing",
    });
    await asInternals(session).handleNotification("item/completed", {
      item: {
        id: "reasoning-item-1",
        type: "reasoning",
        summary: ["Thinking"],
      },
    });

    expect(events).toEqual([
      {
        type: "timeline",
        provider: "codex",
        turnId: "test-turn",
        item: { type: "reasoning", text: "Think" },
      },
      {
        type: "timeline",
        provider: "codex",
        turnId: "test-turn",
        item: { type: "reasoning", text: "ing" },
      },
    ]);
  });

  test("emits only the missing reasoning suffix when completed reasoning extends streamed deltas", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("item/reasoning/summaryTextDelta", {
      itemId: "reasoning-item-2",
      delta: "Think",
    });
    await asInternals(session).handleNotification("item/reasoning/summaryTextDelta", {
      itemId: "reasoning-item-2",
      delta: "ing",
    });
    await asInternals(session).handleNotification("item/completed", {
      item: {
        id: "reasoning-item-2",
        type: "reasoning",
        summary: ["Thinking!"],
      },
    });

    expect(events).toEqual([
      {
        type: "timeline",
        provider: "codex",
        turnId: "test-turn",
        item: { type: "reasoning", text: "Think" },
      },
      {
        type: "timeline",
        provider: "codex",
        turnId: "test-turn",
        item: { type: "reasoning", text: "ing" },
      },
      {
        type: "timeline",
        provider: "codex",
        turnId: "test-turn",
        item: { type: "reasoning", text: "!" },
      },
    ]);
  });

  test("approving a synthetic Codex plan permission disables plan mode, preserves fast mode, and returns follow-up prompt", async () => {
    const session = createSession({
      providerOptions: { plan_mode: true, service_tier: "fast" },
    });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("turn/started", {
      turn: { id: "turn-plan-2" },
    });
    await asInternals(session).handleNotification("turn/plan/updated", {
      plan: [{ step: "Implement the new flow", status: "pending" }],
    });
    await asInternals(session).handleNotification("turn/completed", {
      turn: { status: "completed", error: null },
    });

    const request = events.find(
      (event): event is Extract<AgentStreamEvent, { type: "permission_requested" }> =>
        event.type === "permission_requested" && event.request.kind === "plan",
    );
    expect(request).toBeDefined();
    if (!request) {
      throw new Error("Expected synthetic plan approval permission");
    }

    const result = await session.respondToPermission(request.request.id, {
      behavior: "allow",
      selectedActionId: "implement",
    });

    expect(asInternals(session).serviceTier).toBe("fast");
    expect(asInternals(session).planModeEnabled).toBe(false);
    expect(events).toContainEqual({
      type: "options_changed",
      provider: "codex",
      patch: { plan_mode: false },
    });
    // The session returns the follow-up prompt instead of calling startTurn directly.
    // The caller (session/agent-manager) is responsible for sending it through streamAgent.
    expect(result).toBeDefined();
    expect(result!.followUpPrompt).toEqual(
      expect.stringContaining("The user approved the plan. Implement it now."),
    );
    expect(events.at(-1)).toEqual({
      type: "permission_resolved",
      provider: "codex",
      requestId: request.request.id,
      resolution: {
        behavior: "allow",
        selectedActionId: "implement",
      },
    });
  });

  test("approving a synthetic Codex plan permission keeps fast mode disabled when it started disabled", async () => {
    const session = createSession({
      providerOptions: { plan_mode: true, service_tier: "default" },
    });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("turn/started", {
      turn: { id: "turn-plan-3" },
    });
    await asInternals(session).handleNotification("turn/plan/updated", {
      plan: [{ step: "Implement the safe flow", status: "pending" }],
    });
    await asInternals(session).handleNotification("turn/completed", {
      turn: { status: "completed", error: null },
    });

    const request = events.find(
      (event): event is Extract<AgentStreamEvent, { type: "permission_requested" }> =>
        event.type === "permission_requested" && event.request.kind === "plan",
    );
    expect(request).toBeDefined();
    if (!request) {
      throw new Error("Expected synthetic plan approval permission");
    }

    const result = await session.respondToPermission(request.request.id, {
      behavior: "allow",
      selectedActionId: "implement",
    });

    expect(asInternals(session).serviceTier).toBe("default");
    expect(asInternals(session).planModeEnabled).toBe(false);
    expect(events).toContainEqual({
      type: "options_changed",
      provider: "codex",
      patch: { plan_mode: false },
    });
    expect(result?.followUpPrompt).toEqual(
      expect.stringContaining("The user approved the plan. Implement it now."),
    );
  });

  test("follow-up implementation turn keeps fast service tier and switches back to code collaboration mode", async () => {
    const session = createSession({
      providerOptions: { plan_mode: true, service_tier: "fast" },
    });
    asInternals(session).collaborationModes = [
      {
        name: "Code",
        mode: "code",
        developer_instructions: "Built-in code mode",
      },
      {
        name: "Plan",
        mode: "plan",
        developer_instructions: "Built-in plan mode",
      },
    ];
    asInternals(session).refreshResolvedCollaborationMode();
    const request = vi.fn(async (method: string) => {
      if (method === "thread/loaded/list") {
        return { data: ["test-thread"] };
      }
      if (method === "turn/start") {
        return {};
      }
      throw new Error(`Unexpected request: ${method}`);
    });

    session.activeForegroundTurnId = null;
    session.client = createStub<CodexClientLike>({ request });

    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals(session).handleNotification("turn/started", {
      turn: { id: "turn-plan-4" },
    });
    await asInternals(session).handleNotification("turn/plan/updated", {
      plan: [{ step: "Implement the fast flow", status: "pending" }],
    });
    await asInternals(session).handleNotification("turn/completed", {
      turn: { status: "completed", error: null },
    });

    const permissionRequest = events.find(
      (event): event is Extract<AgentStreamEvent, { type: "permission_requested" }> =>
        event.type === "permission_requested" && event.request.kind === "plan",
    );
    expect(permissionRequest).toBeDefined();
    if (!permissionRequest) {
      throw new Error("Expected synthetic plan approval permission");
    }

    const result = await session.respondToPermission(permissionRequest.request.id, {
      behavior: "allow",
      selectedActionId: "implement",
    });
    expect(result?.followUpPrompt).toEqual(expect.any(String));

    await session.startTurn(result!.followUpPrompt!);

    const turnStartCall = request.mock.calls.find(([method]) => method === "turn/start");
    expect(turnStartCall?.[1]).toEqual(
      expect.objectContaining({
        serviceTier: "fast",
        collaborationMode: expect.objectContaining({
          mode: "code",
        }),
      }),
    );
  });
});

describe("Codex importable sessions", () => {
  test("serializes concurrent app-server startups while allowing all scans to complete", async () => {
    const firstEntered = deferred<void>();
    const releaseFirst = deferred<void>();
    let spawned = 0;
    let activeInitializations = 0;
    let maxActiveInitializations = 0;
    let disposed = 0;
    const provider = new CodexAppServerAgentClient(createTestLogger(), undefined, {
      appServerProcess: createFakeCodexAppServerProcess(() => {
        spawned++;
        return createCodexAppServerChildProcess();
      }),
      _createCodexClient: () => ({
        request: async (method) => {
          if (method === "initialize") {
            activeInitializations++;
            maxActiveInitializations = Math.max(maxActiveInitializations, activeInitializations);
            if (spawned === 1) {
              firstEntered.resolve();
              await releaseFirst.promise;
            }
            activeInitializations--;
            return {};
          }
          if (method === "thread/list") return { data: [] };
          throw new Error(`Unexpected Codex method: ${method}`);
        },
        notify: () => {},
        dispose: async () => {
          disposed++;
        },
      }),
    });

    const scans = Array.from({ length: 24 }, () => provider.listImportableSessions({ limit: 1 }));
    await firstEntered.promise;
    expect(spawned).toBe(1);
    releaseFirst.resolve();
    const results = await Promise.all(scans);

    expect(results).toEqual(Array.from({ length: 24 }, () => []));
    expect(spawned).toBe(24);
    expect(maxActiveInitializations).toBe(1);
    expect(disposed).toBe(24);
  });

  const CODEX_THREAD_PAGE_CAP = 100;

  // Codex answers thread/list with at most 100 rows per response whatever limit
  // the caller asks for, and hands back a cursor for the remaining threads.
  function cappedThreadListHandler(threads: Array<Record<string, unknown>>) {
    return (input: unknown) => {
      const params = (input ?? {}) as {
        limit?: number;
        cursor?: string;
        cwd?: string;
        sortKey?: string;
      };
      const recencyKey = params.sortKey === "updated_at" ? "updatedAt" : "createdAt";
      const matching = threads
        .filter((thread) => !params.cwd || thread.cwd === params.cwd)
        .sort((a, b) => Number(b[recencyKey]) - Number(a[recencyKey]));
      const offset = Number(params.cursor ?? 0);
      const page = matching.slice(
        offset,
        offset + Math.min(params.limit ?? CODEX_THREAD_PAGE_CAP, CODEX_THREAD_PAGE_CAP),
      );
      const nextOffset = offset + page.length;
      return {
        data: page,
        nextCursor: nextOffset < matching.length ? String(nextOffset) : null,
      };
    };
  }

  function threadsUsedInReverseCreationOrder(count: number) {
    // The most recently used thread is also the oldest one created, so a scan
    // that follows Codex's creation-time page order misses it.
    return Array.from({ length: count }, (_, index) => ({
      id: `thread-${index}`,
      cwd: "/workspace/project-a",
      preview: `Session ${index}`,
      createdAt: index,
      updatedAt: count - index,
    }));
  }

  test("fills the requested window across the pages Codex caps at 100 rows", async () => {
    const threads = threadsUsedInReverseCreationOrder(250);
    const appServer = createFakeCodexAppServer({
      "thread/list": cappedThreadListHandler([
        ...threads,
        { id: "other-project", cwd: "/workspace/project-b", createdAt: 9000, updatedAt: 9000 },
      ]),
    });
    const provider = createProviderWithFakeAppServer(appServer);

    const sessions = await provider.listImportableSessions({
      limit: 240,
      cwd: "/workspace/project-a",
    });

    expect(sessions.map((session) => session.providerHandleId)).toEqual(
      threads.slice(0, 240).map((thread) => thread.id),
    );
    appServer.assertNoErrors();
  });

  test("keeps the scanned window on the most recently used threads", async () => {
    const threads = threadsUsedInReverseCreationOrder(550);
    const appServer = createFakeCodexAppServer({
      "thread/list": cappedThreadListHandler(threads),
    });
    const provider = createProviderWithFakeAppServer(appServer);

    const sessions = await provider.listImportableSessions({ limit: 500, scanLimit: 700 });

    expect(sessions.map((session) => session.providerHandleId)).toEqual(
      threads.slice(0, 500).map((thread) => thread.id),
    );
    appServer.assertNoErrors();
  });

  test("keeps a thread once when it moves onto a later page mid-scan", async () => {
    // A thread used while the scan is paging sorts to the front and comes back
    // on the next page.
    const appServer = createFakeCodexAppServer({
      "thread/list": (input) => {
        const { cursor } = (input ?? {}) as { cursor?: string };
        return cursor
          ? {
              data: [
                { id: "thread-1", cwd: "/workspace/project-a", updatedAt: 9000 },
                { id: "thread-3", cwd: "/workspace/project-a", updatedAt: 1000 },
              ],
              nextCursor: null,
            }
          : {
              data: [
                { id: "thread-1", cwd: "/workspace/project-a", updatedAt: 3000 },
                { id: "thread-2", cwd: "/workspace/project-a", updatedAt: 2000 },
              ],
              nextCursor: "page-2",
            };
      },
    });
    const provider = createProviderWithFakeAppServer(appServer);

    const sessions = await provider.listImportableSessions({ limit: 500, scanLimit: 500 });

    expect(sessions.map((session) => session.providerHandleId)).toEqual([
      "thread-1",
      "thread-2",
      "thread-3",
    ]);
    appServer.assertNoErrors();
  });

  test("stops scanning when Codex pages without handing back a new thread", async () => {
    const appServer = createFakeCodexAppServer({
      // A cursor cycle: the two pages after the first serve threads the scan
      // already holds and point at each other, so it can never fill its window.
      "thread/list": (input) => {
        const { cursor } = (input ?? {}) as { cursor?: string };
        const thread = { id: "thread-1", cwd: "/workspace/project-a" };
        if (cursor === "page-a") return { data: [thread], nextCursor: "page-b" };
        if (cursor === "page-b") return { data: [thread], nextCursor: "page-a" };
        return { data: [thread], nextCursor: "page-a" };
      },
    });
    const provider = createProviderWithFakeAppServer(appServer);

    const sessions = await provider.listImportableSessions({ limit: 500, scanLimit: 500 });

    expect(sessions.map((session) => session.providerHandleId)).toEqual(["thread-1"]);
    appServer.assertNoErrors();
  });

  // Codex filters thread/list by model provider: with no `modelProviders` it
  // returns only threads of the provider its own config selects, an empty
  // list returns every provider, and a list returns only those providers.
  function providerFilteringThreadListHandler(threads: Array<Record<string, unknown>>) {
    return (input: unknown) => {
      const { modelProviders } = (input ?? {}) as { modelProviders?: string[] };
      const included = (thread: Record<string, unknown>) => {
        if (modelProviders === undefined) return thread.modelProvider === "openai";
        if (modelProviders.length === 0) return true;
        return modelProviders.includes(String(thread.modelProvider));
      };
      return { data: threads.filter(included), nextCursor: null };
    };
  }

  const threadsByModelProvider = [
    { id: "stock-thread", cwd: "/workspace/project-a", modelProvider: "openai", updatedAt: 2 },
    { id: "custom-thread", cwd: "/workspace/project-a", modelProvider: "my-codex", updatedAt: 1 },
    {
      id: "new-custom-thread",
      cwd: "/workspace/project-a",
      modelProvider: "paseo:my-codex",
      updatedAt: 3,
    },
    {
      id: "other-custom-thread",
      cwd: "/workspace/project-a",
      modelProvider: "paseo-my-codex",
      updatedAt: 4,
    },
  ];

  test("a custom Codex provider lists its old and namespaced threads without other providers", async () => {
    const appServer = createFakeCodexAppServer({
      "thread/list": providerFilteringThreadListHandler(threadsByModelProvider),
    });
    const provider = createProviderWithFakeAppServer(appServer, {
      runtimeSettings: {
        env: { OPENAI_BASE_URL: "https://llm.example.test/v1", OPENAI_API_KEY: "test-key" },
      },
      providerInstance: { id: "my-codex", label: "My Codex", extends: "codex" },
    });

    const sessions = await provider.listImportableSessions({ cwd: "/workspace/project-a" });

    expect(sessions.map((session) => session.providerHandleId)).toEqual([
      "custom-thread",
      "new-custom-thread",
    ]);
    appServer.assertNoErrors();
  });

  test.each(["openai", "ollama", "lmstudio", "amazon-bedrock", "amazon-bedrock-runtime", "gcp"])(
    "a custom provider named %s excludes native built-in sessions",
    async (providerId) => {
      const appServer = createFakeCodexAppServer({
        "thread/list": providerFilteringThreadListHandler([
          { id: "native-thread", cwd: "/workspace/project-a", modelProvider: providerId },
          {
            id: "custom-thread",
            cwd: "/workspace/project-a",
            modelProvider: `paseo:${providerId}`,
          },
        ]),
      });
      const provider = createProviderWithFakeAppServer(appServer, {
        runtimeSettings: {
          env: { OPENAI_BASE_URL: "https://llm.example.test/v1", OPENAI_API_KEY: "test-key" },
        },
        providerInstance: { id: providerId, label: "Custom Codex", extends: "codex" },
      });

      const sessions = await provider.listImportableSessions({ cwd: "/workspace/project-a" });

      expect(sessions.map((session) => session.providerHandleId)).toEqual(["custom-thread"]);
      appServer.assertNoErrors();
    },
  );

  test("stock Codex keeps listing only its own threads", async () => {
    const appServer = createFakeCodexAppServer({
      "thread/list": providerFilteringThreadListHandler(threadsByModelProvider),
    });
    const provider = createProviderWithFakeAppServer(appServer);

    const sessions = await provider.listImportableSessions({ cwd: "/workspace/project-a" });

    expect(sessions.map((session) => session.providerHandleId)).toEqual(["stock-thread"]);
    appServer.assertNoErrors();
  });

  test("listImportableSessions uses thread list metadata without hydrating thread history", async () => {
    const allThreads = [
      {
        id: "thread-a1",
        cwd: "/workspace/project-a",
        preview: "First A session",
        name: "Named first A session",
        createdAt: 1000,
        updatedAt: 2000,
      },
      {
        id: "thread-a2",
        cwd: "/workspace/project-a",
        preview: "Second A session",
        createdAt: 1500,
        updatedAt: 2500,
      },
      {
        id: "thread-b1",
        cwd: "/workspace/project-b",
        preview: "B session",
        createdAt: 3000,
        updatedAt: 4000,
      },
    ];
    const calls: Array<{ method: string; params?: unknown }> = [];

    const fakeClient = {
      request: async (method: string, params?: unknown) => {
        calls.push({ method, params });
        if (method === "thread/list") return { data: allThreads };
        return {};
      },
      notify: () => {},
      dispose: async () => {},
    };

    const provider = new CodexAppServerAgentClient(createTestLogger(), undefined, {
      _createCodexClient: () => fakeClient,
      appServerProcess: createFakeCodexAppServerProcess(createCodexAppServerChildProcess),
    });

    const sessions = await provider.listImportableSessions({ cwd: "/workspace/project-a" });

    expect(sessions.map((session) => session.providerHandleId).sort()).toEqual([
      "thread-a1",
      "thread-a2",
    ]);
    expect(sessions.every((session) => session.cwd === "/workspace/project-a")).toBe(true);
    expect(sessions[0]).toEqual(
      expect.objectContaining({
        providerHandleId: "thread-a1",
        title: "Named first A session",
        firstPromptPreview: "First A session",
        lastPromptPreview: "First A session",
      }),
    );
    expect(calls).toEqual([
      {
        method: "initialize",
        params: {
          clientInfo: {
            name: "codex_app_server_daemon",
            title: "Codex App Server Daemon",
            version: "0.0.0",
          },
          capabilities: { experimentalApi: true, mcpServerOpenaiFormElicitation: true },
        },
      },
      {
        method: "thread/list",
        params: { limit: 50, sortKey: "updated_at", cwd: "/workspace/project-a" },
      },
    ]);
  });
});

describe("Codex denied plan approvals", () => {
  function planApprovalRows(events: AgentStreamEvent[]) {
    return events.filter(
      (event) =>
        event.type === "timeline" &&
        event.item.type === "tool_call" &&
        event.item.name === "plan_approval" &&
        event.item.status === "completed",
    );
  }

  function createPlanSession(): { session: CodexTestSession; events: AgentStreamEvent[] } {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    castInternals<{ emitSyntheticPlanApprovalRequest: (planText: string) => void }>(
      session,
    ).emitSyntheticPlanApprovalRequest("Ship the thing");
    return { session, events };
  }

  function pendingPlanRequestId(session: CodexTestSession): string {
    const [request] = session.getPendingPermissions?.() ?? [];
    if (!request) throw new Error("expected a pending plan permission");
    return request.id;
  }

  test("answering the card with a denial records the plan decision", async () => {
    const { session, events } = createPlanSession();
    const requestId = pendingPlanRequestId(session);

    await session.respondToPermission?.(requestId, {
      behavior: "deny",
      message: "The user answered with a message instead of approving.",
    });

    const [row] = planApprovalRows(events);
    expect(row).toBeDefined();
    expect((row as { item: { detail: unknown; metadata?: unknown } }).item).toMatchObject({
      detail: { type: "plan", text: "Ship the thing" },
      metadata: { approved: false },
    });
  });

  test("a plan superseded by a new prompt records the same decision", () => {
    const { session, events } = createPlanSession();

    castInternals<{ dismissPendingPlanApprovals: (message: string) => void }>(
      session,
    ).dismissPendingPlanApprovals("Dismissed by a new prompt");

    // dismissPendingPlanApprovals goes straight to resolvePlanPermission, so a
    // row emitted from the response handler would miss this route entirely.
    const [row] = planApprovalRows(events);
    expect(row).toBeDefined();
    expect((row as { item: { detail: unknown; metadata?: unknown } }).item).toMatchObject({
      detail: { type: "plan", text: "Ship the thing" },
      metadata: { approved: false },
    });
  });
});

describe("Codex interactive resume startup", () => {
  test("keeps an autonomous command started during resume out of background work until settlement", async () => {
    const appServer = createFakeCodexAppServer({
      "thread/resume": () => {
        appServer.startsTurn({ threadId: "saved-thread", turnId: "autonomous-turn" });
        appServer.startsTerminalCommand({
          threadId: "saved-thread",
          turnId: "autonomous-turn",
          itemId: "resumed-command",
          processId: "123",
          command: "sleep 120",
        });
        return { thread: { id: "saved-thread" } };
      },
      "thread/read": () => ({ thread: { turns: [] } }),
      "thread/backgroundTerminals/list": () => ({
        data: [{ itemId: "resumed-command", processId: "123", command: "sleep 120" }],
        nextCursor: null,
      }),
    });
    const session = new CodexAppServerAgentSession(
      createConfig({ modeId: "full-access" }),
      { sessionId: "saved-thread" },
      createTestLogger(),
      async () => appServer.child,
    );
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    try {
      await session.connect();
      await expect.poll(() => latestBackgroundWork(events)?.items).toEqual([]);
      appServer.completeTurn({ threadId: "saved-thread" });
      await expect
        .poll(() => latestBackgroundWork(events)?.items)
        .toMatchObject([{ command: "sleep 120" }]);
      expect(
        events.filter((event) => event.type === "background_work" && event.items?.length),
      ).toHaveLength(1);
    } finally {
      await session.close();
      appServer.assertNoErrors();
    }
  });

  test("delivers an autonomous turn that starts during resume to the first subscriber", async () => {
    const appServer = createFakeCodexAppServer({
      "turn/interrupt": () => ({}),
      "thread/resume": () => {
        appServer.startsTurn({ threadId: "saved-thread", turnId: "autonomous-turn" });
        appServer.says({ threadId: "saved-thread", text: "Working on the goal" });
        return { thread: { id: "saved-thread" } };
      },
      "thread/read": () => ({ thread: { turns: [] } }),
    });
    const session = new CodexAppServerAgentSession(
      createConfig({ modeId: "full-access" }),
      { sessionId: "saved-thread" },
      createTestLogger(),
      async () => appServer.child,
    );
    try {
      await session.connect();
      const events: AgentStreamEvent[] = [];
      const unsubscribe = session.subscribe((event) => events.push(event));
      expect(events.some((event) => event.type === "turn_started")).toBe(true);
      expect(
        events.some(
          (event) =>
            event.type === "timeline" &&
            event.item.type === "assistant_message" &&
            event.item.text.includes("Working on the goal"),
        ),
      ).toBe(true);
      const interrupted = session.interrupt();
      await appServer.waitForRequest("turn/interrupt");
      appServer.completeTurn({ threadId: "saved-thread", status: "interrupted" });
      await interrupted;
      expect(
        appServer.requests().find((request) => request.method === "turn/interrupt"),
      ).toMatchObject({ params: { threadId: "saved-thread", turnId: "autonomous-turn" } });
      unsubscribe();
      const laterEvents: AgentStreamEvent[] = [];
      session.subscribe((event) => laterEvents.push(event));
      expect(laterEvents.filter((event) => event.type !== "background_work")).toEqual([]);
    } finally {
      await session.close();
      appServer.assertNoErrors();
    }
  });
  test.each([false, true])(
    "applies resumed goal events before returning (completed during resume: %s)",
    async (completedDuringResume) => {
      const appServer = createFakeCodexAppServer({
        "thread/resume": () => {
          appServer.startsTurn({ threadId: "saved-thread", turnId: "autonomous-turn" });
          if (completedDuringResume) appServer.completeTurn({ threadId: "saved-thread" });
          return { thread: { id: "saved-thread" } };
        },
        "thread/read": () => ({ thread: { turns: [] } }),
      });
      const session = new CodexAppServerAgentSession(
        createConfig({ title: "Resumed goal", cwd: process.cwd() }),
        { sessionId: "saved-thread" },
        createTestLogger(),
        async () => appServer.child,
      );
      const client: AgentClient = {
        provider: "codex",
        capabilities: session.capabilities,
        isAvailable: async () => true,
        fetchCatalog: async () => ({ models: [], modes: [] }),
        createSession: async () => {
          throw new Error("Unexpected create");
        },
        resumeSession: async () => {
          await session.connect();
          return session;
        },
      };
      const manager = new AgentManager({ clients: { codex: client }, logger: createTestLogger() });
      let id: string | undefined;
      try {
        const resumed = await manager.resumeAgentFromPersistence(
          { provider: "codex", sessionId: "saved-thread" },
          createConfig({ title: "Resumed goal", cwd: process.cwd() }),
        );
        id = resumed.id;
        expect(resumed.lifecycle).toBe(completedDuringResume ? "idle" : "running");
        expect(manager.getAgent(id)?.lifecycle).toBe(completedDuringResume ? "idle" : "running");
      } finally {
        if (id) await manager.closeAgent(id);
        await session.close();
        appServer.assertNoErrors();
      }
    },
  );
});

test.each([true, false])(
  "Codex background work excludes a live turn's commands (inventory item IDs: %s)",
  async (itemIds) => {
    let terminals = [{ itemId: "earlier", processId: "1", command: "sleep 180" }];
    const appServer = createFakeCodexAppServer({
      "thread/backgroundTerminals/list": () => ({
        data: terminals.map(({ itemId, ...row }) => (itemIds ? { ...row, itemId } : row)),
        nextCursor: null,
      }),
    });
    const session = new CodexAppServerAgentSession(
      createConfig(),
      null,
      createTestLogger(),
      async () => appServer.child,
    );
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    try {
      await session.startTurn("first");
      await appServer.waitForTurnStart();
      appServer.completeTurn();
      await expect
        .poll(() => latestBackgroundWork(events)?.items)
        .toMatchObject([{ command: "sleep 180" }]);
      await session.startTurn("git status");
      appServer.startsTurn({ threadId: "thread-1", turnId: "second" });
      terminals = [...terminals, { itemId: "status", processId: "2", command: "git status" }];
      const before = appServer.requests().length;
      appServer.startsTerminalCommand({
        threadId: "thread-1",
        turnId: "second",
        itemId: "status",
        processId: itemIds ? undefined : "2",
        command: "git status",
      });
      await expect
        .poll(() =>
          appServer
            .requests()
            .slice(before)
            .some((request) => request.method === "thread/backgroundTerminals/list"),
        )
        .toBe(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(latestBackgroundWork(events)?.items).toMatchObject([{ command: "sleep 180" }]);
      terminals = terminals.filter((row) => row.itemId !== "status");
      appServer.completesCommand({
        threadId: "thread-1",
        callId: "status",
        command: "git status",
        output: "clean",
      });
      terminals.push({ itemId: "server", processId: "3", command: "npm run dev" });
      appServer.startsTerminalCommand({
        threadId: "thread-1",
        turnId: "second",
        itemId: "server",
        processId: itemIds ? undefined : "3",
        command: "npm run dev",
      });
      // A process surviving settlement becomes background work even if its item has not completed.
      appServer.completeTurn();
      await expect
        .poll(() => latestBackgroundWork(events)?.items)
        .toMatchObject([{ command: "sleep 180" }, { command: "npm run dev" }]);
      expect(
        events
          .filter((event) => event.type === "background_work")
          .flatMap((event) => event.items ?? [])
          .some((item) => item.command === "git status"),
      ).toBe(false);
      terminals = [];
      appServer.completesCommand({
        threadId: "thread-1",
        callId: "server",
        command: "npm run dev",
        output: "exited",
      });
      await expect.poll(() => latestBackgroundWork(events)?.items).toEqual([]);
      appServer.assertNoErrors();
    } finally {
      await session.close();
    }
  },
);

test("Codex runtime safety queries live terminals and retains unsupported app servers", async () => {
  let response: unknown = { data: [], nextCursor: null };
  const appServer = createFakeCodexAppServer({ "thread/backgroundTerminals/list": () => response });
  const session = new CodexAppServerAgentSession(
    createConfig(),
    null,
    createTestLogger(),
    async () => appServer.child,
  );
  try {
    await session.startTurn("hello");
    await appServer.waitForTurnStart();
    expect(await session.canStopRuntime()).toBe(false);
    appServer.completeTurn({ threadId: "thread-1" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expect.poll(() => session.canStopRuntime()).toBe(true);
    response = { data: [{ processId: "shell-1" }], nextCursor: null };
    expect(await session.canStopRuntime()).toBe(false);
    response = {};
    await expect(session.canStopRuntime()).rejects.toThrow();
    response = { __jsonRpcError: { code: -32601, message: "Method not found" } };
    await expect(session.canStopRuntime()).rejects.toThrow("Method not found");
    expect(
      appServer
        .requests()
        .findLast((request) => request.method === "thread/backgroundTerminals/list"),
    ).toMatchObject({ params: { threadId: "thread-1" } });
    appServer.assertNoErrors();
  } finally {
    await session.close();
  }
});

test("lets idle cleanup release a Codex session after the app-server exits", async () => {
  const appServer = createFakeCodexAppServer();
  const session = new CodexAppServerAgentSession(
    createConfig(),
    null,
    createTestLogger(),
    async () => appServer.child,
  );
  try {
    await session.startTurn("hello");
    await appServer.waitForTurnStart();
    appServer.completeTurn();
    await expect.poll(() => session.canStopRuntime()).toBe(true);

    appServer.disconnect();
    await expect(session.canStopRuntime()).resolves.toBe(true);
    appServer.assertNoErrors();
  } finally {
    await session.close();
  }
});

test("retains a disconnected Codex session while it reconnects", async () => {
  const initialize = deferred<{ userAgent: string }>();
  const first = createFakeCodexAppServer();
  const replacement = createFakeCodexAppServer({ initialize: () => initialize.promise });
  let child = first.child;
  const session = new CodexAppServerAgentSession(
    createConfig(),
    null,
    createTestLogger(),
    async () => child,
  );
  let reconnect: Promise<void> | undefined;
  try {
    await session.startTurn("hello");
    await first.waitForTurnStart();
    first.completeTurn();
    await expect.poll(() => session.canStopRuntime()).toBe(true);
    first.disconnect();
    child = replacement.child;

    reconnect = session.connect();
    await replacement.waitForRequest("initialize");
    await expect(session.canStopRuntime()).resolves.toBe(false);
    initialize.resolve({ userAgent: "codex/0.150.0" });
    await reconnect;
    await expect(session.canStopRuntime()).resolves.toBe(true);
    first.assertNoErrors();
    replacement.assertNoErrors();
  } finally {
    initialize.resolve({ userAgent: "codex/0.150.0" });
    await reconnect?.catch(() => undefined);
    await session.close();
  }
});

test("projects a Codex shell completion after the reply onto its original row", async () => {
  const appServer = createFakeCodexAppServer();
  const session = new CodexAppServerAgentSession(
    createConfig(),
    null,
    createTestLogger(),
    async () => appServer.child,
  );
  const events: Extract<AgentStreamEvent, { type: "timeline" }>[] = [];
  session.subscribe((event) => {
    if (event.type === "timeline") events.push(event);
  });

  try {
    await session.startTurn("Start the command and reply without waiting");
    await appServer.waitForTurnStart();
    const threadId = "thread-1";
    const callId = "background-command";
    const command = "sleep 40; echo DONE-AFTER-REPLY";
    const started = waitForTimelineToolCall(session, callId);
    appServer.startsLegacyCommand({ threadId, callId, command });
    await expect(started).resolves.toMatchObject({ item: { status: "running" } });

    appServer.says({ threadId, itemId: "reply", text: "Sleep started." });
    const replied = waitForNextEvent(session, "turn_completed");
    appServer.completeTurn();
    await replied;

    const finished = waitForTimelineToolCall(session, callId);
    appServer.completesSilentLegacyCommand({ threadId, callId, command, cwd: "/workspace" });
    await expect(finished).resolves.toMatchObject({ item: { status: "completed" } });

    const rows = projectTimelineRows({
      mode: "projected",
      rows: events.map((event, index) => ({
        seq: index + 1,
        timestamp: "2026-01-01T00:00:00Z",
        turnId: event.turnId,
        item: event.item,
      })),
    });
    expect(rows.filter(({ item }) => item.type === "tool_call")).toMatchObject([
      { item: { callId, status: "completed", detail: { exitCode: 0 } } },
    ]);
  } finally {
    await session.close();
  }
});

test("publishes a materialized image before dispatching the following turn completion", async () => {
  const appServer = createFakeCodexAppServer();
  const session = new CodexAppServerAgentSession(
    createConfig(),
    null,
    createTestLogger(),
    async () => appServer.child,
  );
  const events: AgentStreamEvent[] = [];
  session.subscribe((event) => events.push(event));
  try {
    await session.startTurn("generate an image");
    const data = Buffer.alloc(1024 * 1024, 47).toString("base64");
    const imageFrame =
      JSON.stringify({
        method: "item/completed",
        params: {
          item: {
            id: "ordered-image",
            type: "imageGeneration",
            status: "completed",
            result: { data, mimeType: "image/png" },
          },
        },
      }) + "\n";
    const completed = new Promise<void>((resolve) =>
      session.subscribe((event) => {
        if (event.type === "turn_completed") resolve();
      }),
    );
    appServer.child.stdout.write(imageFrame);
    appServer.child.stdout.write(
      JSON.stringify({
        method: "turn/completed",
        params: { turn: { status: "completed", error: null } },
      }) + "\n",
    );
    await completed;
    await new Promise((resolve) => setTimeout(resolve, 5));
    const imageIndex = events.findIndex(
      (event) =>
        event.type === "timeline" &&
        event.item.type === "assistant_message" &&
        event.item.text.includes("![Image]"),
    );
    const completedIndex = events.findIndex((event) => event.type === "turn_completed");
    expect(imageIndex).toBeGreaterThanOrEqual(0);
    expect(imageIndex).toBeLessThan(completedIndex);
    const imageEvent = events[imageIndex];
    if (imageEvent.type !== "timeline" || imageEvent.item.type !== "assistant_message")
      throw new Error("Expected image");
    expect(existsSync(markdownImageSource(imageEvent.item.text))).toBe(true);
  } finally {
    await session.close();
  }
});

describe("legacy multi-file diff budget", () => {
  test.each([true, false])(
    "retains later file diffs when a large patch is running: %s",
    (running) => {
      const item = mapCodexPatchNotificationToToolCall({
        callId: "large-legacy-patch",
        cwd: "/repo",
        running,
        success: true,
        changes: [
          {
            path: "/repo/alpha.txt",
            kind: "modify",
            unified_diff: "@@ -1 +1 @@\n-old\n+" + "a".repeat(14000),
          },
          { path: "/repo/beta.txt", kind: "modify", unified_diff: "@@ -1 +1 @@\n-small\n+large\n" },
        ],
      });
      expect(item?.detail.type).toBe("edit");
      if (item?.detail.type !== "edit") throw new Error("Expected edit detail");
      expect(item.detail.unifiedDiff).toContain("diff --git a/beta.txt b/beta.txt");
      expect(item.detail.unifiedDiff).toContain("+large");
      expect(item.detail.unifiedDiff!.length).toBeLessThanOrEqual(12000);
    },
  );
});

describe("legacy multi-file move metadata", () => {
  test.each([true, false])("preserves path-keyed moves while running: %s", (running) => {
    const item = mapCodexPatchNotificationToToolCall({
      callId: "legacy-move",
      cwd: "/repo",
      running,
      success: true,
      changes: {
        "/repo/old.txt": {
          type: "update",
          move_path: "/repo/new.txt",
          unified_diff: "@@ -1 +1 @@\n-old\n+new\n",
        },
        "/repo/other.txt": { type: "update", unified_diff: "@@ -1 +1 @@\n-before\n+after\n" },
      },
    });
    if (item?.detail.type !== "edit") throw new Error("Expected edit");
    expect(item.detail.unifiedDiff).toContain("diff --git a/old.txt b/new.txt");
    expect(item.detail.unifiedDiff).toContain("+++ b/new.txt");
  });
});

describe("legacy move-only entries", () => {
  test.each([true, false])(
    "keeps a move-only file alongside another edit while running: %s",
    (running) => {
      const item = mapCodexPatchNotificationToToolCall({
        callId: "legacy-move-only",
        cwd: "/repo",
        running,
        success: true,
        changes: {
          "/repo/old.txt": { type: "update", move_path: "/repo/new.txt", unified_diff: "" },
          "/repo/second.txt": { type: "update", unified_diff: "@@ -1 +1 @@\n-small\n+large\n" },
        },
      });
      if (item?.detail.type !== "edit") throw new Error("Expected edit");
      expect(item.detail.unifiedDiff).toContain("rename from old.txt\nrename to new.txt");
      expect(item.detail.unifiedDiff).toContain("diff --git a/second.txt b/second.txt");
    },
  );
});

describe("legacy empty additions", () => {
  test.each([true, false])("keeps an empty new file while running: %s", (running) => {
    const item = mapCodexPatchNotificationToToolCall({
      callId: "legacy-empty",
      cwd: "/repo",
      running,
      success: true,
      changes: {
        "/repo/empty.txt": { type: "add", content: "" },
        "/repo/second.txt": { type: "update", unified_diff: "@@ -1 +1 @@\n-old\n+new\n" },
      },
    });
    if (item?.detail.type !== "edit") throw new Error("Expected edit");
    expect(item.detail.unifiedDiff).toContain(
      "diff --git a/empty.txt b/empty.txt\n--- /dev/null\n+++ b/empty.txt",
    );
    expect(item.detail.unifiedDiff).toContain("diff --git a/second.txt b/second.txt");
  });
});

describe("Codex interrupt recovery", () => {
  function countMethodRequests(server: FakeCodexAppServer, method: string): number {
    return server.requests().filter((request) => request.method === method).length;
  }

  function setup(first = createFakeCodexAppServer()) {
    const replacement = createFakeCodexAppServer();
    const servers = [first, replacement];
    let spawnCount = 0;
    const session = new CodexAppServerAgentSession(
      createConfig({ cwd: "/workspace/project" }),
      null,
      createTestLogger(),
      async () => {
        const server = servers.shift();
        if (!server) throw new Error("Unexpected Codex app-server spawn");
        spawnCount += 1;
        return server.child;
      },
    );
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    const exitSignals: NodeJS.Signals[] = [];
    first.child.on("exit", (_code, signal: NodeJS.Signals) => {
      if (signal) exitSignals.push(signal);
      first.child.signalCode = signal;
    });
    const originalKill = first.child.kill;

    return {
      first,
      session,
      replacement,
      exitSignals,
      spawnCount: () => spawnCount,
      canceled: () => events.filter((event) => event.type === "turn_canceled"),
      async startIdentifiedTurn(turnId = "native-A") {
        await session.startTurn("work");
        const started = waitForNextEvent(session, "turn_started");
        first.startsTurn({ threadId: "thread-1", turnId });
        await started;
      },
      ignoreSigterm() {
        first.child.kill = ((signal?: NodeJS.Signals | number) => {
          if (signal === "SIGTERM") {
            exitSignals.push("SIGTERM");
            return true;
          }
          return originalKill.call(first.child, signal);
        }) as typeof first.child.kill;
      },
      refuseExit() {
        first.child.kill = () => true;
      },
      close() {
        first.child.kill = originalKill;
        return session.close();
      },
    };
  }

  test("waits cleanly for a 5-second healthy interrupt without killing app-server", async ({
    onTestFinished,
  }) => {
    const harness = setup();
    onTestFinished(harness.close);
    await harness.startIdentifiedTurn();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      let settled = false;
      const interruptPromise = harness.session.interrupt().finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(settled).toBe(false);
      expect(harness.exitSignals).toEqual([]);

      await vi.advanceTimersByTimeAsync(3_000);
      expect(settled).toBe(false);
      expect(harness.exitSignals).toEqual([]);

      harness.first.completeTurn({ status: "interrupted" });
      await expect(interruptPromise).resolves.toBeUndefined();
      expect(harness.exitSignals).toEqual([]);
      expect(harness.canceled()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }

    // Follow-up turn stays on the exact same app-server process.
    await harness.session.startTurn("follow-up");
    expect(harness.spawnCount()).toBe(1);
    expect(
      harness.first.requests().filter((request) => request.method === "turn/start"),
    ).toHaveLength(2);
    harness.first.assertNoErrors();
  });

  function createFakeCodexManagerClient(spawn: () => ChildProcessWithoutNullStreams): AgentClient {
    const provider = new CodexAppServerAgentClient(createTestLogger(), undefined, {
      appServerProcess: createFakeCodexAppServerProcess(spawn),
    });
    const internals = castInternals<{
      goalsEnabledPromise: Promise<boolean> | null;
      autoReviewEnabledPromise: Promise<boolean> | null;
    }>(provider);
    internals.goalsEnabledPromise = Promise.resolve(false);
    internals.autoReviewEnabledPromise = Promise.resolve(false);

    return {
      provider: "codex",
      capabilities: provider.capabilities,
      isAvailable: async () => true,
      fetchCatalog: async () => ({ models: [], modes: [] }),
      createSession: (...args) => provider.createSession(...args),
      resumeSession: (...args) => provider.resumeSession(...args),
    };
  }

  test("keeps AgentManager Stop in flight through a 5-second healthy abort without refused error", async () => {
    const appServer = createFakeCodexAppServer();
    const exitSignals: NodeJS.Signals[] = [];
    appServer.child.on("exit", (_code, signal: NodeJS.Signals) => {
      if (signal) exitSignals.push(signal);
    });
    let spawnCount = 0;
    const provider = createFakeCodexManagerClient(() => {
      spawnCount += 1;
      return appServer.child;
    });
    const manager = new AgentManager({
      clients: { codex: provider },
      logger: createTestLogger(),
    });

    const agent = await manager.createAgent(
      { provider: "codex", cwd: process.cwd(), modeId: "auto", model: "gpt-5.4" },
      undefined,
      { workspaceId: undefined },
    );

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const runPromise = manager.runAgent(agent.id, "slow abort work");
      await vi.waitFor(() => expect(countMethodRequests(appServer, "turn/start")).toBe(1));
      appServer.startsTurn({ threadId: "thread-1", turnId: "slow-native-turn" });
      await manager.waitForAgentRunStart(agent.id);

      let cancelResult: unknown = null;
      const cancelPromise = manager.cancelAgentRun(agent.id).then((result) => {
        cancelResult = result;
        return result;
      });
      await vi.waitFor(() => expect(countMethodRequests(appServer, "turn/interrupt")).toBe(1));

      await vi.advanceTimersByTimeAsync(5_000);
      expect(cancelResult).toBeNull();
      expect(exitSignals).toEqual([]);
      expect(manager.getAgent(agent.id)?.lifecycle).toBe("running");

      appServer.completeTurn({ status: "interrupted" });
      await expect(cancelPromise).resolves.toEqual({ status: "settled" });
      await expect(runPromise).resolves.toMatchObject({ canceled: true });
      expect(exitSignals).toEqual([]);
      expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
      expect(spawnCount).toBe(1);
    } finally {
      vi.useRealTimers();
      await manager.closeAgent(agent.id);
    }
  });

  test("retries turn/interrupt once on active turn id mismatch without killing", async ({
    onTestFinished,
  }) => {
    let attempts = 0;
    const appServer = createFakeCodexAppServer({
      "turn/interrupt": (params) => {
        attempts += 1;
        const turnId = (params as { turnId?: string }).turnId;
        if (attempts === 1) {
          return {
            __jsonRpcError: {
              code: -32600,
              message: `expected active turn id ${turnId} but found native-B`,
            },
          };
        }
        return {};
      },
    });
    const harness = setup(appServer);
    onTestFinished(harness.close);
    await harness.startIdentifiedTurn("native-A");

    const interruptPromise = harness.session.interrupt();
    await vi.waitFor(() => expect(countMethodRequests(harness.first, "turn/interrupt")).toBe(2));
    harness.first.completeTurn({ status: "interrupted" });
    await expect(interruptPromise).resolves.toBeUndefined();
    expect(harness.exitSignals).toEqual([]);
    expect(
      harness.first
        .requests()
        .filter((request) => request.method === "turn/interrupt")
        .map((request) => (request.params as { turnId: string }).turnId),
    ).toEqual(["native-A", "native-B"]);
    harness.first.assertNoErrors();
  });

  test("fast double-tap Stop at 100ms on a healthy 1-second abort joins first Stop without killing app-server", async () => {
    const appServer = createFakeCodexAppServer();
    const exitSignals: NodeJS.Signals[] = [];
    appServer.child.on("exit", (_code, signal: NodeJS.Signals) => {
      if (signal) exitSignals.push(signal);
    });
    let spawnCount = 0;
    const provider = createFakeCodexManagerClient(() => {
      spawnCount += 1;
      return appServer.child;
    });
    const manager = new AgentManager({
      clients: { codex: provider },
      logger: createTestLogger(),
    });
    const agent = await manager.createAgent(
      { provider: "codex", cwd: process.cwd(), modeId: "auto", model: "gpt-5.4" },
      undefined,
      { workspaceId: undefined },
    );

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const firstRun = manager.runAgent(agent.id, "healthy 1s abort work");
      await vi.waitFor(() => expect(countMethodRequests(appServer, "turn/start")).toBe(1));
      appServer.startsTurn({ threadId: "thread-1", turnId: "fast-stop-turn" });
      await manager.waitForAgentRunStart(agent.id);

      const firstStop = manager.cancelAgentRun(agent.id);
      await vi.waitFor(() => expect(countMethodRequests(appServer, "turn/interrupt")).toBe(1));

      await vi.advanceTimersByTimeAsync(100);
      const secondStop = manager.cancelAgentRun(agent.id);
      expect(exitSignals).toEqual([]);
      expect(spawnCount).toBe(1);

      await vi.advanceTimersByTimeAsync(900);
      appServer.completeTurn({ status: "interrupted" });
      await expect(firstStop).resolves.toEqual({ status: "settled" });
      await expect(secondStop).resolves.toEqual({ status: "settled" });
      await expect(firstRun).resolves.toMatchObject({ canceled: true });
      expect(exitSignals).toEqual([]);
      expect(spawnCount).toBe(1);
      expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");

      const followUp = manager.runAgent(agent.id, "follow-up on same process");
      await vi.waitFor(() => expect(countMethodRequests(appServer, "turn/start")).toBe(2));
      appServer.startsTurn({ threadId: "thread-1", turnId: "follow-up-turn" });
      appServer.completeTurn();
      await expect(followUp).resolves.toMatchObject({ canceled: false });
      expect(spawnCount).toBe(1);
      expect(exitSignals).toEqual([]);
    } finally {
      vi.useRealTimers();
      await manager.closeAgent(agent.id);
    }
  });

  test("second Stop terminates hung app-server with SIGTERM then SIGKILL and resumes in fresh process", async () => {
    const first = createFakeCodexAppServer();
    const replacement = createFakeCodexAppServer();
    const children = [first.child, replacement.child];
    const exitSignals: NodeJS.Signals[] = [];
    const originalKill = first.child.kill;
    first.child.kill = ((signal?: NodeJS.Signals | number) => {
      if (signal === "SIGTERM") {
        exitSignals.push("SIGTERM");
        return true;
      }
      if (signal) exitSignals.push(signal);
      return originalKill.call(first.child, signal);
    }) as typeof first.child.kill;

    const provider = createFakeCodexManagerClient(() => {
      const child = children.shift();
      if (!child) throw new Error("Unexpected Codex app-server spawn");
      return child;
    });
    const manager = new AgentManager({
      clients: { codex: provider },
      logger: createTestLogger(),
    });
    const agent = await manager.createAgent(
      { provider: "codex", cwd: process.cwd(), modeId: "auto", model: "gpt-5.4" },
      undefined,
      { workspaceId: undefined },
    );

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const firstRun = manager.runAgent(agent.id, "hung work");
      await vi.waitFor(() => expect(countMethodRequests(first, "turn/start")).toBe(1));
      first.startsTurn({ threadId: "thread-1", turnId: "hung-turn" });
      await manager.waitForAgentRunStart(agent.id);

      const firstStop = manager.cancelAgentRun(agent.id);
      await vi.waitFor(() => expect(countMethodRequests(first, "turn/interrupt")).toBe(1));
      await vi.advanceTimersByTimeAsync(2_500);
      expect(exitSignals).toEqual([]);

      // Second Stop escalates to SIGTERM -> SIGKILL.
      const secondStop = manager.cancelAgentRun(agent.id);
      await vi.advanceTimersByTimeAsync(2_100);
      await expect(firstStop).resolves.toEqual({ status: "settled" });
      await expect(secondStop).resolves.toEqual({ status: "settled" });
      await expect(firstRun).resolves.toMatchObject({ canceled: true });
      expect(exitSignals).toEqual(["SIGTERM", "SIGKILL"]);
      expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");

      // Follow-up prompt resumes the saved thread in the replacement app-server.
      const nextRun = manager.runAgent(agent.id, "later prompt");
      await vi.waitFor(() => expect(countMethodRequests(replacement, "turn/start")).toBe(1));
      expect(replacement.requests()).toContainEqual(
        expect.objectContaining({
          method: "thread/resume",
          params: expect.objectContaining({ threadId: "thread-1" }),
        }),
      );
      replacement.startsTurn({ threadId: "thread-1", turnId: "resumed-turn" });
      replacement.completeTurn();
      await expect(nextRun).resolves.toMatchObject({ canceled: false });
    } finally {
      vi.useRealTimers();
      first.child.kill = originalKill;
      await manager.closeAgent(agent.id);
    }
  });

  test("second Stop stops cleanly on SIGTERM without SIGKILL when process honors SIGTERM", async ({
    onTestFinished,
  }) => {
    const harness = setup();
    onTestFinished(harness.close);
    await harness.startIdentifiedTurn();

    const firstStop = harness.session.interrupt();
    await harness.first.waitForRequest("turn/interrupt");
    await expect(harness.session.forceInterrupt()).resolves.toBeUndefined();
    await expect(firstStop).resolves.toBeUndefined();
    expect(harness.exitSignals).toEqual(["SIGTERM"]);
    expect(harness.canceled()).toHaveLength(1);
    expect(harness.canceled()[0]).toMatchObject({ turnId: expect.any(String) });
  });

  test("rejects and keeps the foreground slot when exit is unconfirmed on second Stop", async ({
    onTestFinished,
  }) => {
    const harness = setup();
    onTestFinished(harness.close);
    await harness.startIdentifiedTurn();
    harness.refuseExit();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const firstStop = harness.session.interrupt();
      void firstStop.catch(() => undefined);
      await vi.waitFor(() => expect(countMethodRequests(harness.first, "turn/interrupt")).toBe(1));
      const forceStop = harness.session.forceInterrupt().then(
        () => "resolved",
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
      await vi.advanceTimersByTimeAsync(4_000);
      await expect(forceStop).resolves.toMatch(/did not report exit/);
    } finally {
      vi.useRealTimers();
    }

    expect(harness.exitSignals).toEqual([]);
    expect(harness.canceled()).toEqual([]);
    await expect(harness.session.startTurn("later prompt")).rejects.toThrow(
      "A foreground turn is already active",
    );
  });

  test("settles interrupt and clears slot if app-server dies unexpectedly during first Stop", async ({
    onTestFinished,
  }) => {
    const harness = setup();
    onTestFinished(harness.close);
    await harness.startIdentifiedTurn();

    const firstStop = harness.session.interrupt();
    await harness.first.waitForRequest("turn/interrupt");
    harness.first.disconnect();

    await expect(firstStop).resolves.toBeUndefined();
    expect(harness.canceled()).toHaveLength(1);

    await harness.session.startTurn("resumed prompt");
    expect(harness.replacement.requests()).toContainEqual(
      expect.objectContaining({
        method: "thread/resume",
        params: expect.objectContaining({ threadId: "thread-1" }),
      }),
    );
  });
});
