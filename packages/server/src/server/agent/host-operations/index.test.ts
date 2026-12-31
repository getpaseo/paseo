import { DaemonClient, DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import { afterEach, expect, test } from "vitest";
import { createRemoteHost } from "../test-utils/remote-host.js";
import { remoteRoute } from "../test-utils/remote-route.js";

import {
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

test("remote creation truncates long titles without splitting a surrogate pair", async () => {
  const { client, socket } = await olderHost();
  const prefix = "界".repeat(59);
  const creating = resolverFor(client, visibleCodexCaller).use("srv_older", (host) =>
    host.createAgent({ ...createArgs, title: prefix + "😀" }, {} as never),
  );
  creating.catch(() => {});

  expect(await socket.createRequest()).toMatchObject({ config: { title: prefix } });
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

test("remote sendPrompt relays disposition, refreshed running status, and post-attempt guidance without overwriting dispatched guidance", async () => {
  const hosts = createToolHosts(
    {
      list: async () => ({
        self: { serverId: "origin", label: "Origin" },
        hosts: [{ serverId: "srv_modern", label: "Modern", status: "connected" }],
      }),
      openRoute: remoteRoute(
        {
          agentMessageProvenance: true,
          agentMessageBatching: true,
          agentActiveTurnBehaviors: true,
        },
        (msg, reply) => {
          if (msg.type === "fetch_agent_request") {
            reply({
              type: "fetch_agent_response",
              payload: {
                requestId: msg.requestId,
                agent: makeCompatAgentRecord({ id: "remote-agent" }),
                error: null,
              },
            });
            return;
          }
          if (msg.type === "send_agent_message_request") {
            reply({
              type: "send_agent_message_response",
              payload: {
                requestId: msg.requestId,
                agentId: "remote-agent",
                accepted: true,
                disposition: "steered",
                messageId: "msg-remote-1",
                activeTurnBehavior: "steer",
                guidance:
                  "Steered the running turn. The agent reads your message at its next step and keeps working.",
                error: null,
              },
            });
          }
        },
      ),
    },
    [],
  );

  const routedResolver = createHostResolver({
    serverId: "origin",
    callerAgentId: "caller-agent",
    caller: () => visibleCodexCaller,
    callerPolicy: { assertMutableLabels() {} },
    local: {} as HostOperations,
    hosts: () => hosts,
  });

  const response = await routedResolver.use("srv_modern", (host) =>
    host.sendPrompt(
      { agentId: "remote-agent", prompt: "Adjust approach" },
      { remoteCaller: { canSteer: true, isSubscribed: () => true } },
    ),
  );

  expect(response.structuredContent).toMatchObject({
    success: true,
    disposition: "steered",
    messageId: "msg-remote-1",
    activeTurnBehavior: "steer",
    status: "running",
    subscribed: true,
  });
  expect(response.structuredContent).not.toHaveProperty("deliveryStatus");
  const guidance = (response.structuredContent as { guidance: string }).guidance;
  expect(guidance).toContain("Steered the running turn.");
  expect(guidance).toContain("You are subscribed to this agent");
  expect(guidance).not.toContain("Dispatch acknowledged.");
});

test.each([
  { status: "offline", reason: "unreachable" },
  { status: "connecting", reason: "connecting" },
  { status: "removed", reason: "removed" },
] as const)(
  "remote observation reports HostObservationError ($reason) when the routed connection drops after setup",
  async ({ status, reason }) => {
    const h = createRemoteHost();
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
        expect(current?.snapshot.status).toBe("idle");
        h.disconnect(status);
        const result = await firstError.promise;
        await release();
        return result;
      },
      lifetime.signal,
    );

    expect(error).toBeInstanceOf(HostObservationError);
    expect(error).toMatchObject({ reason });
    expect(errors).toHaveLength(1);
  },
);

test("remote observation rejects when the routed connection drops during subscription bootstrap", async () => {
  const h = createRemoteHost();
  const subscription = h.hold(["agent.timeline.set_subscription.request"]);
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
      await subscription.requested;
      h.disconnect();
      return observing.catch((error: unknown) => error);
    },
    lifetime.signal,
  );

  expect(outcome).toBeInstanceOf(HostObservationError);
  expect(outcome).toMatchObject({ reason: "unreachable" });
});

