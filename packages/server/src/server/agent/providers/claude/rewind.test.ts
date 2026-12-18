import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { forkSession, type Query } from "@anthropic-ai/claude-agent-sdk";

import { measureMainThreadWork } from "../../../../test-utils/main-thread-work.js";
import {
  createClaudeRewindSdk,
  findSteeredMessageParent,
  revertClaudeConversation,
  revertClaudeFiles,
  realClaudeRewindSdk,
} from "./rewind.js";

import { FakeClaudeSdk } from "./test-rewind-claude-sdk.js";

describe("Claude rewind", () => {
  test("forks the conversation up to the user message", async () => {
    const claude = new FakeClaudeSdk();
    let sessionId = "original-session";

    await revertClaudeConversation({
      sdk: claude,
      sessionId,
      transcriptPath: "/claude/projects/repo/original-session.jsonl",
      messageId: "user-message-1",
      adoptFork: async (fork) => {
        await fork.publish();
        const nextSessionId = fork.sessionId;
        sessionId = nextSessionId;
      },
    });

    expect(claude.recordedForks).toEqual([{ upToMessageId: "user-message-1" }]);
    expect(sessionId).toBe("forked-session-1");
  });

  test("translates Paseo timeline message ids before forking", async () => {
    const claude = new FakeClaudeSdk();
    let sessionId = "original-session";

    await revertClaudeConversation({
      sdk: claude,
      sessionId,
      transcriptPath: "/claude/projects/repo/original-session.jsonl",
      messageId: "timeline-message-1",
      resolveMessageId: () => "claude-jsonl-message-1",
      adoptFork: async (fork) => {
        await fork.publish();
        const nextSessionId = fork.sessionId;
        sessionId = nextSessionId;
      },
    });

    expect(claude.recordedForks).toEqual([{ upToMessageId: "claude-jsonl-message-1" }]);
    expect(sessionId).toBe("forked-session-1");
  });

  test("rewinds tracked files to the user message", async () => {
    const claude = new FakeClaudeSdk();

    await revertClaudeFiles({
      query: claude.createQuery() as Query,
      messageId: "user-message-1",
    });

    expect(claude.recordedFileRewinds).toEqual([{ userMessageId: "user-message-1" }]);
  });

  test("translates Paseo timeline message ids before rewinding files", async () => {
    const claude = new FakeClaudeSdk();

    await revertClaudeFiles({
      query: claude.createQuery() as Query,
      messageId: "timeline-message-1",
      resolveMessageId: () => "claude-jsonl-message-1",
    });

    expect(claude.recordedFileRewinds).toEqual([{ userMessageId: "claude-jsonl-message-1" }]);
  });
});

interface TranscriptLine {
  type: "user" | "assistant";
  uuid: string;
  parentUuid: string | null;
  text: string;
}

function writeTranscript(
  transcriptPath: string,
  sessionId: string,
  lines: Array<TranscriptLine | string>,
): void {
  const entries = lines.map((line) => {
    if (typeof line === "string") return line;
    const { type, uuid, parentUuid, text } = line;
    return JSON.stringify({
      type,
      uuid,
      parentUuid,
      sessionId,
      cwd: "/repo",
      timestamp: new Date().toISOString(),
      message: { role: type, content: text },
    });
  });
  writeFileSync(transcriptPath, `${entries.join("\n")}\n`, "utf8");
}

function readMessageTexts(transcriptPath: string): string[] {
  const entries = readFileSync(transcriptPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { message?: { content: string } });
  return entries.flatMap((entry) => (entry.message ? [entry.message.content] : []));
}

