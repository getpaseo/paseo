import { z } from "zod";

import type { ToolCallDetail } from "../agent-sdk-types.js";
import {
  extractCodexShellOutput,
  flattenReadContent as flattenToolReadContent,
  nonEmptyString,
  stripReadLineNumberGutter,
  truncateDiffText,
} from "./tool-call-mapper-utils.js";

export const CommandValueSchema = z.union([z.string(), z.array(z.string())]);

type ToolDetailSchema = z.ZodType;

// Neither arguments nor output have arrived: the detail keeps its kind with empty fields,
// which clients render as loading until the arguments fill it in.
function isAwaitingArguments(input: unknown, output: unknown): boolean {
  return input === null && (output === null || output === undefined);
}

// Zod 4 loses the generic output type when these branch helpers constrain
// schemas through z.ZodType, so the paired shape/value interfaces preserve the
// transform callback types without changing runtime parsing.
interface ToolDetailNameShape<
  Name extends string,
  InputSchema extends ToolDetailSchema,
  OutputSchema extends ToolDetailSchema,
> {
  name: z.ZodLiteral<Name>;
  input: z.ZodNullable<InputSchema>;
  output: z.ZodNullable<OutputSchema>;
}
interface ToolDetailToolNameShape<
  Name extends string,
  InputSchema extends ToolDetailSchema,
  OutputSchema extends ToolDetailSchema,
> {
  toolName: z.ZodLiteral<Name>;
  input: z.ZodNullable<InputSchema>;
  output: z.ZodNullable<OutputSchema>;
}
interface ToolDetailNameWithCwdShape<
  Name extends string,
  InputSchema extends ToolDetailSchema,
  OutputSchema extends ToolDetailSchema,
> extends ToolDetailNameShape<Name, InputSchema, OutputSchema> {
  cwd: z.ZodNullable<z.ZodOptional<z.ZodString>>;
}
interface ToolDetailNameValue<
  Name extends string,
  InputSchema extends ToolDetailSchema,
  OutputSchema extends ToolDetailSchema,
> {
  name: Name;
  input: z.output<InputSchema> | null;
  output: z.output<OutputSchema> | null;
}
interface ToolDetailToolNameValue<
  Name extends string,
  InputSchema extends ToolDetailSchema,
  OutputSchema extends ToolDetailSchema,
> {
  toolName: Name;
  input: z.output<InputSchema> | null;
  output: z.output<OutputSchema> | null;
}
interface ToolDetailNameWithCwdValue<
  Name extends string,
  InputSchema extends ToolDetailSchema,
  OutputSchema extends ToolDetailSchema,
> extends ToolDetailNameValue<Name, InputSchema, OutputSchema> {
  cwd?: string | null;
}

export const ToolShellInputSchema = z
  .union([
    z
      .object({
        command: CommandValueSchema,
        cwd: z.string().optional(),
        directory: z.string().optional(),
      })
      .passthrough(),
    z
      .object({
        cmd: CommandValueSchema,
        cwd: z.string().optional(),
        directory: z.string().optional(),
      })
      .passthrough(),
  ])
  .transform((value) => {
    const parsedCommand = CommandValueSchema.safeParse(
      "command" in value ? value.command : value.cmd,
    );
    let command: string | undefined;
    if (parsedCommand.success) {
      if (typeof parsedCommand.data === "string") {
        command = nonEmptyString(parsedCommand.data);
      } else {
        command =
          parsedCommand.data
            .map((token) => token.trim())
            .filter((token) => token.length > 0)
            .join(" ") || undefined;
      }
    }
    return {
      command,
      cwd: nonEmptyString(value.cwd) ?? nonEmptyString(value.directory),
    };
  });

