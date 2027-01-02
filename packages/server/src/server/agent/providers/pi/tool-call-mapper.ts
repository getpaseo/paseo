import { isRecord } from "./record.js";
import type { McpToolIdentity, ToolCallDetail } from "../../agent-sdk-types.js";
import type { ProviderImageOutput } from "../provider-image-output.js";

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
  pattern: string;
  path?: string;
  limit?: number;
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

interface PiToolResultObject {
  output?: string;
  stdout?: string;
  text?: string;
  content?: PiToolResultContent[];
  structuredContent?: unknown;
  exitCode?: number;
  code?: number;
  details?: PiToolResultDetails;
}

interface PiToolResultDetails {
  diff?: string;
  [key: string]: unknown;
}

interface PiToolResultTextContent {
  type: "text";
  text: string;
}

interface PiToolResultUnknownContent {
  type: string;
}

type PiToolResultContent = PiToolResultTextContent | PiToolResultUnknownContent;
export type PiToolResult = string | PiToolResultObject | null;

interface PiBashToolCall {
  kind: "bash";
  toolName: "bash";
  args: BashToolInput;
}

interface PiReadToolCall {
  kind: "read";
  toolName: "read";
  args: ReadToolInput;
}

interface PiEditToolCall {
  kind: "edit";
  toolName: "edit";
  args: EditToolInput;
}

interface PiWriteToolCall {
  kind: "write";
  toolName: "write";
  args: WriteToolInput;
}

interface PiFindToolCall {
  kind: "find";
  toolName: "find";
  args: FindToolInput;
}

interface PiGrepToolCall {
  kind: "grep";
  toolName: "grep";
  args: GrepToolInput;
}

interface PiLsToolCall {
  kind: "ls";
  toolName: "ls";
  args: LsToolInput;
}

interface PiUnknownToolCall {
  kind: "unknown";
  toolName: string;
  args: unknown;
}

export type PiTrackedToolCall =
  | PiBashToolCall
  | PiReadToolCall
  | PiEditToolCall
  | PiWriteToolCall
  | PiFindToolCall
  | PiGrepToolCall
  | PiLsToolCall
  | PiUnknownToolCall;

interface ToolCallOutputSummary {
  output?: string;
  exitCode?: number | null;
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

function copyOptional<T, K extends keyof T & string>(
  raw: Record<string, unknown>,
  out: T,
  key: K,
  valid: (value: unknown) => value is T[K],
): boolean {
  const value = raw[key];
  if (value === null || !(key in raw)) return true;
  if (!valid(value)) return false;
  out[key] = value;
  return true;
}
function optionalNumber(value: unknown): value is number | undefined {
  return value === undefined || isFiniteNumber(value);
}
function optionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}
function optionalBoolean(value: unknown): value is boolean | undefined {
  return value === undefined || typeof value === "boolean";
}

function parseBashToolArgs(rawArgs: unknown): BashToolInput | null {
  if (!isRecord(rawArgs) || typeof rawArgs.command !== "string") return null;
  const out: BashToolInput = { command: rawArgs.command };
  return copyOptional(rawArgs, out, "timeout", optionalNumber) ? out : null;
}

function parseReadToolArgs(rawArgs: unknown): ReadToolInput | null {
  if (!isRecord(rawArgs) || typeof rawArgs.path !== "string") return null;
  const out: ReadToolInput = { path: rawArgs.path };
  if (!copyOptional(rawArgs, out, "offset", optionalNumber)) return null;
  if (!copyOptional(rawArgs, out, "limit", optionalNumber)) return null;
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
  if (!isRecord(rawArgs) || typeof rawArgs.pattern !== "string") return null;
  const out: FindToolInput = { pattern: rawArgs.pattern };
  if (!copyOptional(rawArgs, out, "path", optionalString)) return null;
  if (!copyOptional(rawArgs, out, "limit", optionalNumber)) return null;
  return out;
}

