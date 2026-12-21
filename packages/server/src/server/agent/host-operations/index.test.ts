import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { afterEach, expect, test } from "vitest";

import {
  createHostObservationResolver,
  createHostResolver,
  createToolHosts,
  HostObservationError,
  type HostOperations,
} from "./index.js";

type Handler = ((event?: unknown) => void) | null;

/** A connected host from before background agents: background workspaces, no background agents. */
class OlderHostSocket {
  readyState = 1;
  readonly requests: Array<Record<string, unknown>> = [];
  onopen: Handler = null;
  onmessage: Handler = null;
  onclose: Handler = null;
  onerror: Handler = null;
  private readonly createSent = Promise.withResolvers<Record<string, unknown>>();
  private readonly workspaceCreateSent = Promise.withResolvers<Record<string, unknown>>();

  constructor() {
    queueMicrotask(() => this.onopen?.());
  }

  createRequest(): Promise<Record<string, unknown>> {
    return this.createSent.promise;
  }

  workspaceCreateRequest(): Promise<Record<string, unknown>> {
    return this.workspaceCreateSent.promise;
  }

  send(data: string): void {
    const frame = JSON.parse(data);
    if (frame.type === "hello") {
      this.reply({
        type: "status",
        payload: {
          status: "server_info",
          serverId: "srv_older",
          hostname: null,
          version: null,
          features: {
            providerUsageList: true,
            providersSnapshotCwd: true,
            ownedSubscriptions: true,
            backgroundWorkspaces: true,
          },
        },
      });
      return;
    }
    if (frame.type !== "session") return;
    const message = frame.message;
    this.requests.push(message);
    if (message.type === "fetch_workspaces_request") {
      this.reply({
        type: "fetch_workspaces_response",
        payload: {
          requestId: message.requestId,
          entries: [workspace],
          pageInfo: emptyPage,
        },
      });
    }
    if (message.type === "create_agent_request") this.createSent.resolve(message);
    if (message.type === "workspace.create.request") this.workspaceCreateSent.resolve(message);
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.({ code: 1000, reason: "closed" });
  }

  private reply(message: object): void {
    this.onmessage?.({ data: JSON.stringify({ type: "session", message }) });
  }
}

const emptyPage = { nextCursor: null, prevCursor: null, hasMore: false };

const workspace = {
  id: "workspace_older",
  projectId: "project_older",
  projectDisplayName: "Older",
  projectRootPath: "/repo/older",
  workspaceDirectory: "/repo/older",
  projectKind: "git",
  workspaceKind: "directory",
  name: "older",
  archivingAt: null,
  status: "done",
  statusEnteredAt: null,
  activityAt: "2026-05-16T00:00:00.000Z",
  scripts: [],
  gitRuntime: null,
  githubRuntime: null,
};

const clients: DaemonClient[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

async function olderHost() {
  const socket = new OlderHostSocket();
  const client = new DaemonClient({
    url: "ws://older.test",
    clientId: "older-host-test",
    webSocketFactory: () => socket,
    reconnect: { enabled: false },
  });
  clients.push(client);
  await client.connect();
  return { client, socket };
}

function makeCompatAgentRecord(
  overrides: Partial<{
    id: string;
    cwd: string;
    workspaceId: string;
    title: string;
  }> = {},
) {
  return {
    id: overrides.id ?? "ag_compat_1",
    provider: "claude",
    cwd: overrides.cwd ?? "/repo/older",
    workspaceId: overrides.workspaceId ?? "workspace_older",
    model: "claude-sonnet-4-6",
    thinkingOptionId: null,
    effectiveThinkingOptionId: null,
    createdAt: "2026-05-01T00:00:00.000Z",
    updatedAt: "2026-05-01T00:00:00.000Z",
    lastUserMessageAt: null,
    status: "idle",
    activeTurn: null,
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: false,
      supportsSessionListing: false,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: false,
      supportsNewProviderCapability: false,
    },
    currentModeId: "default",
    availableModes: [],
    controls: [],
    pendingPermissions: [],
    persistence: null,
    title: overrides.title ?? "Compat Agent",
    archivedAt: null,
    requiresAttention: false,
    attentionReason: null,
    attentionTimestamp: null,
    background: false,
  };
}

function serverInfo(serverId: string, features: Record<string, boolean>) {
  return {
    type: "status",
    payload: { status: "server_info", serverId, hostname: null, version: null, features },
  };
}
function agentsResponse(requestId: unknown, entries: unknown[], subscriptionId?: string) {
  return {
    type: "fetch_agents_response",
    payload: { requestId, entries, pageInfo: emptyPage, subscriptionId },
  };
}
async function connectCompatDiscoveryHost(options: {
  serverId?: string;
  features?: Record<string, boolean>;
  workspaces?: Array<Record<string, unknown>>;
  agents?: Array<ReturnType<typeof makeCompatAgentRecord>>;
}) {
  const socket = new OlderHostSocket();
  const baseSend = socket.send.bind(socket);
  const serverId = options.serverId ?? "srv_older";
  const features = options.features ?? {
    providerUsageList: true,
    providersSnapshotCwd: true,
    ownedSubscriptions: true,
    backgroundWorkspaces: true,
  };
  socket.send = (data: string) => {
    const frame = JSON.parse(data);
    if (frame.type === "hello") {
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: serverInfo(serverId, features),
        }),
      });
      return;
    }
    if (frame.type === "session" && frame.message.type === "fetch_workspaces_request") {
      socket.requests.push(frame.message);
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: {
            type: "fetch_workspaces_response",
            payload: {
              requestId: frame.message.requestId,
              entries: options.workspaces ?? [workspace],
              pageInfo: emptyPage,
            },
          },
        }),
      });
      return;
    }
    if (frame.type === "session" && frame.message.type === "fetch_agents_request") {
      socket.requests.push(frame.message);
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: agentsResponse(
            frame.message.requestId,
            (options.agents ?? []).map((agent) => ({
              agent,
              project: {
                projectKey: "proj_compat",
                projectName: "Compat",
                workspaceName: "compat-ws",
                checkout: {
                  cwd: agent.cwd,
                  isGit: false,
                  currentBranch: null,
                  remoteUrl: null,
                  worktreeRoot: null,
                  isPaseoOwnedWorktree: false,
                  mainRepoRoot: null,
                },
              },
            })),
          ),
        }),
      });
      return;
    }
    baseSend(data);
  };
  const client = new DaemonClient({
    url: `ws://${serverId}.test`,
    clientId: `${serverId}-client`,
    webSocketFactory: () => socket,
    reconnect: { enabled: false },
  });
  clients.push(client);
  await client.connect();
  return { client, socket };
}

interface Caller {
  background: boolean;
  provider: string;
  currentModeId: string | null;
}

function resolverFor(client: DaemonClient, caller: Caller | null) {
  return createHostResolver({
    serverId: "origin",
    callerAgentId: caller ? "caller" : undefined,
    caller: () => caller,
    callerPolicy: { assertMutableLabels() {} },
    local: {} as HostOperations,
    hosts: () => ({
      directory: async () => ({ self: { serverId: "origin", label: "Origin" }, hosts: [] }),
      use: (_serverId, action) => action(client),
    }),
  });
}

const visibleCodexCaller: Caller = {
  background: false,
  provider: "codex",
  currentModeId: "full-access",
};

const createArgs = {
  workspaceId: workspace.id,
  provider: "codex/gpt-5.4",
  title: "Helper",
  initialPrompt: "Summarize",
};

test("a visible caller still creates agents on a host without background agents", async () => {
  const { client, socket } = await olderHost();
  const creating = resolverFor(client, visibleCodexCaller).use("srv_older", (host) =>
    host.createAgent(createArgs, {} as never),
  );
  creating.catch(() => {});

  const request = await socket.createRequest();
  expect(request).toMatchObject({ workspaceId: workspace.id });
  expect(request).not.toHaveProperty("background");
});

test("a background caller's remote child asks the host to update instead of turning visible", async () => {
  const { client, socket } = await olderHost();

  await expect(
    resolverFor(client, { ...visibleCodexCaller, background: true }).use("srv_older", (host) =>
      host.createAgent(createArgs, {} as never),
    ),
  ).rejects.toThrow("Update the host to use background agents.");
  expect(socket.requests.map((request) => request.type)).not.toContain("create_agent_request");
});

async function forwardedMode(caller: Caller | null, args: Record<string, unknown> = createArgs) {
  const { client, socket } = await olderHost();
  const creating = resolverFor(client, caller).use("srv_older", (host) =>
    host.createAgent(args, {} as never),
  );
  creating.catch(() => {});
  const request = (await socket.createRequest()) as { config: { modeId?: string } };
  return request.config.modeId;
}

test("a remote child of the same provider starts in its caller's mode", async () => {
  expect(await forwardedMode(visibleCodexCaller)).toBe("full-access");
});

