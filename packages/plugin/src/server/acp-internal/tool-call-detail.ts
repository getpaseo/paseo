import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { AcpToolCallSnapshot } from "../acp.js";
import type { ProviderToolCallDetail, ProviderToolCallImage } from "../provider.js";

type JsonRecord = Readonly<Record<string, JsonValue>>;

interface ToolCallParts {
  call: AcpToolCallSnapshot;
  input: JsonRecord;
  output: JsonRecord;
  text: string | undefined;
}

type KindDetail = (parts: ToolCallParts) => ProviderToolCallDetail;

const KIND_DETAILS = new Map<string, KindDetail>(
  Object.entries({
    read: ({ call, input, output, text }) => ({
      type: "read",
      filePath: call.locations[0] ?? string(input, "path", "filePath", "file") ?? call.title,
      content: text ?? string(output, "content", "text"),
      offset: number(input, "offset", "line"),
      limit: number(input, "limit"),
    }),
    edit: editDetail,
    delete: editDetail,
    search: searchDetail,
    execute: ({ call, input, output, text }) => ({
      type: "shell",
      command: shellCommand(input) ?? call.title,
      cwd: string(input, "cwd"),
      output: text ?? string(output, "output", "text"),
      exitCode: number(output, "exitCode"),
    }),
    fetch: ({ call, input, output, text }) => ({
      type: "fetch",
      url: string(input, "url") ?? call.title,
      prompt: string(input, "prompt"),
      result: text ?? string(output, "result", "text", "content"),
      code: number(output, "status", "code"),
    }),
    think: ({ call, text }) => ({ type: "plain_text", label: call.title, icon: "brain", text }),
    switch_mode: ({ call, text }) => ({
      type: "plain_text",
      label: call.title,
      icon: "sparkles",
      text,
    }),
  } satisfies Record<string, KindDetail>),
);

/**
 * The row for a tool call whose transformers set no detail, read from the call's ACP `kind`,
 * `rawInput`, `rawOutput`, `content` and `locations` the way the ACP spec defines them.
 */
export function standardToolCallDetail(call: AcpToolCallSnapshot): ProviderToolCallDetail {
  const parts: ToolCallParts = {
    call,
    input: record(call.input),
    output: record(call.output),
    text: contentText(call.content),
  };
  const kindDetail = call.kind === undefined ? undefined : KIND_DETAILS.get(call.kind);
  if (kindDetail) return kindDetail(parts);
  if (call.name?.toLowerCase().includes("edit")) return editDetail(parts);
  // Raw input or output is the most a client can show for a tool it does not know.
  if (parts.text !== undefined && call.input === null && call.output === null) {
    return { type: "plain_text", label: call.title, icon: "wrench", text: parts.text };
  }
  return { type: "unknown", input: call.input, output: call.output };
}

function editDetail({ call, input, text }: ToolCallParts): ProviderToolCallDetail {
  const diff = contentDiff(call.content);
  const filePath =
    diff?.path ?? string(input, "filePath", "path", "file") ?? call.locations[0] ?? "";
  if (call.kind === "delete") {
    return {
      type: "edit",
      filePath,
      oldString: diff?.oldText ?? fileText(input, "oldText"),
      newString: "",
      unifiedDiff: text,
    };
  }
  // A diff's `oldText: null` is a new file, whose old side is empty rather than unknown.
  const newFileSide = diff?.createsFile ? "" : undefined;
  const oldString = diff?.oldText ?? fileText(input, "oldString", "oldText") ?? newFileSide;
  return {
    type: "edit",
    filePath,
    oldString,
    newString: diff?.newText ?? fileText(input, "newString", "newText"),
    unifiedDiff: string(input, "unifiedDiff") ?? text,
  };
}

function searchDetail({ call, input, output, text }: ToolCallParts): ProviderToolCallDetail {
  const webAction = webSearchAction(output);
  const webResults = webSearchResults(output, webAction, call.content);
  return {
    type: "search",
    query:
      string(input, "query", "pattern") ??
      (webAction ? (string(webAction, "query") ?? string(webAction, "url")) : undefined) ??
      call.title,
    toolName: webAction || webResults.length > 0 ? "web_search" : "search",
    content: text ?? string(output, "content", "text"),
    filePaths: call.locations.length > 0 ? [...call.locations] : undefined,
    ...(webResults.length > 0 ? { webResults } : {}),
  };
}

const WEB_SEARCH_ACTION_TYPES = new Set(["search", "open_page", "find_in_page"]);

