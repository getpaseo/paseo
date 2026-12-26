import type { AgentConfigApply, AgentProfile } from "@getpaseo/protocol/messages";

/**
 * A profile with its blank fields resolved away. Storage keeps every field
 * optional and lets the user clear one to an empty string; applying has to know
 * the difference between "set this" and "leave whatever is there alone", and
 * every consumer would otherwise re-derive the same trim-and-drop rules.
 */
export interface MaterializedAgentProfile {
  provider: string;
  /** Empty when the profile names no model, meaning "leave the model alone". */
  modelId: string;
  /**
   * Creation-only ordered substitutes for `modelId`, trimmed with blanks and
   * duplicates dropped. Empty when the profile names no fallback chain.
   */
  fallbackModels: string[];
  modeId: string;
  thinkingOptionId: string;
  options: Record<string, unknown>;
  /** Creation-only; empty when unset. Ignored when applying to a running agent. */
  systemPrompt: string;
}

function trimmed(value: string | undefined): string {
  return value?.trim() ?? "";
}

export function materializeAgentProfile(profile: AgentProfile): MaterializedAgentProfile {
  const modelId = trimmed(profile.model);
  const fallbackModels: string[] = [];
  for (const candidate of profile.fallbackModels ?? []) {
    const model = candidate.trim();
    if (!model || model === modelId || fallbackModels.includes(model)) {
      continue;
    }
    fallbackModels.push(model);
  }
  return {
    provider: trimmed(profile.provider),
    modelId,
    fallbackModels,
    modeId: trimmed(profile.modeId),
    thinkingOptionId: trimmed(profile.thinkingOptionId),
    options: profile.options ?? {},
    systemPrompt: trimmed(profile.systemPrompt),
  };
}

export function reconcileMaterializedProfileMode(
  profile: MaterializedAgentProfile,
  availableModeIds: readonly string[] | null,
): MaterializedAgentProfile | null {
  if (availableModeIds === null) {
    return null;
  }
  if (!profile.modeId || availableModeIds.includes(profile.modeId)) {
    return profile;
  }
  return { ...profile, modeId: "" };
}

/**
 * The payload for a running agent. Omitted fields are left alone by the daemon,
 * so a profile that names no mode does not reset the agent's mode. Provider,
 * systemPrompt, and fallbackModels are absent because a running agent cannot
 * change them: the fallback chain only matters when an agent is created.
 */
export function toAgentConfigApply(profile: MaterializedAgentProfile): AgentConfigApply {
  return {
    ...(profile.modelId ? { modelId: profile.modelId } : {}),
    ...(profile.modeId ? { modeId: profile.modeId } : {}),
    ...(profile.thinkingOptionId ? { thinkingOptionId: profile.thinkingOptionId } : {}),
    ...(Object.keys(profile.options).length > 0 ? { options: profile.options } : {}),
  };
}
