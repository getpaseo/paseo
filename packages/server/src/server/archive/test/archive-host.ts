import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ArchivedAgentHead, ArchivedWorkspaceHead } from "@getpaseo/protocol/sync/resources";
import type {
  SyncCollectionDelta,
  SyncCollectionSnapshot,
  SyncResponsePayload,
  SyncUpdatePayload,
} from "@getpaseo/protocol/sync/descriptor";
import type {
  ArchivedAgentHeadItem,
  ArchivedWorkspaceHeadItem,
  ArchiveHeadMeta,
  SessionInboundMessage,
} from "../../messages.js";
import {
  AgentStorage,
  agentStorageSchema,
  type StoredAgentRecord,
} from "../../agent/agent-storage.js";
import {
  createPersistedProjectRecord,
  createPersistedWorkspaceRecord,
  FileBackedProjectRegistry,
  type ArchivedWorkspaceQuery,
  type PersistedWorkspaceRecord,
} from "../../workspace-registry.js";
import { openDaemonDatabase, type DaemonDatabase } from "../../database/index.js";
import {
  workspaceRegistrySchema,
  type SqliteWorkspaceRegistry,
} from "../../sqlite-workspace-registry.js";
import { createTestWorkspaceRegistry } from "../../test-utils/workspace-registry.js";
import type { SyncBackend } from "../../sync/index.js";
import {
  createSyncTestHost,
  syncRoute,
  type InMemoryTransport,
  type SyncTestHost,
  type SyncTestRoute,
} from "../../sync/test-utils/host.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { createArchiveHeads, listArchivedWorkspaces, type ArchiveHeads } from "../index.js";

// A host on a temp home: the real registries, the real AgentStorage, the real heads and the real
// sync handler, over the in-memory transport the sync library's own tests use. Workspaces and
// agents are named by what the user sees: a workspace's title, an agent's title.

const PROJECT_ID = "project-paseo";
const START = Date.parse("2026-01-01T00:00:00.000Z");

type Kind = "user" | "background";

interface HeadItem {
  /** What the user sees. */
  name: string;
  background?: boolean;
}

export interface FollowedHead {
  /** Names in the order the head sorts them, latest archive first. */
  names(kind?: Kind): string[];
  meta(): ArchiveHeadMeta | null;
  status(): "loading" | "stale" | "ready";
  /** The next live frame, as names. */
  nextFrame(): Promise<{ added: string[]; removed: string[] }>;
  /** How the host answered the last (re)subscribe. */
  lastAnswer(): "snapshot" | "changes" | null;
}

export interface ArchiveTestClient {
  followArchive(): Promise<FollowedHead>;
  followAgents(workspace: string): Promise<FollowedHead>;
  /** Names from `workspace.archive.list.request`, user-archived only. */
  listArchivedNames(request: { limit: number }): Promise<string[]>;
  drop(): Promise<void>;
  reconnect(): Promise<void>;
  /** Message types this client sent. */
  sent(): string[];
}

export interface ArchiveHost {
  /** Archives `count` new workspaces, oldest first: `workspace-001` is the oldest. */
  archived(count: number, kind?: Kind): Promise<void>;
  archive(
    name: string,
    options?: { background?: boolean; agents?: string[]; projectless?: boolean },
  ): Promise<void>;
  unarchive(name: string): Promise<void>;
  rename(name: string, to: string): Promise<void>;
  remove(name: string): Promise<void>;
  renameAgent(workspace: string, agent: string, to: string): Promise<void>;
  archiveAgent(workspace: string, agent: string): Promise<void>;
  /** Writes the agent's record `writes` times, as a streaming agent's snapshots do. */
  agentStreams(workspace: string, agent: string, writes: number): Promise<void>;
  /** `archived` of `workspaces` are archived, each with `agentsPerWorkspace` titled agents. */
  seed(shape: { workspaces: number; archived: number; agentsPerWorkspace: number }): Promise<void>;
  /** Times a head read the workspace or agent records since the host started. */
  headReads(): number;
  /** Milliseconds for one workspace head read with nothing cached. */
  timeHeadRead(): Promise<number>;
  /** A new daemon on the same disk. */
  restart(): Promise<void>;
  connect(): Promise<ArchiveTestClient>;
  /** The transport a real `DaemonClient` connects through. */
  readonly syncHost: SyncTestHost<undefined>;
  close(): Promise<void>;
}

