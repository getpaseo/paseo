import { useMemo } from "react";
import type { AgentProfileRef } from "@getpaseo/protocol/messages";
import {
  resolveActiveAgentProfile,
  type ResolvedAgentProfile,
} from "./resolve-active-agent-profile";
import { useAgentProfiles } from "./use-agent-profiles";

export { resolveActiveAgentProfile, type ResolvedAgentProfile };

export function useActiveAgentProfile(input: {
  serverId: string | null;
  stored?: AgentProfileRef | null;
  profileId?: string | null;
}): ResolvedAgentProfile | null {
  const { serverId, stored, profileId } = input;
  const { profiles } = useAgentProfiles(serverId);
  return useMemo(
    () => resolveActiveAgentProfile({ profiles, stored, profileId }),
    [profileId, profiles, stored],
  );
}
