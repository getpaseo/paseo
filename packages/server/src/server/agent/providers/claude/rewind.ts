import { createReadStream } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Query, SessionStore, SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";

export interface ClaudeRewindSdk {
  forkSession(
    sessionId: string,
    options: { upToMessageId: string; transcriptPath: string },
  ): Promise<{ sessionId: string }>;
}

// On its own, the SDK looks for the session under the daemon's CLAUDE_CONFIG_DIR, while a
// provider can point Claude Code at another one. Forking through a store rooted at the
// transcript's folder reads the session where Claude Code wrote it and writes the fork beside it.
export const realClaudeRewindSdk: ClaudeRewindSdk = {
  forkSession: async (sessionId, options) => {
    const { forkSession } = await import("@anthropic-ai/claude-agent-sdk");
    return forkSession(sessionId, {
      upToMessageId: options.upToMessageId,
      sessionStore: projectFolderSessionStore(path.dirname(options.transcriptPath)),
    });
  },
};

function projectFolderSessionStore(projectFolder: string): SessionStore {
  const transcriptPath = (sessionId: string) => path.join(projectFolder, `${sessionId}.jsonl`);
  return {
    async load({ sessionId }) {
      let text: string;
      try {
        text = await readFile(transcriptPath(sessionId), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
      return parseTranscriptEntries(text);
    },
    async append({ sessionId }, entries) {
      const lines = entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
      await appendFile(transcriptPath(sessionId), lines, "utf8");
    },
  };
}

function parseTranscriptEntries(text: string): SessionStoreEntry[] {
  const entries: SessionStoreEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Skip a line that is not JSON, as the SDK's own transcript reader does.
      continue;
    }
    if (isSessionStoreEntry(parsed)) entries.push(parsed);
  }
  return entries;
}