const ToolShellOutputObjectSchema = z
  .object({
    command: z.string().optional(),
    output: z.string().optional(),
    text: z.string().optional(),
    content: z.string().optional(),
    aggregated_output: z.string().optional(),
    aggregatedOutput: z.string().optional(),
    exitCode: z.number().finite().nullable().optional(),
    exit_code: z.number().finite().nullable().optional(),
    metadata: z
      .object({
        exitCode: z.number().finite().nullable().optional(),
        exit_code: z.number().finite().nullable().optional(),
      })
      .passthrough()
      .optional(),
    structuredContent: z
      .object({
        output: z.string().optional(),
        text: z.string().optional(),
        content: z.string().optional(),
      })
      .passthrough()
      .optional(),
    structured_content: z
      .object({
        output: z.string().optional(),
        text: z.string().optional(),
        content: z.string().optional(),
      })
      .passthrough()
      .optional(),
    result: z
      .object({
        command: z.string().optional(),
        output: z.string().optional(),
        text: z.string().optional(),
        content: z.string().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

function firstNonEmptyString(values: Array<unknown>): string | undefined {
  for (const value of values) {
    const resolved = nonEmptyString(value);
    if (resolved) {
      return resolved;
    }
  }
  return undefined;
}

function resolveShellOutputRawText(
  value: z.infer<typeof ToolShellOutputObjectSchema>,
): string | undefined {
  return firstNonEmptyString([
    value.output,
    value.text,
    value.content,
    value.aggregated_output,
    value.aggregatedOutput,
    value.structuredContent?.output,
    value.structuredContent?.text,
    value.structuredContent?.content,
    value.structured_content?.output,
    value.structured_content?.text,
    value.structured_content?.content,
    value.result?.output,
    value.result?.text,
    value.result?.content,
  ]);
}

function resolveShellOutputExitCode(
  value: z.infer<typeof ToolShellOutputObjectSchema>,
): number | null | undefined {
  return (
    value.exitCode ??
    value.exit_code ??
    value.metadata?.exitCode ??
    value.metadata?.exit_code ??
    undefined
  );
}

function transformShellOutputObject(value: z.infer<typeof ToolShellOutputObjectSchema>) {
  return {
    command: nonEmptyString(value.command) ?? nonEmptyString(value.result?.command),
    output: extractCodexShellOutput(resolveShellOutputRawText(value)),
    exitCode: resolveShellOutputExitCode(value),
  };
}

export const ToolShellOutputSchema = z.union([
  z.string().transform((value) => ({
    command: undefined,
    output: extractCodexShellOutput(value),
    exitCode: undefined,
  })),
  ToolShellOutputObjectSchema.transform((value) => transformShellOutputObject(value)),
]);

export const ToolPathInputSchema = z.union([
  z
    .object({ path: z.string() })
    .passthrough()
    .transform((value) => ({ filePath: value.path })),
  z
    .object({ file_path: z.string() })
    .passthrough()
    .transform((value) => ({ filePath: value.file_path })),
  z
    .object({ filePath: z.string() })
    .passthrough()
    .transform((value) => ({ filePath: value.filePath })),
]);

export const ToolReadInputSchema = z.union([
  z
    .object({
      path: z.string(),
      offset: z.number().finite().optional(),
      limit: z.number().finite().optional(),
    })
    .passthrough()
    .transform((value) => ({ filePath: value.path, offset: value.offset, limit: value.limit })),
  z
    .object({
      file_path: z.string(),
      offset: z.number().finite().optional(),
      limit: z.number().finite().optional(),
    })
    .passthrough()
    .transform((value) => ({
      filePath: value.file_path,
      offset: value.offset,
      limit: value.limit,
    })),
  z
    .object({
      filePath: z.string(),
      offset: z.number().finite().optional(),
      limit: z.number().finite().optional(),
    })
    .passthrough()
    .transform((value) => ({ filePath: value.filePath, offset: value.offset, limit: value.limit })),
]);

const ToolReadChunkSchema = z.union([
  z
    .object({
      text: z.string(),
      content: z.string().optional(),
      output: z.string().optional(),
    })
    .passthrough(),
  z
    .object({
      text: z.string().optional(),
      content: z.string(),
      output: z.string().optional(),
    })
    .passthrough(),
  z
    .object({
      text: z.string().optional(),
      content: z.string().optional(),
      output: z.string(),
    })
    .passthrough(),
]);

const ToolReadContentSchema = z.union([
  z.string(),
  ToolReadChunkSchema,
  z.array(ToolReadChunkSchema),
]);

const ToolReadPayloadSchema = z.union([
  z
    .object({
      content: ToolReadContentSchema,
      text: ToolReadContentSchema.optional(),
      output: ToolReadContentSchema.optional(),
    })
    .passthrough(),
  z
    .object({
      content: ToolReadContentSchema.optional(),
      text: ToolReadContentSchema,
      output: ToolReadContentSchema.optional(),
    })
    .passthrough(),
  z
    .object({
      content: ToolReadContentSchema.optional(),
      text: ToolReadContentSchema.optional(),
      output: ToolReadContentSchema,
    })
    .passthrough(),
]);

function flattenReadContent(
  value: z.infer<typeof ToolReadContentSchema> | undefined,
): string | undefined {
  return flattenToolReadContent(value);
}

function readXmlTag(value: string, tagName: "path" | "content"): string | undefined {
  const match = value.match(new RegExp(`<${tagName}>([\\s\\S]*?)</${tagName}>`, "i"));
  return match?.[1];
}

function decodeXmlText(value: string): string {
  return value.replace(
    /&(?:#(\d+)|#x([0-9a-fA-F]+)|amp|lt|gt|quot|apos);/g,
    (entity, decimal, hex) => {
      if (decimal) {
        return String.fromCodePoint(Number.parseInt(decimal, 10));
      }
      if (hex) {
        return String.fromCodePoint(Number.parseInt(hex, 16));
      }
      switch (entity) {
        case "&amp;":
          return "&";
        case "&lt;":
          return "<";
        case "&gt;":
          return ">";
        case "&quot;":
          return '"';
        case "&apos;":
          return "'";
        default:
          return entity;
      }
    },
  );
}

function trimOuterLineBreaks(value: string): string {
  return value.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
}

function parseXmlReadOutput(value: string): ToolReadOutputValue | undefined {
  const trimmed = value.trim();
  if (!trimmed.startsWith("<path>") || !/<content>/i.test(trimmed)) {
    return undefined;
  }

  const filePath = nonEmptyString(readXmlTag(trimmed, "path")?.trim());
  const content = readXmlTag(trimmed, "content");
  if (!filePath && content === undefined) {
    return undefined;
  }

  return {
    filePath: filePath ? decodeXmlText(filePath) : undefined,
    content: content === undefined ? undefined : decodeXmlText(trimOuterLineBreaks(content)),
  };
}

const ToolReadOutputContentSchema = z.union([
  z.string().transform((value) => {
    const xmlReadOutput = parseXmlReadOutput(value);
    if (xmlReadOutput) {
      return xmlReadOutput;
    }
    return { filePath: undefined, content: nonEmptyString(value) };
  }),
  ToolReadChunkSchema.transform((value) => ({
    filePath: undefined,
    content: flattenReadContent(value),
  })),
  z.array(ToolReadChunkSchema).transform((value) => ({
    filePath: undefined,
    content: flattenReadContent(value),
  })),
  ToolReadPayloadSchema.transform((value) => ({
    filePath: undefined,
    content:
      flattenReadContent(value.content) ??
      flattenReadContent(value.text) ??
      flattenReadContent(value.output),
  })),
  z
    .object({ data: ToolReadPayloadSchema })
    .passthrough()
    .transform((value) => ({
      filePath: undefined,
      content:
        flattenReadContent(value.data.content) ??
        flattenReadContent(value.data.text) ??
        flattenReadContent(value.data.output),
    })),
  z
    .object({ structuredContent: ToolReadPayloadSchema })
    .passthrough()
    .transform((value) => ({
      filePath: undefined,
      content:
        flattenReadContent(value.structuredContent.content) ??
        flattenReadContent(value.structuredContent.text) ??
        flattenReadContent(value.structuredContent.output),
    })),
  z
    .object({ structured_content: ToolReadPayloadSchema })
    .passthrough()
    .transform((value) => ({
      filePath: undefined,
      content:
        flattenReadContent(value.structured_content.content) ??
        flattenReadContent(value.structured_content.text) ??
        flattenReadContent(value.structured_content.output),
    })),
]);

const ToolReadOutputPathSchema = z.union([
  z
    .object({
      path: z.string(),
      content: ToolReadContentSchema.optional(),
      text: ToolReadContentSchema.optional(),
      output: ToolReadContentSchema.optional(),
    })
    .passthrough()
    .transform((value) => ({
      filePath: value.path,
      content:
        flattenReadContent(value.content) ??
        flattenReadContent(value.text) ??
        flattenReadContent(value.output),
    })),
  z
    .object({
      file_path: z.string(),
      content: ToolReadContentSchema.optional(),
      text: ToolReadContentSchema.optional(),
      output: ToolReadContentSchema.optional(),
    })
    .passthrough()
    .transform((value) => ({
      filePath: value.file_path,
      content:
        flattenReadContent(value.content) ??
        flattenReadContent(value.text) ??
        flattenReadContent(value.output),
    })),
  z
    .object({
      filePath: z.string(),
      content: ToolReadContentSchema.optional(),
      text: ToolReadContentSchema.optional(),
      output: ToolReadContentSchema.optional(),
    })
    .passthrough()
    .transform((value) => ({
      filePath: value.filePath,
      content:
        flattenReadContent(value.content) ??
        flattenReadContent(value.text) ??
        flattenReadContent(value.output),
    })),
]);

interface ToolReadOutputValue {
  filePath?: string;
  content?: string;
}

export const ToolReadOutputSchema: z.ZodType<ToolReadOutputValue, unknown> =
  ToolReadOutputContentSchema;

export const ToolReadOutputWithPathSchema: z.ZodType<ToolReadOutputValue, unknown> = z.union([
  ToolReadOutputContentSchema,
  ToolReadOutputPathSchema,
]);

export const ToolWriteContentSchema = z
  .object({
    content: z.string().optional(),
    new_content: z.string().optional(),
    newContent: z.string().optional(),
  })
  .passthrough();

export const ToolWriteInputSchema = z
  .intersection(ToolPathInputSchema, ToolWriteContentSchema)
  .transform((value) => ({
    filePath: value.filePath,
    content:
      nonEmptyString(value.content) ??
      nonEmptyString(value.new_content) ??
      nonEmptyString(value.newContent),
  }));

export const ToolWriteOutputSchema = z.union([
  z.string().transform(() => ({
    filePath: undefined,
    content: undefined,
  })),
  z.intersection(ToolPathInputSchema, ToolWriteContentSchema).transform((value) => ({
    filePath: value.filePath,
    content:
      nonEmptyString(value.content) ??
      nonEmptyString(value.new_content) ??
      nonEmptyString(value.newContent),
  })),
  ToolWriteContentSchema.transform((value) => ({
    filePath: undefined,
    content:
      nonEmptyString(value.content) ??
      nonEmptyString(value.new_content) ??
      nonEmptyString(value.newContent),
  })),
]);

export const ToolEditTextSchema = z
  .object({
    old_string: z.string().optional(),
    old_str: z.string().optional(),
    oldContent: z.string().optional(),
    old_content: z.string().optional(),
    new_string: z.string().optional(),
    new_str: z.string().optional(),
    newContent: z.string().optional(),
    new_content: z.string().optional(),
    content: z.string().optional(),
    patch: z.string().optional(),
    diff: z.string().optional(),
    unified_diff: z.string().optional(),
    unifiedDiff: z.string().optional(),
  })
  .passthrough();

export const ToolEditInputSchema = z
  .intersection(ToolPathInputSchema, ToolEditTextSchema)
  .transform((value) => ({
    filePath: value.filePath,
    oldString:
      nonEmptyString(value.old_string) ??
      nonEmptyString(value.old_str) ??
      nonEmptyString(value.oldContent) ??
      nonEmptyString(value.old_content),
    newString:
      nonEmptyString(value.new_string) ??
      nonEmptyString(value.new_str) ??
      nonEmptyString(value.newContent) ??
      nonEmptyString(value.new_content) ??
      nonEmptyString(value.content),
    unifiedDiff: truncateDiffText(
      nonEmptyString(value.patch) ??
        nonEmptyString(value.diff) ??
        nonEmptyString(value.unified_diff) ??
        nonEmptyString(value.unifiedDiff),
    ),
  }));

const ToolEditOutputFileSchema = z.union([
  z
    .object({
      path: z.string(),
      patch: z.string().optional(),
      diff: z.string().optional(),
      unified_diff: z.string().optional(),
      unifiedDiff: z.string().optional(),
    })
    .passthrough()
    .transform((value) => ({
      filePath: value.path,
      unifiedDiff: truncateDiffText(
        nonEmptyString(value.patch) ??
          nonEmptyString(value.diff) ??
          nonEmptyString(value.unified_diff) ??
          nonEmptyString(value.unifiedDiff),
      ),
    })),
  z
    .object({
      file_path: z.string(),
      patch: z.string().optional(),
      diff: z.string().optional(),
      unified_diff: z.string().optional(),
      unifiedDiff: z.string().optional(),
    })
    .passthrough()
    .transform((value) => ({
      filePath: value.file_path,
      unifiedDiff: truncateDiffText(
        nonEmptyString(value.patch) ??
          nonEmptyString(value.diff) ??
          nonEmptyString(value.unified_diff) ??
          nonEmptyString(value.unifiedDiff),
      ),
    })),
  z
    .object({
      filePath: z.string(),
      patch: z.string().optional(),
      diff: z.string().optional(),
      unified_diff: z.string().optional(),
      unifiedDiff: z.string().optional(),
    })
    .passthrough()
    .transform((value) => ({
      filePath: value.filePath,
      unifiedDiff: truncateDiffText(
        nonEmptyString(value.patch) ??
          nonEmptyString(value.diff) ??
          nonEmptyString(value.unified_diff) ??
          nonEmptyString(value.unifiedDiff),
      ),
    })),
]);

export const ToolEditOutputSchema = z.union([
  z.intersection(ToolPathInputSchema, ToolEditTextSchema).transform((value) => ({
    filePath: value.filePath,
    newString:
      nonEmptyString(value.newContent) ??
      nonEmptyString(value.new_content) ??
      nonEmptyString(value.content),
    unifiedDiff: truncateDiffText(
      nonEmptyString(value.patch) ??
        nonEmptyString(value.diff) ??
        nonEmptyString(value.unified_diff) ??
        nonEmptyString(value.unifiedDiff),
    ),
  })),
  z
    .object({ files: z.array(ToolEditOutputFileSchema).min(1) })
    .passthrough()
    .transform((value) => ({
      filePath: value.files[0]?.filePath,
      unifiedDiff: value.files[0]?.unifiedDiff,
      newString: undefined,
    })),
  ToolEditTextSchema.transform((value) => ({
    filePath: undefined,
    newString:
      nonEmptyString(value.newContent) ??
      nonEmptyString(value.new_content) ??
      nonEmptyString(value.content),
    unifiedDiff: truncateDiffText(
      nonEmptyString(value.patch) ??
        nonEmptyString(value.diff) ??
        nonEmptyString(value.unified_diff) ??
        nonEmptyString(value.unifiedDiff),
    ),
  })),
]);

export const ToolSearchInputSchema = z.union([
  z
    .object({ query: z.string() })
    .passthrough()
    .transform((value) => ({ query: value.query })),
  z
    .object({ q: z.string() })
    .passthrough()
    .transform((value) => ({ query: value.q })),
  z
    .object({ pattern: z.string() })
    .passthrough()
    .transform((value) => ({ query: value.pattern })),
]);

export const ToolGlobOutputSchema = z
  .object({
    durationMs: z.number().finite(),
    numFiles: z.number().int().nonnegative(),
    filenames: z.array(z.string()),
    truncated: z.boolean(),
  })
  .passthrough();

export const ToolGrepOutputSchema = z
  .object({
    mode: z.enum(["content", "files_with_matches", "count"]).optional(),
    numFiles: z.number().int().nonnegative(),
    filenames: z.array(z.string()),
    content: z.string().optional(),
    numLines: z.number().int().nonnegative().optional(),
    numMatches: z.number().int().nonnegative().optional(),
    appliedLimit: z.number().int().nonnegative().optional(),
    appliedOffset: z.number().int().nonnegative().optional(),
  })
  .passthrough();

export const ToolWebFetchInputSchema = z
  .object({
    url: z.string(),
    prompt: z.string().optional(),
  })
  .passthrough();

export const ToolWebFetchOutputSchema = z
  .object({
    bytes: z.number().int().nonnegative(),
    code: z.number().int(),
    codeText: z.string(),
    result: z.string(),
    durationMs: z.number().finite(),
    url: z.string(),
  })
  .passthrough();

const ToolWebSearchResultHitSchema = z
  .object({
    title: z.string(),
    url: z.string(),
  })
  .passthrough();

const ToolWebSearchResultEntrySchema = z.union([
  z
    .object({
      tool_use_id: z.string(),
      content: z.array(ToolWebSearchResultHitSchema),
    })
    .passthrough(),
  z.string(),
]);

export const ToolWebSearchOutputSchema = z
  .object({
    query: z.string(),
    results: z.array(ToolWebSearchResultEntrySchema),
    durationSeconds: z.number().finite(),
  })
  .passthrough();

export type ParsedToolShellInput = z.infer<typeof ToolShellInputSchema>;
export type ParsedToolShellOutput = z.infer<typeof ToolShellOutputSchema>;
export type ParsedToolReadInput = z.infer<typeof ToolReadInputSchema>;
export type ParsedToolReadOutput = ToolReadOutputValue;
export type ParsedToolReadOutputWithPath = ToolReadOutputValue;
export type ParsedToolWriteInput = z.infer<typeof ToolWriteInputSchema>;
export type ParsedToolWriteOutput = z.infer<typeof ToolWriteOutputSchema>;
export type ParsedToolEditInput = z.infer<typeof ToolEditInputSchema>;
export type ParsedToolEditOutput = z.infer<typeof ToolEditOutputSchema>;
export type ParsedToolSearchInput = z.infer<typeof ToolSearchInputSchema>;
export type ParsedToolGlobOutput = z.infer<typeof ToolGlobOutputSchema>;
export type ParsedToolGrepOutput = z.infer<typeof ToolGrepOutputSchema>;
export type ParsedToolWebFetchInput = z.infer<typeof ToolWebFetchInputSchema>;
export type ParsedToolWebFetchOutput = z.infer<typeof ToolWebFetchOutputSchema>;
export type ParsedToolWebSearchOutput = z.infer<typeof ToolWebSearchOutputSchema>;

type NormalizePathFn = (filePath: string) => string | undefined;

function normalizeDetailPath(
  filePath: string | undefined,
  normalizePath?: NormalizePathFn,
): string | undefined {
  if (typeof filePath !== "string") {
    return undefined;
  }
  const trimmed = filePath.trim();
  if (!trimmed) {
    return undefined;
  }
  return normalizePath ? normalizePath(trimmed) : trimmed;
}

function isParsedToolGlobOutput(
  output:
    | ParsedToolGrepOutput
    | ParsedToolGlobOutput
    | ParsedToolWebSearchOutput
    | null
    | undefined,
): output is ParsedToolGlobOutput {
  return Boolean(output && "truncated" in output);
}

function isParsedToolGrepOutput(
  output:
    | ParsedToolGrepOutput
    | ParsedToolGlobOutput
    | ParsedToolWebSearchOutput
    | null
    | undefined,
): output is ParsedToolGrepOutput {
  return Boolean(output && "filenames" in output && !("truncated" in output));
}

function isParsedToolWebSearchOutput(
  output:
    | ParsedToolGrepOutput
    | ParsedToolGlobOutput
    | ParsedToolWebSearchOutput
    | null
    | undefined,
): output is ParsedToolWebSearchOutput {
  return Boolean(output && "results" in output);
}

export function toShellToolDetail(
  input: ParsedToolShellInput | null,
  output: ParsedToolShellOutput | null,
): ToolCallDetail | undefined {
  const command = input?.command ?? output?.command;
  if (!command) {
    return isAwaitingArguments(input, output) ? { type: "shell", command: "" } : undefined;
  }

  return {
    type: "shell",
    command,
    ...(input?.cwd ? { cwd: input.cwd } : {}),
    ...(output?.output ? { output: output.output } : {}),
    ...(output?.exitCode !== undefined ? { exitCode: output.exitCode } : {}),
  };
}

export function toReadToolDetail(
  input: ParsedToolReadInput | null,
  output: ParsedToolReadOutput | null,
  options?: { normalizePath?: NormalizePathFn },
): ToolCallDetail | undefined {
  const filePath = normalizeDetailPath(input?.filePath ?? output?.filePath, options?.normalizePath);
  if (!filePath) {
    return isAwaitingArguments(input, output) ? { type: "read", filePath: "" } : undefined;
  }

  const stripped = output?.content ? stripReadLineNumberGutter(output.content) : undefined;
  const content = stripped?.content ?? output?.content;
  const offset = input?.offset ?? stripped?.startLine;

  return {
    type: "read",
    filePath,
    ...(content ? { content } : {}),
    ...(offset !== undefined ? { offset } : {}),
    ...(input?.limit !== undefined ? { limit: input.limit } : {}),
  };
}

export function toWriteToolDetail(
  input: ParsedToolWriteInput | null,
  output: ParsedToolWriteOutput | null,
  options?: { normalizePath?: NormalizePathFn },
): ToolCallDetail | undefined {
  const filePath = normalizeDetailPath(input?.filePath ?? output?.filePath, options?.normalizePath);
  if (!filePath) {
    return isAwaitingArguments(input, output) ? { type: "write", filePath: "" } : undefined;
  }

  const content = input?.content ?? output?.content;
  return {
    type: "write",
    filePath,
    ...(content ? { content } : {}),
  };
}

export function toEditToolDetail(
  input: ParsedToolEditInput | null,
  output: ParsedToolEditOutput | null,
  options?: { normalizePath?: NormalizePathFn },
): ToolCallDetail | undefined {
  const filePath = normalizeDetailPath(input?.filePath ?? output?.filePath, options?.normalizePath);
  if (!filePath) {
    return isAwaitingArguments(input, output) ? { type: "edit", filePath: "" } : undefined;
  }

  const newString = input?.newString ?? output?.newString;
  const unifiedDiff = input?.unifiedDiff ?? output?.unifiedDiff;
  return {
    type: "edit",
    filePath,
    ...(input?.oldString ? { oldString: input.oldString } : {}),
    ...(newString ? { newString } : {}),
    ...(unifiedDiff ? { unifiedDiff } : {}),
  };
}

function buildWebSearchExtraFields(output: ParsedToolWebSearchOutput): Record<string, unknown> {
  const webResults = output.results.flatMap((entry) =>
    typeof entry === "string" ? [] : entry.content,
  );
  const annotations = output.results.filter((entry): entry is string => typeof entry === "string");
  return {
    ...(webResults.length > 0 ? { webResults } : {}),
    ...(annotations.length > 0 ? { annotations } : {}),
    durationSeconds: output.durationSeconds,
  };
}

function buildGrepExtraFields(output: ParsedToolGrepOutput): Record<string, unknown> {
  const filePaths = output.filenames.length > 0 ? output.filenames : undefined;
  return {
    ...(output.content ? { content: output.content } : {}),
    ...(filePaths ? { filePaths } : {}),
    numFiles: output.numFiles,
    ...(output.numMatches !== undefined ? { numMatches: output.numMatches } : {}),
    ...(output.mode ? { mode: output.mode } : {}),
  };
}

function buildGlobExtraFields(output: ParsedToolGlobOutput): Record<string, unknown> {
  const filePaths = output.filenames.length > 0 ? output.filenames : undefined;
  return {
    ...(filePaths ? { filePaths } : {}),
    numFiles: output.numFiles,
    durationMs: output.durationMs,
    truncated: output.truncated,
  };
}

// A string is a search tool's output as printed, for providers that send no structured results.
type ParsedToolSearchOutput =
  | string
  | ParsedToolGrepOutput
  | ParsedToolGlobOutput
  | ParsedToolWebSearchOutput;

function buildSearchToolDetailOutputFields(
  output?: ParsedToolSearchOutput | null,
): Record<string, unknown> {
  if (typeof output === "string") {
    return output ? { content: output } : {};
  }
  if (isParsedToolGrepOutput(output)) {
    return buildGrepExtraFields(output);
  }
  if (isParsedToolGlobOutput(output)) {
    return buildGlobExtraFields(output);
  }
  if (isParsedToolWebSearchOutput(output)) {
    return buildWebSearchExtraFields(output);
  }
  return {};
}

export function toSearchToolDetail(params: {
  input: ParsedToolSearchInput | null;
  output?: ParsedToolSearchOutput | null;
  toolName?: "search" | "grep" | "glob" | "web_search";
}): ToolCallDetail | undefined {
  const { input, output, toolName } = params;
  if (!input?.query) {
    return isAwaitingArguments(input, output)
      ? { type: "search", query: "", ...(toolName ? { toolName } : {}) }
      : undefined;
  }

  return {
    type: "search",
    query: input.query,
    ...(toolName ? { toolName } : {}),
    ...buildSearchToolDetailOutputFields(output),
  };
}

export function toFetchToolDetail(
  input: ParsedToolWebFetchInput | null,
  output: ParsedToolWebFetchOutput | null,
): ToolCallDetail | undefined {
  const url = input?.url ?? output?.url;
  if (!url) {
    return isAwaitingArguments(input, output) ? { type: "fetch", url: "" } : undefined;
  }

  return {
    type: "fetch",
    url,
    ...(input?.prompt ? { prompt: input.prompt } : {}),
    ...(output?.result ? { result: output.result } : {}),
    ...(output?.code !== undefined ? { code: output.code } : {}),
    ...(output?.codeText ? { codeText: output.codeText } : {}),
    ...(output?.bytes !== undefined ? { bytes: output.bytes } : {}),
    ...(output?.durationMs !== undefined ? { durationMs: output.durationMs } : {}),
  };
}

export function toolDetailBranchByName<
  Name extends string,
  InputSchema extends ToolDetailSchema,
  OutputSchema extends ToolDetailSchema,
>(
  name: Name,
  inputSchema: InputSchema,
  outputSchema: OutputSchema,
  mapper: (
    input: z.infer<InputSchema> | null,
    output: z.infer<OutputSchema> | null,
  ) => ToolCallDetail | undefined,
) {
  const shape: ToolDetailNameShape<Name, InputSchema, OutputSchema> = {
    name: z.literal(name),
    input: z.nullable(inputSchema),
    output: z.nullable(outputSchema),
  };
  const schema = z.object(shape);
  return schema.transform((value: z.infer<typeof schema>) => {
    // Zod v4 drops generic unknown-valued shape fields from object output inference here.
    const parsedValue = value as ToolDetailNameValue<Name, InputSchema, OutputSchema>;
    return mapper(parsedValue.input, parsedValue.output);
  });
}

export function toolDetailBranchByToolName<
  Name extends string,
  InputSchema extends ToolDetailSchema,
  OutputSchema extends ToolDetailSchema,
>(
  toolName: Name,
  inputSchema: InputSchema,
  outputSchema: OutputSchema,
  mapper: (
    input: z.infer<InputSchema> | null,
    output: z.infer<OutputSchema> | null,
  ) => ToolCallDetail | undefined,
) {
  const shape: ToolDetailToolNameShape<Name, InputSchema, OutputSchema> = {
    toolName: z.literal(toolName),
    input: z.nullable(inputSchema),
    output: z.nullable(outputSchema),
  };
  const schema = z.object(shape);
  return schema.transform((value: z.infer<typeof schema>) => {
    const parsedValue = value as ToolDetailToolNameValue<Name, InputSchema, OutputSchema>;
    return mapper(parsedValue.input, parsedValue.output);
  });
}

export function toolDetailBranchByNameWithCwd<
  Name extends string,
  InputSchema extends ToolDetailSchema,
  OutputSchema extends ToolDetailSchema,
>(
  name: Name,
  inputSchema: InputSchema,
  outputSchema: OutputSchema,
  mapper: (
    input: z.infer<InputSchema> | null,
    output: z.infer<OutputSchema> | null,
    cwd: string | null,
  ) => ToolCallDetail | undefined,
) {
  const shape: ToolDetailNameWithCwdShape<Name, InputSchema, OutputSchema> = {
    name: z.literal(name),
    input: z.nullable(inputSchema),
    output: z.nullable(outputSchema),
    cwd: z.string().optional().nullable(),
  };
  const schema = z.object(shape);
  return schema.transform((value: z.infer<typeof schema>) => {
    const parsedValue = value as ToolDetailNameWithCwdValue<Name, InputSchema, OutputSchema>;
    return mapper(parsedValue.input, parsedValue.output, parsedValue.cwd ?? null);
  });
}

interface ToolDetailEnvelope {
  input: unknown;
  output: unknown;
}

interface CompiledToolDetailBranch {
  discriminatorKey: "name" | "toolName";
  hasCwd: boolean;
  inputSchema: z.ZodType;
  outputSchema: z.ZodType;
  transform: (value: Record<string, unknown>) => ToolCallDetail | null | undefined;
}

interface CompiledToolDetailBranches {
  discriminatorKey: "name" | "toolName";
  byName: Map<string, CompiledToolDetailBranch[]>;
}

const compiledToolDetailBranchesCache = new WeakMap<object, CompiledToolDetailBranches | null>();

function getZodDef(schema: unknown): Record<string, unknown> | undefined {
  if (typeof schema !== "object" || schema === null) {
    return undefined;
  }
  const zod = (schema as { _zod?: { def?: Record<string, unknown> } })._zod;
  return zod?.def;
}

function extractLiteralString(schema: unknown): string | undefined {
  const def = getZodDef(schema);
  if (!def || def.type !== "literal") {
    return undefined;
  }
  if (Array.isArray(def.values) && def.values.length === 1 && typeof def.values[0] === "string") {
    return def.values[0];
  }
  if (typeof def.value === "string") {
    return def.value;
  }
  return undefined;
}

function unwrapNullableSchema(schema: unknown): z.ZodType | undefined {
  const def = getZodDef(schema);
  if (!def || def.type !== "nullable" || !def.innerType) {
    return undefined;
  }
  return def.innerType as z.ZodType;
}

function resolveBranchDiscriminator(
  shape: Record<string, unknown>,
  shapeKeys: string[],
): { discriminatorKey: "name" | "toolName"; hasCwd: boolean } | null {
  let discriminatorKey: "name" | "toolName";
  if ("name" in shape && !("toolName" in shape)) {
    discriminatorKey = "name";
  } else if ("toolName" in shape && !("name" in shape)) {
    discriminatorKey = "toolName";
  } else {
    return null;
  }
  if (shapeKeys.length === 4 && "cwd" in shape) {
    return { discriminatorKey, hasCwd: true };
  }
  if (shapeKeys.length === 3) {
    return { discriminatorKey, hasCwd: false };
  }
  return null;
}

function isObjectToTransformPipe(pipeDef: Record<string, unknown>): {
  shape: Record<string, unknown>;
  transform: (value: Record<string, unknown>) => ToolCallDetail | null | undefined;
} | null {
  const inDef = getZodDef(pipeDef.in);
  const outDef = getZodDef(pipeDef.out);
  if (
    !inDef ||
    inDef.type !== "object" ||
    typeof inDef.shape !== "object" ||
    inDef.shape === null ||
    !outDef ||
    outDef.type !== "transform" ||
    typeof outDef.transform !== "function" ||
    outDef.transform.length > 1
  ) {
    return null;
  }
  return {
    shape: inDef.shape as Record<string, unknown>,
    transform: outDef.transform as (
      value: Record<string, unknown>,
    ) => ToolCallDetail | null | undefined,
  };
}

function compileSingleToolDetailBranch(
  branch: unknown,
): { literal: string; compiled: CompiledToolDetailBranch } | null {
  const pipeDef = getZodDef(branch);
  if (!pipeDef || pipeDef.type !== "pipe") {
    return null;
  }
  const pipeInfo = isObjectToTransformPipe(pipeDef);
  if (!pipeInfo) {
    return null;
  }
  const disc = resolveBranchDiscriminator(pipeInfo.shape, Object.keys(pipeInfo.shape));
  if (!disc) {
    return null;
  }
  const literal = extractLiteralString(pipeInfo.shape[disc.discriminatorKey]);
  const inputSchema = unwrapNullableSchema(pipeInfo.shape.input);
  const outputSchema = unwrapNullableSchema(pipeInfo.shape.output);
  if (literal === undefined || !inputSchema || !outputSchema) {
    return null;
  }
  return {
    literal,
    compiled: {
      discriminatorKey: disc.discriminatorKey,
      hasCwd: disc.hasCwd,
      inputSchema,
      outputSchema,
      transform: pipeInfo.transform,
    },
  };
}

function extractBranchOptions(
  branches: z.ZodType<ToolCallDetail | null | undefined>,
  rootDef: Record<string, unknown>,
): unknown[] | null {
  if (rootDef.type === "union" && Array.isArray(rootDef.options)) {
    return rootDef.options;
  }
  if (rootDef.type === "pipe") {
    return [branches];
  }
  return null;
}

function compileToolDetailBranches(
  branches: z.ZodType<ToolCallDetail | null | undefined>,
): CompiledToolDetailBranches | null {
  const cached = compiledToolDetailBranchesCache.get(branches);
  if (cached !== undefined) {
    return cached;
  }
  const rootDef = getZodDef(branches);
  const options = rootDef ? extractBranchOptions(branches, rootDef) : null;
  if (!options || options.length === 0) {
    compiledToolDetailBranchesCache.set(branches, null);
    return null;
  }
  const byName = new Map<string, CompiledToolDetailBranch[]>();
  let discriminatorKey: "name" | "toolName" | null = null;
  for (let i = 0; i < options.length; i += 1) {
    const result = compileSingleToolDetailBranch(options[i]);
    if (!result) {
      compiledToolDetailBranchesCache.set(branches, null);
      return null;
    }
    if (discriminatorKey === null) {
      discriminatorKey = result.compiled.discriminatorKey;
    } else if (discriminatorKey !== result.compiled.discriminatorKey) {
      compiledToolDetailBranchesCache.set(branches, null);
      return null;
    }
    const existing = byName.get(result.literal);
    if (existing) {
      existing.push(result.compiled);
    } else {
      byName.set(result.literal, [result.compiled]);
    }
  }
  const compiled: CompiledToolDetailBranches = {
    discriminatorKey: discriminatorKey!,
    byName,
  };
  compiledToolDetailBranchesCache.set(branches, compiled);
  return compiled;
}

function buildBranchEnvelopeValue(
  branch: CompiledToolDetailBranch,
  key: string,
  input: unknown,
  output: unknown,
  cwd: unknown,
): Record<string, unknown> {
  if (branch.hasCwd && cwd !== undefined) {
    return {
      [branch.discriminatorKey]: key,
      input,
      output,
      cwd,
    };
  }
  return {
    [branch.discriminatorKey]: key,
    input,
    output,
  };
}

function isValidBranchCwd(branch: CompiledToolDetailBranch, rawCwd: unknown): boolean {
  return !branch.hasCwd || rawCwd === undefined || rawCwd === null || typeof rawCwd === "string";
}

function parseCompiledToolDetail(
  compiled: CompiledToolDetailBranches,
  envelope: unknown,
): ToolCallDetail | undefined {
  if (typeof envelope !== "object" || envelope === null) {
    return undefined;
  }
  const record = envelope as Record<string, unknown>;
  const key = record[compiled.discriminatorKey];
  if (typeof key !== "string") {
    return undefined;
  }
  const candidates = compiled.byName.get(key);
  if (!candidates) {
    return undefined;
  }
  const rawCwd = record.cwd;
  const rawOutput = record.output;
  const rawInput = record.input;
  const awaitingEntries: Array<{ branch: CompiledToolDetailBranch; output: unknown }> | null =
    rawInput !== null && (rawOutput === null || rawOutput === undefined) ? [] : null;

  for (let i = 0; i < candidates.length; i += 1) {
    const branch = candidates[i]!;
    if (!isValidBranchCwd(branch, rawCwd)) {
      continue;
    }
    const outputParsed =
      rawOutput === null
        ? { success: true as const, data: null }
        : branch.outputSchema.safeParse(rawOutput);
    if (!outputParsed.success) {
      continue;
    }
    if (awaitingEntries) {
      awaitingEntries.push({ branch, output: outputParsed.data });
    }
    const inputParsed =
      rawInput === null
        ? { success: true as const, data: null }
        : branch.inputSchema.safeParse(rawInput);
    if (!inputParsed.success) {
      continue;
    }
    const result = branch.transform(
      buildBranchEnvelopeValue(branch, key, inputParsed.data, outputParsed.data, rawCwd),
    );
    if (result) {
      return result;
    }
    // First branch whose schema matches wins in Zod union evaluation.
    break;
  }

  if (awaitingEntries) {
    for (let i = 0; i < awaitingEntries.length; i += 1) {
      const entry = awaitingEntries[i]!;
      const result = entry.branch.transform(
        buildBranchEnvelopeValue(entry.branch, key, null, entry.output, rawCwd),
      );
      if (result) {
        return result;
      }
      break;
    }
  }
  return undefined;
}

// A tool call streams before its arguments are complete: Claude's tool_use block opens with
// `input: {}` and fills in field by field, in whatever order the model writes them, and
// OpenCode's pending part carries `input: {}`. Until the call has output, arguments that do not
// yet satisfy the tool's schema are parsed as absent, so a known tool keeps its canonical detail
// kind (and its title and icon) from its first state.
export function parseKnownToolDetail<Envelope extends ToolDetailEnvelope>(
  branches: z.ZodType<ToolCallDetail | null | undefined>,
  envelope: Envelope,
): ToolCallDetail | undefined {
  const compiled = compileToolDetailBranches(branches);
  if (compiled) {
    return parseCompiledToolDetail(compiled, envelope);
  }
  const parsed = branches.safeParse(envelope);
  if (parsed.success && parsed.data) {
    return parsed.data;
  }
  if (envelope.input === null || (envelope.output !== null && envelope.output !== undefined)) {
    return undefined;
  }
  const awaiting = branches.safeParse({ ...envelope, input: null });
  return awaiting.success && awaiting.data ? awaiting.data : undefined;
}

export function isWebUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

// ---------------------------------------------------------------------------
// Fast structural parsers matching the exact semantics of the Zod schemas
// above without ZodError allocation or discriminated-union overhead on hot
// streaming and history-replay paths.
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function isOptionalFiniteNumber(value: unknown): value is number | undefined {
  return value === undefined || isFiniteNumber(value);
}

function isOptionalNullableFiniteNumber(value: unknown): value is number | null | undefined {
  return value === undefined || value === null || isFiniteNumber(value);
}

function isOptionalNonNegativeInt(value: unknown): value is number | undefined {
  return value === undefined || isNonNegativeInt(value);
}

function isStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    if (typeof value[i] !== "string") {
      return false;
    }
  }
  return true;
}

function extractPathField(value: Record<string, unknown>): string | undefined {
  if (typeof value.path === "string") {
    return value.path;
  }
  if (typeof value.file_path === "string") {
    return value.file_path;
  }
  if (typeof value.filePath === "string") {
    return value.filePath;
  }
  return undefined;
}

export function parseToolShellInput(value: unknown): ParsedToolShellInput | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const cwd = value.cwd;
  const directory = value.directory;
  if (!isOptionalString(cwd) || !isOptionalString(directory)) {
    return undefined;
  }
  const hasValidCommand = typeof value.command === "string" || isStringArray(value.command);
  const hasValidCmd =
    !hasValidCommand && (typeof value.cmd === "string" || isStringArray(value.cmd));
  if (!hasValidCommand && !hasValidCmd) {
    return undefined;
  }
  const rawCommand = "command" in value ? value.command : value.cmd;
  let command: string | undefined;
  if (typeof rawCommand === "string") {
    command = nonEmptyString(rawCommand);
  } else if (isStringArray(rawCommand)) {
    let joined = "";
    for (let i = 0; i < rawCommand.length; i += 1) {
      const trimmed = rawCommand[i]!.trim();
      if (trimmed.length > 0) {
        joined = joined.length > 0 ? `${joined} ${trimmed}` : trimmed;
      }
    }
    command = joined.length > 0 ? joined : undefined;
  }
  return {
    command,
    cwd: nonEmptyString(cwd) ?? nonEmptyString(directory),
  };
}

interface ShellOutputTextContainer {
  output?: string;
  text?: string;
  content?: string;
}

interface ShellOutputMetadata {
  exitCode?: number | null;
  exit_code?: number | null;
}

interface ShellOutputResult extends ShellOutputTextContainer {
  command?: string;
}

function isShellOutputTextContainer(value: unknown): value is ShellOutputTextContainer {
  return (
    isRecord(value) &&
    isOptionalString(value.output) &&
    isOptionalString(value.text) &&
    isOptionalString(value.content)
  );
}

function firstContainerText(container: ShellOutputTextContainer | undefined): string | undefined {
  if (!container) {
    return undefined;
  }
  return (
    nonEmptyString(container.output) ??
    nonEmptyString(container.text) ??
    nonEmptyString(container.content)
  );
}

function parseOptionalShellMetadata(
  value: unknown,
): { ok: true; data: ShellOutputMetadata | undefined } | { ok: false } {
  if (value === undefined) {
    return { ok: true, data: undefined };
  }
  if (
    !isRecord(value) ||
    !isOptionalNullableFiniteNumber(value.exitCode) ||
    !isOptionalNullableFiniteNumber(value.exit_code)
  ) {
    return { ok: false };
  }
  return { ok: true, data: value as ShellOutputMetadata };
}

function parseOptionalShellTextContainer(
  value: unknown,
): { ok: true; data: ShellOutputTextContainer | undefined } | { ok: false } {
  if (value === undefined) {
    return { ok: true, data: undefined };
  }
  if (!isShellOutputTextContainer(value)) {
    return { ok: false };
  }
  return { ok: true, data: value };
}

function parseOptionalShellResult(
  value: unknown,
): { ok: true; data: ShellOutputResult | undefined } | { ok: false } {
  if (value === undefined) {
    return { ok: true, data: undefined };
  }
  if (!isRecord(value) || !isOptionalString(value.command) || !isShellOutputTextContainer(value)) {
    return { ok: false };
  }
  return { ok: true, data: value as ShellOutputResult };
}

function hasValidShellOutputPrimitives(value: Record<string, unknown>): boolean {
  return (
    isOptionalString(value.command) &&
    isOptionalString(value.output) &&
    isOptionalString(value.text) &&
    isOptionalString(value.content) &&
    isOptionalString(value.aggregated_output) &&
    isOptionalString(value.aggregatedOutput) &&
    isOptionalNullableFiniteNumber(value.exitCode) &&
    isOptionalNullableFiniteNumber(value.exit_code)
  );
}

function resolveDirectShellOutputText(value: Record<string, unknown>): string | undefined {
  return (
    nonEmptyString(value.output) ??
    nonEmptyString(value.text) ??
    nonEmptyString(value.content) ??
    nonEmptyString(value.aggregated_output) ??
    nonEmptyString(value.aggregatedOutput)
  );
}

export function parseToolShellOutput(value: unknown): ParsedToolShellOutput | undefined {
  if (typeof value === "string") {
    return {
      command: undefined,
      output: extractCodexShellOutput(value),
      exitCode: undefined,
    };
  }
  if (!isRecord(value) || !hasValidShellOutputPrimitives(value)) {
    return undefined;
  }

  const metadata = parseOptionalShellMetadata(value.metadata);
  const structuredContent = parseOptionalShellTextContainer(value.structuredContent);
  const structuredContentSnake = parseOptionalShellTextContainer(value.structured_content);
  const result = parseOptionalShellResult(value.result);
  if (!metadata.ok || !structuredContent.ok || !structuredContentSnake.ok || !result.ok) {
    return undefined;
  }

  const rawText =
    resolveDirectShellOutputText(value) ??
    firstContainerText(structuredContent.data) ??
    firstContainerText(structuredContentSnake.data) ??
    firstContainerText(result.data);

  const exitCode =
    (value.exitCode as number | null | undefined) ??
    (value.exit_code as number | null | undefined) ??
    metadata.data?.exitCode ??
    metadata.data?.exit_code ??
    undefined;

  return {
    command: nonEmptyString(value.command) ?? nonEmptyString(result.data?.command),
    output: extractCodexShellOutput(rawText),
    exitCode,
  };
}

export function parseToolReadInput(value: unknown): ParsedToolReadInput | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const offset = value.offset;
  const limit = value.limit;
  if (!isOptionalFiniteNumber(offset) || !isOptionalFiniteNumber(limit)) {
    return undefined;
  }
  const filePath = extractPathField(value);
  if (filePath === undefined) {
    return undefined;
  }
  return { filePath, offset, limit };
}

interface ParsedReadChunk {
  text?: string;
  content?: string;
  output?: string;
}

type ParsedReadContent = string | ParsedReadChunk | ParsedReadChunk[];

interface ParsedReadPayload {
  content?: ParsedReadContent;
  text?: ParsedReadContent;
  output?: ParsedReadContent;
}

function isToolReadChunk(value: unknown): value is ParsedReadChunk {
  return (
    isRecord(value) &&
    isOptionalString(value.text) &&
    isOptionalString(value.content) &&
    isOptionalString(value.output) &&
    (value.text !== undefined || value.content !== undefined || value.output !== undefined)
  );
}

function isToolReadChunkArray(value: unknown): value is ParsedReadChunk[] {
  if (!Array.isArray(value)) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    if (!isToolReadChunk(value[i])) {
      return false;
    }
  }
  return true;
}

