import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { ClaudeAgentClient } from "./agent.js";
import { claudeProjectDir } from "./project-dir.js";
import { FakeClaudeSdk } from "./test-rewind-claude-sdk.js";
import { streamSession } from "../test-utils/session-stream-adapter.js";
import {
  RewindNotAppliedError,
  type AgentSession,
  type ConversationRewindCut,
} from "../../agent-sdk-types.js";

const SESSION_ID = "session-1";

/** Claude Code replies to a turn either with an assistant message or with nothing at all. */
type TurnOutcome = { assistantMessageId: string; subagentMessageId?: string } | "no-response";

/**
 * The session Claude Code reports back for a launch: a fresh query starts a session of its own
 * (the fixture's SESSION_ID), while a query resumed on a session — as every query of a fork is —
 * reports the session it was resumed on. The CLI stamps that id on every message it streams.
 */
function reportedSessionId(options?: { resume?: string }): string {
  return options?.resume ?? SESSION_ID;
}

function initMessage(sessionId = SESSION_ID): Record<string, unknown> {
  return {
    type: "system",
    subtype: "init",
    session_id: sessionId,
    permissionMode: "default",
    model: "claude-sonnet-4-6",
  };
}

/** Claude Code echoes the user message back under the uuid Paseo minted for it. */
function userEcho(uuid: string, sessionId = SESSION_ID): Record<string, unknown> {
  return {
    type: "user",
    uuid,
    session_id: sessionId,
    message: { role: "user", content: [{ type: "text", text: "prompt" }] },
  };
}

function assistantReply(uuid: string, sessionId = SESSION_ID): Record<string, unknown> {
  return {
    type: "assistant",
    uuid,
    session_id: sessionId,
    message: { id: uuid, role: "assistant", content: [{ type: "text", text: "ok" }] },
  };
}

/**
 * A message from a Task subagent. The CLI streams these on the same query as the main
 * conversation, and their uuids live on the subagent's sidechain, not on the session's
 * own message chain, so `forkSession` cannot resolve one.
 */
function subagentReply(uuid: string, sessionId = SESSION_ID): Record<string, unknown> {
  return {
    type: "assistant",
    uuid,
    session_id: sessionId,
    parent_tool_use_id: "toolu_subagent_1",
    message: { id: uuid, role: "assistant", content: [{ type: "text", text: "subagent work" }] },
  };
}

function successResult(sessionId = SESSION_ID): Record<string, unknown> {
  return {
    type: "result",
    subtype: "success",
    uuid: "result-ok",
    session_id: sessionId,
    duration_ms: 1,
    duration_api_ms: 1,
    is_error: false,
    num_turns: 1,
    result: "",
    total_cost_usd: 0,
    usage: { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 1 },
    permission_denials: [],
  };
}

/** A turn that dies upstream before the model emits its first token. */
function failedResult(sessionId = SESSION_ID): Record<string, unknown> {
  return {
    type: "result",
    subtype: "error_during_execution",
    uuid: "result-failed",
    session_id: sessionId,
    duration_ms: 1,
    duration_api_ms: 1,
    is_error: true,
    num_turns: 1,
    errors: ["upstream gateway returned 503"],
    total_cost_usd: 0,
    usage: { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 0 },
    permission_denials: [],
  };
}

/** What a launch hands the query factory: the prompt stream and the options it runs with. */
interface QueryLaunch {
  prompt: AsyncIterable<unknown>;
  options?: { resume?: string };
}

interface Conversation {
  queryFactory: ReturnType<typeof vi.fn>;
  /** The uuid Paseo minted for each prompt, in the order the turns ran. */
  userMessageIds: string[];
  /** The message id each tracked-file rewind asked for, in order. */
  fileRewindMessageIds: string[];
}

