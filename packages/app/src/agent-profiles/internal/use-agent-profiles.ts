import { useCallback, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { AgentProfile, MutableDaemonConfig } from "@getpaseo/protocol/messages";
import { daemonConfigQueryKey } from "@/data/daemon-config";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useSessionStore } from "@/stores/session-store";
import { supportsAgentProfiles } from "./capabilities";
import {
  AgentProfileWriteError,
  createAgentProfileWriteQueue,
  type AgentProfileListUpdater,
  type AgentProfileWriteFailure,
} from "./profile-write-queue";

const sharedProfileWriteQueue = createAgentProfileWriteQueue();

const WRITE_FAILURE_MESSAGE_KEYS = {
  host_unavailable: "workspace.terminal.hostDisconnected",
  profile_missing: "settings.host.agentProfiles.notFound",
} as const satisfies Record<AgentProfileWriteFailure, string>;

export interface UseAgentProfilesResult {
  /** `null` until the daemon config has arrived. */
  profiles: AgentProfile[] | null;
  /** False on daemons that predate agent profiles, or while disconnected. */
  isSupported: boolean;
  /**
   * Writes an edit of the latest host profile list; there is no per-profile RPC. Writes run one
   * at a time per host, so overlapping ones compose instead of overwriting each other. Resolves
   * with the host's list, or rejects with a message for the user.
   */
  mutateProfiles: (updater: AgentProfileListUpdater) => Promise<AgentProfile[]>;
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
    async (updater: AgentProfileListUpdater): Promise<AgentProfile[]> => {
      try {
        return await sharedProfileWriteQueue.enqueue(serverId, {
          readCurrent: () => {
            const cached = queryClient.getQueryData<MutableDaemonConfig>(queryKey);
            return cached ? (cached.agentProfiles ?? []) : null;
          },
          write: async (next) => {
            const updated = await patchConfig({ agentProfiles: next });
            if (!updated) {
              throw new AgentProfileWriteError("host_unavailable");
            }
            return updated.agentProfiles ?? next;
          },
          updater,
        });
      } catch (error) {
        if (error instanceof AgentProfileWriteError) {
          throw new Error(t(WRITE_FAILURE_MESSAGE_KEYS[error.reason]), { cause: error });
        }
        throw error;
      }
    },
    [patchConfig, queryClient, queryKey, serverId, t],
  );

  return {
    profiles: config ? (config.agentProfiles ?? []) : null,
    isSupported,
    mutateProfiles,
  };
}