function isToolReadContent(value: unknown): value is ParsedReadContent {
  return typeof value === "string" || isToolReadChunk(value) || isToolReadChunkArray(value);
}

function isOptionalToolReadContent(value: unknown): value is ParsedReadContent | undefined {
  return value === undefined || isToolReadContent(value);
}

function isToolReadPayload(value: unknown): value is ParsedReadPayload {
  return (
    isRecord(value) &&
    isOptionalToolReadContent(value.content) &&
    isOptionalToolReadContent(value.text) &&
    isOptionalToolReadContent(value.output) &&
    (value.content !== undefined || value.text !== undefined || value.output !== undefined)
  );
}

function flattenReadPayload(payload: ParsedReadPayload): string | undefined {
  return (
    flattenToolReadContent(payload.content) ??
    flattenToolReadContent(payload.text) ??
    flattenToolReadContent(payload.output)
  );
}

export function parseToolReadOutput(value: unknown): ParsedToolReadOutput | undefined {
  if (typeof value === "string") {
    const xmlReadOutput = parseXmlReadOutput(value);
    if (xmlReadOutput) {
      return xmlReadOutput;
    }
    return { filePath: undefined, content: nonEmptyString(value) };
  }
  if (isToolReadChunk(value)) {
    return {
      filePath: undefined,
      content: flattenToolReadContent(value),
    };
  }
  if (isToolReadChunkArray(value)) {
    return {
      filePath: undefined,
      content: flattenToolReadContent(value),
    };
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const data = value.data;
  const structuredContent = value.structuredContent;
  const structuredContentSnake = value.structured_content;
  if (isToolReadPayload(value)) {
    return {
      filePath: undefined,
      content: flattenReadPayload(value),
    };
  }
  if (isToolReadPayload(data)) {
    return {
      filePath: undefined,
      content: flattenReadPayload(data),
    };
  }
  if (isToolReadPayload(structuredContent)) {
    return {
      filePath: undefined,
      content: flattenReadPayload(structuredContent),
    };
  }
  if (isToolReadPayload(structuredContentSnake)) {
    return {
      filePath: undefined,
      content: flattenReadPayload(structuredContentSnake),
    };
  }
  return undefined;
}

export function parseToolReadOutputWithPath(value: unknown): ParsedToolReadOutput | undefined {
  const contentOnly = parseToolReadOutput(value);
  if (contentOnly !== undefined) {
    return contentOnly;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const filePath = extractPathField(value);
  if (
    filePath === undefined ||
    !isOptionalToolReadContent(value.content) ||
    !isOptionalToolReadContent(value.text) ||
    !isOptionalToolReadContent(value.output)
  ) {
    return undefined;
  }
  return {
    filePath,
    content:
      flattenToolReadContent(value.content) ??
      flattenToolReadContent(value.text) ??
      flattenToolReadContent(value.output),
  };
}

export function parseToolWriteInput(value: unknown): ParsedToolWriteInput | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const filePath = extractPathField(value);
  if (
    filePath === undefined ||
    !isOptionalString(value.content) ||
    !isOptionalString(value.new_content) ||
    !isOptionalString(value.newContent)
  ) {
    return undefined;
  }
  return {
    filePath,
    content:
      nonEmptyString(value.content) ??
      nonEmptyString(value.new_content) ??
      nonEmptyString(value.newContent),
  };
}

export function parseToolWriteOutput(value: unknown): ParsedToolWriteOutput | undefined {
  if (typeof value === "string") {
    return {
      filePath: undefined,
      content: undefined,
    };
  }
  if (
    !isRecord(value) ||
    !isOptionalString(value.content) ||
    !isOptionalString(value.new_content) ||
    !isOptionalString(value.newContent)
  ) {
    return undefined;
  }
  return {
    filePath: extractPathField(value),
    content:
      nonEmptyString(value.content) ??
      nonEmptyString(value.new_content) ??
      nonEmptyString(value.newContent),
  };
}

function isToolEditTextRecord(value: Record<string, unknown>): boolean {
  return (
    isOptionalString(value.old_string) &&
    isOptionalString(value.old_str) &&
    isOptionalString(value.oldContent) &&
    isOptionalString(value.old_content) &&
    isOptionalString(value.new_string) &&
    isOptionalString(value.new_str) &&
    isOptionalString(value.newContent) &&
    isOptionalString(value.new_content) &&
    isOptionalString(value.content) &&
    isOptionalString(value.patch) &&
    isOptionalString(value.diff) &&
    isOptionalString(value.unified_diff) &&
    isOptionalString(value.unifiedDiff)
  );
}

export function parseToolEditInput(value: unknown): ParsedToolEditInput | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const filePath = extractPathField(value);
  if (filePath === undefined || !isToolEditTextRecord(value)) {
    return undefined;
  }
  return {
    filePath,
    oldString:
      nonEmptyString(value.old_string) ??
      nonEmptyString(value.old_str) ??
      nonEmptyString(value.oldContent) ??
      nonEmptyString(value.old_content),
    newString:
      nonEmptyString(value.new_string) ??
      nonEmptyString(value.new_str) ??
      nonEmptyString(value.newContent) ??
      nonEmptyString(value.new_content) ??
      nonEmptyString(value.content),
    unifiedDiff: truncateDiffText(
      nonEmptyString(value.patch) ??
        nonEmptyString(value.diff) ??
        nonEmptyString(value.unified_diff) ??
        nonEmptyString(value.unifiedDiff),
    ),
  };
}

