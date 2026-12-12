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

export type RemoveProjectOutcome = "removed" | "canceled" | "failed" | "busy";

/**
 * Confirms and removes a project from its participating hosts, surfacing readiness or transport
 * failures through toasts and notifying `onRemoved` only while the same target stays mounted.
 */
export function useRemoveProject(input: {
  displayName: string;
  hosts: readonly ProjectRemoveTarget[];
  targetKey?: string;
  onRemoved?: () => void;
}) {
  const { displayName, hosts, targetKey, onRemoved } = input;
  const { t } = useTranslation();
  const toast = useToast();
  const [isRemoving, setIsRemoving] = useState(false);
  const isRemovingRef = useRef(false);
  const mountedRef = useRef(true);
  const activeTargetKeyRef = useRef(targetKey);

  useEffect(() => {
    activeTargetKeyRef.current = targetKey;
  }, [targetKey]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const removeProject = useCallback((): Promise<RemoveProjectOutcome> => {
    if (isRemovingRef.current) {
      return Promise.resolve("busy");
    }

    const startedKey = activeTargetKeyRef.current;

    return (async (): Promise<RemoveProjectOutcome> => {
      const confirmed = await confirmDialog({
        title: t("sidebar.project.confirmations.removeTitle"),
        message: t("sidebar.project.confirmations.removeMessage", { projectName: displayName }),
        confirmLabel: t("sidebar.project.confirmations.removeConfirm"),
        cancelLabel: t("sidebar.project.confirmations.cancel"),
        destructive: true,
      });
      if (!confirmed || !mountedRef.current || activeTargetKeyRef.current !== startedKey) {
        return "canceled";
      }

      isRemovingRef.current = true;
      setIsRemoving(true);
      const readiness = getCurrentProjectRemoveReadiness({ hosts });
      if (readiness.kind === "needs_host_update") {
        if (mountedRef.current) {
          toast.error(t("sidebar.project.toasts.updateHostToRemove"));
        }
        isRemovingRef.current = false;
        if (mountedRef.current) {
          setIsRemoving(false);
        }
        return "failed";
      }

      try {
        const outcome = await removeProjectFromHosts({
          targets: readiness.targets,
          getClient: (serverId) => getHostRuntimeStore().getClient(serverId),
        });
        if (outcome.kind === "host_disconnected") {
          if (mountedRef.current) {
            toast.error(t("sidebar.project.toasts.hostDisconnected"));
          }
          return "failed";
        }
        if (outcome.kind === "failed") {
          if (mountedRef.current) {
            toast.error(t("sidebar.project.toasts.removeFailed"));
          }
          return "failed";
        }
        if (mountedRef.current && activeTargetKeyRef.current === startedKey) {
          onRemoved?.();
        }
        return "removed";
      } catch (error) {
        if (mountedRef.current) {
          toast.error(
            error instanceof Error ? error.message : t("sidebar.project.toasts.removeFailed"),
          );
        }
        return "failed";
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
