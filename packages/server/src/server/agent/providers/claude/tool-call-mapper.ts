import type { McpToolIdentity, ToolCallTimelineItem } from "../../agent-sdk-types.js";
import { isSpeakToolName } from "@getpaseo/protocol/tool-name-normalization";
import { deriveClaudeToolDetail } from "./tool-call-detail-parser.js";

interface MapperParams {
  callId?: string | null;
  name: string;
  input?: unknown;
  output?: unknown;
  toolUseResult?: unknown;
  metadata?: Record<string, unknown>;
  /** The configured MCP servers, which decide where the server ends in a tool name. */
  mcpServerNames?: readonly string[];
}

const EMPTY_SERVER_NAMES: readonly string[] = [];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAllowedMcpServerChar(code: number): boolean {
  return (
    (code >= 97 && code <= 122) || // a-z
    (code >= 65 && code <= 90) || // A-Z
    (code >= 48 && code <= 57) || // 0-9
    code === 95 || // _
    code === 45 // -
  );
}

function matchesNormalizedServerPrefix(qualified: string, server: string): boolean {
  const serverLen = server.length;
  if (serverLen + 2 > qualified.length) return false;
  if (qualified.charCodeAt(serverLen) !== 95 || qualified.charCodeAt(serverLen + 1) !== 95) {
    return false;
  }
  for (let i = 0; i < serverLen; i++) {
    const qc = qualified.charCodeAt(i);
    const sc = server.charCodeAt(i);
    if (sc !== qc && (qc !== 95 || isAllowedMcpServerChar(sc))) {
      return false;
    }
  }
  return true;
}

/** Reads Claude's `mcp__<server>__<tool>` wire name. */
export function readClaudeMcpTool(
  toolName: string,
  serverNames: readonly string[],
): McpToolIdentity | undefined {
  if (!toolName.startsWith("mcp__")) return undefined;
  const qualified = toolName.slice("mcp__".length);
  // Claude writes characters outside this set as "_". The longest match wins, so a server whose
  // name contains the separator is not cut short.
  let bestServer: string | undefined;
  let bestLen = -1;
  for (let i = 0; i < serverNames.length; i++) {
    const server = serverNames[i];
    if (server.length <= bestLen) continue;
    if (matchesNormalizedServerPrefix(qualified, server)) {
      bestServer = server;
      bestLen = server.length;
    }
  }
  if (bestServer !== undefined) {
    const tool = qualified.slice(bestLen + 2);
    return tool ? { server: bestServer, tool } : undefined;
  }
  // Claude also loads servers of its own that the session config does not list.
  const separator = qualified.indexOf("__");
  if (separator <= 0) return undefined;
  const tool = qualified.slice(separator + 2);
  return tool ? { server: qualified.slice(0, separator), tool } : undefined;
}

type ClaudeToolCallStatus = "running" | "completed" | "failed" | "canceled";

function isClaudeToolCallStatus(value: unknown): value is ClaudeToolCallStatus {
  return value === "running" || value === "completed" || value === "failed" || value === "canceled";
}

type ClaudeToolKind =
  | "shell"
  | "read"
  | "write"
  | "edit"
  | "search"
  | "fetch"
  | "speak"
  | "unknown";

const SHELL_NAMES: ReadonlySet<string> = new Set(["Bash", "bash", "shell", "exec_command"]);
const READ_NAMES: ReadonlySet<string> = new Set(["Read", "read", "read_file", "view_file"]);
const WRITE_NAMES: ReadonlySet<string> = new Set(["Write", "write", "write_file", "create_file"]);
const EDIT_NAMES: ReadonlySet<string> = new Set([
  "Edit",
  "MultiEdit",
  "multi_edit",
  "edit",
  "apply_patch",
  "apply_diff",
  "str_replace_editor",
]);
const SEARCH_NAMES: ReadonlySet<string> = new Set([
  "WebSearch",
  "web_search",
  "search",
  "Grep",
  "grep",
  "Glob",
  "glob",
]);
const FETCH_NAMES: ReadonlySet<string> = new Set([
  "WebFetch",
  "web_fetch",
  "WebFetchTool",
  "web_fetch_tool",
  "webfetch",
]);

function resolveClaudeToolKind(name: string): ClaudeToolKind {
  if (SHELL_NAMES.has(name)) return "shell";
  if (READ_NAMES.has(name)) return "read";
  if (WRITE_NAMES.has(name)) return "write";
  if (EDIT_NAMES.has(name)) return "edit";
  if (SEARCH_NAMES.has(name)) return "search";
  if (FETCH_NAMES.has(name)) return "fetch";
  if (isSpeakToolName(name)) return "speak";
  return "unknown";
}

