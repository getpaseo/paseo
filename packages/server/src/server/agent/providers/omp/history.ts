import { open, type FileHandle } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { basename, extname, join } from "node:path";
import type {
  AgentMetric,
  AgentProvider,
  AgentStreamEvent,
  AgentTimelineItem,
  McpToolIdentity,
} from "../../agent-sdk-types.js";
import type { MeasuredStep } from "../turn-metrics.js";
import { ompReplayedTurns } from "./metrics.js";
import { normalizeProviderReplayTimestamp } from "../../provider-history-timestamps.js";
import { OmpHistoryMapper, type OmpCapturedUserMessageEntry } from "./message-history.js";
import type { OmpAgentMessage } from "./rpc-types.js";
import type { OmpRuntimeSession } from "./runtime.js";
import { OMP_HISTORY_MAPPER_HOOKS } from "./history-hooks.js";
import { formatOmpSubagentTitle } from "./subagent-title.js";
import { isOmpTodoPhaseArray, mapOmpTodoPhases } from "./todo-mapper.js";

interface OmpSessionEntry {
  type?: string;
  id?: string;
  parentId?: string | null;
  timestamp?: string | number;
  message?: Record<string, unknown>;
  [key: string]: unknown;
}

type OmpReplayEntry =
  | { entry: OmpSessionEntry; message: OmpAgentMessage }
  | { entry: OmpSessionEntry; item: AgentTimelineItem };

export async function readOmpHistoryTodoState(
  sessionFile: string,
): Promise<AgentTimelineItem | null> {
  const entries = await readActiveOmpEntryChain(sessionFile).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  });
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const message = entries[index]?.message;
    if (message?.role !== "toolResult" || message.toolName !== "todo") continue;
    const details = message.details;
    if (!details || typeof details !== "object") return null;
    const phases = Reflect.get(details, "phases");
    return isOmpTodoPhaseArray(phases) ? mapOmpTodoPhases(phases) : null;
  }
  return null;
}

function extractOmpSubagentModel(entries: readonly OmpSessionEntry[]): string | null {
  let resolvedModel: string | null = null;
  for (const entry of entries) {
    let candidate: string | null = null;
    if (entry.type === "model_change") {
      candidate = buildOmpModelId(entry.provider, entry.modelId);
    } else if (entry.type === "message" && entry.message?.role === "assistant") {
      candidate = buildOmpModelId(
        entry.message.provider,
        entry.message.responseModel ?? entry.message.model,
      );
    }
    resolvedModel = candidate ?? resolvedModel;
  }
  return resolvedModel;
}

function buildOmpModelId(provider: unknown, model: unknown): string | null {
  if (typeof provider !== "string" || typeof model !== "string") return null;
  const normalizedProvider = provider.trim();
  const normalizedModel = model.trim();
  return normalizedProvider && normalizedModel ? `${normalizedProvider}/${normalizedModel}` : null;
}

/** What a replay learned that the live session reports from later. */
export interface OmpHistoryReplay {
  lastReply: MeasuredStep | null;
  lastTimelineTimestamp: string | null;
}

interface OmpHistoryStreamInput {
  sessionFile?: string;
  runtimeSession?: OmpRuntimeSession;
  provider: AgentProvider;
  bridgedTools?: ReadonlyMap<string, McpToolIdentity>;
  visitedSessionFiles?: Set<string>;
  blobDirectory?: string;
}

