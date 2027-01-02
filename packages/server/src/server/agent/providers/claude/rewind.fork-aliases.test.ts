import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { createTempDirSync, removeTempDirSync } from "../../../../test-utils/temp-dir.js";
import {
  readClaudeForkedTranscriptEntries,
  resolveClaudeForkMessageId,
  resolveClaudeForkSourceMessageId,
  transcriptContainsEntryUuid,
} from "./rewind.js";

/** What Claude Code writes for a message it copied when forking a session. */
function forkCopy(
  uuid: string,
  sessionId: string,
  messageUuid: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "user",
    uuid,
    parentUuid: null,
    ...extra,
    forkedFrom: { sessionId, messageUuid },
    message: { role: "user", content: [{ type: "text", text: "prompt" }] },
  };
}

function plainEntry(uuid: string): Record<string, unknown> {
  return {
    type: "user",
    uuid,
    parentUuid: null,
    message: { role: "user", content: [{ type: "text", text: "prompt" }] },
  };
}

function writeJsonl(file: string, lines: Array<Record<string, unknown> | string>): void {
  writeFileSync(
    file,
    `${lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n")}\n`,
    "utf8",
  );
}

describe("Claude fork aliases in a transcript", () => {
  let root: string;

  beforeEach(() => {
    root = createTempDirSync("claude-fork-aliases-");
  });

  afterEach(() => {
    removeTempDirSync(root);
  });

  function transcriptPath(sessionId: string): string {
    return path.join(root, `${sessionId}.jsonl`);
  }

  test("reads fork copies and skips sidechains, plain entries and unreadable lines", async () => {
    const file = transcriptPath("forked");
    writeJsonl(file, [
      plainEntry("plain-1"),
      forkCopy("fork-b", "source", "source-b"),
      "{not json",
      forkCopy("sidechain-copy", "source", "source-c", { isSidechain: true }),
      { type: "user", uuid: "no-fork-info", forkedFrom: { sessionId: "source" } },
    ]);

    await expect(readClaudeForkedTranscriptEntries(file)).resolves.toEqual([
      { uuid: "fork-b", forkedFrom: { sessionId: "source", messageUuid: "source-b" } },
    ]);
    // A transcript that is not on disk holds no fork copies.
    await expect(readClaudeForkedTranscriptEntries(transcriptPath("absent"))).resolves.toEqual([]);
    await expect(transcriptContainsEntryUuid(transcriptPath("absent"), "plain-1")).resolves.toBe(
      false,
    );
  });

  test("resolves an earlier uuid to the copy the current fork holds", async () => {
    const file = transcriptPath("forked");
    writeJsonl(file, [
      plainEntry("fork-a"),
      forkCopy("fork-b", "source", "source-b"),
      plainEntry("fork-c"),
    ]);

    await expect(resolveClaudeForkMessageId(file, "source-b")).resolves.toBe("fork-b");
    // A uuid the transcript already holds is left alone, so resolving twice changes nothing.
    await expect(resolveClaudeForkMessageId(file, "fork-b")).resolves.toBe("fork-b");
    await expect(resolveClaudeForkMessageId(file, "fork-c")).resolves.toBe("fork-c");
    await expect(resolveClaudeForkMessageId(file, "unknown")).resolves.toBe("unknown");
    await expect(resolveClaudeForkMessageId(file, "")).resolves.toBe("");
    await expect(resolveClaudeForkMessageId(transcriptPath("absent"), "source-b")).resolves.toBe(
      "source-b",
    );
  });

  test("composes aliases across successive forks", async () => {
    writeJsonl(transcriptPath("session-source"), [plainEntry("source-y")]);
    writeJsonl(transcriptPath("session-second"), [
      forkCopy("second-z", "session-source", "source-y"),
    ]);
    const current = transcriptPath("session-third");
    writeJsonl(current, [forkCopy("third-w", "session-second", "second-z")]);

    await expect(resolveClaudeForkMessageId(current, "source-y")).resolves.toBe("third-w");
    await expect(resolveClaudeForkMessageId(current, "second-z")).resolves.toBe("third-w");
    // The reverse direction names the prompt the way the timeline recorded it.
    await expect(resolveClaudeForkSourceMessageId(current, "third-w")).resolves.toBe("source-y");
    await expect(resolveClaudeForkSourceMessageId(current, "second-z")).resolves.toBe("second-z");
  });

  test("stops reverse resolution at an ancestor the agent's timeline recorded", async () => {
    writeJsonl(transcriptPath("session-source"), [plainEntry("source-y")]);
    writeJsonl(transcriptPath("session-second"), [
      forkCopy("second-z", "session-source", "source-y"),
    ]);
    const current = transcriptPath("session-third");
    writeJsonl(current, [forkCopy("third-w", "session-second", "second-z")]);

    // A session imported from `session-second` recorded `second-z` in its timeline, while
    // `source-y` was never in it even though its transcript is still beside it.
    const resolve = (known: string[]) =>
      resolveClaudeForkSourceMessageId(current, "third-w", known);
    await expect(resolve(["third-w", "second-z"])).resolves.toBe("second-z");
    await expect(resolve(["source-y"])).resolves.toBe("source-y");
    await expect(resolve(["unrelated"])).resolves.toBe("source-y");
  });

  test("keeps a fork copy's own uuid when its ancestor transcript is not beside it", async () => {
    // A session imported from a fork whose parent Paseo never wrote: the timeline's uuids are this
    // transcript's own, so the reverse direction must not walk to an ancestor it cannot read.
    const file = transcriptPath("imported");
    writeJsonl(file, [forkCopy("imported-b", "absent-session", "absent-b")]);

    await expect(resolveClaudeForkSourceMessageId(file, "imported-b")).resolves.toBe("imported-b");
    // The forward direction still finds the copy through the entry's own forkedFrom link.
    await expect(resolveClaudeForkMessageId(file, "absent-b")).resolves.toBe("imported-b");
  });

  test("stops composing when an intermediate ancestor transcript is gone", async () => {
    writeJsonl(transcriptPath("session-source"), [plainEntry("source-y")]);
    const current = transcriptPath("session-second");
    writeJsonl(current, [forkCopy("second-z", "missing-session", "missing-z")]);

    await expect(resolveClaudeForkMessageId(current, "source-y")).resolves.toBe("source-y");
    await expect(resolveClaudeForkSourceMessageId(current, "second-z")).resolves.toBe("second-z");
  });

  test("does not follow a forkedFrom session id that is not a transcript name", async () => {
    const sessionsDir = path.join(root, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const current = path.join(sessionsDir, "current.jsonl");
    writeJsonl(current, [forkCopy("current-b", "../decoy", "decoy-copy")]);
    // A transcript one folder up that a relative session id would reach.
    writeJsonl(path.join(root, "decoy.jsonl"), [forkCopy("decoy-copy", "source", "source-y")]);

    await expect(resolveClaudeForkMessageId(current, "source-y")).resolves.toBe("source-y");
    await expect(resolveClaudeForkSourceMessageId(current, "current-b")).resolves.toBe("current-b");
  });
});