describe("Claude rewind against the Claude SDK", () => {
  let tempRoot: string | null = null;
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;

  afterEach(() => {
    if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
    tempRoot = null;
    if (previousConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR;
    } else {
      process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
    }
  });

  test("forks a session that lives in a provider's own CLAUDE_CONFIG_DIR", async () => {
    tempRoot = mkdtempSync(path.join(tmpdir(), "claude-rewind-config-dir-"));
    // The provider sets CLAUDE_CONFIG_DIR for Claude Code; the daemon's own environment does not.
    delete process.env.CLAUDE_CONFIG_DIR;
    const projectDir = path.join(tempRoot, "custom-claude-dir", "projects", "-repo");
    mkdirSync(projectDir, { recursive: true });
    const sessionId = randomUUID();
    const firstUser = randomUUID();
    const firstReply = randomUUID();
    const secondUser = randomUUID();
    const transcriptPath = path.join(projectDir, `${sessionId}.jsonl`);
    writeTranscript(transcriptPath, sessionId, [
      { type: "user", uuid: firstUser, parentUuid: null, text: "first" },
      { type: "assistant", uuid: firstReply, parentUuid: firstUser, text: "first reply" },
      { type: "user", uuid: secondUser, parentUuid: firstReply, text: "second" },
      { type: "assistant", uuid: randomUUID(), parentUuid: secondUser, text: "second reply" },
    ]);
    let currentSessionId = sessionId;

    await revertClaudeConversation({
      sdk: realClaudeRewindSdk,
      sessionId,
      transcriptPath,
      messageId: firstReply,
      adoptFork: async (fork) => {
        await fork.publish();
        const nextSessionId = fork.sessionId;
        currentSessionId = nextSessionId;
      },
    });

    expect(currentSessionId).not.toBe(sessionId);
    expect(readMessageTexts(path.join(projectDir, `${currentSessionId}.jsonl`))).toEqual([
      "first",
      "first reply",
    ]);
  });

  test("a rejected workspace restore leaves no unused Claude session", async () => {
    tempRoot = mkdtempSync(path.join(tmpdir(), "claude-rewind-rejected-"));
    const sessionId = randomUUID();
    const messageId = randomUUID();
    const transcriptPath = path.join(tempRoot, sessionId + ".jsonl");
    writeTranscript(transcriptPath, sessionId, [
      { type: "user", uuid: messageId, parentUuid: null, text: "first" },
    ]);
    await expect(
      revertClaudeConversation({
        sdk: realClaudeRewindSdk,
        sessionId,
        transcriptPath,
        messageId,
        adoptFork: () => {
          throw new Error("Missing checkpoint");
        },
      }),
    ).rejects.toThrow("Missing checkpoint");
    expect(readdirSync(tempRoot)).toEqual([sessionId + ".jsonl"]);
  });

  test("skips transcript lines that are not entries when forking", async () => {
    tempRoot = mkdtempSync(path.join(tmpdir(), "claude-rewind-config-dir-"));
    delete process.env.CLAUDE_CONFIG_DIR;
    const projectDir = path.join(tempRoot, "custom-claude-dir", "projects", "-repo");
    mkdirSync(projectDir, { recursive: true });
    const sessionId = randomUUID();
    const firstUser = randomUUID();
    const firstReply = randomUUID();
    const transcriptPath = path.join(projectDir, `${sessionId}.jsonl`);
    writeTranscript(transcriptPath, sessionId, [
      "null",
      { type: "user", uuid: firstUser, parentUuid: null, text: "first" },
      "[1, 2]",
      '"text"',
      "{}",
      { type: "assistant", uuid: firstReply, parentUuid: firstUser, text: "first reply" },
      { type: "user", uuid: randomUUID(), parentUuid: firstReply, text: "second" },
    ]);
    let currentSessionId = sessionId;

    await revertClaudeConversation({
      sdk: realClaudeRewindSdk,
      sessionId,
      transcriptPath,
      messageId: firstReply,
      adoptFork: async (fork) => {
        await fork.publish();
        const nextSessionId = fork.sessionId;
        currentSessionId = nextSessionId;
      },
    });

    expect(readMessageTexts(path.join(projectDir, `${currentSessionId}.jsonl`))).toEqual([
      "first",
      "first reply",
    ]);
  });

  test("forks just before a message steered into a running turn", async () => {
    tempRoot = mkdtempSync(path.join(tmpdir(), "claude-rewind-steer-"));
    delete process.env.CLAUDE_CONFIG_DIR;
    const projectDir = path.join(tempRoot, "projects", "-repo");
    mkdirSync(projectDir, { recursive: true });
    const sessionId = randomUUID();
    const firstUser = randomUUID();
    const toolUse = randomUUID();
    const toolResult = randomUUID();
    const steeredMessage = randomUUID();
    const queuedCommand = randomUUID();
    const transcriptPath = path.join(projectDir, `${sessionId}.jsonl`);
    writeTranscript(transcriptPath, sessionId, [
      { type: "user", uuid: firstUser, parentUuid: null, text: "first" },
      { type: "assistant", uuid: toolUse, parentUuid: firstUser, text: "running a tool" },
      { type: "user", uuid: toolResult, parentUuid: toolUse, text: "tool output" },
      // What Claude Code writes when it reads a steered message between two tool calls.
      JSON.stringify({
        type: "attachment",
        uuid: queuedCommand,
        parentUuid: toolResult,
        sessionId,
        attachment: {
          type: "queued_command",
          prompt: [{ type: "text", text: "steered" }],
          source_uuid: steeredMessage,
        },
      }),
      { type: "assistant", uuid: randomUUID(), parentUuid: queuedCommand, text: "reply to steer" },
    ]);

    const parent = await findSteeredMessageParent(transcriptPath, steeredMessage);
    expect(parent).toBe(toolResult);
    expect(await findSteeredMessageParent(transcriptPath, randomUUID())).toBeNull();

    let currentSessionId = sessionId;
    await revertClaudeConversation({
      sdk: realClaudeRewindSdk,
      sessionId,
      transcriptPath,
      messageId: parent!,
      adoptFork: async (fork) => {
        await fork.publish();
        const nextSessionId = fork.sessionId;
        currentSessionId = nextSessionId;
      },
    });
    expect(readMessageTexts(path.join(projectDir, `${currentSessionId}.jsonl`))).toEqual([
      "first",
      "running a tool",
      "tool output",
    ]);
  });

  test("writes the fork beside the original and leaves the original untouched", async () => {
    tempRoot = mkdtempSync(path.join(tmpdir(), "claude-rewind-fork-"));
    const projectDir = path.join(tempRoot, "projects", "-repo");
    mkdirSync(projectDir, { recursive: true });
    const sessionId = randomUUID();
    const firstUser = randomUUID();
    const firstReply = randomUUID();
    const secondUser = randomUUID();
    const transcriptPath = path.join(projectDir, `${sessionId}.jsonl`);
    writeTranscript(transcriptPath, sessionId, [
      { type: "user", uuid: firstUser, parentUuid: null, text: "first" },
      { type: "assistant", uuid: firstReply, parentUuid: firstUser, text: "first reply" },
      { type: "user", uuid: secondUser, parentUuid: firstReply, text: "second" },
      { type: "assistant", uuid: randomUUID(), parentUuid: secondUser, text: "second reply" },
    ]);
    const original = readFileSync(transcriptPath, "utf8");

    const fork = await realClaudeRewindSdk.forkSession(sessionId, {
      upToMessageId: secondUser,
      transcriptPath,
    });

    await fork.publish();
    const forkPath = path.join(projectDir, `${fork.sessionId}.jsonl`);
    expect(readdirSync(projectDir).sort()).toEqual(
      [`${sessionId}.jsonl`, `${fork.sessionId}.jsonl`].sort(),
    );
    expect(readMessageTexts(forkPath)).toEqual(["first", "first reply", "second"]);
    const forkSessionIds = readFileSync(forkPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { sessionId: string }).sessionId);
    expect(forkSessionIds).toEqual([
      fork.sessionId,
      fork.sessionId,
      fork.sessionId,
      fork.sessionId,
    ]);
    expect(readFileSync(transcriptPath, "utf8")).toBe(original);
  });

  test("rejects with the SDK's own error when the transcript is missing", async () => {
    tempRoot = mkdtempSync(path.join(tmpdir(), "claude-rewind-missing-"));
    const sessionId = randomUUID();

    await expect(
      realClaudeRewindSdk.forkSession(sessionId, {
        upToMessageId: randomUUID(),
        transcriptPath: path.join(tempRoot, `${sessionId}.jsonl`),
      }),
    ).rejects.toThrow(new Error(`Session ${sessionId} not found`));
  });

  test("rejects with the name and message of the error the SDK raises", async () => {
    tempRoot = mkdtempSync(path.join(tmpdir(), "claude-rewind-invalid-"));
    const sessionId = randomUUID();
    const sdkError = await forkSession(sessionId, { upToMessageId: "not-a-uuid" }).then(
      () => null,
      (error: Error) => error,
    );
    expect(sdkError).toBeInstanceOf(Error);

    await expect(
      realClaudeRewindSdk.forkSession(sessionId, {
        upToMessageId: "not-a-uuid",
        transcriptPath: path.join(tempRoot, `${sessionId}.jsonl`),
      }),
    ).rejects.toMatchObject({ name: sdkError?.name, message: sdkError?.message });
  });

  test("preserves RangeError when serializing a deeply nested transcript", async () => {
    tempRoot = mkdtempSync(path.join(tmpdir(), "claude-rewind-nested-"));
    const sessionId = randomUUID();
    const user = randomUUID();
    const transcriptPath = path.join(tempRoot, sessionId + ".jsonl");
    const first = randomUUID();
    const nested = "[".repeat(30000) + "0" + "]".repeat(30000);
    writeTranscript(transcriptPath, sessionId, [
      { type: "user", uuid: first, parentUuid: null, text: "x".repeat(1 << 20) },
      `{"type":"user","uuid":"${user}","parentUuid":"${first}","sessionId":"${sessionId}","message":{"role":"user","content":"first"},"extra":${nested}}`,
    ]);
    await expect(
      realClaudeRewindSdk.forkSession(sessionId, { upToMessageId: user, transcriptPath }),
    ).rejects.toMatchObject({ name: "RangeError" });
    expect(readdirSync(tempRoot)).toEqual([sessionId + ".jsonl"]);
  });

  test("keeps a filesystem error's code when the fork fails in the worker", async () => {
    tempRoot = mkdtempSync(path.join(tmpdir(), "claude-rewind-eisdir-"));
    const sessionId = randomUUID();
    const transcriptPath = path.join(tempRoot, `${sessionId}.jsonl`);
    mkdirSync(transcriptPath);

    await expect(
      realClaudeRewindSdk.forkSession(sessionId, { upToMessageId: randomUUID(), transcriptPath }),
    ).rejects.toMatchObject({ name: "Error", code: "EISDIR" });
  });

  test("a cleanup failure preserves the original rewind warning", async () => {
    const warning = new Error("Workspace files were restored");
    const cleanup = new Error("Cannot remove fork");
    await expect(
      revertClaudeConversation({
        sdk: {
          async forkSession() {
            return {
              sessionId: "unused",
              async publish() {},
              async discard() {
                throw cleanup;
              },
            };
          },
        },
        sessionId: "original",
        transcriptPath: "original.jsonl",
        messageId: "turn",
        adoptFork() {
          throw warning;
        },
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining(warning.message),
      errors: [warning, cleanup],
    });
  });

  test("a canceled fork never switches sessions even when the SDK returns late", async () => {
    const stop = new AbortController();
    const switched: string[] = [];
    await expect(
      revertClaudeConversation({
        sdk: {
          async forkSession() {
            stop.abort();
            return { sessionId: "late", async publish() {}, async discard() {} };
          },
        },
        signal: stop.signal,
        sessionId: "original",
        transcriptPath: "session.jsonl",
        messageId: "turn",
        adoptFork: (fork) => {
          switched.push(fork.sessionId);
        },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(switched).toEqual([]);
  });

  function stallFirstFork() {
    const started = Promise.withResolvers<void>();
    const seen: string[] = [];
    const sdk = createClaudeRewindSdk(async ({ sessionId, stagingPath }) => {
      seen.push(sessionId);
      if (sessionId === "stalled") {
        started.resolve();
        return new Promise<never>(() => {});
      }
      writeFileSync(stagingPath, "{}");
      return { sessionId };
    });
    return { sdk, started: started.promise, seen };
  }

  test("canceling queued and stalled forks releases callers and admits the next fork", async () => {
    tempRoot = mkdtempSync(path.join(tmpdir(), "claude-rewind-queue-"));
    const { sdk, started, seen } = stallFirstFork();
    const options = { upToMessageId: "turn", transcriptPath: path.join(tempRoot, "session.jsonl") };
    const stop = new AbortController();
    const stalled = sdk.forkSession("stalled", { ...options, signal: stop.signal });
    await started;
    const queued = new AbortController();
    const waiting = sdk.forkSession("queued", { ...options, signal: queued.signal });
    queued.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    stop.abort();
    await expect(stalled).rejects.toMatchObject({ name: "AbortError" });
    await expect(sdk.forkSession("healthy", options)).resolves.toMatchObject({
      sessionId: "healthy",
    });
    expect(seen).toEqual(["stalled", "healthy"]);
  }, 2000);

  test("forks one conversation at a time", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let active = 0;
    let peak = 0;
    tempRoot = mkdtempSync(path.join(tmpdir(), "claude-rewind-queue-"));
    const sdk = createClaudeRewindSdk(async ({ sessionId, stagingPath }) => {
      active++;
      peak = Math.max(peak, active);
      started.resolve();
      await release.promise;
      active--;
      writeFileSync(stagingPath, "{}");
      return { sessionId };
    });
    const options = { upToMessageId: "turn", transcriptPath: path.join(tempRoot, "session.jsonl") };
    const first = sdk.forkSession("first", options);
    const second = sdk.forkSession("second", options);
    await started.promise;
    release.resolve();
    expect(await Promise.all([first, second])).toMatchObject([
      { sessionId: "first" },
      { sessionId: "second" },
    ]);
    expect(peak).toBe(1);
  });

  test("interrupting a staged write discards the unpublished fork", async () => {
    tempRoot = mkdtempSync(path.join(tmpdir(), "claude-rewind-stop-"));
    const folder = tempRoot;
    const transcriptPath = path.join(folder, "original.jsonl");
    writeFileSync(transcriptPath, "{}");
    const staged = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const sdk = createClaudeRewindSdk(async ({ stagingPath }) => {
      writeFileSync(stagingPath, "partial");
      staged.resolve();
      await finish.promise;
      return { sessionId: "fork" };
    });
    const stop = new AbortController();
    const pending = sdk.forkSession("original", {
      upToMessageId: "turn",
      transcriptPath,
      signal: stop.signal,
    });
    await staged.promise;
    stop.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    finish.resolve();
    await expect.poll(() => readdirSync(folder), { timeout: 10000 }).toEqual(["original.jsonl"]);
  });

  test.runIf(typeof Reflect.get(process, "threadCpuUsage") === "function")(
    "forks a long transcript without blocking the daemon's event loop",
    async () => {
      tempRoot = mkdtempSync(path.join(tmpdir(), "claude-rewind-long-"));
      const projectDir = path.join(tempRoot, "projects", "-repo");
      mkdirSync(projectDir, { recursive: true });
      const sessionId = randomUUID();
      const transcriptPath = path.join(projectDir, `${sessionId}.jsonl`);
      const turns = 43_000;
      const lastUser = writeLongTranscript(transcriptPath, sessionId, turns);

      const run = () =>
        realClaudeRewindSdk.forkSession(sessionId, { upToMessageId: lastUser, transcriptPath });
      const { result: fork, blockingMs } = await measureMainThreadWork(
        "claude fork main-thread work",
        run,
      );
      await fork.publish();
      expect(blockingMs).toBeLessThan(50);
      const forkLines = readFileSync(path.join(projectDir, `${fork.sessionId}.jsonl`), "utf8")
        .trim()
        .split("\n");
      expect(forkLines).toHaveLength(turns * 2);
      expect(JSON.parse(forkLines[turns * 2 - 2]!).forkedFrom).toEqual({
        sessionId,
        messageUuid: lastUser,
      });
    },
    60_000,
  );
});

function writeLongTranscript(transcriptPath: string, sessionId: string, turns: number): string {
  const toolOutput = 'line 1: "quoted" output\twith\\escapes\n'.repeat(4);
  const lines: TranscriptLine[] = [];
  let parentUuid: string | null = null;
  let lastUser = "";
  for (let turn = 0; turn < turns; turn++) {
    lastUser = randomUUID();
    const reply = randomUUID();
    lines.push({ type: "user", uuid: lastUser, parentUuid, text: `question ${turn}` });
    lines.push({ type: "assistant", uuid: reply, parentUuid: lastUser, text: toolOutput });
    parentUuid = reply;
  }
  writeTranscript(transcriptPath, sessionId, lines);
  return lastUser;
}

test.runIf(process.platform === "linux")(
  "releases the transcript descriptor after an early steer match",
  async () => {
    const artifacts = path.resolve(".artifacts");
    mkdirSync(artifacts, { recursive: true });
    const root = mkdtempSync(path.join(artifacts, "claude-rewind-descriptor-"));
    const transcriptPath = path.join(root, "session.jsonl");
    const matchingEntry = {
      type: "attachment",
      parentUuid: "before-steer",
      attachment: { type: "queued_command", source_uuid: "steered-message" },
    };
    const unreadEntry = JSON.stringify({ type: "assistant", message: "x".repeat(1024) });
    writeFileSync(
      transcriptPath,
      JSON.stringify(matchingEntry) + "\n" + (unreadEntry + "\n").repeat(1200),
    );
    const openDescriptors = () =>
      readdirSync("/proc/self/fd").filter((descriptor) => {
        try {
          return readlinkSync(path.join("/proc/self/fd", descriptor)) === transcriptPath;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw error;
        }
      }).length;
    try {
      expect(openDescriptors()).toBe(0);
      for (let attempt = 0; attempt < 5; attempt++) {
        await expect(findSteeredMessageParent(transcriptPath, "steered-message")).resolves.toBe(
          "before-steer",
        );
      }
      await expect.poll(openDescriptors, { timeout: 1000 }).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