test("an explicit mode wins over the caller's mode on a remote host", async () => {
  expect(
    await forwardedMode(visibleCodexCaller, { ...createArgs, settings: { modeId: "auto" } }),
  ).toBe("auto");
});

test("a remote child of another provider leaves its mode to the host", async () => {
  expect(await forwardedMode({ ...visibleCodexCaller, provider: "claude" })).toBeUndefined();
});

test("a remote create without a caller agent leaves its mode to the host", async () => {
  expect(await forwardedMode(null)).toBeUndefined();
});

async function forwardedWorktreeSource(args: Record<string, unknown>) {
  const { client, socket } = await olderHost();
  const creating = resolverFor(client, null).use("srv_older", (host) =>
    host.createWorkspace({ isolation: "worktree", path: "/repo/older", ...args }, {} as never),
  );
  creating.catch(() => {});
  const request = (await socket.workspaceCreateRequest()) as { source: Record<string, unknown> };
  return request.source;
}

test("a remote worktree for a pull request without a mode checks the pull request out", async () => {
  expect(await forwardedWorktreeSource({ prNumber: 42 })).toMatchObject({
    action: "checkout",
    githubPrNumber: 42,
  });
});

test("a remote worktree without a mode or pull request branches off", async () => {
  expect(await forwardedWorktreeSource({ baseBranch: "main" })).toMatchObject({
    action: "branch-off",
  });
});

test("a remote worktree that branches off a pull request is refused, as on the local host", async () => {
  const { client, socket } = await olderHost();

  await expect(
    resolverFor(client, null).use("srv_older", (host) =>
      host.createWorkspace(
        { isolation: "worktree", path: "/repo/older", mode: "branch-off", prNumber: 42 },
        {} as never,
      ),
    ),
  ).rejects.toThrow("branch, prNumber, and forge require a checkout mode");
  expect(socket.requests.map((request) => request.type)).not.toContain("workspace.create.request");
});

test("remote updateWorkspace requires an explicit workspaceId and forwards metadata and title", async () => {
  const socket = new OlderHostSocket();
  const baseSend = socket.send.bind(socket);
  let storedTitle: string | null = null;
  let storedMetadata: Record<string, unknown> = { keep: true, drop: 1 };
  socket.send = (data: string) => {
    const frame = JSON.parse(data);
    if (frame.type === "hello") {
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: {
            type: "status",
            payload: {
              status: "server_info",
              serverId: "srv_modern",
              hostname: null,
              version: null,
              features: {
                providerUsageList: true,
                providersSnapshotCwd: true,
                ownedSubscriptions: true,
                backgroundWorkspaces: true,
                creationLifecycle: true,
                entityMetadata: true,
              },
            },
          },
        }),
      });
      return;
    }
    if (frame.type === "session" && frame.message.type === "workspace.metadata.update.request") {
      socket.requests.push(frame.message);
      const next = { ...storedMetadata };
      for (const [k, v] of Object.entries(frame.message.patch as Record<string, unknown>)) {
        if (v === null) delete next[k];
        else next[k] = v;
      }
      storedMetadata = next;
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: {
            type: "workspace.metadata.update.response",
            payload: {
              requestId: frame.message.requestId,
              workspaceId: frame.message.workspaceId,
              accepted: true,
              metadata: storedMetadata,
              error: null,
            },
          },
        }),
      });
      return;
    }
    if (frame.type === "session" && frame.message.type === "workspace.title.set.request") {
      socket.requests.push(frame.message);
      storedTitle = frame.message.title;
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: {
            type: "workspace.title.set.response",
            payload: {
              requestId: frame.message.requestId,
              workspaceId: frame.message.workspaceId,
              accepted: true,
              title: storedTitle,
              error: null,
            },
          },
        }),
      });
      return;
    }
    if (frame.type === "session" && frame.message.type === "fetch_workspaces_request") {
      socket.requests.push(frame.message);
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: {
            type: "fetch_workspaces_response",
            payload: {
              requestId: frame.message.requestId,
              entries: [{ ...workspace, title: storedTitle, metadata: storedMetadata }],
              pageInfo: emptyPage,
            },
          },
        }),
      });
      return;
    }
    baseSend(data);
  };
  const client = new DaemonClient({
    url: "ws://modern.test",
    clientId: "modern-host-test",
    webSocketFactory: () => socket,
    reconnect: { enabled: false },
  });
  clients.push(client);
  await client.connect();

  await expect(
    resolverFor(client, visibleCodexCaller).use("srv_modern", (host) =>
      host.updateWorkspace({ metadata: { issues: ["#1"] } }, {} as never),
    ),
  ).rejects.toThrow("workspaceId is required when targeting a remote host");

  const updated = await resolverFor(client, visibleCodexCaller).use("srv_modern", (host) =>
    host.updateWorkspace(
      {
        workspaceId: workspace.id,
        title: "Remote title",
        metadata: { issues: ["#1", "#2"], drop: null },
      },
      {} as never,
    ),
  );
  expect(updated.structuredContent).toMatchObject({
    workspaceId: workspace.id,
    title: "Remote title",
    metadata: { keep: true, issues: ["#1", "#2"] },
  });
});

test("remote createWorkspace strips null metadata keys before forwarding", async () => {
  const socket = new OlderHostSocket();
  const baseSend = socket.send.bind(socket);
  socket.send = (data: string) => {
    const frame = JSON.parse(data);
    if (frame.type === "hello") {
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: {
            type: "status",
            payload: {
              status: "server_info",
              serverId: "srv_modern",
              hostname: null,
              version: null,
              features: {
                providerUsageList: true,
                providersSnapshotCwd: true,
                ownedSubscriptions: true,
                backgroundWorkspaces: true,
                creationLifecycle: true,
                entityMetadata: true,
              },
            },
          },
        }),
      });
      return;
    }
    baseSend(data);
  };
  const client = new DaemonClient({
    url: "ws://modern-create.test",
    clientId: "modern-create-test",
    webSocketFactory: () => socket,
    reconnect: { enabled: false },
  });
  clients.push(client);
  await client.connect();

  const creating = resolverFor(client, null).use("srv_modern", (host) =>
    host.createWorkspace(
      {
        isolation: "local",
        path: "/repo/modern",
        metadata: { issues: ["#1"], body: null },
      },
      {} as never,
    ),
  );
  creating.catch(() => {});

  const request = (await socket.workspaceCreateRequest()) as {
    metadata?: Record<string, unknown>;
  };
  expect(request.metadata).toEqual({ issues: ["#1"] });
});

