import { z } from "zod";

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

const CodexCommandValueSchema = z.union([z.string(), z.array(z.string())]);

const CodexToolCallStatusSchema = z.enum(["running", "completed", "failed", "canceled"]);
type CodexToolCallStatus = z.infer<typeof CodexToolCallStatusSchema>;

const CodexToolCallEnvelopeParamsSchema = z
  .object({
    callId: z.string().optional().nullable(),
    name: z.string().min(1),
    input: z.unknown().optional(),
    output: z.unknown().optional(),
    error: z.unknown().optional(),
  })
  .passthrough();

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

const CodexCommandExecutionItemSchema = z
  .object({
    type: z.literal("commandExecution"),
    id: z.string().min(1),
    status: z.string().optional(),
    error: z.unknown().optional(),
    command: CodexCommandValueSchema.optional(),
    cwd: z.string().optional(),
    aggregatedOutput: z.string().nullable().optional(),
    exitCode: z.number().nullable().optional(),
  })
  .passthrough();

const CodexFileChangeItemSchema = z
  .object({
    type: z.literal("fileChange"),
    id: z.string().min(1),
    status: z.string().optional(),
    error: z.unknown().optional(),
    changes: z.unknown().optional(),
  })
  .passthrough();

const CodexMcpToolCallItemSchema = z
  .object({
    type: z.literal("mcpToolCall"),
    id: z.string().min(1),
    status: z.string().optional(),
    error: z.unknown().optional(),
    tool: z.string().min(1),
    server: z.string().optional(),
    arguments: z.unknown().optional(),
    result: z.unknown().optional(),
  })
  .passthrough();

const CodexWebSearchItemSchema = z
  .object({
    type: z.literal("webSearch"),
    id: z.string().min(1),
    status: z.string().optional(),
    error: z.unknown().optional(),
    query: z.string().optional(),
    action: z.unknown().optional(),
    results: z.array(z.unknown()).nullable().optional(),
  })
  .passthrough();