function parseGrepToolArgs(rawArgs: unknown): GrepToolInput | null {
  if (!isRecord(rawArgs) || typeof rawArgs.pattern !== "string") return null;
  const out: GrepToolInput = { pattern: rawArgs.pattern };
  if (!copyOptional(rawArgs, out, "path", optionalString)) return null;
  if (!copyOptional(rawArgs, out, "glob", optionalString)) return null;
  if (!copyOptional(rawArgs, out, "ignoreCase", optionalBoolean)) return null;
  if (!copyOptional(rawArgs, out, "literal", optionalBoolean)) return null;
  if (!copyOptional(rawArgs, out, "context", optionalNumber)) return null;
  if (!copyOptional(rawArgs, out, "limit", optionalNumber)) return null;
  return out;
}

function parseLsToolArgs(rawArgs: unknown): LsToolInput | null {
  if (!isRecord(rawArgs)) return null;
  const out: LsToolInput = {};
  if (!copyOptional(rawArgs, out, "path", optionalString)) return null;
  if (!copyOptional(rawArgs, out, "limit", optionalNumber)) return null;
  return out;
}

function parsePiToolResultContent(rawContent: unknown): PiToolResultContent[] | null {
  if (!Array.isArray(rawContent)) return null;
  let normalizedContent: PiToolResultContent[] | undefined;
  for (let i = 0; i < rawContent.length; i += 1) {
    const block = rawContent[i];
    if (!isRecord(block) || typeof block.type !== "string") return null;
    if (block.type === "text" && typeof block.text === "string" && hasExtraTextBlockKeys(block)) {
      normalizedContent ??= rawContent.slice(0, i) as PiToolResultContent[];
      normalizedContent.push({ type: "text", text: block.text });
    } else if (normalizedContent) {
      normalizedContent.push(block as unknown as PiToolResultContent);
    }
  }
  return normalizedContent ?? (rawContent as PiToolResultContent[]);
}

function isValidPiToolResultDetails(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return value.diff === undefined || typeof value.diff === "string";
}

export function parseToolResult(rawResult: unknown): PiToolResult {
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
  if (rawResult.details !== undefined && !isValidPiToolResultDetails(rawResult.details)) {
    return null;
  }

  const rawContent = rawResult.content;
  if (rawContent !== undefined) {
    const content = parsePiToolResultContent(rawContent);
    if (!content) return null;
    if (content !== rawContent) {
      return { ...rawResult, content } as PiToolResultObject;
    }
  }

  return rawResult as PiToolResultObject;
}

export interface PiToolResultImagesSplit {
  images: ProviderImageOutput[];
  result: PiToolResult;
  resultWithPlaceholders: PiToolResult;
}

function toNullablePiToolResult(result: PiToolResultObject): PiToolResult {
  for (const value of Object.values(result)) {
    if (value !== undefined) {
      return result;
    }
  }
  return null;
}

export function readPiToolFallbackFilePath(toolCall: PiTrackedToolCall): string | null {
  if (toolCall.kind === "read") {
    return toolCall.args.path;
  }
  return null;
}