test("remote observation does not report an error when aborted cleanly", async () => {
  const h = createRemoteHost();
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
      h.disconnect();
      await release();
    },
    lifetime.signal,
  );

  expect(h.directoryReads()).toBe(readsBeforeAbort);
  expect(errors).toEqual([]);
});

for (const kind of ["agent", "workspace"] as const) {
  test.each(["during send", "after send", "on a closed route"])(
    `rejects remote ${kind} creation on disconnect %s without retry`,
    async (when) => {
      const reason = "Host srv_remote disconnected";
      const requests: string[] = [];
      let clientClosed = false;
      const hosts = createToolHosts(
        {
          list: async () => ({ self: { serverId: "origin", label: "Origin" }, hosts: [] }),
          openRoute: remoteRoute(
            { creationLifecycle: true, ownedSubscriptions: true, projectlessWorkspaces: true },
            (msg, _reply, disconnect) => {
              if (msg.type !== kind + ".create.request") return;
              requests.push(String(msg.type));
              if (when === "on a closed route")
                throw Object.assign(new Error(reason), { code: "host_offline" });
              if (when === "during send")
                throw new DaemonConnectionError(reason, "DAEMON_CONNECTION_LOST");
              queueMicrotask(disconnect);
            },
            () => {
              clientClosed = true;
            },
          ),
        },
        [],
      );
      await expect(
        hosts.use("srv_remote", async (client) => {
          if (kind === "agent") return client.createAgent({ provider: "claude", cwd: "/project" });
          return client.createWorkspace({ source: { kind: "directory", path: "/project" } });
        }),
      ).rejects.toMatchObject({ code: "DAEMON_CONNECTION_LOST", message: reason });
      expect(requests).toEqual([kind + ".create.request"]);
      expect(clientClosed).toBe(true);
    },
  );
}