export async function* streamOmpHistory(
  input: OmpHistoryStreamInput,
): AsyncGenerator<AgentStreamEvent, OmpHistoryReplay> {
  const replay: OmpHistoryReplay = { lastReply: null, lastTimelineTimestamp: null };
  if (!input.sessionFile) {
    return replay;
  }
  const visitedSessionFiles = input.visitedSessionFiles ?? new Set<string>();
  if (visitedSessionFiles.has(input.sessionFile)) {
    return replay;
  }
  visitedSessionFiles.add(input.sessionFile);
  let entries: OmpSessionEntry[];
  try {
    entries = await readActiveOmpEntryChain(
      input.sessionFile,
      input.runtimeSession?.activeBranchEntryId,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return replay;
    }
    throw error;
  }
  const messages: OmpAgentMessage[] = [];
  const replayEntries: OmpReplayEntry[] = [];
  const userEntries: OmpCapturedUserMessageEntry[] = [];
  let prepared = 0;
  for (const entry of entries) {
    if (++prepared % 32 === 0) await setImmediate();
    if (entry.type === "compaction") {
      replayEntries.push({ entry, item: mapCompactionEntry(entry) });
      continue;
    }
    const mapped = mapEntryMessage(entry);
    if (!mapped) continue;
    messages.push(mapped);
    replayEntries.push({ entry, message: mapped });
    if (mapped.role === "user" && entry.id) {
      userEntries.push({ id: entry.id, text: textOf(mapped.content) });
    }
  }
  const mapper = new OmpHistoryMapper(
    input.provider,
    userEntries,
    OMP_HISTORY_MAPPER_HOOKS,
    input.bridgedTools,
    input.blobDirectory,
  );
  const turns = ompReplayedTurns();
  const turnCompleted = (metrics: AgentMetric[]): AgentStreamEvent[] =>
    metrics.length ? [{ type: "turn_completed", provider: input.provider, metrics }] : [];
  let replayed = 0;
  for (const replayEntry of replayEntries) {
    if (++replayed % 32 === 0) await setImmediate();
    const timestamp = normalizeProviderReplayTimestamp(replayEntry.entry.timestamp);
    const events: AgentStreamEvent[] =
      "item" in replayEntry
        ? [{ type: "timeline", provider: input.provider, item: replayEntry.item }]
        : [
            ...turnCompleted(turns.observe(replayEntry.message)),
            ...(await mapper.mapMessages([replayEntry.message])),
          ];
    for (const event of events) {
      if (timestamp && event.type === "timeline") {
        replay.lastTimelineTimestamp = timestamp;
        yield { ...event, timestamp };
      } else {
        yield event;
      }
    }
  }
  yield* turnCompleted(turns.end());
  replay.lastReply = turns.lastReply;
  for (const transcript of readSubagentTranscripts(messages, input.sessionFile)) {
    yield* replaySubagentTranscript(
      transcript,
      input.provider,
      visitedSessionFiles,
      input.blobDirectory,
    );
  }
  return replay;
}

/**
 * Replays the session, then the current todo snapshot. The snapshot has no session entry of
 * its own, so it takes the last replayed timestamp: unstamped, the daemon records it at
 * hydration time, and the last turn's footer then reads "now" and a duration spanning every
 * day since the turn really ended.
 */
export async function* streamOmpHistoryWithTodos(
  input: OmpHistoryStreamInput & {
    readTodos: () => Promise<readonly AgentTimelineItem[]> | readonly AgentTimelineItem[];
  },
): AsyncGenerator<AgentStreamEvent, OmpHistoryReplay> {
  const replay = yield* streamOmpHistory(input);
  for (const item of await input.readTodos()) {
    yield {
      type: "timeline",
      provider: input.provider,
      item,
      ...(replay.lastTimelineTimestamp ? { timestamp: replay.lastTimelineTimestamp } : {}),
    };
  }
  return replay;
}

async function* replaySubagentTranscript(
  transcript: OmpSubagentTranscript,
  provider: AgentProvider,
  visitedSessionFiles: Set<string>,
  blobDirectory?: string,
): AsyncGenerator<AgentStreamEvent> {
  const childEntries = await readActiveOmpEntryChain(transcript.sessionFile).catch(
    (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    },
  );
  const resolvedModel = extractOmpSubagentModel(childEntries);
  const firstTimestamp = normalizeProviderReplayTimestamp(childEntries[0]?.timestamp);
  yield subagentUpsert(transcript, provider, "running", firstTimestamp, resolvedModel);
  for await (const event of streamOmpHistory({
    sessionFile: transcript.sessionFile,
    provider,
    visitedSessionFiles,
    blobDirectory,
  })) {
    if (event.type === "timeline") {
      yield {
        type: "provider_subagent",
        provider,
        event: {
          type: "timeline",
          id: transcript.id,
          item: event.item,
          ...(event.timestamp ? { timestamp: event.timestamp } : {}),
        },
      };
    } else if (event.type === "provider_subagent") {
      yield event;
    }
  }
  const lastTimestamp = normalizeProviderReplayTimestamp(childEntries.at(-1)?.timestamp);
  yield subagentUpsert(transcript, provider, transcript.status, lastTimestamp, resolvedModel);
}

