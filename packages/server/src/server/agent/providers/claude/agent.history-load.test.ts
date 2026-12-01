import { measureMainThreadWork } from "../../../../test-utils/main-thread-work.js";
import fs, { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import * as os from "node:os";
import * as path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createTestPaseoDaemon } from "../../../test-utils/paseo-daemon.js";
import type { ClaudeRewindSdk } from "./rewind.js";
import { ClaudeAgentClient } from "./agent.js";
import { claudeProjectDirSync } from "./project-dir.js";
import { AgentManager } from "../../agent-manager.js";
import { AgentStorage } from "../../agent-storage.js";
import { ensureAgentLoaded } from "../../agent-loading.js";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { withClaudeReplayHistory } from "./transcript-history.js";
import type { AgentSession, AgentStreamEvent } from "../../agent-sdk-types.js";
import type { ClaudeQueryFactory } from "./query.js";
import { collectSessionTurnEvents } from "../test-utils/session-stream-adapter.js";

/**
 * A resumed Claude agent whose transcript is missing or unreadable opens with an empty timeline.
 * The daemon log at its default level has to say which, and where it looked.
 */

const SESSION_ID = "history-load-session";

interface LogRecord {
  level: number;
  msg: string;
  sessionId?: string;
  historyPath?: string;
  err?: { message?: string };
}

