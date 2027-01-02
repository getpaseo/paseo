import { constants as bufferConstants } from "node:buffer";
import { assignTaskNotificationReplayIds } from "./task-notification-tool-call.js";
import fs, { type FileHandle } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import path from "node:path";
import { normalizeProviderReplayTimestamp } from "../../provider-history-timestamps.js";
import {
  parseClaudeSubagentMeta,
  type ClaudeReplayEntry,
  type ClaudeSubagentMeta,
} from "./subagents/replay-source.js";
import {
  parseClaudeWorkflowRun,
  type ClaudeWorkflowRun,
} from "./subagents/workflow-replay-source.js";

const READ_CHUNK_BYTES = 1024 * 1024;
// Async iteration between reads uses microtasks, including work inside the consumer.
const REPLAY_SLICE_MS = 10;

interface TranscriptEntry extends ClaudeReplayEntry {
  isSidechain?: unknown;
}

interface RecordLocation {
  file: string;
  offset: number;
  length: number;
  timestamp: string | null;
}

/** Chunk in bytes so UTF-8 and multi-chunk records are decoded once, at a line boundary. */
async function* locatedRecords(
  file: string,
  fd: FileHandle,
): AsyncGenerator<{ entry: TranscriptEntry; location: RecordLocation }> {
  const stat = await fd.stat();
  // Opening a directory succeeds on some platforms; it must never look like empty history.
  if (stat.isDirectory()) {
    throw Object.assign(new Error(`EISDIR: illegal operation on a directory, read '${file}'`), {
      code: "EISDIR",
      syscall: "read",
      path: file,
    });
  }
  let remaining = stat.size;
  let offset = 0;
  let pieces: Buffer[] = [];
  let length = 0;
  let oversized = false;
  const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, remaining));
  while (remaining > 0) {
    const { bytesRead: count } = await fd.read(buffer, 0, Math.min(buffer.length, remaining), null);
    if (count === 0) break;
    remaining -= count;
    let sliceStartedAt = performance.now();
    let start = 0;
    let end: number;
    while ((end = buffer.indexOf(10, start)) !== -1 && end < count) {
      if (performance.now() - sliceStartedAt >= REPLAY_SLICE_MS) {
        await setImmediate();
        sliceStartedAt = performance.now();
      }
      length += end - start;
      if (!oversized && length <= bufferConstants.MAX_STRING_LENGTH) {
        pieces.push(buffer.subarray(start, end));
        const entry = parseRecordBuffer({ pieces, length });
        if (entry) {
          yield {
            entry,
            location: {
              file,
              offset,
              length,
              timestamp: normalizeProviderReplayTimestamp(entry.timestamp),
            },
          };
        }
      }
      offset += length + 1;
      pieces = [];
      length = 0;
      oversized = false;
      start = end + 1;
    }
    if (start < count) {
      length += count - start;
      // A single JSONL line longer than V8's max string length can never be parsed; drop its
      // buffered slices immediately while tracking byte length so subsequent line offsets stay exact.
      if (oversized || length > bufferConstants.MAX_STRING_LENGTH) {
        oversized = true;
        pieces = [];
      } else {
        // Only the unfinished line must survive the next read.
        pieces.push(Buffer.from(buffer.subarray(start, count)));
      }
    }
  }
  if (!oversized && length > 0 && length <= bufferConstants.MAX_STRING_LENGTH) {
    const entry = parseRecordBuffer({ pieces, length });
    if (entry) {
      yield {
        entry,
        location: {
          file,
          offset,
          length,
          timestamp: normalizeProviderReplayTimestamp(entry.timestamp),
        },
      };
    }
  }
}

