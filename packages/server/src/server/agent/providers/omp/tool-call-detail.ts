import type {
  McpToolIdentity,
  ToolCallDetail,
  ToolCallTimelineItem,
} from "../../agent-sdk-types.js";

interface BashToolInput {
  command: string;
  timeout?: number;
}

interface ReadToolInput {
  path: string;
  offset?: number;
  limit?: number;
}

interface EditToolInput {
  path: string;
  edits: Array<{
    oldText: string;
    newText: string;
  }>;
}

interface WriteToolInput {
  path: string;
  content: string;
}

interface FindToolInput {
  query: string;
  grep_keywords: string[];
  path?: string;
}

interface GrepToolInput {
  pattern: string;
  path?: string;
  glob?: string;
  ignoreCase?: boolean;
  literal?: boolean;
  context?: number;
  limit?: number;
}

interface LsToolInput {
  path?: string;
  limit?: number;
}

interface OmpToolResultObject {
  output?: string;
  stdout?: string;
  text?: string;
  content?: OmpToolResultContent[];
  exitCode?: number;
  code?: number;
  details?: OmpToolResultDetails;
}

interface OmpToolResultStructuredError {
  message: string;
}

interface OmpToolResultDetails {
  diff?: string;
  error?: string | OmpToolResultStructuredError;
  mode?: string;
  xdev?: unknown;
}

interface OmpToolResultTextContent {
  type: "text";
  text: string;
}

interface OmpToolResultUnknownContent {
  type: string;
}

type OmpToolResultContent = OmpToolResultTextContent | OmpToolResultUnknownContent;
export type OmpToolResult = string | OmpToolResultObject | null;

interface OmpBashToolCall {
  kind: "bash";
  toolName: "bash";
  args: BashToolInput;
}

interface OmpReadToolCall {
  kind: "read";
  toolName: "read";
  args: ReadToolInput;
}

interface OmpEditToolCall {
  kind: "edit";
  toolName: "edit";
  args: EditToolInput;
}

interface OmpWriteToolCall {
  kind: "write";
  toolName: "write";
  args: WriteToolInput;
}

interface OmpFindToolCall {
  kind: "find";
  toolName: "find";
  args: FindToolInput;
}

interface OmpGrepToolCall {
  kind: "grep";
  toolName: "grep";
  args: GrepToolInput;
}

interface OmpLsToolCall {
  kind: "ls";
  toolName: "ls";
  args: LsToolInput;
}

interface OmpUnknownToolCall {
  kind: "unknown";
  toolName: string;
  args: unknown;
}

export type OmpTrackedToolCall = (
  | OmpBashToolCall
  | OmpReadToolCall
  | OmpEditToolCall
  | OmpWriteToolCall
  | OmpFindToolCall
  | OmpGrepToolCall
  | OmpLsToolCall
  | OmpUnknownToolCall
) & { intent?: string };

interface ToolCallOutputSummary {
  output?: string;
  exitCode?: number | null;
}

interface XdevExecuteDetails {
  tool: string;
  mode: "execute";
  args?: unknown;
  inner?: unknown;
}

const EXIT_CODE_MESSAGE_RE = /(?:Command|Process) exited with code \d+/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function hasExtraTextBlockKeys(block: Record<string, unknown>): boolean {
  for (const key in block) {
    if (key !== "type" && key !== "text") {
      return true;
    }
  }
  return false;
}

function isValidOmpToolResultDetails(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.diff !== undefined && typeof value.diff !== "string") return false;
  const error = value.error;
  if (error !== undefined && typeof error !== "string") {
    if (!isRecord(error) || typeof error.message !== "string") return false;
  }
  return true;
}

function parseXdevExecuteDetails(value: unknown): XdevExecuteDetails | null {
  if (!isRecord(value)) return null;
  if (value.mode !== "execute" || typeof value.tool !== "string") return null;
  const tool = value.tool.trim();
  if (tool.length === 0) return null;
  return {
    tool,
    mode: "execute",
    args: value.args,
    inner: value.inner,
  };
}