test("capable remote host routes listWorkspaces, inspectWorkspace, and listAgents with server-side filters and parity", async () => {
  const socket = new OlderHostSocket();
  const baseSend = socket.send.bind(socket);
  const remoteAgent = {
    id: "ag_remote_1",
    provider: "codex",
    cwd: "/repo/modern/sub",
    workspaceId: "wks_remote_1",
    model: "gpt-5.4",
    thinkingOptionId: null,
    effectiveThinkingOptionId: null,
    createdAt: "2026-05-16T00:00:00.000Z",
    updatedAt: "2026-05-16T01:00:00.000Z",
    lastUserMessageAt: null,
    status: "running",
    activeTurn: null,
    capabilities: {
      supportsStreaming: false,
      supportsSessionPersistence: false,
      supportsSessionListing: false,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: false,
      supportsNewProviderCapability: false,
    },
    currentModeId: null,
    availableModes: [],
    controls: [],
    pendingPermissions: [],
    persistence: null,
    title: "Relay Lead",
    labels: {
      role: "lead",
      "paseo.open-agent-tab.client-1": "true",
    },
    archivedAt: null,
    requiresAttention: true,
    attentionReason: "permission",
    attentionTimestamp: "2026-05-16T01:00:00.000Z",
  };
  const remoteWorkspace = {
    ...workspace,
    id: "wks_remote_1",
    name: "feat/remote",
    title: "Remote Feature",
    branch: "feat/remote",
    baseBranch: "origin/main",
    workspaceKind: "worktree",
    workspaceDirectory: "/repo/modern/sub",
    updatedAt: "2026-05-16T02:00:00.000Z",
    metadata: { issues: ["#99"] },
    labels: ["priority"],
  };
  const projectPlacement = {
    projectKey: "project_older",
    projectName: "Older",
    workspaceName: "feat/remote",
    checkout: {
      cwd: "/repo/modern/sub",
      isGit: true,
      currentBranch: "feat/remote",
      remoteUrl: null,
      worktreeRoot: "/repo/modern/sub",
      isPaseoOwnedWorktree: true,
      mainRepoRoot: "/repo/modern",
    },
  };
  socket.send = (data: string) => {
    const frame = JSON.parse(data);
    if (frame.type === "hello") {
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: {
            type: "status",
            payload: {
              status: "server_info",
              serverId: "srv_modern",
              hostname: null,
              version: null,
              features: {
                providerUsageList: true,
                providersSnapshotCwd: true,
                ownedSubscriptions: true,
                backgroundWorkspaces: true,
                backgroundAgents: true,
                entityMetadata: true,
                discoveryQuery: true,
              },
            },
          },
        }),
      });
      return;
    }
    if (frame.type === "session" && frame.message.type === "fetch_workspaces_request") {
      socket.requests.push(frame.message);
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: {
            type: "fetch_workspaces_response",
            payload: {
              requestId: frame.message.requestId,
              entries: [remoteWorkspace],
              pageInfo: { nextCursor: null, prevCursor: null, hasMore: true, totalCount: 25 },
            },
          },
        }),
      });
      return;
    }
    if (frame.type === "session" && frame.message.type === "fetch_workspace_request") {
      socket.requests.push(frame.message);
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: {
            type: "fetch_workspace_response",
            payload: {
              requestId: frame.message.requestId,
              workspace: frame.message.workspaceId === "wks_remote_1" ? remoteWorkspace : null,
              error: null,
            },
          },
        }),
      });
      return;
    }
    if (frame.type === "session" && frame.message.type === "fetch_agents_request") {
      socket.requests.push(frame.message);
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: {
            type: "fetch_agents_response",
            payload: {
              requestId: frame.message.requestId,
              entries: [{ agent: remoteAgent, project: projectPlacement }],
              pageInfo: { nextCursor: null, prevCursor: null, hasMore: true, totalCount: 42 },
            },
          },
        }),
      });
      return;
    }
    baseSend(data);
  };
  const client = new DaemonClient({
    url: "ws://modern-discovery.test",
    clientId: "modern-discovery-test",
    webSocketFactory: () => socket,
    reconnect: { enabled: false },
  });
  clients.push(client);
  await client.connect();

  const listedWorkspaces = await resolverFor(client, null).use("srv_modern", (host) =>
    host.listWorkspaces({ query: "remote", cwd: "~/repo", limit: 10 }, {} as never),
  );
  expect(socket.requests.find((r) => r.type === "fetch_workspaces_request")).toMatchObject({
    filter: { query: "remote", cwd: "~/repo" },
    page: { limit: 10 },
  });
  expect(listedWorkspaces.structuredContent).toEqual({
    workspaces: [
      {
        workspaceId: "wks_remote_1",
        projectId: "project_older",
        project: "Older",
        name: "feat/remote",
        branch: "feat/remote",
        cwd: "/repo/modern/sub",
        isolation: "worktree",
        updatedAt: "2026-05-16T02:00:00.000Z",
        hasMetadata: true,
      },
    ],
    totalCount: 25,
    hasMore: true,
  });

  const inspected = await resolverFor(client, null).use("srv_modern", (host) =>
    host.inspectWorkspace({ workspaceId: "wks_remote_1" }, {} as never),
  );
  expect(socket.requests.find((r) => r.type === "fetch_workspace_request")).toMatchObject({
    workspaceId: "wks_remote_1",
  });
  expect(inspected.structuredContent).toMatchObject({
    workspaceId: "wks_remote_1",
    baseBranch: "origin/main",
    metadata: { issues: ["#99"] },
    labels: ["priority"],
  });

  const listedAgents = await resolverFor(client, null).use("srv_modern", (host) =>
    host.listAgents(
      { query: "Relay", workspaceId: "wks_remote_1", cwd: "~/repo", limit: 5 },
      {} as never,
    ),
  );
  expect(socket.requests.find((r) => r.type === "fetch_agents_request")).toMatchObject({
    order: "attention",
    filter: {
      query: "Relay",
      workspaceId: "wks_remote_1",
      cwd: "~/repo",
      includeArchived: false,
    },
    page: { limit: 5 },
  });
  expect(listedAgents.structuredContent).toEqual({
    agents: [
      {
        agentId: "ag_remote_1",
        title: "Relay Lead",
        status: "running",
        provider: "codex/gpt-5.4",
        workspaceId: "wks_remote_1",
        cwd: "/repo/modern/sub",
        updatedAt: "2026-05-16T01:00:00.000Z",
        requiresAttention: true,
        attentionReason: "permission",
        labels: { role: "lead" },
      },
    ],
    totalCount: 42,
    hasMore: true,
  });
});

test("older remote daemon fallback pages past 200 items and applies local filtering and sorting", async () => {
  const socket = new OlderHostSocket();
  const baseSend = socket.send.bind(socket);
  const allWorkspaces = Array.from({ length: 220 }, (_, i) => ({
    ...workspace,
    id: `wks_${String(i).padStart(3, "0")}`,
    name: i === 215 ? "target-needle" : `ws-${i}`,
    workspaceDirectory: i === 215 ? "/repo/needle" : "/repo/other",
    updatedAt: new Date(Date.UTC(2026, 4, 1, 0, i)).toISOString(),
  }));
  const allAgents = Array.from({ length: 220 }, (_, i) => ({
    id: `ag_${String(i).padStart(3, "0")}`,
    provider: "claude",
    cwd: i === 215 ? "/repo/needle" : "/repo/other",
    workspaceId: i === 215 ? "wks_215" : "wks_000",
    model: "claude-sonnet-4-6",
    thinkingOptionId: null,
    effectiveThinkingOptionId: null,
    createdAt: "2026-05-01T00:00:00.000Z",
    updatedAt: new Date(Date.UTC(2026, 4, 1, 0, i)).toISOString(),
    lastUserMessageAt: null,
    status: i === 215 ? "running" : "idle",
    activeTurn: null,
    capabilities: {
      supportsStreaming: false,
      supportsSessionPersistence: false,
      supportsSessionListing: false,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: false,
      supportsNewProviderCapability: false,
    },
    currentModeId: null,
    availableModes: [],
    controls: [],
    pendingPermissions: [],
    persistence: null,
    title: i === 215 ? "Needle Agent" : `Agent ${i}`,
    labels: i === 215 ? { "paseo.open-agent-tab.c1": "true", env: "prod" } : {},
    archivedAt: null,
    requiresAttention: false,
    attentionReason: null,
    attentionTimestamp: null,
  }));
  socket.send = (data: string) => {
    const frame = JSON.parse(data);
    if (frame.type === "session" && frame.message.type === "fetch_workspaces_request") {
      socket.requests.push(frame.message);
      const cursor = frame.message.page?.cursor;
      const start = cursor ? Number(cursor) : 0;
      const slice = allWorkspaces.slice(start, start + 200);
      const nextCursor = start + 200 < allWorkspaces.length ? String(start + 200) : null;
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: {
            type: "fetch_workspaces_response",
            payload: {
              requestId: frame.message.requestId,
              entries: slice,
              pageInfo: { nextCursor, prevCursor: null, hasMore: nextCursor !== null },
            },
          },
        }),
      });
      return;
    }
    if (frame.type === "session" && frame.message.type === "fetch_agents_request") {
      socket.requests.push(frame.message);
      const cursor = frame.message.page?.cursor;
      const start = cursor ? Number(cursor) : 0;
      const slice = allAgents.slice(start, start + 200).map((agent) => ({
        agent,
        project: {
          projectKey: "project_older",
          projectName: "Older",
          workspaceName: "target-needle",
          checkout: {
            cwd: agent.cwd,
            isGit: false,
            currentBranch: null,
            remoteUrl: null,
            worktreeRoot: null,
            isPaseoOwnedWorktree: false,
            mainRepoRoot: null,
          },
        },
      }));
      const nextCursor = start + 200 < allAgents.length ? String(start + 200) : null;
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: {
            type: "fetch_agents_response",
            payload: {
              requestId: frame.message.requestId,
              entries: slice,
              pageInfo: { nextCursor, prevCursor: null, hasMore: nextCursor !== null },
            },
          },
        }),
      });
      return;
    }
    baseSend(data);
  };
  const client = new DaemonClient({
    url: "ws://older-paged.test",
    clientId: "older-paged-test",
    webSocketFactory: () => socket,
    reconnect: { enabled: false },
  });
  clients.push(client);
  await client.connect();

  const wsResult = await resolverFor(client, null).use("srv_older", (host) =>
    host.listWorkspaces({ cwd: "/repo/needle", query: "needle", limit: 10 }, {} as never),
  );
  expect(wsResult.structuredContent).toMatchObject({
    totalCount: 1,
    hasMore: false,
    workspaces: [expect.objectContaining({ workspaceId: "wks_215" })],
  });

  const inspected = await resolverFor(client, null).use("srv_older", (host) =>
    host.inspectWorkspace({ workspaceId: "wks_215" }, {} as never),
  );
  expect(inspected.structuredContent).toMatchObject({
    workspaceId: "wks_215",
    name: "target-needle",
  });

  const agResult = await resolverFor(client, null).use("srv_older", (host) =>
    host.listAgents({ workspaceId: "wks_215", query: "Needle", limit: 10 }, {} as never),
  );
  expect(agResult.structuredContent).toEqual({
    totalCount: 1,
    hasMore: false,
    agents: [
      expect.objectContaining({
        agentId: "ag_215",
        workspaceId: "wks_215",
        provider: "claude/claude-sonnet-4-6",
        labels: { env: "prod" },
      }),
    ],
  });

  await expect(
    resolverFor(client, null).use("srv_older", (host) =>
      host.listWorkspaces({ cwd: "~/dev" }, {} as never),
    ),
  ).rejects.toThrow(/absolute path|discoveryQuery/i);

  await expect(
    resolverFor(client, null).use("srv_older", (host) =>
      host.listAgents({ cwd: "~/dev" }, {} as never),
    ),
  ).rejects.toThrow(/absolute path|discoveryQuery/i);
});

