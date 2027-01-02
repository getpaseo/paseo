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

const text = z.string().optional().catch(undefined);
const count = z.number().int().optional().catch(undefined);

const taskResultSchema = z.object({
  task_id: text,
  command: text,
  status: text,
  exit_code: count,
  signal: z.string().nullish().catch(undefined),
  output: text,
  output_for_prompt: text,
});

const todoEntrySchema = z.object({
  content: text,
  status: text,
});

const todoOutputSchema = z.object({
  type: text,
  TodosUpdated: z
    .object({
      todos: z.array(todoEntrySchema).optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
});

const inputSchema = z.object({
  variant: text,
  command: text,
  path: text,
  file_path: text,
  target_file: text,
  target_directory: text,
  pattern: text,
  query: text,
  offset: count,
  limit: count,
  subagent_type: text,
  description: text,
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
  Result: taskResultSchema.optional().catch(undefined),
  MultiResult: z
    .object({
      results: z.array(taskResultSchema).optional().catch(undefined),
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

type TodoItem = Extract<ProviderTimelineItem, { type: "todo" }>["items"][number];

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

// A running command's content is its description, so output comes from `rawOutput` alone.
function shellDetail(parts: Parts): ProviderToolCallDetail {
  const { call, input, output } = parts;
  const finished = call.status === "completed" || call.status === "failed";
  // Grok sends 0 while a command runs, and -1 when it has no exit status.
  const hasExitStatus = finished && output.exit_code !== undefined && output.exit_code >= 0;
  return {
    type: "shell",
    command: input.command ?? output.command ?? call.title,
    cwd: output.current_dir || undefined,
    output:
      output.output_for_prompt ||
      (call.status === "failed" ? toolCallText(call.content) : undefined),
    exitCode: hasExitStatus ? output.exit_code : undefined,
  };
}

function backgroundShellDetail(parts: Parts): ProviderToolCallDetail {
  const { call, input, output } = parts;
  return {
    type: "shell",
    command: input.command ?? output.command ?? call.title.replace(/^\[bg\]\s*/, ""),
    output: output.summary ?? toolCallText(call.content) ?? "Running in background",
  };
}

// The `content` blocks number each line; `raw_output` is the file as written.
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
  const isGlob = call.name === "glob" || output.type === "ListDir" || /[*?[\]{}]/.test(query);
  if (!isGlob) return readDetail(parts);
  const raw = output.Content?.content ?? toolCallText(call.content);
  const filePaths = raw
    ?.split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  // ToolCallDetailsContent renders both `content` and `filePaths` when both are set.
  if (filePaths && filePaths.length > 0) {
    return {
      type: "search",
      toolName: "glob",
      query,
      filePaths,
      numFiles: filePaths.length,
    };
  }
  return {
    type: "search",
    toolName: "glob",
    query,
    content: raw,
  };
}

function searchDetail(parts: Parts): ProviderToolCallDetail {
  const { call, input, output } = parts;
  const files = output.file_matches;
  const matchLines = files?.flatMap(({ path, matches }) =>
    matches.map((match) => `${path}:${match.line_number}: ${match.content}`),
  );
  // A failed search has no matches, only the text that explains why.
  return {
    type: "search",
    toolName: "grep",
    query: input.pattern ?? call.title,
    content: matchLines?.join("\n") ?? toolCallText(call.content),
    filePaths: files?.map((file) => file.path),
    numMatches: output.match_count,
  };
}

function splitLines(value: string | undefined): string[] {
  if (!value) return [];
  const normalized = value.replace(/\r\n/g, "\n");
  return (normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized).split("\n");
}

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

function editContextDetail(parts: Parts): ProviderToolCallDetail | undefined {
  const { call, input, output } = parts;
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

function formatTaskResult(res: z.infer<typeof taskResultSchema>, fallbackBody?: string): string {
  const lines: string[] = [];
  if (res.status) {
    const code = res.exit_code !== undefined ? ` (exit code ${res.exit_code})` : "";
    const sig = res.signal ? ` (signal ${res.signal})` : "";
    lines.push(`Status: ${res.status}${code}${sig}`);
  }
  const body = res.output_for_prompt ?? res.output ?? fallbackBody;
  if (body) lines.push(body.trimEnd());
  return lines.join("\n");
}

function taskOutputDetail(parts: Parts): ProviderToolCallDetail {
  const { call, input, output } = parts;
  const multi = output.MultiResult?.results;
  if (multi && multi.length > 0) {
    const sections = multi.map((res, index) => {
      const heading = res.command ?? res.task_id ?? input.task_ids?.[index] ?? `Task ${index + 1}`;
      const detail = formatTaskResult(res);
      return detail ? `${heading}\n${detail}` : heading;
    });
    const label =
      multi.length === 1
        ? `Wait · ${multi[0].command ?? multi[0].task_id ?? input.task_ids?.[0] ?? "background task"}`
        : `Wait · ${multi.length} tasks`;
    return {
      type: "plain_text",
      label,
      text: sections.join("\n\n"),
      icon: "square_terminal",
    };
  }
  const res = output.Result;
  const command = res?.command ?? input.task_ids?.[0] ?? "background task";
  const textOut = res
    ? formatTaskResult(res, toolCallText(call.content))
    : toolCallText(call.content)?.trimEnd();
  return {
    type: "plain_text",
    label: `Wait · ${command}`,
    text: textOut || undefined,
    icon: "square_terminal",
  };
}

// The row for the call that starts a subagent; the subagent's own session holds its transcript.
function subagentDetail({ call, input, output }: Parts): ProviderToolCallDetail {
  const idFromText = /^subagent_id:\s*(\S+)/m.exec(
    output.text ?? toolCallText(call.content) ?? "",
  )?.[1];
  return {
    type: "sub_agent",
    subAgentType: input.subagent_type ?? output.subagent_type,
    description: input.description ?? call.title,
    childSessionId: output.subagent_id ?? idFromText,
    log: "",
  };
}

// `rawOutput.type` names the tool once it answers; `rawInput.variant` names it while it runs.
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
  if (
    call.name === "spawn_subagent" ||
    input.variant === "Task" ||
    output.type === "SubagentCompleted"
  ) {
    return subagentDetail(parts);
  }
  const key = output.type ?? input.variant ?? call.name ?? "";
  return Object.hasOwn(DETAILS, key) ? DETAILS[key](parts) : undefined;
}

function toolName(call: AcpToolCallSnapshot, context: AcpToolCallContext) {
  if (context.previous?.name) return context.previous.name;
  // A call opens titled with its tool name, such as `read_file`; later updates retitle it.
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
  if (
    mapped.detail?.type === "shell" &&
    typeof mapped.detail.exitCode === "number" &&
    mapped.detail.exitCode > 0 &&
    (mapped.status === "completed" || mapped.status === "failed")
  ) {
    mapped.status = "failed";
    mapped.output = `Command exited with code ${mapped.detail.exitCode}`;
  }
  return mapped;
}

function mapTodoStatus(raw: string | undefined): Pick<TodoItem, "status" | "completed"> {
  if (raw === "completed") return { status: "completed", completed: true };
  if (raw === "in_progress") return { status: "in_progress", completed: false };
  return { status: "pending", completed: false };
}

function mapTodoItems(todos: ReadonlyArray<z.infer<typeof todoEntrySchema>>): TodoItem[] {
  const items: TodoItem[] = [];
  for (const todo of todos) {
    const label = todo.content?.trim();
    if (!label) continue;
    // Match ACP's positional entry IDs so paired native plan and todo_write updates reconcile.
    items.push({ id: String(items.length), text: label, ...mapTodoStatus(todo.status) });
  }
  return items;
}

export function grokTodoTimeline(call: AcpToolCallSnapshot): AcpToolCallTimelineResult | undefined {
  const isTodoCall = call.name === "todo_write";
  const output =
    call.output && typeof call.output === "object" && !Array.isArray(call.output)
      ? todoOutputSchema.safeParse(call.output).data
      : undefined;
  if (!isTodoCall && output?.type !== "Todo") return undefined;
  if (call.status === "failed") return undefined;
  const todos = output?.TodosUpdated?.todos;
  if (todos) {
    return { items: [{ type: "todo", id: "acp-plan", items: mapTodoItems(todos) }] };
  }
  return { items: [] };
}

function hasPayload(value: AcpToolCallSnapshot["input"]): boolean {
  if (value === null || value === "") return false;
  return typeof value !== "object" || Object.keys(value).length > 0;
}

function isDiffOnly(content: AcpToolCallSnapshot["content"]): boolean {
  const blocks = contentSchema.safeParse(content).data ?? [];
  return blocks.length > 0 && blocks.every((block) => block.type === "diff");
}

/**
 * Before some permission prompts Grok sends a bare diff update for a call this session never
 * opened, such as a subagent's edit or an archive write. Paseo would show each as a row named by
 * its ID that never finishes. This decides on a call's first frame, so a kind, name, input, output,
 * or any other content keeps it. The title is not read: without one, ACP fills in its own.
 */
export function includeGrokToolCall(call: AcpToolCallSnapshot): boolean {
  // Grok's own approval bookkeeping, never a tool the model ran.
  if (call.id.startsWith("agent-host-approval-")) return false;
  const identified =
    Boolean(call.kind || call.name) || hasPayload(call.input) || hasPayload(call.output);
  return identified || !isDiffOnly(call.content);
}