function copyOptionalString<T extends object>(
  raw: Record<string, unknown>,
  out: T,
  key: keyof T & string,
): boolean {
  const value = raw[key];
  if (value !== undefined && value !== null) {
    if (typeof value !== "string") return false;
    (out as Record<string, unknown>)[key] = value;
  } else if (value === undefined && key in raw) {
    (out as Record<string, unknown>)[key] = undefined;
  }
  return true;
}

function copyOptionalNumber<T extends object>(
  raw: Record<string, unknown>,
  out: T,
  key: keyof T & string,
): boolean {
  const value = raw[key];
  if (value !== undefined && value !== null) {
    if (!isFiniteNumber(value)) return false;
    (out as Record<string, unknown>)[key] = value;
  } else if (value === undefined && key in raw) {
    (out as Record<string, unknown>)[key] = undefined;
  }
  return true;
}

function copyOptionalBoolean<T extends object>(
  raw: Record<string, unknown>,
  out: T,
  key: keyof T & string,
): boolean {
  const value = raw[key];
  if (value !== undefined && value !== null) {
    if (typeof value !== "boolean") return false;
    (out as Record<string, unknown>)[key] = value;
  } else if (value === undefined && key in raw) {
    (out as Record<string, unknown>)[key] = undefined;
  }
  return true;
}

function parseBashToolArgs(rawArgs: unknown): BashToolInput | null {
  if (!isRecord(rawArgs) || typeof rawArgs.command !== "string") return null;
  const out: BashToolInput = { command: rawArgs.command };
  return copyOptionalNumber(rawArgs, out, "timeout") ? out : null;
}

function parseReadToolArgs(rawArgs: unknown): ReadToolInput | null {
  if (!isRecord(rawArgs) || typeof rawArgs.path !== "string") return null;
  const out: ReadToolInput = { path: rawArgs.path };
  if (!copyOptionalNumber(rawArgs, out, "offset")) return null;
  if (!copyOptionalNumber(rawArgs, out, "limit")) return null;
  return out;
}

function parseWriteToolArgs(rawArgs: unknown): WriteToolInput | null {
  if (!isRecord(rawArgs)) return null;
  const path = rawArgs.path;
  const content = rawArgs.content;
  if (typeof path !== "string" || typeof content !== "string") return null;
  return { path, content };
}

function parseFindToolArgs(rawArgs: unknown): FindToolInput | null {
  if (
    !isRecord(rawArgs) ||
    typeof rawArgs.query !== "string" ||
    !Array.isArray(rawArgs.grep_keywords) ||
    !rawArgs.grep_keywords.every((item): item is string => typeof item === "string")
  ) {
    return null;
  }
  const out: FindToolInput = {
    query: rawArgs.query,
    grep_keywords: rawArgs.grep_keywords,
  };
  if (!copyOptionalString(rawArgs, out, "path")) return null;
  return out;
}

function parseGrepToolArgs(rawArgs: unknown): GrepToolInput | null {
  if (!isRecord(rawArgs) || typeof rawArgs.pattern !== "string") return null;
  const out: GrepToolInput = { pattern: rawArgs.pattern };
  if (!copyOptionalString(rawArgs, out, "path")) return null;
  if (!copyOptionalString(rawArgs, out, "glob")) return null;
  if (!copyOptionalBoolean(rawArgs, out, "ignoreCase")) return null;
  if (!copyOptionalBoolean(rawArgs, out, "literal")) return null;
  if (!copyOptionalNumber(rawArgs, out, "context")) return null;
  if (!copyOptionalNumber(rawArgs, out, "limit")) return null;
  return out;
}

function parseLsToolArgs(rawArgs: unknown): LsToolInput | null {
  if (!isRecord(rawArgs)) return null;
  const out: LsToolInput = {};
  if (!copyOptionalString(rawArgs, out, "path")) return null;
  if (!copyOptionalNumber(rawArgs, out, "limit")) return null;
  return out;
}

function parseOmpToolResultContent(rawContent: unknown): OmpToolResultContent[] | null {
  if (!Array.isArray(rawContent)) return null;
  let normalizedContent: OmpToolResultContent[] | undefined;
  for (let i = 0; i < rawContent.length; i += 1) {
    const block = rawContent[i];
    if (!isRecord(block) || typeof block.type !== "string") return null;
    if (block.type === "text" && typeof block.text === "string" && hasExtraTextBlockKeys(block)) {
      normalizedContent ??= rawContent.slice(0, i) as OmpToolResultContent[];
      normalizedContent.push({ type: "text", text: block.text });
    } else if (normalizedContent) {
      normalizedContent.push(block as unknown as OmpToolResultContent);
    }
  }
  return normalizedContent ?? (rawContent as OmpToolResultContent[]);
}