function createConversation(outcomes: TurnOutcome[]): Conversation {
  const userMessageIds: string[] = [];
  const fileRewindMessageIds: string[] = [];
  const queryFactory = vi.fn(({ prompt, options }: QueryLaunch) => {
    // A resumed query — every query of a forked session is one — runs as the session it was
    // resumed on, and Claude Code stamps that id on everything it streams back.
    const sessionId = reportedSessionId(options);
    const queued: Array<Record<string, unknown>> = [];
    const waiters: Array<() => void> = [];
    const closedRef = { value: false };
    let turnIndex = 0;

    const wake = () => waiters.shift()?.();
    const enqueue = (message: Record<string, unknown>) => {
      queued.push(message);
      wake();
    };

    void (async () => {
      for await (const sent of prompt) {
        const userMessageId = String((sent as { uuid?: unknown }).uuid);
        userMessageIds.push(userMessageId);
        const outcome = outcomes[turnIndex];
        turnIndex += 1;
        if (turnIndex === 1) {
          enqueue(initMessage(sessionId));
        }
        enqueue(userEcho(userMessageId, sessionId));
        if (outcome === "no-response" || !outcome) {
          enqueue(failedResult(sessionId));
          continue;
        }
        enqueue(assistantReply(outcome.assistantMessageId, sessionId));
        if (outcome.subagentMessageId) {
          enqueue(subagentReply(outcome.subagentMessageId, sessionId));
        }
        enqueue(successResult(sessionId));
      }
      closedRef.value = true;
      wake();
    })();

    return {
      next: vi.fn(async () => {
        while (queued.length === 0 && !closedRef.value) {
          await new Promise<void>((resolve) => {
            waiters.push(resolve);
          });
        }
        if (queued.length === 0) {
          return { done: true, value: undefined };
        }
        return { done: false, value: queued.shift() };
      }),
      interrupt: vi.fn(async () => undefined),
      return: vi.fn(async () => {
        closedRef.value = true;
        wake();
        return undefined;
      }),
      close: vi.fn(() => {
        closedRef.value = true;
        wake();
      }),
      setPermissionMode: vi.fn(async () => undefined),
      setModel: vi.fn(async () => undefined),
      supportedModels: vi.fn(async () => []),
      supportedCommands: vi.fn(async () => []),
      rewindFiles: vi.fn(async (userMessageId?: unknown) => {
        if (typeof userMessageId === "string") fileRewindMessageIds.push(userMessageId);
        return { canRewind: true };
      }),
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  });
  return { queryFactory, userMessageIds, fileRewindMessageIds };
}

async function createSession(
  conversation: Conversation,
  rewindSdk: FakeClaudeSdk,
): Promise<AgentSession> {
  const client = new ClaudeAgentClient({
    logger: createTestLogger(),
    queryFactory: conversation.queryFactory as never,
    resolveBinary: async () => "/test/claude/bin",
    rewindSdk,
  });
  return client.createSession({
    provider: "claude",
    cwd: process.cwd(),
    model: "claude-sonnet-4-6",
  });
}

async function runTurns(session: AgentSession, count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    for await (const _ of streamSession(session, `turn ${index + 1}`)) {
      // drain to the terminal event
    }
  }
}

describe("Claude rewind across a turn that produced no response", () => {
  test("forks at the most recent turn that did produce a response", async () => {
    const conversation = createConversation([
      { assistantMessageId: "assistant-1" },
      "no-response",
      { assistantMessageId: "assistant-3" },
    ]);
    const rewindSdk = new FakeClaudeSdk();
    const session = await createSession(conversation, rewindSdk);

    let cut: ConversationRewindCut | void;
    try {
      await runTurns(session, 3);
      cut = await session.revertConversation?.({ messageId: conversation.userMessageIds[2] });
    } finally {
      await session.close();
    }

    expect(rewindSdk.recordedForks).toEqual([{ upToMessageId: "assistant-1" }]);
    // The unanswered turn goes with the target, so the fork keeps only the first prompt.
    expect(cut).toEqual({ kind: "after", retainedMessageId: conversation.userMessageIds[0] });
  });

  test("starts a fresh session when no earlier turn produced a response", async () => {
    const conversation = createConversation(["no-response", { assistantMessageId: "assistant-2" }]);
    const rewindSdk = new FakeClaudeSdk();
    const session = await createSession(conversation, rewindSdk);

    let cut: ConversationRewindCut | void;
    try {
      await runTurns(session, 2);
      cut = await session.revertConversation?.({ messageId: conversation.userMessageIds[1] });
    } finally {
      await session.close();
    }

    expect(rewindSdk.recordedForks).toEqual([]);
    expect(cut).toEqual({ kind: "after", retainedMessageId: null });
  });

  test("still forks at the previous turn when every turn produced a response", async () => {
    const conversation = createConversation([
      { assistantMessageId: "assistant-1" },
      { assistantMessageId: "assistant-2" },
    ]);
    const rewindSdk = new FakeClaudeSdk();
    const session = await createSession(conversation, rewindSdk);

    let cut: ConversationRewindCut | void;
    try {
      await runTurns(session, 2);
      cut = await session.revertConversation?.({ messageId: conversation.userMessageIds[1] });
    } finally {
      await session.close();
    }

    expect(rewindSdk.recordedForks).toEqual([{ upToMessageId: "assistant-1" }]);
    expect(cut).toEqual({ kind: "at_target" });
  });
});

