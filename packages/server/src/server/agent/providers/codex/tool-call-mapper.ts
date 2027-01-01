import type { McpToolIdentity, ToolCallTimelineItem } from "../../agent-sdk-types.js";
import {
  extractCodexShellOutput,
  normalizeToolCallStatus,
  TOOL_CALL_DIFF_MAX_CHARS,
  truncateDiffText,
} from "../tool-call-mapper-utils.js";
import { deriveCodexToolDetail, normalizeCodexFilePath } from "./tool-call-detail-parser.js";
import { isSpeakToolName } from "@getpaseo/protocol/tool-name-normalization";

interface CodexMapperOptions {
  cwd?: string | null;
}

type CodexToolCallStatus = "running" | "completed" | "failed" | "canceled";

interface CodexNormalizedToolCallEnvelope {
  callId: string;
  name: string;
  mcp?: McpToolIdentity;
  input?: unknown;
  output?: unknown;
  status?: ToolCallTimelineItem["status"];
  error?: unknown;
  metadata?: Record<string, unknown>;
  cwd?: string | null;
}

type CodexToolKind = "shell" | "read" | "write" | "edit" | "search" | "speak" | "unknown";

const CODEX_SHELL_NAMES: ReadonlySet<string> = new Set([
  "Bash",
  "shell",
  "bash",
  "exec",
  "exec_command",
  "command",
]);
const CODEX_READ_NAMES: ReadonlySet<string> = new Set(["read", "read_file"]);
const CODEX_WRITE_NAMES: ReadonlySet<string> = new Set(["write", "write_file", "create_file"]);
const CODEX_EDIT_NAMES: ReadonlySet<string> = new Set(["edit", "apply_patch", "apply_diff"]);
const CODEX_SEARCH_NAMES: ReadonlySet<string> = new Set(["search", "web_search"]);

function resolveCodexToolKind(name: string): CodexToolKind {
  if (CODEX_SHELL_NAMES.has(name)) return "shell";
  if (CODEX_READ_NAMES.has(name)) return "read";
  if (CODEX_WRITE_NAMES.has(name)) return "write";
  if (CODEX_EDIT_NAMES.has(name)) return "edit";
  if (CODEX_SEARCH_NAMES.has(name)) return "search";
  if (isSpeakToolName(name)) return "speak";
  return "unknown";
}

interface CodexResolvedToolCall {
  callId: string;
  name: string;
  mcp?: McpToolIdentity;
  toolKind: CodexToolKind;
  input: unknown;
  output: unknown;
  status: CodexToolCallStatus;
  error: unknown;
  metadata?: Record<string, unknown>;
  cwd: string | null;
}

export interface CodexMcpToolResultImage {
  data: string;
  mimeType: string;
}

interface CodexMcpToolResultImagesSplit {
  images: CodexMcpToolResultImage[];
  output: unknown;
}

function toToolCallTimelineItem(envelope: CodexResolvedToolCall): ToolCallTimelineItem {
  const name = envelope.toolKind === "speak" ? ("speak" as const) : envelope.name;
  const parsedDetail = deriveCodexToolDetail({
    name,
    input: envelope.input,
    output: envelope.output,
    cwd: envelope.cwd ?? null,
  });

  const detail: ToolCallTimelineItem["detail"] =
    envelope.toolKind === "edit" &&
    envelope.status !== "running" &&
    !hasRenderableEditDetail(parsedDetail)
      ? {
          type: "unknown",
          input: envelope.input,
          output: envelope.output,
        }
      : parsedDetail;

  if (envelope.status === "failed") {
    const exitMessage = detail.type === "shell" ? commandExitMessage(detail.exitCode) : null;
    return {
      type: "tool_call",
      callId: envelope.callId,
      name,
      ...(envelope.mcp ? { mcp: envelope.mcp } : {}),
      status: "failed",
      error: envelope.error ?? { message: exitMessage ?? "Tool call failed" },
      detail,
      ...(envelope.metadata ? { metadata: envelope.metadata } : {}),
    };
  }

  return {
    type: "tool_call",
    callId: envelope.callId,
    name,
    ...(envelope.mcp ? { mcp: envelope.mcp } : {}),
    status: envelope.status,
    error: null,
    detail,
    ...(envelope.metadata ? { metadata: envelope.metadata } : {}),
  };
}

// ---------------------------------------------------------------------------
// Thread-item parsing
// ---------------------------------------------------------------------------

interface CodexCommandExecutionItem {
  type: "commandExecution";
  id: string;
  status?: string;
  error?: unknown;
  command?: string | string[];
  cwd?: string;
  aggregatedOutput?: string | null;
  exitCode?: number | null;
}

interface CodexFileChangeItem {
  type: "fileChange";
  id: string;
  status?: string;
  error?: unknown;
  changes?: unknown;
}

interface CodexMcpToolCallItem {
  type: "mcpToolCall";
  id: string;
  status?: string;
  error?: unknown;
  tool: string;
  server?: string;
  arguments?: unknown;
  result?: unknown;
}

interface CodexWebSearchItem {
  type: "webSearch";
  id: string;
  status?: string;
  error?: unknown;
  query?: string;
  action?: unknown;
  results?: unknown[] | null;
}

interface CodexCollabAgentToolCallItem {
  type: "collabAgentToolCall";
  id: string;
  status?: string;
  error?: unknown;
  prompt?: string | null;
  tool?: string;
  receiverThreadIds?: string[];
  agentsStates?: Record<string, unknown>;
}

interface CodexSubAgentActivityItem {
  type: "subAgentActivity";
  id: string;
  kind: "started" | "interacted" | "interrupted";
  agentThreadId: string;
  agentPath: string;
}

type CodexToolThreadItem =
  | CodexCommandExecutionItem
  | CodexFileChangeItem
  | CodexMcpToolCallItem
  | CodexWebSearchItem;

type CodexThreadItem =
  | CodexToolThreadItem
  | CodexCollabAgentToolCallItem
  | CodexSubAgentActivityItem;

function isStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) {
    return false;
  }
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== "string") {
      return false;
    }
  }
  return true;
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function isNullishString(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === "string";
}

function validateCommandExecutionItem(
  item: Record<string, unknown>,
): CodexCommandExecutionItem | null {
  if (!isOptionalString(item.status) || !isOptionalString(item.cwd)) {
    return null;
  }
  const command = item.command;
  if (command !== undefined && typeof command !== "string" && !isStringArray(command)) {
    return null;
  }
  if (!isNullishString(item.aggregatedOutput)) {
    return null;
  }
  const exitCode = item.exitCode;
  if (
    exitCode !== undefined &&
    exitCode !== null &&
    (typeof exitCode !== "number" || !Number.isFinite(exitCode))
  ) {
    return null;
  }
  return item as unknown as CodexCommandExecutionItem;
}

function validateMcpToolCallItem(item: Record<string, unknown>): CodexMcpToolCallItem | null {
  if (
    !isOptionalString(item.status) ||
    typeof item.tool !== "string" ||
    item.tool.length === 0 ||
    !isOptionalString(item.server)
  ) {
    return null;
  }
  return item as unknown as CodexMcpToolCallItem;
}

function validateCollabAgentToolCallItem(
  item: Record<string, unknown>,
): CodexCollabAgentToolCallItem | null {
  if (
    !isOptionalString(item.status) ||
    !isNullishString(item.prompt) ||
    !isOptionalString(item.tool)
  ) {
    return null;
  }
  if (item.receiverThreadIds !== undefined && !isStringArray(item.receiverThreadIds)) {
    return null;
  }
  if (item.agentsStates !== undefined && !isRecord(item.agentsStates)) {
    return null;
  }
  return item as unknown as CodexCollabAgentToolCallItem;
}

function validateSubAgentActivityItem(
  item: Record<string, unknown>,
): CodexSubAgentActivityItem | null {
  const kind = item.kind;
  if (kind !== "started" && kind !== "interacted" && kind !== "interrupted") {
    return null;
  }
  if (
    typeof item.agentThreadId !== "string" ||
    item.agentThreadId.length === 0 ||
    typeof item.agentPath !== "string"
  ) {
    return null;
  }
  return item as unknown as CodexSubAgentActivityItem;
}

function parseCodexThreadItem(item: unknown): CodexThreadItem | null {
  if (!isRecord(item) || typeof item.id !== "string" || item.id.length === 0) {
    return null;
  }
  switch (item.type) {
    case "commandExecution":
      return validateCommandExecutionItem(item);
    case "fileChange":
      return isOptionalString(item.status) ? (item as unknown as CodexFileChangeItem) : null;
    case "mcpToolCall":
      return validateMcpToolCallItem(item);
    case "webSearch":
      return isOptionalString(item.status) &&
        isOptionalString(item.query) &&
        (item.results === undefined || item.results === null || Array.isArray(item.results))
        ? (item as unknown as CodexWebSearchItem)
        : null;
    case "collabAgentToolCall":
      return validateCollabAgentToolCallItem(item);
    case "subAgentActivity":
      return validateSubAgentActivityItem(item);
    default:
      return null;
  }
}

function unwrapShellCommand(command: string): string {
  const trimmed = command.trim();
  const unix = trimmed.match(/^(?:(?:\/[^/\s]+)*\/)?(?:zsh|bash|sh)\s+-(?:lc|c)\s+([\s\S]+)$/);
  if (unix?.[1]) return stripMatchingEdgeQuotes(unix[1].trim());

  const windows = trimmed.match(
    /^(?:"[^"]*\\)?(?:pwsh|powershell|cmd)(?:\.exe)?"?(?:\s+-[A-Za-z]+(?:\s+[^-\s][^\s]*)?)*\s+(?:-Command|-c|\/c)\s+([\s\S]+)$/i,
  );
  return windows?.[1] ? stripMatchingEdgeQuotes(windows[1].trim()) : trimmed;
}

