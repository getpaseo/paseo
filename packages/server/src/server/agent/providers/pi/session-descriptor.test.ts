import {
  appendFile,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, onTestFinished, test } from "vitest";

import {
  copyPiSessionFileWithCwd,
  listPiImportableSessions,
  readPiImportSessionConfig,
} from "./session-descriptor.js";

async function writeSession(root: string, lines: unknown[]): Promise<string> {
  const sessionsDir = path.join(root, "sessions", "project");
  await mkdir(sessionsDir, { recursive: true });
  const filePath = path.join(sessionsDir, "2026-06-09T00-00-00-000Z_session.jsonl");
  await writeFile(filePath, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");
  return filePath;
}

test("Pi cwd filtering continues past the global candidate overscan", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-pi-session-cwd-limit-"));
  const sessionsDir = path.join(root, "sessions");
  const requestedCwd = path.join(root, "requested");
  const otherCwd = path.join(root, "other");
  const requestedFile = path.join(sessionsDir, "requested", "requested.jsonl");
  await mkdir(path.dirname(requestedFile), { recursive: true });
  await writeFile(
    requestedFile,
    `${JSON.stringify({
      type: "session",
      version: 3,
      id: "requested-session",
      timestamp: "2026-06-01T00:00:00.000Z",
      cwd: requestedCwd,
    })}\n`,
    "utf8",
  );
  await utimes(requestedFile, new Date("2026-06-01"), new Date("2026-06-01"));

  await Promise.all(
    Array.from({ length: 400 }, async (_, index) => {
      const file = path.join(sessionsDir, "other", `${index}.jsonl`);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(
        file,
        `${JSON.stringify({
          type: "session",
          version: 3,
          id: `other-${index}`,
          timestamp: "2026-06-02T00:00:00.000Z",
          cwd: otherCwd,
        })}\n`,
        "utf8",
      );
      await utimes(file, new Date("2026-06-02"), new Date("2026-06-02"));
    }),
  );

  await expect(
    listPiImportableSessions({ sessionDir: sessionsDir, cwd: requestedCwd, limit: 1 }),
  ).resolves.toEqual([
    expect.objectContaining({ providerHandleId: requestedFile, cwd: requestedCwd }),
  ]);
});

test("Pi import config preserves the latest recorded model and thinking level", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-pi-session-model-"));
  const cwd = path.join(root, "repo");
  const sessionFile = await writeSession(root, [
    {
      type: "session",
      version: 3,
      id: "session-1",
      timestamp: "2026-06-09T00:00:00.000Z",
      cwd,
    },
    {
      type: "model_change",
      id: "model-1",
      timestamp: "2026-06-09T00:00:01.000Z",
      provider: "openai-codex",
      modelId: "gpt-5.1",
    },
    {
      type: "thinking_level_change",
      id: "thinking-1",
      timestamp: "2026-06-09T00:00:01.500Z",
      thinkingLevel: "low",
    },
    {
      type: "message",
      id: "user-1",
      timestamp: "2026-06-09T00:00:02.000Z",
      message: {
        role: "user",
        content: [{ type: "text", text: "hello" }],
      },
    },
    {
      type: "model_change",
      id: "model-2",
      timestamp: "2026-06-09T00:00:03.000Z",
      provider: "openrouter",
      modelId: "anthropic/claude-sonnet-4.5",
    },
    {
      type: "thinking_level_change",
      id: "thinking-2",
      timestamp: "2026-06-09T00:00:04.000Z",
      thinkingLevel: "high",
    },
  ]);

  const [descriptor] = await listPiImportableSessions({ sessionDir: path.join(root, "sessions") });
  const importConfig = await readPiImportSessionConfig(sessionFile);

  expect(descriptor).toMatchObject({
    providerHandleId: sessionFile,
    cwd,
    firstPromptPreview: "hello",
  });
  expect(importConfig).toEqual({
    model: "openrouter/anthropic/claude-sonnet-4.5",
    thinkingOptionId: "high",
  });
});

test("Pi import config can infer model from assistant messages", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-pi-session-message-model-"));
  const cwd = path.join(root, "repo");
  const sessionFile = await writeSession(root, [
    {
      type: "session",
      version: 3,
      id: "session-2",
      timestamp: "2026-06-09T00:00:00.000Z",
      cwd,
    },
    {
      type: "message",
      id: "user-1",
      timestamp: "2026-06-09T00:00:01.000Z",
      message: {
        role: "user",
        content: [{ type: "text", text: "hello" }],
      },
    },
    {
      type: "message",
      id: "assistant-1",
      timestamp: "2026-06-09T00:00:02.000Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "hi" }],
        provider: "google",
        model: "gemini-2.5-pro",
      },
    },
  ]);

  const importConfig = await readPiImportSessionConfig(sessionFile);

  expect(importConfig).toEqual({
    model: "google/gemini-2.5-pro",
  });
});

