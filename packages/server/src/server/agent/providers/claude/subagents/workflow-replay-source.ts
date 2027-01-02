import { z } from "zod";

import type { AgentTimelineItem } from "../../../agent-sdk-types.js";
import { normalizeProviderReplayTimestamp } from "../../../provider-history-timestamps.js";
import type { ProviderSubagentStatus } from "../../../provider-subagents/store.js";
import type { SubagentObservation } from "./observation.js";
import { buildClaudeSubagentSubtitle } from "./presentation.js";
import type { ClaudeReplayEntry } from "./replay-source.js";
import { formatClaudeWorkflowResult } from "./workflow-output.js";

const ClaudeWorkflowRunSchema = z.object({
  runId: z.string(),
  timestamp: z.string().optional().catch(undefined),
  summary: z.string().optional().catch(undefined),
  workflowName: z.string().optional().catch(undefined),
  status: z.string().optional().catch(undefined),
  startTime: z.number().optional().catch(undefined),
  defaultModel: z.string().optional().catch(undefined),
  totalTokens: z.number().optional().catch(undefined),
  result: z.unknown().optional(),
});

export type ClaudeWorkflowRun = z.infer<typeof ClaudeWorkflowRunSchema>;

export interface ClaudeWorkflowParentEntry {
  message?: { content?: unknown };
}

export function parseClaudeWorkflowRun(contents: string): ClaudeWorkflowRun | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    return null;
  }
  const result = ClaudeWorkflowRunSchema.safeParse(parsed);
  return result.success ? result.data : null;
}

/**
 * Rebuild workflow rows from Claude's persisted run summaries.
 *
 * The parent tool result links a Workflow tool-use id to a run id. The run summary owns the
 * terminal outcome and presentation facts. A nonterminal summary cannot still be live after the
 * provider runtime was recreated, so replay terminalizes it as failed instead of resurrecting a
 * row that can never receive another update.
 */
export interface PreparedReplayWorkflows {
  readonly declaredIds: ReadonlySet<string>;
  stream(
    convertEntry?: (entry: ClaudeReplayEntry) => AgentTimelineItem[] | Promise<AgentTimelineItem[]>,
  ): AsyncGenerator<SubagentObservation>;
}

/**
 * Resolve persisted workflow links once, exposing declared tool call IDs and a streaming reader
 * over the resolved runs without retaining child timeline payloads in memory.
 */
export async function prepareReplayWorkflows(input: {
  workflows: readonly ClaudeWorkflowRun[];
  parentEntries: Iterable<ClaudeWorkflowParentEntry> | AsyncIterable<ClaudeWorkflowParentEntry>;
  /** Repeatable entries in chronological order, supplied by the transcript reader. */
  entriesByRunId?: ReadonlyMap<
    string,
    Iterable<ClaudeReplayEntry> | AsyncIterable<ClaudeReplayEntry>
  >;
}): Promise<PreparedReplayWorkflows> {
  if (input.workflows.length === 0) {
    return {
      declaredIds: new Set(),
      async *stream() {},
    };
  }
  const runIds = new Set(input.workflows.map((workflow) => workflow.runId));
  const toolCallIdByRunId = await readWorkflowLinks(input.parentEntries, runIds);
  const declaredIds = new Set(toolCallIdByRunId.values());
  return {
    declaredIds,
    stream: (convertEntry) =>
      streamPreparedWorkflows({
        workflows: input.workflows,
        toolCallIdByRunId,
        entriesByRunId: input.entriesByRunId,
        convertEntry,
      }),
  };
}

async function* streamPreparedWorkflows(input: {
  workflows: readonly ClaudeWorkflowRun[];
  toolCallIdByRunId: ReadonlyMap<string, string>;
  entriesByRunId?: ReadonlyMap<
    string,
    Iterable<ClaudeReplayEntry> | AsyncIterable<ClaudeReplayEntry>
  >;
  convertEntry?: (entry: ClaudeReplayEntry) => AgentTimelineItem[] | Promise<AgentTimelineItem[]>;
}): AsyncGenerator<SubagentObservation> {
  for (const workflow of input.workflows) {
    const id = input.toolCallIdByRunId.get(workflow.runId);
    if (!id) continue;
    const description = readString(workflow.summary) ?? readString(workflow.workflowName);
    const startedAt = normalizeEpochTimestamp(workflow.startTime);
    const finishedAt = normalizeIsoTimestamp(workflow.timestamp);

    yield {
      kind: "declared",
      id,
      toolCallId: id,
      title: "Workflow",
      ...(description ? { description } : {}),
      ...(startedAt ? { timestamp: startedAt } : {}),
    };
    if (description) {
      yield {
        kind: "timeline",
        id,
        item: { type: "user_message", text: description },
        ...(startedAt ? { timestamp: startedAt } : {}),
      };
    }

    yield* streamWorkflowTimeline({
      id,
      result: workflow.result,
      entries: input.entriesByRunId?.get(workflow.runId) ?? [],
      convertEntry: input.convertEntry,
      finishedAt,
    });

    const subtitle = buildClaudeSubagentSubtitle({
      title: "Workflow",
      ...(readString(workflow.defaultModel) ? { model: workflow.defaultModel } : {}),
      ...(typeof workflow.totalTokens === "number"
        ? { usage: { totalTokens: workflow.totalTokens } }
        : {}),
    });
    if (subtitle) {
      yield {
        kind: "subtitle",
        id,
        subtitle,
        ...(finishedAt ? { timestamp: finishedAt } : {}),
      };
    }
    yield {
      kind: "status",
      id,
      status: replayWorkflowStatus(workflow.status),
      ...(finishedAt ? { timestamp: finishedAt } : {}),
    };
  }
}