/** Indexed sources parse only their own records using descriptors owned by this replay. */
function indexedRecords(
  locations: readonly RecordLocation[],
  descriptors: ReadonlyMap<string, FileHandle>,
): AsyncIterable<TranscriptEntry> {
  return {
    async *[Symbol.asyncIterator]() {
      yield* assignTaskNotificationReplayIds(readEntries());
    },
  };
  async function* readEntries(): AsyncGenerator<TranscriptEntry> {
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let window: { file: string; offset: number; bytes: Buffer } | undefined;
    let sliceStartedAt = performance.now();
    for (const location of locations) {
      if (
        window?.file !== location.file ||
        location.offset < window.offset ||
        location.offset + location.length > window.offset + window.bytes.length
      ) {
        const fd = descriptors.get(location.file)!;
        const buffer = location.length > chunk.length ? Buffer.allocUnsafe(location.length) : chunk;
        // Read ahead from the next indexed record. The index still owns selection and order,
        // including sparse sidechains and workflow records sorted across files.
        window = {
          file: location.file,
          offset: location.offset,
          bytes: await readRecordWindow(fd, buffer, location),
        };
        sliceStartedAt = performance.now();
      }
      if (performance.now() - sliceStartedAt >= REPLAY_SLICE_MS) {
        await setImmediate();
        sliceStartedAt = performance.now();
      }
      const start = location.offset - window.offset;
      const entry = parseRecord(window.bytes.toString("utf8", start, start + location.length));
      if (entry) yield entry;
    }
  }
}

async function readRecordWindow(
  fd: FileHandle,
  buffer: Buffer,
  location: RecordLocation,
): Promise<Buffer> {
  let read = 0;
  while (read < location.length) {
    const { bytesRead } = await fd.read(buffer, read, buffer.length - read, location.offset + read);
    if (bytesRead === 0)
      throw new Error(`Claude transcript was truncated during replay: ${location.file}`);
    read += bytesRead;
  }
  return buffer.subarray(0, read);
}

function isToolResult(entry: TranscriptEntry): boolean {
  return (
    Array.isArray(entry.message?.content) &&
    entry.message.content.some((block) => block?.type === "tool_result")
  );
}

function parseRecordBuffer(input: {
  pieces: readonly Buffer[];
  length: number;
}): TranscriptEntry | null {
  try {
    const line =
      input.pieces.length === 1
        ? input.pieces[0]!.toString("utf8")
        : Buffer.concat(input.pieces, input.length).toString("utf8");
    return parseRecord(line);
  } catch {
    return null;
  }
}

function parseRecord(line: string): TranscriptEntry | null {
  try {
    const value: unknown = JSON.parse(line);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as TranscriptEntry)
      : null;
  } catch {
    return null;
  }
}

async function readOptionalFile(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, "utf8");
  } catch {
    return null;
  }
}

/** Discover sources without retaining transcript contents. Unrelated sidechains stay excluded
 * by the replay ownership resolver; workflow children retain their separate run ownership. */
export interface ClaudeReplayHistory {
  parentEntries: AsyncIterable<TranscriptEntry>;
  subagents: {
    agentId: string;
    meta: ClaudeSubagentMeta | null;
    entries: AsyncIterable<TranscriptEntry>;
  }[];
  workflows: ClaudeWorkflowRun[];
  workflowEntriesByRunId: Map<string, AsyncIterable<TranscriptEntry>>;
}

export interface OpenedClaudeReplayHistory extends ClaudeReplayHistory {
  close(): Promise<void>;
}

