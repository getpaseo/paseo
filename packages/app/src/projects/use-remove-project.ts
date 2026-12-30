import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useToast } from "@/contexts/toast-context";
import {
  getCurrentProjectRemoveReadiness,
  removeProjectFromHosts,
  type ProjectRemoveBlockedHost,
  type ProjectRemoveTarget,
} from "@/projects/project-remove";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { confirmDialog } from "@/utils/confirm-dialog";
import { normalizeWorkspaceOpaqueId } from "@/utils/workspace-identity";
import {
  getCurrentProjectRemoveImpact,
  type ProjectRemoveImpact,
} from "@/workspace/archive-impact";
import {
  describeWorkspaceArchiveWarning,
  inspectWorkspaceArchiveWarnings,
  supportsWorkspaceArchiveWarnings,
  type WarnedWorkspace,
} from "@/workspace/archive-warnings";

export type RemoveProjectOutcome = "removed" | "canceled" | "failed" | "busy";

function formatProjectArchiveWarnings(t: TFunction, warnings: readonly WarnedWorkspace[]): string {
  return warnings
    .filter((workspace) => workspace.reasons.length > 0)
    .map((workspace) =>
      t("workspace.git.actions.archiveWarning.bulkWorkspaceReason", {
        workspaceName: workspace.workspaceName,
        reason: workspace.reasons.join(", "),
      }),
    )
    .join("\n");
}

export function formatProjectRemoveConfirmationMessage(
  t: TFunction,
  input: {
    projectName: string;
    impact: ProjectRemoveImpact;
    supportsArchiveWarnings?: boolean;
    warnings?: readonly WarnedWorkspace[];
  },
): string {
  const { projectName, impact, supportsArchiveWarnings = false, warnings = [] } = input;
  const formattedWarnings = formatProjectArchiveWarnings(t, warnings);

  if (supportsArchiveWarnings) {
    if (impact.workspaceCount === 0 && impact.activeAgentCount === 0) {
      if (formattedWarnings.length > 0) {
        return t("sidebar.project.confirmations.removeMessageWithWarnings", {
          projectName,
          warnings: formattedWarnings,
        });
      }
      return t("sidebar.project.confirmations.removeMessage", { projectName });
    }

    const workspaces = t("sidebar.project.confirmations.workspaceCount", {
      count: impact.workspaceCount,
    });
    const baseMessage =
      impact.activeAgentCount === 0
        ? t("sidebar.project.confirmations.removeMessageDisposingWorktrees", {
            projectName,
            workspaces,
          })
        : t("sidebar.project.confirmations.removeMessageDisposingWorktreesWithAgents", {
            projectName,
            workspaces,
            agents: t("sidebar.project.confirmations.agentCount", {
              count: impact.activeAgentCount,
            }),
          });
    return formattedWarnings.length > 0 ? `${baseMessage}\n\n${formattedWarnings}` : baseMessage;
  }

  // COMPAT(workspaceArchiveWarnings): added in v0.22.0, remove after 2027-06-15 once daemon floor >= v0.22.0.
  // Older hosts do not check archive warnings or dispose worktrees on project removal.
  if (impact.workspaceCount === 0 && impact.activeAgentCount === 0) {
    return t("sidebar.project.confirmations.removeMessage", { projectName });
  }

  const workspaces = t("sidebar.project.confirmations.workspaceCount", {
    count: impact.workspaceCount,
  });

  if (impact.activeAgentCount === 0) {
    return t("sidebar.project.confirmations.removeMessageWithWorkspaces", {
      projectName,
      workspaces,
    });
  }

  const agents = t("sidebar.project.confirmations.agentCount", {
    count: impact.activeAgentCount,
  });

  if (impact.runningAgentCount === 0) {
    return t("sidebar.project.confirmations.removeMessageWithAgents", {
      projectName,
      workspaces,
      agents,
    });
  }

  const runningAgents = t("sidebar.project.confirmations.runningAgentCount", {
    count: impact.runningAgentCount,
  });

  return t("sidebar.project.confirmations.removeMessageWithRunningAgents", {
    projectName,
    workspaces,
    runningAgents,
    agents,
  });
}

function collectProjectActiveWorkspaces(
  serverId: string,
  projectId: string,
): Array<{ workspaceId: string; workspaceName: string }> {
  const session = useSessionStore.getState().sessions[serverId];
  if (!session) return [];
  const workspaces: Array<{ workspaceId: string; workspaceName: string }> = [];
  for (const workspace of session.workspaces.values()) {
    if (workspace.archivingAt != null || workspace.projectId !== projectId) continue;
    const workspaceId = normalizeWorkspaceOpaqueId(workspace.id);
    if (workspaceId) {
      workspaces.push({ workspaceId, workspaceName: workspace.name });
    }
  }
  return workspaces;
}