test("older remote daemon fallback finds background workspace on exact ID query without leaking other background rows", async () => {
  const socket = new OlderHostSocket();
  const baseSend = socket.send.bind(socket);
  const allWorkspaces = [
    ...Array.from({ length: 205 }, (_, i) => ({
      ...workspace,
      id: `wks_vis_${i}`,
      name: `visible-${i}`,
      background: false,
      updatedAt: new Date(Date.UTC(2026, 4, 1, 0, i)).toISOString(),
    })),
    {
      ...workspace,
      id: "wks_bg_target",
      name: "secret-bg-needle",
      background: true,
      updatedAt: "2026-05-02T00:00:00.000Z",
    },
    {
      ...workspace,
      id: "wks_bg_other",
      name: "other-bg-row",
      background: true,
      updatedAt: "2026-05-02T00:01:00.000Z",
    },
  ];
  socket.send = (data: string) => {
    const frame = JSON.parse(data);
    if (frame.type === "session" && frame.message.type === "fetch_workspaces_request") {
      socket.requests.push(frame.message);
      const includeBackground =
        frame.message.includeBackground === true ||
        frame.message.filter?.includeBackground === true;
      const visible = includeBackground
        ? allWorkspaces
        : allWorkspaces.filter((entry) => entry.background !== true);
      const start = frame.message.page?.cursor ? Number(frame.message.page.cursor) : 0;
      const slice = visible.slice(start, start + 200);
      const nextCursor = start + 200 < visible.length ? String(start + 200) : null;
      socket.onmessage?.({
        data: JSON.stringify({
          type: "session",
          message: {
            type: "fetch_workspaces_response",
            payload: {
              requestId: frame.message.requestId,
              entries: slice,
              pageInfo: { nextCursor, prevCursor: null, hasMore: nextCursor !== null },
            },
          },
        }),
      });
      return;
    }
    baseSend(data);
  };
  const client = new DaemonClient({
    url: "ws://older-bg-id.test",
    clientId: "older-bg-id-test",
    webSocketFactory: () => socket,
    reconnect: { enabled: false },
  });
  clients.push(client);
  await client.connect();

  const exactMatch = await resolverFor(client, null).use("srv_older", (host) =>
    host.listWorkspaces({ query: "wks_bg_target" }, {} as never),
  );
  expect(exactMatch.structuredContent).toEqual({
    totalCount: 1,
    hasMore: false,
    workspaces: [
      expect.objectContaining({
        workspaceId: "wks_bg_target",
        background: true,
      }),
    ],
  });

  const nonExactMatch = await resolverFor(client, null).use("srv_older", (host) =>
    host.listWorkspaces({ query: "secret-bg-needle" }, {} as never),
  );
  expect(nonExactMatch.structuredContent).toEqual({
    totalCount: 0,
    hasMore: false,
    workspaces: [],
  });
});

test("older remote host without backgroundWorkspaces succeeds on query searches without includeBackground", async () => {
  const { client, socket } = await connectCompatDiscoveryHost({
    serverId: "srv_very_old",
    features: {
      providerUsageList: true,
      providersSnapshotCwd: true,
      ownedSubscriptions: true,
    },
  });

  const result = await resolverFor(client, null).use("srv_very_old", (host) =>
    host.listWorkspaces({ query: "older" }, {} as never),
  );
  expect(result.structuredContent).toEqual({
    totalCount: 1,
    hasMore: false,
    workspaces: [expect.objectContaining({ workspaceId: "workspace_older" })],
  });
  expect(socket.requests[0]).not.toHaveProperty("includeBackground", true);

  await expect(
    resolverFor(client, null).use("srv_very_old", (host) =>
      host.listWorkspaces({ query: "older", includeBackground: true }, {} as never),
    ),
  ).rejects.toThrow(/background workspaces/i);
});

test("older remote Windows daemon matches drive and UNC paths regardless of caller platform", async () => {
  const { client } = await connectCompatDiscoveryHost({
    workspaces: [
      {
        ...workspace,
        id: "wks_win_1",
        projectId: "proj_win",
        projectRootPath: "c:\\dev\\repo",
        workspaceDirectory: "c:\\dev\\repo",
        name: "win-repo",
      },
      {
        ...workspace,
        id: "wks_unc_1",
        projectId: "proj_unc",
        projectRootPath: "\\\\server\\share\\repo",
        workspaceDirectory: "\\\\server\\share\\repo",
        name: "unc-repo",
      },
    ],
    agents: [
      makeCompatAgentRecord({
        id: "ag_win_1",
        cwd: "c:\\dev\\repo",
        workspaceId: "wks_win_1",
        title: "Windows Agent",
      }),
      makeCompatAgentRecord({
        id: "ag_unc_1",
        cwd: "\\\\server\\share\\repo",
        workspaceId: "wks_unc_1",
        title: "UNC Agent",
      }),
    ],
  });

  const wsResult = await resolverFor(client, null).use("srv_older", (host) =>
    host.listWorkspaces({ cwd: "C:\\Dev" }, {} as never),
  );
  expect(wsResult.structuredContent).toEqual({
    totalCount: 1,
    hasMore: false,
    workspaces: [expect.objectContaining({ workspaceId: "wks_win_1" })],
  });

  const uncWsResult = await resolverFor(client, null).use("srv_older", (host) =>
    host.listWorkspaces({ cwd: "//server/share" }, {} as never),
  );
  expect(uncWsResult.structuredContent).toEqual({
    totalCount: 1,
    hasMore: false,
    workspaces: [expect.objectContaining({ workspaceId: "wks_unc_1" })],
  });

  const agResult = await resolverFor(client, null).use("srv_older", (host) =>
    host.listAgents({ cwd: "C:\\Dev" }, {} as never),
  );
  expect(agResult.structuredContent).toEqual({
    totalCount: 1,
    hasMore: false,
    agents: [expect.objectContaining({ agentId: "ag_win_1" })],
  });

  const uncAgResult = await resolverFor(client, null).use("srv_older", (host) =>
    host.listAgents({ cwd: "//server/share" }, {} as never),
  );
  expect(uncAgResult.structuredContent).toEqual({
    totalCount: 1,
    hasMore: false,
    agents: [expect.objectContaining({ agentId: "ag_unc_1" })],
  });
});

test("older remote POSIX daemon preserves case and backslashes regardless of caller platform", async () => {
  const { client } = await connectCompatDiscoveryHost({
    workspaces: [
      {
        ...workspace,
        id: "wks_lower",
        projectId: "proj_posix",
        projectRootPath: "/home/alice/repo",
        workspaceDirectory: "/home/alice/repo",
        name: "alice-repo",
      },
      {
        ...workspace,
        id: "wks_slash",
        projectId: "proj_posix",
        projectRootPath: "/projects/repo\\archive",
        workspaceDirectory: "/projects/repo\\archive",
        name: "backslash-repo",
      },
    ],
    agents: [
      makeCompatAgentRecord({
        id: "ag_lower",
        cwd: "/home/alice/repo",
        workspaceId: "wks_lower",
        title: "POSIX Agent",
      }),
    ],
  });

  const wrongCaseWs = await resolverFor(client, null).use("srv_older", (host) =>
    host.listWorkspaces({ cwd: "/home/Alice/repo" }, {} as never),
  );
  expect(wrongCaseWs.structuredContent).toEqual({
    totalCount: 0,
    hasMore: false,
    workspaces: [],
  });

  const backslashSiblingWs = await resolverFor(client, null).use("srv_older", (host) =>
    host.listWorkspaces({ cwd: "/projects/repo" }, {} as never),
  );
  expect(backslashSiblingWs.structuredContent).toEqual({
    totalCount: 0,
    hasMore: false,
    workspaces: [],
  });

  const wrongCaseAg = await resolverFor(client, null).use("srv_older", (host) =>
    host.listAgents({ cwd: "/home/Alice/repo" }, {} as never),
  );
  expect(wrongCaseAg.structuredContent).toEqual({
    totalCount: 0,
    hasMore: false,
    agents: [],
  });

  const exactAg = await resolverFor(client, null).use("srv_older", (host) =>
    host.listAgents({ cwd: "/home/alice/repo" }, {} as never),
  );
  expect(exactAg.structuredContent).toEqual({
    totalCount: 1,
    hasMore: false,
    agents: [expect.objectContaining({ agentId: "ag_lower" })],
  });
});

