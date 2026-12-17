import { open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AcpSessionObserver,
  AcpSessionObserverContext,
  AcpSessionObserverEvent,
  AcpToolCallSnapshot,
} from "@getpaseo/plugin/server/acp";
import type { ProviderLaunch, ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import {
  buildSubAgentDetail,
  mapTranscriptToolDetail,
  mapUpdateStepsTodo,
  type AntigravityInvokeSubagentInput,
  type JsonValue,
  parseInvokeSubagentInput,
  parseManageSubagentsInput,
  parseSendMessageInput,
} from "./tool-calls.js";

const POLL_INTERVAL_MS = 250;
const UNMATCHED_INVOKE_GRACE_MS = 10_000;
const MAX_CHILD_EMITTED_BYTES = 2 * 1024 * 1024;
const MAX_CHILD_ITEMS = 200;
const READ_CHUNK_BYTES = 256 * 1024;
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const MAX_SUBAGENT_DEPTH = 8;

const SUBAGENT_CREATED_MARKER = "Created the following subagent:";
const MANAGE_LIST_MARKER_RE = /^You have \d+ active subagent\(s\):\r?\n/;
const TIMESTAMP_HEADER_RE = /^(?:(?:Created At|Completed At): [^\r\n]*\r?\n)+/;
const COMPLETED_AT_HEADER_RE = /^Completed At:\s*([^\r\n]+)/m;
const CREATED_AT_HEADER_RE = /^Created At:\s*([^\r\n]+)/m;
const IDLE_NOTICE_RE = /^Subagent\s+([^\s]+)\s+has gone idle\.?$/;
const SENDER_RE = /\bsender=([^\s\]]+)/;
const MESSAGE_TIMESTAMP_RE = /\btimestamp=([^\s\]]+)/;
const SYSTEM_MESSAGE_CONTENT_RE =
  /content=([\s\S]*?)(?:\r?\n<\/SYSTEM_MESSAGE>|<\/SYSTEM_MESSAGE>|$)/;
const USER_REQUEST_RE = /<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/;

const createdSubagentSchema = z.object({
  conversationId: z.string().min(1),
  logAbsoluteUri: z.string().optional(),
  workspaceUris: z.array(z.string()).optional(),
});

const activeSubagentListSchema = z.array(
  z.object({
    conversationId: z.string().min(1),
    state: z.string().optional(),
  }),
);

interface RawTranscriptToolCall {
  name?: unknown;
  args?: unknown;
}

interface RawTranscriptStep {
  step_index?: unknown;
  source?: unknown;
  type?: unknown;
  status?: unknown;
  created_at?: unknown;
  content?: unknown;
  thinking?: unknown;
  error?: unknown;
  tool_calls?: unknown;
}

interface PendingTranscriptToolCall {
  callId: string;
  name: string;
  args: JsonValue;
  isInvokeSubagent: boolean;
  todoItem: Extract<ProviderTimelineItem, { type: "todo" }> | null;
  emittedRunning: boolean;
}

interface AcpInvokeInvocation {
  toolCallId: string;
  rawName: string;
  role?: string;
  typeName?: string;
  prompt?: string;
  model?: string;
  status: "running" | "completed" | "canceled" | "failed";
  error: JsonValue | null;
  matchedChildId: string | null;
  finishedAt: number | null;
}

interface TranscriptOwnerState {
  id: string;
  transcriptPath: string;
  reader: JsonlFileReader;
  pendingToolCalls: PendingTranscriptToolCall[];
  fallbackStepIndex: number;
  depth: number;
}

interface ChildState extends TranscriptOwnerState {
  parentId: string;
  toolCallId: string | null;
  role?: string;
  typeName?: string;
  prompt?: string;
  cwd: string;
  opened: boolean;
  running: boolean;
  closed: boolean;
  turnNumber: number;
  lifecycleRevision: number;
  lastTurnWakeTimestamp: number | null;
  sawPlannerResponseInTurn: boolean;
  lastPlannerHadToolCalls: boolean;
  parentReceivedMessageInTurn: boolean;
  lastPlannerStatus?: string;
  lastError?: string;
  emittedItemIds: Set<string>;
  emittedBytes: number;
}

interface StepContext {
  owner: TranscriptOwnerState;
  childOwner: ChildState | null;
  step: RawTranscriptStep;
  stepIndex: number;
  stepStatus: string | undefined;
  timestamp: string | undefined;
  emit: boolean;
}

function omitToolCallPayload(
  item: Extract<ProviderTimelineItem, { type: "tool_call" }>,
): ProviderTimelineItem {
  const base = {
    type: "tool_call" as const,
    id: item.id,
    callId: item.callId,
    name: item.name,
    detail: { type: "plain_text" as const, label: item.name, text: "Output omitted" },
  };
  return item.status === "failed"
    ? { ...base, status: "failed" as const, error: { message: "Tool output omitted" } }
    : { ...base, status: item.status, error: null };
}

function isSafeSessionId(id: string): boolean {
  return id.length > 0 && id !== "." && id !== ".." && !/[\\/]/.test(id) && !id.includes("\0");
}

function resolveGeminiDir(home: string, geminiDirFlag: string | undefined): string {
  if (!geminiDirFlag) return path.join(home, ".gemini");
  return path.isAbsolute(geminiDirFlag)
    ? path.resolve(geminiDirFlag)
    : path.resolve(home, geminiDirFlag);
}

function readFlagValue(args: readonly string[], names: readonly string[]): string | undefined {
  let result: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (names.includes(arg)) {
      if (index + 1 < args.length) {
        result = args[index + 1]!;
        index += 1;
      }
      continue;
    }
    for (const name of names) {
      const prefix = `${name}=`;
      if (arg.startsWith(prefix)) {
        result = arg.slice(prefix.length);
      }
    }
  }
  return result;
}

function hasRemoteAgentFlag(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === "--remote-agent" || arg === "--remote_agent") return true;
    if (arg.startsWith("--remote-agent=") || arg.startsWith("--remote_agent=")) {
      const value = arg
        .slice(arg.indexOf("=") + 1)
        .trim()
        .toLowerCase();
      if (value !== "false" && value !== "0") return true;
    }
  }
  return false;
}

/**
 * Resolves Antigravity's local app data directory from launch flags and environment, matching
 * `agy acp` defaults (`~/.gemini/antigravity-cli`). Returns `null` for `--remote-agent` launches.
 */
export function resolveAntigravityAppDataDir(launch: ProviderLaunch): string | null {
  if (hasRemoteAgentFlag(launch.args)) return null;
  const geminiDirFlag = readFlagValue(launch.args, ["--gemini-dir", "--gemini_dir"])?.trim();
  const appDataDirFlag = readFlagValue(launch.args, ["--app-data-dir", "--app_data_dir"])?.trim();
  const home = launch.env.HOME || launch.env.USERPROFILE || homedir();

  if (appDataDirFlag && path.isAbsolute(appDataDirFlag)) {
    return path.resolve(appDataDirFlag);
  }
  const geminiDir = resolveGeminiDir(home, geminiDirFlag);

  if (appDataDirFlag) {
    return path.join(geminiDir, appDataDirFlag);
  }
  if (!geminiDirFlag && launch.env.ANTIGRAVITY_HOME?.trim()) {
    return path.resolve(launch.env.ANTIGRAVITY_HOME.trim());
  }
  return path.join(geminiDir, "antigravity-cli");
}

