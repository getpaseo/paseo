import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/contexts/toast-context";
import {
  getCurrentProjectRemoveReadiness,
  removeProjectFromHosts,
  type ProjectRemoveTarget,
} from "@/projects/project-remove";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { confirmDialog } from "@/utils/confirm-dialog";

/**
 * Confirms and removes a project from its participating hosts, surfacing readiness or transport
 * failures through toasts and notifying `onRemoved` only when all targets succeed.
 */
export function useRemoveProject(input: {
  displayName: string;
  hosts: readonly ProjectRemoveTarget[];
  onRemoved?: () => void;
}) {
  const { displayName, hosts, onRemoved } = input;
  const { t } = useTranslation();
  const toast = useToast();
  const [isRemoving, setIsRemoving] = useState(false);
  const isRemovingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const removeProject = useCallback(() => {
    if (isRemovingRef.current) {
      return;
    }

    void (async () => {
      const confirmed = await confirmDialog({
        title: t("sidebar.project.confirmations.removeTitle"),
        message: t("sidebar.project.confirmations.removeMessage", { projectName: displayName }),
        confirmLabel: t("sidebar.project.confirmations.removeConfirm"),
        cancelLabel: t("sidebar.project.confirmations.cancel"),
        destructive: true,
      });
      if (!confirmed || !mountedRef.current) {
        return;
      }

      isRemovingRef.current = true;
      setIsRemoving(true);
      const readiness = getCurrentProjectRemoveReadiness({ hosts });
      if (readiness.kind === "needs_host_update") {
        toast.error(t("sidebar.project.toasts.updateHostToRemove"));
        isRemovingRef.current = false;
        setIsRemoving(false);
        return;
      }

      try {
        const outcome = await removeProjectFromHosts({
          targets: readiness.targets,
          getClient: (serverId) => getHostRuntimeStore().getClient(serverId),
        });
        if (outcome.kind === "host_disconnected") {
          toast.error(t("sidebar.project.toasts.hostDisconnected"));
          return;
        }
        if (outcome.kind === "failed") {
          toast.error(t("sidebar.project.toasts.removeFailed"));
          return;
        }
        onRemoved?.();
      } catch (error) {
        toast.error(
          error instanceof Error ? error.message : t("sidebar.project.toasts.removeFailed"),
        );
      } finally {
        isRemovingRef.current = false;
        if (mountedRef.current) {
          setIsRemoving(false);
        }
      }
    })();
  }, [displayName, hosts, onRemoved, t, toast]);

  return { isRemoving, removeProject };
}