test("routed host client advertises projectless_workspaces and rounds-trip isolation managed", async () => {
  const hellos: Array<Record<string, unknown>> = [];
  const workspacesOnRemote: Array<Record<string, unknown>> = [];
  const agentsOnRemote: Array<Record<string, unknown>> = [];
  const makeRemoteRoute = () => {
    const messageListeners = new Set<(data: Uint8Array) => void>();
    const closeListeners = new Set<(event: { code: number; reason: string }) => void>();
    const reply = (message: object) => {
      const bytes = new TextEncoder().encode(JSON.stringify({ type: "session", message }));
      for (const listener of messageListeners) {
        listener(bytes);
      }
    };
    return {
      send(data: Uint8Array) {
        const frame = JSON.parse(new TextDecoder().decode(data)) as {
          type: string;
          capabilities?: Record<string, unknown>;
          message?: Record<string, unknown>;
        };
        if (frame.type === "hello") {
          hellos.push(frame.capabilities ?? {});
          reply({
            type: "status",
            payload: {
              status: "server_info",
              serverId: "srv_modern_projectless",
              hostname: null,
              version: null,
              features: {
                ownedSubscriptions: true,
                discoveryQuery: true,
                projectlessWorkspaces: true,
              },
            },
          });
          return;
        }
        if (frame.type !== "session" || !frame.message) return;
        const msg = frame.message;
        const supportsProjectless = hellos.at(-1)?.projectless_workspaces === true;
        if (msg.type === "workspace.create.request") {
          const source = msg.source as { kind: string };
          if (source.kind === "managed_directory") {
            const created = {
              id: "wks_managed_remote_1",
              projectId: null,
              projectDisplayName: null,
              projectRootPath: null,
              workspaceDirectory: "/remote/paseo/workspaces/wks_managed_remote_1",
              projectKind: null,
              workspaceKind: "directory",
              name: (msg.title as string | undefined) ?? "New workspace",
              title: (msg.title as string | undefined) ?? null,
              archivingAt: null,
              status: "done",
              statusEnteredAt: null,
              activityAt: null,
              updatedAt: "2026-07-01T00:00:00.000Z",
              createdAt: "2026-07-01T00:00:00.000Z",
              lastUserMessageAt: null,
              diffStat: { additions: 0, deletions: 0 },
              scripts: [],
              labels: [],
              metadata: {},
              gitRuntime: null,
              githubRuntime: null,
            };
            workspacesOnRemote.push(created);
            agentsOnRemote.push({
              agent: {
                ...makeCompatAgentRecord({
                  id: "ag_managed_remote_1",
                  cwd: created.workspaceDirectory,
                  workspaceId: created.id,
                  title: "Remote task",
                }),
                provider: "codex",
                model: "gpt-5.4",
              },
              project: null,
            });
            reply({
              type: "workspace.create.response",
              payload: {
                requestId: msg.requestId,
                workspace: created,
                error: null,
                setupTerminalId: null,
              },
            });
          }
          return;
        }
        if (msg.type === "fetch_workspaces_request") {
          reply({
            type: "fetch_workspaces_response",
            payload: {
              requestId: msg.requestId,
              entries: supportsProjectless
                ? workspacesOnRemote
                : workspacesOnRemote.filter((w) => w.projectId !== null),
              pageInfo: {
                ...emptyPage,
                totalCount: supportsProjectless ? workspacesOnRemote.length : 0,
              },
            },
          });
          return;
        }
        if (msg.type === "fetch_workspace_request") {
          const found =
            (supportsProjectless
              ? workspacesOnRemote.find((w) => w.id === msg.workspaceId)
              : undefined) ?? null;
          reply({
            type: "fetch_workspace_response",
            payload: { requestId: msg.requestId, workspace: found, error: null },
          });
          return;
        }
        if (msg.type === "fetch_agents_request") {
          reply({
            type: "fetch_agents_response",
            payload: {
              requestId: msg.requestId,
              entries: supportsProjectless
                ? agentsOnRemote
                : agentsOnRemote.filter((e) => e.project !== null),
              pageInfo: {
                ...emptyPage,
                totalCount: supportsProjectless ? agentsOnRemote.length : 0,
              },
            },
          });
        }
      },
      close() {
        for (const listener of closeListeners) {
          listener({ code: 1000, reason: "closed" });
        }
      },
      onMessage(listener: (data: Uint8Array) => void) {
        messageListeners.add(listener);
        return () => {
          messageListeners.delete(listener);
        };
      },
      onClose(listener: (event: { code: number; reason: string }) => void) {
        closeListeners.add(listener);
        return () => {
          closeListeners.delete(listener);
        };
      },
    };
  };

  const toolHosts = createToolHosts({
    list: async () => ({
      self: { serverId: "origin", label: "Origin" },
      hosts: [{ serverId: "srv_modern_projectless", label: "Remote", status: "connected" }],
    }),
    openRoute: async ({ frame, ended }) => {
      const route = makeRemoteRoute();
      const unsubMsg = route.onMessage((bytes) => frame(new TextDecoder().decode(bytes)));
      const unsubClose = route.onClose((ev) => ended(ev.code, ev.reason));
      return {
        send: (data: Uint8Array | string) =>
          route.send(typeof data === "string" ? new TextEncoder().encode(data) : data),
        close: () => {
          unsubMsg();
          unsubClose();
          route.close();
        },
      };
    },
  } as never);

  const routedResolver = createHostResolver({
    serverId: "origin",
    caller: () => null,
    callerPolicy: { assertMutableLabels() {} },
    local: {} as HostOperations,
    hosts: () => toolHosts,
  });

  const created = await routedResolver.use("srv_modern_projectless", (host) =>
    host.createWorkspace({ isolation: "managed", title: "Remote standalone" }, {} as never),
  );
  expect(hellos.at(-1)?.projectless_workspaces).toBe(true);
  expect(created.structuredContent).toMatchObject({
    workspaceId: "wks_managed_remote_1",
    projectId: null,
    isolation: "managed",
  });

  const listed = await routedResolver.use("srv_modern_projectless", (host) =>
    host.listWorkspaces({}, {} as never),
  );
  expect(listed.structuredContent).toMatchObject({
    totalCount: 1,
    workspaces: [
      {
        workspaceId: "wks_managed_remote_1",
        projectId: null,
        project: null,
        isolation: "managed",
      },
    ],
  });

  const inspected = await routedResolver.use("srv_modern_projectless", (host) =>
    host.inspectWorkspace({ workspaceId: "wks_managed_remote_1" }, {} as never),
  );
  expect(inspected.structuredContent).toMatchObject({
    workspaceId: "wks_managed_remote_1",
    projectId: null,
    isolation: "managed",
  });

  const listedAgents = await routedResolver.use("srv_modern_projectless", (host) =>
    host.listAgents({ workspaceId: "wks_managed_remote_1" }, {} as never),
  );
  expect(listedAgents.structuredContent).toMatchObject({
    totalCount: 1,
    agents: [{ agentId: "ag_managed_remote_1", workspaceId: "wks_managed_remote_1" }],
  });
});

test.each([
  { callerCanSteer: true, expected: "Do not poll for status", forbidden: "current turn ends" },
  { callerCanSteer: false, expected: "current turn ends", forbidden: "Do not poll for status" },
])(
  "a remote send tells a subscribed caller who can steer: $callerCanSteer how to wait",
  async ({ callerCanSteer, expected, forbidden }) => {
    const hostClient = {
      fetchAgent: async () => ({ agent: { id: "remote-agent", status: "running" } }),
      sendMessage: async () => ({ deliveryStatus: "queued", guidance: "Queued." }),
    } as unknown as DaemonClient;

    const response = await resolverFor(hostClient, visibleCodexCaller).use("srv_older", (host) =>
      host.sendPrompt(
        { agentId: "remote-agent", prompt: "Follow up" },
        { remoteCaller: { canSteer: callerCanSteer, isSubscribed: () => true } },
      ),
    );

    const guidance = (response.structuredContent as { guidance: string }).guidance;
    expect(guidance).toContain(expected);
    expect(guidance).not.toContain(forbidden);
  },
);