function defaultTranscriptPath(appDataDir: string, sessionId: string): string {
  return path.join(appDataDir, "brain", sessionId, ".system_generated", "logs", "transcript.jsonl");
}

function fileUriToLocalPath(uri: string | undefined): string | null {
  if (!uri) return null;
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== "file:") return null;
    return fileURLToPath(parsed);
  } catch {
    return null;
  }
}

function resolveChildTranscriptPath(
  appDataDir: string,
  childId: string,
  logAbsoluteUri?: string,
): string {
  const fromUri = fileUriToLocalPath(logAbsoluteUri);
  if (fromUri && path.basename(fromUri) === "transcript.jsonl") {
    return fromUri;
  }
  return defaultTranscriptPath(appDataDir, childId);
}

class JsonlFileReader {
  private offset = 0;
  private pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  constructor(private readonly filePath: string) {}

  async seekToEnd(): Promise<void> {
    try {
      const info = await stat(this.filePath);
      this.offset = info.size;
      this.pending = Buffer.alloc(0);
    } catch {
      // Missing transcript leaves offset at 0.
    }
  }

  async readNewLines(): Promise<string[]> {
    let handle;
    try {
      handle = await open(this.filePath, "r");
    } catch {
      return [];
    }
    try {
      const info = await handle.stat();
      if (info.size < this.offset) {
        this.offset = 0;
        this.pending = Buffer.alloc(0);
      }
      const limit = info.size;
      if (limit <= this.offset) return [];

      const lines: string[] = [];
      while (this.offset < limit) {
        const chunkSize = Math.min(READ_CHUNK_BYTES, limit - this.offset);
        const buffer = Buffer.allocUnsafe(chunkSize);
        const { bytesRead } = await handle.read(buffer, 0, chunkSize, this.offset);
        if (bytesRead <= 0) break;
        this.offset += bytesRead;

        const combined =
          this.pending.length > 0
            ? Buffer.concat([this.pending, buffer.subarray(0, bytesRead)])
            : buffer.subarray(0, bytesRead);
        const lastNewline = combined.lastIndexOf(0x0a);
        if (lastNewline < 0) {
          this.pending = combined.length > MAX_LINE_BYTES ? Buffer.alloc(0) : Buffer.from(combined);
          continue;
        }
        this.pending = Buffer.from(combined.subarray(lastNewline + 1));
        if (this.pending.length > MAX_LINE_BYTES) {
          this.pending = Buffer.alloc(0);
        }
        for (const line of combined.subarray(0, lastNewline).toString("utf8").split("\n")) {
          const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
          if (trimmed.length > 0) lines.push(trimmed);
        }
      }
      return lines;
    } catch {
      return [];
    } finally {
      await handle.close();
    }
  }
}

function toJsonValue(value: unknown): JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return typeof value === "number" && !Number.isFinite(value) ? null : value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => toJsonValue(entry));
  }
  if (typeof value === "object") {
    const out: Record<string, JsonValue> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) out[key] = toJsonValue(entry);
    }
    return out;
  }
  return String(value);
}

const JSON_SIMPLE_ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

const JSON_UNICODE_ESCAPE_RE = /^[0-9a-fA-F]{4}$/;

/** Decodes the valid prefix of a JSON string that agy truncated mid-value. */
function decodeTruncatedJsonString(value: string): string {
  let out = "";
  for (let i = 1; i < value.length; i += 1) {
    const char = value[i]!;
    if (char !== "\\") {
      out += char;
      continue;
    }
    const next = value[i + 1];
    if (next === undefined) break;
    if (next === "u") {
      const hex = value.slice(i + 2, i + 6);
      if (!JSON_UNICODE_ESCAPE_RE.test(hex)) break;
      out += String.fromCharCode(parseInt(hex, 16));
      i += 5;
      continue;
    }
    out += JSON_SIMPLE_ESCAPES[next] ?? next;
    i += 1;
  }
  return out;
}

function decodeTranscriptArgs(rawArgs: unknown): JsonValue {
  if (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs)) {
    return {};
  }
  const decoded: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(rawArgs)) {
    if (typeof value === "string") {
      try {
        decoded[key] = toJsonValue(JSON.parse(value));
        continue;
      } catch {
        // agy truncates long tool call arguments mid-JSON string and records `truncated_fields`.
        decoded[key] = value.startsWith('"') ? decodeTruncatedJsonString(value) : value;
        continue;
      }
    }
    if (value !== undefined) decoded[key] = toJsonValue(value);
  }
  return decoded;
}

function stripTimestampHeaders(content: string): string {
  return content.replace(TIMESTAMP_HEADER_RE, "");
}

function extractBraceJsonObject(text: string, fromIndex: number): string | null {
  const start = text.indexOf("{", fromIndex);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const ch = text[index]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return null;
}

