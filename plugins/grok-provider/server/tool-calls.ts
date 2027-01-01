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
  // Grok sends 0 while a command runs, and -1 when it has no exit status.
  const hasExitStatus = finished && output.exit_code !== undefined && output.exit_code >= 0;
  const command = input.command ?? call.title;
  const cwd = output.current_dir || undefined;
  const outputText = output.output_for_prompt || failureText;
  const exitCode = hasExitStatus ? output.exit_code : undefined;
  return { type: "shell", command, cwd, output: outputText, exitCode };
}

// The `content` blocks number each line; `raw_output` is the file as written.
function readDetail(parts: Parts): ProviderToolCallDetail {
  const { call, input, output } = parts;
  const filePath = call.locations[0] ?? input.target_file ?? input.target_directory ?? call.title;
  const content = output.FileContent?.raw_output ?? contentText(parts);
  return {
    type: "read",
    filePath,
    content,
    offset: input.offset,
    limit: input.limit,
  };
}

function searchDetail(parts: Parts): ProviderToolCallDetail {
  const { call, input, output } = parts;
  const files = output.file_matches;
  const matchLines = files?.flatMap(({ path, matches }) =>
    matches.map((match) => `${path}:${match.line_number}: ${match.content}`),
  );
  // A failed search has no matches, only the text that explains why.
  const content = matchLines?.join("\n") ?? contentText(parts);
  const filePaths = files?.map((file) => file.path);
  const query = input.pattern ?? call.title;
  return {
    type: "search",
    toolName: "grep",
    query,
    content,
    filePaths,
    numMatches: output.match_count,
  };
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
  const input = inputSchema.safeParse(call.input).data ?? {};
  const output = outputSchema.safeParse(call.output).data ?? {};
  const content = contentSchema.safeParse(call.content).data ?? [];
  const parts: Parts = { call, input, output, content };
  const tool = parts.output.type ?? parts.input.variant ?? "";
  return Object.hasOwn(DETAILS, tool) ? DETAILS[tool](parts) : undefined;
}

export function mapGrokToolCall(
  call: AcpToolCallSnapshot,
  context: AcpToolCallContext,
): AcpToolCallSnapshot {
  // A call opens titled with its tool name, such as `read_file`; later updates retitle it.
  const opening = /^[A-Za-z][\w.-]*$/.test(call.title) ? call.title : undefined;
  const name = context.previous ? context.previous.name : (call.name ?? opening);
  const detail = detailFor(call);
  const mapped: AcpToolCallSnapshot = { ...call };
  if (name) mapped.name = name;
  if (detail) mapped.detail = detail;
  return mapped;
}
