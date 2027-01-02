import { useMemo } from "react";
import type { AgentProfileRef } from "@getpaseo/protocol/messages";
import { useDaemonConfigData } from "@/hooks/use-daemon-config";
import { useHostFeature } from "@/runtime/host-features";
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
  // COMPAT(agentProfileAttribution): added in v0.22.3, remove gate after 2027-06-21.
  // An older daemon drops the profile on the agent, so the pill would vanish once it exists.
  const attributes = useHostFeature(serverId, "agentProfileAttribution");
  const hasTarget = attributes && Boolean(profileId?.trim() || stored?.id?.trim());
  const config = useDaemonConfigData(serverId, hasTarget);
  const profiles = config?.agentProfiles ?? null;
  return useMemo(
    () => (attributes ? resolveActiveAgentProfile({ profiles, stored, profileId }) : null),
    [attributes, profileId, profiles, stored],
  );
}