function parseCreatedSubagent(content: string): z.infer<typeof createdSubagentSchema> | null {
  const markerIndex = content.indexOf(SUBAGENT_CREATED_MARKER);
  if (markerIndex < 0) return null;
  const jsonText = extractBraceJsonObject(content, markerIndex + SUBAGENT_CREATED_MARKER.length);
  if (!jsonText) return null;
  try {
    const parsed = createdSubagentSchema.safeParse(JSON.parse(jsonText));
    if (!parsed.success || !isSafeSessionId(parsed.data.conversationId)) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

function parseManagedSubagentsList(
  content: string,
): z.infer<typeof activeSubagentListSchema> | null {
  const match = MANAGE_LIST_MARKER_RE.exec(content);
  if (!match) return null;
  const rest = content.slice(match[0].length);
  const newline = rest.indexOf("\n");
  const jsonLine = (newline >= 0 ? rest.slice(0, newline) : rest).trim();
  if (!jsonLine.startsWith("[")) return null;
  try {
    const parsed = activeSubagentListSchema.safeParse(JSON.parse(jsonLine));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function extractUserInputText(content: string): string {
  const match = USER_REQUEST_RE.exec(content);
  return (match ? match[1]! : content).trim();
}

function extractSystemMessageBody(content: string): string {
  const match = SYSTEM_MESSAGE_CONTENT_RE.exec(content);
  return (match ? match[1]! : content).trim();
}

function toolSnapshotStatus(
  status: AcpToolCallSnapshot["status"],
): "running" | "completed" | "failed" {
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  return "running";
}

interface InvocationDescriptor {
  role?: string;
  typeName?: string;
  prompt?: string;
}

function invokeMatchScore(candidate: InvocationDescriptor, args: InvocationDescriptor): number {
  if (args.role && candidate.role && candidate.role !== args.role) return 0;
  if (args.typeName && candidate.typeName && candidate.typeName !== args.typeName) return 0;
  if (args.prompt && candidate.prompt) {
    if (
      args.prompt !== candidate.prompt &&
      !args.prompt.startsWith(candidate.prompt.slice(0, 64)) &&
      !candidate.prompt.startsWith(args.prompt.slice(0, 64))
    ) {
      return 0;
    }
  }
  let score = 0;
  if (args.prompt && candidate.prompt) {
    score += candidate.prompt === args.prompt ? 8 : 4;
  }
  if (args.role && candidate.role) score += 4;
  if (args.typeName && candidate.typeName) score += 2;
  return score;
}

function isIncomingMessageStep(step: RawTranscriptStep): boolean {
  if (step.type !== "SYSTEM_MESSAGE" || typeof step.content !== "string") return false;
  const sender = SENDER_RE.exec(step.content)?.[1];
  return sender !== undefined && sender !== "system";
}

function parseIsoTimestamp(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const parsed = Date.parse(raw.trim());
  return Number.isNaN(parsed) ? null : parsed;
}

function messageTimestamp(content: unknown): number | null {
  if (typeof content !== "string") return null;
  const raw = MESSAGE_TIMESTAMP_RE.exec(content)?.[1];
  return parseIsoTimestamp(raw);
}

function stepCompletedTimestamp(rawStepContent: unknown, stepCreatedAt: unknown): number | null {
  if (typeof rawStepContent === "string") {
    const headerBlock = TIMESTAMP_HEADER_RE.exec(rawStepContent)?.[0];
    if (headerBlock) {
      const completedAt = parseIsoTimestamp(COMPLETED_AT_HEADER_RE.exec(headerBlock)?.[1]);
      if (completedAt !== null) return completedAt;
      const createdAt = parseIsoTimestamp(CREATED_AT_HEADER_RE.exec(headerBlock)?.[1]);
      if (createdAt !== null) return createdAt;
    }
  }
  return parseIsoTimestamp(stepCreatedAt);
}

function isIdleFollowUpStep(
  step: RawTranscriptStep,
  idleTimestamp: number | null,
  crossed: boolean,
): boolean {
  if (idleTimestamp === null || crossed || !isIncomingMessageStep(step)) return false;
  const incomingTimestamp = messageTimestamp(step.content) ?? parseIsoTimestamp(step.created_at);
  return incomingTimestamp !== null && idleTimestamp < incomingTimestamp;
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function trimmedString(value: unknown): string | undefined {
  return isNonBlankString(value) ? value.trim() : undefined;
}

function plannerTerminalState(child: ChildState): "completed" | "canceled" | "failed" {
  if (child.lastPlannerStatus === "CANCELED") return "canceled";
  if (child.lastPlannerStatus === "ERROR") return "failed";
  return "completed";
}

function genericToolStatus(stepStatus: string | undefined): "completed" | "canceled" | "failed" {
  if (stepStatus === "ERROR") return "failed";
  if (stepStatus === "CANCELED") return "canceled";
  return "completed";
}

function isTurnSettled(child: ChildState): boolean {
  return (
    child.running &&
    child.sawPlannerResponseInTurn &&
    !child.lastPlannerHadToolCalls &&
    child.pendingToolCalls.length === 0
  );
}

class AntigravitySubagentObserver implements AcpSessionObserver {
  private readonly rootOwner: TranscriptOwnerState;
  private readonly children = new Map<string, ChildState>();
  private readonly childrenByParent = new Map<string, ChildState[]>();
  private readonly acpInvocations = new Map<string, AcpInvokeInvocation>();
  private readonly baseline: Promise<void> | null;
  private readonly handledTerminalCalls = new Set<string>();
  private inReplay: boolean;
  private suppressTranscriptWakes = false;
  private closed = false;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private lane: Promise<void> = Promise.resolve();
  private pollQueued = false;

  constructor(
    private readonly context: AcpSessionObserverContext,
    private readonly appDataDir: string,
  ) {
    this.inReplay = context.history === "replay";
    this.rootOwner = {
      id: context.sessionId,
      transcriptPath: defaultTranscriptPath(appDataDir, context.nativeSessionId),
      reader: new JsonlFileReader(defaultTranscriptPath(appDataDir, context.nativeSessionId)),
      pendingToolCalls: [],
      fallbackStepIndex: 0,
      depth: 0,
    };
    // Seeding failures must not block the parent session from opening; live polling continues.
    this.baseline =
      context.history === "skip"
        ? this.enqueue(() => this.seedBaseline()).catch(() => undefined)
        : null;
  }

  onToolCall(toolCall: AcpToolCallSnapshot): void {
    if (this.closed) return;
    if (toolCall.name === "invoke_subagent") {
      this.recordInvokeSubagent(toolCall, toolCall.name);
      return;
    }
    if (this.inReplay || toolCall.status !== "completed") return;
    // ACP can repeat a completed snapshot when rawOutput or content arrives later; the lifecycle
    // effect must run once per call, not once per snapshot.
    if (this.handledTerminalCalls.has(toolCall.id)) return;
    // Mark handled only once the input parses: a first snapshot without rawInput must not suppress
    // a later one that carries the action.
    if (toolCall.name === "send_message") {
      if (this.handleSendMessage(toolCall.input)) this.handledTerminalCalls.add(toolCall.id);
    } else if (toolCall.name === "manage_subagents") {
      if (this.handleManageSubagents(toolCall.input)) this.handledTerminalCalls.add(toolCall.id);
    }
  }

  private recordInvokeSubagent(toolCall: AcpToolCallSnapshot, rawName: string): void {
    const parsed = parseInvokeSubagentInput(toolCall.input);
    const existing = this.acpInvocations.get(toolCall.id);
    const status = toolSnapshotStatus(toolCall.status);
    const error = status === "failed" ? (toolCall.output ?? { message: "Tool failed" }) : null;
    const invocation: AcpInvokeInvocation = {
      toolCallId: toolCall.id,
      rawName,
      role: parsed?.role ?? existing?.role,
      typeName: parsed?.typeName ?? existing?.typeName,
      prompt: parsed?.prompt ?? existing?.prompt,
      model: parsed?.model ?? existing?.model,
      status,
      error,
      matchedChildId: existing?.matchedChildId ?? null,
      finishedAt: status === "running" ? null : (existing?.finishedAt ?? Date.now()),
    };
    this.acpInvocations.set(toolCall.id, invocation);
    this.reconcileAcpInvocation(invocation);
    this.requestPollAfterActivity();
  }

  /**
   * Links an invocation to a child the transcript already opened, which happens when polling is
   * active for another child and the transcript exposes the new child before its ACP call arrives.
   */
  private reconcileAcpInvocation(invocation: AcpInvokeInvocation): void {
    // A failed attempt never spawned a child, so it must not claim one created by a retry that
    // used the same role and prompt.
    if (
      invocation.matchedChildId === null &&
      invocation.status !== "failed" &&
      invocation.status !== "canceled"
    ) {
      const child = this.findUnlinkedChild(invocation);
      if (child) {
        invocation.matchedChildId = child.id;
        child.toolCallId = invocation.toolCallId;
      }
    }
    this.emitMatchedInvocation(invocation);
  }

  private findUnlinkedChild(invocation: AcpInvokeInvocation): ChildState | null {
    let best: ChildState | null = null;
    let bestScore = 0;
    for (const child of this.children.values()) {
      // Baseline children are hidden history, not discoveries from this session's live work.
      if (!child.opened || child.toolCallId !== null || child.parentId !== this.rootOwner.id) {
        continue;
      }
      const score = invokeMatchScore(invocation, {
        role: child.role,
        typeName: child.typeName,
        prompt: child.prompt,
      });
      if (score > bestScore) {
        best = child;
        bestScore = score;
      }
    }
    return best;
  }

  private emitMatchedInvocation(invocation: AcpInvokeInvocation): void {
    if (!invocation.matchedChildId) return;
    const child = this.children.get(invocation.matchedChildId);
    if (child) this.emitParentSubagentToolCall(invocation, child);
  }

  private requestPollAfterActivity(): void {
    if (this.inReplay) return;
    this.schedulePoll();
    this.syncPollingTimer();
  }

  private handleSendMessage(input: JsonValue): boolean {
    const recipient = parseSendMessageInput(input)?.recipient;
    if (!recipient) return false;
    if (!isSafeSessionId(recipient)) return true;
    this.enqueueWake(recipient);
    return true;
  }

  private enqueueWake(childId: string): void {
    // Capture when the wake is scheduled: a poll queued ahead of it may already start and finish
    // the recipient's follow-up turn, and the wake must not start another empty turn afterwards.
    const scheduledRevision = this.children.get(childId)?.lifecycleRevision;
    void this.enqueue(() => this.wakeChild(childId, scheduledRevision));
  }

  private async wakeChild(childId: string, scheduledRevision: number | undefined): Promise<void> {
    // A hidden baseline child is opened by this wake-up. Start its turn before the parent drains
    // its idle notice, or that notice arrives with no running turn to settle.
    const target = this.children.get(childId);
    let wasHidden = false;
    if (target && !target.opened) {
      wasHidden = true;
      this.openChildAncestors(target);
      this.ensureChildOpened(target);
      this.startChildTurn(target);
    }
    const turnBefore = this.children.get(childId)?.turnNumber ?? 0;
    await this.pollAll(false);
    const child = this.children.get(childId);
    if (!child || child.closed) return;
    this.ensureChildOpened(child);
    // The poll can consume the follow-up reply and finish its turn; starting another would leave
    // the child stuck running with no further transcript records to settle it.
    const unchanged =
      scheduledRevision === undefined
        ? child.turnNumber === turnBefore
        : child.lifecycleRevision === scheduledRevision;
    if (!wasHidden && !child.running && unchanged) {
      this.startChildTurn(child);
    }
    await this.pollAll(false);
  }

  private handleManageSubagents(input: JsonValue): boolean {
    const parsed = parseManageSubagentsInput(input);
    if (!parsed) return false;
    if (parsed.action === "kill" && parsed.conversationIds) {
      const ids = parsed.conversationIds;
      this.enqueueAfterPoll(() => {
        for (const id of ids) this.killChildTree(id);
      });
    } else if (parsed.action === "kill_all") {
      // The tool call's own position in the transcript decides what it kills. Snapshot the
      // children that exist now: a spawn that lands before the queued poll drains is a later
      // record and must survive.
      const targets = [...(this.childrenByParent.get(this.rootOwner.id) ?? [])].map(
        (child) => child.id,
      );
      this.enqueueAfterPoll(() => {
        for (const id of targets) this.killChildTree(id);
      });
    } else if (parsed.action === "list") {
      this.schedulePoll();
    }
    return true;
  }

  private enqueueAfterPoll(action: () => void): void {
    void this.enqueue(async () => {
      await this.pollAll(false);
      action();
      this.syncPollingTimer();
    });
  }

  onTurnEnd(outcome: { turnId: string; state: "completed" | "failed" | "canceled" }): void {
    if (this.closed) return;
    for (const invocation of this.acpInvocations.values()) {
      if (invocation.status !== "running") continue;
      invocation.status = outcome.state;
      invocation.error = outcome.state === "failed" ? { message: "Turn failed" } : null;
      invocation.finishedAt ??= Date.now();
      this.emitMatchedInvocation(invocation);
    }
    this.requestPollAfterActivity();
  }

  async onReady(): Promise<void> {
    if (this.closed) return;
    if (this.inReplay) {
      this.inReplay = false;
      await this.enqueue(async () => {
        this.suppressTranscriptWakes = true;
        try {
          await this.pollAll(true);
        } finally {
          this.suppressTranscriptWakes = false;
        }
      });
      return;
    }
    if (this.baseline) await this.baseline;
  }

  async onClose(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopPollingTimer();
    await this.lane;
    this.closeChildrenOnShutdown(this.rootOwner.id);
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const next = this.lane.then(() => (this.closed ? undefined : operation()));
    this.lane = next.catch(() => undefined);
    return next;
  }

  private schedulePoll(): void {
    if (this.closed || this.inReplay || this.pollQueued) return;
    this.pollQueued = true;
    void this.enqueue(async () => {
      this.pollQueued = false;
      await this.pollAll(false);
    });
  }

  private syncPollingTimer(): void {
    if (this.closed || this.inReplay) {
      this.stopPollingTimer();
      return;
    }
    const now = Date.now();
    const hasRunningChild = [...this.children.values()].some(
      (child) => child.opened && child.running && !child.closed,
    );
    const hasPendingInvoke = [...this.acpInvocations.values()].some(
      (inv) =>
        inv.matchedChildId === null &&
        (inv.finishedAt === null || now - inv.finishedAt < UNMATCHED_INVOKE_GRACE_MS),
    );
    if (hasRunningChild || hasPendingInvoke) {
      if (!this.pollTimer) {
        this.pollTimer = setInterval(() => {
          this.schedulePoll();
        }, POLL_INTERVAL_MS);
        this.pollTimer.unref?.();
      }
    } else {
      this.stopPollingTimer();
    }
  }

  private stopPollingTimer(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private emitEvent(event: AcpSessionObserverEvent): void {
    if (this.closed) return;
    this.context.emit(event);
  }

  private emitParentSubagentToolCall(invocation: AcpInvokeInvocation, child: ChildState): void {
    if (this.closed) return;
    const base = {
      type: "tool_call" as const,
      id: invocation.toolCallId,
      callId: invocation.toolCallId,
      name: invocation.rawName,
      detail: buildSubAgentDetail({
        role: child.role ?? invocation.role,
        typeName: child.typeName ?? invocation.typeName,
        prompt: child.prompt ?? invocation.prompt,
        childSessionId: child.id,
      }),
    };
    this.emitEvent({
      type: "timeline.item",
      sessionId: this.context.sessionId,
      item:
        invocation.status === "failed"
          ? { ...base, status: "failed", error: invocation.error ?? { message: "Tool failed" } }
          : { ...base, status: invocation.status, error: null },
    });
  }

  private emitChildItem(
    child: ChildState,
    item: ProviderTimelineItem,
    timestamp?: string,
    options?: { allowClosed?: boolean },
  ): boolean {
    if ((this.closed && !options?.allowClosed) || !child.opened) return false;
    // Cap what reaches the timeline, not what is read: lifecycle records past the limit still have
    // to settle turns and nested children.
    const seen = child.emittedItemIds.has(item.id);
    if (!seen && child.emittedItemIds.size >= MAX_CHILD_ITEMS) return false;
    let outgoing = item;
    if (child.emittedBytes + JSON.stringify(item).length > MAX_CHILD_EMITTED_BYTES) {
      // A call already on screen still needs its terminal status when its payload is over budget.
      if (item.type !== "tool_call" || !seen || item.status === "running") return false;
      outgoing = omitToolCallPayload(item);
    }
    child.emittedItemIds.add(item.id);
    child.emittedBytes += JSON.stringify(outgoing).length;
    const event: AcpSessionObserverEvent = {
      type: "timeline.item",
      sessionId: child.id,
      item: outgoing,
      ...(timestamp ? { timestamp } : {}),
    };
    if (options?.allowClosed) this.context.emit(event);
    else this.emitEvent(event);
    return true;
  }

  private async seedBaseline(): Promise<void> {
    // Walk every historical transcript so nested descendants stay addressable; nothing is emitted.
    const queue: TranscriptOwnerState[] = [this.rootOwner];
    const visited = new Set<string>([this.rootOwner.id]);
    for (let index = 0; index < queue.length; index += 1) {
      const owner = queue[index]!;
      const lines = await owner.reader.readNewLines();
      for (const line of lines) {
        const step = this.parseRawStep(line);
        if (!step) continue;
        await this.processStep(owner, step, { emit: false });
      }
      for (const child of this.childrenByParent.get(owner.id) ?? []) {
        if (visited.has(child.id)) continue;
        visited.add(child.id);
        queue.push(child);
      }
    }
    await Promise.all([...this.children.values()].map((child) => child.reader.seekToEnd()));
  }

  private async pollAll(finalizeReplay: boolean): Promise<void> {
    let progressed = true;
    while (progressed && !this.closed) {
      progressed = await this.pollOwnersOnce();
    }

    // Drain any children whose parent received a turn-completion signal after their last read.
    this.settleChildTurns();
    if (finalizeReplay && !this.closed) this.finishReplayTurns();
    this.syncPollingTimer();
  }

  /** Reads and processes new lines for the root and every open child. Returns whether any were read. */
  private async pollOwnersOnce(): Promise<boolean> {
    let progressed = false;
    const owners: TranscriptOwnerState[] = [
      this.rootOwner,
      ...[...this.children.values()].filter((child) => child.opened && !child.closed),
    ];
    for (const owner of owners) {
      if (this.closed) return progressed;
      const lines = await owner.reader.readNewLines();
      if (lines.length === 0) continue;
      progressed = true;
      await this.processLines(owner, lines);
    }
    return progressed;
  }

  private async processLines(owner: TranscriptOwnerState, lines: string[]): Promise<void> {
    for (const line of lines) {
      if (this.closed) return;
      const step = this.parseRawStep(line);
      if (step) await this.processStep(owner, step, { emit: true });
    }
  }

  private settleChildTurns(): void {
    for (const child of this.children.values()) {
      if (this.closed) return;
      if (
        child.opened &&
        !child.closed &&
        child.parentReceivedMessageInTurn &&
        isTurnSettled(child)
      ) {
        this.finishChildTurn(child, "completed");
      }
    }
  }

  private finishReplayTurns(): void {
    for (const child of this.children.values()) {
      if (!child.opened || child.closed) continue;
      if (child.pendingToolCalls.length > 0) {
        // A transcript can end between a planner tool call and its GENERIC result (for example
        // an interrupted CLI run). Replay does not poll again once the child stops running, so
        // settle admitted rows before closing the turn.
        this.cancelPendingToolCalls(child);
        child.pendingToolCalls.length = 0;
      }
      if (child.running) {
        this.finishChildTurn(child, plannerTerminalState(child), child.lastError);
      }
    }
  }

  private parseRawStep(line: string): RawTranscriptStep | null {
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
      return parsed as RawTranscriptStep;
    } catch {
      return null;
    }
  }

  private nextStepIndex(owner: TranscriptOwnerState, step: RawTranscriptStep): number {
    if (typeof step.step_index === "number" && Number.isFinite(step.step_index)) {
      owner.fallbackStepIndex = Math.max(owner.fallbackStepIndex, step.step_index + 1);
      return step.step_index;
    }
    const next = owner.fallbackStepIndex;
    owner.fallbackStepIndex += 1;
    return next;
  }

  private async processStep(
    owner: TranscriptOwnerState,
    step: RawTranscriptStep,
    options: { emit: boolean },
  ): Promise<void> {
    const ctx: StepContext = {
      owner,
      childOwner: owner.id === this.rootOwner.id ? null : (this.children.get(owner.id) ?? null),
      step,
      stepIndex: this.nextStepIndex(owner, step),
      stepStatus: typeof step.status === "string" ? step.status : undefined,
      timestamp: typeof step.created_at === "string" ? step.created_at : undefined,
      emit: options.emit,
    };
    switch (step.type) {
      case "USER_INPUT":
        this.processUserInput(ctx);
        return;
      case "SYSTEM_MESSAGE":
        await this.processSystemMessage(ctx);
        return;
      case "ERROR_MESSAGE":
        this.processErrorMessage(ctx);
        return;
      case "PLANNER_RESPONSE":
        this.processPlannerResponse(ctx);
        return;
      case "GENERIC":
        await this.processGenericStep(ctx);
        return;
    }
  }

  private processUserInput({ childOwner, step, stepIndex, timestamp, emit }: StepContext): void {
    if (!childOwner || !emit || typeof step.content !== "string") return;
    const text = extractUserInputText(step.content);
    if (!text) return;
    this.emitChildItem(
      childOwner,
      { type: "user_message", id: `${childOwner.id}:user:${stepIndex}`, text },
      timestamp,
    );
  }

  private async processSystemMessage(ctx: StepContext): Promise<void> {
    const content = ctx.step.content;
    if (typeof content !== "string") return;
    const sender = SENDER_RE.exec(content)?.[1];
    // Only a system-authored notice settles a turn; message bodies can quote this phrase.
    const idleMatch =
      sender === "system" ? IDLE_NOTICE_RE.exec(extractSystemMessageBody(content)) : null;
    if (idleMatch) {
      await this.settleIdleChild(
        idleMatch[1]!,
        ctx.emit,
        messageTimestamp(content) ?? parseIsoTimestamp(ctx.step.created_at),
      );
      return;
    }
    if (!sender || sender === "system") return;
    if (await this.handleSentChildMessage(ctx, sender, content)) return;
    this.handleParentMessage(ctx, sender, content);
  }

  private async settleIdleChild(
    childId: string,
    emit: boolean,
    idleTimestamp: number | null,
  ): Promise<void> {
    const target = this.children.get(childId);
    if (!target || target.closed || !target.opened || !emit) return;
    const crossed = await this.drainChildLines(target, idleTimestamp);
    if (crossed || !target.running) return;
    if (
      idleTimestamp !== null &&
      target.lastTurnWakeTimestamp !== null &&
      idleTimestamp < target.lastTurnWakeTimestamp
    ) {
      return;
    }
    if (target.pendingToolCalls.length > 0) return;
    this.finishChildTurn(target, plannerTerminalState(target), target.lastError);
  }

  /** Returns true when the sender is a child of `owner`, whether or not its turn finished. */
  private async handleSentChildMessage(
    ctx: StepContext,
    senderId: string,
    content: string,
  ): Promise<boolean> {
    const { owner, step, emit } = ctx;
    const sentChild = this.children.get(senderId);
    if (!sentChild || sentChild.parentId !== owner.id || sentChild.closed || !emit) return false;
    sentChild.parentReceivedMessageInTurn = true;
    await this.drainChildTranscript(sentChild);
    if (isTurnSettled(sentChild)) this.finishChildTurn(sentChild, "completed");
    // The message woke this owner, so its next planner steps belong to a new turn.
    const waking = this.children.get(owner.id);
    if (waking && !waking.running) {
      this.startChildTurn(waking);
      const wakeTimestamp = messageTimestamp(content) ?? parseIsoTimestamp(step.created_at);
      if (wakeTimestamp !== null) waking.lastTurnWakeTimestamp = wakeTimestamp;
    }
    return true;
  }

  private isAncestorSender(child: ChildState, senderId: string): boolean {
    let parentId = child.parentId;
    for (;;) {
      if (parentId === this.rootOwner.id) return senderId === this.context.nativeSessionId;
      const parent = this.children.get(parentId);
      if (!parent) return false;
      if (parent.id === senderId) return true;
      parentId = parent.parentId;
    }
  }

  private handleParentMessage(ctx: StepContext, sender: string, content: string): void {
    const { childOwner, step, stepIndex, timestamp, emit } = ctx;
    if (!childOwner || !emit || !this.isAncestorSender(childOwner, sender)) return;
    if (!childOwner.running) this.startChildTurn(childOwner);
    const wakeTimestamp = messageTimestamp(content) ?? parseIsoTimestamp(step.created_at);
    if (wakeTimestamp !== null) childOwner.lastTurnWakeTimestamp = wakeTimestamp;
    const body = extractSystemMessageBody(content);
    if (!body) return;
    this.emitChildItem(
      childOwner,
      { type: "user_message", id: `${childOwner.id}:user:${stepIndex}`, text: body },
      timestamp,
    );
  }

  private processErrorMessage({ childOwner, stepIndex, step, timestamp, emit }: StepContext): void {
    if (!childOwner || !emit) return;
    const message = trimmedString(step.error) ?? trimmedString(step.content) ?? "Subagent error";
    childOwner.lastError = message;
    this.emitChildItem(
      childOwner,
      { type: "error", id: `${childOwner.id}:err:${stepIndex}`, message },
      timestamp,
    );
  }

  private processPlannerResponse(ctx: StepContext): void {
    const { childOwner, step, stepIndex, timestamp, emit } = ctx;
    this.flushTrailingToolCalls(ctx);
    const toolCalls = Array.isArray(step.tool_calls)
      ? (step.tool_calls as RawTranscriptToolCall[])
      : [];
    this.recordPlannerState(ctx, toolCalls.length > 0);
    for (const [idx, rawCall] of toolCalls.entries()) {
      this.registerPlannerToolCall(ctx, rawCall, idx);
    }
    if (childOwner && emit && isNonBlankString(step.content)) {
      this.emitChildItem(
        childOwner,
        {
          type: "assistant_message",
          id: `${childOwner.id}:msg:${stepIndex}`,
          text: step.content,
        },
        timestamp,
      );
    }
    this.finishFailedPlannerTurn(ctx, toolCalls.length);
  }

  /** Flushes trailing running calls from an earlier planner step that produced no GENERIC line. */
  private flushTrailingToolCalls({ owner, childOwner, timestamp, emit }: StepContext): void {
    if (childOwner && emit) {
      for (const pending of owner.pendingToolCalls) {
        if (!pending.emittedRunning) continue;
        this.emitChildItem(
          childOwner,
          {
            type: "tool_call",
            id: pending.callId,
            callId: pending.callId,
            name: pending.name,
            status: "completed",
            error: null,
            detail: mapTranscriptToolDetail(pending.name, pending.args),
          },
          timestamp,
        );
      }
    }
    owner.pendingToolCalls.length = 0;
  }

  private recordPlannerState(ctx: StepContext, hadToolCalls: boolean): void {
    const { childOwner, step, stepStatus, stepIndex, timestamp, emit } = ctx;
    if (!childOwner) return;
    childOwner.sawPlannerResponseInTurn = true;
    childOwner.lastPlannerHadToolCalls = hadToolCalls;
    childOwner.lastPlannerStatus = stepStatus;
    if (isNonBlankString(step.error)) childOwner.lastError = step.error.trim();
    if (emit && isNonBlankString(step.thinking)) {
      this.emitChildItem(
        childOwner,
        {
          type: "reasoning",
          id: `${childOwner.id}:reason:${stepIndex}`,
          text: step.thinking.trim(),
        },
        timestamp,
      );
    }
  }

  private registerPlannerToolCall(
    ctx: StepContext,
    rawCall: RawTranscriptToolCall,
    idx: number,
  ): void {
    const { owner, childOwner, stepIndex, timestamp, emit } = ctx;
    const name = typeof rawCall.name === "string" ? rawCall.name : "tool";
    const args = decodeTranscriptArgs(rawCall.args);
    const callId = `${owner.id}:call:${stepIndex}:${idx}`;
    const todoItem = name === "update_steps" ? mapUpdateStepsTodo(args) : null;
    let emittedRunning = false;
    if (childOwner && emit && !(name === "update_steps" && todoItem)) {
      emittedRunning = this.emitChildItem(
        childOwner,
        {
          type: "tool_call",
          id: callId,
          callId,
          name,
          status: "running",
          error: null,
          detail: mapTranscriptToolDetail(name, args),
        },
        timestamp,
      );
    }
    owner.pendingToolCalls.push({
      callId,
      name,
      args,
      isInvokeSubagent: name === "invoke_subagent",
      todoItem,
      emittedRunning,
    });
  }

  private finishFailedPlannerTurn(ctx: StepContext, toolCallCount: number): void {
    const { childOwner, stepStatus, emit } = ctx;
    if (!childOwner || !emit || !childOwner.running || toolCallCount > 0) return;
    if (stepStatus === "CANCELED") {
      this.finishChildTurn(childOwner, "canceled", childOwner.lastError);
    } else if (stepStatus === "ERROR") {
      this.finishChildTurn(childOwner, "failed", childOwner.lastError);
    }
  }

  private async processGenericStep(ctx: StepContext): Promise<void> {
    const { owner, childOwner, step, stepStatus, timestamp, emit } = ctx;
    const pending = owner.pendingToolCalls.shift();
    const rawContent = typeof step.content === "string" ? stripTimestampHeaders(step.content) : "";
    const outputText = rawContent.trim().length > 0 ? rawContent : undefined;

    const status = genericToolStatus(stepStatus);
    if (pending?.isInvokeSubagent && rawContent.includes(SUBAGENT_CREATED_MARKER)) {
      const created = parseCreatedSubagent(rawContent);
      if (created) {
        if (
          !this.handleDiscoveredChild(owner, pending, created, { emit, timestamp }) &&
          childOwner &&
          emit
        ) {
          this.emitSuppressedInvocationResult(
            childOwner,
            pending,
            created.conversationId,
            timestamp,
          );
        }
        return;
      }
    }
    if (pending?.name === "manage_subagents" && status === "completed") {
      const listTimestamp = stepCompletedTimestamp(step.content, step.created_at);
      await this.applyManageSubagentsResult(owner, pending.args, rawContent, emit, listTimestamp);
    }
    this.scheduleTranscriptSendWake(childOwner, emit, pending, status);
    if (childOwner && emit && pending) {
      this.emitGenericToolResult(childOwner, pending, ctx, outputText);
    }
  }

  private async applyManageSubagentsResult(
    owner: TranscriptOwnerState,
    args: JsonValue,
    rawContent: string,
    emit: boolean,
    listTimestamp: number | null,
  ): Promise<void> {
    const managed = parseManageSubagentsInput(args);
    if (managed?.action === "kill" && managed.conversationIds) {
      await this.applyKillChildren(managed.conversationIds, emit);
    } else if (managed?.action === "kill_all") {
      await this.applyKillAllChildren(owner.id, emit);
    } else if (managed?.action === "list" && emit) {
      await this.applyListedChildren(rawContent, listTimestamp);
    }
  }

  private async applyKillChildren(conversationIds: string[], emit: boolean): Promise<void> {
    for (const targetId of conversationIds) {
      if (!emit) {
        this.markBaselineChildClosed(targetId);
        continue;
      }
      const target = this.children.get(targetId);
      if (target) await this.drainChildTree(target);
      this.killChildTree(targetId);
    }
  }

  private async applyKillAllChildren(parentId: string, emit: boolean): Promise<void> {
    if (!emit) {
      this.markBaselineChildrenClosed(parentId);
      return;
    }
    for (const target of this.childrenByParent.get(parentId) ?? []) {
      await this.drainChildTree(target);
    }
    this.killChildrenOf(parentId);
  }

  private async applyListedChildren(
    rawContent: string,
    listTimestamp: number | null,
  ): Promise<void> {
    const list = parseManagedSubagentsList(rawContent);
    if (!list) return;
    for (const entry of list) {
      if (entry.state === "idle") {
        await this.settleIdleChild(entry.conversationId, true, listTimestamp);
      }
    }
  }

  private emitSuppressedInvocationResult(
    childOwner: ChildState,
    pending: PendingTranscriptToolCall,
    childId: string,
    timestamp?: string,
  ): void {
    this.emitChildItem(
      childOwner,
      {
        type: "tool_call",
        id: pending.callId,
        callId: pending.callId,
        name: pending.name,
        status: "completed",
        error: null,
        detail: {
          type: "plain_text",
          label: pending.name,
          text: `Subagent ${childId} was not expanded`,
        },
      },
      timestamp,
    );
  }

  private scheduleTranscriptSendWake(
    childOwner: ChildState | null,
    emit: boolean,
    pending: PendingTranscriptToolCall | undefined,
    status: "completed" | "canceled" | "failed",
  ): void {
    if (
      !childOwner ||
      !emit ||
      this.suppressTranscriptWakes ||
      pending?.name !== "send_message" ||
      status !== "completed"
    ) {
      return;
    }
    const recipient = parseSendMessageInput(pending.args)?.recipient;
    if (recipient && isSafeSessionId(recipient)) this.enqueueWake(recipient);
  }

  private emitGenericToolResult(
    childOwner: ChildState,
    pending: PendingTranscriptToolCall,
    { step, stepStatus, timestamp }: StepContext,
    outputText: string | undefined,
  ): void {
    if (
      pending.name === "update_steps" &&
      pending.todoItem &&
      genericToolStatus(stepStatus) === "completed"
    ) {
      this.emitChildItem(childOwner, pending.todoItem, timestamp);
      return;
    }
    const status = genericToolStatus(stepStatus);
    const detail = mapTranscriptToolDetail(pending.name, pending.args, outputText);
    if (status === "failed") {
      this.emitChildItem(
        childOwner,
        {
          type: "tool_call",
          id: pending.callId,
          callId: pending.callId,
          name: pending.name,
          status: "failed",
          error: trimmedString(step.error) ?? outputText ?? "Tool failed",
          detail,
        },
        timestamp,
      );
      return;
    }
    this.emitChildItem(
      childOwner,
      {
        type: "tool_call",
        id: pending.callId,
        callId: pending.callId,
        name: pending.name,
        status,
        error: null,
        detail,
      },
      timestamp,
    );
  }

  private async drainChildTranscript(child: ChildState): Promise<void> {
    await this.drainChildLines(child, null);
  }

  private async drainChildLines(
    child: ChildState,
    noticeTimestamp: number | null,
  ): Promise<boolean> {
    if (!child.opened || child.closed || this.closed) return false;
    let crossed = false;
    let lines = await child.reader.readNewLines();
    while (lines.length > 0 && !this.closed && !child.closed) {
      for (const line of lines) {
        if (this.closed || child.closed) break;
        const step = this.parseRawStep(line);
        if (!step) continue;
        if (isIdleFollowUpStep(step, noticeTimestamp, crossed)) {
          // The notice describes the turn before this later follow-up, so close that turn first
          // and let the follow-up start its own turn instead of completing with the notice.
          if (child.running) {
            this.finishChildTurn(child, plannerTerminalState(child), child.lastError);
          }
          crossed = true;
        }
        await this.processStep(child, step, { emit: true });
      }
      lines = await child.reader.readNewLines();
    }
    return crossed;
  }

  private async drainChildTree(child: ChildState): Promise<void> {
    await this.drainChildTranscript(child);
    for (const descendant of this.childrenByParent.get(child.id) ?? []) {
      await this.drainChildTree(descendant);
    }
  }

  private handleDiscoveredChild(
    owner: TranscriptOwnerState,
    pending: PendingTranscriptToolCall,
    created: z.infer<typeof createdSubagentSchema>,
    options: { emit: boolean; timestamp?: string },
  ): boolean {
    const childId = created.conversationId;
    if (childId === this.context.nativeSessionId || this.children.has(childId)) return false;
    if (owner.depth >= MAX_SUBAGENT_DEPTH) return false;

    const invokeInput = parseInvokeSubagentInput(pending.args);
    const isRootOwner = owner.id === this.rootOwner.id;
    const matchedInvocation =
      options.emit && isRootOwner ? this.claimAcpInvocation(childId, invokeInput) : null;
    const child = this.createChildState({
      childId,
      owner,
      created,
      invokeInput,
      matchedInvocation,
      toolCallId: matchedInvocation?.toolCallId ?? (isRootOwner ? null : pending.callId),
    });
    this.children.set(childId, child);
    const siblings = this.childrenByParent.get(owner.id) ?? [];
    siblings.push(child);
    this.childrenByParent.set(owner.id, siblings);

    if (!options.emit) return true;
    this.ensureChildOpened(child);
    this.startChildTurn(child);
    if (matchedInvocation) {
      this.emitParentSubagentToolCall(matchedInvocation, child);
      return true;
    }
    this.announceUnmatchedChild(owner, pending, child, options.timestamp);
    return true;
  }

  private claimAcpInvocation(
    childId: string,
    invokeInput: AntigravityInvokeSubagentInput | undefined,
  ): AcpInvokeInvocation | null {
    const matched = this.correlateAcpInvocation({
      role: invokeInput?.role,
      typeName: invokeInput?.typeName,
      prompt: invokeInput?.prompt,
    });
    if (matched) matched.matchedChildId = childId;
    return matched;
  }

  private createChildState(params: {
    childId: string;
    owner: TranscriptOwnerState;
    created: z.infer<typeof createdSubagentSchema>;
    invokeInput: AntigravityInvokeSubagentInput | undefined;
    matchedInvocation: AcpInvokeInvocation | null;
    toolCallId: string | null;
  }): ChildState {
    const { childId, owner, created, invokeInput, matchedInvocation, toolCallId } = params;
    const parentCwd =
      owner.id === this.rootOwner.id
        ? this.context.cwd
        : (this.children.get(owner.id)?.cwd ?? this.context.cwd);
    const transcriptPath = resolveChildTranscriptPath(
      this.appDataDir,
      childId,
      created.logAbsoluteUri,
    );
    return {
      id: childId,
      parentId: owner.id,
      toolCallId,
      role: invokeInput?.role ?? matchedInvocation?.role,
      typeName: invokeInput?.typeName ?? matchedInvocation?.typeName,
      prompt: invokeInput?.prompt ?? matchedInvocation?.prompt,
      cwd: fileUriToLocalPath(created.workspaceUris?.[0]) ?? parentCwd,
      transcriptPath,
      reader: new JsonlFileReader(transcriptPath),
      pendingToolCalls: [],
      fallbackStepIndex: 0,
      depth: owner.depth + 1,
      opened: false,
      running: false,
      closed: false,
      turnNumber: 0,
      lifecycleRevision: 0,
      lastTurnWakeTimestamp: null,
      sawPlannerResponseInTurn: false,
      lastPlannerHadToolCalls: false,
      parentReceivedMessageInTurn: false,
      emittedItemIds: new Set(),
      emittedBytes: 0,
    };
  }

  private announceUnmatchedChild(
    owner: TranscriptOwnerState,
    pending: PendingTranscriptToolCall,
    child: ChildState,
    timestamp: string | undefined,
  ): void {
    if (owner.id === this.rootOwner.id) return;
    const parentChild = this.children.get(owner.id);
    if (!parentChild?.opened) return;
    this.emitChildItem(
      parentChild,
      {
        type: "tool_call",
        id: pending.callId,
        callId: pending.callId,
        name: pending.name,
        status: "completed",
        error: null,
        detail: buildSubAgentDetail({
          role: child.role,
          typeName: child.typeName,
          prompt: child.prompt,
          childSessionId: child.id,
        }),
      },
      timestamp,
    );
  }

  private correlateAcpInvocation(args: {
    role?: string;
    typeName?: string;
    prompt?: string;
  }): AcpInvokeInvocation | null {
    let best: AcpInvokeInvocation | null = null;
    let bestScore = 0;
    for (const candidate of this.acpInvocations.values()) {
      if (candidate.matchedChildId !== null) continue;
      if (candidate.status === "failed" || candidate.status === "canceled") continue;
      const score = invokeMatchScore(candidate, args);
      if (score > bestScore) {
        best = candidate;
        bestScore = score;
      }
    }
    return best;
  }

  private openChildAncestors(child: ChildState): void {
    const ancestors: ChildState[] = [];
    let parentId = child.parentId;
    while (parentId !== this.rootOwner.id) {
      const parent = this.children.get(parentId);
      if (!parent) break;
      ancestors.push(parent);
      parentId = parent.parentId;
    }
    for (const ancestor of ancestors.toReversed()) {
      if (ancestor.opened || ancestor.closed || this.closed) continue;
      this.ensureChildOpened(ancestor);
      if (!ancestor.running) {
        // Opening a child makes the host mark it running; ancestors only restore topology, so
        // publish a terminal turn or they stay running until the session closes.
        this.emitEvent({
          type: "session.turn",
          sessionId: ancestor.id,
          turnId: `${ancestor.id}:turn:${ancestor.turnNumber}`,
          state: "completed",
        });
      }
    }
  }

  private ensureChildOpened(child: ChildState): void {
    if (child.opened || child.closed || this.closed) return;
    child.opened = true;
    const title = child.role ?? child.typeName;
    this.emitEvent({
      type: "session.opened",
      sessionId: child.id,
      parentSessionId: child.parentId,
      ...(child.toolCallId ? { toolCallId: child.toolCallId } : {}),
      capabilities: [],
      restoration: "parent",
      ...(title ? { title } : {}),
      ...(child.prompt ? { description: child.prompt } : {}),
      cwd: child.cwd,
    });
  }

  private startChildTurn(child: ChildState): void {
    if (!child.opened || child.closed || child.running || this.closed) return;
    child.turnNumber += 1;
    child.lifecycleRevision += 1;
    child.running = true;
    child.lastTurnWakeTimestamp = null;
    child.sawPlannerResponseInTurn = false;
    child.lastPlannerHadToolCalls = false;
    child.parentReceivedMessageInTurn = false;
    child.lastPlannerStatus = undefined;
    child.lastError = undefined;
    this.emitEvent({
      type: "session.turn",
      sessionId: child.id,
      turnId: `${child.id}:turn:${child.turnNumber}`,
      state: "started",
    });
  }

  private finishChildTurn(
    child: ChildState,
    state: "completed" | "canceled" | "failed",
    errorMessage?: string,
  ): void {
    if (!child.opened || !child.running || this.closed) return;
    child.running = false;
    child.lifecycleRevision += 1;
    const turnId = `${child.id}:turn:${child.turnNumber}`;
    if (state === "failed") {
      this.emitEvent({
        type: "session.turn",
        sessionId: child.id,
        turnId,
        state: "failed",
        error: { message: errorMessage ?? "Subagent turn failed" },
      });
      return;
    }
    this.emitEvent({
      type: "session.turn",
      sessionId: child.id,
      turnId,
      state,
    });
  }

  private killChildTree(childId: string): void {
    const child = this.children.get(childId);
    if (!child || child.closed) return;
    this.killChildrenOf(childId);
    if (child.opened) {
      if (child.running) this.finishChildTurn(child, "canceled");
      this.cancelPendingToolCalls(child);
      this.emitEvent({ type: "session.closed", sessionId: child.id });
    }
    child.pendingToolCalls.length = 0;
    child.running = false;
    child.closed = true;
  }

  /** Closed children are never polled again, so their running rows need a terminal state here. */
  private cancelPendingToolCalls(child: ChildState): void {
    for (const pending of child.pendingToolCalls) {
      if (!pending.emittedRunning) continue;
      // Teardown sets `closed` before this runs on shutdown, so use the close-safe path; it still
      // enforces the emitted-item and payload budgets.
      this.emitChildItem(
        child,
        {
          type: "tool_call",
          id: pending.callId,
          callId: pending.callId,
          name: pending.name,
          status: "canceled",
          error: null,
          detail: mapTranscriptToolDetail(pending.name, pending.args),
        },
        undefined,
        { allowClosed: true },
      );
    }
  }

  private killChildrenOf(parentId: string): void {
    for (const child of this.childrenByParent.get(parentId) ?? []) {
      this.killChildTree(child.id);
    }
  }

  private markBaselineChildClosed(childId: string): void {
    const child = this.children.get(childId);
    if (!child || child.closed) return;
    this.markBaselineChildrenClosed(childId);
    child.closed = true;
  }

  private markBaselineChildrenClosed(parentId: string): void {
    for (const child of this.childrenByParent.get(parentId) ?? []) {
      this.markBaselineChildClosed(child.id);
    }
  }

  private closeChildrenOnShutdown(parentId: string): void {
    for (const child of this.childrenByParent.get(parentId) ?? []) {
      this.closeChildrenOnShutdown(child.id);
      if (!child.opened || child.closed) continue;
      if (child.running) {
        child.running = false;
        this.context.emit({
          type: "session.turn",
          sessionId: child.id,
          turnId: `${child.id}:turn:${child.turnNumber}`,
          state: "canceled",
        });
      }
      this.cancelPendingToolCalls(child);
      child.pendingToolCalls.length = 0;
      child.closed = true;
      this.context.emit({ type: "session.closed", sessionId: child.id });
    }
  }
}

export function createAntigravitySubagentObserver(
  context: AcpSessionObserverContext,
): AcpSessionObserver | undefined {
  if (context.wrap && context.wrap.length > 0) return undefined;
  if (!context.launch) return undefined;
  if (!isSafeSessionId(context.nativeSessionId)) return undefined;
  const appDataDir = resolveAntigravityAppDataDir(context.launch);
  if (!appDataDir) return undefined;
  return new AntigravitySubagentObserver(context, appDataDir);
}
