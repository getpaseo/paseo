import type { AcpToolCallContext, AcpToolCallSnapshot } from "@getpaseo/plugin/server/acp";
import type { ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import { z } from "zod";

const text = z.string().optional().catch(undefined);
const count = z.number().int().optional().catch(undefined);

const inputSchema = z.object({
  variant: text,
  command: text,
  target_file: text,
  target_directory: text,
  pattern: text,
  offset: count,
  limit: count,
});

const outputSchema = z.object({
  type: text,
  output_for_prompt: text,
  exit_code: count,
  current_dir: text,
  FileContent: z.object({ raw_output: z.string() }).optional().catch(undefined),
  match_count: count,
  file_matches: z
    .array(
      z.object({
        path: z.string(),
        matches: z.array(z.object({ line_number: z.number(), content: z.string() })),
      }),
    )
    .optional()
    .catch(undefined),
});

const contentSchema = z.array(
  z
    .object({
      type: z.string(),
      content: z.object({ type: z.string(), text }).optional().catch(undefined),
      path: text,
      oldText: z.string().nullish().catch(undefined),
      newText: text,
    })
    .catch({ type: "unknown" }),
);

interface Parts {
  call: AcpToolCallSnapshot;
  input: z.infer<typeof inputSchema>;
  output: z.infer<typeof outputSchema>;
  content: z.infer<typeof contentSchema>;
}

function contentText({ content }: Parts): string | undefined {
  return content.flatMap((block) => block.content?.text || []).join("\n") || undefined;
}

// A running command's content is its description, so output comes from `rawOutput` alone.
function shellDetail(parts: Parts): ProviderToolCallDetail {
  const { call, input, output } = parts;
  const finished = call.status === "completed" || call.status === "failed";
  const failureText = call.status === "failed" ? contentText(parts) : undefined;
  return {
    type: "shell",
    command: input.command ?? call.title,
    cwd: output.current_dir || undefined,
    output: output.output_for_prompt || failureText,
    // Grok sends 0 while a command runs, and -1 when it has no exit status.
    exitCode:
      finished && output.exit_code !== undefined && output.exit_code >= 0
        ? output.exit_code
        : undefined,
  };
}

// The `content` blocks number each line; `raw_output` is the file as written.
function readDetail(parts: Parts): ProviderToolCallDetail {
  const { call, input, output } = parts;
  return {
    type: "read",
    filePath: call.locations[0] ?? input.target_file ?? input.target_directory ?? call.title,
    content: output.FileContent?.raw_output ?? contentText(parts),
    offset: input.offset,
    limit: input.limit,
  };
}

function searchDetail({ call, input, output }: Parts): ProviderToolCallDetail {
  const files = output.file_matches;
  return {
    type: "search",
    toolName: "grep",
    query: input.pattern ?? call.title,
    content: files
      ?.flatMap(({ path, matches }) =>
        matches.map((match) => `${path}:${match.line_number}: ${match.content}`),
      )
      .join("\n"),
    filePaths: files?.map((file) => file.path),
    numMatches: output.match_count,
  };
}

// A new file's diff has `oldText: null`, which the standard row would read as "unchanged side".
function newFileDetail({ content }: Parts): ProviderToolCallDetail | undefined {
  const diff = content.find((block) => block.type === "diff" && block.oldText === null);
  if (!diff?.path) return undefined;
  return { type: "edit", filePath: diff.path, oldString: "", newString: diff.newText };
}

// `rawOutput.type` names the tool once it answers; `rawInput.variant` names it while it runs.
const DETAILS: Readonly<Record<string, (parts: Parts) => ProviderToolCallDetail>> = {
  Bash: shellDetail,
  ReadFile: readDetail,
  ListDir: readDetail,
  Grep: searchDetail,
  GrepSearch: searchDetail,
};

function detailFor(call: AcpToolCallSnapshot): ProviderToolCallDetail | undefined {
  const parts: Parts = {
    call,
    input: inputSchema.safeParse(call.input).data ?? {},
    output: outputSchema.safeParse(call.output).data ?? {},
    content: contentSchema.safeParse(call.content).data ?? [],
  };
  const tool = parts.output.type ?? parts.input.variant ?? "";
  return Object.hasOwn(DETAILS, tool) ? DETAILS[tool](parts) : newFileDetail(parts);
}

export function mapGrokToolCall(
  call: AcpToolCallSnapshot,
  context: AcpToolCallContext,
): AcpToolCallSnapshot {
  // A call opens titled with its tool name, such as `read_file`; later updates retitle it.
  const opening = /^[A-Za-z][\w.-]*$/.test(call.title) ? call.title : undefined;
  const name = context.previous ? context.previous.name : (call.name ?? opening);
  const detail = detailFor(call);
  return { ...call, ...(name ? { name } : {}), ...(detail ? { detail } : {}) };
}