function subagentUpsert(
  transcript: OmpSubagentTranscript,
  provider: AgentProvider,
  status: OmpSubagentTranscript["status"] | "running",
  timestamp: string | null,
  resolvedModel: string | null,
): AgentStreamEvent {
  return {
    type: "provider_subagent",
    provider,
    event: {
      type: "upsert",
      id: transcript.id,
      title: formatOmpSubagentTitle(transcript.title, resolvedModel),
      status,
      toolCallId: transcript.toolCallId,
      ...(timestamp ? { timestamp } : {}),
    },
  };
}

interface OmpSubagentTranscript {
  id: string;
  title: string;
  toolCallId: string;
  sessionFile: string;
  status: "completed" | "failed" | "canceled";
}

function readSubagentTranscripts(
  messages: readonly OmpAgentMessage[],
  parentSessionFile: string,
): OmpSubagentTranscript[] {
  const taskCalls = collectTaskCalls(messages);
  const transcripts: OmpSubagentTranscript[] = [];
  for (const message of messages) {
    if (message.role !== "toolResult" || message.toolName !== "task") continue;
    const call = taskCalls.get(message.toolCallId);
    if (!call) continue;
    const results = readTaskResults(message);
    for (const result of results) {
      transcripts.push({
        id: result.id,
        title: result.agent ?? call.title,
        toolCallId: message.toolCallId,
        sessionFile: join(stripExtension(parentSessionFile), `${basename(result.id)}.jsonl`),
        status: taskResultStatus(result, message.isError === true),
      });
    }
    if (results.length > 0) continue;
    const legacy = readLegacyTranscript(message, call.title);
    if (legacy) transcripts.push(legacy);
  }
  return transcripts;
}

function collectTaskCalls(messages: readonly OmpAgentMessage[]): Map<string, { title: string }> {
  const taskCalls = new Map<string, { title: string }>();
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type !== "toolCall" || block.name !== "task" || typeof block.id !== "string") {
        continue;
      }
      const args = block.arguments;
      const title =
        args && typeof args === "object" && typeof Reflect.get(args, "agent") === "string"
          ? Reflect.get(args, "agent")
          : "OMP subagent";
      taskCalls.set(block.id, { title });
    }
  }
  return taskCalls;
}

function readLegacyTranscript(
  message: Extract<OmpAgentMessage, { role: "toolResult" }>,
  title: string,
): OmpSubagentTranscript | null {
  const text = taskResultText(message);
  const sessionFile = text.match(/(?:session|transcript)(?: file)?:\s*(?<path>\/\S+\.jsonl)/i)
    ?.groups?.path;
  if (!sessionFile) return null;
  const fileName = basename(sessionFile);
  const extension = extname(fileName);
  return {
    id: extension ? fileName.slice(0, -extension.length) : fileName,
    title,
    toolCallId: message.toolCallId,
    sessionFile,
    status: message.isError ? "failed" : "completed",
  };
}

interface OmpTaskResult {
  id: string;
  agent?: string;
  exitCode?: number;
  error?: unknown;
  aborted?: boolean;
}

function readTaskResults(
  message: Extract<OmpAgentMessage, { role: "toolResult" }>,
): OmpTaskResult[] {
  const details =
    Reflect.get(message, "details") ??
    (message.content && typeof message.content === "object"
      ? Reflect.get(message.content, "details")
      : undefined);
  const results =
    details && typeof details === "object" ? Reflect.get(details, "results") : undefined;
  if (!Array.isArray(results)) return [];
  return results.flatMap((result) => {
    if (!result || typeof result !== "object") return [];
    const id = Reflect.get(result, "id");
    if (typeof id !== "string" || !id) return [];
    const agent = Reflect.get(result, "agent");
    const exitCode = Reflect.get(result, "exitCode");
    return [
      {
        id,
        ...(typeof agent === "string" ? { agent } : {}),
        ...(typeof exitCode === "number" ? { exitCode } : {}),
        error: Reflect.get(result, "error"),
        aborted: Reflect.get(result, "aborted") === true,
      },
    ];
  });
}

function taskResultStatus(
  result: OmpTaskResult,
  messageIsError: boolean,
): "completed" | "failed" | "canceled" {
  if (messageIsError || result.error || (result.exitCode !== undefined && result.exitCode !== 0)) {
    return "failed";
  }
  return result.aborted ? "canceled" : "completed";
}

