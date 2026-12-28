import { z } from "zod";

import type { McpToolIdentity, ToolCallTimelineItem } from "../../agent-sdk-types.js";
import { isSpeakToolName } from "@getpaseo/protocol/tool-name-normalization";
import { questionDecision, questionStateForToolStatus } from "../question-decisions.js";
import {
  ClaudeQuestionResultSchema,
  ClaudeQuestionsSchema,
  deriveClaudeToolDetail,
} from "./tool-call-detail-parser.js";

interface MapperParams {
  callId?: string | null;
  name: string;
  input?: unknown;
  output?: unknown;
  toolUseResult?: unknown;
  metadata?: Record<string, unknown>;
  /** The configured MCP servers, which decide where the server ends in a tool name. */
  mcpServerNames?: readonly string[];
}

/** Reads Claude's `mcp__<server>__<tool>` wire name. */
export function readClaudeMcpTool(
  toolName: string,
  serverNames: readonly string[],
): McpToolIdentity | undefined {
  if (!toolName.startsWith("mcp__")) return undefined;
  const qualified = toolName.slice("mcp__".length);
  // Claude writes characters outside this set as "_". The longest match wins, so a server whose
  // name contains the separator is not cut short.
  const configured = serverNames
    .map((server) => ({ server, prefix: `${server.replace(/[^a-zA-Z0-9_-]/g, "_")}__` }))
    .filter(({ prefix }) => qualified.startsWith(prefix))
    .toSorted((a, b) => b.prefix.length - a.prefix.length)[0];
  if (configured) {
    const tool = qualified.slice(configured.prefix.length);
    return tool ? { server: configured.server, tool } : undefined;
  }
  // Claude also loads servers of its own that the session config does not list.
  const separator = qualified.indexOf("__");
  const server = qualified.slice(0, separator);
  const tool = qualified.slice(separator + 2);
  return separator > 0 && tool ? { server, tool } : undefined;
}

const ClaudePlanInputSchema = z.object({ plan: z.string() });

const ClaudeToolCallStatusSchema = z.enum(["running", "completed", "failed", "canceled"]);
type ClaudeToolCallStatus = z.infer<typeof ClaudeToolCallStatusSchema>;

const ClaudeRawToolCallSchema = z
  .object({
    callId: z.string().optional().nullable(),
    name: z.string().min(1),
    input: z.unknown().optional(),
    output: z.unknown().optional(),
    toolUseResult: z.unknown().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    error: z.unknown().nullable().optional(),
    status: ClaudeToolCallStatusSchema,
  })
  .passthrough();

type ClaudeToolKind =
  | "shell"
  | "read"
  | "write"
  | "edit"
  | "search"
  | "fetch"
  | "speak"
  | "unknown";

const SHELL_NAMES: ReadonlySet<string> = new Set(["Bash", "bash", "shell", "exec_command"]);
const READ_NAMES: ReadonlySet<string> = new Set(["Read", "read", "read_file", "view_file"]);
const WRITE_NAMES: ReadonlySet<string> = new Set(["Write", "write", "write_file", "create_file"]);
const EDIT_NAMES: ReadonlySet<string> = new Set([
  "Edit",
  "MultiEdit",
  "multi_edit",
  "edit",
  "apply_patch",
  "apply_diff",
  "str_replace_editor",
]);
const SEARCH_NAMES: ReadonlySet<string> = new Set([
  "WebSearch",
  "web_search",
  "search",
  "Grep",
  "grep",
  "Glob",
  "glob",
]);
const FETCH_NAMES: ReadonlySet<string> = new Set([
  "WebFetch",
  "web_fetch",
  "WebFetchTool",
  "web_fetch_tool",
  "webfetch",
]);

function resolveClaudeToolKind(name: string): ClaudeToolKind {
  if (SHELL_NAMES.has(name)) return "shell";
  if (READ_NAMES.has(name)) return "read";
  if (WRITE_NAMES.has(name)) return "write";
  if (EDIT_NAMES.has(name)) return "edit";
  if (SEARCH_NAMES.has(name)) return "search";
  if (FETCH_NAMES.has(name)) return "fetch";
  if (isSpeakToolName(name)) return "speak";
  return "unknown";
}

