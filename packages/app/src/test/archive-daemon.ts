import { ARCHIVE_HEAD_LIMIT, ArchivedAgentHead, ArchivedWorkspaceHead } from "@getpaseo/client";
import type { FetchAgentHistoryEntry } from "@getpaseo/client/internal/daemon-client";
import type {
  ArchivedAgentHeadItem,
  ArchivedWorkspaceHeadItem,
  ArchiveHeadMeta,
  SessionInboundMessage,
  SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import {
  createMemoryCollectionBackend,
  createSyncTestHost,
  syncRoute,
  type SyncTestHost,
  type SyncTestRoute,
} from "./sync-host";

// A daemon that holds archived workspaces and agents in memory, behind a real `DaemonClient`. Both
// heads are the server's own collection backend and sync handler, so tests exercise cursor
// catch-up and deltas end to end. What a head holds mirrors the server's readers, which have their
// own tests in `server/archive/archive-heads.test.ts`. Workspaces and agents are named by what the
// user sees.

const START = Date.parse("2026-01-01T00:00:00.000Z");
const PROJECT = { projectId: "project-paseo", projectName: "paseo" };

interface Agent {
  id: string;
  title: string;
  archivedAt: string | null;
}

interface Workspace {
  id: string;
  name: string;
  background: boolean;
  archivedAt: string | null;
  agents: Agent[];
}

type Kind = "user" | "background";

export interface ArchiveDaemon {
  /** Archives `count` new workspaces, oldest first: `workspace-001` is the oldest. */
  archived(count: number, kind?: Kind): Promise<void>;
  /** `id` names the workspace's ID, for a test that must not share it with another. */
  archive(
    name: string,
    options?: { id?: string; background?: boolean; agents?: string[] },
  ): Promise<void>;
  /** Archives the workspaces in the same second. The host orders them by ID, in this order. */
  archivedTogether(workspaces: readonly { name: string; background?: boolean }[]): Promise<void>;
  /** Restores the workspace and the agents its archive took down. */
  unarchive(name: string): Promise<void>;
  archiveAgent(workspace: string, agent: string): Promise<void>;
  /** The ID the host gave the workspace, as a client holds it from its workspace list. */
  idOf(workspace: string): string;
  /** Whether the workspace was archived as a background workspace. */
  isBackground(workspace: string): boolean;
  /** Agent head reads fail with `message` until this is called with null. */
  failAgentHeadReads(message: string | null): void;
  /** The transport a real `DaemonClient` connects through. */
  readonly syncHost: SyncTestHost<undefined>;
  close(): Promise<void>;
}

/** The server's archive order: latest first, then by ID. */
function latestFirst(left: { archivedAt: string; id: string }, right: typeof left): number {
  return right.archivedAt.localeCompare(left.archivedAt) || left.id.localeCompare(right.id);
}

function matches(query: string | undefined, ...fields: string[]): boolean {
  const needle = query?.trim().toLowerCase();
  return !needle || fields.some((field) => field.toLowerCase().includes(needle));
}

function historyEntry(workspace: Workspace, agent: Agent): FetchAgentHistoryEntry {
  const cwd = `/repo/${workspace.id}`;
  return {
    agent: {
      id: agent.id,
      provider: "codex",
      status: "closed",
      createdAt: new Date(START).toISOString(),
      updatedAt: agent.archivedAt ?? new Date(START).toISOString(),
      lastUserMessageAt: null,
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
      },
      currentModeId: null,
      availableModes: [],
      pendingPermissions: [],
      persistence: null,
      title: agent.title,
      cwd,
      workspaceId: workspace.id,
      model: null,
      archivedAt: agent.archivedAt,
      labels: {},
    },
    project: {
      projectKey: cwd,
      projectName: PROJECT.projectName,
      checkout: {
        cwd,
        isGit: false,
        currentBranch: null,
        remoteUrl: null,
        worktreeRoot: null,
        isPaseoOwnedWorktree: false,
        mainRepoRoot: null,
      },
    },
  };
}

