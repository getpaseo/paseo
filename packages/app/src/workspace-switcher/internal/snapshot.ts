import { selectPrHintFromStatus } from "@/git/pr-hint";
import { pluginRegistry } from "@/plugins/registry";
import { parsePluginSurfaceRoute } from "@/plugins/routes";
import {
  resolvePluginScreenTitle,
  resolvePluginSurfaceContribution,
} from "@/plugins/surface-contribution";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { buildProjects, type WorkspaceSummary } from "@/utils/projects";
import { resolveWorkspaceMapKeyByIdentity } from "@/utils/workspace-identity";
import {
  buildWorkspaceSwitcherCandidates,
  isWorkspaceCandidateEligible,
  type SwitcherCandidate,
  type SwitcherScreenCandidate,
  type SwitcherWorkspaceCandidate,
  type SwitcherWorkspaceProject,
} from "./candidates";
import {
  isScreenLocation,
  switcherLocationKey,
  type SwitcherLocation,
  type SwitcherScreenLocation,
} from "./location";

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
    kind: "workspace",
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

/** The screen as its installed plugin contributes it now, or null once the plugin or screen is gone. */
function readScreenCandidate(location: SwitcherScreenLocation): SwitcherScreenCandidate | null {
  const plugin = pluginRegistry
    .getSnapshot()
    .find(
      (installed) => installed.serverId === location.serverId && installed.id === location.pluginId,
    );
  const screen = plugin?.surfaces.find((surface) => surface.id === location.screenId);
  if (!plugin || !screen) return null;
  return {
    kind: "screen",
    key: switcherLocationKey(location),
    serverId: location.serverId,
    pluginId: location.pluginId,
    screenId: location.screenId,
    params: location.params,
    title: resolvePluginScreenTitle(screen, null, location.params, (text) =>
      plugin.i18n.resolve(text, plugin.locale),
    ),
    icon: screen.icon ?? null,
  };
}

/** The plugin screen open at `pathname`, keyed for the switcher, or null on any other route. */
export function readCurrentPluginScreen(pathname: string): SwitcherScreenLocation | null {
  const route = parsePluginSurfaceRoute(pathname);
  if (!route) return null;
  const plugin =
    pluginRegistry
      .getSnapshot()
      .find(
        (installed) => installed.serverId === route.serverId && installed.id === route.pluginId,
      ) ?? null;
  const screen = resolvePluginSurfaceContribution(plugin, route.identity).surface;
  if (!screen) return null;
  return { serverId: route.serverId, pluginId: route.pluginId, screenId: screen.id, params: {} };
}

function readScreenCandidates(locations: readonly SwitcherLocation[]): SwitcherScreenCandidate[] {
  const candidates: SwitcherScreenCandidate[] = [];
  for (const location of locations) {
    if (!isScreenLocation(location)) continue;
    const candidate = readScreenCandidate(location);
    if (candidate) candidates.push(candidate);
  }
  return candidates;
}

function isWorkspaceStillLive(target: SwitcherWorkspaceCandidate): boolean {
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

export function isSwitcherCandidateStillLive(target: SwitcherCandidate): boolean {
  if (target.kind === "screen") return readScreenCandidate(target) !== null;
  return isWorkspaceStillLive(target);
}

export function readWorkspaceSwitcherCandidates(input: {
  mru: readonly SwitcherLocation[];
  current: SwitcherLocation | null;
  limit?: number;
}): SwitcherCandidate[] {
  // MRU first: it holds the params the current screen was opened with.
  const visited = input.current ? [...input.mru, input.current] : input.mru;
  return buildWorkspaceSwitcherCandidates({
    mru: input.mru,
    current: input.current,
    availableWorkspaces: readLiveWorkspaceCandidates(),
    availableScreens: readScreenCandidates(visited),
    limit: input.limit,
  });
}