function taskResultText(message: Extract<OmpAgentMessage, { role: "toolResult" }>): string {
  return Array.isArray(message.content)
    ? message.content
        .flatMap((block) =>
          block &&
          typeof block === "object" &&
          Reflect.get(block, "type") === "text" &&
          typeof Reflect.get(block, "text") === "string"
            ? [Reflect.get(block, "text") as string]
            : [],
        )
        .join("\n")
    : "";
}

function stripExtension(filePath: string): string {
  const extension = extname(filePath);
  return extension ? filePath.slice(0, -extension.length) : filePath;
}

const READ_CHUNK_SIZE = 64 * 1024;

interface OmpEntryLocation {
  id: string;
  parentId?: string | null;
  offset: number;
  length: number;
}

interface SelectedOmpEntry {
  location: OmpEntryLocation;
  resultIndex: number;
}

// Yield after each bounded IO chunk, including chunks containing only tiny or invalid records.
// Keep bytes until a complete line so multi-byte UTF-8 characters survive chunk boundaries.
async function* readOmpLines(
  file: FileHandle,
  size: number,
): AsyncGenerator<{
  line: Buffer;
  offset: number;
}> {
  if (size <= 0) return;
  const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_SIZE, size));
  let fragments: Buffer[] = [];
  let fragmentBytes = 0;
  let lineOffset = 0;
  for (let position = 0; position < size; ) {
    const toRead = Math.min(chunk.length, size - position);
    const { bytesRead } = await file.read(chunk, 0, toRead, position);
    if (!bytesRead) break;
    const activeChunk = bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead);
    let start = 0;
    while (start < bytesRead) {
      const newlineIndex = activeChunk.indexOf(10, start);
      if (newlineIndex === -1) break;
      const tailLen = newlineIndex - start;
      let line: Buffer;
      if (fragments.length > 0) {
        if (tailLen > 0) {
          fragments.push(activeChunk.subarray(start, newlineIndex));
          fragmentBytes += tailLen;
        }
        line = fragments.length === 1 ? fragments[0]! : Buffer.concat(fragments, fragmentBytes);
        fragments = [];
        fragmentBytes = 0;
      } else {
        line = activeChunk.subarray(start, newlineIndex);
      }
      yield { line, offset: lineOffset };
      start = newlineIndex + 1;
      lineOffset = position + start;
    }
    if (start < bytesRead) {
      const remaining = bytesRead - start;
      const fragment = Buffer.allocUnsafe(remaining);
      activeChunk.copy(fragment, 0, start, bytesRead);
      fragments.push(fragment);
      fragmentBytes += remaining;
    }
    position += bytesRead;
    await setImmediate();
  }
  if (fragments.length > 0) {
    const line = fragments.length === 1 ? fragments[0]! : Buffer.concat(fragments, fragmentBytes);
    yield { line, offset: lineOffset };
  }
}

async function readExactRange(
  file: FileHandle,
  target: Buffer,
  offset: number,
  length: number,
  sessionFile: string,
): Promise<void> {
  let received = 0;
  while (received < length) {
    const toRead = Math.min(READ_CHUNK_SIZE, length - received);
    const { bytesRead } = await file.read(target, received, toRead, offset + received);
    if (!bytesRead) {
      throw new Error(`OMP transcript changed during replay: ${sessionFile}`);
    }
    received += bytesRead;
    if (received < length) {
      await setImmediate();
    }
  }
}

function parseOmpEntry(line: Buffer): OmpSessionEntry | null {
  try {
    const value: unknown = JSON.parse(line.toString("utf8"));
    return value && typeof value === "object" && typeof Reflect.get(value, "id") === "string"
      ? (value as OmpSessionEntry)
      : null;
  } catch {
    // OMP can leave a partial last record; malformed records have always been ignored.
    return null;
  }
}

async function selectOmpChain(
  locations: readonly OmpEntryLocation[],
  byId: ReadonlyMap<string, OmpEntryLocation>,
  parentIds: ReadonlySet<string>,
  activeEntryId?: string,
): Promise<OmpEntryLocation[]> {
  let current = activeEntryId ? byId.get(activeEntryId) : undefined;
  if (!current) {
    for (let index = locations.length - 1; index >= 0; index--) {
      const location = locations[index]!;
      if (!parentIds.has(location.id)) {
        current = location;
        break;
      }
      if (index % 256 === 0) await setImmediate();
    }
    current ??= locations.at(-1);
  }
  const chain: OmpEntryLocation[] = [];
  const seen = new Set<string>();
  while (current?.id && !seen.has(current.id)) {
    chain.push(current);
    seen.add(current.id);
    current = current.parentId ? byId.get(current.parentId) : undefined;
    if (chain.length % 256 === 0) await setImmediate();
  }
  return chain;
}

