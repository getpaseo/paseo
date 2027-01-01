import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ProviderLaunch,
  ProviderTimelineItem,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import type { JsonValue } from "./tool-calls.js";

const READ_CHUNK_BYTES = 256 * 1024;
const MAX_LINE_BYTES = 8 * 1024 * 1024;

export const SUBAGENT_CREATED_MARKER = "Created the following subagent:";
const MANAGE_LIST_MARKER_RE = /^You have \d+ active subagent\(s\):\r?\n/;
const TIMESTAMP_HEADER_RE = /^(?:(?:Created At|Completed At): [^\r\n]*\r?\n)+/;
const COMPLETED_AT_HEADER_RE = /^Completed At:\s*([^\r\n]+)/m;
const CREATED_AT_HEADER_RE = /^Created At:\s*([^\r\n]+)/m;
export const IDLE_NOTICE_RE = /^Subagent\s+([^\s]+)\s+has gone idle\.?$/;
export const SWARM_BOARD_MESSAGE_RE = /^\[swarm\]\s+new board message\b/;
export const SWARM_BOARD_WAKE_RE = /<SYSTEM_MESSAGE>\s*\[board\]\s+the latest message\b/;
export const SWARM_MODEL_SWITCH_RE =
  /<SYSTEM_MESSAGE>\s*(?:You switched|[^\r\n]+?\bswitched you) to the model\b/;
export const SWARM_WORKER_MARKER_RE = /<swarm_worker\b/i;
export const SWARM_WORKTREE_PATH_RE =
  /[\\/]\.gemini[\\/]antigravity-cli[\\/]worktrees[\\/][^\\/]+[\\/]swarm-/i;
export const SENDER_RE = /\bsender=([^\s\]]+)/;
const MESSAGE_TIMESTAMP_RE = /\btimestamp=([^\s\]]+)/;
const SYSTEM_MESSAGE_CONTENT_RE =
  /content=([\s\S]*?)(?:\r?\n<\/SYSTEM_MESSAGE>|<\/SYSTEM_MESSAGE>|$)/;
const USER_REQUEST_RE = /<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/;

export const createdSubagentSchema = z.object({
  conversationId: z.string().min(1),
  logAbsoluteUri: z.string().optional(),
  workspaceUris: z.array(z.string()).optional(),
});

export type CreatedSubagentRecord = z.infer<typeof createdSubagentSchema>;

const activeSubagentListSchema = z.array(
  z.object({
    conversationId: z.string().min(1),
    state: z.string().optional(),
  }),
);

const swarmAddedMemberSchema = z.object({
  conversation_id: z.string().min(1),
  name: z.string().optional(),
  model: z.string().optional(),
  model_display_name: z.string().optional(),
  workspace: z.string().optional(),
});

const swarmAddedSingleSchema = swarmAddedMemberSchema.extend({
  status: z.literal("added"),
});

const swarmAddedBatchSchema = z.object({
  status: z.literal("added").optional(),
  name: z.string().optional(),
  model: z.string().optional(),
  model_display_name: z.string().optional(),
  workspace: z.string().optional(),
  members: z.array(swarmAddedMemberSchema).optional(),
  workers: z.array(swarmAddedMemberSchema).optional(),
  added: z.array(swarmAddedMemberSchema).optional(),
  names: z.array(z.string()).optional(),
  conversation_ids: z.union([z.array(z.string()), z.record(z.string(), z.string())]).optional(),
});

export interface SwarmAddedRecord {
  conversationId: string;
  name?: string;
  model?: string;
  workspace?: string;
}

const swarmStatusMemberSchema = z.object({
  name: z.string().min(1),
  conversation_id: z.string().optional(),
  role: z.string().optional(),
  state: z.string().optional(),
  killed: z.boolean().optional(),
  model: z.string().optional(),
  model_display_name: z.string().optional(),
  workspace: z.string().optional(),
  added_by: z.string().optional(),
});