function mapBlockedHostsToWarnedWorkspaces(
  blockedHosts: readonly ProjectRemoveBlockedHost[],
): WarnedWorkspace[] {
  const sessions = useSessionStore.getState().sessions;
  const warned: WarnedWorkspace[] = [];
  for (const host of blockedHosts) {
    const session = sessions[host.serverId];
    for (const entry of host.blocked) {
      const reasons = entry.warnings.map(describeWorkspaceArchiveWarning);
      if (reasons.length === 0) continue;
      const workspaceName = session?.workspaces.get(entry.workspaceId)?.name ?? entry.workspaceId;
      warned.push({ workspaceName, reasons });
    }
  }
  return warned;
}

type ProjectInspectResult =
  | {
      kind: "ready";
      targets: ProjectRemoveTarget[];
      warnings: WarnedWorkspace[];
      anySupportsArchiveWarnings: boolean;
    }
  | { kind: "host_disconnected" };

async function inspectProjectHostsForRemoval(
  hosts: readonly ProjectRemoveTarget[],
): Promise<ProjectInspectResult> {
  const anySupportsArchiveWarnings = hosts.some((host) =>
    supportsWorkspaceArchiveWarnings(host.serverId),
  );
  if (!anySupportsArchiveWarnings) {
    return {
      kind: "ready",
      targets: [...hosts],
      warnings: [],
      anySupportsArchiveWarnings: false,
    };
  }

  const runtimeStore = getHostRuntimeStore();
  const perHost = await Promise.all(
    hosts.map(async (host) => {
      if (!supportsWorkspaceArchiveWarnings(host.serverId)) {
        return {
          disconnected: false as const,
          target: {
            serverId: host.serverId,
            projectId: host.projectId,
          } satisfies ProjectRemoveTarget,
          warnings: [] as WarnedWorkspace[],
        };
      }

      const activeWorkspaces = collectProjectActiveWorkspaces(host.serverId, host.projectId);
      if (activeWorkspaces.length === 0) {
        return {
          disconnected: false as const,
          target: {
            serverId: host.serverId,
            projectId: host.projectId,
            force: false,
          } satisfies ProjectRemoveTarget,
          warnings: [] as WarnedWorkspace[],
        };
      }

      const client = runtimeStore.getClient(host.serverId);
      if (!client) {
        return { disconnected: true as const };
      }

      const warningsByWorkspaceId = await inspectWorkspaceArchiveWarnings(
        client,
        activeWorkspaces.map((workspace) => workspace.workspaceId),
      );
      const warnings: WarnedWorkspace[] = [];
      for (const workspace of activeWorkspaces) {
        const workspaceWarnings = warningsByWorkspaceId.get(workspace.workspaceId) ?? [];
        if (workspaceWarnings.length > 0) {
          warnings.push({
            workspaceName: workspace.workspaceName,
            reasons: workspaceWarnings.map(describeWorkspaceArchiveWarning),
          });
        }
      }
      return {
        disconnected: false as const,
        target: {
          serverId: host.serverId,
          projectId: host.projectId,
          force: warnings.length > 0,
        } satisfies ProjectRemoveTarget,
        warnings,
      };
    }),
  );

  if (perHost.some((entry) => entry.disconnected)) {
    return { kind: "host_disconnected" };
  }

  const readyEntries = perHost.filter((entry) => !entry.disconnected);
  return {
    kind: "ready",
    targets: readyEntries.map((entry) => entry.target),
    warnings: readyEntries.flatMap((entry) => entry.warnings),
    anySupportsArchiveWarnings: true,
  };
}

/**
 * Confirms and removes a project from its participating hosts, surfacing readiness or transport
 * failures through toasts and notifying `onRemoved` only while the same target stays mounted.
 */
function mergeTargetForcePolicies(
  readinessTargets: readonly ProjectRemoveTarget[],
  inspectedTargets: readonly ProjectRemoveTarget[],
): ProjectRemoveTarget[] {
  const forceByTargetKey = new Map(
    inspectedTargets.map((target) => [`${target.serverId}:${target.projectId}`, target.force]),
  );
  const targets: ProjectRemoveTarget[] = [];
  for (const target of readinessTargets) {
    const force = forceByTargetKey.get(`${target.serverId}:${target.projectId}`);
    targets.push(
      force === undefined
        ? target
        : { serverId: target.serverId, projectId: target.projectId, force },
    );
  }
  return targets;
}

