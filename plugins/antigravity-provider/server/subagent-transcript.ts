import { open, stat } from "node:fs/promises";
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
const IDLE_NOTICE_RE = /^Subagent\s+([^\s]+)\s+has gone idle\.?$/;
const SUBAGENT_ERROR_NOTICE_RE =
  /^The subagent .*?with id "([^"]+)" encountered an error and has either stopped or failed to start execution:\s*([\s\S]*)$/;
// agy broadcasts this instead of a per-subagent idle notice when a force cancellation or a server
// restart stops every subagent of the transcript's session at once.
const ALL_STOPPED_NOTICE_RE =
  /^\[Notice\] All your subagents and background tasks have been stopped\b/;
// After a server restart, manage_subagents lists stopped subagents as "unspecified" rather than "idle".
const MANAGED_SUBAGENT_STOPPED_STATES = new Set(["idle", "unspecified"]);

export function isManagedSubagentStopped(state: string | undefined): boolean {
  return state !== undefined && MANAGED_SUBAGENT_STOPPED_STATES.has(state);
}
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
  const home = launch.env.HOME || launch.env.USERPROFILE || homedir();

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

export function extractUserInputText(content: string): string {
  const match = USER_REQUEST_RE.exec(content);
  return (match ? match[1]! : content).trim();
}

export type SubagentNotice =
  | { kind: "idle"; childId: string }
  | { kind: "failed"; childId: string; errorMessage: string }
  | { kind: "all_stopped" };

export function parseSubagentNotice(body: string): SubagentNotice | null {
  const idleMatch = IDLE_NOTICE_RE.exec(body);
  if (idleMatch?.[1]) {
    return { kind: "idle", childId: idleMatch[1] };
  }
  const errorMatch = SUBAGENT_ERROR_NOTICE_RE.exec(body);
  if (errorMatch?.[1]) {
    return {
      kind: "failed",
      childId: errorMatch[1],
      errorMessage: trimmedString(errorMatch[2]) ?? "Subagent encountered an error",
    };
  }
  if (ALL_STOPPED_NOTICE_RE.test(body)) {
    return { kind: "all_stopped" };
  }
  return null;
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

export function stepCreatedTimestamp(
  rawStepContent: unknown,
  stepCreatedAt: unknown,
): number | null {
  const fromField = parseIsoTimestamp(stepCreatedAt);
  if (fromField !== null) return fromField;
  if (typeof rawStepContent === "string") {
    const headerBlock = TIMESTAMP_HEADER_RE.exec(rawStepContent)?.[0];
    if (headerBlock) {
      const createdAt = parseIsoTimestamp(CREATED_AT_HEADER_RE.exec(headerBlock)?.[1]);
      if (createdAt !== null) return createdAt;
    }
  }
  return null;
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