const swarmStatusSchema = z.object({
  title: z.string().optional(),
  members: z.array(swarmStatusMemberSchema),
});

export type SwarmStatusMember = z.infer<typeof swarmStatusMemberSchema>;

export interface SwarmStatusSnapshot {
  title?: string;
  members: SwarmStatusMember[];
}

export type SwarmLifecycleState = "working" | "waiting" | "stopped" | "killed";

export interface SwarmMemberDiskRecord {
  name: string;
  conversationId: string;
  role?: string;
  model?: string;
  workspace?: string;
  phase?: string;
  desiredState?: string;
  wakeMode?: string;
  killed: boolean;
  addedBy?: string;
}

export interface SwarmMembersDiskSnapshot {
  title?: string;
  members: SwarmMemberDiskRecord[];
}

export interface SwarmPlanDiskSnapshot {
  goalTitle?: string;
  goalLine?: string;
  tasks: Record<string, string>;
}

export interface RawTranscriptToolCall {
  name?: unknown;
  args?: unknown;
}

export interface RawTranscriptStep {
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

export function buildToolCallItem(params: {
  id: string;
  name: string;
  status: "running" | "completed" | "canceled" | "failed";
  detail: ProviderToolCallDetail;
  error?: JsonValue | null;
}): Extract<ProviderTimelineItem, { type: "tool_call" }> {
  const base = {
    type: "tool_call" as const,
    id: params.id,
    callId: params.id,
    name: params.name,
    detail: params.detail,
  };
  if (params.status === "failed") {
    return {
      ...base,
      status: "failed",
      error: params.error ?? { message: "Tool failed" },
    };
  }
  return { ...base, status: params.status, error: null };
}

export function omitToolCallPayload(
  item: Extract<ProviderTimelineItem, { type: "tool_call" }>,
): ProviderTimelineItem {
  return buildToolCallItem({
    id: item.id,
    name: item.name,
    status: item.status,
    detail: { type: "plain_text", label: item.name, text: "Output omitted" },
    error: item.status === "failed" ? { message: "Tool output omitted" } : null,
  });
}

export function isSafeSessionId(id: string): boolean {
  return id.length > 0 && id !== "." && id !== ".." && !/[\\/]/.test(id) && !id.includes("\0");
}

function resolveGeminiDir(home: string, geminiDirFlag: string | undefined): string {
  if (!geminiDirFlag) return path.resolve(home, ".gemini");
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
  const home = trimmedString(launch.env.HOME) ?? trimmedString(launch.env.USERPROFILE) ?? homedir();

  if (appDataDirFlag && path.isAbsolute(appDataDirFlag)) {
    return path.resolve(appDataDirFlag);
  }
  const geminiDir = resolveGeminiDir(home, geminiDirFlag);

  if (appDataDirFlag) {
    return path.resolve(geminiDir, appDataDirFlag);
  }
  if (!geminiDirFlag && launch.env.ANTIGRAVITY_HOME?.trim()) {
    return path.resolve(launch.env.ANTIGRAVITY_HOME.trim());
  }
  return path.resolve(geminiDir, "antigravity-cli");
}

export function defaultTranscriptPath(appDataDir: string, sessionId: string): string {
  return path.join(appDataDir, "brain", sessionId, ".system_generated", "logs", "transcript.jsonl");
}

export function swarmDirPath(appDataDir: string, sessionId: string): string {
  return path.join(appDataDir, "brain", sessionId, ".system_generated", "swarm");
}

export function fileUriToLocalPath(uri: string | undefined): string | null {
  if (!uri) return null;
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== "file:") return null;
    return fileURLToPath(parsed);
  } catch {
    return null;
  }
}