function parseToolEditOutputFile(
  value: unknown,
): { filePath: string; unifiedDiff: string | undefined } | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const filePath = extractPathField(value);
  if (
    filePath === undefined ||
    !isOptionalString(value.patch) ||
    !isOptionalString(value.diff) ||
    !isOptionalString(value.unified_diff) ||
    !isOptionalString(value.unifiedDiff)
  ) {
    return undefined;
  }
  return {
    filePath,
    unifiedDiff: truncateDiffText(
      nonEmptyString(value.patch) ??
        nonEmptyString(value.diff) ??
        nonEmptyString(value.unified_diff) ??
        nonEmptyString(value.unifiedDiff),
    ),
  };
}

function buildParsedToolEditOutput(
  filePath: string | undefined,
  value: Record<string, unknown>,
): ParsedToolEditOutput {
  return {
    filePath,
    newString:
      nonEmptyString(value.newContent) ??
      nonEmptyString(value.new_content) ??
      nonEmptyString(value.content),
    unifiedDiff: truncateDiffText(
      nonEmptyString(value.patch) ??
        nonEmptyString(value.diff) ??
        nonEmptyString(value.unified_diff) ??
        nonEmptyString(value.unifiedDiff),
    ),
  };
}

function parseToolEditOutputFiles(files: unknown): ParsedToolEditOutput | undefined {
  if (!Array.isArray(files) || files.length === 0) {
    return undefined;
  }
  const first = parseToolEditOutputFile(files[0]);
  if (first === undefined) {
    return undefined;
  }
  for (let i = 1; i < files.length; i += 1) {
    if (parseToolEditOutputFile(files[i]) === undefined) {
      return undefined;
    }
  }
  return {
    filePath: first.filePath,
    unifiedDiff: first.unifiedDiff,
    newString: undefined,
  };
}