function isSessionStoreEntry(value: unknown): value is SessionStoreEntry {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

/**
 * The entry a message steered into a running turn follows. Claude Code gives such a message no
 * entry of its own: it records a queued_command attachment, under the uuid Paseo minted for the
 * message, hung off the entry it was read after. Forking at that entry drops the message and
 * everything after it. Null when the transcript holds no such attachment.
 */
export async function findSteeredMessageParent(
  transcriptPath: string,
  messageId: string,
): Promise<string | null> {
  const input = createReadStream(transcriptPath, { encoding: "utf8" });
  const lines = createInterface({
    input,
    crlfDelay: Infinity,
  });
  try {
    for await (const line of lines) {
      if (!line.includes(messageId) || !line.includes('"queued_command"')) continue;
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      const record = entry as {
        type?: unknown;
        parentUuid?: unknown;
        attachment?: { type?: unknown; source_uuid?: unknown };
      };
      if (
        record.type === "attachment" &&
        record.attachment?.type === "queued_command" &&
        record.attachment.source_uuid === messageId &&
        typeof record.parentUuid === "string"
      ) {
        return record.parentUuid;
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  } finally {
    lines.close();
    input.destroy();
  }
  return null;
}

/**
 * A message Claude Code copied when it forked a session. The copy keeps its place in the
 * conversation under a fresh uuid, and `forkedFrom` names the session it was copied from and the
 * uuid it had there. Paseo's timeline keeps the uuid the message was sent under, so a rewind
 * target taken from the timeline is an ancestor uuid of the copy in the current fork.
 */
export interface ClaudeForkedTranscriptEntry {
  uuid: string;
  forkedFrom: {
    sessionId: string;
    messageUuid: string;
  };
}

async function forEachTranscriptLine(
  transcriptPath: string,
  visit: (line: string) => boolean | void,
): Promise<void> {
  const input = createReadStream(transcriptPath, { encoding: "utf8" });
  const lines = createInterface({
    input,
    crlfDelay: Infinity,
  });
  try {
    for await (const line of lines) {
      if (visit(line) === false) break;
    }
  } catch (error) {
    // A session forked from a session whose transcript is gone (or was never written here) has no
    // further ancestry to read.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  } finally {
    lines.close();
    input.destroy();
  }
}

function toRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readForkedTranscriptEntry(value: unknown): ClaudeForkedTranscriptEntry | null {
  const record = toRecord(value);
  if (!record || record.isSidechain === true) return null;
  const uuid = record.uuid;
  if (typeof uuid !== "string" || uuid.length === 0) return null;
  const forkedFrom = toRecord(record.forkedFrom);
  if (!forkedFrom) return null;
  const sessionId = forkedFrom.sessionId;
  const messageUuid = forkedFrom.messageUuid;
  if (typeof sessionId !== "string" || sessionId.length === 0) return null;
  if (typeof messageUuid !== "string" || messageUuid.length === 0) return null;
  return { uuid, forkedFrom: { sessionId, messageUuid } };
}

/** The entries of one transcript that Claude Code wrote as copies of a forked session's messages. */
export async function readClaudeForkedTranscriptEntries(
  transcriptPath: string,
): Promise<ClaudeForkedTranscriptEntry[]> {
  const entries: ClaudeForkedTranscriptEntry[] = [];
  await forEachTranscriptLine(transcriptPath, (line) => {
    if (!line.includes('"forkedFrom"')) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    const entry = readForkedTranscriptEntry(parsed);
    if (entry) entries.push(entry);
  });
  return entries;
}

/** Whether the transcript holds an entry under the uuid (a transcript that is gone holds none). */
export async function transcriptContainsEntryUuid(
  transcriptPath: string,
  messageId: string,
): Promise<boolean> {
  if (messageId.length === 0) return false;
  let found = false;
  await forEachTranscriptLine(transcriptPath, (line) => {
    if (!line.includes(messageId) || !line.includes('"uuid"')) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (toRecord(parsed)?.uuid !== messageId) return;
    found = true;
    return false;
  });
  return found;
}

/** The transcript of a session in the same project folder, or null when the id cannot be a file. */
function siblingTranscriptPath(transcriptPath: string, sessionId: string): string | null {
  if (!/^[A-Za-z0-9._-]+$/.test(sessionId) || sessionId === "." || sessionId === "..") return null;
  return path.join(path.dirname(transcriptPath), `${sessionId}.jsonl`);
}

/**
 * The uuid `messageId` has in this transcript, following `forkedFrom.messageUuid` back through
 * the forked sessions whose transcripts are still beside it. A session imported from a fork whose
 * parent Paseo never wrote has no parent transcript here, so its own uuids stand unchanged.
 * Returns `messageId` when the transcript already holds that uuid or no copy of it is found.
 */
export async function resolveClaudeForkMessageId(
  transcriptPath: string,
  messageId: string,
): Promise<string> {
  if (messageId.length === 0) return messageId;
  return resolveForkMessageId(transcriptPath, messageId, new Set());
}

async function resolveForkMessageId(
  transcriptPath: string,
  messageId: string,
  visited: Set<string>,
): Promise<string> {
  if (visited.has(transcriptPath)) return messageId;
  visited.add(transcriptPath);
  if (await transcriptContainsEntryUuid(transcriptPath, messageId)) return messageId;
  const entries = await readClaudeForkedTranscriptEntries(transcriptPath);
  const direct = entries.find((entry) => entry.forkedFrom.messageUuid === messageId);
  if (direct) return direct.uuid;
  for (const parentSessionId of new Set(entries.map((entry) => entry.forkedFrom.sessionId))) {
    const parentPath = siblingTranscriptPath(transcriptPath, parentSessionId);
    if (!parentPath) continue;
    const parentMessageId = await resolveForkMessageId(parentPath, messageId, new Set(visited));
    if (parentMessageId === messageId) continue;
    const copied = entries.find(
      (entry) =>
        entry.forkedFrom.sessionId === parentSessionId &&
        entry.forkedFrom.messageUuid === parentMessageId,
    );
    if (copied) return copied.uuid;
  }
  return messageId;
}

/**
 * The uuid Paseo's timeline knows a prompt by, for a prompt a fork copied under a new uuid: the
 * oldest ancestor uuid reachable while each ancestor transcript is still beside this one, limited
 * to the uuids `timelineMessageIds` lists for the agent's prompts. A session imported from a fork
 * records the fork's own uuids in its timeline, so the ancestor it was copied from is not one of
 * them even while its transcript is still beside it. The timeline records what was sent or
 * imported, so a cut that keeps a prompt names it by that uuid.
 * Returns `messageId` when the entry is not a fork copy or its ancestor transcript is not here.
 */
export async function resolveClaudeForkSourceMessageId(
  transcriptPath: string,
  messageId: string,
  timelineMessageIds?: readonly string[],
): Promise<string> {
  if (messageId.length === 0) return messageId;
  const chain = await resolveSourceMessageIdChain(transcriptPath, messageId, new Set());
  if (timelineMessageIds && timelineMessageIds.length > 0) {
    const known = new Set(timelineMessageIds);
    for (let index = chain.length - 1; index >= 0; index -= 1) {
      const candidate = chain[index];
      if (candidate !== undefined && known.has(candidate)) return candidate;
    }
  }
  return chain.at(-1) ?? messageId;
}

/** Every uuid a copied entry is known by, this transcript first and readable ancestors after. */
async function resolveSourceMessageIdChain(
  transcriptPath: string,
  messageId: string,
  visited: Set<string>,
): Promise<string[]> {
  if (visited.has(transcriptPath)) return [messageId];
  visited.add(transcriptPath);
  const copied = (await readClaudeForkedTranscriptEntries(transcriptPath)).find(
    (entry) => entry.uuid === messageId,
  );
  if (!copied) return [messageId];
  const parentPath = siblingTranscriptPath(transcriptPath, copied.forkedFrom.sessionId);
  if (!parentPath) return [messageId];
  if (!(await transcriptContainsEntryUuid(parentPath, copied.forkedFrom.messageUuid))) {
    return [messageId];
  }
  return [
    messageId,
    ...(await resolveSourceMessageIdChain(parentPath, copied.forkedFrom.messageUuid, visited)),
  ];
}

export async function revertClaudeConversation(input: {
  sdk: ClaudeRewindSdk;
  sessionId: string | null;
  transcriptPath: string | null;
  messageId: string;
  resolveMessageId?: (messageId: string) => string | Promise<string>;
  setSessionId: (sessionId: string) => void | Promise<void>;
}): Promise<void> {
  if (!input.sessionId || !input.transcriptPath) {
    throw new Error("Claude session is not ready for rewind");
  }
  const messageId = (await input.resolveMessageId?.(input.messageId)) ?? input.messageId;
  const fork = await input.sdk.forkSession(input.sessionId, {
    upToMessageId: messageId,
    transcriptPath: input.transcriptPath,
  });
  await input.setSessionId(fork.sessionId);
}

export async function revertClaudeFiles(input: {
  query: Query;
  messageId: string;
  resolveMessageId?: (messageId: string) => string | Promise<string>;
}): Promise<void> {
  const messageId = (await input.resolveMessageId?.(input.messageId)) ?? input.messageId;
  const result = await input.query.rewindFiles(messageId, { dryRun: false });
  if (!result.canRewind) {
    throw new Error(result.error ?? `No file checkpoint found for message ${messageId}`);
  }
}

export async function revertClaudeConversationAndFiles(input: {
  sdk: ClaudeRewindSdk;
  query: Query;
  sessionId: string | null;
  transcriptPath: string | null;
  messageId: string;
  resolveMessageId?: (messageId: string) => string | Promise<string>;
  setSessionId: (sessionId: string) => void | Promise<void>;
}): Promise<void> {
  await revertClaudeFiles({
    query: input.query,
    messageId: input.messageId,
    resolveMessageId: input.resolveMessageId,
  });
  await revertClaudeConversation(input);
}
