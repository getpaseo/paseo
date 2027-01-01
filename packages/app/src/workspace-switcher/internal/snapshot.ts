import { selectPrHintFromStatus } from "@/git/pr-hint";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import {
  useSessionStore,
  type ProjectDescriptor,
  type WorkspaceDescriptor,
} from "@/stores/session-store";
import { buildProjects, type WorkspaceSummary } from "@/utils/projects";
import {
  createWorkspaceMapKeyResolver,
  resolveWorkspaceMapKeyByIdentity,
} from "@/utils/workspace-identity";
import {
  indexWorkspaceSwitcherCandidates,
  isWorkspaceCandidateEligible,
  selectWorkspaceSwitcherCandidates,
  type SwitcherWorkspaceCandidate,
  type SwitcherWorkspaceProject,
} from "./candidates";

interface SwitcherHostSnapshot {
  serverId: string;
  serverName: string;
  isOnline: boolean;
  workspaces: ReadonlyMap<string, WorkspaceDescriptor> | undefined;
  projects: ReadonlyMap<string, ProjectDescriptor> | undefined;
}

let cachedSnapshot:
  | {
      hosts: SwitcherHostSnapshot[];
      eligible: ReadonlyMap<string, SwitcherWorkspaceCandidate>;
    }
  | undefined;

function toCandidate(input: {
  serverId: string;
  workspace: WorkspaceSummary;
  project: SwitcherWorkspaceProject | null;
  descriptor: WorkspaceDescriptor | undefined;
}): SwitcherWorkspaceCandidate {
  const { serverId, workspace, descriptor } = input;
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

function readLiveWorkspaceIndex(): ReadonlyMap<string, SwitcherWorkspaceCandidate> {
  const hostRuntime = getHostRuntimeStore();
  const hosts = hostRuntime.getHosts();
  const sessions = useSessionStore.getState().sessions;

  const snapshots: SwitcherHostSnapshot[] = hosts.map((host) => {
    const session = sessions[host.serverId];
    return {
      serverId: host.serverId,
      serverName: host.label,
      isOnline: hostRuntime.getSnapshot(host.serverId)?.connectionStatus === "online",
      workspaces: session?.workspaces,
      projects: session?.projects,
    };
  });

  const previous = cachedSnapshot;
  if (
    previous?.hosts.length === snapshots.length &&
    snapshots.every((host, index) => {
      const saved = previous.hosts[index]!;
      return (
        host.serverId === saved.serverId &&
        host.serverName === saved.serverName &&
        host.isOnline === saved.isOnline &&
        host.workspaces === saved.workspaces &&
        host.projects === saved.projects
      );
    })
  ) {
    return previous.eligible;
  }

  const eligible = indexWorkspaceSwitcherCandidates(readLiveWorkspaceCandidates(snapshots));
  cachedSnapshot = { hosts: snapshots, eligible };
  return eligible;
}

function* readLiveWorkspaceCandidates(
  snapshots: SwitcherHostSnapshot[],
): Iterable<SwitcherWorkspaceCandidate> {
  const projectHosts = snapshots.map((host) => ({
    ...host,
    workspaces: Array.from(host.workspaces?.values() ?? []),
    projects: Array.from(host.projects?.values() ?? []),
  }));
  const { projects, unownedWorkspaces } = buildProjects({ hosts: projectHosts });

  const workspacesByHost = new Map<string, ReadonlyMap<string, WorkspaceDescriptor> | undefined>();
  for (const snapshot of snapshots) {
    workspacesByHost.set(snapshot.serverId, snapshot.workspaces);
  }
  const resolvers = new Map<string, ReturnType<typeof createWorkspaceMapKeyResolver>>();
  const readDescriptor = (serverId: string, workspaceId: string) => {
    const sessionWorkspaces = workspacesByHost.get(serverId);
    if (!sessionWorkspaces) return undefined;
    let resolve = resolvers.get(serverId);
    if (!resolve) {
      resolve = createWorkspaceMapKeyResolver(sessionWorkspaces);
      resolvers.set(serverId, resolve);
    }
    const mapKey = resolve(workspaceId);
    return mapKey ? sessionWorkspaces.get(mapKey) : undefined;
  };

  for (const project of projects) {
    for (const host of project.hosts) {
      for (const workspace of host.workspaces) {
        yield toCandidate({
          serverId: host.serverId,
          workspace,
          descriptor: readDescriptor(host.serverId, workspace.id),
          project: {
            viewKey: project.viewKey,
            name: project.projectName,
            id: host.projectId,
            repoRoot: host.repoRoot,
            customIconRevision: host.customIconRevision,
            iconRevision: host.iconRevision,
          },
        });
      }
    }
  }
  for (const { serverId, workspace } of unownedWorkspaces) {
    yield toCandidate({
      serverId,
      workspace,
      descriptor: readDescriptor(serverId, workspace.id),
      project: null,
    });
  }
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
  return selectWorkspaceSwitcherCandidates(input, readLiveWorkspaceIndex());
}