export function parseToolEditOutput(value: unknown): ParsedToolEditOutput | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const filePath = extractPathField(value);
  const isEditText = isToolEditTextRecord(value);
  if (filePath !== undefined && isEditText) {
    return buildParsedToolEditOutput(filePath, value);
  }
  const fromFiles = parseToolEditOutputFiles(value.files);
  if (fromFiles !== undefined) {
    return fromFiles;
  }
  if (isEditText) {
    return buildParsedToolEditOutput(undefined, value);
  }
  return undefined;
}

export function parseToolSearchInput(value: unknown): ParsedToolSearchInput | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if (typeof value.query === "string") {
    return { query: value.query };
  }
  if (typeof value.q === "string") {
    return { query: value.q };
  }
  if (typeof value.pattern === "string") {
    return { query: value.pattern };
  }
  return undefined;
}

export function parseToolGlobOutput(value: unknown): ParsedToolGlobOutput | undefined {
  if (
    !isRecord(value) ||
    !isFiniteNumber(value.durationMs) ||
    !isNonNegativeInt(value.numFiles) ||
    !isStringArray(value.filenames) ||
    typeof value.truncated !== "boolean"
  ) {
    return undefined;
  }
  return {
    durationMs: value.durationMs,
    numFiles: value.numFiles,
    filenames: value.filenames,
    truncated: value.truncated,
  };
}