function remoteObservationHarness(
  options: {
    holdTimelineSubscription?: boolean;
    holdFetchAgent?: boolean;
    agent?: Record<string, unknown>;
    waitForFinishResponse?: {
      status: "idle" | "error" | "permission" | "timeout";
      final: Record<string, unknown> | null;
      error: string | null;
      lastMessage: string | null;
    };
    timelinePages?: Record<
      string,
      {
        entries: Array<{ seq: number; turnId?: string; item: Record<string, unknown> }>;
        hasOlder: boolean;
        startCursor: { epoch: string; seq: number } | null;
      }
    >;
  } = {},
) {
  const holdTimelineSubscription = options.holdTimelineSubscription ?? false;
  let directoryReads = 0;
  const unexpectedLocal = () => {
    throw new Error("Unexpected local observation");
  };
  let hostStatus: "online" | "offline" | "connecting" | "removed" = "online";
  let dropRoute: () => void = () => {};
  let pushFrame: (message: object) => void = () => {};
  interface FetchAgentHandle {
    resolve: (agent: Record<string, unknown> | null) => void;
  }
  const arrivedFetchAgents: FetchAgentHandle[] = [];
  const fetchAgentWaiters: Array<(handle: FetchAgentHandle) => void> = [];
  const sentMessages: Array<Record<string, unknown>> = [];
  const timelineRequested = Promise.withResolvers<void>();
  const currentAgent: Record<string, unknown> = options.agent ?? {
    ...makeCompatAgentRecord({ id: "ag_remote_1", title: "Remote Worker" }),
    lastSettledTurnId: null,
  };

  const toolHosts = createToolHosts(
    {
      list: async () => {
        directoryReads++;
        return {
          self: { serverId: "origin", label: "Origin" },
          hosts:
            hostStatus === "removed"
              ? []
              : [
                  {
                    registrationId: "remote",
                    serverId: "srv_remote",
                    status: hostStatus,
                    label: null,
                    source: { id: "manual", key: "remote" },
                    metadata: {},
                    enabled: true,
                    targetDescription: "Remote",
                    lastOnlineAt: null,
                    nextRetryAt: null,
                    error: null,
                  },
                ],
        };
      },
      openRoute: async ({ frame, ended }) => {
        let closed = false;
        const reply = (message: object) => {
          if (!closed) void frame(JSON.stringify({ type: "session", message }));
        };
        pushFrame = reply;
        dropRoute = () => {
          if (closed) return;
          closed = true;
          ended("host_offline", "Host srv_remote disconnected");
        };
        return {
          send(data: string | Uint8Array) {
            if (closed) return;
            const envelope = JSON.parse(
              typeof data === "string" ? data : new TextDecoder().decode(data),
            ) as { type: string; message?: Record<string, unknown> };
            if (envelope.type === "hello") {
              reply(
                serverInfo("srv_remote", { ownedSubscriptions: true, backgroundWorkspaces: true }),
              );
              return;
            }
            const msg = envelope.message;
            if (!msg) return;
            sentMessages.push(msg);
            if (msg.type === "agent.timeline.set_subscription.request") {
              timelineRequested.resolve();
              if (!holdTimelineSubscription) {
                reply({
                  type: "agent.timeline.set_subscription.response",
                  payload: {
                    requestId: msg.requestId,
                    subscriptionId: "sub_timeline_1",
                    agentIds: msg.agentIds,
                  },
                });
              }
            } else if (msg.type === "fetch_agents_request") {
              reply(agentsResponse(msg.requestId, [], "sub_agents_1"));
            } else if (msg.type === "fetch_agent_request") {
              if (options.holdFetchAgent) {
                const handle: FetchAgentHandle = {
                  resolve: (agent) =>
                    reply({
                      type: "fetch_agent_response",
                      payload: { requestId: msg.requestId, agent, project: null, error: null },
                    }),
                };
                const waiter = fetchAgentWaiters.shift();
                if (waiter) waiter(handle);
                else arrivedFetchAgents.push(handle);
              } else {
                reply({
                  type: "fetch_agent_response",
                  payload: {
                    requestId: msg.requestId,
                    agent: currentAgent,
                    project: null,
                    error: null,
                  },
                });
              }
            } else if (msg.type === "fetch_agent_timeline_request") {
              const cursor = msg.cursor as { seq?: number } | undefined;
              const key = cursor?.seq !== undefined ? `before:${cursor.seq}` : "tail";
              const page = options.timelinePages?.[key] ?? {
                entries: [],
                hasOlder: false,
                startCursor: null,
              };
              reply({
                type: "fetch_agent_timeline_response",
                payload: {
                  requestId: msg.requestId,
                  agentId: msg.agentId,
                  agent: currentAgent,
                  direction: msg.direction ?? "tail",
                  projection: "projected",
                  epoch: "ep-1",
                  reset: false,
                  staleCursor: false,
                  gap: false,
                  window: { minSeq: 1, maxSeq: 10, nextSeq: 11 },
                  startCursor: page.startCursor,
                  endCursor: null,
                  hasOlder: page.hasOlder,
                  hasNewer: false,
                  entries: page.entries.map((entry) => {
                    const row: Record<string, unknown> = {
                      timestamp: "2026-05-01T00:00:00.000Z",
                      provider: "claude",
                      seqStart: entry.seq,
                      seqEnd: entry.seq,
                      sourceSeqRanges: [{ startSeq: entry.seq, endSeq: entry.seq }],
                      collapsed: [],
                      item: entry.item,
                    };
                    if (entry.turnId !== undefined) row.turnId = entry.turnId;
                    return row;
                  }),
                  error: null,
                },
              });
            } else if (msg.type === "wait_for_finish_request") {
              reply({
                type: "wait_for_finish_response",
                payload: {
                  requestId: msg.requestId,
                  ...(options.waitForFinishResponse ?? {
                    status: "idle",
                    final: currentAgent,
                    error: null,
                    lastMessage: "Initial idle",
                  }),
                },
              });
            } else if (msg.type === "subscription.release.request") {
              reply({
                type: "subscription.release.response",
                payload: { requestId: msg.requestId, subscriptionId: msg.subscriptionId },
              });
            }
          },
          close() {
            closed = true;
          },
        };
      },
    },
    [],
  );

  return {
    resolver: createHostObservationResolver({
      serverId: "origin",
      local: {
        observe: unexpectedLocal,
      },
      hosts: () => toolHosts,
    }),
    directoryReads: () => directoryReads,
    sentMessages: () => sentMessages,
    timelineRequested: timelineRequested.promise,
    nextFetchAgent: (): Promise<FetchAgentHandle> => {
      const arrived = arrivedFetchAgents.shift();
      if (arrived) return Promise.resolve(arrived);
      return new Promise<FetchAgentHandle>((resolve) => {
        fetchAgentWaiters.push(resolve);
      });
    },
    setHostStatus: (next: typeof hostStatus) => {
      hostStatus = next;
    },
    pushFrame: (message: object) => pushFrame(message),
    pushUpsert: (agent: Record<string, unknown>) =>
      pushFrame({ type: "agent_update", payload: { kind: "upsert", agent } }),
    pushStream: (event: Record<string, unknown>, timestamp = "2026-05-01T00:00:00.000Z") =>
      pushFrame({
        type: "agent_stream",
        payload: { subscriptionId: "sub_timeline_1", agentId: "ag_remote_1", timestamp, event },
      }),
    dropRoute: () => dropRoute(),
  };
}

test.each([
  { status: "offline", reason: "unreachable" },
  { status: "connecting", reason: "connecting" },
  { status: "removed", reason: "removed" },
] as const)(
  "remote observation reports HostObservationError ($reason) when the routed connection drops after setup",
  async ({ status, reason }) => {
    const h = remoteObservationHarness();
    const lifetime = new AbortController();
    const errors: unknown[] = [];
    const firstError = Promise.withResolvers<unknown>();

    const error = await h.resolver.use(
      "srv_remote",
      async (host) => {
        const { current, release } = await host.observe(
          "ag_remote_1",
          () => {},
          lifetime.signal,
          (observed) => {
            errors.push(observed);
            firstError.resolve(observed);
          },
        );
        expect(current?.status).toBe("idle");
        h.setHostStatus(status);
        h.dropRoute();
        const result = await firstError.promise;
        await release();
        return result;
      },
      lifetime.signal,
    );

    expect(error).toBeInstanceOf(HostObservationError);
    expect(error).toMatchObject({ reason });
    expect(errors).toHaveLength(1);
    expect(h.sentMessages().map((m) => m.type)).not.toContain("wait_for_finish_request");
  },
);

test("remote observation forwards agent_update upserts when lastSettledTurnId changes without wait_for_finish probes", async () => {
  const sharedUpdatedAt = "2026-05-01T00:00:00.000Z";
  const baseAgent = {
    ...makeCompatAgentRecord({ id: "ag_remote_1", title: "Remote Worker" }),
    updatedAt: sharedUpdatedAt,
    lastSettledTurnId: "t0",
  };
  const h = remoteObservationHarness({ agent: baseAgent });
  const lifetime = new AbortController();
  const seen: Array<{ status?: string; lastSettledTurnId?: string | null }> = [];

  await h.resolver.use(
    "srv_remote",
    async (host) => {
      const { release } = await host.observe(
        "ag_remote_1",
        (snapshot) => {
          if (snapshot) {
            seen.push({
              status: snapshot.status,
              lastSettledTurnId: snapshot.lastSettledTurnId,
            });
          }
        },
        lifetime.signal,
        (error) => {
          throw error;
        },
      );

      // Two distinct turns sharing the exact same updatedAt timestamp must both forward.
      h.pushUpsert({
        ...baseAgent,
        status: "idle",
        updatedAt: sharedUpdatedAt,
        lastSettledTurnId: "t1",
      });
      h.pushUpsert({
        ...baseAgent,
        status: "idle",
        updatedAt: sharedUpdatedAt,
        lastSettledTurnId: "t1",
      });
      h.pushUpsert({
        ...baseAgent,
        status: "idle",
        updatedAt: sharedUpdatedAt,
        lastSettledTurnId: "t2",
      });

      await release();
    },
    lifetime.signal,
  );

  expect(seen).toEqual([
    { status: "idle", lastSettledTurnId: "t1" },
    { status: "idle", lastSettledTurnId: "t2" },
  ]);
  expect(h.sentMessages().map((m) => m.type)).not.toContain("wait_for_finish_request");
});

