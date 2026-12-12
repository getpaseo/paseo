import { useMemo } from "react";
import type { AgentProfileRef } from "@getpaseo/protocol/messages";
import { useDaemonConfigData } from "@/hooks/use-daemon-config";
import {
  resolveActiveAgentProfile,
  type ResolvedAgentProfile,
} from "./resolve-active-agent-profile";

export { resolveActiveAgentProfile, type ResolvedAgentProfile };

export function useActiveAgentProfile(input: {
  serverId: string | null;
  stored?: AgentProfileRef | null;
  profileId?: string | null;
}): ResolvedAgentProfile | null {
  const { serverId, stored, profileId } = input;
  const hasTarget = Boolean(profileId?.trim() || stored?.id?.trim());
  const config = useDaemonConfigData(serverId, hasTarget);
  const profiles = config?.agentProfiles ?? null;
  return useMemo(
    () => resolveActiveAgentProfile({ profiles, stored, profileId }),
    [profileId, profiles, stored],
  );
}