const CodexCollabAgentToolCallItemSchema = z
  .object({
    type: z.literal("collabAgentToolCall"),
    id: z.string().min(1),
    status: z.string().optional(),
    error: z.unknown().optional(),
    prompt: z.string().nullish(),
    tool: z.string().optional(),
    receiverThreadIds: z.array(z.string()).optional(),
    agentsStates: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

const CodexSubAgentActivityItemSchema = z
  .object({
    type: z.literal("subAgentActivity"),
    id: z.string().min(1),
    kind: z.enum(["started", "interacted", "interrupted"]),
    agentThreadId: z.string().min(1),
    agentPath: z.string(),
  })
  .passthrough();

const CodexToolThreadItemSchema = z.discriminatedUnion("type", [
  CodexCommandExecutionItemSchema,
  CodexFileChangeItemSchema,
  CodexMcpToolCallItemSchema,
  CodexWebSearchItemSchema,
]);

const CodexThreadItemSchema = z.discriminatedUnion("type", [
  CodexCommandExecutionItemSchema,
  CodexFileChangeItemSchema,
  CodexMcpToolCallItemSchema,
  CodexWebSearchItemSchema,
  CodexCollabAgentToolCallItemSchema,
  CodexSubAgentActivityItemSchema,
]);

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
  const parts = value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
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

function looksLikeUnifiedDiff(text: string): boolean {
  const normalized = text.trimStart();
  if (!normalized) {
    return false;
  }
  return (
    normalized.startsWith("diff --git") ||
    normalized.startsWith("@@") ||
    normalized.startsWith("--- ") ||
    normalized.startsWith("+++ ")
  );
}

interface CodexApplyPatchDirective {
  kind: "add" | "update" | "delete";
  path: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCodexApplyPatchDirective(line: string): CodexApplyPatchDirective | null {
  const trimmed = line.trim();
  if (trimmed.startsWith("*** Add File:")) {
    return { kind: "add", path: trimmed.replace("*** Add File:", "").trim() };
  }
  if (trimmed.startsWith("*** Update File:")) {
    return { kind: "update", path: trimmed.replace("*** Update File:", "").trim() };
  }
  if (trimmed.startsWith("*** Delete File:")) {
    return { kind: "delete", path: trimmed.replace("*** Delete File:", "").trim() };
  }
  return null;
}

function extractPatchPrimaryFilePath(patch: string): string | undefined {
  for (const line of patch.split(/\r?\n/)) {
    const directive = parseCodexApplyPatchDirective(line);
    if (directive && directive.path.length > 0) {
      return directive.path;
    }
  }
  return undefined;
}

function looksLikeCodexApplyPatch(text: string): boolean {
  const normalized = text.trimStart();
  if (!normalized) {
    return false;
  }
  if (normalized.startsWith("*** Begin Patch")) {
    return true;
  }
  return text.split(/\r?\n/).some((line) => parseCodexApplyPatchDirective(line) !== null);
}

function normalizeDiffHeaderPath(rawPath: string): string {
  return rawPath.trim().replace(/^["']+|["']+$/g, "");
}

function codexApplyPatchToUnifiedDiff(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const output: string[] = [];
  let sawDiffContent = false;

  for (const line of lines) {
    const directive = parseCodexApplyPatchDirective(line);
    if (directive) {
      const path = normalizeDiffHeaderPath(directive.path);
      if (path.length > 0) {
        if (output.length > 0 && output[output.length - 1] !== "") {
          output.push("");
        }
        const left = directive.kind === "add" ? "/dev/null" : `a/${path}`;
        const right = directive.kind === "delete" ? "/dev/null" : `b/${path}`;
        output.push(`diff --git a/${path} b/${path}`);
        output.push(`--- ${left}`);
        output.push(`+++ ${right}`);
        sawDiffContent = true;
      }
      continue;
    }

    const trimmed = line.trim();
    if (
      trimmed === "*** Begin Patch" ||
      trimmed === "*** End Patch" ||
      trimmed === "*** End of File" ||
      trimmed.startsWith("*** Move to:")
    ) {
      continue;
    }

    if (line.startsWith("@@")) {
      output.push(line);
      sawDiffContent = true;
      continue;
    }
    if (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ")) {
      output.push(line);
      sawDiffContent = true;
      continue;
    }
    if (line.startsWith("\\ No newline at end of file")) {
      output.push(line);
      sawDiffContent = true;
      continue;
    }
  }

  if (!sawDiffContent) {
    return text;
  }

  const normalized = output.join("\n").trim();
  return normalized.length > 0 ? normalized : text;
}

function contentToDeletionDiff(filePath: string, content: string): string {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const output: string[] = [];
  output.push(`diff --git a/${filePath} b/${filePath}`);
  output.push(`--- a/${filePath}`);
  output.push(`+++ /dev/null`);
  const nonEmpty = lines.slice(0, lines.at(-1) === "" ? -1 : undefined);
  if (nonEmpty.length > 0) {
    output.push(`@@ -1,${nonEmpty.length} +0,0 @@`);
    for (const line of nonEmpty) {
      output.push(`-${line}`);
    }
  }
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

function pickFirstPatchLikeString(values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return undefined;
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
  item: z.infer<typeof CodexCollabAgentToolCallItemSchema>,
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

  const childStatuses = Object.values(item.agentsStates ?? {})
    .map(readStatus)
    .filter((status): status is string => typeof status === "string" && status.trim().length > 0)
    .map((status) => normalizeCollabAgentChildStatus(status, item.tool));

  if (childStatuses.some((status) => status === "failed")) {
    return "failed";
  }
  if (childStatuses.some((status) => status === "canceled")) {
    return "canceled";
  }
  if (childStatuses.length > 0) {
    return childStatuses.every((status) => status === "completed") ? "completed" : "running";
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
  const remainingContent: unknown[] = [];
  for (const block of result.content) {
    const image = readMcpImageContent(block);
    if (image) {
      images.push(image);
      continue;
    }
    remainingContent.push(block);
  }

  if (images.length === 0) {
    return { images, output: result };
  }

  if (remainingContent.length > 0) {
    return {
      images,
      output: {
        ...result,
        content: remainingContent,
      },
    };
  }

  const { content: _omittedContent, ...rest } = result;
  return {
    images,
    output: toNullableObject(rest),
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

function mapCommandExecutionItem(
  item: z.infer<typeof CodexCommandExecutionItemSchema>,
): CodexNormalizedToolCallEnvelope {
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
  return pickFirstPatchLikeString([
    entry.diff,
    entry.patch,
    entry.unified_diff,
    entry.unifiedDiff,
    entry.content,
    entry.newString,
  ]);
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
  item: z.infer<typeof CodexFileChangeItemSchema>,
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

interface CodexMappedThreadItemResult {
  envelope: CodexNormalizedToolCallEnvelope;
  images: CodexMcpToolResultImage[];
}

function mapMcpToolCallItem(
  item: z.infer<typeof CodexMcpToolCallItemSchema>,
  options?: CodexMapperOptions,
): CodexMappedThreadItemResult | null {
  const tool = item.tool.trim();
  if (!tool) {
    return null;
  }
  const name = buildMcpToolName(item.server, tool);
  const server = item.server?.trim();
  const input = item.arguments ?? null;
  const { images, output } = splitCodexMcpToolResultImages(item.result ?? null);
  const error = item.error ?? null;
  const status = normalizeToolCallStatus(item.status, error, item.result ?? output);

  return {
    envelope: {
      callId: item.id,
      name,
      ...(server ? { mcp: { server, tool } } : {}),
      input,
      output,
      status,
      error,
      cwd: options?.cwd ?? null,
    },
    images,
  };
}

function mapWebSearchItem(
  item: z.infer<typeof CodexWebSearchItemSchema>,
): CodexNormalizedToolCallEnvelope {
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

function mapCollabAgentToolCallItem(
  item: z.infer<typeof CodexCollabAgentToolCallItemSchema>,
): ToolCallTimelineItem {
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

function mapSubAgentActivityItem(
  item: z.infer<typeof CodexSubAgentActivityItemSchema>,
): ToolCallTimelineItem {
  const targetsParent = /^\/root\/*$/.test(item.agentPath.trim());
  let nativeName = targetsParent ? "" : item.agentPath;
  if (nativeName.startsWith("/root/")) {
    nativeName = nativeName.slice("/root/".length);
  } else if (/[\\/]/.test(nativeName)) {
    nativeName = nativeName.slice(
      Math.max(nativeName.lastIndexOf("/"), nativeName.lastIndexOf("\\")) + 1,
    );
  }
  const description = nativeName;
  // An interaction targeting the root namespace is with the parent agent.
  if (targetsParent && item.kind === "interacted") {
    nativeName = "Interacted with parent";
  } else {
    nativeName = nativeName
      .split("/")
      .map((segment) => segment.replace(/[_-]+/g, " ").trim())
      .filter(Boolean)
      .map((segment) => segment[0]?.toUpperCase() + segment.slice(1))
      .join(" / ");
    nativeName ||= "Sub-agent";
  }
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
  item: z.infer<typeof CodexToolThreadItemSchema>,
  options?: CodexMapperOptions,
): CodexMappedThreadItemResult | null {
  switch (item.type) {
    case "commandExecution":
      return { envelope: mapCommandExecutionItem(item), images: [] };
    case "fileChange":
      return { envelope: mapFileChangeItem(item, options), images: [] };
    case "mcpToolCall":
      return mapMcpToolCallItem(item, options);
    case "webSearch":
      return { envelope: mapWebSearchItem(item), images: [] };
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

export function mapCodexToolCallFromThreadItemWithImages(
  item: unknown,
  options?: CodexMapperOptions,
): { item: ToolCallTimelineItem; images: CodexMcpToolResultImage[] } | null {
  const parsed = CodexThreadItemSchema.safeParse(item);
  if (!parsed.success) {
    return null;
  }
  if (parsed.data.type === "collabAgentToolCall") {
    return { item: mapCollabAgentToolCallItem(parsed.data), images: [] };
  }
  if (parsed.data.type === "subAgentActivity") {
    return { item: mapSubAgentActivityItem(parsed.data), images: [] };
  }
  const mapped = mapThreadItemToNormalizedEnvelope(parsed.data, options);
  if (!mapped) {
    return null;
  }
  const toolCall = toToolCallFromNormalizedEnvelope(mapped.envelope);
  return toolCall ? { item: toolCall, images: mapped.images } : null;
}

export function mapCodexToolCallFromThreadItem(
  item: unknown,
  options?: CodexMapperOptions,
): ToolCallTimelineItem | null {
  return mapCodexToolCallFromThreadItemWithImages(item, options)?.item ?? null;
}

export function mapCodexToolCallEnvelope(params: {
  callId?: string | null;
  name: string;
  input?: unknown;
  output?: unknown;
  error?: unknown;
  cwd?: string | null;
}): ToolCallTimelineItem | null {
  const parsed = CodexToolCallEnvelopeParamsSchema.safeParse(params);
  if (!parsed.success) {
    return null;
  }

  const normalizedName = parsed.data.name.trim();
  if (normalizedName.length === 0) {
    return null;
  }
  const callId = typeof parsed.data.callId === "string" ? parsed.data.callId.trim() : "";
  if (callId.length === 0) {
    return null;
  }
  const normalizedInput =
    normalizedName === "apply_patch" || normalizedName === "apply_diff"
      ? normalizeToolCallEditInput(parsed.data.input ?? null)
      : (parsed.data.input ?? null);

  return toToolCallFromNormalizedEnvelope({
    callId,
    name: normalizedName,
    input: normalizedInput,
    output: parsed.data.output ?? null,
    error: parsed.data.error ?? null,
    status: normalizeToolCallStatus(
      "completed",
      parsed.data.error ?? null,
      parsed.data.output ?? null,
    ),
    cwd: params.cwd ?? null,
  });
}