function stripMatchingEdgeQuotes(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function isWindowsShellCommand(command: string): boolean {
  const normalized = command.replace(/^["']|["']$/g, "");
  return /(?:^|\\)(?:pwsh|powershell|cmd)(?:\.exe)?$/i.test(normalized);
}

export function normalizeCommandExecutionCommand(value: unknown): string | undefined {
  if (typeof value === "string") {
    const normalized = unwrapShellCommand(value);
    return normalized.length > 0 ? normalized : undefined;
  }
  if (!Array.isArray(value)) {
    return undefined;
  }
  const parts: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const entry = value[i];
    if (typeof entry === "string") {
      const trimmed = entry.trim();
      if (trimmed.length > 0) {
        parts.push(trimmed);
      }
    }
  }
  if (parts.length === 0) {
    return undefined;
  }
  if (parts.length >= 3 && (parts[1] === "-lc" || parts[1] === "-c")) {
    const unwrapped = parts[2]?.trim();
    return unwrapped && unwrapped.length > 0 ? unwrapped : undefined;
  }
  if (
    parts.length >= 3 &&
    isWindowsShellCommand(parts[0] ?? "") &&
    /^(-command|-c|\/c)$/i.test(parts[1] ?? "")
  ) {
    const unwrapped = parts.slice(2).join(" ").trim();
    return unwrapped.length > 0 ? stripMatchingEdgeQuotes(unwrapped) : undefined;
  }
  return parts.join(" ");
}

function isAsciiWhitespace(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13);
}

function skipLeadingWhitespace(text: string, start: number, end: number): number {
  let i = start;
  while (i < end) {
    const code = text.charCodeAt(i);
    if (isAsciiWhitespace(code)) {
      i += 1;
      continue;
    }
    if (code >= 128) {
      const trimmedLen = text.slice(i, end).trimStart().length;
      return end - trimmedLen;
    }
    break;
  }
  return i;
}

function skipTrailingWhitespace(text: string, start: number, end: number): number {
  let i = end;
  while (i > start) {
    const code = text.charCodeAt(i - 1);
    if (isAsciiWhitespace(code)) {
      i -= 1;
      continue;
    }
    if (code >= 128) {
      const trimmedLen = text.slice(start, i).trimEnd().length;
      return start + trimmedLen;
    }
    break;
  }
  return i;
}

function looksLikeUnifiedDiff(text: string): boolean {
  const start = skipLeadingWhitespace(text, 0, text.length);
  if (start >= text.length) {
    return false;
  }
  return (
    text.startsWith("diff --git", start) ||
    text.startsWith("@@", start) ||
    text.startsWith("--- ", start) ||
    text.startsWith("+++ ", start)
  );
}

interface CodexApplyPatchDirective {
  kind: "add" | "update" | "delete";
  path: string;
}

const ADD_FILE_PREFIX = "*** Add File:";
const UPDATE_FILE_PREFIX = "*** Update File:";
const DELETE_FILE_PREFIX = "*** Delete File:";
const BEGIN_PATCH_MARKER = "*** Begin Patch";
const END_PATCH_MARKER = "*** End Patch";
const END_OF_FILE_MARKER = "*** End of File";
const MOVE_TO_PREFIX = "*** Move to:";
const NO_NEWLINE_MARKER = "\\ No newline at end of file";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCodexApplyPatchDirectiveAt(
  text: string,
  p: number,
  end: number,
): CodexApplyPatchDirective | null {
  const rem = end - p;
  if (rem >= ADD_FILE_PREFIX.length && text.startsWith(ADD_FILE_PREFIX, p)) {
    return { kind: "add", path: text.slice(p + ADD_FILE_PREFIX.length, end).trim() };
  }
  if (rem >= UPDATE_FILE_PREFIX.length && text.startsWith(UPDATE_FILE_PREFIX, p)) {
    return { kind: "update", path: text.slice(p + UPDATE_FILE_PREFIX.length, end).trim() };
  }
  if (rem >= DELETE_FILE_PREFIX.length && text.startsWith(DELETE_FILE_PREFIX, p)) {
    return { kind: "delete", path: text.slice(p + DELETE_FILE_PREFIX.length, end).trim() };
  }
  return null;
}

function hasCodexApplyPatchDirectiveAt(text: string, p: number, end: number): boolean {
  const rem = end - p;
  return (
    (rem >= ADD_FILE_PREFIX.length && text.startsWith(ADD_FILE_PREFIX, p)) ||
    (rem >= UPDATE_FILE_PREFIX.length && text.startsWith(UPDATE_FILE_PREFIX, p)) ||
    (rem >= DELETE_FILE_PREFIX.length && text.startsWith(DELETE_FILE_PREFIX, p))
  );
}

function isCodexPatchControlLineAt(text: string, p: number, end: number): boolean {
  const trimmedEnd = skipTrailingWhitespace(text, p, end);
  const len = trimmedEnd - p;
  if (len === BEGIN_PATCH_MARKER.length && text.startsWith(BEGIN_PATCH_MARKER, p)) {
    return true;
  }
  if (len === END_PATCH_MARKER.length && text.startsWith(END_PATCH_MARKER, p)) {
    return true;
  }
  if (len === END_OF_FILE_MARKER.length && text.startsWith(END_OF_FILE_MARKER, p)) {
    return true;
  }
  if (len >= MOVE_TO_PREFIX.length && text.startsWith(MOVE_TO_PREFIX, p)) {
    return true;
  }
  return false;
}

export function extractPatchPrimaryFilePath(patch: string): string | undefined {
  const len = patch.length;
  let start = 0;
  while (start <= len) {
    const nl = patch.indexOf("\n", start);
    const lineEnd = nl === -1 ? len : nl;
    const end =
      nl !== -1 && lineEnd > start && patch.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
    const p = skipLeadingWhitespace(patch, start, end);
    if (p < end && patch.charCodeAt(p) === 42) {
      const directive = parseCodexApplyPatchDirectiveAt(patch, p, end);
      if (directive && directive.path.length > 0) {
        return directive.path;
      }
    }
    if (nl === -1) break;
    start = nl + 1;
  }
  return undefined;
}

export function looksLikeCodexApplyPatch(text: string): boolean {
  const len = text.length;
  const firstNonWs = skipLeadingWhitespace(text, 0, len);
  if (firstNonWs >= len) {
    return false;
  }
  if (text.startsWith(BEGIN_PATCH_MARKER, firstNonWs)) {
    return true;
  }
  let start = 0;
  while (start <= len) {
    const nl = text.indexOf("\n", start);
    const lineEnd = nl === -1 ? len : nl;
    const end =
      nl !== -1 && lineEnd > start && text.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
    const p = skipLeadingWhitespace(text, start, end);
    if (p < end && text.charCodeAt(p) === 42 && hasCodexApplyPatchDirectiveAt(text, p, end)) {
      return true;
    }
    if (nl === -1) break;
    start = nl + 1;
  }
  return false;
}

function normalizeDiffHeaderPath(rawPath: string): string {
  return rawPath.trim().replace(/^["']+|["']+$/g, "");
}

const PATCH_LINE_SKIP = 0;
const PATCH_LINE_BODY = 1;
const PATCH_LINE_DIRECTIVE = 2;

function classifyCodexPatchLine(text: string, start: number, end: number): number {
  if (start >= end) {
    return PATCH_LINE_SKIP;
  }
  const c0 = text.charCodeAt(start);
  if (c0 === 43 || c0 === 45) {
    return PATCH_LINE_BODY;
  }
  if (c0 === 64 && end - start >= 2 && text.charCodeAt(start + 1) === 64) {
    return PATCH_LINE_BODY;
  }
  if (
    c0 === 92 &&
    end - start >= NO_NEWLINE_MARKER.length &&
    text.startsWith(NO_NEWLINE_MARKER, start)
  ) {
    return PATCH_LINE_BODY;
  }
  const p = skipLeadingWhitespace(text, start, end);
  if (p < end && text.charCodeAt(p) === 42) {
    if (hasCodexApplyPatchDirectiveAt(text, p, end)) {
      return PATCH_LINE_DIRECTIVE;
    }
    if (isCodexPatchControlLineAt(text, p, end)) {
      return PATCH_LINE_SKIP;
    }
  }
  return c0 === 32 ? PATCH_LINE_BODY : PATCH_LINE_SKIP;
}

function appendCodexDirectiveHeader(
  output: string[],
  text: string,
  start: number,
  end: number,
): boolean {
  const p = skipLeadingWhitespace(text, start, end);
  const directive = parseCodexApplyPatchDirectiveAt(text, p, end);
  if (!directive) {
    return false;
  }
  const path = normalizeDiffHeaderPath(directive.path);
  if (path.length === 0) {
    return false;
  }
  if (output.length > 0 && output[output.length - 1] !== "") {
    output.push("");
  }
  const left = directive.kind === "add" ? "/dev/null" : `a/${path}`;
  const right = directive.kind === "delete" ? "/dev/null" : `b/${path}`;
  output.push(`diff --git a/${path} b/${path}`, `--- ${left}`, `+++ ${right}`);
  return true;
}

export function codexApplyPatchToUnifiedDiff(text: string): string {
  const len = text.length;
  const output: string[] = [];
  let sawDiffContent = false;
  let chunkStart = -1;
  let chunkEnd = -1;
  let start = 0;

  while (start <= len) {
    const nl = text.indexOf("\n", start);
    const lineEnd = nl === -1 ? len : nl;
    const hasCr = nl !== -1 && lineEnd > start && text.charCodeAt(lineEnd - 1) === 13;
    const end = hasCr ? lineEnd - 1 : lineEnd;
    const lineKind = classifyCodexPatchLine(text, start, end);

    if (lineKind === PATCH_LINE_BODY) {
      sawDiffContent = true;
      if (!hasCr) {
        if (chunkStart === -1) chunkStart = start;
        chunkEnd = end;
      } else {
        if (chunkStart !== -1) {
          output.push(text.slice(chunkStart, chunkEnd));
          chunkStart = -1;
        }
        output.push(text.slice(start, end));
      }
    } else {
      if (chunkStart !== -1) {
        output.push(text.slice(chunkStart, chunkEnd));
        chunkStart = -1;
      }
      if (
        lineKind === PATCH_LINE_DIRECTIVE &&
        appendCodexDirectiveHeader(output, text, start, end)
      ) {
        sawDiffContent = true;
      }
    }

    if (nl === -1) break;
    start = nl + 1;
  }

  if (chunkStart !== -1) {
    output.push(text.slice(chunkStart, chunkEnd));
  }
  if (!sawDiffContent) {
    return text;
  }

  const normalized = output.join("\n").trim();
  return normalized.length > 0 ? normalized : text;
}

export function contentToDeletionDiff(filePath: string, content: string): string {
  const header = `diff --git a/${filePath} b/${filePath}\n--- a/${filePath}\n+++ /dev/null`;
  if (content.length === 0) {
    return header;
  }

  let effectiveLen = content.length;
  if (content.charCodeAt(effectiveLen - 1) === 10) {
    effectiveLen -= 1;
    if (effectiveLen > 0 && content.charCodeAt(effectiveLen - 1) === 13) {
      effectiveLen -= 1;
    }
  }

  if (content.indexOf("\r") === -1) {
    let lineCount = 1;
    let pos = 0;
    while (pos < effectiveLen) {
      const nl = content.indexOf("\n", pos);
      if (nl === -1 || nl >= effectiveLen) break;
      lineCount += 1;
      pos = nl + 1;
    }
    const body =
      effectiveLen === content.length
        ? content.replaceAll("\n", "\n-")
        : content.slice(0, effectiveLen).replaceAll("\n", "\n-");
    return `${header}\n@@ -1,${lineCount} +0,0 @@\n-${body}`;
  }

  const output: string[] = [header, ""];
  let lineCount = 0;
  let start = 0;
  while (start <= effectiveLen) {
    const nl = content.indexOf("\n", start);
    const hasNl = nl !== -1 && nl < effectiveLen;
    const lineEnd = hasNl ? nl : effectiveLen;
    const end =
      hasNl && lineEnd > start && content.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
    output.push(`-${content.slice(start, end)}`);
    lineCount += 1;
    if (!hasNl) break;
    start = nl + 1;
  }
  output[1] = `@@ -1,${lineCount} +0,0 @@`;
  return output.join("\n");
}

function classifyDiffLikeText(
  text: string,
): { isDiff: true; text: string } | { isDiff: false; text: string } {
  if (looksLikeUnifiedDiff(text)) {
    return { isDiff: true, text };
  }
  if (looksLikeCodexApplyPatch(text)) {
    return { isDiff: true, text: codexApplyPatchToUnifiedDiff(text) };
  }
  return { isDiff: false, text };
}

function asEditTextFields(text: string | undefined): { unifiedDiff?: string; newString?: string } {
  if (typeof text !== "string" || text.length === 0) {
    return {};
  }
  const classified = classifyDiffLikeText(text);
  if (classified.isDiff) {
    return { unifiedDiff: truncateDiffText(classified.text) };
  }
  return { newString: text };
}

function findToolCallEditPatchText(input: Record<string, unknown>): string | undefined {
  return (
    (typeof input.patch === "string" && input.patch) ||
    (typeof input.diff === "string" && input.diff) ||
    (typeof input.unified_diff === "string" && input.unified_diff) ||
    (typeof input.unifiedDiff === "string" && input.unifiedDiff) ||
    (typeof input.content === "string" && input.content) ||
    undefined
  );
}

function findToolCallEditInputPath(
  input: Record<string, unknown>,
  patchText: string,
): string | undefined {
  return (
    (typeof input.path === "string" && input.path.trim().length > 0 ? input.path : undefined) ||
    (typeof input.file_path === "string" && input.file_path.trim().length > 0
      ? input.file_path
      : undefined) ||
    (typeof input.filePath === "string" && input.filePath.trim().length > 0
      ? input.filePath
      : undefined) ||
    extractPatchPrimaryFilePath(patchText)
  );
}

function normalizeToolCallEditRecordInput(input: Record<string, unknown>): unknown {
  const candidatePatchText = findToolCallEditPatchText(input);
  if (!candidatePatchText) {
    return input;
  }

  const textFields = asEditTextFields(candidatePatchText);
  const rawPath = findToolCallEditInputPath(input, candidatePatchText);

  const {
    patch: _patch,
    diff: _diff,
    unified_diff: _unifiedDiffSnake,
    unifiedDiff: _unifiedDiffCamel,
    ...rest
  } = input;

  const normalized: Record<string, unknown> = {
    ...rest,
    ...(rawPath ? { path: rawPath } : {}),
    ...(textFields.unifiedDiff ? { patch: textFields.unifiedDiff } : {}),
    ...(textFields.newString ? { content: textFields.newString } : {}),
  };

  if (textFields.unifiedDiff && "content" in normalized) {
    delete normalized.content;
  }

  return normalized;
}

function normalizeToolCallEditInput(input: unknown): unknown {
  if (typeof input === "string") {
    const textFields = asEditTextFields(input);
    const path = extractPatchPrimaryFilePath(input);
    return {
      ...(path ? { path } : {}),
      ...(textFields.unifiedDiff ? { patch: textFields.unifiedDiff } : {}),
      ...(textFields.newString ? { content: textFields.newString } : {}),
    };
  }
  if (!isRecord(input)) {
    return input;
  }
  return normalizeToolCallEditRecordInput(input);
}

function asEditFileOutputFields(text: string | undefined): { patch?: string; content?: string } {
  if (typeof text !== "string" || text.length === 0) {
    return {};
  }
  const classified = classifyDiffLikeText(text);
  if (classified.isDiff) {
    return { patch: truncateDiffText(classified.text) };
  }
  return { content: text };
}

function hasRenderableEditDetail(detail: ToolCallTimelineItem["detail"]): boolean {
  if (detail.type !== "edit") {
    return true;
  }
  return (
    (typeof detail.unifiedDiff === "string" && detail.unifiedDiff.trim().length > 0) ||
    (typeof detail.newString === "string" && detail.newString.trim().length > 0) ||
    (typeof detail.oldString === "string" && detail.oldString.trim().length > 0)
  );
}

function readStatus(value: unknown): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  return typeof value.status === "string" ? value.status : undefined;
}

export function normalizeCollabAgentChildStatus(
  status: string,
  tool?: string,
): ToolCallTimelineItem["status"] {
  const normalized = status.trim().toLowerCase();
  switch (normalized) {
    case "error":
    case "errored":
      return tool === "wait" || tool === "closeAgent" ? "failed" : "running";
    case "running":
    case "pendinginit":
      return tool === "closeAgent" ? "canceled" : "running";
    case "shutdown":
      return "canceled";
    case "notfound":
      return "failed";
    default:
      return normalizeToolCallStatus(status, null, null);
  }
}

function resolveCollabAgentStatus(
  item: CodexCollabAgentToolCallItem,
): ToolCallTimelineItem["status"] {
  if (item.error !== undefined && item.error !== null) {
    return "failed";
  }

  const parentStatus = normalizeToolCallStatus(item.status, null, null);
  if (parentStatus === "failed") {
    return "failed";
  }

  // Sending input completes the submission, not the child's new turn.
  if (item.tool === "sendInput") {
    return parentStatus;
  }

  const states = item.agentsStates;
  if (states) {
    let hasChild = false;
    let hasCanceled = false;
    let allCompleted = true;
    for (const key in states) {
      if (!Object.prototype.hasOwnProperty.call(states, key)) {
        continue;
      }
      const rawStatus = readStatus(states[key]);
      if (typeof rawStatus !== "string" || rawStatus.trim().length === 0) {
        continue;
      }
      hasChild = true;
      const normalized = normalizeCollabAgentChildStatus(rawStatus, item.tool);
      if (normalized === "failed") {
        return "failed";
      }
      if (normalized === "canceled") {
        hasCanceled = true;
      } else if (normalized !== "completed") {
        allCompleted = false;
      }
    }
    if (hasCanceled) {
      return "canceled";
    }
    if (hasChild) {
      return allCompleted ? "completed" : "running";
    }
  }

  return parentStatus;
}

function buildMcpToolName(server: string | undefined, tool: string): string {
  const trimmedTool = tool.trim();
  if (!trimmedTool) {
    return "tool";
  }

  const trimmedServer = typeof server === "string" ? server.trim() : "";
  if (trimmedServer.length > 0) {
    return `${trimmedServer}.${trimmedTool}`;
  }

  return trimmedTool;
}

function readMcpImageContent(block: unknown): CodexMcpToolResultImage | null {
  if (!isRecord(block)) {
    return null;
  }
  if (block.type !== "image") {
    return null;
  }
  if (typeof block.data !== "string" || typeof block.mimeType !== "string") {
    return null;
  }
  return {
    data: block.data,
    mimeType: block.mimeType,
  };
}

export function splitCodexMcpToolResultImages(result: unknown): CodexMcpToolResultImagesSplit {
  if (!isRecord(result) || !Array.isArray(result.content)) {
    return { images: [], output: result };
  }

  const images: CodexMcpToolResultImage[] = [];
  const content = result.content.map((block) => {
    const image = readMcpImageContent(block);
    if (!image) {
      return block;
    }
    images.push(image);
    return { type: "text", text: "[image]" };
  });

  if (images.length === 0) {
    return { images, output: result };
  }

  return {
    images,
    output: {
      ...result,
      content,
    },
  };
}

function toNullableObject(value: Record<string, unknown>): Record<string, unknown> | null {
  return Object.keys(value).length > 0 ? value : null;
}

function toToolCallFromNormalizedEnvelope(
  envelope: CodexNormalizedToolCallEnvelope,
): ToolCallTimelineItem | null {
  if (envelope.callId.length === 0 || envelope.name.length === 0 || !envelope.status) {
    return null;
  }
  const trimmedName = envelope.name.trim();
  if (trimmedName.length === 0) {
    return null;
  }
  return toToolCallTimelineItem({
    callId: envelope.callId,
    name: trimmedName,
    ...(envelope.mcp ? { mcp: envelope.mcp } : {}),
    toolKind: resolveCodexToolKind(trimmedName),
    input: envelope.input ?? null,
    output: envelope.output ?? null,
    status: envelope.status,
    error: envelope.error ?? null,
    ...(envelope.metadata ? { metadata: envelope.metadata } : {}),
    cwd: envelope.cwd ?? null,
  });
}

function mapCommandExecutionItem(item: CodexCommandExecutionItem): CodexNormalizedToolCallEnvelope {
  const command = normalizeCommandExecutionCommand(item.command);
  const parsedOutput = extractCodexShellOutput(item.aggregatedOutput ?? undefined);
  const input = toNullableObject({
    ...(command !== undefined ? { command } : {}),
    ...(item.cwd !== undefined ? { cwd: item.cwd } : {}),
  });

  const output =
    parsedOutput !== undefined || item.exitCode !== undefined
      ? {
          ...(command !== undefined ? { command } : {}),
          ...(parsedOutput !== undefined ? { output: parsedOutput } : {}),
          ...(item.exitCode !== undefined ? { exitCode: item.exitCode } : {}),
        }
      : null;

  const name = "shell";
  const error = item.error ?? null;
  const status = normalizeToolCallStatus(item.status, error, output);

  return {
    callId: item.id,
    name,
    input,
    output,
    status,
    error,
    cwd: item.cwd ?? null,
  };
}

interface CodexFileChangeEntry {
  path: string;
  kind?: string;
  diff?: string;
  movePath?: string;
}

function parseFileChangePath(
  entry: Record<string, unknown>,
  options?: CodexMapperOptions,
  fallbackPath?: string,
): string | undefined {
  const rawPath =
    (typeof entry.path === "string" && entry.path.trim().length > 0
      ? entry.path.trim()
      : undefined) ??
    (typeof entry.file_path === "string" && entry.file_path.trim().length > 0
      ? entry.file_path.trim()
      : undefined) ??
    (typeof entry.filePath === "string" && entry.filePath.trim().length > 0
      ? entry.filePath.trim()
      : undefined) ??
    (typeof fallbackPath === "string" && fallbackPath.trim().length > 0
      ? fallbackPath.trim()
      : undefined);
  if (!rawPath) {
    return undefined;
  }
  return normalizeCodexFilePath(rawPath, options?.cwd);
}

function parseFileChangeKind(entry: Record<string, unknown>): string | undefined {
  if (isRecord(entry.kind) && typeof entry.kind.type === "string") {
    return entry.kind.type;
  }
  return (
    (typeof entry.kind === "string" && entry.kind) ||
    (typeof entry.type === "string" && entry.type) ||
    undefined
  );
}

function parseFileChangeDiff(entry: Record<string, unknown>): string | undefined {
  if (typeof entry.diff === "string" && entry.diff.length > 0) return entry.diff;
  if (typeof entry.patch === "string" && entry.patch.length > 0) return entry.patch;
  if (typeof entry.unified_diff === "string" && entry.unified_diff.length > 0) {
    return entry.unified_diff;
  }
  if (typeof entry.unifiedDiff === "string" && entry.unifiedDiff.length > 0) {
    return entry.unifiedDiff;
  }
  if (typeof entry.content === "string" && entry.content.length > 0) return entry.content;
  if (typeof entry.newString === "string" && entry.newString.length > 0) return entry.newString;
  return undefined;
}

function toFileChangeEntry(
  entry: Record<string, unknown>,
  options?: CodexMapperOptions,
  fallbackPath?: string,
): CodexFileChangeEntry | null {
  const path = parseFileChangePath(entry, options, fallbackPath);
  if (!path) {
    return null;
  }
  const kind = isRecord(entry.kind) ? entry.kind : undefined;
  const movePath = entry.move_path ?? kind?.move_path;
  return {
    path,
    kind: parseFileChangeKind(entry),
    diff: parseFileChangeDiff(entry),
    movePath:
      typeof movePath === "string" ? normalizeCodexFilePath(movePath, options?.cwd) : undefined,
  };
}

function parseFileChangeEntries(
  changes: unknown,
  options?: CodexMapperOptions,
): CodexFileChangeEntry[] {
  if (!changes) {
    return [];
  }

  if (Array.isArray(changes)) {
    return changes
      .map((entry) => (isRecord(entry) ? toFileChangeEntry(entry, options) : null))
      .filter((entry): entry is CodexFileChangeEntry => entry !== null);
  }

  if (!isRecord(changes)) {
    return [];
  }

  if (Array.isArray(changes.files)) {
    return parseFileChangeEntries(changes.files, options);
  }

  const singleEntry = toFileChangeEntry(changes, options);
  if (singleEntry) {
    return [singleEntry];
  }

  return Object.entries(changes)
    .map(([path, value]) => {
      if (isRecord(value)) {
        return toFileChangeEntry(value, options, path);
      }
      if (typeof value === "string") {
        const normalizedPath = normalizeCodexFilePath(path.trim(), options?.cwd);
        if (!normalizedPath) {
          return null;
        }
        return { path: normalizedPath, diff: value };
      }
      return null;
    })
    .filter((entry): entry is CodexFileChangeEntry => entry !== null);
}

function resolveFileChangeTextFields(file: CodexFileChangeEntry | undefined): {
  unifiedDiff?: string;
  newString?: string;
} {
  if (!file) {
    return {};
  }
  const isDelete = file.kind === "delete";
  if (isDelete && file.diff) {
    const classified = classifyDiffLikeText(file.diff);
    if (classified.isDiff) {
      return { unifiedDiff: truncateDiffText(classified.text) };
    }
    return { unifiedDiff: truncateDiffText(contentToDeletionDiff(file.path, file.diff)) };
  }
  if (isDelete && !file.diff) {
    return { unifiedDiff: contentToDeletionDiff(file.path, "") };
  }
  return asEditTextFields(file.diff);
}

function fileChangeToUnifiedDiff(file: CodexFileChangeEntry): string {
  // Codex formats a content-preserving move as a notice, not added file text.
  const isMoveOnlyNotice = file.movePath && file.diff?.startsWith("\n\nMoved to: ");
  const { unifiedDiff, newString } = isMoveOnlyNotice ? {} : resolveFileChangeTextFields(file);
  if (!unifiedDiff && !newString) {
    if (file.kind === "add") {
      return [
        `diff --git a/${file.path} b/${file.path}`,
        "--- /dev/null",
        `+++ b/${file.path}`,
      ].join("\n");
    }
    return file.movePath
      ? [
          `diff --git a/${file.path} b/${file.movePath}`,
          `rename from ${file.path}`,
          `rename to ${file.movePath}`,
        ].join("\n")
      : "";
  }
  if (unifiedDiff?.startsWith("diff --git")) {
    return unifiedDiff.replace(/\r?\n$/, "");
  }
  const destination = file.movePath ?? file.path;
  const header = `diff --git a/${file.path} b/${destination}`;
  if (unifiedDiff?.startsWith("--- ")) {
    return `${header}\n${unifiedDiff.replace(/\r?\n$/, "")}`;
  }
  const left = file.kind === "add" ? "/dev/null" : `a/${file.path}`;
  const right = file.kind === "delete" ? "/dev/null" : `b/${destination}`;
  const lines = [header, `--- ${left}`, `+++ ${right}`];
  if (unifiedDiff) {
    lines.push(unifiedDiff.replace(/\r?\n$/, ""));
  } else if (newString) {
    const contentLines = newString.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
    lines.push(`@@ -0,0 +1,${contentLines.length} @@`);
    for (const line of contentLines) lines.push(`+${line}`);
  }
  return lines.join("\n");
}

function splitFileDiffPreview(diff: string): { header: string; body: string } {
  const hunk = diff.indexOf("\n@@");
  const bodyStart = hunk < 0 ? -1 : diff.indexOf("\n", hunk + 1);
  return bodyStart < 0
    ? { header: diff, body: "" }
    : { header: diff.slice(0, bodyStart + 1), body: diff.slice(bodyStart + 1) };
}

export function fileChangesToPreview(files: CodexFileChangeEntry[]): {
  filePath: string | undefined;
  unifiedDiff: string;
} {
  const diffs = files
    .map((file) => ({ filePath: file.path, diff: fileChangeToUnifiedDiff(file) }))
    .filter((file) => file.diff.length > 0);
  const filePath = diffs[0]?.filePath ?? files[0]?.path;
  const combined = diffs.map((file) => file.diff).join("\n\n");
  if (combined.length <= TOOL_CALL_DIFF_MAX_CHARS) return { filePath, unifiedDiff: combined };

  const marker = "\n...[truncated]";
  const omittedNotice = (count: number) =>
    count > 0 ? `\n\n...[${count} more files omitted]` : "";
  const previews = diffs.map((file) => splitFileDiffPreview(file.diff));
  const visible: typeof previews = [];
  let minimumSize = 0;
  for (const preview of previews) {
    // Keep whole labels and a useful body excerpt, or explicitly omit the file.
    const required =
      preview.header.length + Math.max(marker.length, Math.min(80, preview.body.length));
    const nextSize = minimumSize + required + (visible.length > 0 ? 2 : 0);
    if (
      nextSize + omittedNotice(previews.length - visible.length - 1).length >
      TOOL_CALL_DIFF_MAX_CHARS
    )
      break;
    visible.push(preview);
    minimumSize = nextSize;
  }
  const omitted = omittedNotice(previews.length - visible.length);
  const headersSize = visible.reduce((size, preview) => size + preview.header.length, 0);
  const bodyBudget = Math.floor(
    (TOOL_CALL_DIFF_MAX_CHARS -
      headersSize -
      Math.max(0, visible.length - 1) * 2 -
      omitted.length) /
      Math.max(1, visible.length),
  );
  const unifiedDiff =
    visible
      .map(
        ({ header, body }) =>
          header +
          (body.length <= bodyBudget ? body : body.slice(0, bodyBudget - marker.length) + marker),
      )
      .join("\n\n") + omitted;
  return { filePath, unifiedDiff };
}

function mapFileChangeItem(
  item: CodexFileChangeItem,
  options?: CodexMapperOptions,
): CodexNormalizedToolCallEnvelope {
  const files = parseFileChangeEntries(item.changes, options);

  const inputBase =
    files.length > 0
      ? {
          files: files.map((file) => ({
            path: file.path,
            ...(file.kind !== undefined ? { kind: file.kind } : {}),
          })),
        }
      : {};

  const output = toNullableObject(
    files.length > 0
      ? {
          files: files.map((file) => ({
            path: file.path,
            ...(file.kind !== undefined ? { kind: file.kind } : {}),
            ...(file.kind === "delete"
              ? { patch: resolveFileChangeTextFields(file).unifiedDiff }
              : asEditFileOutputFields(file.diff)),
          })),
        }
      : {},
  );

  const name = "apply_patch";
  const error = item.error ?? null;
  const status = normalizeToolCallStatus(item.status, error, output);
  const firstFile = files[0];
  const preview = files.length > 1 ? fileChangesToPreview(files) : undefined;
  const filePath = preview?.filePath ?? firstFile?.path;
  const textFields = preview
    ? { unifiedDiff: preview.unifiedDiff }
    : resolveFileChangeTextFields(firstFile);
  const hasTextFields = Boolean(textFields.unifiedDiff || textFields.newString);
  const input = toNullableObject({
    ...inputBase,
    ...(filePath && hasTextFields ? { path: filePath } : {}),
    ...(hasTextFields && textFields.unifiedDiff ? { patch: textFields.unifiedDiff } : {}),
    ...(hasTextFields && textFields.newString ? { content: textFields.newString } : {}),
  });

  return {
    callId: item.id,
    name,
    input,
    output,
    status,
    error,
    cwd: options?.cwd ?? null,
  };
}

function mapMcpToolCallItem(
  item: CodexMcpToolCallItem,
  options?: CodexMapperOptions,
): CodexNormalizedToolCallEnvelope | null {
  const tool = item.tool.trim();
  if (!tool) {
    return null;
  }
  const name = buildMcpToolName(item.server, tool);
  const server = item.server?.trim();
  const input = item.arguments ?? null;
  const { output } = splitCodexMcpToolResultImages(item.result ?? null);
  const error = item.error ?? null;
  const status = normalizeToolCallStatus(item.status, error, output);

  return {
    callId: item.id,
    name,
    ...(server ? { mcp: { server, tool } } : {}),
    input,
    output,
    status,
    error,
    cwd: options?.cwd ?? null,
  };
}

function mapWebSearchItem(item: CodexWebSearchItem): CodexNormalizedToolCallEnvelope {
  const input = item.query !== undefined ? { query: item.query } : null;
  const action = item.action ?? null;
  // Standalone web search reports its hits out of band, beside the action.
  const output = item.results ? { action, results: item.results } : action;
  const name = "web_search";
  const error = item.error ?? null;
  const status = normalizeToolCallStatus(item.status ?? "completed", error, action);

  return {
    callId: item.id,
    name,
    input,
    output,
    status,
    error,
    cwd: null,
  };
}

function mapCollabAgentToolCallItem(item: CodexCollabAgentToolCallItem): ToolCallTimelineItem {
  const status = resolveCollabAgentStatus(item);
  const detail: ToolCallTimelineItem["detail"] = {
    type: "sub_agent",
    subAgentType: "Sub-agent",
    ...(item.prompt ? { description: item.prompt } : {}),
    // COMPAT(subagent-log): remove after 2027-04-30.
    log: "",
    actions: [],
  };

  if (status === "failed") {
    return {
      type: "tool_call",
      callId: item.id,
      name: "Sub-agent",
      status,
      error: item.error ?? { message: "Sub-agent failed" },
      detail,
    };
  }

  return {
    type: "tool_call",
    callId: item.id,
    name: "Sub-agent",
    status,
    error: null,
    detail,
  };
}

function mapSubAgentActivityItem(item: CodexSubAgentActivityItem): ToolCallTimelineItem {
  let nativeName = item.agentPath;
  if (nativeName === "/root") {
    nativeName = "";
  } else if (nativeName.startsWith("/root/")) {
    nativeName = nativeName.slice("/root/".length);
  } else if (/[\\/]/.test(nativeName)) {
    nativeName = nativeName.slice(
      Math.max(nativeName.lastIndexOf("/"), nativeName.lastIndexOf("\\")) + 1,
    );
  }
  const description = nativeName;
  nativeName = nativeName
    .split("/")
    .map((segment) => segment.replace(/[_-]+/g, " ").trim())
    .filter(Boolean)
    .map((segment) => segment[0]?.toUpperCase() + segment.slice(1))
    .join(" / ");
  nativeName ||= "Sub-agent";
  return {
    type: "tool_call",
    callId: item.id,
    name: "Sub-agent",
    status: item.kind === "interrupted" ? "canceled" : "running",
    error: null,
    detail: {
      type: "sub_agent",
      subAgentType: nativeName,
      description,
      // COMPAT(subagent-log): remove after 2027-04-30.
      log: "",
      actions: [],
    },
  };
}

function mapThreadItemToNormalizedEnvelope(
  item: CodexToolThreadItem,
  options?: CodexMapperOptions,
): CodexNormalizedToolCallEnvelope | null {
  switch (item.type) {
    case "commandExecution":
      return mapCommandExecutionItem(item);
    case "fileChange":
      return mapFileChangeItem(item, options);
    case "mcpToolCall":
      return mapMcpToolCallItem(item, options);
    case "webSearch":
      return mapWebSearchItem(item);
    default: {
      const exhaustiveCheck: never = item;
      throw new Error(`Unhandled Codex thread item type: ${String(exhaustiveCheck)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function commandExitMessage(exitCode: number | null | undefined): string | null {
  if (typeof exitCode === "number" && exitCode >= 0) {
    return `Command exited with code ${exitCode}`;
  }
  return null;
}

export function mapCodexToolCallFromThreadItem(
  item: unknown,
  options?: CodexMapperOptions,
): ToolCallTimelineItem | null {
  const parsed = parseCodexThreadItem(item);
  if (!parsed) {
    return null;
  }
  if (parsed.type === "collabAgentToolCall") {
    return mapCollabAgentToolCallItem(parsed);
  }
  if (parsed.type === "subAgentActivity") {
    return mapSubAgentActivityItem(parsed);
  }
  const envelope = mapThreadItemToNormalizedEnvelope(parsed, options);
  if (!envelope) {
    return null;
  }
  return toToolCallFromNormalizedEnvelope(envelope);
}

export function mapCodexToolCallEnvelope(params: {
  callId?: string | null;
  name: string;
  input?: unknown;
  output?: unknown;
  error?: unknown;
  cwd?: string | null;
}): ToolCallTimelineItem | null {
  if (!isRecord(params)) {
    return null;
  }
  const rawName = params.name;
  if (typeof rawName !== "string" || rawName.length === 0) {
    return null;
  }
  const rawCallId = params.callId;
  if (typeof rawCallId !== "string") {
    return null;
  }

  const normalizedName = rawName.trim();
  if (normalizedName.length === 0) {
    return null;
  }
  const callId = rawCallId.trim();
  if (callId.length === 0) {
    return null;
  }
  const rawInput = params.input ?? null;
  const rawOutput = params.output ?? null;
  const rawError = params.error ?? null;
  const normalizedInput =
    normalizedName === "apply_patch" || normalizedName === "apply_diff"
      ? normalizeToolCallEditInput(rawInput)
      : rawInput;

  return toToolCallFromNormalizedEnvelope({
    callId,
    name: normalizedName,
    input: normalizedInput,
    output: rawOutput,
    error: rawError,
    status: normalizeToolCallStatus("completed", rawError, rawOutput),
    cwd: params.cwd ?? null,
  });
}