test("remote readTurnReply pages backward to read turn 1's reply even after turn 2 has appended newer rows", async () => {
  const h = remoteObservationHarness({
    timelinePages: {
      tail: {
        hasOlder: true,
        startCursor: { epoch: "ep-1", seq: 4 },
        entries: [
          { seq: 4, turnId: "t2", item: { type: "user_message", text: "Turn 2 prompt" } },
          { seq: 5, turnId: "t2", item: { type: "assistant_message", text: "Turn 2 reply" } },
        ],
      },
      "before:4": {
        hasOlder: false,
        startCursor: { epoch: "ep-1", seq: 1 },
        entries: [
          { seq: 1, turnId: "t1", item: { type: "user_message", text: "Turn 1 prompt" } },
          {
            seq: 2,
            turnId: "t1",
            item: { type: "assistant_message", messageId: "m1", text: "Turn 1 " },
          },
          {
            seq: 3,
            turnId: "t1",
            item: { type: "assistant_message", messageId: "m1", text: "reply" },
          },
        ],
      },
    },
  });
  const lifetime = new AbortController();

  const replies = await h.resolver.use(
    "srv_remote",
    async (host) => {
      const { readTurnReply, release } = await host.observe(
        "ag_remote_1",
        () => {},
        lifetime.signal,
        (error) => {
          throw error;
        },
      );
      try {
        return {
          turn1: await readTurnReply("t1", lifetime.signal),
          turn2: await readTurnReply("t2", lifetime.signal),
        };
      } finally {
        await release();
      }
    },
    lifetime.signal,
  );

  expect(replies).toEqual({
    turn1: "Turn 1 reply",
    turn2: "Turn 2 reply",
  });
});

test("remote observation drops a permission_requested whose permission_resolved arrives while fetchAgent is in flight", async () => {
  const h = remoteObservationHarness({ holdFetchAgent: true });
  const lifetime = new AbortController();
  const forwarded: Array<{ eventType?: string; requestId?: string }> = [];
  const sentinelForwarded = Promise.withResolvers<void>();

  await h.resolver.use(
    "srv_remote",
    async (host) => {
      const observing = host.observe(
        "ag_remote_1",
        (_snapshot, event) => {
          let requestId: string | undefined;
          if (event?.type === "permission_requested") requestId = event.request.id;
          else if (event?.type === "permission_resolved") requestId = event.requestId;
          forwarded.push({ eventType: event?.type, requestId });
          if (requestId === "perm-after-1") sentinelForwarded.resolve();
        },
        lifetime.signal,
        (error) => {
          throw error;
        },
      );

      // Resolve initial mode-detection fetchAgent, then wait for timeline subscription + current fetch.
      const probeFetch = await h.nextFetchAgent();
      probeFetch.resolve({
        ...makeCompatAgentRecord({ id: "ag_remote_1", title: "Remote Worker" }),
        status: "running",
        lastSettledTurnId: null,
      });
      await h.timelineRequested;
      const currentFetch = await h.nextFetchAgent();

      // No cached snapshot yet (current fetch is still in flight): permission_requested triggers an async fetchAgent.
      h.pushStream({
        type: "permission_requested",
        provider: "claude",
        request: { id: "perm-race-1", provider: "claude", name: "Bash", kind: "tool", input: {} },
      });
      const perm1Fetch = await h.nextFetchAgent();

      // User resolves the permission before fetchAgent returns.
      h.pushStream(
        {
          type: "permission_resolved",
          provider: "claude",
          requestId: "perm-race-1",
          resolution: { behavior: "allow" },
        },
        "2026-05-01T00:00:01.000Z",
      );

      // Queue a second live permission_requested as a deterministic FIFO checkpoint.
      const nextRequest = {
        id: "perm-after-1",
        provider: "claude",
        name: "Read",
        kind: "tool",
        input: {},
      };
      h.pushStream(
        { type: "permission_requested", provider: "claude", request: nextRequest },
        "2026-05-01T00:00:02.000Z",
      );
      const perm2Fetch = await h.nextFetchAgent();

      // Resolve step-3 current fetch (still running, no permissions), then resolve the stale first
      // permission fetch (must be dropped), then resolve the second permission fetch.
      currentFetch.resolve({
        ...makeCompatAgentRecord({ id: "ag_remote_1", title: "Remote Worker" }),
        status: "running",
        lastSettledTurnId: null,
      });
      const { release } = await observing;
      perm1Fetch.resolve({
        ...makeCompatAgentRecord({ id: "ag_remote_1", title: "Remote Worker" }),
        lastSettledTurnId: null,
        pendingPermissions: [
          {
            id: "perm-race-1",
            provider: "claude",
            name: "Bash",
            kind: "tool",
            input: {},
          },
        ],
      });
      perm2Fetch.resolve({
        ...makeCompatAgentRecord({ id: "ag_remote_1", title: "Remote Worker" }),
        lastSettledTurnId: null,
        pendingPermissions: [nextRequest],
      });
      await sentinelForwarded.promise;

      await release();
    },
    lifetime.signal,
  );

  expect(forwarded).toEqual([
    { eventType: "permission_resolved", requestId: "perm-race-1" },
    { eventType: "permission_requested", requestId: "perm-after-1" },
  ]);
});

test("remote observation preserves ingress order when a live turn_started arrives while a terminal fetchAgent is pending", async () => {
  const h = remoteObservationHarness({ holdFetchAgent: true });
  const lifetime = new AbortController();
  const forwarded: Array<{
    eventType?: string;
    turnId?: string;
    snapshotSettledTurnId?: string | null;
  }> = [];
  const turn2Started = Promise.withResolvers<void>();

  await h.resolver.use(
    "srv_remote",
    async (host) => {
      const observing = host.observe(
        "ag_remote_1",
        (snapshot, event) => {
          const turnId = event && "turnId" in event ? event.turnId : undefined;
          forwarded.push({
            eventType: event?.type,
            turnId,
            snapshotSettledTurnId: snapshot?.lastSettledTurnId,
          });
          if (event?.type === "turn_started" && turnId === "t2") turn2Started.resolve();
        },
        lifetime.signal,
        (error) => {
          throw error;
        },
      );

      const probeFetch = await h.nextFetchAgent();
      probeFetch.resolve({
        ...makeCompatAgentRecord({ id: "ag_remote_1", title: "Remote Worker" }),
        status: "running",
        lastSettledTurnId: null,
      });
      await h.timelineRequested;
      const currentFetch = await h.nextFetchAgent();
      currentFetch.resolve({
        ...makeCompatAgentRecord({ id: "ag_remote_1", title: "Remote Worker" }),
        status: "running",
        lastSettledTurnId: null,
      });
      const { release } = await observing;

      // Turn 1 completes without a matching cached snapshot -> starts async fetchAgent.
      h.pushStream({ type: "turn_completed", provider: "claude", turnId: "t1" });
      const terminalFetch = await h.nextFetchAgent();

      // While Turn 1's fetch is held open, Turn 2 starts -> MUST NOT overtake Turn 1!
      h.pushStream(
        { type: "turn_started", provider: "claude", turnId: "t2" },
        "2026-05-01T00:00:01.000Z",
      );
      expect(forwarded).toEqual([]);

      // Resolving Turn 1's fetch delivers Turn 1 first, followed immediately by Turn 2 start.
      terminalFetch.resolve({
        ...makeCompatAgentRecord({ id: "ag_remote_1", title: "Remote Worker" }),
        status: "idle",
        lastSettledTurnId: "t1",
      });
      await turn2Started.promise;
      await release();
    },
    lifetime.signal,
  );

  expect(forwarded).toEqual([
    { eventType: "turn_completed", turnId: "t1", snapshotSettledTurnId: "t1" },
    { eventType: "turn_started", turnId: "t2", snapshotSettledTurnId: undefined },
  ]);
});