function answer<TType extends SessionInboundMessage["type"]>(
  requestType: TType,
  respond: (request: Extract<SessionInboundMessage, { type: TType }>) => SessionOutboundMessage,
): SyncTestRoute<undefined> {
  return {
    requestType,
    async handle(context) {
      context.respond(respond(context.request as Extract<SessionInboundMessage, { type: TType }>));
    },
  };
}

export function startArchiveDaemon(
  options: { features?: Record<string, boolean> } = {},
): ArchiveDaemon {
  const workspaces = new Map<string, Workspace>();
  let clock = START;
  let nextId = 0;
  let agentHeadFailure: string | null = null;
  const now = () => new Date((clock += 1_000)).toISOString();

  function named(name: string): Workspace {
    const workspace = workspaces.get(name);
    if (!workspace) throw new Error(`No workspace named ${name}`);
    return workspace;
  }

  function archivedWorkspaces(): (Workspace & { archivedAt: string })[] {
    return [...workspaces.values()]
      .filter((workspace): workspace is Workspace & { archivedAt: string } =>
        Boolean(workspace.archivedAt),
      )
      .sort(latestFirst);
  }

  function rowOf(workspace: Workspace & { archivedAt: string }) {
    return {
      workspaceId: workspace.id,
      ...PROJECT,
      name: workspace.name,
      branch: null,
      archivedAt: workspace.archivedAt,
      agents: workspace.agents.map((agent) => ({
        id: agent.id,
        title: agent.title,
        provider: "codex",
      })),
    };
  }

  const workspaceHead = createMemoryCollectionBackend({
    resource: ArchivedWorkspaceHead,
    read: async (): Promise<{ items: ArchivedWorkspaceHeadItem[]; meta: ArchiveHeadMeta }> => {
      const archived = archivedWorkspaces();
      const kept = (background: boolean) =>
        archived.filter((workspace) => workspace.background === background);
      const user = kept(false);
      const background = kept(true);
      const hasOlder = user.length > ARCHIVE_HEAD_LIMIT || background.length > ARCHIVE_HEAD_LIMIT;
      const items = [
        ...user.slice(0, ARCHIVE_HEAD_LIMIT),
        ...background.slice(0, ARCHIVE_HEAD_LIMIT),
      ]
        .sort(latestFirst)
        .map((workspace) => Object.assign(rowOf(workspace), { background: workspace.background }));
      return { items, meta: { hasOlder, complete: !hasOlder } };
    },
  });

  function archivedAgentsOf(workspaceId: string) {
    const workspace = [...workspaces.values()].find((candidate) => candidate.id === workspaceId);
    if (!workspace) return { workspace: null, agents: [] };
    const agents = workspace.agents
      .filter((agent): agent is Agent & { archivedAt: string } => Boolean(agent.archivedAt))
      .sort(latestFirst);
    return { workspace, agents };
  }

  const agentHead = createMemoryCollectionBackend({
    resource: ArchivedAgentHead,
    read: async ({
      workspaceId,
    }): Promise<{ items: ArchivedAgentHeadItem[]; meta: ArchiveHeadMeta }> => {
      const { agents } = archivedAgentsOf(workspaceId);
      const hasOlder = agents.length > ARCHIVE_HEAD_LIMIT;
      return {
        items: agents.slice(0, ARCHIVE_HEAD_LIMIT).map((agent) => ({
          id: agent.id,
          title: agent.title,
          provider: "codex",
          archivedAt: agent.archivedAt,
        })),
        meta: { hasOlder, complete: !hasOlder },
      };
    },
  });

  const listRoute = answer("workspace.archive.list.request", (request) => {
    const { before } = request;
    const listed = archivedWorkspaces().filter(
      (workspace) =>
        (request.includeBackground || !workspace.background) &&
        matches(request.query, workspace.name, ...workspace.agents.map((agent) => agent.title)) &&
        (!before ||
          latestFirst({ archivedAt: before.archivedAt, id: before.workspaceId }, workspace) < 0),
    );
    return {
      type: "workspace.archive.list.response",
      payload: {
        requestId: request.requestId,
        workspaces: listed.slice(0, request.limit).map(rowOf),
        hasMore: listed.length > request.limit,
      },
    };
  });

  const historyRoute = answer("fetch_agent_history_request", (request) => {
    const { workspace, agents } = archivedAgentsOf(request.filter?.workspaceId ?? "");
    // As the server does, a background workspace's agents are listed only when asked for.
    const visible = workspace && (!workspace.background || request.filter?.includeBackground);
    const found = visible ? agents.filter((agent) => matches(request.search, agent.title)) : [];
    const start = Number(request.page?.cursor ?? 0);
    const limit = request.page?.limit ?? found.length;
    const end = start + limit;
    return {
      type: "fetch_agent_history_response",
      payload: {
        requestId: request.requestId,
        entries: workspace
          ? found.slice(start, end).map((agent) => historyEntry(workspace, agent))
          : [],
        pageInfo: {
          nextCursor: end < found.length ? String(end) : null,
          prevCursor: null,
          hasMore: end < found.length,
        },
      },
    };
  });

  const syncHost = createSyncTestHost<undefined>({
    routes: [
      syncRoute({ resource: ArchivedWorkspaceHead, backend: workspaceHead }),
      syncRoute({
        resource: ArchivedAgentHead,
        backend: {
          ...agentHead,
          read: (...input) =>
            agentHeadFailure
              ? Promise.reject(new Error(agentHeadFailure))
              : agentHead.read(...input),
        },
      }),
      listRoute,
      historyRoute,
    ],
    features: options.features ?? {
      workspaceArchiveList: true,
      archiveHeads: true,
      backgroundWorkspaces: true,
    },
  });

  async function changed(workspace: Workspace): Promise<void> {
    await Promise.all([
      workspaceHead.notifyChanged({}),
      agentHead.notifyChanged({ workspaceId: workspace.id }),
    ]);
  }

  async function archive(
    name: string,
    archiveOptions: { id?: string; background?: boolean; agents?: string[] } = {},
    archivedAt = now(),
  ): Promise<void> {
    const workspace: Workspace = {
      id: archiveOptions.id ?? `ws-${++nextId}`,
      name,
      background: archiveOptions.background ?? false,
      archivedAt,
      agents: (archiveOptions.agents ?? []).map((title) => ({
        id: `agent-${++nextId}`,
        title,
        archivedAt,
      })),
    };
    workspaces.set(name, workspace);
    await changed(workspace);
  }

  return {
    syncHost,
    failAgentHeadReads(message) {
      agentHeadFailure = message;
    },
    archive: (name, archiveOptions) => archive(name, archiveOptions),

    async archivedTogether(entries) {
      const archivedAt = now();
      for (const entry of entries) {
        await archive(entry.name, { background: entry.background ?? false }, archivedAt);
      }
    },

    async archived(count, kind = "user") {
      const prefix = kind === "user" ? "workspace" : "background";
      const first = [...workspaces.keys()].filter((name) => name.startsWith(prefix)).length;
      for (let index = first + 1; index <= first + count; index += 1) {
        await archive(`${prefix}-${String(index).padStart(3, "0")}`, {
          background: kind === "background",
        });
      }
    },

    async unarchive(name) {
      const workspace = named(name);
      const archivedAt = workspace.archivedAt;
      workspace.archivedAt = null;
      for (const agent of workspace.agents) {
        if (agent.archivedAt === archivedAt) agent.archivedAt = null;
      }
      await changed(workspace);
    },

    async archiveAgent(name, title) {
      const workspace = named(name);
      const agent = workspace.agents.find((candidate) => candidate.title === title);
      if (!agent) throw new Error(`No agent ${title} in ${name}`);
      agent.archivedAt = now();
      await changed(workspace);
    },

    idOf: (name) => named(name).id,
    isBackground: (name) => named(name).background,

    async close() {
      await syncHost.close();
      workspaceHead.close();
      agentHead.close();
    },
  };
}