export function resolveChildTranscriptPath(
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

export class JsonlFileReader {
  private offset = 0;
  private pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private lastDev: number | null = null;
  private lastIno: number | null = null;

  constructor(private readonly filePath: string) {}

  async seekToEnd(): Promise<void> {
    try {
      const info = await stat(this.filePath);
      this.offset = info.size;
      this.pending = Buffer.alloc(0);
      this.lastDev = info.dev;
      this.lastIno = info.ino;
    } catch {
      // Missing transcript leaves offset at 0.
    }
  }

  async readNewLines(): Promise<string[]> {
    let info;
    try {
      info = await stat(this.filePath);
    } catch {
      return [];
    }
    if (this.hasResetFor(info)) {
      this.offset = 0;
      this.pending = Buffer.alloc(0);
    }
    this.lastDev = info.dev;
    this.lastIno = info.ino;
    if (info.size <= this.offset) return [];

    let handle;
    try {
      handle = await open(this.filePath, "r");
    } catch {
      return [];
    }
    const lines: string[] = [];
    try {
      const openInfo = await handle.stat();
      if (this.hasResetFor(openInfo)) {
        this.offset = 0;
        this.pending = Buffer.alloc(0);
      }
      this.lastDev = openInfo.dev;
      this.lastIno = openInfo.ino;
      const limit = openInfo.size;
      if (limit <= this.offset) return lines;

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
      // Return lines collected from earlier chunks rather than dropping them after advancing offset.
      return lines;
    } finally {
      await handle.close();
    }
  }

  private hasResetFor(info: { dev: number; ino: number; size: number }): boolean {
    const replaced =
      this.lastIno !== null && (info.ino !== this.lastIno || info.dev !== this.lastDev);
    return replaced || info.size < this.offset;
  }
}

export function parseRawStep(line: string): RawTranscriptStep | null {
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return parsed as RawTranscriptStep;
  } catch {
    return null;
  }
}