// Pi returns images inside tool-result content as base64 blocks. Left in place they reach the
// tool-output stringifier, which dumps base64 into the tool output. We pull those blocks out to
// attach them onto tool_call.images, omitting synthetic "[image]" placeholders when images attach
// while keeping a placeholder fallback if materialization fails.
export function splitPiToolResultImages(result: PiToolResult): PiToolResultImagesSplit {
  if (!result || typeof result === "string" || !result.content) {
    return { images: [], result, resultWithPlaceholders: result };
  }
  const content = result.content;
  let images: ProviderImageOutput[] | undefined;
  let contentWithoutImages: PiToolResultContent[] | undefined;
  let contentWithPlaceholders: PiToolResultContent[] | undefined;
  for (let i = 0; i < content.length; i += 1) {
    const block = content[i];
    const image = toPiImageOutput(block);
    if (image) {
      if (!images) {
        images = [image];
        contentWithoutImages = content.slice(0, i);
        contentWithPlaceholders = content.slice(0, i);
      } else {
        images.push(image);
      }
      contentWithPlaceholders!.push({ type: "text", text: "[image]" });
    } else if (contentWithoutImages && contentWithPlaceholders) {
      contentWithoutImages.push(block);
      contentWithPlaceholders.push(block);
    }
  }
  if (!images || !contentWithoutImages || !contentWithPlaceholders) {
    return { images: [], result, resultWithPlaceholders: result };
  }
  const cleanedStructuredContent =
    result.structuredContent === undefined
      ? {}
      : { structuredContent: withoutImageData(result.structuredContent) };
  let resultWithoutImages: PiToolResult;
  if (contentWithoutImages.length > 0) {
    resultWithoutImages = {
      ...result,
      content: contentWithoutImages,
      ...cleanedStructuredContent,
    };
  } else {
    const { content: _omittedContent, ...rest } = result;
    resultWithoutImages = toNullablePiToolResult({
      ...rest,
      ...cleanedStructuredContent,
    });
  }
  return {
    images,
    result: resultWithoutImages,
    resultWithPlaceholders: {
      ...result,
      content: contentWithPlaceholders,
      ...cleanedStructuredContent,
    },
  };
}

function withoutImageData(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutImageData);
  if (value === null || typeof value !== "object") return value;
  const image = toPiImageOutput(value);
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    out[key] = image && key === "data" ? "[image]" : withoutImageData(child);
  }
  return out;
}

function toPiImageOutput(block: unknown): ProviderImageOutput | null {
  if (!isRecord(block)) return null;
  if (block.type !== "image") return null;
  const data = block.data;
  if (typeof data !== "string" || data.length === 0) return null;
  const mimeType = block.mimeType;
  if (mimeType !== undefined && typeof mimeType !== "string") return null;
  return { data, mimeType: mimeType ?? null };
}

export interface ResolvePiToolMcpIdentityInput {
  toolName: string;
  result?: PiToolResult;
  extensionMcp?: McpToolIdentity;
  paseoToolNames?: ReadonlySet<string>;
}

export function resolvePiToolMcpIdentity(
  input: ResolvePiToolMcpIdentityInput,
): McpToolIdentity | undefined {
  if (input.extensionMcp) {
    return input.extensionMcp;
  }
  const { toolName, result, paseoToolNames } = input;
  if (result !== undefined && result !== null && typeof result !== "string" && result.details) {
    if (result.details.server === "paseo" && result.details.tool === toolName) {
      return { server: "paseo", tool: toolName };
    }
    // Reject calls whose result explicitly names another server or tool.
    if (typeof result.details.server === "string") {
      return undefined;
    }
  }
  if (paseoToolNames?.has(toolName)) {
    return { server: "paseo", tool: toolName };
  }
  return undefined;
}

export function extractTextFromToolResult(result: PiToolResult): string | undefined {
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

export function parseToolArgs(toolName: string, rawArgs: unknown): PiTrackedToolCall {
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

export function mapToolDetail(toolCall: PiTrackedToolCall, result?: PiToolResult): ToolCallDetail {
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
      return { type: "write", filePath: toolCall.args.path, content: toolCall.args.content };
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

function resolveToolCallOutput(result: PiToolResult): ToolCallOutputSummary {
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

function parseEditToolArgs(rawArgs: unknown): PiTrackedToolCall {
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

function mapFindToolDetail(args: FindToolInput, result: PiToolResult): ToolCallDetail {
  return {
    type: "search",
    query: args.pattern,
    toolName: "search",
    content: extractTextFromToolResult(result),
  };
}

function mapGrepToolDetail(args: GrepToolInput, result: PiToolResult): ToolCallDetail {
  return {
    type: "search",
    query: args.pattern,
    toolName: "grep",
    content: extractTextFromToolResult(result),
  };
}

function mapLsToolDetail(args: LsToolInput, result: PiToolResult): ToolCallDetail {
  return {
    type: "search",
    query: args.path ?? "ls",
    content: extractTextFromToolResult(result),
  };
}
