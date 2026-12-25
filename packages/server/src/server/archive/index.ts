import {
  ARCHIVE_HEAD_LIMIT,
  ArchivedAgentHead,
  ArchivedWorkspaceHead,
} from "@getpaseo/protocol/sync/resources";
import type {
  ArchivedAgentHeadItem,
  ArchivedWorkspaceHeadItem,
  ArchiveHeadMeta,
} from "../messages.js";
import type { AgentStorage } from "../agent/agent-storage.js";
import type { ProjectRegistry, WorkspaceRegistry } from "../workspace-registry.js";
import { createMemoryCollectionBackend, type MemoryCollectionBackend } from "../sync/index.js";
import { createAgentHeadReader, workspacesWhoseAgentHeadChanged } from "./internal/agent-head.js";
import {
  agentChangeChangesHead,
  createWorkspaceHeadReader,
  projectMutationChangesHead,
  workspaceMutationChangesHead,
} from "./internal/workspace-head.js";

// The host's recent archives as two synced collections, so a client holds them before it lists
// or searches the archive. Changes come from the workspace and project registries and from
// agent storage; each is filtered to what can change a head row before it re-reads anything.

export { ARCHIVE_HEAD_LIMIT };
/** Titled agents a workspace head row carries, so a client matches a query as the host does. */
export const ARCHIVE_HEAD_AGENTS_PER_WORKSPACE = 50;

export interface ArchiveHeadsDependencies {
  workspaceRegistry: Pick<WorkspaceRegistry, "get" | "listArchived" | "subscribeToMutations">;
  projectRegistry: Pick<ProjectRegistry, "list" | "subscribeToMutations">;
  agentStorage: Pick<AgentStorage, "listByWorkspaces" | "listHeadsByWorkspaces" | "onRecordChange">;
  onError?(error: unknown, resource: string): void;
}

export type ArchivedWorkspaceHeadBackend = MemoryCollectionBackend<
  Record<string, never>,
  ArchivedWorkspaceHeadItem,
  ArchiveHeadMeta
>;

export type ArchivedAgentHeadBackend = MemoryCollectionBackend<
  { workspaceId: string },
  ArchivedAgentHeadItem,
  ArchiveHeadMeta
>;

export interface ArchiveHeads {
  /** Every archived workspace. For a client that advertises `projectless_workspaces`. */
  workspaces: ArchivedWorkspaceHeadBackend;
  /** The same head without projectless workspaces, cut at the limit among the rest. */
  workspacesWithProject: ArchivedWorkspaceHeadBackend;
  agents: ArchivedAgentHeadBackend;
  close(): void;
}

const WHOLE_HEAD: Record<string, never> = {};

export function createArchiveHeads(dependencies: ArchiveHeadsDependencies): ArchiveHeads {
  const { workspaceRegistry, projectRegistry, agentStorage, onError } = dependencies;
  function createWorkspacesBackend(includeProjectless: boolean): ArchivedWorkspaceHeadBackend {
    const workspaceHead = createWorkspaceHeadReader({
      source: { workspaceRegistry, projectRegistry, agentStorage },
      limit: ARCHIVE_HEAD_LIMIT,
      agentsPerWorkspace: ARCHIVE_HEAD_AGENTS_PER_WORKSPACE,
      includeProjectless,
    });
    return createMemoryCollectionBackend({
      resource: ArchivedWorkspaceHead,
      read: workspaceHead.read,
      onChange(notify) {
        const stops = [
          workspaceRegistry.subscribeToMutations?.((mutation) => {
            if (workspaceMutationChangesHead(workspaceHead, mutation)) notify(WHOLE_HEAD);
          }),
          projectRegistry.subscribeToMutations?.((mutation) => {
            if (projectMutationChangesHead(mutation)) notify(WHOLE_HEAD);
          }),
          agentStorage.onRecordChange((change) => {
            if (agentChangeChangesHead(workspaceHead, change)) notify(WHOLE_HEAD);
          }),
        ];
        return () => {
          for (const stop of stops) stop?.();
        };
      },
      onError: (error) => onError?.(error, ArchivedWorkspaceHead.prefix),
    });
  }
  const workspaces = createWorkspacesBackend(true);
  const workspacesWithProject = createWorkspacesBackend(false);

  const agents: ArchivedAgentHeadBackend = createMemoryCollectionBackend({
    resource: ArchivedAgentHead,
    read: createAgentHeadReader({
      source: { workspaceRegistry, agentStorage },
      limit: ARCHIVE_HEAD_LIMIT,
    }),
    onChange(notify) {
      const stops = [
        workspaceRegistry.subscribeToMutations?.(({ kind, workspaceId }) => {
          // A removed workspace's agents are gone with it. Any other change can flip whether
          // its background agents are listed.
          if (kind === "remove") agents.evict({ workspaceId });
          else notify({ workspaceId });
        }),
        agentStorage.onRecordChange((change) => {
          for (const workspaceId of workspacesWhoseAgentHeadChanged(change)) {
            notify({ workspaceId });
          }
        }),
      ];
      return () => {
        for (const stop of stops) stop?.();
      };
    },
    onError: (error) => onError?.(error, ArchivedAgentHead.prefix),
  });

  return {
    workspaces,
    workspacesWithProject,
    agents,
    close() {
      workspaces.close();
      workspacesWithProject.close();
      agents.close();
    },
  };
}

export { listArchivedWorkspaces, type WorkspaceArchiveListDependencies } from "./internal/list.js";
