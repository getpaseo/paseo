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
  if (input.stored) {
    const fallbackLive = input.profiles?.find((entry) => entry.id === input.stored?.id);
    if (fallbackLive) {
      return {
        id: fallbackLive.id,
        name: fallbackLive.name,
        icon: fallbackLive.icon ?? "",
        color: fallbackLive.color ?? "",
      };
    }
    return {
      id: input.stored.id,
      name: input.stored.name,
      icon: input.stored.icon ?? "",
      color: input.stored.color ?? "",
    };
  }
  return null;
}

/**
 * Predicts whether staging a cross-provider profile switch will adopt the target
 * profile on the daemon (matching creation-time system prompt). When the running
 * session's creation prompt cannot be verified (deleted profile or non-empty
 * target prompt on an unprofiled session), returns false so the UI keeps the
 * current attribution and informs the user immediately.
 */
export function willAdoptStagedAgentProfile(input: {
  targetProfile: Pick<AgentProfile, "id" | "systemPrompt">;
  currentStoredProfile: AgentProfileRef | null | undefined;
  liveProfiles: readonly AgentProfile[] | null | undefined;
}): boolean {
  const targetPrompt = (input.targetProfile.systemPrompt ?? "").trim();
  if (!input.currentStoredProfile) {
    return targetPrompt.length === 0;
  }
  const currentLiveProfile = input.liveProfiles?.find(
    (entry) => entry.id === input.currentStoredProfile?.id,
  );
  if (!currentLiveProfile) {
    return false;
  }
  return (currentLiveProfile.systemPrompt ?? "").trim() === targetPrompt;
}