/** The planner tool calls of a step; entries that are not objects are dropped at this boundary. */
export function parseRawToolCalls(step: RawTranscriptStep): RawTranscriptToolCall[] {
  if (!Array.isArray(step.tool_calls)) return [];
  return step.tool_calls.filter(
    (entry): entry is RawTranscriptToolCall =>
      typeof entry === "object" && entry !== null && !Array.isArray(entry),
  );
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

export function decodeTranscriptArgs(rawArgs: unknown): JsonValue {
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

export function stripTimestampHeaders(content: string): string {
  return content.replace(TIMESTAMP_HEADER_RE, "");
}

function extractDelimitedJson(
  text: string,
  fromIndex: number,
  openChar: "{" | "[",
  closeChar: "}" | "]",
): string | null {
  const start = text.indexOf(openChar, fromIndex);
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
    } else if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return null;
}

function extractBraceJsonObject(text: string, fromIndex: number): string | null {
  return extractDelimitedJson(text, fromIndex, "{", "}");
}

function extractFirstJsonContainer(text: string): string | null {
  const brace = text.indexOf("{");
  const bracket = text.indexOf("[");
  if (bracket >= 0 && (brace < 0 || bracket < brace)) {
    return extractDelimitedJson(text, bracket, "[", "]");
  }
  return extractBraceJsonObject(text, 0);
}

export function parseCreatedSubagent(content: string): CreatedSubagentRecord | null {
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

export function parseManagedSubagentsList(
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

function toSwarmAddedRecord(
  raw: z.infer<typeof swarmAddedMemberSchema>,
  defaults?: { model?: string; workspace?: string },
): SwarmAddedRecord | null {
  if (!isSafeSessionId(raw.conversation_id)) return null;
  const name = trimmedString(raw.name);
  const model = trimmedString(raw.model_display_name ?? raw.model) ?? defaults?.model;
  const workspace = trimmedString(raw.workspace) ?? defaults?.workspace;
  return {
    conversationId: raw.conversation_id,
    ...(name ? { name } : {}),
    ...(model ? { model } : {}),
    ...(workspace ? { workspace } : {}),
  };
}

function pushSwarmAddedBatch(raw: unknown, push: (record: SwarmAddedRecord | null) => void): void {
  const batch = swarmAddedBatchSchema.safeParse(raw);
  if (!batch.success) return;
  const defaults = {
    model: trimmedString(batch.data.model_display_name ?? batch.data.model),
    workspace: trimmedString(batch.data.workspace),
  };
  const list = batch.data.members ?? batch.data.workers ?? batch.data.added;
  if (list && list.length > 0) {
    for (const entry of list) {
      push(toSwarmAddedRecord(entry, defaults));
    }
    return;
  }
  const convIds = batch.data.conversation_ids;
  if (Array.isArray(convIds)) {
    const baseName = trimmedString(batch.data.name);
    for (let i = 0; i < convIds.length; i += 1) {
      const id = convIds[i]!;
      const name =
        trimmedString(batch.data.names?.[i]) ?? (baseName ? `${baseName}-${i + 1}` : undefined);
      push(toSwarmAddedRecord({ conversation_id: id, ...(name ? { name } : {}) }, defaults));
    }
    return;
  }
  if (convIds && typeof convIds === "object") {
    for (const [name, id] of Object.entries(convIds)) {
      push(toSwarmAddedRecord({ conversation_id: id, name }, defaults));
    }
  }
}

export function parseSwarmAdded(content: string): SwarmAddedRecord[] {
  const jsonText = extractFirstJsonContainer(content);
  if (!jsonText) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch {
    return [];
  }
  const results: SwarmAddedRecord[] = [];
  const seen = new Set<string>();
  const push = (record: SwarmAddedRecord | null) => {
    if (!record || seen.has(record.conversationId)) return;
    seen.add(record.conversationId);
    results.push(record);
  };

  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const parsed = swarmAddedMemberSchema.safeParse(entry);
      if (parsed.success) push(toSwarmAddedRecord(parsed.data));
    }
    return results;
  }

  const single = swarmAddedSingleSchema.safeParse(raw);
  if (single.success) {
    push(toSwarmAddedRecord(single.data));
    return results;
  }

  pushSwarmAddedBatch(raw, push);
  return results;
}

export function parseSwarmStatusSnapshot(content: string): SwarmStatusSnapshot | null {
  const jsonText = extractBraceJsonObject(content, 0);
  if (!jsonText) return null;
  try {
    const parsed = swarmStatusSchema.safeParse(JSON.parse(jsonText));
    if (!parsed.success) return null;
    const title = trimmedString(parsed.data.title);
    return {
      ...(title ? { title } : {}),
      members: parsed.data.members,
    };
  } catch {
    return null;
  }
}

export function parseSwarmStatus(content: string): SwarmStatusMember[] | null {
  return parseSwarmStatusSnapshot(content)?.members ?? null;
}

export function parseSwarmTitled(content: string): string | null {
  const jsonText = extractBraceJsonObject(content, 0);
  if (!jsonText) return null;
  try {
    const raw = JSON.parse(jsonText) as Record<string, unknown>;
    if (typeof raw !== "object" || raw === null) return null;
    if (raw.status !== undefined && raw.status !== "titled") return null;
    return trimmedString(raw.title) ?? null;
  } catch {
    return null;
  }
}

export interface SwarmSwitchedRecord {
  names: string[];
  model?: string;
}

function extractNameEntry(entry: unknown): string | undefined {
  if (typeof entry === "string") return trimmedString(entry);
  if (typeof entry === "object" && entry !== null) {
    return trimmedString((entry as Record<string, unknown>).name);
  }
  return undefined;
}

function collectUniqueNames(raw: Record<string, unknown>, listKeys: readonly string[]): string[] {
  const names: string[] = [];
  const singleName = trimmedString(raw.name);
  if (singleName) names.push(singleName);
  for (const key of listKeys) {
    const list = raw[key];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const name = extractNameEntry(entry);
      if (name && !names.includes(name)) names.push(name);
    }
  }
  return names;
}