function resolveDetailName(toolKind: ClaudeToolKind, name: string): string {
  switch (toolKind) {
    case "shell":
      return "shell";
    case "read":
      return "read_file";
    case "write":
      return "write_file";
    case "edit":
      return "apply_patch";
    case "search":
    case "fetch":
      return name;
    case "speak":
      return "speak";
    default:
      return name;
  }
}

function claudeQuestionMetadata(
  raw: z.infer<typeof ClaudeRawToolCallSchema>,
  status: ClaudeToolCallStatus,
  isMcp: boolean,
) {
  if (raw.name.trim() !== "AskUserQuestion" || isMcp) return raw.metadata;
  const result =
    status === "completed"
      ? ClaudeQuestionResultSchema.safeParse(raw.toolUseResult).data
      : undefined;
  const questions = ClaudeQuestionsSchema.safeParse(raw.input).data?.questions ?? result?.questions;
  const decisions = questions?.map(({ question, isSecret }, index) => {
    const answer =
      result &&
      questions.filter((item) => item.question === question).length === 1 &&
      Object.hasOwn(result.answers, question)
        ? result.answers[question]
        : undefined;
    return questionDecision(
      String(index),
      question,
      answer === undefined ? undefined : [answer],
      questionStateForToolStatus(status),
      isSecret || result?.questions[index]?.isSecret,
    );
  });

  return decisions ? { ...raw.metadata, questionDecisions: decisions } : raw.metadata;
}

function mapClaudeToolCall(
  params: MapperParams,
  status: ClaudeToolCallStatus,
  error: unknown,
): ToolCallTimelineItem | null {
  const parsed = ClaudeRawToolCallSchema.safeParse({ ...params, status, error });
  if (!parsed.success) {
    return null;
  }
  const raw = parsed.data;
  const callId = typeof raw.callId === "string" && raw.callId.trim().length > 0 ? raw.callId : null;
  if (callId === null) {
    return null;
  }

  const trimmedName = raw.name.trim();
  if (trimmedName === "ExitPlanMode") {
    const plan = ClaudePlanInputSchema.safeParse(raw.input);
    if (plan.success) {
      // The permission callback and transcript tool_result describe the same call.
      // Keep its native identity so resolution updates the proposal's original position.
      return {
        type: "tool_call",
        callId,
        // Older clients suppress the pending native call while showing its approval card.
        name: status === "running" ? trimmedName : "plan_approval",
        status: status === "failed" ? "completed" : status,
        error: null,
        detail: { type: "plan", text: plan.data.plan },
        metadata: {
          ...raw.metadata,
          ...(status === "completed" || status === "failed"
            ? { approved: status === "completed" }
            : {}),
        },
      };
    }
  }
  const mcp = readClaudeMcpTool(trimmedName, params.mcpServerNames ?? []);
  const toolKind = resolveClaudeToolKind(trimmedName);
  const name = toolKind === "speak" ? "speak" : trimmedName;
  const input = raw.input ?? null;
  const output = raw.output ?? null;
  const detail = deriveClaudeToolDetail({
    name: resolveDetailName(toolKind, name),
    input,
    output,
    toolUseResult: status === "completed" ? raw.toolUseResult : undefined,
  });

  const metadata = claudeQuestionMetadata(raw, status, Boolean(mcp));

  const base = {
    type: "tool_call" as const,
    callId,
    name,
    ...(mcp ? { mcp } : {}),
    detail,
    ...(metadata ? { metadata } : {}),
  };
  if (raw.status === "failed") {
    return { ...base, status: "failed", error: raw.error ?? { message: "Tool call failed" } };
  }
  return { ...base, status: raw.status, error: null };
}

export function mapClaudeRunningToolCall(params: MapperParams): ToolCallTimelineItem | null {
  return mapClaudeToolCall(params, "running", null);
}

export function mapClaudeCompletedToolCall(params: MapperParams): ToolCallTimelineItem | null {
  return mapClaudeToolCall(params, "completed", null);
}

export function mapClaudeFailedToolCall(
  params: MapperParams & { error: unknown },
): ToolCallTimelineItem | null {
  return mapClaudeToolCall(params, "failed", params.error);
}

export function mapClaudeCanceledToolCall(params: MapperParams): ToolCallTimelineItem | null {
  return mapClaudeToolCall(params, "canceled", null);
}
