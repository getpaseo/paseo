import {
  parseMcpToolName,
  type AcpToolCallSnapshot,
  type AcpTransformer,
} from "@getpaseo/plugin/server/acp";
import type {
  ProviderTimelineItem,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
export type JsonValue = AcpToolCallSnapshot["input"];

interface WrappedMcpInput {
  ServerName: string;
  ToolName: string;
  Arguments?: JsonValue;
}

type UpdateStepStatus = "pending" | "in_progress" | "done" | "completed" | "skipped" | "failed";

function isPlainRecord(value: JsonValue): value is Record<string, JsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (typeof value === "object") {
    for (const key in value) {
      if (Object.hasOwn(value, key) && !isJsonValue((value as Record<string, unknown>)[key])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isUpdateStepStatus(value: unknown): value is UpdateStepStatus {
  return (
    value === "pending" ||
    value === "in_progress" ||
    value === "done" ||
    value === "completed" ||
    value === "skipped" ||
    value === "failed"
  );
}

function parseWrappedMcpInput(value: JsonValue): WrappedMcpInput | undefined {
  if (!isPlainRecord(value)) return undefined;
  const serverName = value.ServerName;
  const toolName = value.ToolName;
  if (typeof serverName !== "string" || serverName.length === 0) return undefined;
  if (typeof toolName !== "string" || toolName.length === 0) return undefined;
  const args = value.Arguments;
  if (args !== undefined && !isJsonValue(args)) return undefined;
  return args === undefined
    ? { ServerName: serverName, ToolName: toolName }
    : { ServerName: serverName, ToolName: toolName, Arguments: args };
}

function getShellCommandLine(value: JsonValue): string | undefined {
  if (!isPlainRecord(value)) return undefined;
  const commandLine = value.CommandLine;
  return typeof commandLine === "string" ? commandLine : undefined;
}

function parseShellOutput(
  value: JsonValue,
): { output?: string; exit_code?: number | null } | undefined {
  if (!isPlainRecord(value)) return undefined;
  const output = value.output;
  if (output !== undefined && typeof output !== "string") return undefined;
  const exitCode = value.exit_code;
  if (
    exitCode !== undefined &&
    exitCode !== null &&
    (typeof exitCode !== "number" || !Number.isFinite(exitCode))
  ) {
    return undefined;
  }
  return { output, exit_code: exitCode };
}

function parseFileRead(
  value: JsonValue,
): { Path?: string; StartLine?: number; EndLine?: number } | undefined {
  if (!isPlainRecord(value)) return undefined;
  const filePath = value.Path;
  if (filePath !== undefined && typeof filePath !== "string") return undefined;
  const startLine = value.StartLine;
  if (startLine !== undefined && !isPositiveInt(startLine)) return undefined;
  const endLine = value.EndLine;
  if (endLine !== undefined && !isPositiveInt(endLine)) return undefined;
  return { Path: filePath, StartLine: startLine, EndLine: endLine };
}

function parseFileWrite(value: JsonValue): { Path: string; Content?: string } | undefined {
  if (!isPlainRecord(value)) return undefined;
  const filePath = value.Path;
  if (typeof filePath !== "string") return undefined;
  const content = value.Content;
  if (content !== undefined && typeof content !== "string") return undefined;
  return { Path: filePath, Content: content };
}

function parseFileEdit(value: JsonValue):
  | {
      Path?: string;
      Target?: string;
      Replacement?: string;
      Edits?: Array<{ Target?: string; Replacement?: string }>;
    }
  | undefined {
  if (!isPlainRecord(value)) return undefined;
  const filePath = value.Path;
  if (filePath !== undefined && typeof filePath !== "string") return undefined;
  const target = value.Target;
  if (target !== undefined && typeof target !== "string") return undefined;
  const replacement = value.Replacement;
  if (replacement !== undefined && typeof replacement !== "string") return undefined;
  const editsRaw = value.Edits;
  let edits: Array<{ Target?: string; Replacement?: string }> | undefined;
  if (editsRaw !== undefined) {
    if (!Array.isArray(editsRaw)) return undefined;
    edits = [];
    for (const entry of editsRaw) {
      if (!isPlainRecord(entry)) return undefined;
      const entryTarget = entry.Target;
      if (entryTarget !== undefined && typeof entryTarget !== "string") return undefined;
      const entryReplacement = entry.Replacement;
      if (entryReplacement !== undefined && typeof entryReplacement !== "string") return undefined;
      edits.push({ Target: entryTarget, Replacement: entryReplacement });
    }
  }
  return { Path: filePath, Target: target, Replacement: replacement, Edits: edits };
}

function getWebSearchQuery(value: JsonValue): string | undefined {
  if (!isPlainRecord(value)) return undefined;
  const query = value.query;
  return typeof query === "string" ? query : undefined;
}

export interface AntigravityInvokeSubagentInput {
  typeName?: string;
  role?: string;
  model?: string;
  prompt?: string;
  workspace?: string;
}

export interface AntigravitySendMessageInput {
  recipient?: string;
  message?: string;
}

export interface AntigravityManageSubagentsInput {
  action?: string;
  conversationIds?: string[];
}

export interface AntigravitySwarmInput {
  action?: string;
  name?: string;
  brief?: string;
  model?: string;
  workspace?: string;
  title?: string;
  fork?: string;
  n?: number;
  tasks?: string[];
  channels?: string[];
  channel?: string;
  op?: string;
  topic?: string;
  all?: boolean;
}

/** The ACP `rawOutput` as text for a plain-text detail, matching the unknown detail's output. */
function toolOutputText(output: JsonValue): string | undefined {
  if (typeof output === "string") return nonEmpty(output);
  if (output === null) return undefined;
  return nonEmpty(JSON.stringify(output));
}

function nonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function parseInvokeSubagentInput(
  input: JsonValue,
): AntigravityInvokeSubagentInput | undefined {
  if (!isPlainRecord(input)) return undefined;
  const { TypeName, Role, Model, Prompt, Workspace } = input;
  if (TypeName !== undefined && typeof TypeName !== "string") return undefined;
  if (Role !== undefined && typeof Role !== "string") return undefined;
  if (Model !== undefined && typeof Model !== "string") return undefined;
  if (Prompt !== undefined && typeof Prompt !== "string") return undefined;
  if (Workspace !== undefined && typeof Workspace !== "string") return undefined;
  const result: AntigravityInvokeSubagentInput = {
    typeName: nonEmpty(TypeName),
    role: nonEmpty(Role),
    model: nonEmpty(Model),
    prompt: nonEmpty(Prompt),
    workspace: nonEmpty(Workspace),
  };
  if (!result.typeName && !result.role && !result.model && !result.prompt && !result.workspace) {
    return undefined;
  }
  return result;
}

export function parseSendMessageInput(input: JsonValue): AntigravitySendMessageInput | undefined {
  if (!isPlainRecord(input)) return undefined;
  const { Recipient, Message } = input;
  if (Recipient !== undefined && typeof Recipient !== "string") return undefined;
  if (Message !== undefined && typeof Message !== "string") return undefined;
  const recipient = nonEmpty(Recipient);
  const message = nonEmpty(Message);
  if (!recipient && !message) return undefined;
  return { recipient, message };
}

export function parseManageSubagentsInput(
  input: JsonValue,
): AntigravityManageSubagentsInput | undefined {
  if (!isPlainRecord(input)) return undefined;
  const { Action, ConversationIds } = input;
  if (Action !== undefined && typeof Action !== "string") return undefined;
  let conversationIds: string[] | undefined;
  if (ConversationIds !== undefined) {
    if (!Array.isArray(ConversationIds)) return undefined;
    conversationIds = [];
    for (const id of ConversationIds) {
      if (typeof id !== "string") return undefined;
      const trimmed = id.trim();
      if (trimmed.length > 0) conversationIds.push(trimmed);
    }
  }
  const action = nonEmpty(Action);
  if (!action && (!conversationIds || conversationIds.length === 0)) return undefined;
  return {
    action,
    ...(conversationIds && conversationIds.length > 0 ? { conversationIds } : {}),
  };
}

function optionalString(record: Record<string, JsonValue>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? nonEmpty(value) : undefined;
}

function optionalStringArray(record: Record<string, JsonValue>, key: string): string[] | undefined {
  const value = record[key];
  if (!Array.isArray(value)) return undefined;
  const items: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const trimmed = nonEmpty(entry);
    if (trimmed) items.push(trimmed);
  }
  return items.length > 0 ? items : undefined;
}

export function parseSwarmInput(input: JsonValue): AntigravitySwarmInput | undefined {
  if (!isPlainRecord(input)) return undefined;
  const rawN = input.n;
  const n = isPositiveInt(rawN) ? rawN : undefined;
  const all = typeof input.all === "boolean" ? input.all : undefined;
  const result: AntigravitySwarmInput = {
    action: optionalString(input, "action"),
    name: optionalString(input, "name"),
    brief: optionalString(input, "brief"),
    model: optionalString(input, "model"),
    workspace: optionalString(input, "workspace"),
    title: optionalString(input, "title"),
    fork: optionalString(input, "fork"),
    n,
    tasks: optionalStringArray(input, "tasks"),
    channels: optionalStringArray(input, "channels"),
    channel: optionalString(input, "channel"),
    op: optionalString(input, "op"),
    topic: optionalString(input, "topic"),
    all,
  };
  if (
    !result.action &&
    !result.name &&
    !result.brief &&
    !result.model &&
    !result.workspace &&
    !result.title &&
    !result.fork &&
    result.n === undefined &&
    !result.tasks &&
    !result.channels &&
    !result.channel &&
    !result.op &&
    !result.topic &&
    result.all === undefined
  ) {
    return undefined;
  }
  return result;
}

export function buildSubAgentDetail(params: {
  role?: string;
  typeName?: string;
  prompt?: string;
  childSessionId: string;
}): ProviderToolCallDetail {
  return {
    type: "sub_agent",
    subAgentType: params.role ?? params.typeName,
    description: params.prompt,
    childSessionId: params.childSessionId,
    log: "",
  };
}

type TodoItem = Extract<ProviderTimelineItem, { type: "todo" }>["items"][number];

function mapUpdateStep(
  step: { title: string; status: UpdateStepStatus },
  seenTitles: Map<string, number>,
): TodoItem | null {
  const title = step.title.trim();
  if (!title) return null;
  const occurrence = (seenTitles.get(title) ?? 0) + 1;
  seenTitles.set(title, occurrence);
  const id = JSON.stringify([title, occurrence]);
  switch (step.status) {
    case "done":
    case "completed":
      return { id, text: title, status: "completed", completed: true };
    case "in_progress":
      return { id, text: title, status: "in_progress", completed: false };
    case "pending":
      return { id, text: title, status: "pending", completed: false };
    case "skipped":
      return { id, text: `${title} (skipped)`, status: "completed", completed: true };
    case "failed":
      return { id, text: `${title} (failed)`, status: "pending", completed: false };
  }
}

export function mapUpdateStepsTodo(
  input: JsonValue,
): Extract<ProviderTimelineItem, { type: "todo" }> | null {
  if (!isPlainRecord(input) || !Array.isArray(input.steps)) return null;
  const seenTitles = new Map<string, number>();
  const items: TodoItem[] = [];
  for (const entry of input.steps) {
    if (!isPlainRecord(entry)) return null;
    if (typeof entry.title !== "string" || !isUpdateStepStatus(entry.status)) return null;
    const mapped = mapUpdateStep({ title: entry.title, status: entry.status }, seenTitles);
    if (mapped) items.push(mapped);
  }
  return { type: "todo", id: "acp-plan", items };
}

function invokeSubagentPlainTextDetail(
  input: JsonValue,
  outputText?: string,
): ProviderToolCallDetail | undefined {
  const parsed = parseInvokeSubagentInput(input);
  if (!parsed) return undefined;
  const label = [parsed.role ?? parsed.typeName, parsed.model ? `(${parsed.model})` : null]
    .filter(Boolean)
    .join(" ");
  const headerLines = [
    parsed.role ? `Role: ${parsed.role}` : null,
    parsed.typeName ? `Type: ${parsed.typeName}` : null,
    parsed.model ? `Model: ${parsed.model}` : null,
    parsed.workspace ? `Workspace: ${parsed.workspace}` : null,
  ].filter(Boolean);
  const sections = [headerLines.join("\n"), parsed.prompt, nonEmpty(outputText)].filter(Boolean);
  return {
    type: "plain_text",
    icon: "bot",
    ...(label ? { label } : {}),
    ...(sections.length > 0 ? { text: sections.join("\n\n") } : {}),
  };
}

function sendMessagePlainTextDetail(input: JsonValue): ProviderToolCallDetail | undefined {
  const parsed = parseSendMessageInput(input);
  if (!parsed) return undefined;
  return {
    type: "plain_text",
    icon: "bot",
    label: parsed.recipient ? `To ${parsed.recipient}` : "Send message",
    ...(parsed.message ? { text: parsed.message } : {}),
  };
}

function manageSubagentsPlainTextDetail(
  input: JsonValue,
  outputText?: string,
): ProviderToolCallDetail | undefined {
  const parsed = parseManageSubagentsInput(input);
  const trimmedOutput = nonEmpty(outputText);
  if (!parsed && !trimmedOutput) return undefined;
  const countSuffix =
    parsed?.conversationIds && parsed.conversationIds.length > 0
      ? ` (${parsed.conversationIds.length})`
      : "";
  const label = parsed?.action ? `${parsed.action}${countSuffix}` : undefined;
  const headerLines = [
    parsed?.action ? `Action: ${parsed.action}` : null,
    parsed?.conversationIds && parsed.conversationIds.length > 0
      ? `Conversation IDs: ${parsed.conversationIds.join(", ")}`
      : null,
  ].filter(Boolean);
  const sections = [headerLines.join("\n"), trimmedOutput].filter(Boolean);
  return {
    type: "plain_text",
    icon: "bot",
    ...(label ? { label } : {}),
    ...(sections.length > 0 ? { text: sections.join("\n\n") } : {}),
  };
}

function defineSubagentPlainTextDetail(input: JsonValue): ProviderToolCallDetail | undefined {
  if (!isPlainRecord(input)) return undefined;
  const { Name, Description, SystemPrompt } = input;
  if (Name !== undefined && typeof Name !== "string") return undefined;
  if (Description !== undefined && typeof Description !== "string") return undefined;
  if (SystemPrompt !== undefined && typeof SystemPrompt !== "string") return undefined;
  const name = nonEmpty(Name);
  const description = nonEmpty(Description);
  const systemPrompt = nonEmpty(SystemPrompt);
  if (!name && !description && !systemPrompt) return undefined;
  const text = [description, systemPrompt].filter(Boolean).join("\n\n");
  return {
    type: "plain_text",
    icon: "bot",
    ...(name ? { label: name } : {}),
    ...(text ? { text } : {}),
  };
}

function formatSwarmTarget(parsed: AntigravitySwarmInput | undefined): string | undefined {
  if (!parsed) return undefined;
  if (parsed.action === "channel") {
    return [parsed.op, parsed.channel ? `#${parsed.channel}` : undefined].filter(Boolean).join(" ");
  }
  if (parsed.name) return parsed.name;
  if (parsed.title) return parsed.title;
  return parsed.channel ? `#${parsed.channel}` : undefined;
}

function buildSwarmHeaderLines(
  parsed: AntigravitySwarmInput | undefined,
  batchCount: number | undefined,
): string[] {
  if (!parsed) return [];
  const entries: Array<[string, string | undefined]> = [
    ["Action", parsed.action],
    ["Name", parsed.name],
    ["Count", batchCount && batchCount > 1 ? String(batchCount) : undefined],
    ["Title", parsed.title],
    ["Model", parsed.model],
    ["Workspace", parsed.workspace],
    ["Fork", parsed.fork],
    ["Channels", parsed.channels?.map((ch) => `#${ch}`).join(", ")],
    ["Op", parsed.op],
    ["Channel", parsed.channel ? `#${parsed.channel}` : undefined],
    ["Topic", parsed.topic],
    ["All", parsed.all === true ? "true" : undefined],
  ];
  return entries.flatMap(([key, value]) => (value ? [`${key}: ${value}`] : []));
}

function swarmPlainTextDetail(
  input: JsonValue,
  outputText?: string,
): ProviderToolCallDetail | undefined {
  const parsed = parseSwarmInput(input);
  const trimmedOutput = nonEmpty(outputText);
  if (!parsed && !trimmedOutput) return undefined;
  const batchCount = parsed?.tasks?.length ?? (parsed?.n && parsed.n > 1 ? parsed.n : undefined);
  const target = formatSwarmTarget(parsed);
  const batchSuffix =
    parsed?.action === "add" && batchCount && batchCount > 1 ? ` (x${batchCount})` : "";
  const label = [parsed?.action, target].filter(Boolean).join(" ") + batchSuffix;
  const headerLines = buildSwarmHeaderLines(parsed, batchCount);
  const tasksSection =
    parsed?.tasks && parsed.tasks.length > 0
      ? `Tasks:\n${parsed.tasks.map((task, idx) => `${idx + 1}. ${task}`).join("\n")}`
      : null;
  const sections = [headerLines.join("\n"), parsed?.brief, tasksSection, trimmedOutput].filter(
    Boolean,
  );
  return {
    type: "plain_text",
    icon: "bot",
    ...(label ? { label } : {}),
    ...(sections.length > 0 ? { text: sections.join("\n\n") } : {}),
  };
}

function postMessagePlainTextDetail(input: JsonValue): ProviderToolCallDetail | undefined {
  if (!isPlainRecord(input)) return undefined;
  const text = optionalString(input, "text");
  const channel = optionalString(input, "channel");
  if (!text && !channel) return undefined;
  return {
    type: "plain_text",
    icon: "bot",
    label: channel ? `Post to #${channel}` : "Post to board",
    ...(text ? { text } : {}),
  };
}

function readBoardPlainTextDetail(
  input: JsonValue,
  outputText?: string,
): ProviderToolCallDetail | undefined {
  const record = isPlainRecord(input) ? input : undefined;
  const channel = record ? optionalString(record, "channel") : undefined;
  const statusOnly = record?.status === true;
  const since =
    record && typeof record.since === "number" && Number.isFinite(record.since)
      ? record.since
      : undefined;
  const trimmedOutput = nonEmpty(outputText);
  const parts = statusOnly
    ? ["Board status", channel ? `#${channel}` : null].filter(Boolean)
    : [
        "Read board",
        channel ? `#${channel}` : null,
        since !== undefined ? `since #${since}` : null,
      ].filter(Boolean);
  return {
    type: "plain_text",
    icon: "bot",
    label: parts.join(" "),
    ...(trimmedOutput ? { text: trimmedOutput } : {}),
  };
}

function swarmWaitPlainTextDetail(
  input: JsonValue,
  outputText?: string,
): ProviderToolCallDetail | undefined {
  const record = isPlainRecord(input) ? input : undefined;
  const since =
    record && typeof record.since === "number" && Number.isFinite(record.since)
      ? record.since
      : undefined;
  const mentionsOnly = record?.mentions_only;
  const trimmedOutput = nonEmpty(outputText);
  const prefix = mentionsOnly === false ? "Wait for any board post" : "Wait for board";
  const label = since !== undefined ? `${prefix} after #${since}` : prefix;
  return {
    type: "plain_text",
    icon: "bot",
    label,
    ...(trimmedOutput ? { text: trimmedOutput } : {}),
  };
}

function parseTranscriptCommandOutput(outputText: string | undefined): {
  output?: string;
  exitCode?: number;
} {
  if (!outputText) return {};
  const exitMatch = /^Command exited with code (-?\d+)\.(?:\r?\n|$)/.exec(outputText);
  const exitCode = exitMatch ? Number(exitMatch[1]) : undefined;
  const commandOutputMatch = /\r?\nCommand output:\r?\n([\s\S]*)$/.exec(outputText);
  if (commandOutputMatch) {
    return { exitCode, output: commandOutputMatch[1] };
  }
  if (exitMatch) {
    const rest = outputText.slice(exitMatch[0].length).trim();
    if (!rest || rest === "No output from the command.") return { exitCode };
    return { exitCode, output: rest };
  }
  return { output: outputText };
}

function stripToolSummary(input: JsonValue): JsonValue {
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    const { toolSummary: _summary, ...args } = input;
    return args;
  }
  return input;
}

type SubagentDetailMapper = (
  input: JsonValue,
  outputText?: string,
) => ProviderToolCallDetail | undefined;

const subagentToolDetails: Record<string, SubagentDetailMapper> = {
  invoke_subagent: invokeSubagentPlainTextDetail,
  send_message: sendMessagePlainTextDetail,
  manage_subagents: manageSubagentsPlainTextDetail,
  define_subagent: defineSubagentPlainTextDetail,
  swarm: swarmPlainTextDetail,
  post_message: postMessagePlainTextDetail,
  read_board: readBoardPlainTextDetail,
  swarm_wait: swarmWaitPlainTextDetail,
};

export function mapTranscriptToolDetail(
  name: string,
  input: JsonValue,
  outputText?: string,
): ProviderToolCallDetail {
  return (
    mapTranscriptDetail(name, input, outputText) ?? {
      type: "unknown",
      input: name.startsWith("mcp_") ? stripToolSummary(input) : input,
      output: outputText ?? null,
    }
  );
}

function mapTranscriptDetail(
  name: string,
  input: JsonValue,
  outputText?: string,
): ProviderToolCallDetail | undefined {
  if (Object.hasOwn(subagentToolDetails, name)) {
    return subagentToolDetails[name](input, outputText);
  }
  switch (name) {
    case "run_command":
      return mapTranscriptShellDetail(input, outputText);
    case "read_file":
      return mapTranscriptReadDetail(input, outputText);
    case "edit_file":
      return mapTranscriptEditDetail(input);
    case "write_file":
      return mapTranscriptWriteDetail(input);
    case "search_web":
      return mapTranscriptSearchDetail(input, outputText);
    default:
      return undefined;
  }
}

function mapTranscriptShellDetail(
  input: JsonValue,
  outputText: string | undefined,
): ProviderToolCallDetail | undefined {
  const command = getShellCommandLine(input);
  if (command === undefined) return undefined;
  const { output, exitCode } = parseTranscriptCommandOutput(outputText);
  return { type: "shell", command, output, exitCode };
}

function mapTranscriptReadDetail(
  input: JsonValue,
  outputText: string | undefined,
): ProviderToolCallDetail | undefined {
  const parsed = parseFileRead(input);
  if (!parsed?.Path) return undefined;
  return {
    type: "read",
    filePath: parsed.Path,
    offset: parsed.StartLine,
    limit: readLineLimit(parsed.StartLine, parsed.EndLine),
    ...(outputText !== undefined ? { content: outputText } : {}),
  };
}

function mapTranscriptEditDetail(input: JsonValue): ProviderToolCallDetail | undefined {
  const parsed = parseFileEdit(input);
  if (!parsed?.Path) return undefined;
  return {
    type: "edit",
    filePath: parsed.Path,
    oldString: parsed.Target ?? parsed.Edits?.[0]?.Target,
    newString: parsed.Replacement ?? parsed.Edits?.[0]?.Replacement,
  };
}

function mapTranscriptWriteDetail(input: JsonValue): ProviderToolCallDetail | undefined {
  const parsed = parseFileWrite(input);
  if (!parsed) return undefined;
  return { type: "write", filePath: parsed.Path, content: parsed.Content };
}

function mapTranscriptSearchDetail(
  input: JsonValue,
  outputText: string | undefined,
): ProviderToolCallDetail | undefined {
  const query = getWebSearchQuery(input);
  if (query === undefined) return undefined;
  return {
    type: "search",
    toolName: "web_search",
    query,
    ...(outputText !== undefined ? { content: outputText } : {}),
  };
}

function readLineLimit(offset: number | undefined, end: number | undefined): number | undefined {
  return offset !== undefined && end !== undefined && end >= offset ? end - offset + 1 : undefined;
}

export const mapToolCallTimeline: NonNullable<AcpTransformer["toolCallTimeline"]> = (call) => {
  if (call.name !== "update_steps" || call.status === "failed") return undefined;
  if (call.status === "pending" || call.status === "in_progress") return { items: [] };
  const todo = mapUpdateStepsTodo(call.input);
  return todo ? { items: [todo] } : undefined;
};

export const mapToolCall: NonNullable<AcpTransformer["toolCall"]> = (call, context) => {
  if (call.name === "call_mcp_tool") {
    const wrapped = parseWrappedMcpInput(call.input);
    if (wrapped) return mapWrappedMcpCall(call, wrapped);
  }
  if (call.name?.startsWith("mcp_")) {
    return mapMcpCall(call, call.name, context.mcpServerNames ?? []);
  }
  const detail = mapNativeDetail(call);
  return detail ? { ...call, detail } : call;
};

function mapNativeDetail(call: AcpToolCallSnapshot): ProviderToolCallDetail | undefined {
  const name = call.name;
  if (name !== undefined && Object.hasOwn(subagentToolDetails, name)) {
    return subagentToolDetails[name](call.input, toolOutputText(call.output));
  }
  const detail = mapNamedNativeDetail(call);
  if (detail) return detail;
  return mapReadDetail(call);
}

function mapNamedNativeDetail(call: AcpToolCallSnapshot): ProviderToolCallDetail | undefined {
  switch (call.name) {
    case "run_command":
      return mapShellDetail(call);
    case "write_file":
      return mapWriteDetail(call);
    case "search_web":
      return mapSearchDetail(call);
    default:
      return undefined;
  }
}

function mapShellDetail(call: AcpToolCallSnapshot): ProviderToolCallDetail | undefined {
  const command = getShellCommandLine(call.input);
  if (command === undefined) return undefined;
  const output = parseShellOutput(call.output);
  return {
    type: "shell",
    command,
    output: output?.output,
    exitCode: output?.exit_code,
  };
}

function mapWriteDetail(call: AcpToolCallSnapshot): ProviderToolCallDetail | undefined {
  const input = parseFileWrite(call.input);
  if (!input) return undefined;
  return { type: "write", filePath: input.Path, content: input.Content };
}

function mapSearchDetail(call: AcpToolCallSnapshot): ProviderToolCallDetail | undefined {
  const query = getWebSearchQuery(call.input);
  if (query === undefined) return undefined;
  return { type: "search", toolName: "web_search", query };
}

function mapReadDetail(call: AcpToolCallSnapshot): ProviderToolCallDetail | undefined {
  if (call.kind !== "read") return undefined;
  const input = parseFileRead(call.input);
  const filePath = call.locations[0] ?? input?.Path;
  if (!filePath) return undefined;
  const offset = input?.StartLine;
  const end = input?.EndLine;
  return { type: "read", filePath, offset, limit: readLineLimit(offset, end) };
}

function mapWrappedMcpCall(
  call: AcpToolCallSnapshot,
  wrapped: WrappedMcpInput,
): AcpToolCallSnapshot {
  const mcp = { server: wrapped.ServerName, tool: wrapped.ToolName };
  return {
    ...call,
    name: `${mcp.server}.${mcp.tool}`,
    mcp,
    detail: { type: "unknown", input: wrapped.Arguments ?? null, output: call.output },
  };
}

function mapMcpCall(
  call: AcpToolCallSnapshot,
  wireName: string,
  serverNames: readonly string[],
): AcpToolCallSnapshot {
  // Paseo's own server can also appear when replaying with MCP disabled.
  const mcp = parseMcpToolName(wireName, [...serverNames, "paseo"]);
  let input = call.input;
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    const { toolSummary: _summary, ...args } = input;
    input = args;
  }
  return {
    ...call,
    name: mcp ? `${mcp.server}.${mcp.tool}` : wireName,
    mcp,
    detail: { type: "unknown", input, output: call.output },
  };
}