test("Pi import config preserves thinking before a later model in large sessions", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-pi-session-large-thinking-"));
  const cwd = path.join(root, "repo");
  const fillerMessages = Array.from({ length: 2_100 }, (_, index) => ({
    type: "message",
    id: `filler-${index}`,
    timestamp: `2026-06-09T00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`,
    message: {
      role: "assistant",
      content: [{ type: "text", text: `filler ${index}` }],
    },
  }));
  const sessionFile = await writeSession(root, [
    {
      type: "session",
      version: 3,
      id: "session-3",
      timestamp: "2026-06-09T00:00:00.000Z",
      cwd,
    },
    {
      type: "message",
      id: "user-1",
      timestamp: "2026-06-09T00:00:01.000Z",
      message: { role: "user", content: "hello" },
    },
    ...fillerMessages,
    {
      type: "thinking_level_change",
      id: "thinking-1",
      timestamp: "2026-06-09T01:00:00.000Z",
      thinkingLevel: "low",
    },
    {
      type: "model_change",
      id: "model-1",
      timestamp: "2026-06-09T01:00:01.000Z",
      provider: "openrouter",
      modelId: "google/gemini-2.5-pro",
    },
    {
      type: "session_info",
      id: "info-1",
      timestamp: "2026-06-09T01:00:02.000Z",
      name: "large session",
    },
  ]);

  const importConfig = await readPiImportSessionConfig(sessionFile);

  expect(importConfig).toEqual({
    title: "large session",
    model: "openrouter/google/gemini-2.5-pro",
    thinkingOptionId: "low",
  });
});

test("a Pi session copy names the new cwd in its header and keeps every later byte", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-pi-session-copy-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const header = {
    type: "session",
    version: 3,
    id: "pi-session-1",
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: path.join(root, "removed-worktree"),
  };
  const body = Buffer.from(
    Array.from(
      { length: 2_000 },
      (_, index) =>
        `${JSON.stringify({ type: "message", id: `entry-${index}`, message: { role: "user", content: `café ☕ ${index}` } })}\n`,
    ).join(""),
  );
  expect(body.length).toBeGreaterThan(64 * 1024);
  const sourceFile = path.join(root, "source.jsonl");
  const targetFile = path.join(root, "copy.jsonl");
  await writeFile(sourceFile, Buffer.concat([Buffer.from(`${JSON.stringify(header)}\n`), body]));

  await copyPiSessionFileWithCwd({ sourceFile, targetFile, cwd: "/home/user" });

  const copy = await readFile(targetFile);
  const headerEnd = copy.indexOf(0x0a);
  expect(JSON.parse(copy.subarray(0, headerEnd).toString("utf8"))).toEqual({
    ...header,
    cwd: "/home/user",
  });
  expect(copy.subarray(headerEnd + 1).equals(body)).toBe(true);
});

test("a Pi session copy refuses a file without a session header", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-pi-session-copy-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const sourceFile = path.join(root, "source.jsonl");
  await writeFile(sourceFile, `${JSON.stringify({ type: "message", id: "entry-1" })}\n`);

  await expect(
    copyPiSessionFileWithCwd({ sourceFile, targetFile: path.join(root, "copy.jsonl"), cwd: "/" }),
  ).rejects.toThrow(`Pi session file has no session header: ${sourceFile}`);
});

const COPY_BODY = [
  { type: "message", id: "entry-1", message: { role: "user", content: "café ☕" } },
  { type: "message", id: "entry-2", message: { role: "assistant", content: "Dans la cuisine." } },
]
  .map((entry) => `${JSON.stringify(entry)}\n`)
  .join("");

const COPY_HEADER = {
  type: "session",
  version: 3,
  id: "pi-session-1",
  timestamp: "2026-01-01T00:00:00.000Z",
  cwd: "/removed-worktree",
};

async function copySessionContent(content: string): Promise<Buffer> {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-pi-session-copy-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const sourceFile = path.join(root, "source.jsonl");
  const targetFile = path.join(root, "copy.jsonl");
  await writeFile(sourceFile, content);
  await copyPiSessionFileWithCwd({ sourceFile, targetFile, cwd: "/home/user" });
  return readFile(targetFile);
}

