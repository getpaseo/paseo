import type { SessionAuthorization, WorkspaceScopeTarget } from "../authorization/index.js";
import type { AgentManager } from "../agent/agent-manager.js";
import type { AgentStorage } from "../agent/agent-storage.js";
import { isAttachmentFile } from "../attachment-files.js";
import type {
  PersistedWorkspaceRecord,
  ProjectRegistry,
  WorkspaceRegistry,
} from "../workspace-registry.js";
import {
  createSessionScopeResolver,
  type SessionScopeResolver,
  type SessionScopeResolverDeps,
} from "./session-scope-guard.js";

function toScopeTarget(record: PersistedWorkspaceRecord): WorkspaceScopeTarget {
  return {
    id: record.workspaceId,
    projectId: record.projectId,
    cwd: record.cwd,
    createdAt: record.createdAt,
  };
}

/** Answers what an authorization's scope covers, from this daemon's projects, workspaces and agents. */
export function createDaemonScopeResolver(deps: {
  authorization: SessionAuthorization;
  localServerId?: string;
  paseoHome: string;
  projectRegistry: ProjectRegistry;
  workspaceRegistry: WorkspaceRegistry;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  getTerminal: SessionScopeResolverDeps["getTerminal"];
  getScheduleTarget: SessionScopeResolverDeps["getScheduleTarget"];
}): SessionScopeResolver {
  const { authorization, projectRegistry, workspaceRegistry, agentManager, agentStorage } = deps;
  return createSessionScopeResolver({
    authorization,
    localServerId: deps.localServerId,
    isAttachmentFile: (filePath) => isAttachmentFile(deps.paseoHome, filePath),
    listProjects: async () =>
      (await projectRegistry.list()).map((project) => ({
        id: project.projectId,
        path: project.rootPath,
      })),
    listWorkspaces: async () => {
      const granted = authorization.getScope()?.workspaceIds ?? [];
      const [active, named] = await Promise.all([
        workspaceRegistry.listActive(),
        Promise.all(granted.map((id) => workspaceRegistry.get(id))),
      ]);
      return [...active, ...named.filter((record) => record !== null)].map(toScopeTarget);
    },
    peekWorkspaceSync: (workspaceId) => {
      const live = workspaceRegistry.peekSync?.(workspaceId);
      return live ? toScopeTarget(live) : undefined;
    },
    peekWorkspacesAtSync: (directories) =>
      workspaceRegistry.peekNearDirectories(directories)?.map(toScopeTarget),
    getAgentSync: (agentId) => {
      const live = agentManager.getAgent(agentId);
      if (live) return { workspaceId: live.workspaceId, cwd: live.cwd };
      const stored = agentStorage.peekSync?.(agentId);
      return stored ? { workspaceId: stored.workspaceId, cwd: stored.cwd } : undefined;
    },
    getAgent: async (agentId) => {
      const live = agentManager.getAgent(agentId);
      if (live) return { workspaceId: live.workspaceId, cwd: live.cwd };
      const stored = await agentStorage.get(agentId);
      return stored ? { workspaceId: stored.workspaceId, cwd: stored.cwd } : undefined;
    },
    getAgentsByHandle: async (handle) => {
      const matches = (candidate: {
        provider: string;
        persistence?: { sessionId?: string; nativeHandle?: string } | null;
      }) =>
        candidate.provider === handle.provider &&
        (candidate.persistence?.sessionId === handle.sessionId ||
          candidate.persistence?.nativeHandle === handle.sessionId ||
          (handle.nativeHandle !== undefined &&
            candidate.persistence?.nativeHandle === handle.nativeHandle));
      const results: Array<{ workspaceId?: string | null; cwd: string }> = [];
      for (const live of agentManager.listAgents()) {
        if (matches(live)) results.push({ workspaceId: live.workspaceId, cwd: live.cwd });
      }
      // Match the exact storage lookup used by unarchiveAgentByHandle (including native aliases).
      for (const stored of await agentStorage.listByProviderSession(
        handle.provider,
        handle.sessionId,
      )) {
        results.push({ workspaceId: stored.workspaceId, cwd: stored.cwd });
      }
      if (handle.nativeHandle !== undefined && handle.nativeHandle !== handle.sessionId) {
        for (const stored of await agentStorage.listByProviderSession(
          handle.provider,
          handle.nativeHandle,
        )) {
          results.push({ workspaceId: stored.workspaceId, cwd: stored.cwd });
        }
      }
      return results;
    },
    listActiveWorkspaceIdsForProject: async (projectId) => {
      const project = await projectRegistry.get(projectId);
      const resolvedProjectId = project?.projectId ?? projectId;
      return (await workspaceRegistry.listActive())
        .filter((ws) => ws.projectId === resolvedProjectId && !ws.archivedAt)
        .map((ws) => ws.workspaceId);
    },
    getTerminal: deps.getTerminal,
    getScheduleTarget: deps.getScheduleTarget,
  });
}