function confirmProjectRemoval(
  t: TFunction,
  input: {
    projectName: string;
    targets: readonly ProjectRemoveTarget[];
    supportsArchiveWarnings: boolean;
    warnings: readonly WarnedWorkspace[];
  },
): Promise<boolean> {
  return confirmDialog({
    title: t("sidebar.project.confirmations.removeTitle"),
    message: formatProjectRemoveConfirmationMessage(t, {
      projectName: input.projectName,
      impact: getCurrentProjectRemoveImpact(input.targets),
      supportsArchiveWarnings: input.supportsArchiveWarnings,
      warnings: input.warnings,
    }),
    confirmLabel: t("sidebar.project.confirmations.removeConfirm"),
    cancelLabel: t("sidebar.project.confirmations.cancel"),
    destructive: true,
  });
}

async function runProjectRemovalFlow(input: {
  displayName: string;
  hosts: readonly ProjectRemoveTarget[];
  t: TFunction;
  isActive: () => boolean;
  setRemoving: (removing: boolean) => void;
  showError: (message: string) => void;
  onRemoved?: () => void;
}): Promise<RemoveProjectOutcome> {
  const { displayName, hosts, t, isActive, setRemoving, showError, onRemoved } = input;
  if (hosts.some((host) => supportsWorkspaceArchiveWarnings(host.serverId))) {
    setRemoving(true);
  }

  const inspected = await inspectProjectHostsForRemoval(hosts);
  setRemoving(false);
  if (!isActive()) return "canceled";
  if (inspected.kind === "host_disconnected") {
    showError(t("sidebar.project.toasts.hostDisconnected"));
    return "failed";
  }

  const confirmed = await confirmProjectRemoval(t, {
    projectName: displayName,
    targets: hosts,
    supportsArchiveWarnings: inspected.anySupportsArchiveWarnings,
    warnings: inspected.warnings,
  });
  if (!confirmed || !isActive()) return "canceled";

  setRemoving(true);
  const readiness = getCurrentProjectRemoveReadiness({ hosts });
  if (readiness.kind === "needs_host_update") {
    showError(t("sidebar.project.toasts.updateHostToRemove"));
    return "failed";
  }

  const getClient = (serverId: string) => getHostRuntimeStore().getClient(serverId);
  let outcome = await removeProjectFromHosts({
    targets: mergeTargetForcePolicies(readiness.targets, inspected.targets),
    getClient,
  });

  if (outcome.kind === "blocked") {
    setRemoving(false);
    if (!isActive()) return "canceled";

    const retryTargets: ProjectRemoveTarget[] = outcome.blockedHosts.map(
      ({ serverId, projectId }) => ({ serverId, projectId, force: true }),
    );
    const retryConfirmed = await confirmProjectRemoval(t, {
      projectName: displayName,
      targets: retryTargets,
      supportsArchiveWarnings: true,
      warnings: mapBlockedHostsToWarnedWorkspaces(outcome.blockedHosts),
    });
    if (!retryConfirmed || !isActive()) return "canceled";

    setRemoving(true);
    outcome = await removeProjectFromHosts({ targets: retryTargets, getClient });
  }

  if (outcome.kind === "host_disconnected") {
    showError(t("sidebar.project.toasts.hostDisconnected"));
    return "failed";
  }
  if (outcome.kind === "failed") {
    showError(outcome.error ?? t("sidebar.project.toasts.removeFailed"));
    return "failed";
  }
  if (outcome.kind === "blocked") {
    showError(t("sidebar.project.toasts.removeFailed"));
    return "failed";
  }
  if (isActive()) {
    onRemoved?.();
  }
  return "removed";
}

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
  const [isRemovalInProgress, setIsRemovalInProgress] = useState(false);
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
    isRemovingRef.current = true;
    setIsRemovalInProgress(true);
    const isActive = () => mountedRef.current && activeTargetKeyRef.current === startedKey;
    const setRemoving = (removing: boolean) => {
      if (mountedRef.current) setIsRemoving(removing);
    };
    const showError = (message: string) => {
      if (mountedRef.current) toast.error(message);
    };

    return (async (): Promise<RemoveProjectOutcome> => {
      try {
        return await runProjectRemovalFlow({
          displayName,
          hosts,
          t,
          isActive,
          setRemoving,
          showError,
          onRemoved,
        });
      } catch (error) {
        showError(
          error instanceof Error ? error.message : t("sidebar.project.toasts.removeFailed"),
        );
        return "failed";
      } finally {
        isRemovingRef.current = false;
        setRemoving(false);
        if (mountedRef.current) setIsRemovalInProgress(false);
      }
    })();
  }, [displayName, hosts, onRemoved, t, toast]);

  return {
    /** The hosts are being checked or are removing the project; false while asking to confirm. */
    isRemoving,
    /** From the press until the outcome, the confirmation included. */
    isRemovalInProgress,
    removeProject,
  };
}
