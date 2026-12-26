import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import { useToast } from "@/contexts/toast-context";
import { confirmDialog } from "@/utils/confirm-dialog";
import { toErrorMessage } from "@/utils/error-messages";
import { generateAgentProfileId } from "./profile-id";
import type { AgentProfileValue } from "./profile-form-model";
import {
  duplicateAgentProfile,
  moveAgentProfile,
  orderAgentProfiles,
  removeAgentProfileById,
  replaceAgentProfile,
  type AgentProfileMove,
} from "./profile-write-queue";
import { useAgentProfiles } from "./use-agent-profiles";

/** The toast for a failed write that has no editor to show it. */
export function useReportAgentProfileWriteError(): (error: unknown) => void {
  const { t } = useTranslation();
  const toast = useToast();
  return useCallback(
    (error) => {
      const detail = toErrorMessage(error);
      toast.error(
        detail ? `${t("common.errors.unableToSave")}: ${detail}` : t("common.errors.unableToSave"),
      );
    },
    [t, toast],
  );
}

/**
 * The writes of the profile list, shared by every editor and the list itself. Each one rejects
 * with a message for the user when the host does not end up holding it.
 */
export function useAgentProfileActions(serverId: string | null) {
  const { t } = useTranslation();
  const { profiles, mutateProfiles } = useAgentProfiles(serverId);

  /** Replaces the profile with `profileId`, or adds one for `null`. Resolves with its id. */
  const save = useCallback(
    async (profileId: string | null, value: AgentProfileValue): Promise<string> => {
      const id = profileId ?? generateAgentProfileId();
      await mutateProfiles((current) =>
        profileId ? replaceAgentProfile(current, id, value) : [...current, { id, ...value }],
      );
      return id;
    },
    [mutateProfiles],
  );

  /** Copies a profile below itself. Resolves with the copy's id. */
  const duplicate = useCallback(
    async (profileId: string): Promise<string> => {
      const copyId = generateAgentProfileId();
      await mutateProfiles((current) =>
        duplicateAgentProfile(current, profileId, (source) => ({
          ...source,
          id: copyId,
          name: t("settings.host.agentProfiles.copyName", { name: source.name }),
        })),
      );
      return copyId;
    },
    [mutateProfiles, t],
  );

  /** Removes without asking. A removal the user chose goes through `confirmRemove` first. */
  const remove = useCallback(
    async (profileId: string): Promise<void> => {
      await mutateProfiles((current) => removeAgentProfileById(current, profileId));
    },
    [mutateProfiles],
  );

  const reorder = useCallback(
    async (orderedIds: readonly string[]): Promise<void> => {
      await mutateProfiles((current) => orderAgentProfiles(current, orderedIds));
    },
    [mutateProfiles],
  );

  const move = useCallback(
    async (profileId: string, to: AgentProfileMove): Promise<void> => {
      await mutateProfiles((current) => moveAgentProfile(current, profileId, to));
    },
    [mutateProfiles],
  );

  /** Asks before a removal, by the name the profile has now. */
  const confirmRemove = useCallback(
    async (profile: AgentProfile): Promise<boolean> => {
      const name = profiles?.find((entry) => entry.id === profile.id)?.name ?? profile.name;
      return confirmDialog({
        title: t("settings.host.agentProfiles.removeConfirmTitle"),
        message: t("settings.host.agentProfiles.removeConfirmMessage", { name }),
        confirmLabel: t("settings.host.agentProfiles.remove"),
        cancelLabel: t("common.actions.cancel"),
        destructive: true,
      });
    },
    [profiles, t],
  );

  return useMemo(
    () => ({ save, duplicate, remove, confirmRemove, reorder, move }),
    [confirmRemove, duplicate, move, remove, reorder, save],
  );
}
