import {
  ProjectRemoveBlockedError,
  type DaemonClient,
} from "@getpaseo/client/internal/daemon-client";
import type { ProjectRemoveBlockedWorkspace } from "@getpaseo/protocol/messages";
import { selectHostFeature } from "@/runtime/host-features";
import { useSessionStore } from "@/stores/session-store";

interface ProjectRemoveHost {
  serverId: string;
  projectId: string;
}

export interface ProjectRemoveProject {
  hosts: readonly ProjectRemoveHost[];
}

export interface ProjectRemoveTarget {
  serverId: string;
  projectId: string;
  force?: boolean;
}

export interface ProjectRemoveBlockedHost {
  serverId: string;
  projectId: string;
  blocked: ProjectRemoveBlockedWorkspace[];
}

export type ProjectRemoveReadiness =
  | { kind: "ready"; targets: ProjectRemoveTarget[] }
  | { kind: "needs_host_update"; serverIds: string[] };

export type ProjectRemoveOutcome =
  | { kind: "removed"; serverIds: string[] }
  | { kind: "blocked"; blockedHosts: ProjectRemoveBlockedHost[]; removedServerIds: string[] }
  | { kind: "host_disconnected"; serverIds: string[] }
  | { kind: "failed"; serverIds: string[]; error?: string };

type ProjectRemoveClient = Pick<DaemonClient, "removeProject">;

export function getProjectRemoveReadiness(input: {
  project: ProjectRemoveProject;
  supportsProjectRemove: (serverId: string) => boolean;
}): ProjectRemoveReadiness {
  const unsupportedServerIds: string[] = [];
  const targets: ProjectRemoveTarget[] = [];

  for (const host of input.project.hosts) {
    if (!input.supportsProjectRemove(host.serverId)) {
      unsupportedServerIds.push(host.serverId);
      continue;
    }
    targets.push({
      serverId: host.serverId,
      projectId: host.projectId,
    });
  }

  if (unsupportedServerIds.length > 0) {
    return { kind: "needs_host_update", serverIds: unsupportedServerIds };
  }

  return { kind: "ready", targets };
}

export function getCurrentProjectRemoveReadiness(
  project: ProjectRemoveProject,
): ProjectRemoveReadiness {
  const sessionState = useSessionStore.getState();
  return getProjectRemoveReadiness({
    project,
    supportsProjectRemove: (serverId) => selectHostFeature(sessionState, serverId, "projectRemove"),
  });
}

export async function removeProjectFromHosts(input: {
  targets: readonly ProjectRemoveTarget[];
  getClient: (serverId: string) => ProjectRemoveClient | null;
}): Promise<ProjectRemoveOutcome> {
  const clients: Array<{
    serverId: string;
    projectId: string;
    force?: boolean;
    client: ProjectRemoveClient;
  }> = [];
  const disconnectedServerIds: string[] = [];

  for (const target of input.targets) {
    const client = input.getClient(target.serverId);
    if (!client) {
      disconnectedServerIds.push(target.serverId);
      continue;
    }
    clients.push({
      serverId: target.serverId,
      projectId: target.projectId,
      ...(target.force !== undefined ? { force: target.force } : {}),
      client,
    });
  }

  if (disconnectedServerIds.length > 0) {
    return { kind: "host_disconnected", serverIds: disconnectedServerIds };
  }

  const results = await Promise.allSettled(
    clients.map(async ({ client, projectId, force }) => {
      if (force !== undefined) {
        await client.removeProject(projectId, { force });
      } else {
        await client.removeProject(projectId);
      }
    }),
  );
  const removedServerIds: string[] = [];
  const blockedHosts: ProjectRemoveBlockedHost[] = [];
  const failedServerIds: string[] = [];
  let firstErrorMessage: string | undefined;
  for (const [index, result] of results.entries()) {
    const entry = clients[index];
    if (!entry) continue;
    if (result.status === "fulfilled") {
      removedServerIds.push(entry.serverId);
    } else if (result.reason instanceof ProjectRemoveBlockedError) {
      blockedHosts.push({
        serverId: entry.serverId,
        projectId: entry.projectId,
        blocked: result.reason.blocked,
      });
    } else {
      failedServerIds.push(entry.serverId);
      if (
        firstErrorMessage === undefined &&
        result.reason instanceof Error &&
        result.reason.message.trim().length > 0
      ) {
        firstErrorMessage = result.reason.message;
      }
    }
  }

  if (failedServerIds.length > 0) {
    return {
      kind: "failed",
      serverIds: failedServerIds,
      ...(firstErrorMessage ? { error: firstErrorMessage } : {}),
    };
  }

  if (blockedHosts.length > 0) {
    return { kind: "blocked", blockedHosts, removedServerIds };
  }

  return { kind: "removed", serverIds: removedServerIds };
}