test.each([
  ["a header line longer than 64 KiB", "", { ...COPY_HEADER, padding: "x".repeat(70 * 1024) }],
  ["a header with an empty cwd", "", { ...COPY_HEADER, cwd: "" }],
  ["blank lines before the header", "\n\r\n", COPY_HEADER],
])("a Pi session copy accepts %s", async (_headerShape, prefix, header) => {
  const copy = await copySessionContent(`${prefix}${JSON.stringify(header)}\n${COPY_BODY}`);

  const headerEnd = copy.indexOf(0x0a);
  expect(JSON.parse(copy.subarray(0, headerEnd).toString("utf8"))).toEqual({
    ...header,
    cwd: "/home/user",
  });
  expect(copy.subarray(headerEnd + 1).equals(Buffer.from(COPY_BODY))).toBe(true);
});

test("a Pi session copy reports a missing session file", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-pi-session-copy-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const sourceFile = path.join(root, "missing.jsonl");

  await expect(
    copyPiSessionFileWithCwd({ sourceFile, targetFile: path.join(root, "copy.jsonl"), cwd: "/" }),
  ).rejects.toThrow(`Pi session file is missing: ${sourceFile}`);
});

test("cwd filtering does not read unrelated session tails", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-pi-cwd-reads-"));
  try {
    const sessionsDir = path.join(root, "sessions");
    const cwd = path.join(root, "requested");
    await mkdir(sessionsDir);
    const requested = path.join(sessionsDir, "requested.jsonl");
    const unrelated = path.join(sessionsDir, "unrelated.jsonl");
    for (const [file, sessionCwd] of [
      [requested, cwd],
      [unrelated, path.join(root, "other")],
    ]) {
      await writeFile(
        file,
        [
          JSON.stringify({ type: "session", id: path.basename(file), cwd: sessionCwd }),
          JSON.stringify({ type: "custom", data: "x".repeat(65536) }),
          JSON.stringify({
            type: "message",
            timestamp: "2026-06-09T00:00:01Z",
            message: { role: "user", content: "hello" },
          }),
        ].join("\n"),
      );
    }
    await utimes(unrelated, new Date("2026-06-10"), new Date("2026-06-10"));
    await utimes(requested, new Date("2026-06-09"), new Date("2026-06-09"));
    const tailReads: string[] = [];
    const reader = {
      readHead: async (file: string, size: number) =>
        (await readFile(file)).subarray(0, size).toString("utf8"),
      readTail: async (file: string) => {
        tailReads.push(file);
        return (await readFile(file)).subarray(-256 * 1024).toString("utf8");
      },
    };
    const sessions = await listPiImportableSessions({
      sessionDir: sessionsDir,
      cwd,
      limit: 1,
      reader,
    });
    expect(sessions).toEqual([
      expect.objectContaining({
        providerHandleId: requested,
        cwd,
        firstPromptPreview: "hello",
        lastPromptPreview: "hello",
      }),
    ]);
    expect(tailReads).toEqual([requested]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("workspace filtering preserves large-session metadata and malformed-file handling", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-pi-filter-metadata-"));
  try {
    const sessionsDir = path.join(root, "custom-sessions");
    const cwd = path.join(root, "workspace");
    await mkdir(sessionsDir);
    const olderActivity = path.join(sessionsDir, "older.jsonl");
    const latestActivity = path.join(sessionsDir, "latest.jsonl");
    const rows = [
      { type: "session", id: "large", cwd, timestamp: "2026-06-01T00:00:00Z" },
      {
        type: "message",
        timestamp: "2026-06-01T00:00:01Z",
        message: { role: "user", content: "first prompt" },
      },
      { type: "message", message: { role: "assistant", content: "x".repeat(512 * 1024) } },
      { type: "session_info", name: "latest title" },
      { type: "model_change", provider: "test", modelId: "latest" },
      { type: "thinking_level_change", thinkingLevel: "high" },
      {
        type: "message",
        timestamp: "2026-06-09T00:00:00Z",
        message: { role: "user", content: "last prompt" },
      },
    ];
    await writeFile(olderActivity, rows.map((row) => JSON.stringify(row)).join("\n"));
    await writeFile(
      latestActivity,
      [
        { type: "session", id: "latest", cwd },
        {
          type: "message",
          timestamp: "2026-06-10T00:00:00Z",
          message: { role: "user", content: "newer activity" },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n"),
    );
    await writeFile(path.join(sessionsDir, "malformed.jsonl"), "not json\n{}");
    await writeFile(
      path.join(sessionsDir, "missing-header.jsonl"),
      JSON.stringify({ type: "message", message: { role: "user", content: "ignore" } }),
    );
    await utimes(olderActivity, new Date("2026-06-12"), new Date("2026-06-12"));
    await utimes(latestActivity, new Date("2026-06-11"), new Date("2026-06-11"));
    const sessions = await listPiImportableSessions({ sessionDir: sessionsDir, cwd, limit: 2 });
    expect(sessions.map((session) => session.providerHandleId)).toEqual([
      latestActivity,
      olderActivity,
    ]);
    expect(sessions[1]).toEqual({
      providerHandleId: olderActivity,
      cwd,
      title: "latest title",
      firstPromptPreview: "first prompt",
      lastPromptPreview: "last prompt",
      lastActivityAt: new Date("2026-06-09T00:00:00Z"),
    });
    expect(await readPiImportSessionConfig(olderActivity)).toEqual({
      title: "latest title",
      model: "test/latest",
      thinkingOptionId: "high",
    });
    expect(await readPiImportSessionConfig(path.join(root, "missing.jsonl"))).toEqual({});
    expect(await listPiImportableSessions({ sessionDir: path.join(root, "missing"), cwd })).toEqual(
      [],
    );
    expect(
      (await listPiImportableSessions({ sessionDir: sessionsDir, cwd, limit: 1 })).map(
        (session) => session.providerHandleId,
      ),
    ).toEqual([olderActivity]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("workspace filtering accepts a symlink cwd", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-pi-filter-symlink-"));
  try {
    const sessionsDir = path.join(root, "sessions");
    const cwd = path.join(root, "workspace");
    const alias = path.join(root, "workspace-alias");
    await mkdir(cwd);
    await mkdir(sessionsDir);
    await symlink(cwd, alias);
    const file = path.join(sessionsDir, "session.jsonl");
    await writeFile(file, JSON.stringify({ type: "session", id: "symlink", cwd }));
    const sessions = await listPiImportableSessions({ sessionDir: sessionsDir, cwd: alias });
    expect(sessions).toEqual([expect.objectContaining({ providerHandleId: file, cwd })]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["Project plan", null])(
  "Pi lists the prompt after a large system message (name %s)",
  async (name) => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-pi-preamble-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await writeSession(root, [
      { type: "session", id: "large", cwd: root },
      { type: "message", message: { role: "system", content: "x".repeat(198_000) } },
      { type: "message", message: { role: "user", content: "Plan the release" } },
      ...(name ? [{ type: "session_info", name }] : []),
      { type: "message", message: { role: "assistant", content: "y".repeat(512 * 1024) } },
    ]);

    const sessions = await listPiImportableSessions({
      sessionDir: path.join(root, "sessions"),
      cwd: root,
    });
    expect(sessions).toMatchObject([
      { title: name ?? "Plan the release", firstPromptPreview: "Plan the release" },
    ]);
  },
);

test.each(["blank line", "large header"])(
  "direct Pi import reads names beyond a %s",
  async (format) => {
    const root = await mkdtemp(path.join(tmpdir(), "pi-direct-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const header = {
      type: "session",
      id: "direct",
      cwd: root,
      padding: format === "large header" ? "x".repeat(70000) : "",
    };
    const file = path.join(root, "direct.jsonl");
    await writeFile(
      file,
      (format === "blank line" ? "\n" : "") +
        JSON.stringify(header) +
        '\n{"type":"session_info","name":"Saved"}\n',
    );
    expect(await readPiImportSessionConfig(file)).toEqual({ title: "Saved" });
  },
);

test.each([0, 300000])(
  "Pi picker ignores generated names with %i trailing bytes",
  async (padding) => {
    const root = await mkdtemp(path.join(tmpdir(), "pi-picker-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await writeSession(root, [
      { type: "session", id: "generated", cwd: root },
      { type: "message", message: { role: "user", content: "Prompt" } },
      { type: "session_info", name: "Generated", autoTitle: true },
      { type: "custom", data: "x".repeat(padding) },
    ]);
    expect(
      await listPiImportableSessions({ sessionDir: path.join(root, "sessions"), cwd: root }),
    ).toMatchObject([{ title: "Prompt" }]);
  },
);

test("Pi import reports an invalid transcript path instead of silently dropping the name", async () => {
  await expect(readPiImportSessionConfig("invalid\0session.jsonl")).rejects.toMatchObject({
    code: "ERR_INVALID_ARG_VALUE",
  });
});

test("Pi descriptor scanner handles small files, large files with giant toolResults, CRLF, and multi-byte UTF-8", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-pi-descriptor-equiv-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const sessionsDir = path.join(root, "sessions");
  const cwd = path.join(root, "workspace");
  await mkdir(sessionsDir, { recursive: true });

  // 1. Small file (<= 64 KiB) with CRLF and multi-byte UTF-8
  const smallFile = path.join(sessionsDir, "small-crlf-utf8.jsonl");
  const smallRows = [
    { type: "session", version: 3, id: "small-1", timestamp: "2026-06-01T00:00:00.000Z", cwd },
    {
      type: "model_change",
      timestamp: "2026-06-01T00:00:01.000Z",
      provider: "anthropic",
      modelId: "claude-sonnet-4-5",
    },
    {
      type: "thinking_level_change",
      timestamp: "2026-06-01T00:00:02.000Z",
      thinkingLevel: "medium",
    },
    {
      type: "message",
      timestamp: "2026-06-01T00:00:03.000Z",
      message: { role: "user", content: [{ type: "text", text: "こんにちは café 🚀 first" }] },
    },
    {
      type: "message",
      timestamp: "2026-06-01T00:00:04.000Z",
      message: {
        role: "toolResult",
        toolCallId: "tc-1",
        toolName: "bash",
        content: [{ type: "text", text: 'stdout with "user" and "role":"toolResult"' }],
      },
    },
    {
      type: "message",
      timestamp: "2026-06-01T00:00:05.000Z",
      message: { role: "user", content: "日本語の最後のメッセージ ✨" },
    },
    { type: "session_info", timestamp: "2026-06-01T00:00:06.000Z", name: "小さなセッション 🎉" },
  ];
  await writeFile(
    smallFile,
    `${smallRows.map((row) => JSON.stringify(row)).join("\r\n")}\r\n`,
    "utf8",
  );
  await utimes(
    smallFile,
    new Date("2026-06-10T00:00:00.000Z"),
    new Date("2026-06-10T00:00:00.000Z"),
  );

  // 2. Large file (> 256 KiB) with giant toolResult lines in the tail, CRLF, and multi-byte UTF-8
  const largeFile = path.join(sessionsDir, "large-tool-results.jsonl");
  const giantToolOutput = `${'{"role":"toolResult","user":"decoy"} '.repeat(1_000)}${"漢字🚀".repeat(2_000)}`;
  const largeRows: unknown[] = [
    { type: "session", version: 3, id: "large-1", timestamp: "2026-06-02T00:00:00.000Z", cwd },
    {
      type: "thinking_level_change",
      timestamp: "2026-06-02T00:00:01.000Z",
      thinkingLevel: "high",
    },
    {
      type: "message",
      timestamp: "2026-06-02T00:00:02.000Z",
      message: { role: "user", content: "initial large prompt 🌍" },
    },
  ];
  for (let i = 0; i < 6; i += 1) {
    largeRows.push({
      type: "message",
      id: `tr-mid-${i}`,
      timestamp: `2026-06-02T00:01:0${i}.000Z`,
      message: {
        role: "toolResult",
        toolCallId: `tc-mid-${i}`,
        toolName: "read",
        content: [{ type: "text", text: giantToolOutput }],
      },
    });
  }
  largeRows.push(
    {
      type: "message",
      id: "user-last",
      timestamp: "2026-06-02T00:05:00.000Z",
      message: {
        role: "user",
        content: [{ type: "text", text: "final user prompt after tools 🏁" }],
      },
    },
    {
      type: "message",
      id: "assistant-last",
      timestamp: "2026-06-02T00:05:01.000Z",
      message: {
        role: "assistant",
        provider: "google",
        model: "gemini-2.5-pro",
        content: [{ type: "text", text: "done" }],
      },
    },
  );
  // Add giant toolResult rows AFTER the last user message so the tail scanner must skip them
  for (let i = 0; i < 3; i += 1) {
    largeRows.push({
      type: "message",
      id: `tr-tail-${i}`,
      timestamp: `2026-06-02T00:06:0${i}.000Z`,
      message: {
        role: "toolResult",
        toolCallId: `tc-tail-${i}`,
        toolName: "bash",
        content: [{ type: "text", text: giantToolOutput }],
      },
    });
  }
  await writeFile(
    largeFile,
    `${largeRows.map((row) => JSON.stringify(row)).join("\r\n")}\r\n`,
    "utf8",
  );
  await utimes(
    largeFile,
    new Date("2026-06-11T00:00:00.000Z"),
    new Date("2026-06-11T00:00:00.000Z"),
  );

  // Compare default single-FD buffered path against custom-reader path
  const customReader = {
    readHead: async (file: string, size: number) =>
      (await readFile(file)).subarray(0, size).toString("utf8"),
    readTail: async (file: string) => (await readFile(file)).subarray(-256 * 1024).toString("utf8"),
  };

  const [fastSessions, readerSessions] = await Promise.all([
    listPiImportableSessions({ sessionDir: sessionsDir, cwd, limit: 10 }),
    listPiImportableSessions({ sessionDir: sessionsDir, cwd, limit: 10, reader: customReader }),
  ]);
  expect(fastSessions).toEqual(readerSessions);
  expect(fastSessions).toEqual([
    {
      providerHandleId: largeFile,
      cwd,
      title: "initial large prompt 🌍",
      firstPromptPreview: "initial large prompt 🌍",
      lastPromptPreview: "final user prompt after tools 🏁",
      lastActivityAt: new Date("2026-06-02T00:06:02.000Z"),
    },
    {
      providerHandleId: smallFile,
      cwd,
      title: "小さなセッション 🎉",
      firstPromptPreview: "こんにちは café 🚀 first",
      lastPromptPreview: "日本語の最後のメッセージ ✨",
      lastActivityAt: new Date("2026-06-01T00:00:05.000Z"),
    },
  ]);

  expect(await readPiImportSessionConfig(smallFile)).toEqual({
    title: "小さなセッション 🎉",
    model: "anthropic/claude-sonnet-4-5",
    thinkingOptionId: "medium",
  });
  expect(await readPiImportSessionConfig(largeFile)).toEqual({
    model: "google/gemini-2.5-pro",
    thinkingOptionId: "high",
  });
});

test("Pi descriptor scanner scratch buffer pool does not alias under concurrent calls", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-pi-descriptor-concurrent-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const sessionsDir = path.join(root, "sessions");
  const cwd = path.join(root, "workspace");
  await mkdir(sessionsDir, { recursive: true });

  const fileCount = 24;
  const files = await Promise.all(
    Array.from({ length: fileCount }, async (_, index) => {
      const filePath = path.join(sessionsDir, `session-${index}.jsonl`);
      const isLarge = index % 2 === 0;
      const rows: unknown[] = [
        {
          type: "session",
          version: 3,
          id: `sess-${index}`,
          timestamp: "2026-06-01T00:00:00.000Z",
          cwd,
        },
        {
          type: "model_change",
          provider: `prov-${index}`,
          modelId: `model-${index}`,
        },
        {
          type: "thinking_level_change",
          thinkingLevel: `level-${index}`,
        },
        {
          type: "message",
          timestamp: "2026-06-01T00:00:01.000Z",
          message: { role: "user", content: `prompt-${index}` },
        },
      ];
      if (isLarge) {
        rows.push({
          type: "message",
          timestamp: "2026-06-01T00:00:02.000Z",
          message: {
            role: "toolResult",
            content: [{ type: "text", text: `${index}`.repeat(300_000) }],
          },
        });
      }
      await writeFile(filePath, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`, "utf8");
      return filePath;
    }),
  );

  const configs = await Promise.all(files.map((file) => readPiImportSessionConfig(file)));
  for (let i = 0; i < fileCount; i += 1) {
    expect(configs[i]).toEqual({
      model: `prov-${i}/model-${i}`,
      thinkingOptionId: `level-${i}`,
    });
  }
});

test("Pi import decodes an escaped session_info type without a timestamp", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-pi-title-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const file = await writeSession(root, [
    { type: "session", version: 3, id: "escaped", cwd: root, timestamp: "2026-06-09T00:00:00Z" },
  ]);
  await appendFile(file, String.raw`{"type":"session_\u0069nfo","name":"Saved title"}` + "\n");

  const [session] = await listPiImportableSessions({ sessionDir: path.join(root, "sessions") });
  expect(session?.title).toBe("Saved title");
  expect(await readPiImportSessionConfig(file)).toEqual({ title: "Saved title" });
});