export function parseSwarmSwitched(content: string): SwarmSwitchedRecord | null {
  const jsonText = extractBraceJsonObject(content, 0);
  if (!jsonText) return null;
  try {
    const raw = JSON.parse(jsonText) as Record<string, unknown>;
    if (typeof raw !== "object" || raw === null || raw.status !== "switched") return null;
    const model = trimmedString(raw.model_display_name ?? raw.model);
    const names = collectUniqueNames(raw, ["names", "members"]);
    return { names, ...(model ? { model } : {}) };
  } catch {
    return null;
  }
}

export function parseSwarmKilled(content: string): string[] | null {
  const jsonText = extractBraceJsonObject(content, 0);
  if (!jsonText) return null;
  try {
    const raw = JSON.parse(jsonText) as Record<string, unknown>;
    if (typeof raw !== "object" || raw === null || raw.status !== "killed") return null;
    const names = collectUniqueNames(raw, ["names", "killed", "members"]);
    return names.length > 0 ? names : null;
  } catch {
    return null;
  }
}

export function swarmDiskMemberState(member: SwarmMemberDiskRecord): SwarmLifecycleState {
  if (member.killed || member.phase === "KILLED" || member.desiredState === "KILLED") {
    return "killed";
  }
  if (member.phase === "STOPPED" || member.desiredState === "STOPPED") {
    return "stopped";
  }
  if (member.wakeMode === "working") {
    return "working";
  }
  return "waiting";
}

export function formatSwarmSubtitle(params: {
  state: SwarmLifecycleState;
  model?: string;
  swarmTitle?: string;
}): string {
  const cleanTitle = trimmedString(params.swarmTitle);
  const clippedTitle =
    cleanTitle && cleanTitle.length > 48 ? `${cleanTitle.slice(0, 45).trimEnd()}...` : cleanTitle;
  const prefix = clippedTitle ? `Swarm: ${clippedTitle}` : "Swarm";
  const parts = [prefix, params.state, trimmedString(params.model)].filter((part): part is string =>
    Boolean(part),
  );
  return parts.join(" · ");
}

function parseSwarmMemberDiskEntry(key: string, entry: unknown): SwarmMemberDiskRecord | null {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
  const item = entry as Record<string, unknown>;
  const conversationId = trimmedString(item.conversation_id);
  if (!conversationId || !isSafeSessionId(conversationId)) return null;
  const name = trimmedString(item.name) ?? trimmedString(key);
  if (!name) return null;
  const model = trimmedString(
    item.model_display_name ?? item.applied_model ?? item.model ?? item.desired_model,
  );
  const workspace = trimmedString(item.workspace);
  const role = trimmedString(item.role);
  const phase = trimmedString(item.phase);
  const desiredState = trimmedString(item.desired_state);
  const wakeMode = trimmedString(item.wake_mode);
  const addedBy = trimmedString(item.added_by);
  const killed = item.killed === true || phase === "KILLED" || desiredState === "KILLED";
  return {
    name,
    conversationId,
    ...(role ? { role } : {}),
    ...(model ? { model } : {}),
    ...(workspace ? { workspace } : {}),
    ...(phase ? { phase } : {}),
    ...(desiredState ? { desiredState } : {}),
    ...(wakeMode ? { wakeMode } : {}),
    killed,
    ...(addedBy ? { addedBy } : {}),
  };
}

function parseSwarmMembersFileJson(raw: unknown): SwarmMembersDiskSnapshot | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const membersObj = record.members;
  if (typeof membersObj !== "object" || membersObj === null || Array.isArray(membersObj)) {
    return null;
  }
  const members: SwarmMemberDiskRecord[] = [];
  for (const [key, entry] of Object.entries(membersObj as Record<string, unknown>)) {
    const parsed = parseSwarmMemberDiskEntry(key, entry);
    if (parsed) members.push(parsed);
  }
  const title = trimmedString(record.title);
  return { ...(title ? { title } : {}), members };
}