export function parseToolGrepOutput(value: unknown): ParsedToolGrepOutput | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const mode = value.mode;
  if (
    mode !== undefined &&
    mode !== "content" &&
    mode !== "files_with_matches" &&
    mode !== "count"
  ) {
    return undefined;
  }
  if (
    !isNonNegativeInt(value.numFiles) ||
    !isStringArray(value.filenames) ||
    !isOptionalString(value.content) ||
    !isOptionalNonNegativeInt(value.numLines) ||
    !isOptionalNonNegativeInt(value.numMatches) ||
    !isOptionalNonNegativeInt(value.appliedLimit) ||
    !isOptionalNonNegativeInt(value.appliedOffset)
  ) {
    return undefined;
  }
  return {
    mode,
    numFiles: value.numFiles,
    filenames: value.filenames,
    content: value.content,
    numLines: value.numLines,
    numMatches: value.numMatches,
    appliedLimit: value.appliedLimit,
    appliedOffset: value.appliedOffset,
  };
}

export function parseToolWebFetchInput(value: unknown): ParsedToolWebFetchInput | undefined {
  if (!isRecord(value) || typeof value.url !== "string" || !isOptionalString(value.prompt)) {
    return undefined;
  }
  return {
    url: value.url,
    prompt: value.prompt,
  };
}

