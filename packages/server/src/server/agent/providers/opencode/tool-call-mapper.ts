import type { McpToolIdentity, ToolCallTimelineItem } from "../../agent-sdk-types.js";
import { normalizeToolCallStatus } from "../tool-call-mapper-utils.js";
import { deriveOpencodeToolDetail } from "./tool-call-detail-parser.js";
import { openCodeMcpToolName } from "./v2/session-mcp.js";

interface OpencodeToolCallParams {
  toolName: string;
  callId?: string | null;
  status?: unknown;
  input?: unknown;
  output?: unknown;
  error?: unknown;
  metadata?: Record<string, unknown>;
  mcp?: McpToolIdentity;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads OpenCode's `<server>_<tool>` name. The separator also occurs inside names, so only a
 * configured server matches, and a name that two servers claim stays unread.
 */
export function readOpenCodeMcpTool(
  name: string,
  serverNames: readonly string[],
): McpToolIdentity | undefined {
  let match: McpToolIdentity | undefined;
  for (let i = 0; i < serverNames.length; i += 1) {
    const server = serverNames[i]!;
    const prefix = openCodeMcpToolName(server, "");
    if (name.startsWith(prefix) && name.length > prefix.length) {
      if (match !== undefined) {
        return undefined;
      }
      match = { server, tool: name.slice(prefix.length) };
    }
  }
  return match;
}

export function mapOpencodeToolCall(params: OpencodeToolCallParams): ToolCallTimelineItem | null {
  if (!isRecord(params)) {
    return null;
  }
  if (typeof params.toolName !== "string" || params.toolName.length === 0) {
    return null;
  }
  if (typeof params.callId !== "string") {
    return null;
  }
  const callId = params.callId.trim();
  if (callId.length === 0) {
    return null;
  }
  const metadata = params.metadata;
  if (metadata !== undefined && !isRecord(metadata)) {
    return null;
  }

  const name = params.toolName.trim();
  const input = params.input ?? null;
  const output = params.output ?? null;
  const error = params.error ?? null;
  const rawStatus = typeof params.status === "string" ? params.status : undefined;
  const status = normalizeToolCallStatus(rawStatus, error, output);
  const detail = deriveOpencodeToolDetail(name, input, output, metadata);

  if (status === "failed") {
    return {
      type: "tool_call",
      callId,
      name,
      ...(params.mcp ? { mcp: params.mcp } : {}),
      status: "failed",
      detail,
      error: error ?? { message: "Tool call failed" },
      ...(metadata ? { metadata } : {}),
    };
  }
  return {
    type: "tool_call",
    callId,
    name,
    ...(params.mcp ? { mcp: params.mcp } : {}),
    status,
    detail,
    error: null,
    ...(metadata ? { metadata } : {}),
  };
}
