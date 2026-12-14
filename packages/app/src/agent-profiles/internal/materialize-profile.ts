import type { AgentConfigApply, AgentProfile } from "@getpaseo/protocol/messages";
import equal from "fast-deep-equal";
import { selectApplicableProfiles } from "./applicable-profiles";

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
  modeId: string;
  thinkingOptionId: string;
  options: Record<string, unknown>;
  /** Creation-only; empty when unset. Ignored when applying to a running agent. */
  systemPrompt: string;
}

export interface AgentProfileConfiguration extends Omit<MaterializedAgentProfile, "provider"> {
  provider: string | null;
}

function matchesConfiguration(
  profile: MaterializedAgentProfile,
  current: AgentProfileConfiguration,
): boolean {
  const modelMatches = !profile.modelId || profile.modelId === current.modelId;
  const modeMatches = !profile.modeId || profile.modeId === current.modeId;
  const thinkingMatches =
    !profile.thinkingOptionId || profile.thinkingOptionId === current.thinkingOptionId;
  const optionsMatch = Object.entries(profile.options).every(([key, value]) =>
    equal(value, current.options[key]),
  );
  return (
    profile.provider === current.provider &&
    modelMatches &&
    modeMatches &&
    thinkingMatches &&
    optionsMatch &&
    profile.systemPrompt === current.systemPrompt
  );
}

/** The most specific matching preset wins; equal presets keep their configured order. */
export function matchingAgentProfileId(
  profiles: readonly AgentProfile[],
  current: AgentProfileConfiguration,
  availableProviders?: readonly string[],
): string | null {
  if (!current.provider) return null;
  // Deduplicate against the same provider set the UI renders so repeated IDs
  // across providers never highlight a different provider's visible pill.
  const applicableProfiles = selectApplicableProfiles(
    profiles,
    availableProviders ?? [current.provider],
  );
  let matchedId: string | null = null;
  let matchedSpecificity = -1;
  for (const profile of applicableProfiles) {
    const resolved = materializeAgentProfile(profile);
    if (!matchesConfiguration(resolved, current)) continue;
    const fields = [
      resolved.modelId,
      resolved.modeId,
      resolved.thinkingOptionId,
      resolved.systemPrompt,
    ];
    const specifiedFields = fields.filter(Boolean);
    const optionKeys = Object.keys(resolved.options);
    const specificity = specifiedFields.length + optionKeys.length;
    if (specificity <= matchedSpecificity) continue;
    matchedId = profile.id;
    matchedSpecificity = specificity;
  }
  return matchedId;
}

function trimmed(value: string | undefined): string {
  return value?.trim() ?? "";
}

export function materializeAgentProfile(profile: AgentProfile): MaterializedAgentProfile {
  return {
    provider: trimmed(profile.provider),
    modelId: trimmed(profile.model),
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