/** The OpenAI Responses `web_search_call.action` some ACP agents (Grok) report as `rawOutput.action`. */
function webSearchAction(output: JsonRecord): JsonRecord | undefined {
  const action = record(output.action ?? null);
  const type = string(action, "type");
  return type && WEB_SEARCH_ACTION_TYPES.has(type) ? action : undefined;
}

function webSearchResults(
  output: JsonRecord,
  webAction: JsonRecord | undefined,
  content: JsonValue | undefined,
): Array<{ title: string; url: string }> {
  const results: Array<{ title: string; url: string }> = [];
  const seen = new Set<string>();
  const add = (url: string | undefined, title: string | undefined) => {
    if (!url || !/^https?:\/\//i.test(url) || seen.has(url)) return;
    seen.add(url);
    results.push({ title: title ?? url, url });
  };
  for (const list of [webAction?.sources, output.sources, output.results]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const source = record(entry);
      add(string(source, "url"), string(source, "title"));
    }
  }
  for (const block of contentBlocks(content)) {
    if (block.type !== "content") continue;
    const link = record(block.content ?? null);
    if (link.type === "resource_link") add(string(link, "uri"), string(link, "title", "name"));
  }
  if (webAction && string(webAction, "type") === "open_page") {
    add(string(webAction, "url"), undefined);
  }
  return results;
}

function shellCommand(input: JsonRecord): string | undefined {
  const command = string(input, "command");
  if (!command) return undefined;
  const args = Array.isArray(input.args)
    ? input.args.filter((arg): arg is string => typeof arg === "string")
    : [];
  return args.length > 0 ? `${command} ${args.join(" ")}` : command;
}

function contentText(content: JsonValue | undefined): string | undefined {
  const parts = contentBlocks(content).flatMap((block) => {
    if (block.type !== "content") return [];
    const body = record(block.content ?? null);
    return body.type === "text" && typeof body.text === "string" && body.text.length > 0
      ? [body.text]
      : [];
  });
  return parts.length > 0 ? parts.join("\n") : undefined;
}

const SUPPORTED_RASTER_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
  "image/bmp",
  "image/x-ms-bmp",
  "image/tiff",
  "image/avif",
  "image/heic",
  "image/heif",
  "image/x-icon",
  "image/vnd.microsoft.icon",
]);

/**
 * Extracts inline raster images from ACP `ToolCallContent::Content(ImageContent)` blocks.
 * Rejects `image/svg+xml`, unsupported MIME types, and empty payloads.
 */
export function contentImages(content: JsonValue | undefined): ProviderToolCallImage[] {
  const images: ProviderToolCallImage[] = [];
  for (const block of contentBlocks(content)) {
    if (block.type !== "content") continue;
    const body = record(block.content ?? null);
    if (body.type !== "image") continue;
    const data = typeof body.data === "string" ? body.data.trim() : "";
    const rawMimeType = typeof body.mimeType === "string" ? body.mimeType.trim() : "";
    if (!data || !rawMimeType) continue;
    const mimeType = rawMimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    if (!SUPPORTED_RASTER_IMAGE_MIMES.has(mimeType)) continue;
    images.push({ type: "inline", data, mimeType });
  }
  return images;
}

interface ContentDiff {
  path?: string;
  oldText?: string;
  newText?: string;
  createsFile: boolean;
}

function contentDiff(content: JsonValue | undefined): ContentDiff | undefined {
  const diff = contentBlocks(content).find((block) => block.type === "diff");
  if (!diff) return undefined;
  const path = string(diff, "path");
  const oldText = typeof diff.oldText === "string" ? diff.oldText : undefined;
  const newText = typeof diff.newText === "string" ? diff.newText : undefined;
  const createsFile = diff.oldText === null;
  return { path, oldText, newText, createsFile };
}

function contentBlocks(content: JsonValue | undefined): JsonRecord[] {
  return Array.isArray(content) ? content.map((block) => record(block)) : [];
}

function record(value: JsonValue): JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
}

function string(value: JsonRecord, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const entry = value[key];
    if (typeof entry === "string" && entry.trim().length > 0) return entry;
  }
  return undefined;
}

/** File text is kept as written: whitespace or an empty string is the edit itself. */
function fileText(value: JsonRecord, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const entry = value[key];
    if (typeof entry === "string") return entry;
  }
  return undefined;
}

function number(value: JsonRecord, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const entry = value[key];
    if (typeof entry === "number" && Number.isFinite(entry)) return entry;
  }
  return undefined;
}
