import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import { useToast } from "@/contexts/toast-context";
import { confirmDialog } from "@/utils/confirm-dialog";
import { toErrorMessage } from "@/utils/error-messages";
import { generateAgentProfileId } from "../internal/profile-id";
import {
  removeAgentProfileById,
  type AgentProfileListUpdater,
} from "../internal/use-agent-profiles";

function duplicateAgentProfileById(
  current: readonly AgentProfile[],
  id: string,
  formatCopyName: (name: string) => string,
): { next: AgentProfile[]; copyId: string } | null {
  const index = current.findIndex((entry) => entry.id === id);
  if (index < 0) {
    return null;
  }
  const source = current[index];
  const copy: AgentProfile = {
    ...source,
    id: generateAgentProfileId(),
    name: formatCopyName(source.name),
  };
  const next = [...current];
  next.splice(index + 1, 0, copy);
  return { next, copyId: copy.id };
}

/**
 * What the profile list and a profile's page both do to the host's list. A write the host refuses
 * is reported in a toast.
 */
export function useAgentProfileActions(
  mutateProfiles: (updater: AgentProfileListUpdater) => Promise<AgentProfile[] | null>,
) {
  const { t } = useTranslation();
  const toast = useToast();

  /** Resolves to whether the list was written. */
  const write = useCallback(
    async (updater: AgentProfileListUpdater): Promise<boolean> => {
      try {
        const written = await mutateProfiles(updater);
        return written !== null;
      } catch (error) {
        const detail = toErrorMessage(error);
        toast.error(
          detail
            ? `${t("common.errors.unableToSave")}: ${detail}`
            : t("common.errors.unableToSave"),
        );
        return false;
      }
    },
    [mutateProfiles, t, toast],
  );

  /** Copies a profile below itself. Resolves to the copy's id, or null when nothing was written. */
  const duplicate = useCallback(
    async (id: string): Promise<string | null> => {
      const formatCopyName = (name: string) => t("settings.host.agentProfiles.copyName", { name });
      let copyId: string | null = null;
      const saved = await write((current) => {
        const result = duplicateAgentProfileById(current, id, formatCopyName);
        if (!result) {
          return null;
        }
        copyId = result.copyId;
        return result.next;
      });
      return saved ? copyId : null;
    },
    [t, write],
  );

  /** Asks by name, then removes. Resolves to whether the profile was removed. */
  const remove = useCallback(
    async (profile: AgentProfile): Promise<boolean> => {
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
      return write((current) => removeAgentProfileById(current, profile.id));
    },
    [t, write],
  );

  return useMemo(() => ({ write, duplicate, remove }), [duplicate, remove, write]);
}
