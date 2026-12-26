import type { AgentProfile, AgentProfileRef } from "@getpaseo/protocol/agent-profile";
import { stripVoiceModeSystemPrompt } from "../voice-config.js";

export function toAgentProfileRef(profile: AgentProfile): AgentProfileRef {
  return {
    id: profile.id,
    name: profile.name,
    ...(profile.icon ? { icon: profile.icon } : {}),
    ...(profile.color ? { color: profile.color } : {}),
  };
}

export function normalizeProfileSystemPrompt(prompt: string | null | undefined): string {
  return stripVoiceModeSystemPrompt(prompt ?? undefined)?.trim() ?? "";
}

/**
 * A running agent's system prompt is fixed at creation, so applying another profile
 * only updates profile attribution when both have the same effective system prompt.
 */
export function canAdoptProfileForSystemPrompt(
  currentSystemPrompt: string | null | undefined,
  candidateProfile: AgentProfile,
): boolean {
  return (
    normalizeProfileSystemPrompt(currentSystemPrompt) ===
    normalizeProfileSystemPrompt(candidateProfile.systemPrompt)
  );
}

export function isSameAgentProfileRef(
  a: AgentProfileRef | undefined,
  b: AgentProfileRef | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.id === b.id && a.name === b.name && a.icon === b.icon && a.color === b.color;
}