/** Open descriptors for a streaming replay. Callers must invoke `close()` in a `finally` block. */
export async function openClaudeReplayHistory(
  historyPath: string,
): Promise<OpenedClaudeReplayHistory> {
  const descriptors = new Map<string, FileHandle>();
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await closeReplaySources(descriptors.values());
  };
  try {
    const history = await indexHistory(historyPath, descriptors);
    return { ...history, close };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

/** Own descriptors through every pass so unlink or rename cannot invalidate discovered history.
 * Sources must be consumed before the callback returns. No transcript copies are needed. */
export async function withClaudeReplayHistory<T>(
  historyPath: string,
  consume: (history: ClaudeReplayHistory) => Promise<T>,
): Promise<T> {
  const history = await openClaudeReplayHistory(historyPath);
  try {
    return await consume(history);
  } finally {
    await history.close();
  }
}

async function closeReplaySources(descriptors: Iterable<FileHandle>): Promise<void> {
  const results = await Promise.allSettled([...descriptors].map((fd) => fd.close()));
  const failure = results.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
}

async function indexHistory(
  historyPath: string,
  descriptors: Map<string, FileHandle>,
): Promise<ClaudeReplayHistory> {
  const sessionDirectory = path.join(
    path.dirname(historyPath),
    path.basename(historyPath, ".jsonl"),
  );
  const sidechainDirectory = path.join(sessionDirectory, "subagents");
  const sidechainFiles = [historyPath];
  const workflowFiles = new Map<string, string[]>();
  const metaByAgentId = new Map<string, ClaudeSubagentMeta>();
  const directories = [sidechainDirectory];
  while (directories.length) {
    const directory = directories.pop()!;
    for (const entry of await optionalDirectory(directory)) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        directories.push(file);
        continue;
      }
      if (!entry.isFile()) continue;
      if (entry.name.endsWith(".jsonl")) {
        const parts = path.relative(sidechainDirectory, file).split(path.sep);
        if (parts[0] === "workflows" && parts.length >= 3) {
          const runId = parts[1]!;
          const files = workflowFiles.get(runId) ?? [];
          files.push(file);
          workflowFiles.set(runId, files);
        } else sidechainFiles.push(file);
        continue;
      }
      const agentId = /^agent-(.+)\.meta\.json$/.exec(entry.name)?.[1];
      if (!agentId) continue;
      const contents = await readOptionalFile(file);
      const meta = contents === null ? null : parseClaudeSubagentMeta(contents);
      if (meta) metaByAgentId.set(agentId, meta);
    }
  }
  const parentLocations: RecordLocation[] = [];
  const locationsByAgentId = new Map<string, RecordLocation[]>();
  async function scan(
    file: string,
    visit: (entry: TranscriptEntry, location: RecordLocation) => void,
  ): Promise<void> {
    const fd = await fs.open(file, "r");
    descriptors.set(file, fd);
    for await (const { entry, location } of locatedRecords(file, fd)) visit(entry, location);
  }
  for (const file of sidechainFiles) {
    await scan(file, (entry, location) => {
      if (file === historyPath && entry.isSidechain !== true) parentLocations.push(location);
      if (entry.isSidechain !== true || typeof entry.agentId !== "string") return;
      const locations = locationsByAgentId.get(entry.agentId) ?? [];
      locations.push(location);
      locationsByAgentId.set(entry.agentId, locations);
    });
  }
  const workflowEntriesByRunId = new Map<string, AsyncIterable<TranscriptEntry>>();
  for (const [runId, files] of workflowFiles) {
    const locations: RecordLocation[] = [];
    for (const file of files)
      await scan(file, (entry, location) => {
        if (entry.type !== "user" || isToolResult(entry)) locations.push(location);
      });
    locations.sort((a, b) => {
      if (!a.timestamp && !b.timestamp) return 0;
      if (!a.timestamp) return 1;
      if (!b.timestamp) return -1;
      return Date.parse(a.timestamp) - Date.parse(b.timestamp);
    });
    workflowEntriesByRunId.set(runId, indexedRecords(locations, descriptors));
  }
  return {
    parentEntries: indexedRecords(parentLocations, descriptors),
    subagents: [...locationsByAgentId].map(([agentId, locations]) => ({
      agentId,
      meta: metaByAgentId.get(agentId) ?? null,
      entries: indexedRecords(locations, descriptors),
    })),
    workflows: await readWorkflows(sessionDirectory),
    workflowEntriesByRunId,
  };
}

async function readWorkflows(sessionDirectory: string): Promise<ClaudeWorkflowRun[]> {
  const workflows: ClaudeWorkflowRun[] = [];
  const workflowDirectory = path.join(sessionDirectory, "workflows");
  for (const entry of await optionalDirectory(workflowDirectory)) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const contents = await readOptionalFile(path.join(workflowDirectory, entry.name));
    const workflow = contents === null ? null : parseClaudeWorkflowRun(contents);
    if (workflow) workflows.push(workflow);
  }
  return workflows;
}

async function optionalDirectory(directory: string) {
  try {
    return await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