describe("Claude rewind outcome", () => {
  test("a failed fork leaves the session on its conversation and reports nothing applied", async () => {
    const conversation = createConversation([
      { assistantMessageId: "assistant-1" },
      { assistantMessageId: "assistant-2" },
    ]);
    const rewindSdk = new FakeClaudeSdk();
    rewindSdk.forkError = new Error("transcript is locked");
    const session = await createSession(conversation, rewindSdk);

    try {
      await runTurns(session, 2);
      const rewind = session.revertConversation?.({ messageId: conversation.userMessageIds[1] });
      await expect(rewind).rejects.toBeInstanceOf(RewindNotAppliedError);
      await expect(rewind).rejects.toThrow("transcript is locked");
      expect((await session.getRuntimeInfo()).sessionId).toBe(SESSION_ID);
    } finally {
      await session.close();
    }
  });

  test("an unknown target is reported as not applied", async () => {
    const conversation = createConversation([{ assistantMessageId: "assistant-1" }]);
    const session = await createSession(conversation, new FakeClaudeSdk());

    try {
      await runTurns(session, 1);
      await expect(session.revertConversation?.({ messageId: "unknown" })).rejects.toBeInstanceOf(
        RewindNotAppliedError,
      );
    } finally {
      await session.close();
    }
  });
});

describe("Claude rewind after a turn whose last assistant message came from a subagent", () => {
  test("forks at the turn's own reply, not at the subagent message", async () => {
    const conversation = createConversation([
      { assistantMessageId: "assistant-1", subagentMessageId: "subagent-1" },
      { assistantMessageId: "assistant-2" },
    ]);
    const rewindSdk = new FakeClaudeSdk();
    const session = await createSession(conversation, rewindSdk);

    try {
      await runTurns(session, 2);
      await session.revertConversation?.({ messageId: conversation.userMessageIds[1] });
    } finally {
      await session.close();
    }

    expect(rewindSdk.recordedForks).toEqual([{ upToMessageId: "assistant-1" }]);
  });
});

describe("Claude rewind to a message steered into a running turn", () => {
  test("forks at the entry Claude read the message after", async () => {
    const configDir = mkdtempSync(path.join(tmpdir(), "claude-rewind-steer-"));
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const conversation = createConversation([{ assistantMessageId: "assistant-1" }]);
    const rewindSdk = new FakeClaudeSdk();
    const session = await createSession(conversation, rewindSdk);

    try {
      await runTurns(session, 1);
      // A steered message opens no turn: Claude Code records it as a queued_command attachment
      // under the uuid Paseo minted for it, hung off the entry it was read after.
      const projectDir = await claudeProjectDir(process.cwd(), { configDir });
      mkdirSync(projectDir, { recursive: true });
      const entries = [
        { type: "user", uuid: conversation.userMessageIds[0], parentUuid: null },
        { type: "assistant", uuid: "assistant-1", parentUuid: conversation.userMessageIds[0] },
        { type: "user", uuid: "tool-result-1", parentUuid: "assistant-1" },
        {
          type: "attachment",
          uuid: "queued-command-1",
          parentUuid: "tool-result-1",
          attachment: { type: "queued_command", source_uuid: "steered-message-1" },
        },
      ];
      writeFileSync(
        path.join(projectDir, `${SESSION_ID}.jsonl`),
        entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""),
      );

      await session.revertConversation?.({ messageId: "steered-message-1" });
    } finally {
      await session.close();
      if (previousConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR;
      } else {
        process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
      }
      rmSync(configDir, { recursive: true, force: true });
    }

    expect(rewindSdk.recordedForks).toEqual([{ upToMessageId: "tool-result-1" }]);
  });
});