function parseSwarmPlanFileJson(raw: unknown): SwarmPlanDiskSnapshot | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const goal =
    typeof record.goal === "object" && record.goal !== null && !Array.isArray(record.goal)
      ? (record.goal as Record<string, unknown>)
      : null;
  const tasks: Record<string, string> = {};
  if (typeof record.tasks === "object" && record.tasks !== null && !Array.isArray(record.tasks)) {
    for (const [name, task] of Object.entries(record.tasks as Record<string, unknown>)) {
      const cleanName = trimmedString(name);
      const cleanTask = trimmedString(task);
      if (cleanName && cleanTask) tasks[cleanName] = cleanTask;
    }
  }
  const goalTitle = trimmedString(goal?.title);
  const goalLine = trimmedString(goal?.line);
  return {
    ...(goalTitle ? { goalTitle } : {}),
    ...(goalLine ? { goalLine } : {}),
    tasks,
  };
}

/**
 * Caches read-only reads of `.system_generated/swarm/{members,plan}.json` by `(mtimeMs, size)`
 * so steady-state polls do a single `stat` with zero JSON parsing when nothing changed.
 */
export class SwarmDiskStateReader {
  private readonly membersPath: string;
  private readonly planPath: string;
  private membersStamp: string | null = null;
  private planStamp: string | null = null;

  constructor(appDataDir: string, sessionId: string) {
    const dir = swarmDirPath(appDataDir, sessionId);
    this.membersPath = path.join(dir, "members.json");
    this.planPath = path.join(dir, "plan.json");
  }

  async readMembersIfChanged(): Promise<SwarmMembersDiskSnapshot | null> {
    let info;
    try {
      info = await stat(this.membersPath);
    } catch {
      return null;
    }
    const stamp = `${info.mtimeMs}:${info.size}`;
    if (stamp === this.membersStamp) return null;
    try {
      const text = await readFile(this.membersPath, "utf8");
      const parsed = parseSwarmMembersFileJson(JSON.parse(text));
      if (parsed) this.membersStamp = stamp;
      return parsed;
    } catch {
      return null;
    }
  }

  async readPlanIfChanged(): Promise<SwarmPlanDiskSnapshot | null> {
    let info;
    try {
      info = await stat(this.planPath);
    } catch {
      return null;
    }
    const stamp = `${info.mtimeMs}:${info.size}`;
    if (stamp === this.planStamp) return null;
    try {
      const text = await readFile(this.planPath, "utf8");
      const parsed = parseSwarmPlanFileJson(JSON.parse(text));
      if (parsed) this.planStamp = stamp;
      return parsed;
    } catch {
      return null;
    }
  }
}

