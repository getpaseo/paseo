import { constants as bufferConstants } from "node:buffer";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

const execFileAsync = promisify(execFile);

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { ClaudeAgentClient } from "./agent.js";
import { claudeProjectDirSync } from "./project-dir.js";

const SESSION_CWD = "/tmp/paseo-claude-renamed-import";

interface ClaudeTranscriptRecord {
  [key: string]: unknown;
}

let configDir: string;
let previousConfigDir: string | undefined;

interface UserRecordInput {
  sessionId: string;
  content: string;
}

interface WriteSessionInput {
  sessionId: string;
  records: ClaudeTranscriptRecord[];
}

function userRecord({ sessionId, content }: UserRecordInput): ClaudeTranscriptRecord {
  return {
    isSidechain: false,
    type: "user",
    message: { role: "user", content },
    cwd: SESSION_CWD,
    sessionId,
  };
}

async function writeSession({ sessionId, records }: WriteSessionInput): Promise<void> {
  const projectDir = claudeProjectDirSync(SESSION_CWD, { configDir });
  await fs.mkdir(projectDir, { recursive: true });
  await fs.writeFile(
    path.join(projectDir, `${sessionId}.jsonl`),
    `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
  );
}

// Importing replays the transcript from disk, so this drives the real resume
// path without starting Claude Code.
async function importSession(sessionId: string) {
  const client = new ClaudeAgentClient({
    logger: createTestLogger(),
    resolveBinary: async () => "/test/claude/bin",
  });
  return client.importSession(
    { providerHandleId: sessionId, cwd: SESSION_CWD },
    {
      config: { provider: "claude", cwd: SESSION_CWD },
      storedConfig: { provider: "claude", cwd: SESSION_CWD },
    },
  );
}

beforeEach(async () => {
  configDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-renamed-"));
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
});

afterEach(async () => {
  if (previousConfigDir === undefined) {
    delete process.env.CLAUDE_CONFIG_DIR;
  } else {
    process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
  }
  await fs.rm(configDir, { recursive: true, force: true });
});

describe("importing a renamed Claude session", () => {
  test.each(["provider", "launch"])(
    "reads the rename from the %s config directory used for history",
    async (source) => {
      const sessionId = "provider-directory-rename";
      const providerConfigDir = path.join(configDir, "provider");
      const projectDir = claudeProjectDirSync(SESSION_CWD, { configDir: providerConfigDir });
      await fs.mkdir(projectDir, { recursive: true });
      await fs.writeFile(
        path.join(projectDir, `${sessionId}.jsonl`),
        [
          userRecord({ sessionId, content: "Review this project" }),
          { type: "custom-title", customTitle: "My research session", sessionId },
        ]
          .map((record) => JSON.stringify(record))
          .join("\n") + "\n",
      );
      const client = new ClaudeAgentClient({
        logger: createTestLogger(),
        runtimeSettings:
          source === "provider" ? { env: { CLAUDE_CONFIG_DIR: providerConfigDir } } : undefined,
        resolveBinary: async () => "/test/claude/bin",
      });
      const imported = await client.importSession(
        { providerHandleId: sessionId, cwd: SESSION_CWD },
        {
          config: { provider: "claude", cwd: SESSION_CWD },
          storedConfig: { provider: "claude", cwd: SESSION_CWD },
          launchContext:
            source === "launch" ? { env: { CLAUDE_CONFIG_DIR: providerConfigDir } } : undefined,
        },
      );
      expect(imported.timeline.map((entry) => entry.item)).toContainEqual(
        expect.objectContaining({ type: "user_message", text: "Review this project" }),
      );
      expect(imported.config.title).toBe("My research session");
    },
  );

  test("names the imported agent after a /rename", async () => {
    const sessionId = "renamed-session";
    await writeSession({
      sessionId,
      records: [
        userRecord({ sessionId, content: "Review this project" }),
        { type: "custom-title", customTitle: "My research session", sessionId },
      ],
    });

    const imported = await importSession(sessionId);

    expect(imported.config.title).toBe("My research session");
  });

  test("uses the last rename when the session was renamed more than once", async () => {
    const sessionId = "renamed-twice";
    await writeSession({
      sessionId,
      records: [
        userRecord({ sessionId, content: "Move invoices to the new schema" }),
        { type: "custom-title", customTitle: "invoices", sessionId },
        { type: "custom-title", customTitle: "billing rework", sessionId },
      ],
    });

    const imported = await importSession(sessionId);

    expect(imported.config.title).toBe("billing rework");
  });

  test("preserves a rename when the first prompt was /model", async () => {
    const sessionId = "model-first";
    await writeSession({
      sessionId,
      records: [
        userRecord({ sessionId, content: "/model" }),
        { type: "custom-title", customTitle: "My research session", sessionId },
      ],
    });

    const imported = await importSession(sessionId);

    expect(imported.config.title).toBe("My research session");
  });

  test("keeps the rename when a later record carries no usable name", async () => {
    const sessionId = "malformed-later-record";
    await writeSession({
      sessionId,
      records: [
        userRecord({ sessionId, content: "Review this project" }),
        { type: "custom-title", customTitle: "My research session", sessionId },
        { type: "custom-title", sessionId },
      ],
    });

    const imported = await importSession(sessionId);

    expect(imported.config.title).toBe("My research session");
  });

  test("ignores a rename recorded on a sidechain transcript", async () => {
    const sessionId = "sidechain-rename";
    await writeSession({
      sessionId,
      records: [
        userRecord({ sessionId, content: "Review this project" }),
        { type: "custom-title", customTitle: "Subagent title", sessionId, isSidechain: true },
      ],
    });

    const imported = await importSession(sessionId);

    expect(imported.config.title).toBeUndefined();
  });

  test("leaves the agent untitled when the session was never renamed", async () => {
    const sessionId = "never-renamed";
    await writeSession({
      sessionId,
      records: [userRecord({ sessionId, content: "Review this project" })],
    });

    const imported = await importSession(sessionId);

    expect(imported.config.title).toBeUndefined();
  });

  test("does not name the imported agent after a generated ai-title", async () => {
    const sessionId = "auto-titled";
    await writeSession({
      sessionId,
      records: [
        userRecord({ sessionId, content: "Add pagination to the invoice list" }),
        { type: "ai-title", aiTitle: "Invoice list pagination", sessionId },
      ],
    });

    const imported = await importSession(sessionId);

    // The Import Session list shows it, but agents are named from their first
    // prompt line.
    expect(imported.config.title).toBeUndefined();
  });

  test("imports a session that has no transcript on disk", async () => {
    const imported = await importSession("no-such-session");

    expect(imported.config.title).toBeUndefined();
  });

  test("surfaces an unreadable transcript instead of importing it as never renamed", async () => {
    const sessionId = "unreadable-transcript";
    // A directory where the transcript belongs fails the read with EISDIR, the
    // deterministic stand-in for a permissions or I/O fault.
    const projectDir = claudeProjectDirSync(SESSION_CWD, { configDir });
    await fs.mkdir(path.join(projectDir, `${sessionId}.jsonl`), { recursive: true });

    await expect(importSession(sessionId)).rejects.toThrow();
  });

  // Reading 512 MB takes about 6 s on Windows CI runners and has passed 30 s on a slow one.
  test("reads the rename from a transcript too large to hold as one string", async () => {
    const sessionId = "oversized-transcript";
    const projectDir = claudeProjectDirSync(SESSION_CWD, { configDir });
    await fs.mkdir(projectDir, { recursive: true });
    const transcript = path.join(projectDir, `${sessionId}.jsonl`);
    // A hole stands in for the long session this used to fail on: the file only
    // has to be longer than a string can be, and the rename sits at its end.
    // On Windows NTFS, mark the file sparse before extending it so appending
    // past the hole does not synchronously zero-fill 512 MiB on disk.
    await fs.writeFile(transcript, "");
    if (process.platform === "win32") {
      await execFileAsync("fsutil", ["sparse", "setflag", transcript]);
    }
    await fs.truncate(transcript, bufferConstants.MAX_STRING_LENGTH + 1);
    await fs.appendFile(
      transcript,
      `\n${[
        userRecord({ sessionId, content: "Trace the slow query" }),
        { type: "custom-title", customTitle: "Slow query hunt", sessionId },
      ]
        .map((record) => JSON.stringify(record))
        .join("\n")}\n`,
    );

    const imported = await importSession(sessionId);

    expect(imported.config.title).toBe("Slow query hunt");
    expect(imported.timeline.map((entry) => entry.item)).toContainEqual(
      expect.objectContaining({ type: "user_message", text: "Trace the slow query" }),
    );
  }, 120_000);

  test("reads the rename from behind more records than one read covers", async () => {
    const sessionId = "late-records-rename";
    await writeSession({
      sessionId,
      records: [
        userRecord({ sessionId, content: "Review this project" }),
        { type: "custom-title", customTitle: "Scrollback review", sessionId },
        // One record longer than a single read, then enough records to leave the
        // rename several reads back from the end of the file.
        userRecord({ sessionId, content: "x".repeat(128 * 1024) }),
        ...Array.from({ length: 64 }, (_, index) =>
          userRecord({ sessionId, content: `${"y".repeat(4 * 1024)} ${index}` }),
        ),
      ],
    });

    const imported = await importSession(sessionId);

    expect(imported.config.title).toBe("Scrollback review");
  });

  test("imports a large record after the last rename without repeatedly copying it", async () => {
    const sessionId = "large-record-after-rename";
    await writeSession({
      sessionId,
      records: [
        { type: "custom-title", customTitle: "Large attachment review", sessionId },
        userRecord({ sessionId, content: "x".repeat(96 * 1024 * 1024) }),
      ],
    });

    const imported = await importSession(sessionId);

    expect(imported.config.title).toBe("Large attachment review");
  });
});