/** A message Claude Code copied when it forked a session, as the fork's transcript records it. */
function forkCopyEntry(
  type: "user" | "assistant",
  uuid: string,
  parentSessionId: string,
  parentMessageUuid: string,
  text: string,
): Record<string, unknown> {
  return {
    type,
    uuid,
    parentUuid: null,
    forkedFrom: { sessionId: parentSessionId, messageUuid: parentMessageUuid },
    message: { role: type, content: [{ type: "text", text }] },
  };
}

function plainTranscriptEntry(type: "user" | "assistant", uuid: string, text: string) {
  return {
    type,
    uuid,
    parentUuid: null,
    message: { role: type, content: [{ type: "text", text }] },
  };
}

function writeClaudeTranscript(
  projectDir: string,
  sessionId: string,
  entries: Array<Record<string, unknown>>,
): void {
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(
    path.join(projectDir, `${sessionId}.jsonl`),
    `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    "utf8",
  );
}

describe("Claude rewind to a message an earlier fork copied", () => {
  test("rewinds to a pre-fork message in the current fork", async () => {
    const configDir = mkdtempSync(path.join(tmpdir(), "claude-rewind-fork-"));
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const conversation = createConversation([
      { assistantMessageId: "assistant-1" },
      { assistantMessageId: "assistant-2" },
      { assistantMessageId: "assistant-3" },
    ]);
    const rewindSdk = new FakeClaudeSdk();
    const session = await createSession(conversation, rewindSdk);

    try {
      await runTurns(session, 3);
      const [firstUser, secondUser, thirdUser] = conversation.userMessageIds;
      // The first rewind forks at `assistant-2`. Claude Code writes the kept messages under new
      // uuids that each name the uuid the message had in the session it was copied from.
      const projectDir = await claudeProjectDir(process.cwd(), { configDir });
      writeClaudeTranscript(projectDir, "forked-session-1", [
        forkCopyEntry("user", "fork-user-1", SESSION_ID, firstUser!, "turn 1"),
        forkCopyEntry("assistant", "fork-assistant-1", SESSION_ID, "assistant-1", "ok"),
        forkCopyEntry("user", "fork-user-2", SESSION_ID, secondUser!, "turn 2"),
        forkCopyEntry("assistant", "fork-assistant-2", SESSION_ID, "assistant-2", "ok"),
      ]);

      await session.revertConversation?.({ messageId: thirdUser! });
      // The timeline still knows the second prompt by the uuid Paseo minted for it.
      await session.revertFiles?.({ messageId: secondUser! });
      rewindSdk.setNextSessionId("forked-session-2");
      const cut = await session.revertConversation?.({ messageId: secondUser! });

      expect(conversation.fileRewindMessageIds).toEqual(["fork-user-2"]);
      expect(rewindSdk.recordedForks).toEqual([
        { upToMessageId: "assistant-2" },
        { upToMessageId: "fork-assistant-1" },
      ]);
      expect(cut).toEqual({ kind: "at_target" });
    } finally {
      await session.close();
      if (previousConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR;
      } else {
        process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
      }
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  test("names the kept prompt by the uuid the timeline recorded", async () => {
    const configDir = mkdtempSync(path.join(tmpdir(), "claude-rewind-fork-"));
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const conversation = createConversation([
      "no-response",
      { assistantMessageId: "assistant-2" },
      { assistantMessageId: "assistant-3" },
    ]);
    const rewindSdk = new FakeClaudeSdk();
    const session = await createSession(conversation, rewindSdk);

    try {
      await runTurns(session, 3);
      const [firstUser, secondUser, thirdUser] = conversation.userMessageIds;
      const projectDir = await claudeProjectDir(process.cwd(), { configDir });
      writeClaudeTranscript(projectDir, SESSION_ID, [
        plainTranscriptEntry("user", firstUser!, "turn 1"),
        plainTranscriptEntry("user", secondUser!, "turn 2"),
        plainTranscriptEntry("assistant", "assistant-2", "ok"),
      ]);
      // The first rewind forks at `assistant-2`, keeping both prompts the fork copied.
      writeClaudeTranscript(projectDir, "forked-session-1", [
        forkCopyEntry("user", "fork-user-1", SESSION_ID, firstUser!, "turn 1"),
        forkCopyEntry("user", "fork-user-2", SESSION_ID, secondUser!, "turn 2"),
        forkCopyEntry("assistant", "fork-assistant-2", SESSION_ID, "assistant-2", "ok"),
      ]);

      await session.revertConversation?.({ messageId: thirdUser! });
      // A turn in the fork that produced no response, then one that did.
      await runTurns(session, 2);
      rewindSdk.setNextSessionId("forked-session-2");
      const cut = await session.revertConversation?.({
        messageId: conversation.userMessageIds[4]!,
      });

      expect(rewindSdk.recordedForks).toEqual([
        { upToMessageId: "assistant-2" },
        { upToMessageId: "fork-assistant-2" },
      ]);
      // The unanswered turn goes with the target, so the cut names the last prompt it kept by the
      // uuid Paseo's timeline recorded for it, not by the fork's copy of it.
      expect(cut).toEqual({ kind: "after", retainedMessageId: secondUser });
    } finally {
      await session.close();
      if (previousConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR;
      } else {
        process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
      }
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  test("names the kept prompt by an imported fork's own uuid", async () => {
    const configDir = mkdtempSync(path.join(tmpdir(), "claude-rewind-imported-fork-"));
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const rewindSdk = new FakeClaudeSdk();

    try {
      const projectDir = await claudeProjectDir(process.cwd(), { configDir });
      writeClaudeTranscript(projectDir, "parent-session", [
        plainTranscriptEntry("user", "parent-user-1", "turn 1"),
        plainTranscriptEntry("assistant", "parent-assistant-1", "ok"),
        plainTranscriptEntry("user", "parent-user-2", "turn 2"),
        plainTranscriptEntry("assistant", "parent-assistant-2", "ok"),
        plainTranscriptEntry("user", "parent-user-3", "turn 3"),
        plainTranscriptEntry("assistant", "parent-assistant-3", "ok"),
      ]);
      // A session imported from a Claude Code fork: its timeline records the fork's own uuids,
      // and the transcript it was copied from is still beside it.
      writeClaudeTranscript(projectDir, "imported-fork", [
        forkCopyEntry("user", "fork-user-1", "parent-session", "parent-user-1", "turn 1"),
        forkCopyEntry(
          "assistant",
          "fork-assistant-1",
          "parent-session",
          "parent-assistant-1",
          "ok",
        ),
        forkCopyEntry("user", "fork-user-2", "parent-session", "parent-user-2", "turn 2"),
        forkCopyEntry("user", "fork-user-3", "parent-session", "parent-user-3", "turn 3"),
      ]);
      const client = new ClaudeAgentClient({
        logger: createTestLogger(),
        queryFactory: (() => {
          throw new Error("a rewind does not start a query");
        }) as never,
        resolveBinary: async () => process.cwd(),
        resolveVersion: async () => "2.1.220",
        rewindSdk,
      });
      const session = await client.resumeSession(
        { provider: "claude", sessionId: "imported-fork" },
        { cwd: process.cwd() },
      );
      try {
        // `fork-user-2` was never answered, so the cut names `fork-user-1` as retained.
        const cut = await session.revertConversation?.({
          messageId: "fork-user-3",
          timelineMessageIds: ["fork-user-1", "fork-user-2", "fork-user-3"],
        });
        expect(rewindSdk.recordedForks).toEqual([{ upToMessageId: "fork-assistant-1" }]);
        expect(cut).toEqual({ kind: "after", retainedMessageId: "fork-user-1" });
      } finally {
        await session.close();
      }
    } finally {
      if (previousConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR;
      } else {
        process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
      }
      rmSync(configDir, { recursive: true, force: true });
    }
  });
});