test("remote observation rejects when the routed connection drops during subscription bootstrap", async () => {
  const h = remoteObservationHarness({ holdTimelineSubscription: true });
  const lifetime = new AbortController();

  const outcome = await h.resolver.use(
    "srv_remote",
    async (host) => {
      const observing = host.observe(
        "ag_remote_1",
        () => {},
        lifetime.signal,
        () => {},
      );
      await h.timelineRequested;
      h.setHostStatus("offline");
      h.dropRoute();
      return observing.catch((error: unknown) => error);
    },
    lifetime.signal,
  );

  expect(outcome).toBeInstanceOf(HostObservationError);
  expect(outcome).toMatchObject({ reason: "unreachable" });
});

test("remote observation does not report an error when aborted cleanly", async () => {
  const h = remoteObservationHarness();
  const lifetime = new AbortController();
  const errors: unknown[] = [];

  let readsBeforeAbort = 0;
  await h.resolver.use(
    "srv_remote",
    async (host) => {
      const { release } = await host.observe(
        "ag_remote_1",
        () => {},
        lifetime.signal,
        (error) => errors.push(error),
      );
      readsBeforeAbort = h.directoryReads();
      lifetime.abort();
      h.dropRoute();
      await release();
    },
    lifetime.signal,
  );

  expect(h.directoryReads()).toBe(readsBeforeAbort);
  expect(errors).toEqual([]);
});

test("legacy remote host idle rename bumps updatedAt while quiet without emitting a false finish", async () => {
  const legacyBase = makeCompatAgentRecord({
    id: "ag_remote_1",
    title: "Old Title",
    status: "idle",
  });
  legacyBase.updatedAt = "2026-05-01T00:01:00.000Z";
  delete (legacyBase as { lastSettledTurnId?: unknown }).lastSettledTurnId;

  const h = remoteObservationHarness({ agent: legacyBase });
  const lifetime = new AbortController();
  const forwarded: Array<{ status?: string; lastSettledTurnId?: string | null }> = [];

  await h.resolver.use(
    "srv_remote",
    async (host) => {
      const { current, release } = await host.observe(
        "ag_remote_1",
        (snapshot) => {
          if (snapshot) {
            forwarded.push({
              status: snapshot.status,
              lastSettledTurnId: snapshot.lastSettledTurnId,
            });
          }
        },
        lifetime.signal,
        (error) => {
          throw error;
        },
      );
      expect(current?.lastSettledTurnId).toBe("remote:2026-05-01T00:01:00.000Z");

      // Renaming an idle legacy agent bumps updatedAt while remaining quiet -> must NOT emit.
      h.pushUpsert({
        ...legacyBase,
        title: "Renamed While Idle",
        updatedAt: "2026-05-01T00:02:00.000Z",
      });

      // A genuine new active -> idle turn resets the quiet stamp and forwards once with the new stamp.
      h.pushUpsert({ ...legacyBase, status: "running", updatedAt: "2026-05-01T00:03:00.000Z" });
      h.pushUpsert({ ...legacyBase, status: "idle", updatedAt: "2026-05-01T00:04:00.000Z" });

      await release();
    },
    lifetime.signal,
  );

  expect(forwarded).toEqual([
    { status: "running", lastSettledTurnId: null },
    { status: "idle", lastSettledTurnId: "remote:2026-05-01T00:04:00.000Z" },
  ]);
});

test("legacy remote host quiet current reports running when bounded waitForFinish times out", async () => {
  const legacyIdle = makeCompatAgentRecord({
    id: "ag_remote_1",
    title: "Legacy Queued",
    status: "idle",
  });
  legacyIdle.updatedAt = "2026-05-01T00:01:00.000Z";
  delete (legacyIdle as { lastSettledTurnId?: unknown }).lastSettledTurnId;

  const h = remoteObservationHarness({
    agent: legacyIdle,
    waitForFinishResponse: {
      status: "timeout",
      final: null,
      error: null,
      lastMessage: null,
    },
  });
  const lifetime = new AbortController();

  await h.resolver.use(
    "srv_remote",
    async (host) => {
      const { current, release } = await host.observe(
        "ag_remote_1",
        () => {},
        lifetime.signal,
        (error) => {
          throw error;
        },
      );
      expect(current?.status).toBe("running");
      expect(current?.lastSettledTurnId).toBeNull();
      await release();
    },
    lifetime.signal,
  );

  expect(h.sentMessages().map((m) => m.type)).toContain("wait_for_finish_request");
});

test("remote observation aborts cleanly while initial bootstrap fetchAgent is still pending", async () => {
  const h = remoteObservationHarness({ holdFetchAgent: true });
  const lifetime = new AbortController();
  const errors: unknown[] = [];

  await h.resolver.use(
    "srv_remote",
    async (host) => {
      const observing = host.observe(
        "ag_remote_1",
        () => {},
        lifetime.signal,
        (error) => errors.push(error),
      );
      await h.nextFetchAgent();
      lifetime.abort(new DOMException("Aborted during bootstrap", "AbortError"));
      await expect(observing).rejects.toThrow();
    },
    new AbortController().signal,
  );

  expect(errors).toEqual([]);
});

test("legacy remote host strips start/tool turnIds, stamps quiet snapshots, and scopes readTurnReply per observation handle", async () => {
  const legacyRunning = {
    ...makeCompatAgentRecord({
      id: "ag_remote_1",
      title: "Legacy Worker",
    }),
    status: "running" as const,
    updatedAt: "2026-05-01T00:00:00.000Z",
  };
  delete (legacyRunning as { lastSettledTurnId?: unknown }).lastSettledTurnId;

  const h = remoteObservationHarness({
    agent: legacyRunning,
    timelinePages: {
      tail: {
        hasOlder: false,
        startCursor: { epoch: "ep-1", seq: 1 },
        entries: [
          {
            seq: 1,
            turnId: "prov-turn-1",
            item: { type: "assistant_message", text: "Turn 1 reply" },
          },
          {
            seq: 2,
            turnId: "prov-turn-2",
            item: { type: "assistant_message", text: "Turn 2 reply (newer)" },
          },
        ],
      },
    },
  });
  const lifetime = new AbortController();
  const seenEvents: Array<{ type?: string; turnId?: string; snapshotTurnId?: string | null }> = [];

  await h.resolver.use(
    "srv_remote",
    async (host) => {
      const first = await host.observe(
        "ag_remote_1",
        (snapshot, event) => {
          seenEvents.push({
            type: event?.type,
            turnId: event && "turnId" in event ? event.turnId : undefined,
            snapshotTurnId: snapshot?.lastSettledTurnId,
          });
        },
        lifetime.signal,
        (error) => {
          throw error;
        },
      );

      // Turn 1: start + tool_call turnIds must be stripped; quiet upsert stamps remote:<updatedAt>.
      h.pushStream(
        { type: "turn_started", provider: "claude", turnId: "prov-turn-1" },
        "2026-05-01T00:00:01.000Z",
      );
      h.pushStream(
        {
          type: "timeline",
          provider: "claude",
          turnId: "prov-turn-1",
          item: {
            type: "tool_call",
            callId: "c1",
            name: "Read",
            status: "completed",
            error: null,
            detail: { type: "unknown", input: null, output: null },
          },
        },
        "2026-05-01T00:00:02.000Z",
      );
      h.pushUpsert({ ...legacyRunning, status: "idle", updatedAt: "2026-05-01T00:01:00.000Z" });

      // Turn 2: completes AFTER Turn 1 so Turn 2 is newest in timeline.
      h.pushStream(
        { type: "turn_started", provider: "claude", turnId: "prov-turn-2" },
        "2026-05-01T00:02:00.000Z",
      );
      h.pushUpsert({ ...legacyRunning, status: "idle", updatedAt: "2026-05-01T00:02:30.000Z" });

      // Opening a second observation on the same host must NOT overwrite the first handle's stamp map.
      const second = await host.observe(
        "ag_remote_1",
        () => {},
        lifetime.signal,
        (error) => {
          throw error;
        },
      );

      // Reading Turn 1's stamp AFTER Turn 2 settled must return Turn 1's reply (not unscoped Turn 2).
      expect(await first.readTurnReply("remote:2026-05-01T00:01:00.000Z", lifetime.signal)).toBe(
        "Turn 1 reply",
      );
      expect(await first.readTurnReply("remote:2026-05-01T00:02:30.000Z", lifetime.signal)).toBe(
        "Turn 2 reply (newer)",
      );

      await second.release();
      await first.release();
    },
    lifetime.signal,
  );

  expect(seenEvents).toEqual([
    { type: "turn_started", turnId: undefined, snapshotTurnId: undefined },
    { type: "timeline", turnId: undefined, snapshotTurnId: undefined },
    {
      type: undefined,
      turnId: undefined,
      snapshotTurnId: "remote:2026-05-01T00:01:00.000Z",
    },
    { type: "turn_started", turnId: undefined, snapshotTurnId: undefined },
    {
      type: undefined,
      turnId: undefined,
      snapshotTurnId: "remote:2026-05-01T00:02:30.000Z",
    },
  ]);
});