async function readSelectedOmpEntries(
  file: FileHandle,
  fileSize: number,
  chain: readonly OmpEntryLocation[],
  sessionFile: string,
): Promise<OmpSessionEntry[]> {
  // Order selected entries by file offset so Pass 2 reads only the active chain in bounded
  // sequential windows, skipping abandoned branches instead of rescanning from byte 0.
  const targets: SelectedOmpEntry[] = Array.from({ length: chain.length });
  let isSorted = true;
  let prevOffset = -1;
  for (let resultIndex = 0; resultIndex < chain.length; resultIndex++) {
    const location = chain[chain.length - 1 - resultIndex]!;
    targets[resultIndex] = { location, resultIndex };
    if (location.offset < prevOffset) isSorted = false;
    prevOffset = location.offset;
    if (resultIndex % 256 === 0) await setImmediate();
  }
  if (!isSorted) {
    targets.sort((a, b) => a.location.offset - b.location.offset);
  }

  const entries: OmpSessionEntry[] = Array.from({ length: chain.length });
  let windowBuffer: Buffer | null = null;
  for (let index = 0; index < targets.length; ) {
    const first = targets[index]!;
    const windowStart = first.location.offset;
    if (first.location.length > READ_CHUNK_SIZE) {
      const lineBuffer = Buffer.allocUnsafe(first.location.length);
      await readExactRange(file, lineBuffer, windowStart, first.location.length, sessionFile);
      const entry = parseOmpEntry(lineBuffer);
      // Truncation in place invalidates the indexed snapshot; never publish a partial chain.
      if (!entry || entry.id !== first.location.id) {
        throw new Error(`OMP transcript changed during replay: ${sessionFile}`);
      }
      entries[first.resultIndex] = entry;
      index += 1;
      if (index < targets.length) await setImmediate();
      continue;
    }

    let batchEnd = index + 1;
    let windowEnd = windowStart + first.location.length;
    while (batchEnd < targets.length) {
      const next = targets[batchEnd]!;
      const candidateEnd = next.location.offset + next.location.length;
      if (candidateEnd - windowStart > READ_CHUNK_SIZE) break;
      windowEnd = candidateEnd;
      batchEnd += 1;
    }

    const windowLength = windowEnd - windowStart;
    windowBuffer ??= Buffer.allocUnsafe(Math.min(READ_CHUNK_SIZE, fileSize));
    await readExactRange(file, windowBuffer, windowStart, windowLength, sessionFile);

    for (let cursor = index; cursor < batchEnd; cursor++) {
      const target = targets[cursor]!;
      const relativeStart = target.location.offset - windowStart;
      const line = windowBuffer.subarray(relativeStart, relativeStart + target.location.length);
      const entry = parseOmpEntry(line);
      // Truncation in place invalidates the indexed snapshot; never publish a partial chain.
      if (!entry || entry.id !== target.location.id) {
        throw new Error(`OMP transcript changed during replay: ${sessionFile}`);
      }
      entries[target.resultIndex] = entry;
    }

    index = batchEnd;
    if (index < targets.length) await setImmediate();
  }
  return entries;
}

export async function readActiveOmpEntryChain(
  sessionFile: string,
  activeEntryId?: string,
): Promise<OmpSessionEntry[]> {
  const file = await open(sessionFile, "r");
  try {
    const stat = await file.stat();
    if (stat.isDirectory()) {
      throw Object.assign(
        new Error(`EISDIR: illegal operation on a directory, read '${sessionFile}'`),
        {
          code: "EISDIR",
        },
      );
    }
    // One descriptor and a fixed byte boundary exclude appends made while replay is yielding.
    // Retain graph metadata only: abandoned branches must not retain their message payloads.
    const locations: OmpEntryLocation[] = [];
    const byId = new Map<string, OmpEntryLocation>();
    const parentIds = new Set<string>();
    for await (const { line, offset } of readOmpLines(file, stat.size)) {
      const entry = parseOmpEntry(line);
      if (!entry) continue;
      const location: OmpEntryLocation = {
        id: entry.id!,
        parentId: entry.parentId,
        offset,
        length: line.length,
      };
      locations.push(location);
      byId.set(location.id, location);
      if (location.parentId) parentIds.add(location.parentId);
    }
    const chain = await selectOmpChain(locations, byId, parentIds, activeEntryId);
    if (chain.length === 0) return [];
    return await readSelectedOmpEntries(file, stat.size, chain, sessionFile);
  } finally {
    await file.close();
  }
}

