import type { SessionInfo, PermissionRuleset } from "@opencode/client";
import type { V2Api } from "./api.js";

import type { AgentOptionControl, AgentSessionConfig } from "../../../agent-sdk-types.js";

import { OpenCodeProviderOptionsSchema, buildOpenCodePermissionRules } from "../options.js";

import { preapprovedMcpTools } from "../../../tool-policy.js";
import { modelRef } from "./mapping.js";
import { openCodeMcpToolName } from "./session-mcp.js";

export const controls: AgentOptionControl[] = [
  { type: "toggle", key: "auto_accept", label: "Auto-accept" },
];
export function permissionRules(config: AgentSessionConfig): PermissionRuleset {
  const rules =
    buildOpenCodePermissionRules(
      OpenCodeProviderOptionsSchema.parse(config.providerOptions ?? {}),
      undefined,
    ) ?? [];
  const authored: PermissionRuleset = rules.map((rule) => ({
    action: nativePermissionAction(rule.permission),
    resource: rule.pattern,
    effect: rule.action,
  }));
  // V2 names MCP tools differently from V1, so the grants are built here. The last match wins.
  const grants: PermissionRuleset = preapprovedMcpTools(config.toolPolicy).map((grant) => ({
    action: openCodeMcpToolName(grant.server, grant.tool),
    resource: "*",
    effect: "allow",
  }));
  // Cancelling an open question ends the turn, so when nobody can answer, it cannot ask.
  const noQuestions: PermissionRuleset =
    config.toolPolicy?.unmatched === "deny"
      ? [{ action: "question", resource: "*", effect: "deny" }]
      : [];
  return [...authored, ...grants, ...noQuestions];
}
function nativePermissionAction(action: string): string {
  if (action === "bash") return "shell";
  if (action === "task") return "subagent";
  return action;
}
export async function applyResumeOverrides(
  client: V2Api,
  info: SessionInfo,
  overrides?: Partial<AgentSessionConfig>,
) {
  if (overrides?.modeId) {
    await client.session.switchAgent({
      sessionID: info.id,
      agent: overrides.modeId,
    });
    info.agent = overrides.modeId;
  }
  if (overrides?.model || overrides?.thinkingOptionId !== undefined) {
    const id = overrides.model ?? (info.model && `${info.model.providerID}/${info.model.id}`);
    if (!id) throw new Error("Select an OpenCode model before changing its variant");
    const variant =
      overrides.thinkingOptionId === undefined ? info.model?.variant : overrides.thinkingOptionId;
    const model = modelRef(id, variant);
    await client.session.switchModel({ sessionID: info.id, model });
    info.model = model;
  }
}