interface HostState {
  database: DaemonDatabase;
  workspaces: SqliteWorkspaceRegistry;
  projects: FileBackedProjectRegistry;
  agents: AgentStorage;
  heads: ArchiveHeads;
}

/** A backend that always answers from the host's current heads, so a restart swaps them. */
function currentBackend<TArgs, TSnapshot, TDelta, TLive, TPage>(
  backend: () => SyncBackend<TArgs, TSnapshot, TDelta, TLive, TPage>,
): SyncBackend<TArgs, TSnapshot, TDelta, TLive, TPage> {
  return {
    read: (args, cursor, page) => backend().read(args, cursor, page),
    subscribe: (args, emit) => backend().subscribe(args, emit),
  };
}

export async function archiveHost(
  options: {
    features?: Record<string, boolean>;
    /** False serves the head for a client that cannot show a workspace without a project. */
    clientsShowProjectless?: boolean;
  } = {},
): Promise<ArchiveHost> {
  const home = await mkdtemp(path.join(tmpdir(), "archive-host-"));
  const logger = createTestLogger();
  let clock = START;
  let reads = 0;
  let nextId = 0;
  const workspaceIds = new Map<string, string>();
  const agentIds = new Map<string, string>();

  const now = () => new Date((clock += 1_000)).toISOString();

  const counted = (state: Pick<HostState, "workspaces" | "projects" | "agents">) => ({
    workspaceRegistry: {
      listArchived: (query: ArchivedWorkspaceQuery) => {
        reads += 1;
        return state.workspaces.listArchived(query);
      },
      get: (id: string) => state.workspaces.get(id),
      subscribeToMutations: state.workspaces.subscribeToMutations.bind(state.workspaces),
    },
    projectRegistry: {
      list: () => state.projects.list(),
      subscribeToMutations: state.projects.subscribeToMutations.bind(state.projects),
    },
    agentStorage: {
      listByWorkspaces: (ids: Iterable<string>, filter?: { includeArchived?: boolean }) => {
        reads += 1;
        return state.agents.listByWorkspaces(ids, filter);
      },
      listHeadsByWorkspaces: (ids: Iterable<string>) => {
        reads += 1;
        return state.agents.listHeadsByWorkspaces(ids);
      },
      onRecordChange: state.agents.onRecordChange.bind(state.agents),
    },
  });

  async function open(): Promise<HostState> {
    const database = openDaemonDatabase({
      path: path.join(home, "paseo.db"),
      modules: [workspaceRegistrySchema, agentStorageSchema],
      logger,
    });
    const workspaces = createTestWorkspaceRegistry({ paseoHome: home, logger, database });
    const projects = new FileBackedProjectRegistry(path.join(home, "projects.json"), logger);
    const agents = new AgentStorage(path.join(home, "agents"), logger, { database });
    await Promise.all([workspaces.initialize(), projects.initialize(), agents.initialize()]);
    const heads = createArchiveHeads(counted({ workspaces, projects, agents }));
    return { database, workspaces, projects, agents, heads };
  }

  let state = await open();
  const at = now();
  await state.projects.upsert(
    createPersistedProjectRecord({
      projectId: PROJECT_ID,
      rootPath: home,
      kind: "non_git",
      displayName: "paseo",
      createdAt: at,
      updatedAt: at,
    }),
  );

  const workspaceListRoute: SyncTestRoute<undefined> = {
    requestType: "workspace.archive.list.request",
    async handle({ request, respond }) {
      const message = request as Extract<
        SessionInboundMessage,
        { type: "workspace.archive.list.request" }
      >;
      const listed = await listArchivedWorkspaces({
        dependencies: {
          workspaceRegistry: state.workspaces,
          listProjects: () => state.projects.list(),
          agentStorage: state.agents,
        },
        request: message,
      });
      respond({
        type: "workspace.archive.list.response",
        payload: { requestId: message.requestId, ...listed },
      });
    },
  };
  const syncHost = createSyncTestHost<undefined>({
    routes: [
      syncRoute({
        resource: ArchivedWorkspaceHead,
        backend: currentBackend(() =>
          options.clientsShowProjectless === false
            ? state.heads.workspacesWithProject
            : state.heads.workspaces,
        ),
      }),
      syncRoute({
        resource: ArchivedAgentHead,
        backend: currentBackend(() => state.heads.agents),
        authorize: async (args) => {
          if (!(await state.workspaces.get(args.workspaceId))) {
            throw new Error("Workspace not found");
          }
        },
      }),
      workspaceListRoute,
    ],
    features: options.features ?? { workspaceArchiveList: true, archiveHeads: true },
  });

  function workspaceId(name: string): string {
    const id = workspaceIds.get(name);
    if (!id) throw new Error(`No workspace named ${name}`);
    return id;
  }

  function agentId(workspace: string, title: string): string {
    const id = agentIds.get(`${workspace}/${title}`);
    if (!id) throw new Error(`No agent ${title} in ${workspace}`);
    return id;
  }

  async function agentRecord(workspace: string, title: string): Promise<StoredAgentRecord> {
    const record = await state.agents.get(agentId(workspace, title));
    if (!record) throw new Error(`No record for ${title}`);
    return record;
  }

  function newWorkspace(
    name: string,
    background: boolean,
    projectless = false,
  ): PersistedWorkspaceRecord {
    const id = `ws-${++nextId}`;
    workspaceIds.set(name, id);
    const created = now();
    return createPersistedWorkspaceRecord({
      workspaceId: id,
      projectId: projectless ? null : PROJECT_ID,
      cwd: path.join(home, id),
      kind: "directory",
      displayName: name,
      createdAt: created,
      updatedAt: created,
      background,
    });
  }

  function newAgent(workspace: string, title: string): StoredAgentRecord {
    const id = `agent-${++nextId}`;
    agentIds.set(`${workspace}/${title}`, id);
    const created = now();
    return {
      id,
      provider: "codex",
      cwd: path.join(home, workspaceId(workspace)),
      workspaceId: workspaceId(workspace),
      createdAt: created,
      updatedAt: created,
      lastUserMessageAt: created,
      title,
      labels: {},
      metadata: {},
      lastStatus: "idle",
    };
  }

  async function setAgentsArchived(workspace: string, archivedAt: string | null): Promise<void> {
    const records = await state.agents.listByWorkspaces([workspaceId(workspace)], {
      includeArchived: true,
    });
    for (const record of records) await state.agents.upsert({ ...record, archivedAt });
  }

  async function archive(
    name: string,
    archiveOptions: { background?: boolean; agents?: string[]; projectless?: boolean } = {},
  ): Promise<void> {
    await state.workspaces.upsert(
      newWorkspace(name, archiveOptions.background ?? false, archiveOptions.projectless),
    );
    for (const title of archiveOptions.agents ?? []) {
      await state.agents.upsert(newAgent(name, title));
    }
    const archivedAt = now();
    await setAgentsArchived(name, archivedAt);
    await state.workspaces.archive(workspaceId(name), archivedAt);
  }

  const host: ArchiveHost = {
    syncHost,

    async archived(count, kind = "user") {
      const prefix = kind === "user" ? "workspace" : "background";
      const first = [...workspaceIds.keys()].filter((name) => name.startsWith(prefix)).length;
      for (let index = first + 1; index <= first + count; index += 1) {
        await archive(`${prefix}-${String(index).padStart(3, "0")}`, {
          background: kind === "background",
        });
      }
    },

    archive,

    async unarchive(name) {
      await setAgentsArchived(name, null);
      const record = await state.workspaces.get(workspaceId(name));
      if (!record) throw new Error(`No workspace named ${name}`);
      await state.workspaces.upsert({ ...record, archivedAt: null, updatedAt: now() });
    },

    async rename(name, to) {
      const id = workspaceId(name);
      await state.workspaces.update(id, (record) => ({ ...record, title: to, updatedAt: now() }));
      workspaceIds.delete(name);
      workspaceIds.set(to, id);
      for (const [key, value] of Array.from(agentIds)) {
        if (!key.startsWith(`${name}/`)) continue;
        agentIds.delete(key);
        agentIds.set(`${to}/${key.slice(name.length + 1)}`, value);
      }
    },

    async remove(name) {
      await state.workspaces.remove(workspaceId(name));
    },

    async renameAgent(workspace, agent, to) {
      const record = await agentRecord(workspace, agent);
      await state.agents.upsert({ ...record, title: to });
      agentIds.set(`${workspace}/${to}`, record.id);
    },

    async archiveAgent(workspace, agent) {
      const record = await agentRecord(workspace, agent);
      await state.agents.upsert({ ...record, archivedAt: now() });
    },

    async agentStreams(workspace, agent, writes) {
      const record = await agentRecord(workspace, agent);
      for (let write = 0; write < writes; write += 1) {
        await state.agents.upsert({
          ...record,
          updatedAt: now(),
          lastActivityAt: now(),
          lastStatus: write % 2 === 0 ? "running" : "idle",
        });
      }
    },

    async seed(shape) {
      for (let index = 1; index <= shape.workspaces; index += 1) {
        const name = `seeded-${String(index).padStart(3, "0")}`;
        await state.workspaces.upsert(newWorkspace(name, false));
        const agents = Array.from({ length: shape.agentsPerWorkspace }, (_, agent) =>
          newAgent(name, `${name} chat ${agent + 1}`),
        );
        const archivedAt = index <= shape.archived ? now() : null;
        await Promise.all(agents.map((record) => state.agents.upsert({ ...record, archivedAt })));
        if (archivedAt) {
          await state.workspaces.archive(workspaceId(name), archivedAt);
        }
      }
    },

    headReads: () => reads,

    async timeHeadRead() {
      const heads = createArchiveHeads(counted(state));
      const started = performance.now();
      await heads.workspaces.read({});
      const elapsed = performance.now() - started;
      heads.close();
      return elapsed;
    },

    async restart() {
      state.heads.close();
      await state.agents.flush();
      state.database.close();
      state = await open();
    },

    connect: () => connectClient(syncHost, (name) => workspaceIds.get(name)),

    async close() {
      await syncHost.close();
      state.heads.close();
      await state.agents.flush();
      state.database.close();
      await rm(home, { recursive: true, force: true });
    },
  };
  return host;
}

