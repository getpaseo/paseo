import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { ClaudeAgentClient } from "./agent.js";
import { claudeProjectDir } from "./project-dir.js";
import { FakeClaudeSdk } from "./test-rewind-claude-sdk.js";
import { realClaudeRewindSdk } from "./rewind.js";
import { streamSession } from "../test-utils/session-stream-adapter.js";
import {
  RewindNotAppliedError,
  type AgentSession,
  type ConversationRewindCut,
} from "../../agent-sdk-types.js";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";

/** Claude Code replies to a turn either with an assistant message or with nothing at all. */
type TurnOutcome = { assistantMessageId: string; subagentMessageId?: string } | "no-response";

function initMessage(): Record<string, unknown> {
  return {
    type: "system",
    subtype: "init",
    session_id: SESSION_ID,
    permissionMode: "default",
    model: "claude-sonnet-4-6",
  };
}

/** Claude Code echoes the user message back under the uuid Paseo minted for it. */
function userEcho(uuid: string): Record<string, unknown> {
  return {
    type: "user",
    uuid,
    session_id: SESSION_ID,
    message: { role: "user", content: [{ type: "text", text: "prompt" }] },
  };
}

function assistantReply(uuid: string): Record<string, unknown> {
  return {
    type: "assistant",
    uuid,
    session_id: SESSION_ID,
    message: {
      id: uuid,
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
    },
  };
}

/**
 * A message from a Task subagent. The CLI streams these on the same query as the main
 * conversation, and their uuids live on the subagent's sidechain, not on the session's
 * own message chain, so `forkSession` cannot resolve one.
 */
function subagentReply(uuid: string): Record<string, unknown> {
  return {
    type: "assistant",
    uuid,
    session_id: SESSION_ID,
    parent_tool_use_id: "toolu_subagent_1",
    message: {
      id: uuid,
      role: "assistant",
      content: [{ type: "text", text: "subagent work" }],
    },
  };
}

