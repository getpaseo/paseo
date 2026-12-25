import { selectPrHintFromStatus } from "@/git/pr-hint";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { buildProjects, type WorkspaceSummary } from "@/utils/projects";
import { resolveWorkspaceMapKeyByIdentity } from "@/utils/workspace-identity";
import {
  buildWorkspaceSwitcherCandidates,
  isWorkspaceCandidateEligible,
  type SwitcherWorkspaceCandidate,
  type SwitcherWorkspaceProject,
} from "./candidates";

function toCandidate(input: {
  serverId: string;
  workspace: WorkspaceSummary;
  project: SwitcherWorkspaceProject | null;
}): SwitcherWorkspaceCandidate {
  const { serverId, workspace } = input;
  const descriptor = readWorkspaceDescriptor(serverId, workspace.id);
  const prHint = descriptor?.githubRuntime?.pullRequest
    ? selectPrHintFromStatus(descriptor.githubRuntime.pullRequest, descriptor.forge)
    : null;
  return {
    serverId,
    workspaceId: workspace.id,
    workspaceKey: `${serverId}:${workspace.id}`,
    name: workspace.title ?? workspace.name,
    title: workspace.title ?? workspace.name,
    project: input.project,
    currentBranch: workspace.currentBranch,
    prHint,
    changeRequestNumber: workspace.changeRequestNumber,
    activityAt:
      workspace.statusEnteredAt ?? descriptor?.lastUserMessageAt ?? descriptor?.createdAt ?? null,
    background: workspace.background,
    archivingAt: workspace.archivingAt ?? null,
  };
}

function readWorkspaceDescriptor(
  serverId: string,
  workspaceId: string,
): WorkspaceDescriptor | undefined {
  const workspaces = useSessionStore.getState().sessions[serverId]?.workspaces;
  if (!workspaces) return undefined;
  const mapKey = resolveWorkspaceMapKeyByIdentity({ workspaces, workspaceId });
  return mapKey ? workspaces.get(mapKey) : undefined;
}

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

  const { projects, unownedWorkspaces } = buildProjects({ hosts: projectHosts });
  const candidates: SwitcherWorkspaceCandidate[] = [];

  for (const project of projects) {
    for (const host of project.hosts) {
      for (const workspace of host.workspaces) {
        candidates.push(
          toCandidate({
            serverId: host.serverId,
            workspace,
            project: {
              viewKey: project.viewKey,
              name: project.projectName,
              id: host.projectId,
              repoRoot: host.repoRoot,
              customIconRevision: host.customIconRevision,
              iconRevision: host.iconRevision,
            },
          }),
        );
      }
    }
  }
  for (const { serverId, workspace } of unownedWorkspaces) {
    candidates.push(toCandidate({ serverId, workspace, project: null }));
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