function resolveDetailName(toolKind: ClaudeToolKind, name: string): string {
  switch (toolKind) {
    case "shell":
      return "shell";
    case "read":
      return "read_file";
    case "write":
      return "write_file";
    case "edit":
      return "apply_patch";
    case "search":
    case "fetch":
      return name;
    case "speak":
      return "speak";
    default:
      return name;
  }
}

function validateClaudeToolCallParams(
  params: MapperParams,
  status: ClaudeToolCallStatus,
): { callId: string; name: string; metadata: Record<string, unknown> | undefined } | null {
  if (!isRecord(params) || !isClaudeToolCallStatus(status)) {
    return null;
  }
  const rawName = params.name;
  if (typeof rawName !== "string" || rawName.length === 0) {
    return null;
  }
  const rawCallId = params.callId;
  if (typeof rawCallId !== "string" || rawCallId.trim().length === 0) {
    return null;
  }
  const rawMetadata = params.metadata;
  if (rawMetadata !== undefined && !isRecord(rawMetadata)) {
    return null;
  }
  return { callId: rawCallId, name: rawName.trim(), metadata: rawMetadata };
}

function tryMapClaudePlanToolCall(
  callId: string,
  trimmedName: string,
  rawInput: unknown,
  rawMetadata: Record<string, unknown> | undefined,
  status: ClaudeToolCallStatus,
): ToolCallTimelineItem | null {
  if (!isRecord(rawInput) || typeof rawInput.plan !== "string") {
    return null;
  }
  // The permission callback and transcript tool_result describe the same call.
  // Keep its native identity so resolution updates the proposal's original position.
  return {
    type: "tool_call",
    callId,
    // Older clients suppress the pending native call while showing its approval card.
    name: status === "running" ? trimmedName : "plan_approval",
    status: status === "failed" ? "completed" : status,
    error: null,
    detail: { type: "plan", text: rawInput.plan },
    metadata: {
      ...rawMetadata,
      ...(status === "completed" || status === "failed"
        ? { approved: status === "completed" }
        : {}),
    },
  };
}

function mapClaudeToolCall(
  params: MapperParams,
  status: ClaudeToolCallStatus,
  error: unknown,
): ToolCallTimelineItem | null {
  const validated = validateClaudeToolCallParams(params, status);
  if (!validated) {
    return null;
  }
  const { callId, name: trimmedName, metadata: rawMetadata } = validated;

  if (trimmedName === "ExitPlanMode") {
    const planItem = tryMapClaudePlanToolCall(
      callId,
      trimmedName,
      params.input,
      rawMetadata,
      status,
    );
    if (planItem) {
      return planItem;
    }
  }
  const mcp = readClaudeMcpTool(trimmedName, params.mcpServerNames ?? EMPTY_SERVER_NAMES);
  const toolKind = resolveClaudeToolKind(trimmedName);
  const name = toolKind === "speak" ? "speak" : trimmedName;
  const input = params.input ?? null;
  const output = params.output ?? null;
  const detail = deriveClaudeToolDetail({
    name: resolveDetailName(toolKind, name),
    input,
    output,
    toolUseResult: status === "completed" ? params.toolUseResult : undefined,
  });

  if (status === "failed") {
    return {
      type: "tool_call",
      callId,
      name,
      ...(mcp ? { mcp } : {}),
      detail,
      ...(rawMetadata ? { metadata: rawMetadata } : {}),
      status: "failed",
      error: error ?? { message: "Tool call failed" },
    };
  }
  return {
    type: "tool_call",
    callId,
    name,
    ...(mcp ? { mcp } : {}),
    detail,
    ...(rawMetadata ? { metadata: rawMetadata } : {}),
    status,
    error: null,
  };
}

export function mapClaudeRunningToolCall(params: MapperParams): ToolCallTimelineItem | null {
  return mapClaudeToolCall(params, "running", null);
}

export function mapClaudeCompletedToolCall(params: MapperParams): ToolCallTimelineItem | null {
  return mapClaudeToolCall(params, "completed", null);
}

export function mapClaudeFailedToolCall(
  params: MapperParams & { error: unknown },
): ToolCallTimelineItem | null {
  return mapClaudeToolCall(params, "failed", params.error);
}

export function mapClaudeCanceledToolCall(params: MapperParams): ToolCallTimelineItem | null {
  return mapClaudeToolCall(params, "canceled", null);
}
