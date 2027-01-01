import type {
  AcpToolCallContext,
  AcpToolCallSnapshot,
  AcpToolCallTimelineResult,
} from "@getpaseo/plugin/server/acp";
import type {
  ProviderTimelineItem,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { grokPlanTimeline } from "./plan.js";
import { visibleReply } from "./wrappers.js";

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001B(?:\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

const stripAnsi = (value: string): string => value.replace(ANSI_RE, "");

const text = z.string().optional().catch(undefined);
const count = z.number().int().optional().catch(undefined);

const inputSchema = z.object({
  variant: text,
  command: text,
  code: text,
  path: text,
  file_path: text,
  target_file: text,
  target_directory: text,
  pattern: text,
  query: text,
  offset: count,
  limit: count,
  task_ids: z.array(z.string()).optional().catch(undefined),
});

const outputSchema = z.object({
  type: text,
  text,
  output: text,
  output_for_prompt: text,
  summary: text,
  exit_code: count,
  current_dir: text,
  command: text,
  content: text,
  subagent_id: text,
  subagent_type: text,
  FileContent: z.object({ raw_output: z.string() }).optional().catch(undefined),
  Content: z.object({ content: z.string() }).optional().catch(undefined),
  EditsApplied: z
    .object({
      old_string: text,
      new_string: text,
      absolute_path: text,
      tool_output_for_prompt: text,
      tool_output_for_prompt_concise: text,
    })
    .optional()
    .catch(undefined),
  Result: z
    .object({
      command: text,
      status: text,
      exit_code: count,
      signal: z.string().nullish().catch(undefined),
      output: text,
      output_for_prompt: text,
    })
    .optional()
    .catch(undefined),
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

const subagentSchema = z.object({
  subagent_type: text,
  description: text,
  subagent_id: text,
  text,
  output: text,
});

const diffDetailSchema = z.object({
  old_string: text,
  new_string: text,
  old_line: count,
  new_line: count,
  context_before: text,
  context_after: text,
});

const contentSchema = z.array(
  z
    .object({
      type: z.string(),
      path: text,
      oldText: z.string().nullish().catch(undefined),
      newText: z.string().nullish().catch(undefined),
      content: z.object({ type: z.string(), text }).optional().catch(undefined),
      _meta: z
        .object({ details: z.array(diffDetailSchema).optional().catch(undefined) })
        .optional()
        .catch(undefined),
    })
    .catch({ type: "unknown" }),
);

const searchToolsSchema = z.object({
  results: z.array(
    z.object({
      server: text,
      tools: z
        .array(z.object({ tool_name: text, name: text, description: text }))
        .optional()
        .catch(undefined),
    }),
  ),
});

interface Parts {
  call: AcpToolCallSnapshot;
  input: z.infer<typeof inputSchema>;
  output: z.infer<typeof outputSchema>;
}

/** The text of a call's ACP `content` blocks. */
export function toolCallText(content: AcpToolCallSnapshot["content"]): string | undefined {
  const blocks = contentSchema.safeParse(content).data ?? [];
  const joined = blocks.flatMap((block) => block.content?.text || []).join("\n");
  return joined ? stripAnsi(joined) : undefined;
}

function shellDetail(parts: Parts): ProviderToolCallDetail {
  const { call, input, output } = parts;
  const finished = call.status === "completed" || call.status === "failed";
  // Grok sends 0 while a command runs, and -1 when it has no exit status.
  const hasExitStatus = finished && output.exit_code !== undefined && output.exit_code >= 0;
  const rawOutputText =
    output.output_for_prompt || (call.status === "failed" ? toolCallText(call.content) : undefined);
  return {
    type: "shell",
    command: input.command ?? output.command ?? call.title,
    cwd: output.current_dir || undefined,
    output: rawOutputText !== undefined ? stripAnsi(rawOutputText) : undefined,
    exitCode: hasExitStatus ? output.exit_code : undefined,
  };
}

function backgroundShellDetail(parts: Parts): ProviderToolCallDetail {
  const { call, input, output } = parts;
  const summary = output.summary ?? toolCallText(call.content) ?? "Running in background";
  return {
    type: "shell",
    command: input.command ?? output.command ?? call.title.replace(/^\[bg\]\s*/, ""),
    output: stripAnsi(summary),
  };
}

function readDetail(parts: Parts): ProviderToolCallDetail {
  const { call, input, output } = parts;
  return {
    type: "read",
    filePath: call.locations[0] ?? input.target_file ?? input.target_directory ?? call.title,
    content:
      output.FileContent?.raw_output ?? output.Content?.content ?? toolCallText(call.content),
    offset: input.offset,
    limit: input.limit,
  };
}

function listOrGlobDetail(parts: Parts): ProviderToolCallDetail {
  const { call, input, output } = parts;
  const query = input.target_directory ?? input.pattern ?? call.title;
  const isGlob =
    call.name === "glob" ||
    /[*?[\]{}]/.test(query) ||
    (call.kind === "other" && call.title.startsWith("List `"));
  if (!isGlob) return readDetail(parts);
  const raw = output.Content?.content ?? toolCallText(call.content);
  const filePaths = raw
    ?.split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return {
    type: "search",
    toolName: "glob",
    query,
    content: raw,
    filePaths,
    numFiles: filePaths?.length,
  };
}

function searchDetail(parts: Parts): ProviderToolCallDetail {
  const { call, input, output } = parts;
  const files = output.file_matches;
  const matchLines = files?.flatMap(({ path, matches }) =>
    matches.map((match) => `${path}:${match.line_number}: ${match.content}`),
  );
  return {
    type: "search",
    toolName: "grep",
    query: input.pattern ?? call.title,
    content: matchLines?.join("\n") ?? toolCallText(call.content),
    filePaths: files?.map((file) => file.path),
    numMatches: output.match_count,
  };
}

const splitLines = (value: string | undefined): string[] =>
  !value ? [] : (value.endsWith("\n") ? value.slice(0, -1) : value).split("\n");

function buildUnifiedDiff(
  filePath: string,
  details: ReadonlyArray<z.infer<typeof diffDetailSchema>>,
): string | undefined {
  const hunks = [`--- a/${filePath}`, `+++ b/${filePath}`];
  for (const entry of details) {
    const before = splitLines(entry.context_before);
    const oldLines = splitLines(entry.old_string);
    const newLines = splitLines(entry.new_string);
    const after = splitLines(entry.context_after);
    if (!oldLines.length && !newLines.length) continue;
    const oldStart = Math.max(1, (entry.old_line ?? 1) - before.length);
    const newStart = Math.max(1, (entry.new_line ?? oldStart) - before.length);
    hunks.push(
      `@@ -${oldStart},${before.length + oldLines.length + after.length} +${newStart},${before.length + newLines.length + after.length} @@`,
      ...before.map((line) => ` ${line}`),
      ...oldLines.map((line) => `-${line}`),
      ...newLines.map((line) => `+${line}`),
      ...after.map((line) => ` ${line}`),
    );
  }
  return hunks.length > 2 ? hunks.join("\n") : undefined;
}

function deleteDetail({ call, input, output }: Parts): ProviderToolCallDetail {
  const targetPath = input.path ?? output.EditsApplied?.absolute_path ?? call.title;
  const textOut =
    output.EditsApplied?.tool_output_for_prompt ??
    output.EditsApplied?.tool_output_for_prompt_concise ??
    `Deleted ${targetPath}`;
  return { type: "plain_text", label: targetPath, text: textOut, icon: "pencil" };
}

function editContextDetail(parts: Parts): ProviderToolCallDetail | undefined {
  const { call, input, output } = parts;
  if (call.kind === "delete" || call.name === "Delete") return deleteDetail(parts);
  const diff = (contentSchema.safeParse(call.content).data ?? []).find((b) => b.type === "diff");
  const details = diff?._meta?.details;
  if (!diff || !details?.length) return undefined;
  const filePath =
    diff.path ??
    output.EditsApplied?.absolute_path ??
    input.file_path ??
    call.locations[0] ??
    call.title;
  const unifiedDiff = buildUnifiedDiff(filePath, details);
  if (!unifiedDiff) return undefined;
  return {
    type: "edit",
    filePath,
    oldString: diff.oldText ?? undefined,
    newString: diff.newText ?? undefined,
    unifiedDiff,
  };
}

function formatSearchTools(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = searchToolsSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return undefined;
    const lines = parsed.data.results.flatMap((group) =>
      (group.tools ?? []).map((tool) => {
        const name = tool.tool_name ?? tool.name ?? "tool";
        const label = group.server ? `${group.server}/${name}` : name;
        return tool.description ? `${label} — ${tool.description}` : label;
      }),
    );
    return lines.length ? lines.join("\n") : undefined;
  } catch {
    return undefined;
  }
}

function searchToolDetail(parts: Parts): ProviderToolCallDetail {
  const { call, input, output } = parts;
  const query = input.query ?? call.title.replace(/^Search tools\s*/i, "");
  return {
    type: "plain_text",
    label: query || "Search tools",
    text: formatSearchTools(output.content) ?? output.content ?? toolCallText(call.content),
    icon: "search",
  };
}

function taskOutputDetail(parts: Parts): ProviderToolCallDetail {
  const { call, input, output } = parts;
  const res = output.Result;
  const command = res?.command ?? input.task_ids?.[0] ?? "background task";
  const lines: string[] = [];
  if (res?.status) {
    const code = res.exit_code !== undefined ? ` (exit code ${res.exit_code})` : "";
    const sig = res.signal ? ` (signal ${res.signal})` : "";
    lines.push(`Status: ${res.status}${code}${sig}`);
  }
  const body = res?.output_for_prompt ?? res?.output ?? toolCallText(call.content);
  if (body) lines.push(stripAnsi(body).trimEnd());
  return {
    type: "plain_text",
    label: `Wait · ${command}`,
    text: lines.join("\n") || undefined,
    icon: "square_terminal",
  };
}

function subagentDetail(call: AcpToolCallSnapshot): ProviderToolCallDetail {
  const input = subagentSchema.safeParse(call.input).data ?? {};
  const output = subagentSchema.safeParse(call.output).data ?? {};
  const idFromText = /^subagent_id:\s*(\S+)/m.exec(
    output.text ?? toolCallText(call.content) ?? "",
  )?.[1];
  return {
    type: "sub_agent",
    subAgentType: input.subagent_type ?? output.subagent_type,
    description: input.description ?? call.title,
    childSessionId: output.subagent_id ?? idFromText,
    log: output.output ? visibleReply(output.output, { ended: true }) : "",
  };
}

const DETAILS: Readonly<Record<string, (parts: Parts) => ProviderToolCallDetail | undefined>> = {
  Bash: shellDetail,
  BackgroundTaskStarted: backgroundShellDetail,
  ReadFile: readDetail,
  ListDir: listOrGlobDetail,
  Grep: searchDetail,
  GrepSearch: searchDetail,
  SearchReplace: editContextDetail,
  SearchTool: searchToolDetail,
  TaskOutput: taskOutputDetail,
  search_tool: searchToolDetail,
  glob: listOrGlobDetail,
  get_command_or_subagent_output: taskOutputDetail,
};

function detailFor(call: AcpToolCallSnapshot): ProviderToolCallDetail | undefined {
  const input = inputSchema.safeParse(call.input).data ?? {};
  const output = outputSchema.safeParse(call.output).data ?? {};
  const parts: Parts = { call, input, output };
  if (call.kind === "delete" || call.name === "Delete") return editContextDetail(parts);
  if (
    call.name === "spawn_subagent" ||
    input.variant === "Task" ||
    output.type === "SubagentCompleted"
  ) {
    return subagentDetail(call);
  }
  if (call.title === "Execute code" || input.code !== undefined) {
    return { type: "shell", command: input.code ?? call.title, output: toolCallText(call.content) };
  }
  const key = output.type ?? input.variant ?? call.name ?? "";
  return Object.hasOwn(DETAILS, key) ? DETAILS[key](parts) : undefined;
}

function toolName(call: AcpToolCallSnapshot, context: AcpToolCallContext) {
  if (context.previous?.name) return context.previous.name;
  const opening = /^[A-Za-z][\w.-]*$/.test(call.title) ? call.title : undefined;
  return call.name ?? opening;
}

export function mapGrokToolCall(
  call: AcpToolCallSnapshot,
  context: AcpToolCallContext,
): AcpToolCallSnapshot {
  const name = toolName(call, context);
  const mapped: AcpToolCallSnapshot = name ? { ...call, name } : { ...call };
  const detail = detailFor(mapped);
  if (detail) mapped.detail = detail;
  if (call.kind === "delete" || name === "Delete") mapped.name = "Delete";
  if (
    mapped.status === "completed" &&
    mapped.detail?.type === "shell" &&
    typeof mapped.detail.exitCode === "number" &&
    mapped.detail.exitCode > 0
  ) {
    mapped.status = "failed";
  }
  return mapped;
}

export function grokToolCallTimeline(
  call: AcpToolCallSnapshot,
): AcpToolCallTimelineResult | undefined {
  const plan = grokPlanTimeline(call);
  if (plan !== undefined) return plan;
  const outputType =
    call.output && typeof call.output === "object" && !Array.isArray(call.output)
      ? (call.output as { type?: unknown }).type
      : undefined;
  if (call.name === "todo_write" || outputType === "Todo" || call.title === "Updating plan") {
    return { items: [] };
  }
  return undefined;
}

export function buildCompletedBackgroundShellItem(input: {
  toolCallId: string;
  command: string;
  cwd?: string;
  output?: string;
  exitCode?: number | null;
  signal?: string | null;
}): ProviderTimelineItem {
  const failed =
    (typeof input.exitCode === "number" && input.exitCode !== 0) || Boolean(input.signal);
  const output =
    [
      input.output ? stripAnsi(input.output).trimEnd() : "",
      input.signal ? `Terminated by signal ${input.signal}` : "",
    ]
      .filter(Boolean)
      .join("\n") || undefined;
  const base = {
    type: "tool_call" as const,
    id: input.toolCallId,
    callId: input.toolCallId,
    name: "run_terminal_command",
    detail: {
      type: "shell" as const,
      command: input.command,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(output ? { output } : {}),
      ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
    },
  };
  return failed
    ? {
        ...base,
        status: "failed",
        error: input.signal
          ? `Terminated by signal ${input.signal}`
          : `Exit code ${input.exitCode ?? 1}`,
      }
    : { ...base, status: "completed", error: null };
}
