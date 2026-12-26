import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import { useToast } from "@/contexts/toast-context";
import { confirmDialog } from "@/utils/confirm-dialog";
import { toErrorMessage } from "@/utils/error-messages";
import { generateAgentProfileId } from "./profile-id";
import type { AgentProfileValue, AgentProfileWriteKind } from "./profile-form-model";
import {
  duplicateAgentProfile,
  removeAgentProfileById,
  replaceAgentProfile,
} from "./profile-write-queue";
import { useAgentProfiles } from "./use-agent-profiles";

/**
 * Runs one write of the profile list and reports its failure where the user is looking. Resolves
 * to whether it was written.
 */
export type AgentProfileWriteRunner = (
  kind: AgentProfileWriteKind,
  write: () => Promise<void>,
) => Promise<boolean>;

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
 * The writes of single profiles, shared by every editor and the profile list. Each one rejects
 * with a message for the user when the host does not end up holding it.
 */
export function useAgentProfileActions(serverId: string | null) {
  const { t } = useTranslation();
  const { mutateProfiles } = useAgentProfiles(serverId);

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

  /** Removes without asking, for undoing a profile that was just added. */
  const remove = useCallback(
    async (profileId: string): Promise<void> => {
      await mutateProfiles((current) => removeAgentProfileById(current, profileId));
    },
    [mutateProfiles],
  );

  /** Asks by name, then removes under `run`. Resolves to whether the profile is gone. */
  const confirmRemove = useCallback(
    async (profile: AgentProfile, run: AgentProfileWriteRunner): Promise<boolean> => {
      const confirmed = await confirmDialog({
        title: t("settings.host.agentProfiles.removeConfirmTitle"),
        message: t("settings.host.agentProfiles.removeConfirmMessage", { name: profile.name }),
        confirmLabel: t("settings.host.agentProfiles.remove"),
        cancelLabel: t("common.actions.cancel"),
        destructive: true,
      });
      if (!confirmed) {
        return false;
      }
      return run("remove", () => remove(profile.id));
    },
    [remove, t],
  );

  return useMemo(
    () => ({ save, duplicate, remove, confirmRemove }),
    [confirmRemove, duplicate, remove, save],
  );
}