interface WireMessage {
  type: string;
  payload: Record<string, unknown>;
}

type HeadSnapshot<TItem> = SyncCollectionSnapshot<TItem, ArchiveHeadMeta>;
type HeadDelta<TItem> = SyncCollectionDelta<TItem, ArchiveHeadMeta>;

/** Speaks the sync protocol on the wire and folds each head the way a client store does. */
async function connectClient(
  host: SyncTestHost<undefined>,
  /** The ID the user never sees, as a client would hold it from its workspace list. */
  workspaceIdOf: (name: string) => string | undefined,
): Promise<ArchiveTestClient> {
  const sent: string[] = [];
  const messages: WireMessage[] = [];
  let transport: InMemoryTransport;
  let nextRequest = 0;
  const followers: Array<{ resubscribe(): Promise<void>; dropped(): void }> = [];

  function attach() {
    transport = host.transportFactory(undefined)();
    transport.onMessage((data) => {
      const frame = JSON.parse(String(data)) as { type: string; message?: WireMessage };
      if (frame.type === "session" && frame.message) messages.push(frame.message);
    });
  }
  attach();

  function send(message: { type: string } & Record<string, unknown>) {
    sent.push(message.type);
    transport.send(JSON.stringify({ type: "session", message }));
  }

  async function request<T>(message: { type: string } & Record<string, unknown>): Promise<T> {
    const requestId = `req-${++nextRequest}`;
    const from = messages.length;
    send({ ...message, requestId });
    for (let turn = 0; turn < 500; turn += 1) {
      const answer = messages
        .slice(from)
        .find((candidate) => candidate.payload.requestId === requestId);
      if (answer) return answer.payload as T;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    throw new Error(`No answer to ${message.type}`);
  }

  async function follow<TItem extends { archivedAt: string }>(input: {
    prefix: string;
    args: Record<string, unknown>;
    id: (item: TItem) => string;
    name: (item: TItem) => HeadItem;
  }): Promise<FollowedHead> {
    const items = new Map<string, TItem>();
    let meta: ArchiveHeadMeta | null = null;
    let cursor: { epoch: string; afterSeq: number } | null = null;
    let status: "loading" | "stale" | "ready" = "loading";
    let answer: "snapshot" | "changes" | null = null;
    let subscriptionId: string | undefined;
    let seen = messages.length;
    const frames: Array<{ added: string[]; removed: string[] }> = [];

    const nameOf = (id: string) => {
      const item = items.get(id);
      return item ? input.name(item).name : id;
    };
    const apply = (delta: HeadDelta<TItem>) => {
      const removed = delta.removals.map((removal) => nameOf(removal.id));
      for (const removal of delta.removals) items.delete(removal.id);
      for (const { value } of delta.upserts) items.set(input.id(value), value);
      if (delta.meta) meta = delta.meta;
      return { added: delta.upserts.map(({ value }) => input.name(value).name), removed };
    };

    function pump() {
      for (; seen < messages.length; seen += 1) {
        const message = messages[seen]!;
        if (message.type !== `${input.prefix}.update`) continue;
        const update = message.payload as unknown as SyncUpdatePayload<HeadDelta<TItem>>;
        if (update.subscriptionId !== subscriptionId || !cursor) continue;
        frames.push(apply(update.event));
        cursor = { epoch: update.epoch, afterSeq: update.seq };
      }
    }

    async function subscribe() {
      seen = messages.length;
      const response = await request<SyncResponsePayload<HeadSnapshot<TItem>, HeadDelta<TItem>>>({
        type: `${input.prefix}.sync.request`,
        args: input.args,
        subscribe: {},
        ...(cursor ? { sync: cursor } : {}),
      });
      if (response.error || !response.sync) throw new Error(response.error ?? "No sync answer");
      subscriptionId = response.subscriptionId;
      answer = response.sync.mode;
      if (response.snapshot) {
        items.clear();
        for (const { value } of response.snapshot.items) items.set(input.id(value), value);
        meta = response.snapshot.meta;
      } else if (response.delta) {
        apply(response.delta);
      }
      cursor = { epoch: response.sync.epoch, afterSeq: response.sync.headSeq };
      status = "ready";
    }

    await subscribe();
    followers.push({
      resubscribe: subscribe,
      dropped: () => {
        status = "stale";
      },
    });

    const sorted = () =>
      [...items.values()].sort(
        (left, right) =>
          right.archivedAt.localeCompare(left.archivedAt) ||
          input.id(left).localeCompare(input.id(right)),
      );
    return {
      names: (kind) =>
        sorted()
          .map(input.name)
          .filter((item) => !kind || (kind === "background") === (item.background === true))
          .map((item) => item.name),
      meta: () => meta,
      status: () => status,
      lastAnswer: () => answer,
      async nextFrame() {
        for (let turn = 0; turn < 500; turn += 1) {
          pump();
          const frame = frames.shift();
          if (frame) return frame;
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
        throw new Error(`No ${input.prefix}.update arrived`);
      },
    };
  }

  return {
    followArchive: () =>
      follow<ArchivedWorkspaceHeadItem>({
        prefix: ArchivedWorkspaceHead.prefix,
        args: {},
        id: (item) => item.workspaceId,
        name: (item) => ({ name: item.name, background: item.background }),
      }),
    followAgents(workspace) {
      const id = workspaceIdOf(workspace);
      if (!id) throw new Error(`No workspace named ${workspace}`);
      return follow<ArchivedAgentHeadItem>({
        prefix: ArchivedAgentHead.prefix,
        args: { workspaceId: id },
        id: (item) => item.id,
        name: (item) => ({ name: item.title ?? item.id }),
      });
    },
    async listArchivedNames({ limit }) {
      const listed = await request<{ workspaces: { name: string }[] }>({
        type: "workspace.archive.list.request",
        limit,
      });
      return listed.workspaces.map((workspace) => workspace.name);
    },
    async drop() {
      const connection = host.connections.at(-1);
      await connection?.drop();
      for (const follower of followers) follower.dropped();
    },
    async reconnect() {
      attach();
      for (const follower of followers) await follower.resubscribe();
    },
    sent: () => [...sent],
  };
}