export function parseToolWebFetchOutput(value: unknown): ParsedToolWebFetchOutput | undefined {
  if (
    !isRecord(value) ||
    !isNonNegativeInt(value.bytes) ||
    !isInt(value.code) ||
    typeof value.codeText !== "string" ||
    typeof value.result !== "string" ||
    !isFiniteNumber(value.durationMs) ||
    typeof value.url !== "string"
  ) {
    return undefined;
  }
  return {
    bytes: value.bytes,
    code: value.code,
    codeText: value.codeText,
    result: value.result,
    durationMs: value.durationMs,
    url: value.url,
  };
}

export function parseToolWebSearchOutput(value: unknown): ParsedToolWebSearchOutput | undefined {
  if (
    !isRecord(value) ||
    typeof value.query !== "string" ||
    !isFiniteNumber(value.durationSeconds) ||
    !Array.isArray(value.results)
  ) {
    return undefined;
  }
  for (let i = 0; i < value.results.length; i += 1) {
    const entry = value.results[i];
    if (typeof entry === "string") {
      continue;
    }
    if (
      !isRecord(entry) ||
      typeof entry.tool_use_id !== "string" ||
      !Array.isArray(entry.content)
    ) {
      return undefined;
    }
    for (let j = 0; j < entry.content.length; j += 1) {
      const hit = entry.content[j];
      if (!isRecord(hit) || typeof hit.title !== "string" || typeof hit.url !== "string") {
        return undefined;
      }
    }
  }
  return {
    query: value.query,
    results: value.results as ParsedToolWebSearchOutput["results"],
    durationSeconds: value.durationSeconds,
  };
}
