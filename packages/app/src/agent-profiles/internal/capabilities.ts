interface AgentProfileCapabilities {
  agentProfiles?: boolean;
  agentConfigApply?: boolean;
  agentProfileModelFallback?: boolean;
}

export function supportsAgentProfiles(features: AgentProfileCapabilities | undefined): boolean {
  return features?.agentProfiles === true && features.agentConfigApply === true;
}

/**
 * The daemon resolves a profile's fallback chain at creation. Without it the
 * editor hides the field rather than letting a save look like it stored one.
 */
export function supportsProfileModelFallback(
  features: AgentProfileCapabilities | undefined,
): boolean {
  return features?.agentProfileModelFallback === true;
}
