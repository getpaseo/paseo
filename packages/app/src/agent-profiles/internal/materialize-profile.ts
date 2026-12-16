import type { AgentConfigApply, AgentProfile, BuiltInToolGroup } from "@getpaseo/protocol/messages";

/**
 * A profile with its blank fields resolved away. Storage keeps every field
 * optional and lets the user clear one to an empty string; applying has to know
 * the difference between "set this" and "leave whatever is there alone", and
 * every consumer would otherwise re-derive the same trim-and-drop rules.
 */
export interface MaterializedAgentProfile {
  id?: string;
  isBuiltin?: boolean;
  /** An immutable Bot definition, such as Bot Builder. Editable Bots, built-in or not, are not. */
  locked?: boolean;
  provider: string;
  /** Empty when the profile names no model, meaning "leave the model alone". */
  modelId: string;
  modeId: string;
  thinkingOptionId: string;
  options: Record<string, unknown>;
  /** Creation-only; empty when unset. Ignored when applying to a running agent. */
  systemPrompt: string;
  skills: string[];
  skillInstructions: string;
  toolGroups?: BuiltInToolGroup[];
  placeholder: string;
}

function trimmed(value: string | undefined): string {
  return value?.trim() ?? "";
}

export function materializeAgentProfile(profile: AgentProfile): MaterializedAgentProfile {
  return {
    id: profile.id,
    ...(profile.isBuiltin === undefined ? {} : { isBuiltin: profile.isBuiltin }),
    ...(profile.locked === undefined ? {} : { locked: profile.locked }),
    provider: trimmed(profile.provider),
    modelId: trimmed(profile.model),
    modeId: trimmed(profile.modeId),
    thinkingOptionId: trimmed(profile.thinkingOptionId),
    options: profile.options ?? {},
    systemPrompt: trimmed(profile.systemPrompt),
    skills: [...(profile.skills ?? [])],
    skillInstructions: trimmed(profile.skillInstructions),
    ...(profile.toolGroups ? { toolGroups: [...profile.toolGroups] } : {}),
    placeholder: trimmed(profile.placeholder),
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
 * so a profile that names no mode does not reset the agent's mode. Provider and
 * systemPrompt are absent because a running agent cannot change either.
 */
export function toAgentConfigApply(profile: MaterializedAgentProfile): AgentConfigApply {
  return {
    ...(profile.modelId ? { modelId: profile.modelId } : {}),
    ...(profile.modeId ? { modeId: profile.modeId } : {}),
    ...(profile.thinkingOptionId ? { thinkingOptionId: profile.thinkingOptionId } : {}),
    ...(Object.keys(profile.options).length > 0 ? { options: profile.options } : {}),
  };
}
