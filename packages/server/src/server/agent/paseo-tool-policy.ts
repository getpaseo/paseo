import type { ProviderPaseoToolsPolicy } from "@getpaseo/protocol/provider-config";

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
  if (policy?.allowedTools !== undefined && !policy.allowedTools.includes(toolName)) {
    return false;
  }
  return !policy?.disabledTools?.includes(toolName);
}

export function isPaseoToolPolicyEnabled(policy: ProviderPaseoToolsPolicy | undefined): boolean {
  return policy?.enabled !== false;
}

/**
 * Combines a provider-level policy with a per-agent policy. Any explicit disable wins; when both
 * specify `allowedTools`, only tools allowed by both remain visible.
 */
export function mergePaseoToolPolicies(
  providerPolicy: ProviderPaseoToolsPolicy | undefined,
  agentPolicy: ProviderPaseoToolsPolicy | undefined,
): ProviderPaseoToolsPolicy | undefined {
  if (!providerPolicy && !agentPolicy) {
    return undefined;
  }
  const merged: ProviderPaseoToolsPolicy = {
    enabled: isPaseoToolPolicyEnabled(providerPolicy) && isPaseoToolPolicyEnabled(agentPolicy),
  };
  const disabledTools = new Set([
    ...(providerPolicy?.disabledTools ?? []),
    ...(agentPolicy?.disabledTools ?? []),
  ]);
  if (disabledTools.size > 0) {
    merged.disabledTools = [...disabledTools];
  }
  const allowedTools = resolveAllowedTools(providerPolicy, agentPolicy);
  if (allowedTools !== undefined) {
    merged.allowedTools = allowedTools;
  }
  return merged;
}

function resolveAllowedTools(
  providerPolicy: ProviderPaseoToolsPolicy | undefined,
  agentPolicy: ProviderPaseoToolsPolicy | undefined,
): string[] | undefined {
  const providerAllowed = providerPolicy?.allowedTools;
  const agentAllowed = agentPolicy?.allowedTools;
  if (providerAllowed !== undefined && agentAllowed !== undefined) {
    const agentAllowedSet = new Set(agentAllowed);
    return providerAllowed.filter((toolName) => agentAllowedSet.has(toolName));
  }
  const specified = providerAllowed ?? agentAllowed;
  return specified === undefined ? undefined : [...specified];
}