async function readTranscriptPrefix(filePath: string, maxBytes = 4096): Promise<string | null> {
  let handle;
  try {
    handle = await open(filePath, "r");
  } catch {
    return null;
  }
  try {
    const buffer = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    if (bytesRead <= 0) return null;
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

function isInternalSubagentFirstLine(firstLine: string): boolean {
  const step = parseRawStep(firstLine);
  if (!step || step.type !== "SYSTEM_MESSAGE" || typeof step.content !== "string") return false;
  if (SWARM_WORKER_MARKER_RE.test(step.content)) return true;
  if (SWARM_BOARD_MESSAGE_RE.test(extractSystemMessageBody(step.content))) return true;
  const sender = SENDER_RE.exec(step.content)?.[1];
  return sender !== undefined && sender.length > 0;
}

/**
 * Identifies Antigravity conversations that belong to internal subagents or swarm workers so
 * session import listings do not surface them as unlinked top-level sessions.
 */
export async function findInternalAntigravitySessionIds(
  appDataDir: string,
  candidates: readonly { sessionId: string; cwd?: string }[],
): Promise<Set<string>> {
  const internal = new Set<string>();
  if (candidates.length === 0) return internal;

  const candidateIds = new Set<string>();
  for (const candidate of candidates) {
    if (!isSafeSessionId(candidate.sessionId)) continue;
    if (candidate.cwd && SWARM_WORKTREE_PATH_RE.test(candidate.cwd)) {
      internal.add(candidate.sessionId);
      continue;
    }
    candidateIds.add(candidate.sessionId);
  }
  if (candidateIds.size === 0) return internal;

  const brainDir = path.join(appDataDir, "brain");
  try {
    const entries = await readdir(brainDir, { withFileTypes: true });
    const swarmDirs = entries.filter((entry) => entry.isDirectory() && isSafeSessionId(entry.name));
    await Promise.all(
      swarmDirs.map(async (entry) => {
        const membersPath = path.join(
          brainDir,
          entry.name,
          ".system_generated",
          "swarm",
          "members.json",
        );
        try {
          const text = await readFile(membersPath, "utf8");
          const snapshot = parseSwarmMembersFileJson(JSON.parse(text));
          if (!snapshot) return;
          for (const member of snapshot.members) {
            if (member.role === "coordinator") continue;
            if (candidateIds.has(member.conversationId)) {
              internal.add(member.conversationId);
            }
          }
        } catch {
          // Not a swarm coordinator directory.
        }
      }),
    );
  } catch {
    // Missing brain directory is fine.
  }

  const remaining = [...candidateIds].filter((id) => !internal.has(id));
  await Promise.all(
    remaining.map(async (sessionId) => {
      const prefix = await readTranscriptPrefix(defaultTranscriptPath(appDataDir, sessionId));
      if (!prefix) return;
      const newline = prefix.indexOf("\n");
      const firstLine = (newline >= 0 ? prefix.slice(0, newline) : prefix).trim();
      if (firstLine && isInternalSubagentFirstLine(firstLine)) {
        internal.add(sessionId);
      }
    }),
  );

  return internal;
}

export function extractUserInputText(content: string): string {
  const match = USER_REQUEST_RE.exec(content);
  return (match ? match[1]! : content).trim();
}

export function extractSystemMessageBody(content: string): string {
  const match = SYSTEM_MESSAGE_CONTENT_RE.exec(content);
  return (match ? match[1]! : content).trim();
}

export function isIncomingMessageStep(step: RawTranscriptStep): boolean {
  if (step.type !== "SYSTEM_MESSAGE" || typeof step.content !== "string") return false;
  const sender = SENDER_RE.exec(step.content)?.[1];
  return sender !== undefined && sender !== "system";
}

export function parseIsoTimestamp(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const parsed = Date.parse(raw.trim());
  return Number.isNaN(parsed) ? null : parsed;
}

export function messageTimestamp(content: unknown): number | null {
  if (typeof content !== "string") return null;
  const raw = MESSAGE_TIMESTAMP_RE.exec(content)?.[1];
  return parseIsoTimestamp(raw);
}

export function stepCompletedTimestamp(
  rawStepContent: unknown,
  stepCreatedAt: unknown,
): number | null {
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

export function isIdleFollowUpStep(
  step: RawTranscriptStep,
  idleTimestamp: number | null,
  crossed: boolean,
): boolean {
  if (idleTimestamp === null || crossed || !isIncomingMessageStep(step)) return false;
  const incomingTimestamp = messageTimestamp(step.content) ?? parseIsoTimestamp(step.created_at);
  return incomingTimestamp !== null && idleTimestamp < incomingTimestamp;
}

export function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function trimmedString(value: unknown): string | undefined {
  return isNonBlankString(value) ? value.trim() : undefined;
}

export function genericToolStatus(
  stepStatus: string | undefined,
): "completed" | "canceled" | "failed" {
  if (stepStatus === "ERROR") return "failed";
  if (stepStatus === "CANCELED") return "canceled";
  return "completed";
}
