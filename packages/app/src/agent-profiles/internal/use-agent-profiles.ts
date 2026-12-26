import { useCallback, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { AgentProfile, MutableDaemonConfig } from "@getpaseo/protocol/messages";
import { daemonConfigQueryKey } from "@/data/daemon-config";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useSessionStore } from "@/stores/session-store";
import { supportsAgentProfiles } from "./capabilities";
import type { AgentProfileValue } from "./profile-form-model";
import {
  createAgentProfileWriteQueue,
  createOrReplaceAgentProfile,
  removeAgentProfileById,
  type AgentProfileListUpdater,
} from "./profile-write-queue";

const sharedProfileWriteQueue = createAgentProfileWriteQueue();

export { removeAgentProfileById };
export type { AgentProfileListUpdater };

export interface UseAgentProfilesResult {
  /** `null` until the daemon config has arrived. */
  profiles: AgentProfile[] | null;
  /** False on daemons that predate agent profiles, or while disconnected. */
  isSupported: boolean;
  /**
   * Saves what an editor holds: a new profile when `profileId` is null, otherwise over that one.
   * Rejects when that profile is gone, so the editor keeps what was typed.
   */
  saveProfile: (
    profileId: string | null,
    value: AgentProfileValue,
  ) => Promise<AgentProfile[] | null>;
  /**
   * Applies a serialized mutation against the latest host profile list so
   * overlapping writes compose instead of overwriting each other.
   */
  mutateProfiles: (updater: AgentProfileListUpdater) => Promise<AgentProfile[] | null>;
}

export function useAgentProfiles(serverId: string | null): UseAgentProfilesResult {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { config, patchConfig } = useDaemonConfig(serverId);
  const queryKey = useMemo(() => daemonConfigQueryKey(serverId), [serverId]);
  const isSupported = useSessionStore((state) => {
    return supportsAgentProfiles(state.sessions[serverId ?? ""]?.serverInfo?.features);
  });

  const mutateProfiles = useCallback(
    async (updater: AgentProfileListUpdater): Promise<AgentProfile[] | null> => {
      if (!serverId) {
        return null;
      }
      return sharedProfileWriteQueue.enqueue(serverId, {
        readCurrent: () => {
          const cached = queryClient.getQueryData<MutableDaemonConfig>(queryKey);
          return cached ? (cached.agentProfiles ?? []) : null;
        },
        write: async (next) => {
          const updated = await patchConfig({ agentProfiles: next });
          if (!updated) {
            throw new Error(t("workspace.terminal.hostDisconnected"));
          }
          return updated.agentProfiles ?? next;
        },
        updater,
      });
    },
    [patchConfig, queryClient, queryKey, serverId, t],
  );

  // There is no per-profile RPC: every write sends the whole list.
  const saveProfile = useCallback(
    (profileId: string | null, value: AgentProfileValue) =>
      mutateProfiles((current) => {
        const next = createOrReplaceAgentProfile(current, profileId, value);
        if (!next) {
          throw new Error(t("settings.host.agentProfiles.notFound"));
        }
        return next;
      }),
    [mutateProfiles, t],
  );

  return {
    profiles: config ? (config.agentProfiles ?? []) : null,
    isSupported,
    saveProfile,
    mutateProfiles,
  };
}
