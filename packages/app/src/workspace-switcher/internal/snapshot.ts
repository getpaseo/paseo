import { selectPrHintFromStatus } from "@/git/pr-hint";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { buildProjects } from "@/utils/projects";
import { resolveWorkspaceMapKeyByIdentity } from "@/utils/workspace-identity";
import {
  buildWorkspaceSwitcherCandidates,
  isWorkspaceCandidateEligible,
  type SwitcherWorkspaceCandidate,
} from "./candidates";

function readLiveWorkspaceCandidates(): SwitcherWorkspaceCandidate[] {
  const hostRuntime = getHostRuntimeStore();
  const hosts = hostRuntime.getHosts();
  const sessions = useSessionStore.getState().sessions;

  const projectHosts = hosts.map((host) => {
    const session = sessions[host.serverId];
    return {
      serverId: host.serverId,
      serverName: host.label,
      isOnline: hostRuntime.getSnapshot(host.serverId)?.connectionStatus === "online",
      workspaces: Array.from(session?.workspaces.values() ?? []),
      projects: Array.from(session?.projects.values() ?? []),
    };
  });

  const { projects } = buildProjects({ hosts: projectHosts });
  const candidates: SwitcherWorkspaceCandidate[] = [];

  for (const project of projects) {
    for (const host of project.hosts) {
      const sessionWorkspaces = sessions[host.serverId]?.workspaces;
      for (const workspace of host.workspaces) {
        const descriptor: WorkspaceDescriptor | undefined = sessionWorkspaces
          ? (() => {
              const mapKey = resolveWorkspaceMapKeyByIdentity({
                workspaces: sessionWorkspaces,
                workspaceId: workspace.id,
              });
              return mapKey ? sessionWorkspaces.get(mapKey) : undefined;
            })()
          : undefined;
        const prHint = descriptor?.githubRuntime?.pullRequest
          ? selectPrHintFromStatus(descriptor.githubRuntime.pullRequest, descriptor.forge)
          : null;
        const activityAt =
          workspace.statusEnteredAt ??
          descriptor?.lastUserMessageAt ??
          descriptor?.createdAt ??
          null;

        candidates.push({
          serverId: host.serverId,
          workspaceId: workspace.id,
          workspaceKey: `${host.serverId}:${workspace.id}`,
          name: workspace.title ?? workspace.name,
          title: workspace.title ?? workspace.name,
          projectViewKey: project.viewKey,
          projectName: project.projectName,
          projectId: host.projectId,
          repoRoot: host.repoRoot,
          customIconRevision: host.customIconRevision,
          iconRevision: host.iconRevision,
          currentBranch: workspace.currentBranch,
          prHint,
          changeRequestNumber: workspace.changeRequestNumber,
          activityAt,
          background: workspace.background,
          archivingAt: workspace.archivingAt ?? null,
        });
      }
    }
  }

  return candidates;
}

export function isWorkspaceCandidateStillLive(target: ActiveWorkspaceSelection): boolean {
  const workspaces = useSessionStore.getState().sessions[target.serverId]?.workspaces;
  if (!workspaces) return false;
  const mapKey = resolveWorkspaceMapKeyByIdentity({
    workspaces,
    workspaceId: target.workspaceId,
  });
  const descriptor = mapKey ? workspaces.get(mapKey) : undefined;
  if (!descriptor) return false;
  return isWorkspaceCandidateEligible({
    background: descriptor.background ?? false,
    archivingAt: descriptor.archivingAt ?? null,
  });
}

export function readWorkspaceSwitcherCandidates(input: {
  mru: readonly ActiveWorkspaceSelection[];
  currentWorkspace: ActiveWorkspaceSelection | null;
  limit?: number;
}): SwitcherWorkspaceCandidate[] {
  return buildWorkspaceSwitcherCandidates({
    mru: input.mru,
    currentWorkspace: input.currentWorkspace,
    availableWorkspaces: readLiveWorkspaceCandidates(),
    limit: input.limit,
  });
}
