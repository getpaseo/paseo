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

const subagentSchema = z.object({ subagent_type: text, description: text, subagent_id: text });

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
}

/** The text of a call's ACP `content` blocks. */
export function toolCallText(content: AcpToolCallSnapshot["content"]): string | undefined {
  const blocks = contentSchema.safeParse(content).data ?? [];
  return blocks.flatMap((block) => block.content?.text || []).join("\n") || undefined;
}

function failureText(parts: Parts): string | undefined {
  if (parts.call.status !== "failed") return undefined;
  return toolCallText(parts.call.content);
}

// A running command's content is its description, so output comes from `rawOutput` alone.
function shellDetail(parts: Parts): ProviderToolCallDetail {
  const { call, input, output } = parts;
  const finished = call.status === "completed" || call.status === "failed";
  // Grok sends 0 while a command runs, and -1 when it has no exit status.
  const hasExitStatus = finished && output.exit_code !== undefined && output.exit_code >= 0;
  const command = input.command ?? call.title;
  const cwd = output.current_dir || undefined;
  const outputText = output.output_for_prompt || failureText(parts);
  const exitCode = hasExitStatus ? output.exit_code : undefined;
  return { type: "shell", command, cwd, output: outputText, exitCode };
}

// The `content` blocks number each line; `raw_output` is the file as written.
function readDetail(parts: Parts): ProviderToolCallDetail {
  const { call, input, output } = parts;
  const filePath = call.locations[0] ?? input.target_file ?? input.target_directory ?? call.title;
  const content = output.FileContent?.raw_output ?? toolCallText(parts.call.content);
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
  const content = matchLines?.join("\n") ?? toolCallText(parts.call.content);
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

// The row for the call that starts a subagent; the subagent's own session holds its transcript.
function subagentDetail(call: AcpToolCallSnapshot): ProviderToolCallDetail {
  const input = subagentSchema.safeParse(call.input).data ?? {};
  const output = subagentSchema.safeParse(call.output).data ?? {};
  return {
    type: "sub_agent",
    subAgentType: input.subagent_type ?? output.subagent_type,
    description: input.description,
    childSessionId: output.subagent_id,
    log: "",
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
  const parts: Parts = { call, input, output };
  const tool = parts.output.type ?? parts.input.variant ?? "";
  if (!Object.hasOwn(DETAILS, tool)) return undefined;
  return DETAILS[tool](parts);
}

function toolName(call: AcpToolCallSnapshot, context: AcpToolCallContext) {
  if (context.previous) return context.previous.name;
  // A call opens titled with its tool name, such as `read_file`; later updates retitle it.
  const opening = /^[A-Za-z][\w.-]*$/.test(call.title) ? call.title : undefined;
  return call.name ?? opening;
}

export function mapGrokToolCall(
  call: AcpToolCallSnapshot,
  context: AcpToolCallContext,
): AcpToolCallSnapshot {
  const name = toolName(call, context);
  const detail = name === "spawn_subagent" ? subagentDetail(call) : detailFor(call);
  const mapped: AcpToolCallSnapshot = { ...call };
  if (name) mapped.name = name;
  if (detail) mapped.detail = detail;
  return mapped;
}