test("remote getActivity matches local totalCount/header parity and falls back cleanly on older hosts without totalCount", async () => {
  const remoteAgent = makeCompatAgentRecord({ id: "ag_remote_activity" });
  const total = 250;
  const allEntries = Array.from({ length: total }, (_, index) => {
    const seq = index + 1;
    return {
      provider: "claude" as const,
      item: { type: "user_message" as const, text: `remote-entry-${seq}` },
      timestamp: `2026-05-16T00:00:${String(seq % 60).padStart(2, "0")}.000Z`,
      seqStart: seq,
      seqEnd: seq,
      sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
      collapsed: [],
    };
  });

  let emitTotalCount = true;
  const timelineRequests: Array<Record<string, unknown>> = [];
  const socket = new OlderHostSocket();
  const baseSend = socket.send.bind(socket);
  const sendSession = (message: object) =>
    socket.onmessage?.({ data: JSON.stringify({ type: "session", message }) });
  socket.send = (data: string) => {
    const frame = JSON.parse(data);
    if (frame.type === "session" && frame.message.type === "fetch_agent_request") {
      sendSession({
        type: "fetch_agent_response",
        payload: {
          requestId: frame.message.requestId,
          agent: remoteAgent,
          project: null,
          error: null,
        },
      });
      return;
    }
    if (frame.type === "session" && frame.message.type === "fetch_agent_timeline_request") {
      const msg = frame.message as {
        requestId: string;
        agentId: string;
        direction?: "tail" | "before" | "after";
        cursor?: { epoch: string; seq: number };
        limit?: number;
      };
      timelineRequests.push(msg);
      const limit = msg.limit && msg.limit > 0 ? msg.limit : total;
      const beforeSeq = msg.direction === "before" && msg.cursor ? msg.cursor.seq : total + 1;
      const eligible = allEntries.filter((entry) => entry.seqStart < beforeSeq);
      const slice = eligible.slice(-limit);
      sendSession({
        type: "fetch_agent_timeline_response",
        payload: {
          requestId: msg.requestId,
          agentId: msg.agentId,
          agent: remoteAgent,
          direction: msg.direction ?? "tail",
          projection: "projected",
          epoch: "epoch-remote",
          reset: false,
          staleCursor: false,
          gap: false,
          window: { minSeq: 1, maxSeq: total, nextSeq: total + 1 },
          startCursor: slice[0] ? { epoch: "epoch-remote", seq: slice[0].seqStart } : null,
          endCursor: slice.at(-1) ? { epoch: "epoch-remote", seq: slice.at(-1)!.seqEnd } : null,
          hasOlder: eligible.length > slice.length,
          hasNewer: beforeSeq <= total,
          ...(emitTotalCount ? { totalCount: total } : {}),
          entries: slice,
          error: null,
        },
      });
      return;
    }
    baseSend(data);
  };
  const client = new DaemonClient({
    url: "ws://remote-activity.test",
    clientId: "remote-activity-test",
    webSocketFactory: () => socket,
    reconnect: { enabled: false },
  });
  clients.push(client);
  await client.connect();

  const callGetActivity = async (limit?: number) => {
    timelineRequests.length = 0;
    const res = await resolverFor(client, null).use("srv_older", (host) =>
      host.getActivity(
        { agentId: remoteAgent.id, ...(limit !== undefined ? { limit } : {}) },
        {} as never,
      ),
    );
    return res.structuredContent as { agentId: string; updateCount?: number; content: string };
  };

  // Current remote daemon emitting totalCount matches local get_agent_activity parity
  const defaultActivity = await callGetActivity();
  expect(timelineRequests).toEqual([expect.objectContaining({ direction: "tail", limit: 200 })]);
  expect(defaultActivity.updateCount).toBe(250);
  const defaultLines = defaultActivity.content.split("\n");
  expect(defaultLines[0]).toBe("Showing 200 of 250 activities (limited to 200)");
  expect(defaultLines.slice(2)).toEqual(
    Array.from({ length: 200 }, (_, offset) => `[User] remote-entry-${offset + 51}`),
  );

  const fullActivity = await callGetActivity(250);
  expect(timelineRequests).toEqual([
    expect.objectContaining({ direction: "tail", limit: 200 }),
    expect.objectContaining({
      direction: "before",
      cursor: { epoch: "epoch-remote", seq: 51 },
      limit: 200,
    }),
  ]);
  expect(fullActivity.updateCount).toBe(250);
  const fullLines = fullActivity.content.split("\n");
  expect(fullLines[0]).toBe("Showing all 250 activities");
  expect(fullLines.slice(2)).toEqual(
    Array.from({ length: 250 }, (_, offset) => `[User] remote-entry-${offset + 1}`),
  );

  const trimmedActivity = await callGetActivity(225);
  expect(timelineRequests).toHaveLength(2);
  expect(timelineRequests.every((req) => req.limit !== 0)).toBe(true);
  expect(trimmedActivity.updateCount).toBe(250);
  const trimmedLines = trimmedActivity.content.split("\n");
  expect(trimmedLines[0]).toBe("Showing 225 of 250 activities (limited to 225)");
  expect(trimmedLines.slice(2)).toEqual(
    Array.from({ length: 225 }, (_, offset) => `[User] remote-entry-${offset + 26}`),
  );

  // Older remote daemon omitting totalCount: omit updateCount when truncated, keep exact total when complete
  emitTotalCount = false;
  const legacyTruncated = await callGetActivity();
  expect(legacyTruncated).not.toHaveProperty("updateCount");
  expect(legacyTruncated.content.split("\n")[0]).toBe(
    "Showing latest 200 activities (limited to 200; older activities exist)",
  );

  const legacyFull = await callGetActivity(250);
  expect(legacyFull.updateCount).toBe(250);
  expect(legacyFull.content.split("\n")[0]).toBe("Showing all 250 activities");
});