function findFirstNonEmptyLine(text: string): string | undefined {
  let start = 0;
  while (start < text.length) {
    const nl = text.indexOf("\n", start);
    const end = nl === -1 ? text.length : nl;
    const trimmed = text.slice(start, end).trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
    if (nl === -1) {
      break;
    }
    start = nl + 1;
  }
  return undefined;
}

export function parseToolResult(rawResult: unknown): OmpToolResult {
  if (rawResult === null || typeof rawResult === "string") {
    return rawResult;
  }
  if (!isRecord(rawResult)) {
    return null;
  }

  if (rawResult.output !== undefined && typeof rawResult.output !== "string") return null;
  if (rawResult.stdout !== undefined && typeof rawResult.stdout !== "string") return null;
  if (rawResult.text !== undefined && typeof rawResult.text !== "string") return null;
  if (rawResult.exitCode !== undefined && !isFiniteNumber(rawResult.exitCode)) return null;
  if (rawResult.code !== undefined && !isFiniteNumber(rawResult.code)) return null;
  if (rawResult.details !== undefined && !isValidOmpToolResultDetails(rawResult.details)) {
    return null;
  }

  const rawContent = rawResult.content;
  if (rawContent !== undefined) {
    const content = parseOmpToolResultContent(rawContent);
    if (!content) return null;
    if (content !== rawContent) {
      return { ...rawResult, content } as OmpToolResultObject;
    }
  }

  return rawResult as OmpToolResultObject;
}

export function extractTextFromToolResult(result: OmpToolResult): string | undefined {
  if (typeof result === "string") {
    return result;
  }
  if (!result) {
    return undefined;
  }

  const directText = result.output ?? result.stdout ?? result.text;
  if (directText) {
    return directText;
  }
  if (!result.content) {
    return undefined;
  }

  const textParts: string[] = [];
  for (const block of result.content) {
    if (block.type === "text" && "text" in block) {
      textParts.push(block.text);
    }
  }

  return textParts.length > 0 ? textParts.join("\n") : undefined;
}

export function toolFailureMessage(result: OmpToolResult): string {
  const error = result && typeof result !== "string" ? result.details?.error : undefined;
  const errorMessage = typeof error === "string" ? error : error?.message;
  if (errorMessage) {
    const nl = errorMessage.indexOf("\n");
    return errorMessage.slice(0, nl === -1 || nl > 240 ? 240 : nl);
  }
  const output = extractTextFromToolResult(result);
  if (output) {
    const exitMessage = EXIT_CODE_MESSAGE_RE.exec(output)?.[0];
    if (exitMessage) return exitMessage;
    const firstLine = findFirstNonEmptyLine(output);
    if (firstLine) return firstLine.slice(0, 240);
  }
  if (result && typeof result !== "string") {
    const code = result.exitCode ?? result.code;
    if (typeof code === "number") return `Tool exited with code ${code}`;
  }
  return "Tool call failed";
}

export function isOmpToolFailure(
  toolCall: OmpTrackedToolCall,
  result: OmpToolResult,
  isError: boolean,
): boolean {
  return (
    isError ||
    (toolCall.toolName === "web_search" &&
      result !== null &&
      typeof result !== "string" &&
      typeof result.details?.error === "string")
  );
}

/**
 * `intent` is the harness-level value OMP reports beside the arguments. Never derive it from
 * `rawArgs.i`: OMP copies its own `i` into `intent`, and any other `i` belongs to the tool.
 */
export function parseToolArgs(
  toolName: string,
  rawArgs: unknown,
  intent?: unknown,
): OmpTrackedToolCall {
  const toolCall = parseToolArgsByName(toolName, rawArgs);
  // Replayed session files are unvalidated, so a non-string intent is dropped here.
  return typeof intent === "string" ? { ...toolCall, intent } : toolCall;
}

