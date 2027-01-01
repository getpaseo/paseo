import type { ToolCall, ToolCallUpdate } from "@agentclientprotocol/sdk";
import { parseMcpToolName } from "@getpaseo/protocol/mcp-tool-name";
import { z } from "zod";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { AcpToolCallSnapshot } from "../acp.js";
import type { ProviderTimelineItem, ProviderToolCallDetail } from "../provider.js";
import { standardToolCallDetail } from "./tool-call-detail.js";

export type ToolCallTimelineItem = Extract<ProviderTimelineItem, { type: "tool_call" }>;

// The runtime receives updates the SDK already validated. A session observer holds raw JSON.
const rawToolCallUpdate = z.looseObject({
  sessionUpdate: z.enum(["tool_call", "tool_call_update"]),
  toolCallId: z.string(),
  name: z.string().nullish(),
  title: z.string().nullish(),
  kind: z.string().nullish(),
  status: z.enum(["pending", "in_progress", "completed", "failed"]).nullish(),
  rawInput: z.json().optional(),
  rawOutput: z.json().optional(),
  content: z.array(z.json()).nullish(),
  locations: z.array(z.looseObject({ path: z.string() })).nullish(),
});

/**
 * Applies a raw `tool_call` or `tool_call_update` session update to a call, the way Paseo does for
 * the parent session. For a session observer that renders another session's calls. `previous` is
 * what this returned for the call's earlier updates, before your own rewrites. Returns `null` for
 * any other update.
 */
export function mergeAcpToolCallSnapshot(
  update: JsonValue,
  options: { previous?: AcpToolCallSnapshot; mcpServerNames?: readonly string[] } = {},
): AcpToolCallSnapshot | null {
  const parsed = rawToolCallUpdate.safeParse(update);
  if (!parsed.success) return null;
  return mergeToolCallSnapshot(
    parsed.data as ToolCall | ToolCallUpdate,
    options.previous,
    options.mcpServerNames ?? [],
  );
}

export function mergeToolCallSnapshot(
  update: ToolCall | ToolCallUpdate,
  current: AcpToolCallSnapshot | undefined,
  mcpServerNames: readonly string[],
): AcpToolCallSnapshot {
  const name = firstText(update.name, current?.name);
  const mcp = name ? parseMcpToolName(name, mcpServerNames) : undefined;
  return {
    id: update.toolCallId,
    name,
    ...(mcp ? { mcp } : {}),
    title: firstText(update.title, current?.title, update.name) ?? "Tool call",
    kind: firstText(update.kind, current?.kind),
    status: firstDefined(update.status, current?.status, "pending") ?? "pending",
    input: z.json().parse(firstDefined(update.rawInput, current?.input, null)),
    output: z.json().parse(firstDefined(update.rawOutput, current?.output, null)),
    locations: update.locations?.map((location) => location.path) ?? current?.locations ?? [],
    content: update.content === undefined ? current?.content : z.json().parse(update.content),
  };
}

export function toolCallDetail(snapshot: AcpToolCallSnapshot): ProviderToolCallDetail {
  return snapshot.detail ?? standardToolCallDetail(snapshot);
}

/** The timeline row Paseo shows for a call. */
export function toAcpToolCallTimelineItem(snapshot: AcpToolCallSnapshot): ToolCallTimelineItem {
  const detail = toolCallDetail(snapshot);
  const status =
    snapshot.status === "in_progress" || snapshot.status === "pending"
      ? "running"
      : snapshot.status;
  const base = {
    type: "tool_call" as const,
    id: snapshot.id,
    callId: snapshot.id,
    name: snapshot.name ?? snapshot.title,
    ...(snapshot.mcp ? { mcp: snapshot.mcp } : {}),
    detail,
  };
  if (status === "failed") {
    return { ...base, status, error: snapshot.output ?? { message: "Tool failed" } };
  }
  return { ...base, status, error: null };
}

function firstDefined<Value>(...values: Array<Value | undefined>): Value | undefined {
  return values.find((value) => value !== undefined);
}

function firstText(...values: Array<string | null | undefined>): string | undefined {
  return values.find((value): value is string => typeof value === "string");
}
