import type { ToolCallImage } from "@getpaseo/protocol/agent-types";
import { z } from "zod";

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
  images?: ToolCallImage[];
}

const OpencodeRawToolCallSchema = z
  .object({
    toolName: z.string().min(1),
    callId: z.string().optional().nullable(),
    status: z.unknown().optional(),
    input: z.unknown().optional(),
    output: z.unknown().optional(),
    error: z.unknown().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

/**
 * Reads OpenCode's `<server>_<tool>` name. The separator also occurs inside names, so only a
 * configured server matches, and a name that two servers claim stays unread.
 */
export function readOpenCodeMcpTool(
  name: string,
  serverNames: readonly string[],
): McpToolIdentity | undefined {
  const matches = serverNames.flatMap((server) => {
    const prefix = openCodeMcpToolName(server, "");
    return name.startsWith(prefix) && name.length > prefix.length
      ? [{ server, tool: name.slice(prefix.length) }]
      : [];
  });
  return matches.length === 1 ? matches[0] : undefined;
}

export function readOpencodeToolFallbackFilePath(input: unknown): string | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return null;
  }
  const record = input as Record<string, unknown>;
  for (const key of ["filePath", "file_path", "path"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value;
    }
  }
  return null;
}

export function mapOpencodeToolCall(params: OpencodeToolCallParams): ToolCallTimelineItem | null {
  const parsed = OpencodeRawToolCallSchema.safeParse(params);
  if (!parsed.success) {
    return null;
  }
  const raw = parsed.data;
  const callId =
    typeof raw.callId === "string" && raw.callId.trim().length > 0 ? raw.callId.trim() : null;
  if (callId === null) {
    return null;
  }
  const name = raw.toolName.trim();
  const input = raw.input ?? null;
  const output = raw.output ?? null;
  const error = raw.error ?? null;
  const rawStatus = typeof raw.status === "string" ? raw.status : undefined;
  const status = normalizeToolCallStatus(rawStatus, error, output);
  const detail = deriveOpencodeToolDetail(name, input, output, raw.metadata);

  if (status === "failed") {
    return {
      type: "tool_call",
      callId,
      name,
      ...(params.mcp ? { mcp: params.mcp } : {}),
      status: "failed",
      detail,
      error: error ?? { message: "Tool call failed" },
      ...(params.images !== undefined ? { images: params.images } : {}),
      ...(raw.metadata ? { metadata: raw.metadata } : {}),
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
    ...(params.images !== undefined ? { images: params.images } : {}),
    ...(raw.metadata ? { metadata: raw.metadata } : {}),
  };
}