export async function observeReplayWorkflows(input: {
  workflows: readonly ClaudeWorkflowRun[];
  parentEntries: Iterable<ClaudeWorkflowParentEntry> | AsyncIterable<ClaudeWorkflowParentEntry>;
  /** Repeatable entries in chronological order, supplied by the transcript reader. */
  entriesByRunId?: ReadonlyMap<
    string,
    Iterable<ClaudeReplayEntry> | AsyncIterable<ClaudeReplayEntry>
  >;
  convertEntry?: (entry: ClaudeReplayEntry) => AgentTimelineItem[] | Promise<AgentTimelineItem[]>;
}): Promise<SubagentObservation[]> {
  const prepared = await prepareReplayWorkflows(input);
  const observations: SubagentObservation[] = [];
  for await (const observation of prepared.stream(input.convertEntry)) {
    observations.push(observation);
  }
  return observations;
}

async function* streamWorkflowTimeline(input: {
  id: string;
  result: unknown;
  entries: Iterable<ClaudeReplayEntry> | AsyncIterable<ClaudeReplayEntry>;
  convertEntry?: (entry: ClaudeReplayEntry) => AgentTimelineItem[] | Promise<AgentTimelineItem[]>;
  finishedAt?: string;
}): AsyncGenerator<SubagentObservation> {
  const resultText = formatClaudeWorkflowResult(input.result);
  const expectedResultText = resultText?.trim();
  let sawResultText = false;

  for await (const entry of input.entries) {
    const timestamp = normalizeProviderReplayTimestamp(entry.timestamp);
    const items = (await input.convertEntry?.(entry)) ?? [];
    for (const item of items) {
      if (
        expectedResultText &&
        item.type === "assistant_message" &&
        item.text.trim() === expectedResultText
      ) {
        sawResultText = true;
      }
      yield {
        kind: "timeline",
        id: input.id,
        item,
        ...(timestamp ? { timestamp } : {}),
      };
    }
  }

  if (!resultText || sawResultText) return;
  yield {
    kind: "timeline",
    id: input.id,
    item: { type: "assistant_message", text: resultText },
    ...(input.finishedAt ? { timestamp: input.finishedAt } : {}),
  };
}

async function readWorkflowLinks(
  entries: Iterable<ClaudeWorkflowParentEntry> | AsyncIterable<ClaudeWorkflowParentEntry>,
  runIds: ReadonlySet<string>,
): Promise<Map<string, string>> {
  const workflowToolCallIds = new Set<string>();
  const results: { runId: string; toolCallId: string }[] = [];

  for await (const entry of entries) {
    const content = entry.message?.content;
    if (!Array.isArray(content)) continue;
    for (const value of content) {
      const block = toRecord(value);
      if (block?.type === "tool_use" && block.name === "Workflow") {
        const id = readString(block.id);
        if (id) workflowToolCallIds.add(id);
      }
      if (block?.type !== "tool_result") continue;
      const toolCallId = readString(block.tool_use_id);
      if (!toolCallId) continue;
      const runId = readRunId(block.content);
      if (runId && runIds.has(runId)) results.push({ runId, toolCallId });
    }
  }

  // Resolve IDs in result order after all calls are known, even if a result precedes its call.
  const toolCallIdByRunId = new Map<string, string>();
  for (const { runId, toolCallId } of results) {
    if (workflowToolCallIds.has(toolCallId)) toolCallIdByRunId.set(runId, toolCallId);
  }
  return toolCallIdByRunId;
}

function readRunId(content: unknown): string | undefined {
  const text = readResultText(content);
  if (!text) return undefined;
  return /(?:^|\n)Run ID:\s*(wf_[A-Za-z0-9-]+)/u.exec(text)?.[1];
}

function readResultText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;

  const text = content
    .map((value) => {
      const block = toRecord(value);
      return block?.type === "text" && typeof block.text === "string" ? block.text : undefined;
    })
    .filter((value): value is string => value !== undefined)
    .join("\n");
  return text || undefined;
}

function replayWorkflowStatus(status: string | undefined): ProviderSubagentStatus {
  switch (status?.trim().toLowerCase()) {
    case "completed":
      return "completed";
    case "failed":
    case "error":
      return "failed";
    case "canceled":
    case "cancelled":
    case "killed":
    case "stopped":
      return "canceled";
    default:
      return "failed";
  }
}

function normalizeEpochTimestamp(value: number | undefined): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function normalizeIsoTimestamp(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function readString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function toRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