export function withOmpToolIntent(
  item: ToolCallTimelineItem,
  toolCall: OmpTrackedToolCall,
): ToolCallTimelineItem {
  if (toolCall.intent === undefined) return item;
  return { ...item, metadata: { ...item.metadata, intent: toolCall.intent } };
}

function parseToolArgsByName(toolName: string, rawArgs: unknown): OmpTrackedToolCall {
  switch (toolName) {
    case "edit":
      return parseEditToolArgs(rawArgs);
    case "bash": {
      const args = parseBashToolArgs(rawArgs);
      if (args) return { kind: "bash", toolName: "bash", args };
      break;
    }
    case "read": {
      const args = parseReadToolArgs(rawArgs);
      if (args) return { kind: "read", toolName: "read", args };
      break;
    }
    case "write": {
      const args = parseWriteToolArgs(rawArgs);
      if (args) return { kind: "write", toolName: "write", args };
      break;
    }
    case "find": {
      const args = parseFindToolArgs(rawArgs);
      if (args) return { kind: "find", toolName: "find", args };
      break;
    }
    case "grep": {
      const args = parseGrepToolArgs(rawArgs);
      if (args) return { kind: "grep", toolName: "grep", args };
      break;
    }
    case "ls": {
      const args = parseLsToolArgs(rawArgs);
      if (args) return { kind: "ls", toolName: "ls", args };
      break;
    }
  }
  return { kind: "unknown", toolName, args: rawArgs ?? null };
}

/** The row and approval name of an MCP tool Paseo bridged into OMP. */
export function formatBridgedToolName(mcp: McpToolIdentity): string {
  return `${mcp.server} / ${mcp.tool}`;
}

