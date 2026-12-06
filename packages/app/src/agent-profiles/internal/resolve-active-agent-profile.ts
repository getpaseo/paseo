import type { AgentProfile, AgentProfileRef } from "@getpaseo/protocol/messages";

/**
 * Display identity for an active agent profile: live host profile fields when
 * the profile still exists in host config, falling back to the stored snapshot
 * when deleted or before host config loads.
 */
export interface ResolvedAgentProfile {
  id: string;
  name: string;
  icon: string;
  color: string;
}

export function resolveActiveAgentProfile(input: {
  profiles: readonly AgentProfile[] | null | undefined;
  stored?: AgentProfileRef | null;
  profileId?: string | null;
}): ResolvedAgentProfile | null {
  const targetId = input.profileId?.trim() || input.stored?.id?.trim() || "";
  if (!targetId) {
    return null;
  }
  const live = input.profiles?.find((entry) => entry.id === targetId);
  if (live) {
    return {
      id: live.id,
      name: live.name,
      icon: live.icon ?? "",
      color: live.color ?? "",
    };
  }
  if (input.stored && input.stored.id === targetId) {
    return {
      id: input.stored.id,
      name: input.stored.name,
      icon: input.stored.icon ?? "",
      color: input.stored.color ?? "",
    };
  }
  return null;
}
