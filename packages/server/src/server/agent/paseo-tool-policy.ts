import type { ProviderPaseoToolsPolicy } from "@getpaseo/protocol/provider-config";
import type { BuiltInToolGroup } from "@getpaseo/protocol/tool-groups";

import { BUILTIN_TOOL_METADATA, isToolAllowedInScope } from "./tools/tool-metadata.js";

interface ProviderPaseoToolSettings {
  paseoTools?: ProviderPaseoToolsPolicy;
}

export function resolvePaseoToolPolicy(
  providerId: string,
  providerSettings: Readonly<Record<string, ProviderPaseoToolSettings>> | undefined,
): ProviderPaseoToolsPolicy | undefined {
  return providerSettings?.[providerId]?.paseoTools;
}

export function isPaseoToolEnabled(
  policy: ProviderPaseoToolsPolicy | undefined,
  toolName: string,
): boolean {
  if (toolName === "speak") {
    return true;
  }
  if (!isPaseoToolPolicyEnabled(policy)) {
    return false;
  }
  return !policy?.disabledTools?.includes(toolName);
}

export function isPaseoToolPolicyEnabled(policy: ProviderPaseoToolsPolicy | undefined): boolean {
  return policy?.enabled !== false;
}

/** Whether the policy leaves an agent at least one of the group's tools. */
export function allowsAnyPaseoToolInGroup(
  policy: ProviderPaseoToolsPolicy | undefined,
  group: BuiltInToolGroup,
): boolean {
  return Object.entries(BUILTIN_TOOL_METADATA).some(
    ([toolName, metadata]) =>
      metadata.group === group &&
      isToolAllowedInScope(metadata.scope, "agent") &&
      isPaseoToolEnabled(policy, toolName),
  );
}