function successResult(): Record<string, unknown> {
  return {
    type: "result",
    subtype: "success",
    uuid: "result-ok",
    session_id: SESSION_ID,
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
function failedResult(): Record<string, unknown> {
  return {
    type: "result",
    subtype: "error_during_execution",
    uuid: "result-failed",
    session_id: SESSION_ID,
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

interface Conversation {
  queryFactory: ReturnType<typeof vi.fn>;
  /** The uuid Paseo minted for each prompt, in the order the turns ran. */
  userMessageIds: string[];
}

function createConversation(outcomes: TurnOutcome[]): Conversation {
  const userMessageIds: string[] = [];
  const queryFactory = vi.fn(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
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
          enqueue(initMessage());
        }
        enqueue(userEcho(userMessageId));
        if (outcome === "no-response" || !outcome) {
          enqueue(failedResult());
          continue;
        }
        enqueue(assistantReply(outcome.assistantMessageId));
        if (outcome.subagentMessageId) {
          enqueue(subagentReply(outcome.subagentMessageId));
        }
        enqueue(successResult());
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
      rewindFiles: vi.fn(async () => ({ canRewind: true })),
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  });
  return { queryFactory, userMessageIds };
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
      cut = await session.revertConversation?.({
        messageId: conversation.userMessageIds[2],
      });
    } finally {
      await session.close();
    }

    expect(rewindSdk.recordedForks).toEqual([{ upToMessageId: "assistant-1" }]);
    // The unanswered turn goes with the target, so the fork keeps only the first prompt.
    expect(cut).toEqual({
      kind: "after",
      retainedMessageId: conversation.userMessageIds[0],
    });
  });

  test("starts a fresh session when no earlier turn produced a response", async () => {
    const conversation = createConversation(["no-response", { assistantMessageId: "assistant-2" }]);
    const rewindSdk = new FakeClaudeSdk();
    const session = await createSession(conversation, rewindSdk);

    let cut: ConversationRewindCut | void;
    try {
      await runTurns(session, 2);
      cut = await session.revertConversation?.({
        messageId: conversation.userMessageIds[1],
      });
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
      cut = await session.revertConversation?.({
        messageId: conversation.userMessageIds[1],
      });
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
      const rewind = session.revertConversation?.({
        messageId: conversation.userMessageIds[1],
      });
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
      await session.revertConversation?.({
        messageId: conversation.userMessageIds[1],
      });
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
        {
          type: "user",
          uuid: conversation.userMessageIds[0],
          parentUuid: null,
        },
        {
          type: "assistant",
          uuid: "assistant-1",
          parentUuid: conversation.userMessageIds[0],
        },
        { type: "user", uuid: "tool-result-1", parentUuid: "assistant-1" },
        {
          type: "attachment",
          uuid: "queued-command-1",
          parentUuid: "tool-result-1",
          attachment: {
            type: "queued_command",
            source_uuid: "steered-message-1",
          },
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

/** What Claude Code writes to disk for turns that all produced a response, plus unanswered ones. */
function writeTranscript(
  projectDir: string,
  userIds: string[],
  replies: Array<string | null>,
): void {
  mkdirSync(projectDir, { recursive: true });
  const lines: Array<Record<string, unknown>> = [];
  let parentUuid: string | null = null;
  const entry = (type: "user" | "assistant", uuid: string) => ({
    type,
    uuid,
    parentUuid,
    sessionId: SESSION_ID,
    timestamp: "2026-12-09T00:00:00.000Z",
    cwd: process.cwd(),
    isSidechain: false,
    message: { role: type, content: [{ type: "text", text: uuid }] },
  });
  userIds.forEach((userId, index) => {
    lines.push(entry("user", userId));
    parentUuid = userId;
    const reply = replies[index];
    if (reply) {
      lines.push(entry("assistant", reply));
      parentUuid = reply;
    }
  });
  writeFileSync(
    path.join(projectDir, `${SESSION_ID}.jsonl`),
    lines.map((line) => `${JSON.stringify(line)}\n`).join(""),
  );
}

async function withClaudeConfigDir<T>(run: (configDir: string) => Promise<T>): Promise<T> {
  const configDir = mkdtempSync(path.join(tmpdir(), "claude-rewind-fork-"));
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  try {
    return await run(configDir);
  } finally {
    if (previousConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR;
    } else {
      process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
    }
    rmSync(configDir, { recursive: true, force: true });
  }
}

describe("Claude rewind after an earlier rewind copied the messages under new ids", () => {
  test("rewinds to a message the first fork copied", async () => {
    await withClaudeConfigDir(async (configDir) => {
      const conversation = createConversation([
        { assistantMessageId: "assistant-1" },
        { assistantMessageId: "assistant-2" },
        { assistantMessageId: "assistant-3" },
      ]);
      const session = await createSession(conversation, realClaudeRewindSdk);
      try {
        await runTurns(session, 3);
        const [userA, userB, userC] = conversation.userMessageIds;
        const projectDir = await claudeProjectDir(process.cwd(), { configDir });
        writeTranscript(
          projectDir,
          [userA, userB, userC],
          ["assistant-1", "assistant-2", "assistant-3"],
        );

        const first = await session.revertConversation?.({ messageId: userC });
        const afterFirst = (await session.getRuntimeInfo()).sessionId;
        // User B is still in the conversation, now under the id the fork gave its copy.
        const second = await session.revertConversation?.({ messageId: userB });
        const afterSecond = (await session.getRuntimeInfo()).sessionId;

        expect(first).toEqual({ kind: "at_target" });
        expect(second).toEqual({ kind: "at_target" });
        expect(afterFirst).not.toBe(SESSION_ID);
        expect(afterSecond).not.toBe(afterFirst);
      } finally {
        await session.close();
      }
    });
  });

  test("rewinds to a message copied by several successive forks", async () => {
    await withClaudeConfigDir(async (configDir) => {
      const conversation = createConversation([
        { assistantMessageId: "assistant-1" },
        { assistantMessageId: "assistant-2" },
        { assistantMessageId: "assistant-3" },
        { assistantMessageId: "assistant-4" },
      ]);
      const session = await createSession(conversation, realClaudeRewindSdk);
      try {
        await runTurns(session, 4);
        const [userA, userB, userC, userD] = conversation.userMessageIds;
        const projectDir = await claudeProjectDir(process.cwd(), { configDir });
        writeTranscript(
          projectDir,
          [userA, userB, userC, userD],
          ["assistant-1", "assistant-2", "assistant-3", "assistant-4"],
        );

        await session.revertConversation?.({ messageId: userD });
        await session.revertConversation?.({ messageId: userC });
        const cut = await session.revertConversation?.({ messageId: userB });

        expect(cut).toEqual({ kind: "at_target" });
      } finally {
        await session.close();
      }
    });
  });

  test("names the prompt it kept by the id the timeline knows it by", async () => {
    await withClaudeConfigDir(async (configDir) => {
      const conversation = createConversation([
        { assistantMessageId: "assistant-1" },
        "no-response",
        { assistantMessageId: "assistant-3" },
        { assistantMessageId: "assistant-4" },
      ]);
      const session = await createSession(conversation, realClaudeRewindSdk);
      try {
        await runTurns(session, 4);
        const [userA, userB, userC, userD] = conversation.userMessageIds;
        const projectDir = await claudeProjectDir(process.cwd(), { configDir });
        writeTranscript(
          projectDir,
          [userA, userB, userC, userD],
          ["assistant-1", null, "assistant-3", "assistant-4"],
        );

        await session.revertConversation?.({ messageId: userD });
        // The unanswered turn B goes with the target, so the fork keeps only prompt A.
        const cut = await session.revertConversation?.({ messageId: userC });

        expect(cut).toEqual({ kind: "after", retainedMessageId: userA });
      } finally {
        await session.close();
      }
    });
  });
});
