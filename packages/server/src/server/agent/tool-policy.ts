import type { McpToolRef, ToolPolicy, ToolRef } from "@getpaseo/protocol/agent-types";
import type { AgentPermissionRequest, AgentPermissionResponse } from "./agent-sdk-types.js";

// Never blank: some providers abort the turn on a refusal that carries no message.
const DEFAULT_DENY_MESSAGE =
  "This request was refused automatically: no person is available to approve tools or answer questions. Do not ask. Continue without this tool call, or do the work another way that needs no approval.";

/** The policy's answer to a request, or null when a person decides. */
export function answerFromToolPolicy(
  policy: ToolPolicy | undefined,
  request: AgentPermissionRequest,
): AgentPermissionResponse | null {
  if (!policy) return null;
  if (policy.preapproved.some((ref) => refersTo(ref, request))) return { behavior: "allow" };
  if (policy.unmatched !== "deny") return null;
  return { behavior: "deny", message: policy.denyMessage?.trim() || DEFAULT_DENY_MESSAGE };
}

/**
 * The policy of a subagent. A parent that nobody answers for cannot create a child that waits for
 * someone, so the refusal carries over. Approvals do not.
 */
export function inheritToolPolicy(
  own: ToolPolicy | undefined,
  parent: ToolPolicy | undefined,
): ToolPolicy | undefined {
  if (parent?.unmatched !== "deny") return own;
  const denyMessage = own?.denyMessage ?? parent.denyMessage;
  return {
    preapproved: own?.preapproved ?? [],
    unmatched: "deny",
    ...(denyMessage !== undefined ? { denyMessage } : {}),
  };
}

/** The MCP approvals, for providers that can also be told about them natively. */
export function preapprovedMcpTools(policy: ToolPolicy | undefined): McpToolRef[] {
  return (policy?.preapproved ?? []).filter((ref) => ref.kind === "mcp");
}

// A plain name never matches an MCP request: two servers can expose the same name.
function refersTo(ref: ToolRef, request: AgentPermissionRequest): boolean {
  if (ref.kind === "tool") return !request.mcp && request.name === ref.name;
  return request.mcp?.server === ref.server && request.mcp.tool === ref.tool;
}