describe("ClaudeAgentSession persisted history load", () => {
  let tempRoot: string;
  let cwd: string;
  let configDir: string;
  let records: LogRecord[];

  async function resume(
    queryFactory?: ClaudeQueryFactory,
    rewindSdk?: ClaudeRewindSdk,
  ): Promise<AgentSession> {
    const client = new ClaudeAgentClient({
      logger: pino({ level: "info" }, { write: (line: string) => records.push(JSON.parse(line)) }),
      queryFactory:
        queryFactory ??
        (() => {
          throw new Error("history load must not start a query");
        }),
      resolveBinary: async () => process.execPath,
      resolveVersion: async () => "2.1.220",
      rewindSdk,
    });
    return client.resumeSession({ provider: "claude", sessionId: SESSION_ID }, { cwd });
  }

  function replyFactory(text: string, messageId = "live-reply"): ClaudeQueryFactory {
    return (() => {
      const messages = [
        { type: "assistant", uuid: messageId, message: { content: text } },
        { type: "result", subtype: "success", total_cost_usd: 0 },
      ];
      return {
        async next() {
          const value = messages.shift();
          return value ? { done: false, value } : { done: true, value: undefined };
        },
        close() {},
        async return() {
          return { done: true, value: undefined };
        },
        async supportedCommands() {
          return [];
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    }) as ClaudeQueryFactory;
  }

  function transcriptPath(): string {
    return path.join(claudeProjectDirSync(cwd, { configDir }), `${SESSION_ID}.jsonl`);
  }

  beforeEach(() => {
    tempRoot = mkdtempSync(path.join(os.tmpdir(), "claude-history-load-"));
    cwd = path.join(tempRoot, "repo");
    configDir = path.join(tempRoot, "claude-config");
    mkdirSync(cwd, { recursive: true });
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    records = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test("resumes many records within a chunk-sized event-loop turn budget", async () => {
    const count = 3_072;
    const text = "🙂".repeat(128);
    const entries = Array.from({ length: count }, (_, index) =>
      JSON.stringify({ type: "assistant", message: { content: `${index}:${text}` } }),
    );
    entries.splice(count / 2, 0, JSON.stringify({ type: "system", subtype: "compact_boundary" }));
    mkdirSync(path.dirname(transcriptPath()), { recursive: true });
    writeFileSync(transcriptPath(), entries.join("\n"));

    let turns = 0;
    let ticker: NodeJS.Immediate;
    function tick() {
      turns++;
      const deadline = performance.now() + 2;
      while (performance.now() < deadline) {}
      ticker = setImmediate(tick);
    }
    ticker = setImmediate(tick);

    const session = await resume().finally(() => clearImmediate(ticker));

    try {
      const messages = [];
      for await (const event of session.streamHistory()) {
        if (event.type === "timeline" && event.item.type === "assistant_message") {
          messages.push(event.item.text);
        }
      }
      expect(messages).toEqual(Array.from({ length: count }, (_, index) => `${index}:${text}`));
      expect(turns).toBeLessThan(count);
    } finally {
      await session.close();
    }
  }, 30_000);

  test("yields during replay of a dense window with an expensive consumer", async () => {
    const file = transcriptPath();
    const count = 500;
    const record = JSON.stringify({ type: "assistant", message: { content: "saved reply" } });
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, (record + "\n").repeat(count));

    await withClaudeReplayHistory(file, async (history) => {
      let turns = 0;
      let ticker: NodeJS.Immediate | undefined;
      function tick() {
        turns++;
        ticker = setImmediate(tick);
      }

      let entries = 0;
      try {
        for await (const _entry of history.parentEntries) {
          // Start counting after the read so only yields within the window count.
          ticker ??= setImmediate(tick);
          const deadline = performance.now() + 1;
          while (performance.now() < deadline) {}
          entries++;
        }
      } finally {
        if (ticker) clearImmediate(ticker);
      }
      expect(entries).toBe(count);
      expect(turns).toBeGreaterThanOrEqual(20);
    });
  });

  test("serves unrelated health requests while resuming 32 MiB of ordered history", async () => {
    const startedAt = performance.now();
    mkdirSync(path.dirname(transcriptPath()), { recursive: true });
    const file = await open(transcriptPath(), "w");
    const text = "x".repeat(16 * 1024);
    let bytes = 0;
    let count = 0;
    try {
      while (bytes < 32 * 1024 * 1024) {
        const line =
          JSON.stringify({ type: "assistant", message: { content: `${count}:${text}` } }) + "\n";
        bytes += Buffer.byteLength(line);
        await file.write(line);
        count++;
      }
    } finally {
      await file.close();
    }
    const daemon = await createTestPaseoDaemon();
    let loading = true;
    let answeredDuringLoad = false;
    const health = fetch(`http://127.0.0.1:${daemon.port}/api/health`).then(async (response) => {
      expect(response.status).toBe(200);
      await response.text();
      answeredDuringLoad = loading;
      return undefined;
    });
    let session: AgentSession | undefined;
    try {
      const {
        result: { resumed: loadedSession, historyCount },
        blockingMs,
      } = await measureMainThreadWork("Claude history main-thread work", async () => {
        const resumed = await resume(replyFactory("live after large resume"));
        session = resumed;
        let index = 0;
        for await (const event of resumed.streamHistory()) {
          expect(event).toEqual({
            type: "timeline",
            provider: "claude",
            timestamp: undefined,
            item: { type: "assistant_message", text: `${index}:${text}` },
          });
          index++;
        }
        loading = false;
        await health;
        return { resumed, historyCount: index };
      });
      console.info(
        JSON.stringify({
          bytes,
          count,
          blockingMs,
          answeredDuringLoad,
          elapsedMs: performance.now() - startedAt,
        }),
      );
      expect(historyCount).toBe(count);
      expect(blockingMs).toBeLessThan(50);
      expect(answeredDuringLoad).toBe(true);
      const live = await collectSessionTurnEvents(loadedSession, "follow up");
      expect(
        live
          .filter((event) => event.type === "timeline" && event.item.type === "assistant_message")
          .map((event) => (event.type === "timeline" ? event.item : null)),
      ).toEqual([
        { type: "assistant_message", messageId: "live-reply", text: "live after large resume" },
      ]);
    } finally {
      await session?.close();
      await daemon.close();
    }
  }, 60_000);

  test("rebinds ordered history before returning from rewind and accepts a live turn", async () => {
    const entries = [
      { type: "user", uuid: "u1", message: { content: "first" } },
      { type: "assistant", uuid: "a1", message: { content: "first reply" } },
      { type: "user", uuid: "u2", message: { content: "second" } },
      { type: "assistant", uuid: "a2", message: { content: "second reply" } },
    ];
    mkdirSync(path.dirname(transcriptPath()), { recursive: true });
    writeFileSync(transcriptPath(), entries.map((entry) => JSON.stringify(entry)).join("\n"));
    const forkId = "rebound-history";
    const forkFile = path.join(path.dirname(transcriptPath()), `${forkId}.jsonl`);
    writeFileSync(
      forkFile,
      entries
        .slice(0, 2)
        .map((entry) => JSON.stringify(entry))
        .join("\n"),
    );
    const forks: unknown[] = [];
    const late = {
      type: "assistant",
      uuid: "retired-reply",
      message: { content: "retired query" },
    };
    let pendingRead: ((value: unknown) => void) | undefined;
    let releaseRetirement!: () => void;
    const retirementGate = new Promise<void>((resolve) => {
      releaseRetirement = resolve;
    });
    let retirementStarted!: () => void;
    const retiring = new Promise<void>((resolve) => {
      retirementStarted = resolve;
    });
    let firstQuery = true;
    let retired = false;
    const queryFactory = (() => {
      if (!firstQuery) return replyFactory("live after rebind")({} as never);
      firstQuery = false;
      const messages = [
        { type: "assistant", uuid: "before-rebind", message: { content: "before rebind" } },
        { type: "result", subtype: "success", total_cost_usd: 0 },
      ];
      return {
        async next() {
          const value = messages.shift();
          if (value) return { done: false, value };
          if (retired) return { done: true, value: undefined };
          return new Promise((resolve) => {
            pendingRead = resolve;
          });
        },
        close() {
          retired = true;
          pendingRead?.({ done: false, value: late });
        },
        async return() {
          retirementStarted();
          await retirementGate;
          return { done: true, value: undefined };
        },
        async supportedCommands() {
          return [];
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    }) as ClaudeQueryFactory;
    const session = await resume(queryFactory, {
      async forkSession(sessionId, options) {
        forks.push({ sessionId, ...options });
        return { sessionId: forkId };
      },
    });
    try {
      const original = await Array.fromAsync(session.streamHistory());
      expect(original).toHaveLength(4);
      await collectSessionTurnEvents(session, "before rewind");
      const emitted: AgentStreamEvent[] = [];
      const subscription = session.subscribe((event) => emitted.push(event));
      let rewindDone = false;
      const rewind = (async () => {
        await session.revertConversation!({ messageId: "u2" });
        rewindDone = true;
      })();
      await retiring;
      let historyDone = false;
      const reading = (async () => {
        const history = await Array.fromAsync(session.streamHistory());
        historyDone = true;
        return history;
      })();
      const readingAgain = Array.fromAsync(session.streamHistory());
      await Promise.resolve();
      expect(rewindDone).toBe(false);
      expect(historyDone).toBe(false);
      releaseRetirement();
      await rewind;
      subscription();
      expect(retired).toBe(true);
      expect(
        emitted.filter(
          (event) => event.type === "timeline" && event.item.type === "assistant_message",
        ),
      ).toEqual([
        {
          type: "timeline",
          provider: "claude",
          item: {
            type: "assistant_message",
            text: `Claude switched to a new session: ${SESSION_ID} -> ${forkId}`,
          },
        },
      ]);
      expect(forks).toEqual([
        { sessionId: SESSION_ID, upToMessageId: "a1", transcriptPath: transcriptPath() },
      ]);
      expect(session.id).toBe(forkId);
      const [history, secondRead] = await Promise.all([reading, readingAgain]);
      expect(history).toEqual(original.slice(0, 2));
      expect(secondRead).toEqual([]);
      const live = await collectSessionTurnEvents(session, "continue the fork");
      expect(
        live
          .filter((event) => event.type === "timeline" && event.item.type === "assistant_message")
          .map((event) => (event.type === "timeline" ? event.item : null)),
      ).toEqual([
        { type: "assistant_message", messageId: "live-reply", text: "live after rebind" },
      ]);
    } finally {
      releaseRetirement();
      await session.close();
    }
  });

  test("reports a failed rewind without poisoning readiness when query retirement throws", async () => {
    mkdirSync(path.dirname(transcriptPath()), { recursive: true });
    writeFileSync(
      transcriptPath(),
      [
        { type: "user", uuid: "u1", message: { content: "first" } },
        { type: "assistant", uuid: "a1", message: { content: "reply" } },
        { type: "user", uuid: "u2", message: { content: "second" } },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n"),
    );
    let firstQuery = true;
    let finishRead: ((value: unknown) => void) | undefined;
    const queryFactory = ((input) => {
      const query = replyFactory(
        firstQuery ? "before retirement" : "still available",
        firstQuery ? "before-retirement" : "live-reply",
      )(input);
      if (!firstQuery) return query;
      firstQuery = false;
      let reads = 0;
      return {
        ...query,
        async next() {
          if (++reads <= 2) return query.next();
          return new Promise((resolve) => {
            finishRead = resolve;
          });
        },
        close() {
          finishRead?.({ done: true, value: undefined });
          throw new Error("retirement failed");
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    }) as ClaudeQueryFactory;
    const session = await resume(queryFactory, {
      async forkSession() {
        return { sessionId: "failed-rebind" };
      },
    });
    try {
      await Array.fromAsync(session.streamHistory());
      await collectSessionTurnEvents(session, "before rewind");
      await expect(session.revertConversation!({ messageId: "u2" })).rejects.toThrow(
        "retirement failed",
      );
      expect(records).toContainEqual(
        expect.objectContaining({
          level: pino.levels.values.warn,
          msg: "Failed to rebind Claude session",
          sessionId: "failed-rebind",
          err: expect.objectContaining({ message: "retirement failed" }),
        }),
      );
      expect(session.id).toBe(SESSION_ID);
      const live = await collectSessionTurnEvents(session, "after failed rebind");
      expect(
        live
          .filter((event) => event.type === "timeline" && event.item.type === "assistant_message")
          .map((event) => (event.type === "timeline" ? event.item : null)),
      ).toEqual([{ type: "assistant_message", messageId: "live-reply", text: "still available" }]);
    } finally {
      await session.close();
    }
  });

  test.each(["file_path", "files"])(
    "replays %s without probing targets and preserves live existence checks",
    async (field) => {
      const existingPath = path.join(cwd, "existing.txt");
      const missingPath = path.join(cwd, "missing.txt");
      writeFileSync(existingPath, "existing");
      const targets = [existingPath, missingPath];
      const inputs = targets.map((target) => ({
        [field]: field === "files" ? [target] : target,
      }));
      const toolBlocks = inputs.map((input, index) => ({
        type: "tool_use",
        id: `change-${index}`,
        name: "FileChange",
        input,
      }));
      const resultBlocks = toolBlocks.map((block) => ({
        type: "tool_result",
        tool_use_id: block.id,
        content: "done",
      }));
      const transcript = [
        { type: "user", message: { content: "Change files" } },
        { type: "assistant", message: { content: toolBlocks } },
        { type: "user", message: { content: resultBlocks } },
        { type: "assistant", message: { content: "Finished" } },
      ];
      mkdirSync(path.dirname(transcriptPath()), { recursive: true });
      writeFileSync(transcriptPath(), transcript.map((entry) => JSON.stringify(entry)).join("\n"));

      // Observe the real filesystem calls; neither existing nor missing targets are mocked.
      const exists = vi.spyOn(fs, "existsSync");
      const liveMessages = [
        { type: "assistant", message: { content: toolBlocks } },
        { type: "user", message: { content: resultBlocks } },
        { type: "result", subtype: "success", total_cost_usd: 0 },
      ];
      const queryFactory = vi.fn();
      queryFactory.mockReturnValue({
        async next() {
          const value = liveMessages.shift();
          return value ? { done: false, value } : { done: true, value: undefined };
        },
        close() {},
        async return() {
          return { done: true, value: undefined };
        },
        async supportedCommands() {
          return [];
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      });
      const session = await resume(queryFactory);
      try {
        const history: AgentStreamEvent[] = [];
        for await (const event of session.streamHistory()) history.push(event);
        expect(exists.mock.calls.filter(([target]) => targets.includes(String(target)))).toEqual(
          [],
        );
        const running = inputs.map((input, index) => ({
          type: "tool_call",
          callId: `change-${index}`,
          name: "FileChange",
          status: "running",
          error: null,
          detail: { type: "unknown", input, output: null },
        }));
        const completed = inputs.map((input, index) => ({
          type: "tool_call",
          callId: `change-${index}`,
          name: "FileChange",
          status: "completed",
          error: null,
          detail: {
            type: "unknown",
            input,
            output: {
              output: "done",
              files: [{ path: index === 0 ? "existing.txt" : "missing.txt", kind: "update" }],
            },
          },
        }));
        expect(history).toEqual(
          [
            { type: "user_message", text: "Change files" },
            ...running,
            ...completed,
            { type: "assistant_message", text: "Finished" },
          ].map((item) => ({ type: "timeline", provider: "claude", timestamp: undefined, item })),
        );

        exists.mockClear();
        const live = await collectSessionTurnEvents(session, "Change files again");
        expect(exists.mock.calls.filter(([target]) => targets.includes(String(target)))).toEqual([
          [existingPath],
          [missingPath],
        ]);
        const liveCompleted = live.flatMap((event) =>
          event.type === "timeline" &&
          event.item.type === "tool_call" &&
          event.item.status === "completed"
            ? [event.item]
            : [],
        );
        const missing = completed[1];
        expect(liveCompleted).toEqual([
          completed[0],
          {
            ...missing,
            detail: {
              ...missing.detail,
              output: { output: "done", files: [{ path: "missing.txt", kind: "add" }] },
            },
          },
        ]);
      } finally {
        await session.close();
      }
    },
  );

  test.each(["parent", "subagent"])(
    "replays %s Write and Edit calls without probing their targets",
    async (scope) => {
      const filePath = path.join(cwd, "unavailable", "file.txt");
      const content = ["Write", "Edit"].map((name) => ({
        type: "tool_use",
        id: name,
        name,
        input: { file_path: filePath },
      }));
      const entry = { type: "assistant", message: { content } };
      mkdirSync(path.dirname(transcriptPath()), { recursive: true });
      if (scope === "subagent") {
        const directory = path.join(path.dirname(transcriptPath()), SESSION_ID, "subagents");
        mkdirSync(directory, { recursive: true });
        writeFileSync(
          path.join(directory, "agent-child.meta.json"),
          JSON.stringify({ toolUseId: "task" }),
        );
        writeFileSync(
          path.join(directory, "agent-child.jsonl"),
          JSON.stringify({
            ...entry,
            isSidechain: true,
            agentId: "child",
          }),
        );
        writeFileSync(
          transcriptPath(),
          JSON.stringify({
            type: "assistant",
            message: {
              content: [
                {
                  type: "tool_use",
                  id: "task",
                  name: "Task",
                  input: { description: "Change files" },
                },
              ],
            },
          }),
        );
      } else {
        writeFileSync(transcriptPath(), JSON.stringify(entry));
      }

      const exists = vi.spyOn(fs, "existsSync");
      const session = await resume();
      try {
        const items = [];
        for await (const event of session.streamHistory()) {
          if (scope === "parent" && event.type === "timeline") items.push(event.item);
          if (event.type === "provider_subagent" && event.event.type === "timeline") {
            items.push(event.event.item);
          }
        }
        expect(exists.mock.calls.filter(([target]) => target === filePath)).toEqual([]);
        expect(items).toEqual([
          {
            type: "tool_call",
            callId: "Write",
            name: "Write",
            status: "running",
            error: null,
            detail: { type: "write", filePath },
          },
          {
            type: "tool_call",
            callId: "Edit",
            name: "Edit",
            status: "running",
            error: null,
            detail: { type: "edit", filePath },
          },
        ]);
      } finally {
        await session.close();
      }
    },
  );

  test("logs the resolved transcript path when the transcript does not exist", async () => {
    await (await resume()).close();

    expect(records).toContainEqual(
      expect.objectContaining({
        level: pino.levels.values.info,
        msg: "No Claude transcript to load history from",
        sessionId: SESSION_ID,
        historyPath: transcriptPath(),
      }),
    );
  });

  test.each([
    { status: "turn_completed", outcome: "completed" },
    { status: "turn_failed", outcome: "Error: resumed provider failure" },
  ] as const)(
    "records a distinct $status timing when the same agent runs after disk reload",
    async ({ status, outcome }) => {
      const logger = createTestLogger();
      const storagePath = path.join(tempRoot, "agents");
      const storage = new AgentStorage(storagePath, logger);
      function assistantFrame(generation: number) {
        return {
          type: "assistant",
          uuid: `transcript-reply-${generation}`,
          session_id: SESSION_ID,
          message: {
            id: `provider-reply-${generation}`,
            role: "assistant",
            content: [{ type: "text", text: "same reply" }],
          },
        };
      }
      async function* sdkMessages(generation: number) {
        yield { type: "system", subtype: "init", session_id: SESSION_ID };
        yield assistantFrame(generation);
        const failed = generation === 1 && status === "turn_failed";
        const subtype = failed ? "error_during_execution" : "success";
        yield {
          type: "result",
          subtype,
          session_id: SESSION_ID,
          errors: ["resumed provider failure"],
          usage: { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 1 },
          total_cost_usd: 0,
        };
      }
      let generation = 0;
      const queryFactory = vi.fn().mockImplementation(() =>
        Object.assign(sdkMessages(generation++), {
          close: () => undefined,
          supportedModels: async () => [],
          supportedCommands: async () => [],
          applyFlagSettings: async () => undefined,
        }),
      );
      const client = new ClaudeAgentClient({
        logger,
        queryFactory,
        resolveBinary: async () => "/test/claude/bin",
      });
      const manager = new AgentManager({ clients: { claude: client }, registry: storage, logger });
      const reloadedStorage = new AgentStorage(storagePath, logger);
      const reloaded = new AgentManager({
        clients: { claude: client },
        registry: reloadedStorage,
        logger,
      });
      let agentId: string | undefined;
      try {
        const agent = await manager.createAgent({ provider: "claude", cwd }, undefined, {
          workspaceId: undefined,
        });
        agentId = agent.id;
        await manager.runAgent(agent.id, "first prompt");
        await manager.flush();
        const firstTiming = (await storage.get(agent.id))!.turnTimings![0]!;
        expect(firstTiming).toMatchObject({
          status: "turn_completed",
          messageIds: ["provider-reply-0"],
        });
        mkdirSync(path.dirname(transcriptPath()), { recursive: true });
        writeFileSync(transcriptPath(), JSON.stringify(assistantFrame(0)));
        await manager.closeAgent(agent.id);
        await manager.flush();
        await ensureAgentLoaded(agent.id, {
          agentManager: reloaded,
          agentStorage: reloadedStorage,
          logger,
        });
        expect((await reloadedStorage.get(agent.id))!.turnTimings).toEqual([firstTiming]);
        const completed = await reloaded.runAgent(agent.id, "second prompt").then(
          () => "completed",
          (error: unknown) => String(error),
        );
        expect(completed).toBe(outcome);
        await reloaded.flush();
        const timeline = await reloaded.fetchTimeline(agent.id, { direction: "tail", limit: 0 });
        const reply = timeline.rows.find(
          (row) =>
            row.item.type === "assistant_message" && row.item.messageId === "provider-reply-1",
        )!;
        expect(reply.item).toEqual({
          type: "assistant_message",
          text: "same reply",
          messageId: "provider-reply-1",
        });
        const currentPage = await reloaded.fetchTimeline(agent.id, {
          direction: "after",
          cursor: { epoch: timeline.epoch, seq: reply.seqStart - 1 },
          limit: 1,
        });
        const diskStorage = new AgentStorage(storagePath, logger);
        const currentTimings = await diskStorage.getTurnTimings({
          agentId: agent.id,
          turnIds: new Set([reply.turnId!]),
          messageIds: new Set(["provider-reply-1"]),
        });
        expect(currentPage.rows).toEqual([reply]);
        expect(currentTimings).toMatchObject([{ status, messageIds: ["provider-reply-1"] }]);
        const timings = (await diskStorage.get(agent.id))!.turnTimings!;
        expect(timings).toHaveLength(2);
        expect(timings[0]).toEqual(firstTiming);
        expect(timings[1]!.turnId).not.toBe(firstTiming.turnId);
        expect(timings[1]!.turnId).toBe(reply.turnId);
        expect(currentTimings).toEqual([timings[1]]);
        const historyPage = await reloaded.fetchTimeline(agent.id, {
          direction: "after",
          cursor: { epoch: timeline.epoch, seq: 0 },
          limit: 1,
        });
        expect(historyPage.rows[0]!.item).toEqual({
          type: "assistant_message",
          text: "same reply",
          messageId: "provider-reply-0",
        });
        expect(historyPage.rows[0]!.turnId).toBeUndefined();
        expect(
          await diskStorage.getTurnTimings({
            agentId: agent.id,
            turnIds: new Set(),
            messageIds: new Set(["provider-reply-0"]),
          }),
        ).toEqual([firstTiming]);
        expect(queryFactory).toHaveBeenCalledTimes(2);
      } finally {
        if (agentId) {
          await manager.closeAgent(agentId);
          await reloaded.closeAgent(agentId);
        }
        await manager.flush();
        await reloaded.flush();
      }
    },
  );

  test("reloads live foreground and autonomous timings with distinct transcript IDs", async () => {
    const logger = createTestLogger();
    const storagePath = path.join(tempRoot, "agents");
    const storage = new AgentStorage(storagePath, logger);
    let releaseAutonomous!: () => void;
    const autonomous = new Promise<void>((resolve) => {
      releaseAutonomous = resolve;
    });
    let releaseQuery!: () => void;
    const closed = new Promise<void>((resolve) => {
      releaseQuery = resolve;
    });
    const replies = ["foreground", "autonomous"].map((owner) => ({
      type: "assistant",
      uuid: `transcript-${owner}`,
      session_id: SESSION_ID,
      timestamp: "2026-10-15T08:00:00.000Z",
      message: {
        id: `provider-${owner}`,
        role: "assistant",
        content: [{ type: "text", text: "identical reply" }],
      },
    }));
    async function* sdkMessages() {
      for (const reply of replies) {
        yield { type: "system", subtype: "init", session_id: SESSION_ID };
        yield {
          type: "stream_event",
          session_id: SESSION_ID,
          event: { type: "message_start", message: { id: reply.message.id } },
        };
        yield {
          type: "stream_event",
          session_id: SESSION_ID,
          event: {
            type: "content_block_delta",
            delta: { type: "text_delta", text: "identical reply" },
          },
        };
        yield reply;
        yield {
          type: "result",
          subtype: "success",
          session_id: SESSION_ID,
          usage: { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 1 },
          total_cost_usd: 0,
        };
        await autonomous;
      }
      await closed;
    }
    const queryFactory = vi.fn().mockImplementation(() =>
      Object.assign(sdkMessages(), {
        close: releaseQuery,
        supportedModels: async () => [],
        supportedCommands: async () => [],
        applyFlagSettings: async () => undefined,
      }),
    );
    function client() {
      return new ClaudeAgentClient({
        logger,
        queryFactory,
        resolveBinary: async () => "/test/claude/bin",
        resolveVersion: async () => "2.1.220",
      });
    }
    const manager = new AgentManager({ clients: { claude: client() }, registry: storage, logger });
    const reloadedStorage = new AgentStorage(storagePath, logger);
    const reloaded = new AgentManager({
      clients: { claude: client() },
      registry: reloadedStorage,
      logger,
    });
    let agentId: string | undefined;
    try {
      const agent = await manager.createAgent({ provider: "claude", cwd }, undefined, {
        workspaceId: undefined,
      });
      agentId = agent.id;
      await manager.runAgent(agent.id, "prompt");
      releaseAutonomous();
      await vi.waitFor(async () => {
        expect((await storage.get(agent.id))?.turnTimings).toHaveLength(2);
      });
      await manager.flush();
      const timings = (await storage.get(agent.id))!.turnTimings!;
      expect(timings.map((timing) => timing.messageIds)).toEqual([
        ["provider-foreground"],
        ["provider-autonomous"],
      ]);
      expect(timings.map((timing) => timing.turnId)).toEqual([
        expect.stringMatching(/^foreground-turn-/),
        expect.stringMatching(/^autonomous-turn-/),
      ]);
      mkdirSync(path.dirname(transcriptPath()), { recursive: true });
      const history = replies.toReversed();
      writeFileSync(transcriptPath(), history.map((reply) => JSON.stringify(reply)).join("\n"));
      releaseQuery();
      await manager.closeAgent(agent.id);
      await manager.flush();
      const record = (await reloadedStorage.get(agent.id))!;
      expect(record.turnTimings).toEqual(timings);
      await ensureAgentLoaded(agent.id, {
        agentManager: reloaded,
        agentStorage: reloadedStorage,
        logger,
      });
      const tail = await reloaded.fetchTimeline(agent.id, { direction: "tail", limit: 1 });
      expect(tail.rows[0]!.turnId).toBeUndefined();
      expect(tail.hasOlder).toBe(true);
      const older = await reloaded.fetchTimeline(agent.id, {
        direction: "before",
        cursor: { epoch: tail.epoch, seq: tail.startSeq! },
        limit: 1,
      });
      const after = await reloaded.fetchTimeline(agent.id, {
        direction: "after",
        cursor: { epoch: tail.epoch, seq: tail.endSeq! },
        limit: 1,
      });
      for (const [page, expected] of [
        [tail, [timings[0]]],
        [older, [timings[1]]],
        [after, []],
      ] as const) {
        const messageIds = new Set<string>();
        for (const row of page.rows) {
          expect(row.turnId).toBeUndefined();
          if (row.item.type === "assistant_message" && row.item.messageId) {
            messageIds.add(row.item.messageId);
          }
        }
        expect(
          await reloadedStorage.getTurnTimings({
            agentId: agent.id,
            turnIds: new Set(),
            messageIds,
          }),
        ).toEqual(expected);
      }
      expect(tail.rows.map((row) => row.item)).toEqual([
        { type: "assistant_message", text: "identical reply", messageId: "provider-foreground" },
      ]);
      expect(queryFactory).toHaveBeenCalledTimes(1);
    } finally {
      releaseAutonomous();
      releaseQuery();
      if (agentId) {
        await manager.closeAgent(agentId);
        await reloaded.closeAgent(agentId);
      }
      await manager.flush();
      await reloaded.flush();
    }
  });

  test("logs a warning with the error when the transcript cannot be read", async () => {
    // A directory at the transcript path exists but cannot be read as a file.
    mkdirSync(transcriptPath(), { recursive: true });

    await (await resume()).close();

    expect(records).toContainEqual(
      expect.objectContaining({
        level: pino.levels.values.warn,
        msg: "Failed to load Claude history from transcript",
        sessionId: SESSION_ID,
        historyPath: transcriptPath(),
        err: expect.objectContaining({ message: expect.stringContaining("EISDIR") }),
      }),
    );
  });

  test("replays a message steered into a running turn as the user's message", async () => {
    const queued = (commandMode: string, prompt: unknown, sourceUuid?: string) => ({
      type: "attachment",
      uuid: `attachment-${commandMode}`,
      parentUuid: "a1",
      attachment: {
        type: "queued_command",
        commandMode,
        prompt,
        ...(sourceUuid ? { source_uuid: sourceUuid } : {}),
      },
    });
    const entries = [
      { type: "user", uuid: "u1", parentUuid: null, message: { content: "first" } },
      { type: "assistant", uuid: "a1", parentUuid: "u1", message: { content: "working" } },
      queued("prompt", [{ type: "text", text: "steered while working" }], "steered-1"),
      queued("task-notification", "<task-notification><task-id>t1</task-id></task-notification>"),
      { type: "assistant", uuid: "a2", parentUuid: "a1", message: { content: "answer" } },
    ];
    mkdirSync(path.dirname(transcriptPath()), { recursive: true });
    writeFileSync(transcriptPath(), entries.map((entry) => JSON.stringify(entry)).join("\n"));

    const session = await resume();
    try {
      const users = [];
      for await (const event of session.streamHistory()) {
        if (event.type === "timeline" && event.item.type === "user_message") users.push(event.item);
      }
      expect(users).toEqual([
        { type: "user_message", text: "first", messageId: "u1" },
        { type: "user_message", text: "steered while working", messageId: "steered-1" },
      ]);
    } finally {
      await session.close();
    }
  });

  test("loads readable history when the temporary directory is unavailable", async () => {
    const file = transcriptPath();
    const entry = { type: "assistant", message: { content: [{ type: "text", text: "saved" }] } };
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(entry));
    const unavailable = path.join(tempRoot, "unavailable-tmp");
    for (const variable of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(variable, unavailable);
    await withClaudeReplayHistory(file, async (history) => {
      expect(await Array.fromAsync(history.parentEntries)).toEqual([entry]);
    });
  });

  test.each(["parent", "child", "workflow"])(
    "preserves indexed %s history when its transcript disappears between passes",
    async (target) => {
      const parent = transcriptPath();
      const sessionDirectory = parent.slice(0, -".jsonl".length);
      const child = path.join(sessionDirectory, "subagents", "agent-child.jsonl");
      const workflow = path.join(
        sessionDirectory,
        "subagents",
        "workflows",
        "wf_test",
        "agent-child.jsonl",
      );
      const parentEntry = {
        type: "assistant",
        message: { content: [{ type: "text", text: "parent" }] },
      };
      const childEntry = { ...parentEntry, isSidechain: true, agentId: "child" };
      mkdirSync(path.dirname(workflow), { recursive: true });
      writeFileSync(parent, JSON.stringify(parentEntry));
      writeFileSync(child, JSON.stringify(childEntry));
      writeFileSync(workflow, JSON.stringify(childEntry));
      await withClaudeReplayHistory(parent, async (history) => {
        rmSync({ parent, child, workflow }[target]);
        // Ownership facts and visible payloads are separate passes over the same source.
        for (let pass = 0; pass < 2; pass++) {
          expect(await Array.fromAsync(history.parentEntries)).toEqual([parentEntry]);
          expect(history.subagents).toHaveLength(1);
          expect(await Array.fromAsync(history.subagents[0]!.entries)).toEqual([childEntry]);
          expect(await Array.fromAsync(history.workflowEntriesByRunId.get("wf_test")!)).toEqual([
            childEntry,
          ]);
        }
      });
    },
  );

  test.each(["return", "throw"])(
    "replays oversized records and closes every source after callback %s",
    async (exit) => {
      const parent = transcriptPath();
      const directory = path.join(parent.slice(0, -".jsonl".length), "subagents");
      const child = path.join(directory, "agent-child.jsonl");
      const workflow = path.join(directory, "workflows", "wf_test", "agent-child.jsonl");
      const notification = {
        type: "system",
        subtype: "task_notification",
        task_id: "task-id",
        status: "completed",
      };
      const result = {
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "tool-id", content: "é".repeat(600 * 1024) },
          ],
        },
      };
      const parentRecords = [notification, result, notification];
      const childRecords = parentRecords.map((entry) => ({
        ...entry,
        isSidechain: true,
        agentId: "child",
      }));
      mkdirSync(path.dirname(workflow), { recursive: true });
      writeFileSync(parent, parentRecords.map((entry) => JSON.stringify(entry)).join("\n"));
      writeFileSync(child, childRecords.map((entry) => JSON.stringify(entry)).join("\n"));
      writeFileSync(workflow, childRecords.map((entry) => JSON.stringify(entry)).join("\n"));

      const sources: AsyncIterable<unknown>[] = [];
      const failure = new Error("consumer failed");
      const replay = withClaudeReplayHistory(parent, async (history) => {
        const parentEntries = await Array.fromAsync(history.parentEntries);
        const firstId = expect.stringMatching(/^task_notification_.*_1$/);
        const secondId = expect.stringMatching(/^task_notification_.*_2$/);
        expect(parentEntries).toEqual([
          { ...notification, notificationId: firstId },
          result,
          { ...notification, notificationId: secondId },
        ]);
        const [first, , last] = parentEntries;
        const childEntries = history.subagents[0]!.entries;
        const workflowEntries = history.workflowEntriesByRunId.get("wf_test")!;
        sources.push(history.parentEntries, childEntries, workflowEntries);
        const expectedChildEntries = [
          { ...childRecords[0], notificationId: first!.notificationId },
          childRecords[1],
          { ...childRecords[2], notificationId: last!.notificationId },
        ];
        expect(await Array.fromAsync(childEntries)).toEqual(expectedChildEntries);
        expect(await Array.fromAsync(workflowEntries)).toEqual(expectedChildEntries);
        expect(await Array.fromAsync(history.parentEntries)).toEqual(parentEntries);
        if (exit === "throw") throw failure;
      });
      if (exit === "throw") await expect(replay).rejects.toBe(failure);
      else await replay;

      // Reading again probes whether replay released each descriptor when the callback ended.
      for (const source of sources) {
        await expect(source[Symbol.asyncIterator]().next()).rejects.toMatchObject({
          code: "EBADF",
        });
      }
    },
  );

  // chmod does not remove read access on Windows, or for root.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "logs a warning with the error when Claude's project folders cannot be listed",
    async () => {
      // The transcript is not under cwd's folder, so the lookup lists the other project folders.
      mkdirSync(path.join(configDir, "projects"), { recursive: true });
      chmodSync(path.join(configDir, "projects"), 0o000);

      try {
        await (await resume()).close();
      } finally {
        chmodSync(path.join(configDir, "projects"), 0o755);
      }

      expect(records).toContainEqual(
        expect.objectContaining({
          level: pino.levels.values.warn,
          msg: "Failed to load Claude history from transcript",
          sessionId: SESSION_ID,
          err: expect.objectContaining({ message: expect.stringContaining("EACCES") }),
        }),
      );
    },
  );
});
