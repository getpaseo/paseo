import {
  parseMcpToolName,
  type AcpToolCallSnapshot,
  type AcpTransformer,
} from "@getpaseo/plugin/server/acp";
import type {
  ProviderTimelineItem,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";

const wrappedMcpInput = z.object({
  ServerName: z.string().min(1),
  ToolName: z.string().min(1),
  Arguments: z.json().optional(),
});
const shellInput = z.object({ CommandLine: z.string() });
const shellOutput = z.object({
  output: z.string().optional(),
  exit_code: z.number().nullable().optional(),
});
const fileRead = z.object({
  Path: z.string().optional(),
  StartLine: z.int().positive().optional(),
  EndLine: z.int().positive().optional(),
});
const fileWrite = z.object({ Path: z.string(), Content: z.string().optional() });
const webSearch = z.object({ query: z.string() });

const updateStepsInput = z.object({
  steps: z.array(
    z.object({
      title: z.string(),
      status: z.enum(["pending", "in_progress", "done", "completed", "skipped", "failed"]),
    }),
  ),
});

type TodoItem = Extract<ProviderTimelineItem, { type: "todo" }>["items"][number];

function mapUpdateStep(
  step: z.infer<typeof updateStepsInput>["steps"][number],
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

export const mapToolCallTimeline: NonNullable<AcpTransformer["toolCallTimeline"]> = (call) => {
  if (call.name !== "update_steps" || call.status === "failed") return undefined;
  if (call.status === "pending" || call.status === "in_progress") return [];
  const parsed = updateStepsInput.safeParse(call.input);
  if (!parsed.success) return undefined;
  const seenTitles = new Map<string, number>();
  const items = parsed.data.steps.flatMap((step) => {
    const mapped = mapUpdateStep(step, seenTitles);
    return mapped ? [mapped] : [];
  });
  return { type: "todo", id: "acp-plan", items };
};

export const mapToolCall: NonNullable<AcpTransformer["toolCall"]> = (call, context) => {
  if (call.name === "call_mcp_tool") {
    const wrapped = wrappedMcpInput.safeParse(call.input).data;
    if (wrapped) return mapWrappedMcpCall(call, wrapped);
  }
  if (call.name?.startsWith("mcp_")) {
    return mapMcpCall(call, call.name, context.mcpServerNames ?? []);
  }
  const detail = mapNativeDetail(call);
  return detail ? { ...call, detail } : call;
};

function mapNativeDetail(call: AcpToolCallSnapshot): ProviderToolCallDetail | undefined {
  switch (call.name) {
    case "run_command": {
      const input = shellInput.safeParse(call.input).data;
      if (!input) break;
      const output = shellOutput.safeParse(call.output).data;
      return {
        type: "shell",
        command: input.CommandLine,
        output: output?.output,
        exitCode: output?.exit_code,
      };
    }
    case "write_file": {
      const input = fileWrite.safeParse(call.input).data;
      if (input) return { type: "write", filePath: input.Path, content: input.Content };
      break;
    }
    case "search_web": {
      const input = webSearch.safeParse(call.input).data;
      if (input) return { type: "search", toolName: "web_search", query: input.query };
      break;
    }
  }
  if (call.kind !== "read") return undefined;
  const input = fileRead.safeParse(call.input).data;
  const filePath = call.locations[0] ?? input?.Path;
  if (!filePath) return undefined;
  const { StartLine: offset, EndLine: end } = input ?? {};
  return {
    type: "read",
    filePath,
    offset,
    limit:
      offset !== undefined && end !== undefined && end >= offset ? end - offset + 1 : undefined,
  };
}

function mapWrappedMcpCall(
  call: AcpToolCallSnapshot,
  wrapped: z.infer<typeof wrappedMcpInput>,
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
