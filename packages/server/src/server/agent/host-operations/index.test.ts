import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { afterEach, expect, test, vi } from "vitest";

import { createHostResolver, type HostOperations } from "./index.js";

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
          message: {
            type: "status",
            payload: { status: "server_info", serverId, hostname: null, version: null, features },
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
          message: {
            type: "fetch_agents_response",
            payload: {
              requestId: frame.message.requestId,
              entries: (options.agents ?? []).map((agent) => ({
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

test("a queued remote human prompt carries its mode and archive policy through admission", async () => {
  const sendMessage = vi.fn().mockRejectedValue(new Error("queue admission refused"));
  const setAgentMode = vi.fn().mockResolvedValue(undefined);
  const client = {
    fetchAgent: vi.fn().mockResolvedValue({
      agent: {
        id: "recipient",
        provider: "codex",
        cwd: "/repo",
        availableModes: ["plan"],
        status: "running",
        labels: {},
      },
    }),
    setAgentMode,
    sendMessage,
  } as unknown as DaemonClient;

  await expect(
    resolverFor(client, null).use("srv_older", (host) =>
      host.sendPrompt(
        {
          agentId: "recipient",
          prompt: "review this",
          sessionMode: "plan",
          activeTurnBehavior: "queue",
        } as never,
        {} as never,
      ),
    ),
  ).rejects.toThrow("queue admission refused");

  expect(setAgentMode).not.toHaveBeenCalled();
  expect(sendMessage).toHaveBeenCalledWith(
    "recipient",
    "review this",
    expect.objectContaining({
      sessionMode: "plan",
      activeTurnBehavior: "queue",
      unarchive: false,
    }),
  );
});

test("a queued remote agent prompt relies on the source-agent archive policy", async () => {
  const sendMessage = vi.fn().mockResolvedValue({ messageId: "remote-peer-queue" });
  const client = {
    fetchAgent: vi.fn().mockResolvedValue({
      agent: {
        id: "recipient",
        provider: "codex",
        cwd: "/repo",
        availableModes: [],
        status: "running",
        labels: {},
      },
    }),
    setAgentMode: vi.fn(),
    sendMessage,
  } as unknown as DaemonClient;

  await resolverFor(client, visibleCodexCaller).use("srv_older", (host) =>
    host.sendPrompt(
      { agentId: "recipient", prompt: "continue", activeTurnBehavior: "queue" } as never,
      {} as never,
    ),
  );

  expect(sendMessage).toHaveBeenCalledTimes(1);
  expect(sendMessage.mock.calls[0]?.[2]).not.toHaveProperty("unarchive");
});

test("remote sendPrompt forwards normalized system origin, rejects control chars/blank, and ignores origin for agent callers", async () => {
  const sendMessage = vi.fn().mockResolvedValue({
    deliveryStatus: "queued",
    messageId: "remote-sys-1",
    guidance: "Queued.",
  });
  const client = {
    fetchAgent: vi.fn().mockResolvedValue({
      agent: {
        id: "recipient",
        provider: "codex",
        cwd: "/repo",
        availableModes: [],
        status: "running",
        labels: {},
      },
    }),
    setAgentMode: vi.fn(),
    sendMessage,
  } as unknown as DaemonClient;

  // 1. Sourceless caller with valid origin forwards trimmed sourceOrigin without unarchive flag.
  await resolverFor(client, null).use("srv_new", (host) =>
    host.sendPrompt(
      { agentId: "recipient", prompt: "load spike", origin: " load-watch " } as never,
      {} as never,
    ),
  );
  expect(sendMessage).toHaveBeenLastCalledWith(
    "recipient",
    "load spike",
    expect.objectContaining({
      sourceAgentId: undefined,
      sourceOrigin: "load-watch",
    }),
  );
  expect(sendMessage.mock.calls.at(-1)?.[2]).not.toHaveProperty("unarchive");

  // 2. Blank or control-character origin is rejected before sending.
  for (const bad of ["   ", "load\nwatch", "\u001b[31m"]) {
    await expect(
      resolverFor(client, null).use("srv_new", (host) =>
        host.sendPrompt({ agentId: "recipient", prompt: "x", origin: bad } as never, {} as never),
      ),
    ).rejects.toThrow(/origin must be a non-empty label/i);
  }

  // 3. Agent caller cannot spoof system origin.
  await resolverFor(client, visibleCodexCaller).use("srv_new", (host) =>
    host.sendPrompt(
      { agentId: "recipient", prompt: "spoof", origin: "load-watch" } as never,
      {} as never,
    ),
  );
  const agentCall = sendMessage.mock.calls.at(-1)?.[2] as Record<string, unknown>;
  expect(agentCall.sourceAgentId).toBe("caller");
  expect(agentCall.sourceOrigin).toBeUndefined();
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

function fakeAgentClient(overrides: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const record =
    (name: string, value?: unknown) =>
    async (...args: unknown[]) => {
      calls.push(`${name}:${JSON.stringify(args)}`);
      return value;
    };
  const client = {
    fetchAgent: vi.fn(async (id: string) =>
      id.startsWith("agent_") ? { agent: { id: "agent_full" } } : null,
    ),
    archiveAgent: vi.fn(record("archiveAgent", { archivedAt: "2026-12-14T00:00:00.000Z" })),
    updateAgent: vi.fn(record("updateAgent")),
    setAgentMode: vi.fn(record("setAgentMode", null)),
    setAgentModel: vi.fn(record("setAgentModel")),
    setAgentThinkingOption: vi.fn(record("setAgentThinkingOption", null)),
    setAgentOptions: vi.fn(record("setAgentOptions", null)),
    ...overrides,
  };
  return { client: client as unknown as DaemonClient, calls, fns: client };
}

function remoteResolver(
  client: DaemonClient,
  callerPolicy: { assertMutableLabels(labels: Record<string, string> | undefined): void } = {
    assertMutableLabels() {},
  },
) {
  return createHostResolver({
    serverId: "origin",
    callerAgentId: "caller",
    caller: () => null,
    callerPolicy,
    local: {} as HostOperations,
    hosts: () => ({
      directory: async () => ({ self: { serverId: "origin", label: "Origin" }, hosts: [] }),
      use: (_serverId, action) => action(client),
    }),
  });
}

test("remote archiveAgent resolves the agent on the destination and archives it", async () => {
  const { client, fns } = fakeAgentClient();

  const response = await remoteResolver(client).use("srv_remote", (host) =>
    host.archiveAgent({ agentId: "agent_pre" }, {} as never),
  );

  expect(fns.fetchAgent).toHaveBeenCalledWith("agent_pre");
  expect(fns.archiveAgent).toHaveBeenCalledWith("agent_full");
  expect(response.structuredContent).toEqual({ success: true });
});

test("remote archiveAgent reports an unknown agent without archiving", async () => {
  const { client, fns } = fakeAgentClient();

  await expect(
    remoteResolver(client).use("srv_remote", (host) =>
      host.archiveAgent({ agentId: "missing" }, {} as never),
    ),
  ).rejects.toThrow("Agent missing not found");
  expect(fns.archiveAgent).not.toHaveBeenCalled();
});

test("remote updateAgent applies settings in order before the title and labels", async () => {
  const { client, calls } = fakeAgentClient();

  const response = await remoteResolver(client).use("srv_remote", (host) =>
    host.updateAgent(
      {
        agentId: "agent_pre",
        name: "  Renamed  ",
        labels: { role: "worker" },
        settings: {
          modeId: "full-access",
          model: "gpt-5.4",
          thinkingOptionId: null,
          features: { plan_mode: false },
        },
      },
      {} as never,
    ),
  );

  expect(calls).toEqual([
    'setAgentMode:["agent_full","full-access"]',
    'setAgentModel:["agent_full","gpt-5.4"]',
    'setAgentThinkingOption:["agent_full",null]',
    'setAgentOptions:["agent_full",{"plan_mode":false}]',
    'updateAgent:["agent_full",{"name":"Renamed","labels":{"role":"worker"}}]',
  ]);
  expect(response.structuredContent).toEqual({ success: true });
});

test("remote updateAgent leaves the metadata alone when a setting is refused", async () => {
  const { client, fns } = fakeAgentClient({
    setAgentOptions: vi.fn(async () => {
      throw new Error("unsupported feature");
    }),
  });

  await expect(
    remoteResolver(client).use("srv_remote", (host) =>
      host.updateAgent(
        { agentId: "agent_pre", name: "Nope", settings: { features: { fast_mode: true } } },
        {} as never,
      ),
    ),
  ).rejects.toThrow("unsupported feature");
  expect(fns.updateAgent).not.toHaveBeenCalled();
});

test("remote updateAgent keeps the caller's reserved-label guard and sends nothing when refused", async () => {
  const { client, fns } = fakeAgentClient();
  const guarded = remoteResolver(client, {
    assertMutableLabels(labels) {
      if (labels && "paseo.parent-agent-id" in labels) throw new Error("reserved label");
    },
  });

  await expect(
    guarded.use("srv_remote", (host) =>
      host.updateAgent(
        { agentId: "agent_pre", labels: { "paseo.parent-agent-id": "x" } },
        {} as never,
      ),
    ),
  ).rejects.toThrow("reserved label");
  expect(fns.fetchAgent).not.toHaveBeenCalled();
  expect(fns.updateAgent).not.toHaveBeenCalled();
});

test("remote updateAgent reports an unknown agent and rejects unknown settings keys", async () => {
  const { client, fns } = fakeAgentClient();
  const resolver = remoteResolver(client);

  await expect(
    resolver.use("srv_remote", (host) =>
      host.updateAgent({ agentId: "missing", name: "x" }, {} as never),
    ),
  ).rejects.toThrow("Agent missing not found");
  await expect(
    resolver.use("srv_remote", (host) =>
      host.updateAgent({ agentId: "agent_pre", settings: { bogus: true } }, {} as never),
    ),
  ).rejects.toThrow();
  expect(fns.updateAgent).not.toHaveBeenCalled();
});

test("remote updateAgent refuses a locked title before any setting changes", async () => {
  const { client, fns } = fakeAgentClient({
    fetchAgent: vi.fn(async () => ({
      agent: { id: "agent_full", title: "Mine", titleSource: "user" },
    })),
  });

  await expect(
    remoteResolver(client).use("srv_remote", (host) =>
      host.updateAgent(
        { agentId: "agent_pre", name: "Tool title", settings: { modeId: "plan" } },
        {} as never,
      ),
    ),
  ).rejects.toMatchObject({ code: "title_locked" });
  expect(fns.setAgentMode).not.toHaveBeenCalled();
  expect(fns.updateAgent).not.toHaveBeenCalled();
});

test("remote updateAgent leaves a locked title to the destination when no setting changes", async () => {
  const { client, fns } = fakeAgentClient({
    fetchAgent: vi.fn(async () => ({
      agent: { id: "agent_full", title: "Mine", titleSource: "user" },
    })),
  });

  await remoteResolver(client).use("srv_remote", (host) =>
    host.updateAgent({ agentId: "agent_pre", name: "Tool title", settings: {} }, {} as never),
  );

  expect(fns.setAgentMode).not.toHaveBeenCalled();
  expect(fns.updateAgent).toHaveBeenCalledWith("agent_full", { name: "Tool title" });
});

test("remote updateAgent with empty settings and no metadata changes nothing", async () => {
  const { client, calls } = fakeAgentClient();

  const response = await remoteResolver(client).use("srv_remote", (host) =>
    host.updateAgent({ agentId: "agent_pre", settings: {} }, {} as never),
  );

  expect(calls).toEqual([]);
  expect(response.structuredContent).toEqual({ success: true });
});

test("a caller locked to its working directory cannot archive or update on a remote host", async () => {
  const { client, fns } = fakeAgentClient();
  const locked = createHostResolver({
    serverId: "origin",
    callerAgentId: "caller",
    caller: () => null,
    callerPolicy: { assertMutableLabels() {} },
    lockedCwd: "/repo/locked",
    local: {} as HostOperations,
    hosts: () => ({
      directory: async () => ({ self: { serverId: "origin", label: "Origin" }, hosts: [] }),
      use: (_serverId, action) => action(client),
    }),
  });

  await expect(
    locked.use("srv_remote", (host) => host.archiveAgent({ agentId: "agent_pre" }, {} as never)),
  ).rejects.toThrow("restricted to its local working directory");
  await expect(
    locked.use("srv_remote", (host) =>
      host.updateAgent({ agentId: "agent_pre", name: "x" }, {} as never),
    ),
  ).rejects.toThrow("restricted to its local working directory");
  expect(fns.fetchAgent).not.toHaveBeenCalled();
});