const PASSTHROUGH_MESSAGE_ROLES = new Set([
  "user",
  "assistant",
  "toolResult",
  "custom",
  "bashExecution",
]);

const IGNORED_MESSAGE_ROLES = new Set([
  "pythonExecution",
  "hookMessage",
  "branchSummary",
  "compactionSummary",
  "fileMention",
]);

const CONTROL_ENTRY_TYPES = new Set([
  "session",
  "session_init",
  "system",
  "title",
  "title_change",
  "custom",
  "system_prompt",
  "model_change",
  "thinking_level_change",
  "ttsr_injection",
  "credential_pin",
  "tool_execution",
]);

const SYSTEM_REMINDER_START_RE = /^<system-reminder[\s>]/;

function mapEntryMessage(entry: OmpSessionEntry): OmpAgentMessage | null {
  const message = entry.message;
  if (message && typeof message.role === "string") {
    if (message.role === "system") {
      return null;
    }
    if (message.role === "developer") {
      const content = message.content;
      if (
        Array.isArray(content) &&
        content.length === 1 &&
        content[0]?.type === "text" &&
        typeof content[0].text === "string" &&
        isSystemReminder(content[0].text)
      ) {
        return null;
      }
      return visibleFallback(message.role, message);
    }
    if (PASSTHROUGH_MESSAGE_ROLES.has(message.role)) {
      return message as unknown as OmpAgentMessage;
    }
    // OMP roles the live timeline does not render either, such as the fileMention that carries
    // an @-mentioned file's content.
    if (IGNORED_MESSAGE_ROLES.has(message.role)) {
      return null;
    }
    return visibleFallback(message.role, message);
  }
  if (entry.type === "custom_message") {
    return mapCustomMessageEntry(entry);
  }
  if (!entry.type || isControlEntryType(entry.type)) {
    return null;
  }
  return visibleFallback(entry.type, entry);
}

// OMP persists a compaction as a top-level entry; the live timeline shows it as a compaction row.
// The entry does not record whether a manual /compact or auto-compaction produced it.
function mapCompactionEntry(entry: OmpSessionEntry): AgentTimelineItem {
  return {
    type: "compaction",
    status: "completed",
    ...(typeof entry.tokensBefore === "number" ? { preTokens: entry.tokensBefore } : {}),
  };
}

// omp 18.1+ persists injected rows (skill prompts, hub messages, job notices) as top-level
// custom_message entries without a message object; replay them as live custom messages
function mapCustomMessageEntry(entry: OmpSessionEntry): OmpAgentMessage | null {
  const content = entry.content;
  if (typeof content !== "string" && !Array.isArray(content)) {
    return null;
  }
  return {
    role: "custom",
    content,
    id: entry.id,
    customType: entry.customType,
    display: entry.display,
    details: entry.details,
    attribution: entry.attribution,
  } as OmpAgentMessage;
}

// OMP's rule-violation reminder carries attributes: <system-reminder reason="rule_violation" ...>
function isSystemReminder(text: string): boolean {
  return (
    SYSTEM_REMINDER_START_RE.test(text.trimStart()) && text.trimEnd().endsWith("</system-reminder>")
  );
}

function isControlEntryType(type: string): boolean {
  return CONTROL_ENTRY_TYPES.has(type) || type.startsWith("tool_execution_");
}

function visibleFallback(role: string, value: Record<string, unknown>): OmpAgentMessage {
  let text = "Unsupported history record";
  if (typeof value.content === "string") {
    text = value.content;
  } else if (Array.isArray(value.content)) {
    text = textOf(value.content) || text;
  } else if (typeof value.text === "string") {
    text = value.text;
  }
  return { role: "custom", content: `[${role}] ${text}` } as OmpAgentMessage;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part) =>
      part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
        ? [(part as { text: string }).text]
        : [],
    )
    .join("\n");
}
