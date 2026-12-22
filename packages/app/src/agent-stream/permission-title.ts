import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";
import { buildToolCallDisplayModel } from "@/utils/tool-call-display";

/** An MCP request reads like its timeline row; anything else keeps the provider's wording. */
export function permissionRequestTitle(request: AgentPermissionRequest): string | undefined {
  if (!request.mcp) {
    return request.title ?? request.name;
  }
  return buildToolCallDisplayModel({
    name: request.name,
    mcp: request.mcp,
    status: "running",
    error: null,
    detail: request.detail ?? { type: "unknown", input: request.input ?? null, output: null },
  }).displayName;
}