export function resolveToolCallName(toolCall: OmpTrackedToolCall, result?: OmpToolResult): string {
  if (
    (toolCall.kind === "read" || toolCall.kind === "write") &&
    toolCall.args.path.startsWith("xd://")
  ) {
    return toolCall.args.path.slice("xd://".length).split(/[/?#]/, 1)[0] || toolCall.toolName;
  }
  if (toolCall.kind === "write" && result && typeof result !== "string") {
    const xdev = parseXdevExecuteDetails(result.details?.xdev);
    if (xdev) {
      return xdev.tool;
    }
  }

  return toolCall.toolName;
}

export function mapToolDetail(
  toolCall: OmpTrackedToolCall,
  result?: OmpToolResult,
): ToolCallDetail {
  const parsedResult = result ?? null;

  switch (toolCall.kind) {
    case "bash": {
      const summary = resolveToolCallOutput(parsedResult);
      return {
        type: "shell",
        command: toolCall.args.command,
        output: summary.output,
        exitCode: summary.exitCode,
      };
    }
    case "read":
      if (toolCall.args.path.startsWith("xd://")) {
        return {
          type: "plain_text",
          label: resolveToolCallName(toolCall),
          text: extractTextFromToolResult(parsedResult),
        };
      }
      if (/^https?:\/\//.test(toolCall.args.path)) {
        return {
          type: "fetch",
          url: toolCall.args.path,
          result: extractTextFromToolResult(parsedResult),
        };
      }
      return {
        type: "read",
        filePath: toolCall.args.path,
        content: extractTextFromToolResult(parsedResult),
        offset: toolCall.args.offset,
        limit: toolCall.args.limit,
      };
    case "edit": {
      const firstEdit = toolCall.args.edits[0];
      const unifiedDiff =
        parsedResult && typeof parsedResult !== "string" ? parsedResult.details?.diff : undefined;

      return {
        type: "edit",
        filePath: toolCall.args.path,
        oldString: firstEdit?.oldText,
        newString: firstEdit?.newText,
        unifiedDiff,
      };
    }
    case "write":
      return mapWriteToolDetail(toolCall.args, parsedResult);
    case "find":
      return mapFindToolDetail(toolCall.args, parsedResult);
    case "grep":
      return mapGrepToolDetail(toolCall.args, parsedResult);
    case "ls":
      return mapLsToolDetail(toolCall.args, parsedResult);
    default:
      return {
        type: "unknown",
        input: toolCall.args,
        output: parsedResult,
      };
  }
}

function mapWriteToolDetail(args: WriteToolInput, result: OmpToolResult): ToolCallDetail {
  if (result && typeof result !== "string" && result.details && "xdev" in result.details) {
    const xdev = parseXdevExecuteDetails(result.details.xdev);
    if (xdev) {
      return {
        type: "unknown",
        input: xdev.args ?? null,
        output: {
          ...result,
          details: xdev.inner ?? null,
        },
      };
    }

    return {
      type: "unknown",
      input: args,
      output: result,
    };
  }

  // A write to `xd://` runs a tool, not a file write. Name the invoked tool while it runs.
  if (args.path.startsWith("xd://")) {
    return {
      type: "plain_text",
      label: args.path.slice("xd://".length).split(/[/?#]/, 1)[0],
      text: extractTextFromToolResult(result),
    };
  }

  return {
    type: "write",
    filePath: args.path,
    content: args.content,
  };
}

function resolveToolCallOutput(result: OmpToolResult): ToolCallOutputSummary {
  if (typeof result === "string") {
    return { output: result };
  }
  if (!result) {
    return {};
  }

  const summary: ToolCallOutputSummary = {
    output: extractTextFromToolResult(result),
  };
  if (typeof result.exitCode === "number") {
    summary.exitCode = result.exitCode;
    return summary;
  }
  if (typeof result.code === "number") {
    summary.exitCode = result.code;
    return summary;
  }
  summary.exitCode = null;
  return summary;
}

function parseStrictEditToolArgs(rawArgs: unknown): EditToolInput | null {
  if (!isRecord(rawArgs) || typeof rawArgs.path !== "string" || !Array.isArray(rawArgs.edits)) {
    return null;
  }
  const rawEdits = rawArgs.edits;
  const edits: EditToolInput["edits"] = [];
  for (let i = 0; i < rawEdits.length; i += 1) {
    const item = rawEdits[i];
    if (!isRecord(item) || typeof item.oldText !== "string" || typeof item.newText !== "string") {
      return null;
    }
    edits.push({ oldText: item.oldText, newText: item.newText });
  }
  return { path: rawArgs.path, edits };
}

function normalizeLegacyEditArgs(rawArgs: unknown): EditToolInput | null {
  if (!isRecord(rawArgs) || typeof rawArgs.path !== "string") {
    return null;
  }
  const oldSnake = rawArgs.old_string;
  const oldCamel = rawArgs.oldString;
  const newSnake = rawArgs.new_string;
  const newCamel = rawArgs.newString;
  if (
    (oldSnake !== undefined && typeof oldSnake !== "string") ||
    (oldCamel !== undefined && typeof oldCamel !== "string") ||
    (newSnake !== undefined && typeof newSnake !== "string") ||
    (newCamel !== undefined && typeof newCamel !== "string")
  ) {
    return null;
  }

  const oldText = oldSnake ?? oldCamel;
  const newText = newSnake ?? newCamel;
  if (!oldText || newText === undefined) {
    return null;
  }

  return {
    path: rawArgs.path,
    edits: [{ oldText, newText }],
  };
}

function parseEditToolArgs(rawArgs: unknown): OmpTrackedToolCall {
  const parsed = parseStrictEditToolArgs(rawArgs);
  if (parsed) {
    return { kind: "edit", toolName: "edit", args: parsed };
  }
  const legacyArgs = normalizeLegacyEditArgs(rawArgs);
  if (legacyArgs) {
    return { kind: "edit", toolName: "edit", args: legacyArgs };
  }
  return { kind: "unknown", toolName: "edit", args: rawArgs ?? null };
}

function mapFindToolDetail(args: FindToolInput, result: OmpToolResult): ToolCallDetail {
  return {
    type: "search",
    query: args.query,
    toolName: "search",
    content: extractTextFromToolResult(result),
  };
}

function mapGrepToolDetail(args: GrepToolInput, result: OmpToolResult): ToolCallDetail {
  return {
    type: "search",
    query: args.pattern,
    toolName: "grep",
    content: extractTextFromToolResult(result),
  };
}

function mapLsToolDetail(args: LsToolInput, result: OmpToolResult): ToolCallDetail {
  return {
    type: "search",
    query: args.path ?? "ls",
    content: extractTextFromToolResult(result),
  };
}
