import { selectPrHintFromStatus } from "@/git/pr-hint";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import {
  useSessionStore,
  type ProjectDescriptor,
  type WorkspaceDescriptor,
} from "@/stores/session-store";
import { buildProjects } from "@/utils/projects";
import {
  createWorkspaceMapKeyResolver,
  resolveWorkspaceMapKeyByIdentity,
} from "@/utils/workspace-identity";
import {
  indexWorkspaceSwitcherCandidates,
  selectWorkspaceSwitcherCandidates,
  isWorkspaceCandidateEligible,
  type SwitcherWorkspaceCandidate,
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

function readLiveWorkspaceIndex(): ReadonlyMap<string, SwitcherWorkspaceCandidate> {
  const hostRuntime = getHostRuntimeStore();
  const hosts = hostRuntime.getHosts();
  const sessions = useSessionStore.getState().sessions;

  const snapshots = hosts.map((host) => {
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
  )
    return previous.eligible;

  const eligible = indexWorkspaceSwitcherCandidates(
    readLiveWorkspaceCandidates(snapshots, sessions),
  );
  cachedSnapshot = { hosts: snapshots, eligible };
  return eligible;
}

function* readLiveWorkspaceCandidates(
  snapshots: SwitcherHostSnapshot[],
  sessions: ReturnType<typeof useSessionStore.getState>["sessions"],
): Iterable<SwitcherWorkspaceCandidate> {
  const projectHosts = snapshots.map((host) => ({
    ...host,
    workspaces: Array.from(host.workspaces?.values() ?? []),
    projects: Array.from(host.projects?.values() ?? []),
  }));
  const { projects } = buildProjects({ hosts: projectHosts });

  const resolvers = new Map<string, ReturnType<typeof createWorkspaceMapKeyResolver>>();
  for (const project of projects) {
    for (const host of project.hosts) {
      const sessionWorkspaces = sessions[host.serverId]?.workspaces;
      if (!sessionWorkspaces) continue;
      let resolve = resolvers.get(host.serverId);
      if (!resolve) {
        resolve = createWorkspaceMapKeyResolver(sessionWorkspaces);
        resolvers.set(host.serverId, resolve);
      }
      for (const workspace of host.workspaces) {
        const mapKey = resolve(workspace.id);
        const descriptor = mapKey ? sessionWorkspaces.get(mapKey) : undefined;
        const prHint = descriptor?.githubRuntime?.pullRequest
          ? selectPrHintFromStatus(descriptor.githubRuntime.pullRequest, descriptor.forge)
          : null;
        const activityAt =
          workspace.statusEnteredAt ??
          descriptor?.lastUserMessageAt ??
          descriptor?.createdAt ??
          null;

        yield {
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
        };
      }
    }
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
