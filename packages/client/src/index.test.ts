import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import {
  AgentProviderSwitchError,
  createPaseoApi,
  createPaseoClient,
  DictationStreamError,
  HostFeatureUnsupportedError,
} from "./index.js";
import {
  encodeTerminalStreamFrame,
  TerminalStreamOpcode,
} from "@getpaseo/protocol/binary-frames/terminal-wire";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { DaemonClient } from "./daemon-client.js";
import type {
  PaseoAgent,
  PaseoAgentAttentionEvent,
  PaseoAgentHandle,
  PaseoClient,
  PaseoClientConfig,
  PaseoTerminalStreamEvent,
  PaseoWorkspace,
  PaseoWorkspaceLabelUpdate,
} from "./index.js";

type FakeWebSocketHandler = (...args: unknown[]) => void;

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];

  readyState = 1;
  sent: Array<string | ArrayBuffer | Uint8Array> = [];
  /** Set to make the host refuse subscription releases. */
  releaseError: string | null = null;
  onopen: FakeWebSocketHandler | null = null;
  onmessage: FakeWebSocketHandler | null = null;
  onclose: FakeWebSocketHandler | null = null;
  onerror: FakeWebSocketHandler | null = null;

  constructor(
    readonly url: string,
    readonly protocols?: string | string[],
  ) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string | ArrayBuffer | Uint8Array): void {
    this.sent.push(data);
    const frame = JSON.parse(String(data));
    if (frame.message?.type !== "subscription.release.request") return;
    if (this.releaseError) {
      this.message(
        sessionMessage({
          type: "rpc_error",
          payload: {
            requestId: frame.message.requestId,
            requestType: frame.message.type,
            error: this.releaseError,
          },
        }),
      );
    } else {
      this.message(
        sessionMessage({
          type: "subscription.release.response",
          payload: {
            requestId: frame.message.requestId,
            subscriptionId: frame.message.subscriptionId,
          },
        }),
      );
    }
  }

  close(): void {
    this.readyState = 3;
  }

  open(): void {
    this.onopen?.();
  }

  message(data: string): void {
    this.onmessage?.({ data });
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  FakeWebSocket.instances.length = 0;
});

function sessionMessage(message: object): string {
  return JSON.stringify({
    type: "session",
    message,
  });
}

function parseSentSessionMessage(data: string | ArrayBuffer | Uint8Array | undefined): {
  type: string;
  requestId?: string;
  agentId?: string;
  workspaceId?: string;
  provider?: string;
  providers?: string[];
  cwd?: string;
  config?: unknown;
  draftConfig?: unknown;
  filter?: unknown;
  page?: unknown;
  sync?: unknown;
  text?: string;
} {
  if (typeof data !== "string") {
    throw new Error("Expected string WebSocket frame");
  }
  const parsed = JSON.parse(data);
  return parsed.message;
}

function parseSentFrame(
  data: string | ArrayBuffer | Uint8Array | undefined,
): Record<string, unknown> {
  if (typeof data !== "string") {
    throw new Error("Expected string WebSocket frame");
  }
  return JSON.parse(data);
}

async function connectClient(
  features: Record<string, boolean> = {
    providerUsageList: true,
    providersSnapshotCwd: true,
    ownedSubscriptions: true,
  },
  config: Partial<PaseoClientConfig> = {},
): Promise<{ client: PaseoClient; ws: FakeWebSocket }> {
  const sockets: FakeWebSocket[] = [];
  const client = createPaseoClient({
    url: "ws://daemon.test",
    webSocketFactory: (url) => {
      const socket = new FakeWebSocket(url);
      sockets.push(socket);
      return socket;
    },
    reconnect: { enabled: false },
    ...config,
  });

  const connectPromise = client.connect();
  const ws = sockets[0];
  ws.open();
  const hello = parseSentFrame(ws.sent.at(-1));
  expect(hello).toMatchObject({
    type: "hello",
    clientType: "cli",
    protocolVersion: 1,
  });
  expect(hello.clientId).toEqual(expect.stringMatching(/^paseo-sdk-/));
  ws.message(
    sessionMessage({
      type: "status",
      payload: {
        status: "server_info",
        serverId: "srv_sdk_test",
        hostname: null,
        version: null,
        features,
      },
    }),
  );
  await connectPromise;

  return { client, ws };
}

function acknowledgeObservation(ws: FakeWebSocket, subscriptionId: string): void {
  const request = parseSentSessionMessage(ws.sent.at(-1));
  ws.message(
    sessionMessage({
      type: request.type.replace(/([._])request$/, "$1response"),
      payload: {
        requestId: request.requestId,
        subscriptionId,
        entries: [],
        pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
      },
    }),
  );
}

/** Drops the connection and returns the next socket once the client asks for its events again. */
async function reconnect(
  client: PaseoClient,
  ws: FakeWebSocket,
  features: Record<string, boolean>,
  resubscribe = "session.events.set_subscription.request",
): Promise<FakeWebSocket> {
  ws.readyState = 3;
  ws.onclose?.({ code: 1006, reason: "Connection lost" });
  const reconnecting = client.connect();
  const next = FakeWebSocket.instances.at(-1)!;
  next.open();
  next.message(
    sessionMessage({
      type: "status",
      payload: {
        status: "server_info",
        serverId: "srv_sdk_test",
        hostname: null,
        version: null,
        features,
      },
    }),
  );
  await reconnecting;
  await vi.waitFor(() =>
    expect(parseSentSessionMessage(next.sent.at(-1))).toMatchObject({ type: resubscribe }),
  );
  return next;
}

async function observeAgents(client: PaseoClient, ws: FakeWebSocket): Promise<string> {
  const ready = client.agents.list({ subscribe: {} });
  acknowledgeObservation(ws, "agents-sdk");
  return (await ready).subscriptionId!;
}

function createWorkspace(input: Partial<PaseoWorkspace> = {}): PaseoWorkspace {
  return {
    id: "workspace_sdk",
    projectId: "project_sdk",
    projectDisplayName: "SDK",
    projectRootPath: "/repo/sdk",
    workspaceDirectory: "/repo/sdk",
    projectKind: "git",
    workspaceKind: "directory",
    name: "sdk",
    archivingAt: null,
    status: "done",
    statusEnteredAt: null,
    activityAt: "2026-05-16T00:00:00.000Z",
    scripts: [],
    gitRuntime: null,
    githubRuntime: null,
    ...input,
  };
}

function createAgent(input: Partial<PaseoAgent> = {}): PaseoAgent {
  return {
    id: "agent_sdk",
    provider: "codex",
    cwd: "/repo/sdk",
    model: null,
    createdAt: "2026-05-16T00:00:00.000Z",
    updatedAt: "2026-05-16T00:00:00.000Z",
    lastUserMessageAt: null,
    status: "idle",
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsRewindBoth: false,
      supportsRewindConversation: false,
      supportsRewindFiles: false,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: null,
    labels: {},
    archivedAt: null,
    ...input,
  };
}

test("createPaseoClient exposes workspace list through the daemon client", async () => {
  const { client, ws } = await connectClient();

  const listPromise = client.workspaces.list({
    filter: { query: "sdk" },
    page: { limit: 10 },
  });
  const request = parseSentSessionMessage(ws.sent.at(-1));

  expect(request).toMatchObject({
    type: "fetch_workspaces_request",
    filter: { query: "sdk" },
    page: { limit: 10 },
  });

  ws.message(
    sessionMessage({
      type: "fetch_workspaces_response",
      payload: {
        requestId: request.requestId,
        entries: [],
        pageInfo: {
          nextCursor: null,
          prevCursor: null,
          hasMore: false,
        },
      },
    }),
  );

  await expect(listPromise).resolves.toEqual({
    requestId: request.requestId,
    entries: [],
    emptyProjects: [],
    pageInfo: {
      nextCursor: null,
      prevCursor: null,
      hasMore: false,
    },
  });
  expect(client.getConnectionState()).toEqual({ status: "connected" });

  await client.close();
});

test("createPaseoApi borrows daemon capabilities without exposing connection ownership", () => {
  const daemonClient = new DaemonClient({
    url: "ws://daemon.test",
    clientId: "borrowed-api",
    reconnect: { enabled: false },
  });

  const paseo = createPaseoApi(daemonClient);

  expect(Object.keys(paseo).sort()).toEqual([
    "access",
    "agents",
    "authentication",
    "config",
    "dispose",
    "hosts",
    "observeEvents",
    "projects",
    "providers",
    "schedules",
    "terminals",
    "usage",
    "workspaces",
  ]);
  expect("connect" in paseo).toBe(false);
  expect("close" in paseo).toBe(false);
  expect("skills" in paseo.agents).toBe(false);
});

test("agent handles send permission responses for their agent", async () => {
  const { client, ws } = await connectClient();

  await client.agents.ref("agent_sdk").respondToPermission({
    requestId: "permission-request",
    response: {
      behavior: "deny",
      selectedActionId: "deny-once",
      message: "Not approved",
      interrupt: true,
    },
  });

  expect(parseSentFrame(ws.sent.at(-1))).toEqual({
    type: "session",
    message: {
      type: "agent_permission_response",
      agentId: "agent_sdk",
      requestId: "permission-request",
      response: {
        behavior: "deny",
        selectedActionId: "deny-once",
        message: "Not approved",
        interrupt: true,
      },
    },
  });

  await client.close();
});

test("project actions list registered projects through the existing RPC", async () => {
  const { client, ws } = await connectClient();

  const listPromise = client.projects.list({
    requestId: "projects-list-request",
    sync: { generation: "daemon-generation", afterSeq: 7 },
  });
  expect(parseSentSessionMessage(ws.sent.at(-1))).toMatchObject({
    type: "project.list.request",
    requestId: "projects-list-request",
    sync: { generation: "daemon-generation", afterSeq: 7 },
  });

  ws.message(
    sessionMessage({
      type: "project.list.response",
      payload: {
        requestId: "projects-list-request",
        projects: [
          {
            projectId: "project_sdk",
            projectKey: "sdk",
            projectDisplayName: "SDK",
            projectCustomName: null,
            projectCustomIconRevision: null,
            projectIconRevision: "icon-revision",
            projectRootPath: "/repo/sdk",
            projectKind: "git",
            syncSeq: 8,
          },
        ],
        sync: {
          generation: "daemon-generation",
          headSeq: 8,
          mode: "changes",
          removals: [],
        },
      },
    }),
  );

  await expect(listPromise).resolves.toEqual({
    requestId: "projects-list-request",
    projects: [
      {
        projectId: "project_sdk",
        projectKey: "sdk",
        projectDisplayName: "SDK",
        projectCustomName: null,
        projectCustomIconRevision: null,
        projectIconRevision: "icon-revision",
        projectRootPath: "/repo/sdk",
        projectKind: "git",
        syncSeq: 8,
      },
    ],
    sync: {
      generation: "daemon-generation",
      headSeq: 8,
      mode: "changes",
      removals: [],
    },
  });
  await client.close();
});

test("project actions subscribe to existing project updates", async () => {
  const { client, ws } = await connectClient();
  const updates: string[] = [];
  const unsubscribe = client.projects.subscribe((update) => {
    updates.push(update.kind === "upsert" ? update.project.projectDisplayName : update.projectId);
  });
  expect(parseSentSessionMessage(ws.sent.at(-1))).toMatchObject({
    type: "session.events.set_subscription.request",
    events: ["project.update"],
  });
  acknowledgeObservation(ws, "projects-sdk");

  ws.message(
    sessionMessage({
      type: "project.update",
      payload: {
        subscriptionId: "projects-sdk",
        kind: "upsert",
        project: {
          projectId: "project_sdk",
          projectKey: "sdk",
          projectDisplayName: "Renamed SDK",
          projectCustomName: "Renamed SDK",
          projectCustomIconRevision: null,
          projectIconRevision: "icon-revision",
          projectRootPath: "/repo/sdk",
          projectKind: "git",
          syncSeq: 9,
        },
        generation: "daemon-generation",
        seq: 9,
      },
    }),
  );
  ws.message(
    sessionMessage({
      type: "project.update",
      payload: {
        subscriptionId: "projects-sdk",
        kind: "remove",
        projectId: "project_removed",
        generation: "daemon-generation",
        seq: 10,
      },
    }),
  );

  expect(updates).toEqual(["Renamed SDK", "project_removed"]);

  unsubscribe();
  ws.message(
    sessionMessage({
      type: "project.update",
      payload: {
        subscriptionId: "projects-sdk",
        kind: "remove",
        projectId: "project_after_unsubscribe",
      },
    }),
  );
  expect(updates).toEqual(["Renamed SDK", "project_removed"]);

  await client.close();
});

test("agent actions list the daemon directory without exposing the low-level client", async () => {
  const { client, ws } = await connectClient();
  const listedAgent = createAgent({ title: "Planner" });

  const listPromise = client.agents.list({
    filter: { includeArchived: false },
    page: { limit: 10 },
  });
  const request = parseSentSessionMessage(ws.sent.at(-1));
  expect(request).toMatchObject({
    type: "fetch_agents_request",
    filter: { includeArchived: false },
    page: { limit: 10 },
  });

  ws.message(
    sessionMessage({
      type: "fetch_agents_response",
      payload: {
        requestId: request.requestId,
        entries: [
          {
            agent: listedAgent,
            project: {
              projectKey: "project_sdk",
              projectName: "SDK",
              workspaceName: "main",
              checkout: {
                cwd: "/repo/sdk",
                isGit: false,
                currentBranch: null,
                remoteUrl: null,
                isPaseoOwnedWorktree: false,
                mainRepoRoot: null,
              },
            },
          },
        ],
        pageInfo: {
          nextCursor: null,
          prevCursor: null,
          hasMore: false,
        },
      },
    }),
  );

  await expect(listPromise).resolves.toMatchObject({
    entries: [{ agent: { id: "agent_sdk", title: "Planner" } }],
  });
  await client.close();
});

test("workspace handles keep identity and refresh snapshots through existing driver calls", async () => {
  const { client, ws } = await connectClient();
  const openedWorkspace = createWorkspace();

  const openPromise = client.workspaces.open("/repo/sdk", "open-workspace-request");
  expect(parseSentSessionMessage(ws.sent.at(-1))).toMatchObject({
    type: "open_project_request",
    cwd: "/repo/sdk",
  });

  ws.message(
    sessionMessage({
      type: "open_project_response",
      payload: {
        requestId: "open-workspace-request",
        workspace: openedWorkspace,
        error: null,
      },
    }),
  );

  const workspace = await openPromise;
  expect(workspace.id).toBe("workspace_sdk");
  expect(workspace.projectId).toBe("project_sdk");
  expect(workspace.directory).toBe("/repo/sdk");
  expect(workspace.current()).toEqual(openedWorkspace);

  const refreshedWorkspace = createWorkspace({ name: "sdk refreshed" });
  const refetchPromise = workspace.refresh({ requestId: "workspace-refetch-request" });
  expect(parseSentSessionMessage(ws.sent.at(-1))).toMatchObject({
    type: "fetch_workspaces_request",
    requestId: "workspace-refetch-request",
    page: { limit: 200 },
  });

  ws.message(
    sessionMessage({
      type: "fetch_workspaces_response",
      payload: {
        requestId: "workspace-refetch-request",
        entries: [],
        pageInfo: {
          nextCursor: "workspace-page-2",
          prevCursor: null,
          hasMore: true,
        },
      },
    }),
  );

  await new Promise((resolve) => setTimeout(resolve, 0));
  const secondPageRequest = parseSentSessionMessage(ws.sent.at(-1));
  expect(secondPageRequest).toMatchObject({
    type: "fetch_workspaces_request",
    page: { limit: 200, cursor: "workspace-page-2" },
  });
  ws.message(
    sessionMessage({
      type: "fetch_workspaces_response",
      payload: {
        requestId: secondPageRequest.requestId,
        entries: [refreshedWorkspace],
        pageInfo: {
          nextCursor: null,
          prevCursor: null,
          hasMore: false,
        },
      },
    }),
  );

  await expect(refetchPromise).resolves.toEqual(refreshedWorkspace);
  expect(workspace.current()).toEqual(refreshedWorkspace);

  const directoryReady = client.workspaces.list({ subscribe: {} });
  acknowledgeObservation(ws, "workspaces-sdk");
  await directoryReady;
  const updates: string[] = [];
  const unsubscribe = workspace.subscribe((update) => {
    if (update.kind === "upsert") {
      updates.push(update.workspace.name);
    }
  });
  const pushedWorkspace = createWorkspace({ name: "sdk pushed" });
  ws.message(
    sessionMessage({
      type: "workspace_update",
      payload: { subscriptionId: "workspaces-sdk", kind: "upsert", workspace: pushedWorkspace },
    }),
  );
  expect(updates).toEqual(["sdk pushed"]);
  expect(workspace.current()).toEqual(pushedWorkspace);

  const titlePromise = workspace.setTitle("SDK review", "workspace-title-request");
  expect(parseSentSessionMessage(ws.sent.at(-1))).toMatchObject({
    type: "workspace.title.set.request",
    requestId: "workspace-title-request",
    workspaceId: "workspace_sdk",
    title: "SDK review",
  });
  ws.message(
    sessionMessage({
      type: "workspace.title.set.response",
      payload: {
        requestId: "workspace-title-request",
        workspaceId: "workspace_sdk",
        accepted: true,
        title: "SDK review",
        error: null,
      },
    }),
  );
  await expect(titlePromise).resolves.toEqual({ title: "SDK review" });
  const basePromise = workspace.setBaseBranch({
    baseRef: "refs/heads/release",
    requestId: "workspace-base-request",
  });
  expect(parseSentSessionMessage(ws.sent.at(-1))).toMatchObject({
    type: "workspace.base_branch.set.request",
    workspaceId: "workspace_sdk",
    baseRef: "refs/heads/release",
    requestId: "workspace-base-request",
  });
  ws.message(
    sessionMessage({
      type: "workspace.base_branch.set.response",
      payload: {
        requestId: "workspace-base-request",
        workspaceId: "workspace_sdk",
        accepted: true,
        baseRef: "refs/heads/release",
        error: null,
      },
    }),
  );
  await expect(basePromise).resolves.toEqual({ baseRef: "refs/heads/release" });

  unsubscribe();
  ws.message(
    sessionMessage({
      type: "workspace_update",
      payload: {
        subscriptionId: "workspaces-sdk",
        kind: "upsert",
        workspace: createWorkspace({ name: "sdk after unsubscribe" }),
      },
    }),
  );
  expect(updates).toEqual(["sdk pushed"]);

  await client.close();
});

function sentHello(ws: FakeWebSocket): { capabilities: Record<string, unknown> } {
  const hello = ws.sent
    .map((frame) => parseSentFrame(frame))
    .find((frame) => frame.type === "hello");
  if (!hello) throw new Error("Expected a hello frame");
  return hello as { capabilities: Record<string, unknown> };
}

test("createPaseoClient asks for archive warnings and archived subagents unless the caller opts out", async () => {
  const capabilities = [CLIENT_CAPS.workspaceArchiveWarnings, CLIENT_CAPS.providerSubagentArchive];
  const { ws } = await connectClient();
  for (const capability of capabilities) {
    expect(sentHello(ws).capabilities[capability]).toBe(true);
  }

  const optedOut = createPaseoClient({
    url: "ws://daemon.test",
    webSocketFactory: (url) => new FakeWebSocket(url),
    reconnect: { enabled: false },
    capabilities: Object.fromEntries(capabilities.map((capability) => [capability, false])),
  });
  void optedOut.connect().catch(() => undefined);
  const optedOutWs = FakeWebSocket.instances.at(-1)!;
  optedOutWs.open();
  for (const capability of capabilities) {
    expect(sentHello(optedOutWs).capabilities[capability]).toBe(false);
  }
  await optedOut.close();
});

test("a routed host client asks for the same archive events as the origin client", async () => {
  const { client, ws } = await connectClient({ connectedHosts: true, ownedSubscriptions: true });

  const routed = client.hosts.client("srv_other");
  routed.catch(() => undefined);
  answer(ws, "hosts.route.open.response", { routeId: "route-1" });
  await expect.poll(() => lastSent(ws).type).toBe("hosts.route.frame.request");

  const hello = JSON.parse(String(lastSent(ws).data));
  expect(hello.capabilities).toMatchObject({
    [CLIENT_CAPS.workspaceArchiveWarnings]: true,
    [CLIENT_CAPS.providerSubagentArchive]: true,
  });
  await client.close();
});

test("workspace archive sends force and returns the daemon's warnings", async () => {
  const { client, ws } = await connectClient();
  const warning = { message: "Preview is live.", plugin: { id: "guard", name: "Guard" } };

  const blocked = client.workspaces.archive("workspace_sdk", { requestId: "archive-blocked" });
  expect(parseSentSessionMessage(ws.sent.at(-1))).toEqual({
    type: "archive_workspace_request",
    workspaceId: "workspace_sdk",
    requestId: "archive-blocked",
  });
  ws.message(
    sessionMessage({
      type: "archive_workspace_response",
      payload: {
        requestId: "archive-blocked",
        workspaceId: "workspace_sdk",
        archivedAt: null,
        error: "Preview is live.",
        warnings: [warning],
      },
    }),
  );
  await expect(blocked).resolves.toMatchObject({ archivedAt: null, warnings: [warning] });

  const forced = client.workspaces.ref("workspace_sdk").archive({ force: true });
  const forcedRequest = parseSentSessionMessage(ws.sent.at(-1));
  expect(forcedRequest).toMatchObject({
    type: "archive_workspace_request",
    workspaceId: "workspace_sdk",
    force: true,
  });
  ws.message(
    sessionMessage({
      type: "archive_workspace_response",
      payload: {
        requestId: forcedRequest.requestId,
        workspaceId: "workspace_sdk",
        archivedAt: "2026-12-15T00:00:00.000Z",
        error: null,
      },
    }),
  );
  await expect(forced).resolves.toMatchObject({ archivedAt: "2026-12-15T00:00:00.000Z" });

  // COMPAT(workspaceArchiveWarnings): the positional request id still works.
  const positional = client.workspaces.archive("workspace_sdk", "archive-positional");
  expect(parseSentSessionMessage(ws.sent.at(-1))).toEqual({
    type: "archive_workspace_request",
    workspaceId: "workspace_sdk",
    requestId: "archive-positional",
  });
  ws.message(
    sessionMessage({
      type: "archive_workspace_response",
      payload: {
        requestId: "archive-positional",
        workspaceId: "workspace_sdk",
        archivedAt: "2026-12-15T00:00:01.000Z",
        error: null,
      },
    }),
  );
  await expect(positional).resolves.toMatchObject({ archivedAt: "2026-12-15T00:00:01.000Z" });
});

test("plugin-shaped PR workspace create and agent create use the existing daemon RPCs", async () => {
  const { client, ws } = await connectClient();
  const createdWorkspace = createWorkspace({ id: "workspace_fresh", name: "Issue 42" });

  const workspacePromise = client.workspaces.create({
    source: {
      kind: "worktree",
      cwd: "/repo/sdk",
      action: "checkout",
      checkoutSource: { kind: "change_request", forge: "github", number: 42 },
    },
    title: "Issue 42",
  });
  const workspaceRequest = parseSentSessionMessage(ws.sent.at(-1));
  expect(workspaceRequest).toMatchObject({
    type: "workspace.create.request",
    source: {
      kind: "worktree",
      cwd: "/repo/sdk",
      action: "checkout",
      checkoutSource: { kind: "change_request", forge: "github", number: 42 },
    },
    title: "Issue 42",
  });
  ws.message(
    sessionMessage({
      type: "workspace.create.response",
      payload: {
        requestId: workspaceRequest.requestId,
        workspace: createdWorkspace,
        setupTerminalId: null,
        error: null,
      },
    }),
  );

  const workspace = await workspacePromise;
  const agentPromise = workspace.agents.create({
    config: { provider: "codex/gpt-5.4" },
    parent: client.agents.ref("parent_sdk"),
    prompt: "Implement issue 42.",
  });
  const agentRequest = parseSentSessionMessage(ws.sent.at(-1));
  expect(agentRequest).toMatchObject({
    type: "create_agent_request",
    config: { provider: "codex", model: "gpt-5.4", cwd: "/repo/sdk" },
    workspaceId: "workspace_fresh",
    callerAgentId: "parent_sdk",
    initialPrompt: "Implement issue 42.",
  });
  ws.message(
    sessionMessage({
      type: "status",
      payload: {
        status: "agent_created",
        requestId: agentRequest.requestId,
        agentId: "agent_sdk",
        agent: createAgent({ workspaceId: "workspace_fresh" }),
      },
    }),
  );

  const agent = await agentPromise;
  expect(agent.workspaceId).toBe("workspace_fresh");
  expect(agent.cwd).toBe("/repo/sdk");
  await client.close();
});

test("agents.create forwards internal on the request, outside the agent config", async () => {
  const { client, ws } = await connectClient({
    providerUsageList: true,
    providersSnapshotCwd: true,
    ownedSubscriptions: true,
    backgroundWorkspaces: true,
  });

  const createPromise = client.agents.create({
    config: { provider: "codex/gpt-5.4" },
    cwd: "/repo/sdk",
    title: "Summary helper",
    background: true,
    autoArchive: true,
  });
  const request = parseSentSessionMessage(ws.sent.at(-1));
  expect(request).toMatchObject({
    type: "create_agent_request",
    config: { provider: "codex", model: "gpt-5.4", cwd: "/repo/sdk", title: "Summary helper" },
    background: true,
    autoArchive: true,
  });
  expect(request.config).not.toHaveProperty("internal");
  ws.message(
    sessionMessage({
      type: "status",
      payload: {
        status: "agent_created",
        requestId: request.requestId,
        agentId: "agent_helper",
        agent: createAgent({ id: "agent_helper" }),
      },
    }),
  );

  const agent = await createPromise;
  expect(agent.id).toBe("agent_helper");
  await client.close();
});

test("agents.create with internal fails before sending on a host without internal agents", async () => {
  const { client, ws } = await connectClient();
  const sentBefore = ws.sent.length;

  await expect(
    client.agents.create({
      config: { provider: "codex/gpt-5.4" },
      cwd: "/repo/sdk",
      background: true,
    }),
  ).rejects.toThrow("Update the host to use background workspaces.");
  expect(ws.sent).toHaveLength(sentBefore);
  await client.close();
});

async function createWorkspaceHandle(features: Record<string, boolean>) {
  const { client, ws } = await connectClient(features);
  const creating = client.workspaces.create({
    source: { kind: "directory", path: "/repo/sdk" },
  });
  const request = parseSentSessionMessage(ws.sent.at(-1));
  ws.message(
    sessionMessage({
      type: "workspace.create.response",
      payload: {
        requestId: request.requestId,
        workspace: createWorkspace({ id: "workspace_open" }),
        setupTerminalId: null,
        error: null,
      },
    }),
  );
  return { client, ws, workspace: await creating };
}

test("a background agent in an existing workspace fails before sending on a host without background agents", async () => {
  const { client, ws, workspace } = await createWorkspaceHandle({
    providerUsageList: true,
    providersSnapshotCwd: true,
    ownedSubscriptions: true,
    backgroundWorkspaces: true,
  });
  const sentBefore = ws.sent.length;

  await expect(
    workspace.agents.create({ config: { provider: "codex/gpt-5.4" }, background: true }),
  ).rejects.toThrow("Update the host to use background agents.");
  expect(ws.sent).toHaveLength(sentBefore);

  const creating = client.agents.create({
    config: { provider: "codex/gpt-5.4" },
    cwd: "/repo/sdk",
    background: true,
  });
  expect(parseSentSessionMessage(ws.sent.at(-1))).toMatchObject({
    type: "create_agent_request",
    background: true,
  });
  expect(parseSentSessionMessage(ws.sent.at(-1))).not.toHaveProperty("workspaceId");
  creating.catch(() => {});
  await client.close();
});

test("a background agent in an existing workspace is sent to a host with background agents", async () => {
  const { client, ws, workspace } = await createWorkspaceHandle({
    providerUsageList: true,
    providersSnapshotCwd: true,
    ownedSubscriptions: true,
    backgroundWorkspaces: true,
    backgroundAgents: true,
  });

  const creating = workspace.agents.create({
    config: { provider: "codex/gpt-5.4" },
    background: true,
  });
  const request = parseSentSessionMessage(ws.sent.at(-1));
  expect(request).toMatchObject({
    type: "create_agent_request",
    workspaceId: "workspace_open",
    background: true,
  });
  ws.message(
    sessionMessage({
      type: "status",
      payload: {
        status: "agent_created",
        requestId: request.requestId,
        agentId: "agent_background",
        agent: createAgent({ id: "agent_background", workspaceId: "workspace_open" }),
      },
    }),
  );
  expect((await creating).id).toBe("agent_background");
  await client.close();
});

test("agent handles delegate create, send, timeline refetch, archive, and local updates", async () => {
  const { client, ws } = await connectClient();
  const createdAgent = createAgent();

  const createPromise = client.agents.create({
    config: { provider: "codex/gpt-5.4" },
    cwd: "/repo/sdk",
    prompt: "ship it",
  });
  const createRequest = parseSentSessionMessage(ws.sent.at(-1));
  expect(createRequest).toMatchObject({
    type: "create_agent_request",
    config: {
      provider: "codex",
      model: "gpt-5.4",
      cwd: "/repo/sdk",
    },
    initialPrompt: "ship it",
  });

  ws.message(
    sessionMessage({
      type: "status",
      payload: {
        status: "agent_created",
        requestId: createRequest.requestId,
        agentId: "agent_sdk",
        agent: createdAgent,
      },
    }),
  );

  const agent = await createPromise;
  expect(agent.id).toBe("agent_sdk");
  expect(agent.current()).toEqual(createdAgent);

  await observeAgents(client, ws);
  const updatedAgents: string[] = [];
  const unsubscribe = agent.subscribe((update) => {
    if (update.kind === "upsert") {
      updatedAgents.push(update.agent.title ?? "");
    }
  });
  const updatedAgent = createAgent({ title: "Updated" });
  ws.message(
    sessionMessage({
      type: "agent_update",
      payload: { subscriptionId: "agents-sdk", kind: "upsert", agent: updatedAgent, project: null },
    }),
  );
  expect(updatedAgents).toEqual(["Updated"]);
  expect(agent.current()).toEqual(updatedAgent);

  const sendPromise = agent.send("hello", {
    messageId: "message-sdk",
    activeTurnBehavior: "steer",
  });
  const sendRequest = parseSentSessionMessage(ws.sent.at(-1));
  expect(sendRequest).toMatchObject({
    type: "send_agent_message_request",
    agentId: "agent_sdk",
    text: "hello",
    messageId: "message-sdk",
    activeTurnBehavior: "steer",
  });

  ws.message(
    sessionMessage({
      type: "send_agent_message_response",
      payload: {
        requestId: sendRequest.requestId,
        agentId: "agent_sdk",
        accepted: true,
        error: null,
      },
    }),
  );
  await expect(sendPromise).resolves.toEqual({ messageId: "message-sdk" });

  const runPromise = agent.run("finish the task", {
    messageId: "run-message-sdk",
    activeTurnBehavior: "interrupt",
    timeoutMs: 30_000,
  });
  const runSendRequest = parseSentSessionMessage(ws.sent.at(-1));
  expect(runSendRequest).toMatchObject({
    type: "send_agent_message_request",
    agentId: "agent_sdk",
    text: "finish the task",
    messageId: "run-message-sdk",
    activeTurnBehavior: "interrupt",
  });
  ws.message(
    sessionMessage({
      type: "send_agent_message_response",
      payload: {
        requestId: runSendRequest.requestId,
        agentId: "agent_sdk",
        accepted: true,
        error: null,
      },
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  const waitRequest = parseSentSessionMessage(ws.sent.at(-1));
  expect(waitRequest).toMatchObject({
    type: "wait_for_finish_request",
    agentId: "agent_sdk",
    timeoutMs: 30_000,
  });
  const finishedAgent = createAgent({ title: "Finished" });
  ws.message(
    sessionMessage({
      type: "wait_for_finish_response",
      payload: {
        requestId: waitRequest.requestId,
        agentId: "agent_sdk",
        status: "idle",
        final: finishedAgent,
        error: null,
        lastMessage: "DONE",
      },
    }),
  );
  await expect(runPromise).resolves.toMatchObject({ status: "idle", lastMessage: "DONE" });
  expect(agent.current()).toEqual(finishedAgent);

  const defaultWaitPromise = agent.waitForFinish();
  const defaultWaitRequest = parseSentSessionMessage(ws.sent.at(-1));
  expect(defaultWaitRequest).toMatchObject({
    type: "wait_for_finish_request",
    agentId: "agent_sdk",
    timeoutMs: 10 * 60_000,
  });
  ws.message(
    sessionMessage({
      type: "wait_for_finish_response",
      payload: {
        requestId: defaultWaitRequest.requestId,
        agentId: "agent_sdk",
        status: "idle",
        final: finishedAgent,
        error: null,
        lastMessage: "DONE",
      },
    }),
  );
  await expect(defaultWaitPromise).resolves.toMatchObject({ status: "idle" });

  const timelineAgent = createAgent({ title: "Timeline" });
  const timelinePromise = agent.timeline.refetch({ limit: 5 });
  const timelineRequest = parseSentSessionMessage(ws.sent.at(-1));
  expect(timelineRequest).toMatchObject({
    type: "fetch_agent_timeline_request",
    agentId: "agent_sdk",
    limit: 5,
  });
  ws.message(
    sessionMessage({
      type: "fetch_agent_timeline_response",
      payload: {
        requestId: timelineRequest.requestId,
        agentId: "agent_sdk",
        agent: timelineAgent,
        direction: "tail",
        projection: "projected",
        epoch: "epoch-sdk",
        reset: false,
        staleCursor: false,
        gap: false,
        window: {
          minSeq: 0,
          maxSeq: 0,
          nextSeq: 0,
        },
        startCursor: null,
        endCursor: null,
        hasOlder: false,
        hasNewer: false,
        entries: [],
        error: null,
      },
    }),
  );
  await timelinePromise;
  expect(agent.current()).toEqual(timelineAgent);

  const appendPromise = agent.timeline.append({
    type: "plugin",
    id: "review-1",
    kind: "review",
    version: 1,
    data: { status: "running" },
  });
  const appendRequest = parseSentSessionMessage(ws.sent.at(-1));
  expect(appendRequest).toMatchObject({
    type: "agent.timeline.append.request",
    agentId: "agent_sdk",
    item: { id: "review-1", kind: "review" },
  });
  ws.message(
    sessionMessage({
      type: "agent.timeline.append.response",
      payload: { requestId: appendRequest.requestId, seq: 8, epoch: "epoch-sdk" },
    }),
  );
  await expect(appendPromise).resolves.toEqual({ seq: 8, epoch: "epoch-sdk" });

  const archivePromise = agent.archive();
  const archiveRequest = parseSentSessionMessage(ws.sent.at(-1));
  expect(archiveRequest).toMatchObject({
    type: "archive_agent_request",
    agentId: "agent_sdk",
  });
  ws.message(
    sessionMessage({
      type: "agent_archived",
      payload: {
        requestId: archiveRequest.requestId,
        agentId: "agent_sdk",
        archivedAt: "2026-05-16T01:00:00.000Z",
      },
    }),
  );
  await expect(archivePromise).resolves.toEqual({
    archivedAt: "2026-05-16T01:00:00.000Z",
  });
  expect(agent.current()?.archivedAt).toBe("2026-05-16T01:00:00.000Z");
  expect(agent.archivedAt).toBe("2026-05-16T01:00:00.000Z");

  unsubscribe();
  await client.close();
});

test("agent handles list the session's own commands through the existing daemon RPC", async () => {
  const { client, ws } = await connectClient();
  const agent = client.agents.ref("agent_sdk");

  const commandsPromise = agent.commands({ requestId: "agent-commands-request" });
  const request = parseSentSessionMessage(ws.sent.at(-1));
  expect(request).toMatchObject({
    type: "list_commands_request",
    agentId: "agent_sdk",
    requestId: "agent-commands-request",
  });

  ws.message(
    sessionMessage({
      type: "list_commands_response",
      payload: {
        requestId: "agent-commands-request",
        agentId: "agent_sdk",
        commands: [
          {
            name: "brainstorming",
            description: "Turn an idea into a design",
            argumentHint: "[topic]",
            kind: "skill",
          },
          {
            name: "usage",
            description: "Show usage",
            argumentHint: "",
            kind: "command",
          },
        ],
        error: null,
      },
    }),
  );

  await expect(commandsPromise).resolves.toMatchObject({
    agentId: "agent_sdk",
    error: null,
    commands: [
      { name: "brainstorming", kind: "skill" },
      { name: "usage", kind: "command" },
    ],
  });
  await client.close();
});

test("agent handles expose the observed snapshot through readonly properties", async () => {
  const { client, ws } = await connectClient();
  const agent = client.agents.ref("agent_sdk");

  expect(agent.capabilities).toBeNull();
  expect(agent.availableModes).toBeNull();
  expect(agent.pendingPermissions).toBeNull();
  expect(agent.activeTurn).toBeNull();
  expect(agent.lastUsage).toBeNull();
  expect(agent.lastError).toBeNull();
  expect(agent.features).toBeNull();
  expect(agent.runtimeInfo).toBeNull();
  expect(agent.archivedAt).toBeNull();

  const observedAgent = createAgent({
    capabilities: {
      supportsStreaming: false,
      supportsSessionPersistence: false,
      supportsDynamicModes: true,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsRewindBoth: true,
      supportsRewindConversation: true,
      supportsRewindFiles: true,
      supportsToolInvocations: false,
    },
    availableModes: [{ id: "plan", label: "Plan" }],
    pendingPermissions: [{ id: "permission-sdk", provider: "codex", name: "shell", kind: "tool" }],
    activeTurn: { turnId: "turn-sdk", startedAt: "2026-05-16T00:05:00.000Z" },
    lastUsage: { inputTokens: 120, outputTokens: 45, totalCostUsd: 0.02 },
    lastError: "provider exited",
    features: [{ type: "toggle", id: "web-search", label: "Web search", value: true }],
    runtimeInfo: { provider: "codex", sessionId: "session-sdk", model: "gpt-5.4" },
    archivedAt: "2026-05-16T02:00:00.000Z",
  });
  await observeAgents(client, ws);
  const unsubscribe = agent.subscribe(() => {});
  ws.message(
    sessionMessage({
      type: "agent_update",
      payload: {
        subscriptionId: "agents-sdk",
        kind: "upsert",
        agent: observedAgent,
        project: null,
      },
    }),
  );

  expect(agent.capabilities).toEqual(observedAgent.capabilities);
  expect(agent.availableModes).toEqual([{ id: "plan", label: "Plan" }]);
  expect(agent.pendingPermissions).toEqual([
    { id: "permission-sdk", provider: "codex", name: "shell", kind: "tool" },
  ]);
  expect(agent.activeTurn).toEqual({
    turnId: "turn-sdk",
    startedAt: "2026-05-16T00:05:00.000Z",
  });
  expect(agent.lastUsage).toEqual({ inputTokens: 120, outputTokens: 45, totalCostUsd: 0.02 });
  expect(agent.lastError).toBe("provider exited");
  expect(agent.features).toEqual([
    { type: "toggle", id: "web-search", label: "Web search", value: true },
  ]);
  expect(agent.runtimeInfo).toEqual({
    provider: "codex",
    sessionId: "session-sdk",
    model: "gpt-5.4",
  });
  expect(agent.archivedAt).toBe("2026-05-16T02:00:00.000Z");

  unsubscribe();
  await client.close();
});

test("provider actions delegate to existing provider RPCs and local snapshot updates", async () => {
  const { client, ws } = await connectClient();

  const modelsPromise = client.providers.listModels("codex", {
    cwd: "/repo/sdk",
    requestId: "provider-models-request",
  });
  expect(parseSentSessionMessage(ws.sent.at(-1))).toMatchObject({
    type: "list_provider_models_request",
    requestId: "provider-models-request",
    provider: "codex",
    cwd: "/repo/sdk",
  });
  ws.message(
    sessionMessage({
      type: "list_provider_models_response",
      payload: {
        requestId: "provider-models-request",
        provider: "codex",
        models: [{ provider: "codex", id: "gpt-5.4", label: "GPT-5.4" }],
        error: null,
        fetchedAt: "2026-05-16T00:00:00.000Z",
      },
    }),
  );
  await expect(modelsPromise).resolves.toMatchObject({
    provider: "codex",
    models: [{ provider: "codex", id: "gpt-5.4", label: "GPT-5.4" }],
  });

  const modesPromise = client.providers.listModes("codex", {
    cwd: "/repo/sdk",
    requestId: "provider-modes-request",
  });
  expect(parseSentSessionMessage(ws.sent.at(-1))).toMatchObject({
    type: "list_provider_modes_request",
    requestId: "provider-modes-request",
    provider: "codex",
    cwd: "/repo/sdk",
  });
  ws.message(
    sessionMessage({
      type: "list_provider_modes_response",
      payload: {
        requestId: "provider-modes-request",
        provider: "codex",
        modes: [{ id: "full-access", label: "Full Access" }],
        error: null,
        fetchedAt: "2026-05-16T00:00:00.000Z",
      },
    }),
  );
  await expect(modesPromise).resolves.toMatchObject({
    provider: "codex",
    modes: [{ id: "full-access", label: "Full Access" }],
  });

  const featuresPromise = client.providers.listFeatures(
    {
      provider: "codex/gpt-5.4",
      cwd: "/repo/sdk",
      modeId: "full-access",
      thinkingOptionId: "high",
      featureValues: { webSearch: true },
    },
    { requestId: "provider-features-request" },
  );
  expect(parseSentSessionMessage(ws.sent.at(-1))).toMatchObject({
    type: "list_provider_features_request",
    requestId: "provider-features-request",
    draftConfig: {
      provider: "codex",
      cwd: "/repo/sdk",
      modeId: "full-access",
      model: "gpt-5.4",
      thinkingOptionId: "high",
      featureValues: { webSearch: true },
    },
  });
  ws.message(
    sessionMessage({
      type: "list_provider_features_response",
      payload: {
        requestId: "provider-features-request",
        provider: "codex",
        features: [{ type: "toggle", id: "webSearch", label: "Web Search", value: true }],
        error: null,
        fetchedAt: "2026-05-16T00:00:00.000Z",
      },
    }),
  );
  await expect(featuresPromise).resolves.toMatchObject({
    provider: "codex",
    features: [{ type: "toggle", id: "webSearch", label: "Web Search", value: true }],
  });

  const availablePromise = client.providers.listAvailable({
    requestId: "providers-available-request",
  });
  expect(parseSentSessionMessage(ws.sent.at(-1))).toMatchObject({
    type: "list_available_providers_request",
    requestId: "providers-available-request",
  });
  ws.message(
    sessionMessage({
      type: "list_available_providers_response",
      payload: {
        requestId: "providers-available-request",
        providers: [{ provider: "codex", available: true, error: null }],
        error: null,
        fetchedAt: "2026-05-16T00:00:00.000Z",
      },
    }),
  );
  await expect(availablePromise).resolves.toMatchObject({
    providers: [{ provider: "codex", available: true, error: null }],
  });

  const snapshotPromise = client.providers.snapshot({
    cwd: "/repo/sdk",
    requestId: "providers-snapshot-request",
  });
  expect(parseSentSessionMessage(ws.sent.at(-1))).toMatchObject({
    type: "get_providers_snapshot_request",
    requestId: "providers-snapshot-request",
    cwd: "/repo/sdk",
  });
  ws.message(
    sessionMessage({
      type: "get_providers_snapshot_response",
      payload: {
        requestId: "providers-snapshot-request",
        entries: [{ provider: "codex", status: "ready", enabled: true }],
        generatedAt: "2026-05-16T00:00:00.000Z",
      },
    }),
  );
  await expect(snapshotPromise).resolves.toMatchObject({
    entries: [{ provider: "codex", status: "ready", enabled: true }],
  });

  const readyPromise = client.providers.waitForReady({ cwd: "/repo/sdk", timeoutMs: 5_000 });
  acknowledgeObservation(ws, "provider-wait");
  await new Promise((resolve) => setTimeout(resolve, 0));
  const readyRequest = parseSentSessionMessage(ws.sent.at(-1));
  expect(readyRequest).toMatchObject({
    type: "get_providers_snapshot_request",
    cwd: "/repo/sdk",
  });
  ws.message(
    sessionMessage({
      type: "get_providers_snapshot_response",
      payload: {
        requestId: readyRequest.requestId,
        cwd: "/repo/sdk",
        entries: [{ provider: "codex", status: "loading", enabled: true }],
        generatedAt: "2026-05-16T00:00:00.000Z",
      },
    }),
  );
  ws.message(
    sessionMessage({
      type: "providers_snapshot_update",
      payload: {
        subscriptionId: "provider-wait",
        cwd: "/repo/other",
        entries: [{ provider: "codex", status: "ready", enabled: true }],
        generatedAt: "2026-05-16T00:00:30.000Z",
      },
    }),
  );
  ws.message(
    sessionMessage({
      type: "providers_snapshot_update",
      payload: {
        subscriptionId: "provider-wait",
        cwd: "/repo/sdk",
        entries: [{ provider: "codex", status: "ready", enabled: true }],
        generatedAt: "2026-05-16T00:00:01.000Z",
      },
    }),
  );
  await expect(readyPromise).resolves.toMatchObject({
    requestId: readyRequest.requestId,
    entries: [{ provider: "codex", status: "ready", enabled: true }],
    generatedAt: "2026-05-16T00:00:01.000Z",
  });

  const canonicalReadyPromise = client.providers.waitForReady({
    cwd: "/repo/./sdk",
    timeoutMs: 5_000,
  });
  acknowledgeObservation(ws, "provider-canonical-wait");
  await new Promise((resolve) => setTimeout(resolve, 0));
  const canonicalReadyRequest = parseSentSessionMessage(ws.sent.at(-1));
  ws.message(
    sessionMessage({
      type: "providers_snapshot_update",
      payload: {
        subscriptionId: "provider-canonical-wait",
        cwd: "/repo/sdk",
        entries: [{ provider: "codex", status: "ready", enabled: true }],
        generatedAt: "2026-05-16T00:00:02.000Z",
      },
    }),
  );
  ws.message(
    sessionMessage({
      type: "get_providers_snapshot_response",
      payload: {
        requestId: canonicalReadyRequest.requestId,
        cwd: "/repo/sdk",
        entries: [{ provider: "codex", status: "loading", enabled: true }],
        generatedAt: "2026-05-16T00:00:01.000Z",
      },
    }),
  );
  await expect(canonicalReadyPromise).resolves.toMatchObject({
    requestId: canonicalReadyRequest.requestId,
    cwd: "/repo/sdk",
    entries: [{ provider: "codex", status: "ready", enabled: true }],
  });

  const refreshPromise = client.providers.refresh({
    cwd: "/repo/sdk",
    providers: ["codex"],
    requestId: "providers-refresh-request",
  });
  expect(parseSentSessionMessage(ws.sent.at(-1))).toMatchObject({
    type: "refresh_providers_snapshot_request",
    requestId: "providers-refresh-request",
    cwd: "/repo/sdk",
    providers: ["codex"],
  });
  ws.message(
    sessionMessage({
      type: "refresh_providers_snapshot_response",
      payload: {
        requestId: "providers-refresh-request",
        acknowledged: true,
      },
    }),
  );
  await expect(refreshPromise).resolves.toEqual({
    requestId: "providers-refresh-request",
    acknowledged: true,
  });

  const diagnosticPromise = client.providers.diagnostic("codex", {
    requestId: "provider-diagnostic-request",
  });
  expect(parseSentSessionMessage(ws.sent.at(-1))).toMatchObject({
    type: "provider_diagnostic_request",
    requestId: "provider-diagnostic-request",
    provider: "codex",
  });
  ws.message(
    sessionMessage({
      type: "provider_diagnostic_response",
      payload: {
        requestId: "provider-diagnostic-request",
        provider: "codex",
        diagnostic: "Codex is ready.",
      },
    }),
  );
  await expect(diagnosticPromise).resolves.toEqual({
    requestId: "provider-diagnostic-request",
    provider: "codex",
    diagnostic: "Codex is ready.",
  });
  const usagePromise = client.providers.listUsage({
    requestId: "provider-usage-request",
  });
  expect(parseSentSessionMessage(ws.sent.at(-1))).toMatchObject({
    type: "provider.usage.list.request",
    requestId: "provider-usage-request",
  });
  ws.message(
    sessionMessage({
      type: "provider.usage.list.response",
      payload: {
        requestId: "provider-usage-request",
        fetchedAt: "2026-05-16T00:10:00.000Z",
        providers: [
          {
            providerId: "codex",
            displayName: "Codex",
            status: "available",
            planLabel: "pro",
            windows: [
              {
                id: "weekly",
                label: "Weekly limit",
                usedPct: 25,
                remainingPct: 75,
                resetsAt: "2026-05-20T00:00:00.000Z",
                tone: "ok",
              },
            ],
          },
        ],
      },
    }),
  );
  await expect(usagePromise).resolves.toEqual({
    requestId: "provider-usage-request",
    fetchedAt: "2026-05-16T00:10:00.000Z",
    providers: [
      {
        providerId: "codex",
        displayName: "Codex",
        status: "available",
        planLabel: "pro",
        windows: [
          {
            id: "weekly",
            label: "Weekly limit",
            usedPct: 25,
            remainingPct: 75,
            resetsAt: "2026-05-20T00:00:00.000Z",
            tone: "ok",
          },
        ],
      },
    ],
  });

  const snapshotUpdates: string[] = [];
  const snapshotModelDefaults: Array<string | undefined> = [];
  const unsubscribe = client.providers.subscribe((update) => {
    snapshotUpdates.push(update.generatedAt);
    snapshotModelDefaults.push(update.entries[0]?.models?.[0]?.defaultThinkingOptionId);
  });
  expect(parseSentSessionMessage(ws.sent.at(-1))).toMatchObject({
    type: "session.events.set_subscription.request",
    events: ["providers_snapshot_update"],
  });
  acknowledgeObservation(ws, "provider-updates");
  ws.message(
    sessionMessage({
      type: "providers_snapshot_update",
      payload: {
        subscriptionId: "provider-updates",
        cwd: "/repo/sdk",
        entries: [
          {
            provider: "codex",
            status: "ready",
            enabled: true,
            models: [
              {
                provider: "codex",
                id: "gpt-5.5",
                label: "GPT-5.5",
                thinkingOptions: [{ id: "high", label: "High", isDefault: true }],
              },
            ],
          },
        ],
        generatedAt: "2026-05-16T01:00:00.000Z",
      },
    }),
  );
  expect(snapshotUpdates).toEqual(["2026-05-16T01:00:00.000Z"]);
  expect(snapshotModelDefaults).toEqual(["high"]);

  unsubscribe();
  await client.close();
});

test("waitForReady reads an older host on the existing connection", async () => {
  const { client, ws } = await connectClient({});
  const waiting = client.providers.waitForReady({ cwd: "/repo/./sdk" });
  await expect
    .poll(() => parseSentSessionMessage(ws.sent.at(-1)).type)
    .toBe("get_providers_snapshot_request");
  const request = parseSentSessionMessage(ws.sent.at(-1));
  ws.message(
    sessionMessage({
      type: "get_providers_snapshot_response",
      payload: {
        requestId: request.requestId,
        entries: [],
        generatedAt: "2026-09-11T00:00:00.000Z",
      },
    }),
  );
  await expect(waiting).resolves.toMatchObject({ entries: [] });
  expect(FakeWebSocket.instances).toHaveLength(1);
  await client.close();
});

test("provider usage requires the advertised host capability", async () => {
  const { client, ws } = await connectClient({});
  const sentBeforeUsage = ws.sent.length;

  await expect(client.providers.listUsage()).rejects.toThrow(
    "Update the host to list provider usage.",
  );
  expect(ws.sent).toHaveLength(sentBeforeUsage);

  await client.close();
});

test("config actions delegate to existing daemon config RPCs", async () => {
  const { client, ws } = await connectClient();

  const getPromise = client.config.get("config-get-request");
  expect(parseSentSessionMessage(ws.sent.at(-1))).toMatchObject({
    type: "get_daemon_config_request",
    requestId: "config-get-request",
  });
  ws.message(
    sessionMessage({
      type: "get_daemon_config_response",
      payload: {
        requestId: "config-get-request",
        config: {
          mcp: { injectIntoAgents: true },
          providers: {},
          autoArchiveAfterMerge: false,
        },
      },
    }),
  );
  await expect(getPromise).resolves.toEqual({
    requestId: "config-get-request",
    config: {
      mcp: { injectIntoAgents: true },
      providers: {},
      browserTools: { enabled: false },
      metadataGeneration: { providers: [] },
      autoArchiveAfterMerge: false,
      enableTerminalAgentHooks: false,
      appendSystemPrompt: "",
    },
  });

  const patchPromise = client.config.patch(
    {
      providers: {
        codex: {
          enabled: false,
        },
      },
    },
    "config-patch-request",
  );
  expect(parseSentSessionMessage(ws.sent.at(-1))).toMatchObject({
    type: "set_daemon_config_request",
    requestId: "config-patch-request",
    config: {
      providers: {
        codex: {
          enabled: false,
        },
      },
    },
  });
  ws.message(
    sessionMessage({
      type: "set_daemon_config_response",
      payload: {
        requestId: "config-patch-request",
        config: {
          mcp: { injectIntoAgents: true },
          providers: {
            codex: {
              enabled: false,
            },
          },
          autoArchiveAfterMerge: false,
        },
      },
    }),
  );
  await expect(patchPromise).resolves.toEqual({
    requestId: "config-patch-request",
    config: {
      mcp: { injectIntoAgents: true },
      providers: {
        codex: {
          enabled: false,
        },
      },
      browserTools: { enabled: false },
      metadataGeneration: { providers: [] },
      autoArchiveAfterMerge: false,
      enableTerminalAgentHooks: false,
      appendSystemPrompt: "",
    },
  });

  await client.close();
});

test("agent config maps provider/model and provider-native options to the daemon", async () => {
  const { client, ws } = await connectClient({
    providerUsageList: true,
    providersSnapshotCwd: true,
    ownedSubscriptions: true,
    providerOptionControls: true,
  });
  const createdAgent = createAgent({
    model: "gpt-5.4",
    currentModeId: "full-access",
  });
  const createPromise = client.agents.create({
    config: {
      provider: "codex/gpt-5.4",
      modeId: "full-access",
      thinkingOptionId: "high",
      featureValues: { webSearch: true },
      options: {
        approval_policy: "never",
        sandbox_mode: "workspace-write",
        sandbox_workspace_write: {
          writable_roots: ["/repo/sdk"],
          network_access: false,
        },
      },
    },
    cwd: "/repo/sdk",
    prompt: "use configured provider",
  });
  const request = parseSentSessionMessage(ws.sent.at(-1));
  expect(request).toMatchObject({
    type: "create_agent_request",
    config: {
      provider: "codex",
      cwd: "/repo/sdk",
      model: "gpt-5.4",
      modeId: "full-access",
      thinkingOptionId: "high",
      providerOptions: {
        webSearch: true,
        approval_policy: "never",
        sandbox_mode: "workspace-write",
        sandbox_workspace_write: {
          writable_roots: ["/repo/sdk"],
          network_access: false,
        },
      },
    },
    initialPrompt: "use configured provider",
  });

  ws.message(
    sessionMessage({
      type: "status",
      payload: {
        status: "agent_created",
        requestId: request.requestId,
        agentId: "agent_sdk",
        agent: createdAgent,
      },
    }),
  );

  const agent = await createPromise;
  expect(agent.current()).toEqual(createdAgent);

  await client.close();
});

test("agent config requires provider/model syntax", async () => {
  const { client } = await connectClient();

  await expect(
    client.agents.create({
      config: { provider: "codex" },
      cwd: "/repo/sdk",
    }),
  ).rejects.toThrow('Expected config.provider in "provider/model" format');

  await client.close();
});

test("canceled timeline handles and captured state are collectible while their API stays alive", async () => {
  const source = `
    import assert from "node:assert/strict";
    import { createPaseoApi } from ${JSON.stringify(new URL("./index.ts", import.meta.url).href)};
    import { DaemonClient } from ${JSON.stringify(new URL("./daemon-client.ts", import.meta.url).href)};
    const drivers = [], apis = [];
    let errors = 0;
    async function batch(mode) {
      const driver = new DaemonClient({ url: "ws://127.0.0.1:1/ws", clientId: mode, reconnect: { enabled: false } });
      const scope = new AbortController();
      const api = createPaseoApi(driver, { signal: scope.signal });
      drivers.push(driver); apis.push(api);
      const refs = [], ready = [];
      for (let i = 0; i < 100; i++) {
        const state = { bytes: new Uint8Array(64 * 1024) };
        const handle = api.agents.ref("unconnected-agent").timeline.subscribe(update => {
          if (update.event.type === "error") errors++;
          return state.bytes[0];
        });
        refs.push({ handle: new WeakRef(handle), state: new WeakRef(state) });
        ready.push(handle.ready.catch(() => {}));
        if (mode === "callable") handle();
        if (mode === "release") await handle.release();
      }
      if (mode === "scope-abort") scope.abort();
      if (mode === "client-close") await driver.close();
      if (mode !== "active") await Promise.all(ready);
      return refs;
    }
    const groups = {};
    for (const mode of ["callable", "release", "scope-abort", "client-close", "active"]) groups[mode] = await batch(mode);
    async function collect() {
      for (let i = 0; i < 12; i++) { await new Promise(r => setImmediate(r)); global.gc(); }
    }
    const count = refs => ({ handles: refs.filter(r => r.handle.deref()).length, states: refs.filter(r => r.state.deref()).length });
    await collect();
    const live = Object.fromEntries(Object.entries(groups).map(([mode, refs]) => [mode, count(refs)]));
    console.log(JSON.stringify({ phase: "API alive", live, errors }));
    for (const api of apis) await api.dispose();
    await collect();
    const disposed = Object.fromEntries(Object.entries(groups).map(([mode, refs]) => [mode, count(refs)]));
    console.log(JSON.stringify({ phase: "API disposed", disposed }));
    for (const driver of drivers) await driver.close();
    for (const mode of ["callable", "release", "scope-abort", "client-close"]) assert.deepEqual(live[mode], { handles: 0, states: 0 }, mode);
    assert.deepEqual(live.active, { handles: 100, states: 100 }, "active ownership is retained");
    assert.equal(errors, 100, "client shutdown reports failure; explicit cancellation does not");
    for (const result of Object.values(disposed)) assert.deepEqual(result, { handles: 0, states: 0 });
  `;
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(PASEO_|EXPO_|E2E_|AGENT_BROWSER_)/.test(key)),
  );
  const result = await promisify(execFile)(
    process.execPath,
    ["--expose-gc", "--import", "tsx", "--input-type=module", "-e", source],
    { env, timeout: 15000 },
  );
  expect(result.stdout).toContain('"phase":"API alive"');
}, 20000);

test("qualified parents preserve foreign identity without resolving an equal local agent ID", async () => {
  const { client, ws } = await connectClient();
  const localParent = client.agents.ref("same-parent");
  expect(localParent.address).toEqual({ serverId: "srv_sdk_test", agentId: "same-parent" });
  const creating = client.agents.create({
    config: { provider: "codex/gpt-5.4" },
    cwd: "/repo/sdk",
    parent: { serverId: "srv_parent_elsewhere", agentId: "same-parent" },
    labels: { task: "preserved" },
  });
  const request = parseSentSessionMessage(ws.sent.at(-1));
  expect(request).not.toHaveProperty("callerAgentId");
  expect(request).toMatchObject({
    labels: {
      task: "preserved",
      "paseo.parent-agent-id": "same-parent",
      "paseo.parent-server-id": "srv_parent_elsewhere",
    },
  });
  ws.message(
    sessionMessage({
      type: "status",
      payload: {
        status: "agent_created",
        requestId: request.requestId,
        agentId: "agent_sdk",
        agent: createAgent(),
      },
    }),
  );
  await creating;
  await client.close();
  expect(localParent.address).toEqual({ serverId: "srv_sdk_test", agentId: "same-parent" });
});

test("agent reload reopens through the daemon RPC then returns the observed snapshot; refresh remains a read", async () => {
  const { client, ws } = await connectClient();
  try {
    const agent = client.agents.ref("agent_sdk");
    const snapshot = createAgent();
    const reloaded = agent.reload({ requestId: "reload-sdk" });
    expect(parseSentSessionMessage(ws.sent.at(-1))).toMatchObject({
      type: "refresh_agent_request",
      agentId: "agent_sdk",
      requestId: "reload-sdk",
    });
    ws.message(
      sessionMessage({
        type: "status",
        payload: {
          status: "agent_refreshed",
          requestId: "reload-sdk",
          agentId: "agent_sdk",
          timelineSize: 0,
        },
      }),
    );
    await expect
      .poll(() => parseSentSessionMessage(ws.sent.at(-1)).type)
      .toBe("fetch_agent_request");
    const fetched = parseSentSessionMessage(ws.sent.at(-1));
    ws.message(
      sessionMessage({
        type: "fetch_agent_response",
        payload: {
          requestId: fetched.requestId,
          agentId: "agent_sdk",
          agent: snapshot,
          project: null,
          error: null,
        },
      }),
    );
    expect(await reloaded).toEqual({ agent: snapshot, project: null });
    expect(agent.current()).toEqual(snapshot);
    const read = agent.refresh("snapshot-read");
    expect(parseSentSessionMessage(ws.sent.at(-1))).toMatchObject({
      type: "fetch_agent_request",
      requestId: "snapshot-read",
    });
    ws.message(
      sessionMessage({
        type: "fetch_agent_response",
        payload: {
          requestId: "snapshot-read",
          agentId: "agent_sdk",
          agent: snapshot,
          project: null,
          error: null,
        },
      }),
    );
    expect(await read).toEqual({ agent: snapshot, project: null });
  } finally {
    await client.close();
  }
});

const BACKGROUND_WORK_FEATURES = { ownedSubscriptions: true, agentBackgroundWork: true };
const SHELL_ITEM = {
  id: "bash-1",
  kind: "shell",
  description: "sleep 20",
  startedAt: "2026-10-06T10:00:00.000Z",
};

function answerBackgroundWorkList(ws: FakeWebSocket, items: unknown[]): void {
  const request = parseSentSessionMessage(ws.sent.at(-1));
  expect(request).toMatchObject({ type: "agent.background_work.list.request", agentId: "agent-a" });
  ws.message(
    sessionMessage({
      type: "agent.background_work.list.response",
      payload: { requestId: request.requestId, agentId: "agent-a", items, error: null },
    }),
  );
}

test("agent handles list background work", async () => {
  const { client, ws } = await connectClient(BACKGROUND_WORK_FEATURES);

  const pending = client.agents.ref("agent-a").backgroundWork.list();
  const request = parseSentSessionMessage(ws.sent.at(-1));
  expect(request).toMatchObject({ type: "agent.background_work.list.request", agentId: "agent-a" });
  ws.message(
    sessionMessage({
      type: "agent.background_work.list.response",
      payload: {
        requestId: request.requestId,
        agentId: "agent-a",
        items: [SHELL_ITEM],
        error: null,
      },
    }),
  );

  await expect(pending).resolves.toEqual([SHELL_ITEM]);
  await client.close();
});

test("agent handles follow only their own background work", async () => {
  const { client, ws } = await connectClient(BACKGROUND_WORK_FEATURES);
  const received: unknown[] = [];

  const unsubscribe = client.agents
    .ref("agent-a")
    .backgroundWork.subscribe((items) => received.push(items));
  expect(parseSentSessionMessage(ws.sent.at(-1))).toMatchObject({
    type: "session.events.set_subscription.request",
    events: ["agent.background_work.update"],
  });
  acknowledgeObservation(ws, "background-work-sdk");
  answerBackgroundWorkList(ws, []);
  await vi.waitFor(() => expect(received).toEqual([[]]));

  ws.message(
    sessionMessage({
      type: "agent.background_work.update",
      payload: { subscriptionId: "background-work-sdk", agentId: "agent-b", items: [SHELL_ITEM] },
    }),
  );
  ws.message(
    sessionMessage({
      type: "agent.background_work.update",
      payload: { subscriptionId: "background-work-sdk", agentId: "agent-a", items: [SHELL_ITEM] },
    }),
  );
  await vi.waitFor(() => expect(received).toEqual([[], [SHELL_ITEM]]));

  unsubscribe();
  ws.message(
    sessionMessage({
      type: "agent.background_work.update",
      payload: { subscriptionId: "background-work-sdk", agentId: "agent-a", items: [] },
    }),
  );
  expect(received).toEqual([[], [SHELL_ITEM]]);
  await client.close();
});

test("background work subscriptions list the current work again after a reconnect", async () => {
  const { client, ws } = await connectClient(BACKGROUND_WORK_FEATURES);
  const received: unknown[] = [];

  client.agents.ref("agent-a").backgroundWork.subscribe((items) => received.push(items));
  acknowledgeObservation(ws, "background-work-first");
  answerBackgroundWorkList(ws, [SHELL_ITEM]);
  await vi.waitFor(() => expect(received).toEqual([[SHELL_ITEM]]));

  const next = await reconnect(client, ws, BACKGROUND_WORK_FEATURES);
  acknowledgeObservation(next, "background-work-second");
  answerBackgroundWorkList(next, []);

  await vi.waitFor(() => expect(received).toEqual([[SHELL_ITEM], []]));
  await client.close();
});

test("background work subscriptions keep an update that overtakes their list", async () => {
  const { client, ws } = await connectClient(BACKGROUND_WORK_FEATURES);
  const received: unknown[] = [];

  client.agents.ref("agent-a").backgroundWork.subscribe((items) => received.push(items));
  acknowledgeObservation(ws, "background-work-sdk");
  await vi.waitFor(() =>
    expect(parseSentSessionMessage(ws.sent.at(-1))).toMatchObject({
      type: "agent.background_work.list.request",
    }),
  );
  const listRequest = parseSentSessionMessage(ws.sent.at(-1));
  ws.message(
    sessionMessage({
      type: "agent.background_work.update",
      payload: { subscriptionId: "background-work-sdk", agentId: "agent-a", items: [] },
    }),
  );
  ws.message(
    sessionMessage({
      type: "agent.background_work.list.response",
      payload: {
        requestId: listRequest.requestId,
        agentId: "agent-a",
        items: [SHELL_ITEM],
        error: null,
      },
    }),
  );

  await vi.waitFor(() => expect(received).toEqual([[]]));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(received).toEqual([[]]);
  await client.close();
});

test("background work subscriptions report a failed setup to onError", async () => {
  const { client, ws } = await connectClient(BACKGROUND_WORK_FEATURES);
  const received: unknown[] = [];
  const errors: unknown[] = [];
  client.agents.ref("agent-a").backgroundWork.subscribe((items) => received.push(items), {
    onError: (error) => errors.push(error),
  });
  const request = parseSentSessionMessage(ws.sent.at(-1));
  ws.message(
    sessionMessage({
      type: "session.events.set_subscription.response",
      payload: { requestId: request.requestId },
    }),
  );
  await vi.waitFor(() => expect(errors).toHaveLength(1));
  expect((errors[0] as Error).message).toContain("subscription ID");
  expect(received).toEqual([]);
  await client.close();
});

test("background work subscriptions report a failed list to onError", async () => {
  const { client, ws } = await connectClient(BACKGROUND_WORK_FEATURES);
  const received: unknown[] = [];
  const errors: unknown[] = [];

  client.agents.ref("agent-a").backgroundWork.subscribe((items) => received.push(items), {
    onError: (error) => errors.push(error),
  });
  acknowledgeObservation(ws, "background-work-sdk");
  await vi.waitFor(() =>
    expect(parseSentSessionMessage(ws.sent.at(-1))).toMatchObject({
      type: "agent.background_work.list.request",
    }),
  );
  const listRequest = parseSentSessionMessage(ws.sent.at(-1));
  ws.message(
    sessionMessage({
      type: "agent.background_work.list.response",
      payload: { requestId: listRequest.requestId, agentId: "agent-a", items: [], error: "boom" },
    }),
  );

  await vi.waitFor(() => expect(errors).toHaveLength(1));
  expect(errors[0]).toBeInstanceOf(Error);
  expect((errors[0] as Error).message).toContain("boom");
  expect(received).toEqual([]);
  await client.close();
});

test("background work asks for a host update when the daemon lacks it", async () => {
  const { client } = await connectClient({ ownedSubscriptions: true });
  const handle = client.agents.ref("agent-a");

  await expect(handle.backgroundWork.list()).rejects.toThrow("Update the host");
  expect(() => handle.backgroundWork.subscribe(() => {})).toThrow("Update the host");
  await client.close();
});

test("background stop sends the live item token and waits for the response", async () => {
  const { client, ws } = await connectClient({
    ...BACKGROUND_WORK_FEATURES,
    agentBackgroundWorkStop: true,
  });
  const item = { ...SHELL_ITEM, canStop: true, stopToken: "generation-1" };
  const pending = client.agents.ref("agent-a").backgroundWork.stop(item);
  const request = parseSentSessionMessage(ws.sent.at(-1));
  expect(request).toMatchObject({
    type: "agent.background_work.stop.request",
    agentId: "agent-a",
    itemId: item.id,
    stopToken: item.stopToken,
  });
  ws.message(
    sessionMessage({
      type: "agent.background_work.stop.response",
      payload: {
        requestId: request.requestId,
        agentId: "agent-a",
        itemId: item.id,
        error: "rejected",
      },
    }),
  );
  await expect(pending).rejects.toThrow("rejected");
  await client.close();
});

test("background stop rejects when the host does not advertise the operation", async () => {
  const { client } = await connectClient(BACKGROUND_WORK_FEATURES);
  await expect(
    client.agents
      .ref("agent-a")
      .backgroundWork.stop({ ...SHELL_ITEM, canStop: true, stopToken: "generation" }),
  ).rejects.toThrow("Update the host");
  await client.close();
});

const AGENT_QUEUE_FEATURES = { ownedSubscriptions: true, agentMessageQueue: true };
const QUEUED_ITEM = {
  id: "msg-1",
  seq: 1,
  enqueuedAt: "2026-11-30T08:00:00.000Z",
  text: "Check logs",
  sender: { kind: "user" as const },
  held: false,
  state: "queued" as const,
};

async function answerQueueList(ws: FakeWebSocket, held: boolean, items: unknown[]): Promise<void> {
  const request = await vi.waitFor(() => {
    const sent = parseSentSessionMessage(ws.sent.at(-1));
    expect(sent).toEqual({
      type: "agent.queue.sync.request",
      requestId: expect.any(String),
      args: { agentId: "agent-a" },
    });
    return sent;
  });
  ws.message(
    sessionMessage({
      type: "agent.queue.sync.response",
      payload: {
        requestId: request.requestId,
        sync: { mode: "snapshot", epoch: "epoch-1", headSeq: items.length, reason: "no_cursor" },
        snapshot: {
          items: items.map((value, index) => ({ seq: index + 1, value })),
          meta: { held },
        },
        error: null,
      },
    }),
  );
}

test("agent handles list, withdraw, and promote queue items", async () => {
  const { client, ws } = await connectClient(AGENT_QUEUE_FEATURES);
  const queue = client.agents.ref("agent-a").queue;

  const listed = queue.list();
  await answerQueueList(ws, true, [QUEUED_ITEM]);
  await expect(listed).resolves.toEqual({ held: true, items: [QUEUED_ITEM] });

  const withdrawn = queue.withdraw("msg-1");
  const withdrawReq = parseSentSessionMessage(ws.sent.at(-1));
  expect(withdrawReq).toMatchObject({
    type: "agent.queue.withdraw.request",
    agentId: "agent-a",
    messageId: "msg-1",
  });
  ws.message(
    sessionMessage({
      type: "agent.queue.withdraw.response",
      payload: {
        requestId: withdrawReq.requestId,
        agentId: "agent-a",
        messageId: "msg-1",
        withdrawn: true,
        item: QUEUED_ITEM,
        reason: null,
        error: null,
      },
    }),
  );
  await expect(withdrawn).resolves.toEqual({ withdrawn: true, item: QUEUED_ITEM });

  const promoted = queue.promote("msg-1", "steer");
  const promoteReq = parseSentSessionMessage(ws.sent.at(-1));
  expect(promoteReq).toMatchObject({
    type: "agent.queue.promote.request",
    agentId: "agent-a",
    messageId: "msg-1",
    activeTurnBehavior: "steer",
  });
  ws.message(
    sessionMessage({
      type: "agent.queue.promote.response",
      payload: {
        requestId: promoteReq.requestId,
        agentId: "agent-a",
        messageId: "msg-1",
        promoted: false,
        reason: "already_dispatching",
        error: null,
      },
    }),
  );
  await expect(promoted).resolves.toEqual({ promoted: false, reason: "already_dispatching" });
  await client.close();
});

test("agent queue subscriptions report a failed read that is being retried", async () => {
  const { client, ws } = await connectClient({ ...AGENT_QUEUE_FEATURES, syncErrorCodes: true });
  const received: unknown[] = [];
  const errors: string[] = [];
  client.agents.ref("agent-a").queue.subscribe((state) => received.push(state), {
    onError: (error) => errors.push(error.message),
  });
  const { requestId } = await vi.waitFor(() => {
    const sent = parseSentSessionMessage(ws.sent.at(-1));
    expect(sent).toMatchObject({ type: "agent.queue.sync.request" });
    return sent;
  });

  ws.message(
    sessionMessage({
      type: "agent.queue.sync.response",
      payload: { requestId, error: "SQLITE_BUSY: database is locked" },
    }),
  );

  await vi.waitFor(() => expect(errors).toEqual(["SQLITE_BUSY: database is locked"]));
  expect(received).toEqual([]);
  await client.close();
});

test("agent queue subscriptions sync with cursor, drop stale updates, and resync on reconnect", async () => {
  const { client, ws } = await connectClient(AGENT_QUEUE_FEATURES);
  const received: unknown[] = [];

  const unsubscribe = client.agents.ref("agent-a").queue.subscribe((state) => received.push(state));
  const subscribeReq = await vi.waitFor(() => {
    const sent = parseSentSessionMessage(ws.sent.at(-1));
    expect(sent).toEqual({
      type: "agent.queue.sync.request",
      requestId: expect.any(String),
      args: { agentId: "agent-a" },
      subscribe: {},
    });
    return sent;
  });
  ws.message(
    sessionMessage({
      type: "agent.queue.sync.response",
      payload: {
        requestId: subscribeReq.requestId,
        subscriptionId: "queue-sdk",
        sync: { mode: "snapshot", epoch: "epoch-1", headSeq: 2, reason: "no_cursor" },
        snapshot: { items: [], meta: { held: true } },
        error: null,
      },
    }),
  );
  await vi.waitFor(() => expect(received).toEqual([{ held: true, items: [] }]));

  // A frame the snapshot already covers is a duplicate and changes nothing.
  ws.message(
    sessionMessage({
      type: "agent.queue.update",
      payload: {
        subscriptionId: "queue-sdk",
        epoch: "epoch-1",
        prevSeq: 1,
        seq: 2,
        event: { upserts: [{ seq: 2, value: QUEUED_ITEM }], removals: [], meta: { held: false } },
      },
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(received).toEqual([{ held: true, items: [] }]);

  ws.message(
    sessionMessage({
      type: "agent.queue.update",
      payload: {
        subscriptionId: "queue-sdk",
        epoch: "epoch-1",
        prevSeq: 2,
        seq: 3,
        event: { upserts: [{ seq: 3, value: QUEUED_ITEM }], removals: [], meta: { held: false } },
      },
    }),
  );
  await vi.waitFor(() =>
    expect(received).toEqual([
      { held: true, items: [] },
      { held: false, items: [QUEUED_ITEM] },
    ]),
  );

  // Reconnect resubscribes from the cursor; an empty catch-up delivers nothing new.
  ws.readyState = 3;
  ws.onclose?.({ code: 1006, reason: "Connection lost" });
  const reconnecting = client.connect();
  const next = FakeWebSocket.instances[1];
  next.open();
  next.message(
    sessionMessage({
      type: "status",
      payload: {
        status: "server_info",
        serverId: "srv_sdk_test",
        hostname: null,
        version: null,
        features: AGENT_QUEUE_FEATURES,
      },
    }),
  );
  await reconnecting;
  await vi.waitFor(() =>
    expect(parseSentSessionMessage(next.sent.at(-1))).toMatchObject({
      type: "agent.queue.sync.request",
      args: { agentId: "agent-a" },
      subscribe: {},
      sync: { epoch: "epoch-1", afterSeq: 3 },
    }),
  );
  const reconnectReq = parseSentSessionMessage(next.sent.at(-1));
  next.message(
    sessionMessage({
      type: "agent.queue.sync.response",
      payload: {
        requestId: reconnectReq.requestId,
        subscriptionId: "queue-sdk-2",
        sync: { mode: "changes", epoch: "epoch-1", headSeq: 3 },
        delta: { upserts: [], removals: [] },
        error: null,
      },
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(received).toHaveLength(2);

  next.message(
    sessionMessage({
      type: "agent.queue.update",
      payload: {
        subscriptionId: "queue-sdk-2",
        epoch: "epoch-1",
        prevSeq: 3,
        seq: 4,
        event: { upserts: [], removals: [{ id: "msg-1", seq: 4 }] },
      },
    }),
  );
  await vi.waitFor(() =>
    expect(received).toEqual([
      { held: true, items: [] },
      { held: false, items: [QUEUED_ITEM] },
      { held: false, items: [] },
    ]),
  );

  unsubscribe();
  next.message(
    sessionMessage({
      type: "agent.queue.update",
      payload: {
        subscriptionId: "queue-sdk-2",
        epoch: "epoch-1",
        prevSeq: 4,
        seq: 5,
        event: { upserts: [{ seq: 5, value: QUEUED_ITEM }], removals: [], meta: { held: true } },
      },
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(received).toHaveLength(3);
  await client.close();
});

test("agent queue asks for a host update when the daemon lacks agentMessageQueue", async () => {
  const { client } = await connectClient({ ownedSubscriptions: true });
  const handle = client.agents.ref("agent-a");

  await expect(handle.queue.list()).rejects.toThrow("Update the host");
  await expect(handle.queue.withdraw("msg-1")).rejects.toThrow("Update the host");
  await expect(handle.queue.promote("msg-1", "steer")).rejects.toThrow("Update the host");
  expect(() => handle.queue.subscribe(() => {})).toThrow("Update the host");
  await client.close();
});

const AGENT_CONTROL_FEATURES = {
  unarchiveAgent: true,
  agentConfigApply: true,
  providerOptionControls: true,
  providerSwitching: true,
  imperativeProviderSwitch: true,
  agentMessageQueue: true,
  nonAgentMessageQueue: true,
  rewind: true,
  agentForkContext: true,
  agentForkContextCursor: true,
  ownedSubscriptions: true,
  agentTimelinePromptIndex: true,
};

/** Answers the newest request on the socket, echoing its request id. */
function answer(ws: FakeWebSocket, type: string, payload: object = {}): void {
  const { requestId } = parseSentSessionMessage(ws.sent.at(-1));
  ws.message(sessionMessage({ type, payload: { requestId, ...payload } }));
}

function lastSent(ws: FakeWebSocket): Record<string, unknown> {
  return parseSentSessionMessage(ws.sent.at(-1));
}

/** Answers the read a handle issues to adopt the result of its own change. */
async function answerSnapshotRead(ws: FakeWebSocket, snapshot: Partial<PaseoAgent>): Promise<void> {
  await expect.poll(() => lastSent(ws).type).toBe("fetch_agent_request");
  answer(ws, "fetch_agent_response", {
    agent: createAgent(snapshot),
    project: null,
    error: null,
  });
}

async function connectAgent(
  snapshot: Partial<PaseoAgent> = {},
): Promise<{ client: PaseoClient; ws: FakeWebSocket; agent: PaseoAgentHandle }> {
  const { client, ws } = await connectClient(AGENT_CONTROL_FEATURES);
  return { client, ws, agent: client.agents.ref(createAgent(snapshot)) };
}

test("agent handles read the rest of the observed snapshot through readonly properties", async () => {
  const { client } = await connectClient(AGENT_CONTROL_FEATURES);
  const unobserved = client.agents.ref("agent_sdk");
  const read = (agent: PaseoAgentHandle) => ({
    provider: agent.provider,
    title: agent.title,
    labels: agent.labels,
    model: agent.model,
    currentModeId: agent.currentModeId,
    thinkingOptionId: agent.thinkingOptionId,
    effectiveThinkingOptionId: agent.effectiveThinkingOptionId,
    requiresAttention: agent.requiresAttention,
    attentionReason: agent.attentionReason,
    attentionTimestamp: agent.attentionTimestamp,
    sessionMetrics: agent.sessionMetrics,
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
    lastUserMessageAt: agent.lastUserMessageAt,
    background: agent.background,
  });

  expect(Object.values(read(unobserved))).toEqual(Array(15).fill(null));

  const full = {
    provider: "claude",
    title: "Refactor auth",
    labels: { team: "core" },
    model: "claude-sonnet",
    currentModeId: "plan",
    thinkingOptionId: "high",
    effectiveThinkingOptionId: "high",
    requiresAttention: true,
    attentionReason: "permission" as const,
    attentionTimestamp: "2026-05-16T01:00:00.000Z",
    sessionMetrics: [{ id: "cost", label: "Cost", value: "$0.02" }],
    createdAt: "2026-05-16T00:00:00.000Z",
    updatedAt: "2026-05-16T01:00:00.000Z",
    lastUserMessageAt: "2026-05-16T00:30:00.000Z",
    background: true,
  };
  expect(read(client.agents.ref(createAgent(full)))).toEqual(full);

  const sparse = client.agents.ref(createAgent());
  expect(sparse.requiresAttention).toBe(false);
  expect(sparse.background).toBe(false);
  expect(typeof sparse.backgroundWork.list).toBe("function");

  await client.close();
});

test("agent handle cancel adopts the snapshot the daemon returns", async () => {
  const { client, ws, agent } = await connectAgent({ status: "running" });

  const cancelled = agent.cancel({ requestId: "cancel-1" });
  expect(lastSent(ws)).toEqual({
    type: "cancel_agent_request",
    agentId: "agent_sdk",
    requestId: "cancel-1",
  });
  answer(ws, "cancel_agent_response", {
    agentId: "agent_sdk",
    agent: createAgent({ status: "idle" }),
    error: null,
  });
  await expect(cancelled).resolves.toBeUndefined();
  expect(agent.status).toBe("idle");

  const unloaded = agent.cancel();
  answer(ws, "cancel_agent_response", { agentId: "agent_sdk", agent: null, error: null });
  await unloaded;
  expect(agent.status).toBe("idle");

  const failed = agent.cancel();
  answer(ws, "cancel_agent_response", { agentId: "agent_sdk", agent: null, error: "No session" });
  await expect(failed).rejects.toThrow("No session");

  await client.close();
});

test("agent handle delete forgets the cached snapshot", async () => {
  const { client, ws, agent } = await connectAgent();

  const deleted = agent.delete();
  expect(lastSent(ws)).toMatchObject({ type: "delete_agent_request", agentId: "agent_sdk" });
  answer(ws, "agent_deleted", { agentId: "agent_sdk" });

  await expect(deleted).resolves.toBeUndefined();
  expect(agent.current()).toBeNull();
  await client.close();
});

test("agent handle unarchive clears the cached archive timestamp", async () => {
  const { client, ws, agent } = await connectAgent({ archivedAt: "2026-05-16T02:00:00.000Z" });

  const unarchived = agent.unarchive();
  expect(lastSent(ws)).toMatchObject({ type: "agent.unarchive.request", agentId: "agent_sdk" });
  answer(ws, "agent.unarchive.response", { agentId: "agent_sdk", error: null });
  await unarchived;

  expect(agent.current()).not.toBeNull();
  expect(agent.archivedAt).toBeNull();
  await client.close();
});

test("agent handle clearAttention clears the cached attention state", async () => {
  const { client, ws, agent } = await connectAgent({
    requiresAttention: true,
    attentionReason: "finished",
    attentionTimestamp: "2026-05-16T01:00:00.000Z",
  });

  const cleared = agent.clearAttention();
  expect(lastSent(ws)).toMatchObject({ type: "clear_agent_attention", agentId: "agent_sdk" });
  answer(ws, "clear_agent_attention_response", { agentId: "agent_sdk", agents: [] });
  await cleared;

  expect(agent.requiresAttention).toBe(false);
  expect(agent.attentionReason).toBeNull();
  expect(agent.attentionTimestamp).toBeNull();
  await client.close();
});

test("agent handle clearAttention adopts the snapshot the host returns", async () => {
  const { client, ws } = await connectClient(AGENT_CONTROL_FEATURES);
  const agent = client.agents.ref("agent_sdk");
  const updatedAt = "2026-05-16T02:00:00.000Z";

  const cleared = agent.clearAttention();
  answer(ws, "clear_agent_attention_response", {
    agentId: "agent_sdk",
    agents: [createAgent({ updatedAt })],
  });
  await cleared;

  expect(agent.updatedAt).toBe(updatedAt);
  await client.close();
});

test("agent handle update adopts the title and labels the host stored", async () => {
  const { client, ws, agent } = await connectAgent({ title: "Old", labels: { keep: "yes" } });

  const updated = agent.update({ title: "  New title ", labels: { team: "core" } });
  expect(lastSent(ws)).toMatchObject({
    type: "update_agent_request",
    agentId: "agent_sdk",
    name: "  New title ",
    labels: { team: "core" },
  });
  expect(lastSent(ws)).not.toHaveProperty("title");
  answer(ws, "update_agent_response", { agentId: "agent_sdk", accepted: true, error: null });
  await answerSnapshotRead(ws, { title: "New title", labels: { keep: "yes", team: "core" } });
  await updated;
  expect(agent.title).toBe("New title");
  expect(agent.labels).toEqual({ keep: "yes", team: "core" });

  const rejected = agent.update({ title: "Rejected" });
  answer(ws, "update_agent_response", { agentId: "agent_sdk", accepted: false, error: "Nope" });
  await expect(rejected).rejects.toThrow("Nope");
  expect(agent.title).toBe("New title");
  await client.close();
});

test("agent handle without a snapshot does not read one after a change", async () => {
  const { client, ws } = await connectClient(AGENT_CONTROL_FEATURES);
  const agent = client.agents.ref("agent_sdk");

  const updated = agent.update({ title: "New title" });
  answer(ws, "update_agent_response", { agentId: "agent_sdk", accepted: true, error: null });
  await updated;

  expect(lastSent(ws).type).toBe("update_agent_request");
  expect(agent.current()).toBeNull();
  await client.close();
});

test("agent handle change resolves when the snapshot read afterwards fails", async () => {
  const { client, ws, agent } = await connectAgent({ model: "model-a" });

  const applied = agent.applyConfig({ model: "model-b" });
  answer(ws, "agent.config.apply.response", { agentId: "agent_sdk", accepted: true, error: null });
  await expect.poll(() => lastSent(ws).type).toBe("fetch_agent_request");
  answer(ws, "rpc_error", { requestType: "fetch_agent_request", error: "Unavailable" });

  await expect(applied).resolves.toEqual({ notice: null });
  expect(agent.model).toBe("model-a");
  await client.close();
});

test("agent handle applyConfig sends one atomic config request", async () => {
  const { client, ws, agent } = await connectAgent({ model: "model-a" });

  const applied = agent.applyConfig(
    {
      model: "claude-sonnet",
      modeId: "plan",
      thinkingOptionId: "high",
      options: { fast_mode: true },
    },
    { expectedProvider: "claude", requestId: "config-1" },
  );
  expect(lastSent(ws)).toEqual({
    type: "agent.config.apply.request",
    agentId: "agent_sdk",
    requestId: "config-1",
    expectedProvider: "claude",
    config: {
      modelId: "claude-sonnet",
      modeId: "plan",
      thinkingOptionId: "high",
      options: { fast_mode: true },
    },
  });
  const notice = { type: "warning", message: "Applies next turn" };
  answer(ws, "agent.config.apply.response", {
    agentId: "agent_sdk",
    accepted: true,
    error: null,
    notice,
  });
  await answerSnapshotRead(ws, { model: "claude-sonnet" });
  await expect(applied).resolves.toEqual({ notice });
  expect(agent.model).toBe("claude-sonnet");

  const reset = agent.applyConfig({ model: null });
  expect(lastSent(ws).config).toEqual({ modelId: null });
  answer(ws, "agent.config.apply.response", {
    agentId: "agent_sdk",
    accepted: true,
    error: null,
  });
  await answerSnapshotRead(ws, { model: "provider-default" });
  await expect(reset).resolves.toEqual({ notice: null });
  expect(agent.model).toBe("provider-default");
  await client.close();
});

test("agent handle rewind resolves without the wire envelope", async () => {
  const { client, ws, agent } = await connectAgent();

  const rewound = agent.rewind({ messageId: "msg-1", mode: "both" });
  expect(lastSent(ws)).toMatchObject({
    type: "agent.rewind.request",
    agentId: "agent_sdk",
    messageId: "msg-1",
    mode: "both",
  });
  answer(ws, "agent.rewind.response", { agentId: "agent_sdk", ok: true, error: null });
  await expect(rewound).resolves.toBeUndefined();

  const failed = agent.rewind({ messageId: "msg-2", mode: "files" });
  answer(ws, "agent.rewind.response", { agentId: "agent_sdk", ok: false, error: "No snapshot" });
  await expect(failed).rejects.toThrow("No snapshot");
  await client.close();
});

test("agent handle buildForkContext returns the context without the wire envelope", async () => {
  const { client, ws, agent } = await connectAgent();
  const boundaryCursor = { epoch: "epoch-1", seq: 4 };
  const attachment = { type: "text", mimeType: "text/plain", text: "history" };

  const built = agent.buildForkContext({ boundaryCursor, boundaryMessageId: "msg-1" });
  expect(lastSent(ws)).toMatchObject({
    type: "agent.fork_context.request",
    agentId: "agent_sdk",
    boundaryCursor,
    boundaryMessageId: "msg-1",
  });
  answer(ws, "agent.fork_context.response", {
    agentId: "agent_sdk",
    attachment,
    itemCount: 3,
    boundaryMessageId: "msg-1",
    error: null,
  });

  await expect(built).resolves.toStrictEqual({
    attachment,
    itemCount: 3,
    boundaryMessageId: "msg-1",
    boundaryCursor: null,
  });
  await client.close();
});

test("agent handle switchProvider switches without a prompt and adopts the snapshot", async () => {
  const { client, ws, agent } = await connectAgent();

  const switched = agent.switchProvider({
    provider: "claude",
    model: null,
    options: { fast_mode: true },
    activeTurnBehavior: "interrupt",
    requestId: "switch-1",
  });
  expect(lastSent(ws)).toEqual({
    type: "agent.provider.switch.request",
    requestId: "switch-1",
    agentId: "agent_sdk",
    provider: "claude",
    model: null,
    providerOptions: { fast_mode: true },
    activeTurnBehavior: "interrupt",
  });
  const snapshot = createAgent({ provider: "claude" });
  answer(ws, "agent.provider.switch.response", {
    agentId: "agent_sdk",
    accepted: true,
    error: null,
    agent: snapshot,
  });
  await expect(switched).resolves.toMatchObject({ agent: { provider: "claude" } });
  expect(agent.provider).toBe("claude");
  await client.close();
});

test("agent handle switchProvider sends only the fields it documents", async () => {
  const { client, ws, agent } = await connectAgent();
  const target = {
    provider: "claude",
    requestId: "switch-1",
    // Fields TypeScript lets through when the target is a variable.
    agentId: "another_agent",
    text: "Do not send this",
    messageId: "msg-1",
  };

  const switched = agent.switchProvider(target);
  expect(lastSent(ws)).toEqual({
    type: "agent.provider.switch.request",
    requestId: "switch-1",
    agentId: "agent_sdk",
    provider: "claude",
  });
  answer(ws, "agent.provider.switch.response", {
    agentId: "agent_sdk",
    accepted: true,
    error: null,
    agent: createAgent({ provider: "claude" }),
  });
  await switched;
  await client.close();
});

test("agent handle send queues a message that switches provider when it runs", async () => {
  const { client, ws, agent } = await connectAgent();

  const sent = agent.send("Later", {
    activeTurnBehavior: "queue",
    messageId: "msg-1",
    providerSwitch: { provider: "claude", model: "opus", options: { fast_mode: true } },
  });
  expect(lastSent(ws)).toEqual({
    type: "send_agent_message_request",
    requestId: expect.any(String),
    agentId: "agent_sdk",
    text: "Later",
    messageId: "msg-1",
    activeTurnBehavior: "queue",
    providerSwitch: { provider: "claude", model: "opus", providerOptions: { fast_mode: true } },
  });
  answer(ws, "send_agent_message_response", {
    agentId: "agent_sdk",
    accepted: true,
    error: null,
    deliveryStatus: "queued",
    messageId: "msg-1",
  });
  await expect(sent).resolves.toEqual({ messageId: "msg-1" });
  await client.close();
});

test("agent handle send translates a queued switch for a host without the imperative switch", async () => {
  const { client, ws } = await connectClient({
    ...AGENT_CONTROL_FEATURES,
    imperativeProviderSwitch: false,
  });
  const agent = client.agents.ref("agent_sdk");

  const sent = agent.send("Later", {
    activeTurnBehavior: "queue",
    messageId: "msg-1",
    providerSwitch: { provider: "claude", options: { fast_mode: true } },
  });
  expect(lastSent(ws)).toEqual({
    type: "agent.provider.switch.request",
    requestId: expect.any(String),
    agentId: "agent_sdk",
    provider: "claude",
    providerOptions: { fast_mode: true },
    text: "Later",
    messageId: "msg-1",
    activeTurnBehavior: "queue",
  });
  answer(ws, "agent.provider.switch.response", {
    agentId: "agent_sdk",
    accepted: true,
    error: null,
    deliveryStatus: "queued",
    messageId: "msg-1",
  });
  await expect(sent).resolves.toEqual({ messageId: "msg-1" });
  await client.close();
});

test("agent handle switchProvider adopts the snapshot carried by a failed switch", async () => {
  const { client, ws, agent } = await connectAgent();

  const switched = agent.switchProvider({ provider: "claude" });
  answer(ws, "agent.provider.switch.response", {
    agentId: "agent_sdk",
    accepted: false,
    error: "Prompt failed",
    agent: createAgent({ provider: "claude", status: "error" }),
  });

  await expect(switched).rejects.toBeInstanceOf(AgentProviderSwitchError);
  expect(agent.provider).toBe("claude");
  expect(agent.status).toBe("error");
  await client.close();
});

test("agent handle respondToPermission can wait for the daemon's confirmation", async () => {
  const { client, ws, agent } = await connectAgent();

  const responded = agent.respondToPermission({
    requestId: "perm-1",
    response: { behavior: "allow" },
    wait: true,
  });
  expect(lastSent(ws)).toEqual({
    type: "agent_permission_response",
    agentId: "agent_sdk",
    requestId: "perm-1",
    response: { behavior: "allow" },
  });
  answer(ws, "agent_permission_resolved", {
    agentId: "agent_sdk",
    subscriptionId: "sub-1",
    resolution: { behavior: "allow" },
  });
  await expect(responded).resolves.toBeUndefined();

  await expect(
    agent.respondToPermission({
      requestId: "perm-2",
      response: { behavior: "allow" },
      wait: true,
      timeoutMs: 1,
    }),
  ).rejects.toThrow("after 1ms");
  await client.close();
});

test("agent handle refuses to wait for confirmation when the client opted out of it", async () => {
  const { client, ws } = await connectClient(AGENT_CONTROL_FEATURES, {
    capabilities: { [CLIENT_CAPS.ownedSubscriptions]: false },
  });
  const framesBefore = ws.sent.length;

  await expect(
    client.agents.ref("agent_sdk").respondToPermission({
      requestId: "perm",
      response: { behavior: "allow" },
      wait: true,
    }),
  ).rejects.toThrow("ownedSubscriptions capability");
  expect(ws.sent).toHaveLength(framesBefore);
  await client.close();
});

test("agent handle control calls honor timeoutMs", async () => {
  const { client, agent } = await connectAgent();
  const options = { timeoutMs: 1 };
  const calls = [
    () => agent.cancel(options),
    () => agent.delete(options),
    () => agent.unarchive(options),
    () => agent.clearAttention(options),
    () => agent.update({ title: "x" }, options),
    () => agent.applyConfig({ modeId: "plan" }, options),
    () => agent.rewind({ messageId: "msg", mode: "files", ...options }),
    () => agent.buildForkContext(options),
    () => agent.switchProvider({ provider: "claude", ...options }),
    () => agent.timeline.search("needle", options),
    () => agent.timeline.listPrompts(options),
    () => agent.timeline.refetch(options),
  ];

  for (const call of calls) {
    await expect(call()).rejects.toThrow("after 1ms");
  }
  await client.close();
});

test("agent handle methods name the host feature an older daemon lacks", async () => {
  const { client, ws } = await connectClient({});
  const agent = client.agents.ref("agent_sdk");
  const framesBefore = ws.sent.length;
  const boundaryCursor = { epoch: "epoch-1", seq: 1 };
  const cases: [string, () => Promise<unknown>][] = [
    ["unarchiveAgent", () => agent.unarchive()],
    ["agentConfigApply", () => agent.applyConfig({ modeId: "plan" })],
    ["rewind", () => agent.rewind({ messageId: "msg", mode: "files" })],
    ["agentForkContext", () => agent.buildForkContext()],
    ["imperativeProviderSwitch", () => agent.switchProvider({ provider: "claude" })],
    [
      "ownedSubscriptions",
      () =>
        agent.respondToPermission({
          requestId: "perm",
          response: { behavior: "allow" },
          wait: true,
        }),
    ],
    ["agentTimelinePromptIndex", () => agent.timeline.listPrompts()],
  ];

  for (const [feature, call] of cases) {
    const error = await call().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(HostFeatureUnsupportedError);
    expect(error).toMatchObject({ feature, message: expect.stringMatching(/^Update the/) });
  }
  expect(ws.sent).toHaveLength(framesBefore);

  const { client: partial } = await connectClient({
    providerSwitching: true,
    agentForkContext: true,
  });
  const partialAgent = partial.agents.ref("agent_sdk");
  await expect(partialAgent.buildForkContext({ boundaryCursor })).rejects.toMatchObject({
    feature: "agentForkContextCursor",
  });
  await expect(partialAgent.switchProvider({ provider: "claude" })).rejects.toMatchObject({
    feature: "imperativeProviderSwitch",
  });

  await partial.close();
  await client.close();
});

test("agent timeline search pages through matches without the wire envelope", async () => {
  const { client, ws, agent } = await connectAgent();

  const first = agent.timeline.search("ECONNREFUSED", { requestId: "search-1" });
  expect(lastSent(ws)).toEqual({
    type: "agent.timeline.search.request",
    requestId: "search-1",
    agentId: "agent_sdk",
    query: "ECONNREFUSED",
  });
  const location = { seq: 7, role: "assistant", count: 2 };
  answer(ws, "agent.timeline.search.response", {
    agentId: "agent_sdk",
    epoch: "epoch-1",
    locations: [location],
    nextCursor: 7,
    error: null,
  });
  await expect(first).resolves.toStrictEqual({
    epoch: "epoch-1",
    locations: [location],
    nextCursor: 7,
  });

  const next = agent.timeline.search("ECONNREFUSED", { cursor: 7 });
  expect(lastSent(ws)).toMatchObject({ cursor: 7 });
  answer(ws, "agent.timeline.search.response", {
    agentId: "agent_sdk",
    epoch: "epoch-1",
    locations: [],
    nextCursor: null,
    error: "History changed; search again",
  });
  await expect(next).rejects.toThrow("History changed; search again");
  await client.close();
});

test("agent timeline listPrompts returns the prompt index without the wire envelope", async () => {
  const { client, ws, agent } = await connectAgent();

  const listed = agent.timeline.listPrompts();
  expect(lastSent(ws)).toMatchObject({
    type: "agent.timeline.list_prompts.request",
    agentId: "agent_sdk",
  });
  const prompt = { seq: 1, timestamp: "2026-05-16T00:00:00.000Z", preview: "First" };
  answer(ws, "agent.timeline.list_prompts.response", {
    agentId: "agent_sdk",
    epoch: "epoch-1",
    prompts: [prompt],
    error: null,
  });

  await expect(listed).resolves.toStrictEqual({ epoch: "epoch-1", prompts: [prompt] });
  await client.close();
});

test("agent timeline pages() and fetchAll() paginate bounded requests, update snapshot, and honor AbortSignal", async () => {
  const { client, ws, agent } = await connectAgent();
  const updatedAgent = createAgent({ title: "Paged Agent" });
  const replyPage = (
    seqs: number[],
    opts: {
      direction: "tail" | "before";
      hasOlder: boolean;
      maxSeq: number;
      agent?: ReturnType<typeof createAgent> | null;
    },
  ) =>
    answer(ws, "fetch_agent_timeline_response", {
      agentId: "agent_sdk",
      agent: opts.agent ?? null,
      direction: opts.direction,
      projection: "projected",
      epoch: "epoch-1",
      reset: false,
      staleCursor: false,
      gap: false,
      window: { minSeq: 1, maxSeq: opts.maxSeq, nextSeq: opts.maxSeq + 1 },
      startCursor: { epoch: "epoch-1", seq: seqs[0]! },
      endCursor: { epoch: "epoch-1", seq: seqs.at(-1)! },
      hasOlder: opts.hasOlder,
      hasNewer: opts.direction === "before",
      entries: seqs.map((seq) => ({
        provider: "claude" as const,
        item: { type: "user_message" as const, text: `msg-${seq}` },
        timestamp: `2026-05-16T00:00:0${seq}.000Z`,
        seqStart: seq,
        seqEnd: seq,
        sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
        collapsed: [],
      })),
      error: null,
    });

  const collected: number[][] = [];
  const walk = (async () => {
    for await (const page of agent.timeline.pages({ limit: 2 })) {
      collected.push(page.entries.map((entry) => entry.seqStart));
    }
  })();
  await vi.waitFor(() =>
    expect(lastSent(ws)).toMatchObject({
      type: "fetch_agent_timeline_request",
      direction: "tail",
      limit: 2,
    }),
  );
  replyPage([2, 3], { direction: "tail", hasOlder: true, maxSeq: 3, agent: updatedAgent });
  await vi.waitFor(() =>
    expect(lastSent(ws)).toMatchObject({
      type: "fetch_agent_timeline_request",
      direction: "before",
      cursor: { epoch: "epoch-1", seq: 2 },
      limit: 2,
    }),
  );
  replyPage([1], { direction: "before", hasOlder: false, maxSeq: 3 });
  await walk;
  expect(collected).toEqual([[2, 3], [1]]);
  expect(agent.current()).toEqual(updatedAgent);

  const allPromise = agent.timeline.fetchAll({ pageSize: 2, maxEntries: 3 });
  await vi.waitFor(() =>
    expect(lastSent(ws)).toMatchObject({
      type: "fetch_agent_timeline_request",
      direction: "tail",
      limit: 2,
    }),
  );
  replyPage([3, 4], { direction: "tail", hasOlder: true, maxSeq: 4 });
  await vi.waitFor(() =>
    expect(lastSent(ws)).toMatchObject({
      type: "fetch_agent_timeline_request",
      direction: "before",
      cursor: { epoch: "epoch-1", seq: 3 },
      limit: 2,
    }),
  );
  replyPage([1, 2], { direction: "before", hasOlder: false, maxSeq: 4 });
  const all = await allPromise;
  expect(all.entries.map((entry) => entry.seqStart)).toEqual([2, 3, 4]);
  expect(all).toMatchObject({
    startCursor: { epoch: "epoch-1", seq: 2 },
    truncated: true,
    hasOlder: true,
    pageCount: 2,
  });

  const abortController = new AbortController();
  const abortedWalk = (async () => {
    for await (const _page of agent.timeline.pages({ signal: abortController.signal })) {
      // aborted before response
    }
  })();
  await vi.waitFor(() =>
    expect(lastSent(ws)).toMatchObject({
      type: "fetch_agent_timeline_request",
      direction: "tail",
      limit: 200,
    }),
  );
  abortController.abort();
  await expect(abortedWalk).rejects.toMatchObject({ name: "AbortError" });
  await client.close();
});

interface GatedSdkCall {
  /** The `server_info.features` flag an older host lacks; the call must name it. */
  feature?: string;
  /** What that older host still advertises. */
  olderHost?: Record<string, boolean>;
  call: (client: PaseoClient) => unknown;
}

interface RequestCall extends GatedSdkCall {
  call: (client: PaseoClient, options?: { timeoutMs: number }) => Promise<unknown>;
}

const SCHEDULE_AGENT_ID = "00000000-0000-4000-8000-000000000001";
const PROVIDER_SESSION = { providerId: "codex", providerHandleId: "thread-1", cwd: "/repo/sdk" };

/** Calls that take request options. Each is checked for its gate and its `timeoutMs`. */
const requestOptionCalls: Record<string, RequestCall> = {
  "workspace.clearAttention": { call: (c, o) => c.workspaces.ref("w").clearAttention(o) },
  "workspace.markUnread": {
    feature: "workspaceMarkUnread",
    call: (c, o) => c.workspaces.ref("w").markUnread(o),
  },
  "workspace.inspectRecovery": {
    feature: "workspaceRecovery",
    call: (c, o) => c.workspaces.ref("w").inspectRecovery(o),
  },
  "workspace.restore": {
    feature: "workspaceRecovery",
    call: (c, o) => c.workspaces.ref("w").restore(o),
  },
  "workspace.scripts.list": {
    feature: "workspaceScriptManagement",
    call: (c, o) => c.workspaces.ref("w").scripts.list(o),
  },
  "workspace.scripts.start": {
    feature: "workspaceScriptManagement",
    call: (c, o) => c.workspaces.ref("w").scripts.start("web", o),
  },
  "workspace.scripts.stop": {
    feature: "workspaceScriptManagement",
    call: (c, o) => c.workspaces.ref("w").scripts.stop("web", o),
  },
  "workspaces.listArchived": {
    feature: "workspaceArchiveList",
    call: (c, o) => c.workspaces.listArchived(o),
  },
  "workspaces.labels.list": {
    feature: "workspaceLabels",
    call: (c, o) => c.workspaces.labels.list(o),
  },
  "workspaces.labels.update": {
    feature: "workspaceLabels",
    call: (c, o) => c.workspaces.labels.update({ name: "x", newName: "y", ...o }),
  },
  "workspaces.labels.inspectDelete": {
    feature: "workspaceLabels",
    call: (c, o) => c.workspaces.labels.inspectDelete("x", o),
  },
  "workspaces.labels.delete": {
    feature: "workspaceLabels",
    call: (c, o) => c.workspaces.labels.delete("x", o),
  },
  "terminal.rename": {
    feature: "workspaceTerminals",
    call: (c, o) => c.terminals.ref("t").rename("Build", o),
  },
  "schedules.list": { call: (c, o) => c.schedules.list(o) },
  "schedules.inspect": { call: (c, o) => c.schedules.inspect("s", o) },
  "schedules.logs": { call: (c, o) => c.schedules.logs("s", o) },
  "schedules.create": {
    call: (c, o) =>
      c.schedules.create({
        prompt: "p",
        cadence: { type: "cron", expression: "0 9 * * *" },
        target: { type: "agent", agentId: SCHEDULE_AGENT_ID },
        ...o,
      }),
  },
  "schedules.update": { call: (c, o) => c.schedules.update("s", { name: "n", ...o }) },
  "schedules.pause": { call: (c, o) => c.schedules.pause("s", o) },
  "schedules.resume": { call: (c, o) => c.schedules.resume("s", o) },
  "schedules.delete": { call: (c, o) => c.schedules.delete("s", o) },
  "schedules.runOnce": { call: (c, o) => c.schedules.runOnce("s", o) },
  "usage.list": { feature: "usageSources", call: (c, o) => c.usage.list(o) },
  "projects.add": { feature: "projectAdd", call: (c, o) => c.projects.add("/repo", o) },
  "projects.rename": { call: (c, o) => c.projects.rename("p", "Name", o) },
  "projects.remove": { feature: "projectRemove", call: (c, o) => c.projects.remove("p", o) },
  "agents.listRecentProviderSessions": {
    call: (c, o) => c.agents.listRecentProviderSessions(o),
  },
  "agents.listRecentProviderSessions query": {
    feature: "importSessionSearch",
    call: (c, o) => c.agents.listRecentProviderSessions({ query: "login", ...o }),
  },
  "agents.import": { call: (c, o) => c.agents.import({ ...PROVIDER_SESSION, ...o }) },
  "agents.import workspaceId": {
    feature: "importSessionWorkspaceTarget",
    call: (c, o) => c.agents.import({ ...PROVIDER_SESSION, workspaceId: "w", ...o }),
  },
};

const gatedSdkCalls: Record<string, GatedSdkCall> = {
  "agent.setMetadata": { call: (c) => c.agents.ref("a").setMetadata({}) },
  "agent.send queued": {
    call: (c) => c.agents.ref("a").send("hi", { activeTurnBehavior: "queue" }),
  },
  "agent.run queued": { call: (c) => c.agents.ref("a").run("hi", { activeTurnBehavior: "queue" }) },
  "agent.respondToPermission and wait": {
    call: (c) =>
      c.agents
        .ref("a")
        .respondToPermission({ requestId: "r", response: { behavior: "allow" }, wait: true }),
  },
  "agent.unarchive": { call: (c) => c.agents.ref("a").unarchive() },
  "agent.applyConfig": { call: (c) => c.agents.ref("a").applyConfig({ modeId: "plan" }) },
  "agent.rewind": { call: (c) => c.agents.ref("a").rewind({ messageId: "m", mode: "files" }) },
  "agent.buildForkContext": { call: (c) => c.agents.ref("a").buildForkContext() },
  "agent.switchProvider": {
    call: (c) => c.agents.ref("a").switchProvider({ provider: "claude" }),
  },
  "agent.send with a provider switch": {
    call: (c) =>
      c.agents
        .ref("a")
        .send("hi", { activeTurnBehavior: "queue", providerSwitch: { provider: "claude" } }),
  },
  "agent.timeline.listPrompts": { call: (c) => c.agents.ref("a").timeline.listPrompts() },
  "agent.backgroundWork.list": { call: (c) => c.agents.ref("a").backgroundWork.list() },
  "agent.backgroundWork.stop": {
    call: (c) =>
      c.agents.ref("a").backgroundWork.stop({ ...SHELL_ITEM, canStop: true, stopToken: "t" }),
  },
  "agent.backgroundWork.subscribe": {
    call: (c) => c.agents.ref("a").backgroundWork.subscribe(() => {}),
  },
  "agent.providerSubagents.list": { call: (c) => c.agents.ref("a").providerSubagents.list() },
  "agent.providerSubagents.archive": { call: (c) => c.agents.ref("a").providerSubagents.archive() },
  "agent.providerSubagents.timeline": {
    call: (c) => c.agents.ref("a").providerSubagents.timeline("s"),
  },
  "agent.queue.list": { call: (c) => c.agents.ref("a").queue.list() },
  "agent.queue.withdraw": { call: (c) => c.agents.ref("a").queue.withdraw("m") },
  "agent.queue.promote": { call: (c) => c.agents.ref("a").queue.promote("m", "steer") },
  "agent.queue.subscribe": { call: (c) => c.agents.ref("a").queue.subscribe(() => {}) },
  "workspace.setMetadata": {
    call: (c) => c.workspaces.ref("w").setMetadata({}),
  },
  "workspace.setLabel": {
    feature: "workspaceLabels",
    call: (c) => c.workspaces.ref("w").setLabel("x", { assigned: true }),
  },
  "workspace.terminals.create": { call: (c) => c.workspaces.ref("w").terminals.create() },
  "workspace.terminals.list": { call: (c) => c.workspaces.ref("w").terminals.list() },
  "terminals.list": { call: (c) => c.terminals.list() },
  "terminal.write": { call: (c) => c.terminals.ref("t").write("text") },
  "terminal.capture": { call: (c) => c.terminals.ref("t").capture() },
  "terminal.kill": { call: (c) => c.terminals.ref("t").kill() },
  "terminal.subscribe": {
    feature: "workspaceTerminals",
    call: (c) => c.terminals.ref("t").subscribe(() => {}),
  },
  "providers.listUsage": { call: (c) => c.providers.listUsage() },
  "usage.list agentId": {
    feature: "usageSources",
    olderHost: { providerUsageList: true },
    call: (c) => c.usage.list({ agentId: "a" }),
  },
  "agents.subscribeAttention": {
    feature: "explicitEventSubscriptions",
    call: (c) => c.agents.subscribeAttention(() => {}),
  },
  ...requestOptionCalls,
  "workspaces.listArchived before": {
    feature: "archiveHeads",
    call: (c) =>
      c.workspaces.listArchived({
        before: { archivedAt: "2026-05-16T00:00:00.000Z", workspaceId: "w" },
      }),
  },
  "workspaces.labels.subscribe": {
    feature: "workspaceLabels",
    call: (c) => c.workspaces.labels.subscribe(() => {}),
  },
};

const lostClients: Record<string, () => Promise<PaseoClient>> = {
  "before connecting": async () =>
    createPaseoClient({
      url: "ws://daemon.test",
      webSocketFactory: (url) => new FakeWebSocket(url),
      reconnect: { enabled: false },
    }),
  "after losing the connection": async () => {
    const { client, ws } = await connectClient({});
    ws.onclose?.({ code: 1006, reason: "network lost" });
    return client;
  },
};

describe.each(Object.entries(lostClients))("SDK feature gates %s", (_state, createClient) => {
  test.each(Object.entries(gatedSdkCalls))(
    "%s reports the transport, not the host",
    async (_name, { call }) => {
      const client = await createClient();

      await expect(async () => call(client)).rejects.toMatchObject({
        message: "Transport not connected",
        code: "DAEMON_CONNECTION_LOST",
      });
      await client.close();
    },
  );
});

const featureGatedCalls = Object.entries(gatedSdkCalls).flatMap(
  ([name, { feature, olderHost, call }]) => (feature ? [{ name, feature, olderHost, call }] : []),
);
const everyGatedFeature = Object.fromEntries(
  featureGatedCalls.map(({ feature }) => [feature, true]),
);

test.each(featureGatedCalls)(
  "$name names the $feature feature an older host lacks and sends nothing",
  async ({ feature, olderHost, call }) => {
    const { client, ws } = await connectClient({
      ownedSubscriptions: true,
      ...everyGatedFeature,
      [feature]: false,
      ...olderHost,
    });
    const framesBefore = ws.sent.length;

    const failure = await (async () => call(client))().catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(HostFeatureUnsupportedError);
    expect(failure).toMatchObject({ feature, message: expect.stringMatching(/^Update the/) });
    expect(ws.sent).toHaveLength(framesBefore);
    await client.close();
  },
);

const PROVIDER_SUBAGENT_FEATURES = {
  ownedSubscriptions: true,
  providerSubagents: true,
  providerSubagentArchive: true,
  projectedSubagentTimeline: true,
};

const SUBAGENT = {
  id: "child-1",
  parentAgentId: "agent_sdk",
  provider: "claude",
  title: "Researcher",
  description: null,
  status: "completed" as const,
  createdAt: "2026-05-16T00:00:00.000Z",
  updatedAt: "2026-05-16T01:00:00.000Z",
  toolCallId: null,
  archivedAt: null,
};

test("agent handle lists and archives provider subagents without the wire envelope", async () => {
  const { client, ws } = await connectClient(PROVIDER_SUBAGENT_FEATURES);
  const { providerSubagents } = client.agents.ref("agent_sdk");

  const listed = providerSubagents.list();
  expect(lastSent(ws)).toEqual({
    type: "agent.provider_subagents.list.request",
    parentAgentId: "agent_sdk",
    requestId: expect.any(String),
  });
  answer(ws, "agent.provider_subagents.list.response", {
    parentAgentId: "agent_sdk",
    subagents: [SUBAGENT],
    error: null,
  });
  await expect(listed).resolves.toStrictEqual({ subagents: [SUBAGENT] });

  const withArchived = providerSubagents.list({ includeArchived: true, requestId: "list-1" });
  expect(lastSent(ws)).toMatchObject({ includeArchived: true, requestId: "list-1" });
  answer(ws, "agent.provider_subagents.list.response", {
    parentAgentId: "agent_sdk",
    subagents: [],
    error: null,
  });
  await expect(withArchived).resolves.toStrictEqual({ subagents: [] });

  const archived = providerSubagents.archive({
    subagentIds: ["child-1", "child-2"],
    parentSubagentId: null,
  });
  expect(lastSent(ws)).toMatchObject({
    type: "agent.provider_subagents.archive.request",
    parentAgentId: "agent_sdk",
    subagentIds: ["child-1", "child-2"],
    parentSubagentId: null,
  });
  const result = {
    archived: [{ subagentId: "child-1", archivedAt: "2026-05-16T02:00:00.000Z" }],
    skippedIds: ["child-2"],
  };
  answer(ws, "agent.provider_subagents.archive.response", {
    parentAgentId: "agent_sdk",
    ...result,
    error: null,
  });
  await expect(archived).resolves.toStrictEqual(result);

  const failed = providerSubagents.list();
  answer(ws, "agent.provider_subagents.list.response", {
    parentAgentId: "agent_sdk",
    subagents: [],
    error: "Agent not found",
  });
  await expect(failed).rejects.toThrow("Agent not found");
  await client.close();
});

test("agent handle reads a provider subagent timeline page", async () => {
  const { client, ws } = await connectClient(PROVIDER_SUBAGENT_FEATURES);
  const { providerSubagents } = client.agents.ref("agent_sdk");
  const cursor = { epoch: "epoch-1", seq: 4 };

  const read = providerSubagents.timeline("child-1", { direction: "before", cursor, limit: 20 });
  expect(lastSent(ws)).toMatchObject({
    type: "agent.provider_subagents.timeline.get.request",
    parentAgentId: "agent_sdk",
    subagentId: "child-1",
    direction: "before",
    cursor,
    limit: 20,
  });
  const page = {
    parentAgentId: "agent_sdk",
    subagentId: "child-1",
    provider: "claude",
    direction: "before",
    epoch: "epoch-1",
    reset: false,
    staleCursor: false,
    gap: false,
    window: { minSeq: 1, maxSeq: 3, nextSeq: 4 },
    hasOlder: false,
    hasNewer: true,
    rows: [
      {
        item: { type: "assistant_message", text: "Findings" },
        timestamp: "2026-05-16T00:00:00.000Z",
        seq: 3,
      },
    ],
  };
  answer(ws, "agent.provider_subagents.timeline.get.response", { ...page, error: null });
  await expect(read).resolves.toStrictEqual(page);
  await client.close();
});

test("agent handle delivers live events for its own provider subagents", async () => {
  const { client, ws } = await connectClient(PROVIDER_SUBAGENT_FEATURES);
  const events: unknown[] = [];
  const push = (payload: object) =>
    ws.message(
      sessionMessage({
        type: "agent.provider_subagents.update",
        payload: { subscriptionId: "subagents-1", ...payload },
      }),
    );

  const subscription = client.agents
    .ref("agent_sdk")
    .providerSubagents.subscribe((event) => events.push(event));
  expect(lastSent(ws)).toMatchObject({
    type: "session.events.set_subscription.request",
    events: ["agent.provider_subagents.update"],
  });
  acknowledgeObservation(ws, "subagents-1");
  await subscription.ready;

  const timeline = {
    subagentId: "child-1",
    provider: "claude",
    item: { type: "assistant_message", text: "Findings" },
    timestamp: "2026-05-16T00:00:00.000Z",
    seq: 1,
    epoch: "epoch-1",
  };
  push({ kind: "upsert", subagent: { ...SUBAGENT, parentAgentId: "agent_other" } });
  push({ kind: "timeline", parentAgentId: "agent_other", ...timeline });
  push({ kind: "remove", parentAgentId: "agent_other", subagentId: "child-1" });
  push({ kind: "upsert", subagent: SUBAGENT });
  push({ kind: "timeline", parentAgentId: "agent_sdk", ...timeline });
  push({ kind: "remove", parentAgentId: "agent_sdk", subagentId: "child-1" });

  expect(events).toStrictEqual([
    { type: "upsert", subagent: SUBAGENT },
    { type: "timeline", ...timeline },
    { type: "remove", subagentId: "child-1" },
  ]);

  await subscription.release();
  push({ kind: "upsert", subagent: SUBAGENT });
  expect(events).toHaveLength(3);
  await client.close();
});

test("provider subagent subscriptions report when live delivery is restored", async () => {
  const { client, ws } = await connectClient(PROVIDER_SUBAGENT_FEATURES);
  const events: unknown[] = [];

  client.agents.ref("agent_sdk").providerSubagents.subscribe((event) => events.push(event));
  acknowledgeObservation(ws, "subagents-first");

  const next = await reconnect(client, ws, PROVIDER_SUBAGENT_FEATURES);
  expect(events).toEqual([]);
  acknowledgeObservation(next, "subagents-second");

  await vi.waitFor(() => expect(events).toStrictEqual([{ type: "subscription_restored" }]));
  await client.close();
});

test("provider subagent subscriptions report a refused subscription as an error event", async () => {
  const { client, ws } = await connectClient(PROVIDER_SUBAGENT_FEATURES);
  const events: unknown[] = [];

  const subscription = client.agents
    .ref("agent_sdk")
    .providerSubagents.subscribe((event) => events.push(event));
  answer(ws, "rpc_error", {
    requestType: "session.events.set_subscription.request",
    error: "Not authorized",
  });

  await expect(subscription.ready).rejects.toThrow("Not authorized");
  expect(events).toStrictEqual([
    { type: "error", error: expect.stringContaining("Not authorized") },
  ]);
  await client.close();
});

test("disposing the API releases provider subagent subscriptions silently", async () => {
  const { client, ws } = await connectClient(PROVIDER_SUBAGENT_FEATURES);
  const events: unknown[] = [];
  const { providerSubagents } = client.agents.ref("agent_sdk");
  const established = providerSubagents.subscribe((event) => events.push(event));
  acknowledgeObservation(ws, "subagents-1");
  await established.ready;
  providerSubagents.subscribe((event) => events.push(event));
  const framesBefore = ws.sent.length;

  // The host accepts the second subscription only after disposal has started.
  const disposed = client.dispose();
  acknowledgeObservation(ws, "subagents-2");
  await disposed;
  for (const subscriptionId of ["subagents-1", "subagents-2"]) {
    ws.message(
      sessionMessage({
        type: "agent.provider_subagents.update",
        payload: { subscriptionId, kind: "upsert", subagent: SUBAGENT },
      }),
    );
  }

  expect(events).toEqual([]);
  expect(ws.sent.slice(framesBefore).map((frame) => parseSentSessionMessage(frame))).toMatchObject([
    { type: "subscription.release.request", subscriptionId: "subagents-1" },
    { type: "subscription.release.request", subscriptionId: "subagents-2" },
  ]);
  await client.close();
});

test("provider subagent subscriptions made while disconnected wait for the host", async () => {
  const { client, ws } = await connectClient(PROVIDER_SUBAGENT_FEATURES);
  ws.onclose?.({ code: 1006, reason: "Connection lost" });

  expect(() => client.agents.ref("agent_sdk").providerSubagents.subscribe(() => {})).not.toThrow();
  await client.close();
});

test("provider subagent methods name the host feature an older daemon lacks", async () => {
  const { client, ws } = await connectClient({ ownedSubscriptions: true });
  const { providerSubagents } = client.agents.ref("agent_sdk");
  const framesBefore = ws.sent.length;
  const cases: [string, () => Promise<unknown>][] = [
    ["providerSubagents", () => providerSubagents.list()],
    ["providerSubagentArchive", () => providerSubagents.archive()],
    ["projectedSubagentTimeline", () => providerSubagents.timeline("child-1")],
    ["providerSubagents", async () => providerSubagents.subscribe(() => {})],
  ];

  for (const [feature, call] of cases) {
    const error = await call().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(HostFeatureUnsupportedError);
    expect(error).toMatchObject({ feature, message: expect.stringMatching(/^Update the/) });
  }
  expect(ws.sent).toHaveLength(framesBefore);

  const { client: partial } = await connectClient({ providerSubagents: true });
  await expect(
    partial.agents.ref("agent_sdk").providerSubagents.list({ includeArchived: true }),
  ).rejects.toMatchObject({ feature: "providerSubagentArchive" });

  await partial.close();
  await client.close();
});

const WORKSPACE_FEATURES = {
  ownedSubscriptions: true,
  workspaceTerminals: true,
  workspaceLabels: true,
  workspaceMarkUnread: true,
  workspaceRecovery: true,
  workspaceArchiveList: true,
  archiveHeads: true,
  workspaceScriptManagement: true,
};

const EMPTY_LABEL_SYNC = { mode: "snapshot", generation: "g", headSeq: 0, removals: [] };

test("workspace handle clears attention and marks itself unread", async () => {
  const { client, ws } = await connectClient(WORKSPACE_FEATURES);
  const workspace = client.workspaces.ref("workspace_sdk");

  const cleared = workspace.clearAttention({ requestId: "clear-1" });
  expect(lastSent(ws)).toEqual({
    type: "workspace.clear_attention.request",
    workspaceId: "workspace_sdk",
    requestId: "clear-1",
  });
  answer(ws, "workspace.clear_attention.response", {
    workspaceId: "workspace_sdk",
    clearedAgentIds: [],
    results: [],
    success: true,
    error: null,
  });
  await expect(cleared).resolves.toBeUndefined();

  const unread = workspace.markUnread({ requestId: "unread-1" });
  expect(lastSent(ws)).toEqual({
    type: "workspace.mark_unread.request",
    workspaceId: "workspace_sdk",
    requestId: "unread-1",
  });
  answer(ws, "workspace.mark_unread.response", {
    workspaceId: "workspace_sdk",
    markedAgentId: null,
    success: false,
    error: "Nothing to mark",
  });
  await expect(unread).rejects.toThrow("Nothing to mark");
  await client.close();
});

// The host keeps an existing label's color; the plugin API e2e test covers that.
test.each([
  { name: "sends the requested color", color: "amber", sent: "amber" },
  { name: "defaults to violet", color: undefined, sent: "violet" },
] as const)("workspace.setLabel $name in one request", async ({ color, sent }) => {
  const { client, ws } = await connectClient(WORKSPACE_FEATURES);

  const labelled = client.workspaces
    .ref("workspace_sdk")
    .setLabel("Needs approval", { assigned: true, color });
  expect(lastSent(ws)).toMatchObject({
    type: "workspace.label.assignment.set.request",
    label: { name: "Needs approval", color: sent },
  });
  answer(ws, "workspace.label.assignment.set.response", {
    label: { name: "Needs approval", color: sent },
    workspaceLabels: ["Needs approval"],
  });

  await expect(labelled).resolves.toStrictEqual({ labels: ["Needs approval"] });
  await client.close();
});

test("workspace handle inspects recovery and restores an archived workspace", async () => {
  const { client, ws } = await connectClient(WORKSPACE_FEATURES);
  const workspace = client.workspaces.ref(
    createWorkspace({ archivingAt: "2026-05-16T00:00:00.000Z" }),
  );
  const state = {
    kind: "recoverable",
    workspaceId: workspace.id,
    workspaceName: "sdk",
    action: "restore",
    branch: "main",
  };

  const inspected = workspace.inspectRecovery({ requestId: "inspect-1" });
  expect(lastSent(ws)).toEqual({
    type: "workspace.recovery.inspect.request",
    workspaceId: workspace.id,
    requestId: "inspect-1",
  });
  answer(ws, "workspace.recovery.inspect.response", { state });
  await expect(inspected).resolves.toStrictEqual(state);

  const rejected = workspace.restore();
  answer(ws, "workspace.recovery.restore.response", {
    workspaceId: workspace.id,
    accepted: false,
    error: "Branch is gone",
  });
  await expect(rejected).rejects.toThrow("Branch is gone");
  expect(workspace.current()?.archivingAt).toBe("2026-05-16T00:00:00.000Z");

  const restored = workspace.restore({ requestId: "restore-1" });
  expect(lastSent(ws)).toEqual({
    type: "workspace.recovery.restore.request",
    workspaceId: workspace.id,
    requestId: "restore-1",
  });
  answer(ws, "workspace.recovery.restore.response", {
    workspaceId: workspace.id,
    accepted: true,
    error: null,
  });
  await expect(restored).resolves.toBeUndefined();
  expect(workspace.current()?.archivingAt).toBeNull();
  await client.close();
});

test("workspaces.listArchived returns a page without the wire envelope", async () => {
  const { client, ws } = await connectClient(WORKSPACE_FEATURES);
  const archived = {
    workspaceId: "workspace_old",
    projectId: "project_sdk",
    projectName: "SDK",
    name: "old",
    branch: null,
    archivedAt: "2026-05-16T00:00:00.000Z",
    agents: [{ id: "agent_old", title: "Refactor", provider: "claude" }],
  };

  const first = client.workspaces.listArchived();
  expect(lastSent(ws)).toEqual({
    type: "workspace.archive.list.request",
    limit: 50,
    requestId: expect.any(String),
  });
  answer(ws, "workspace.archive.list.response", { workspaces: [archived], hasMore: true });
  await expect(first).resolves.toStrictEqual({ workspaces: [archived], hasMore: true });

  const before = { archivedAt: archived.archivedAt, workspaceId: archived.workspaceId };
  const next = client.workspaces.listArchived({
    limit: 5,
    query: "old",
    workspaceId: "workspace_old",
    includeBackground: true,
    before,
    requestId: "page-2",
  });
  expect(lastSent(ws)).toEqual({
    type: "workspace.archive.list.request",
    limit: 5,
    query: "old",
    workspaceId: "workspace_old",
    includeBackground: true,
    before,
    requestId: "page-2",
  });
  answer(ws, "workspace.archive.list.response", { workspaces: [], hasMore: false });
  await expect(next).resolves.toStrictEqual({ workspaces: [], hasMore: false });

  const controller = new AbortController();
  const aborted = client.workspaces.listArchived({ signal: controller.signal });
  controller.abort();
  await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
  await client.close();
});

test("the workspace label catalog is read and changed without sync metadata", async () => {
  const { client, ws } = await connectClient(WORKSPACE_FEATURES);
  const { labels } = client.workspaces;
  const label = { name: "Review", color: "sky" } as const;

  const listed = labels.list({ requestId: "list-1" });
  expect(lastSent(ws)).toEqual({ type: "workspace.label.list.request", requestId: "list-1" });
  answer(ws, "workspace.label.list.response", {
    labels: [label],
    sync: { ...EMPTY_LABEL_SYNC, headSeq: 3 },
  });
  await expect(listed).resolves.toStrictEqual({ labels: [label] });

  const updated = labels.update({ name: "Review", newName: "Reviewed", color: "teal" });
  expect(lastSent(ws)).toMatchObject({
    type: "workspace.label.update.request",
    name: "Review",
    newName: "Reviewed",
    color: "teal",
  });
  const renamed = { name: "Reviewed", color: "teal" };
  answer(ws, "workspace.label.update.response", { label: renamed, affectedWorkspaceCount: 2 });
  await expect(updated).resolves.toStrictEqual({ label: renamed, affectedWorkspaceCount: 2 });

  const inspected = labels.inspectDelete("Reviewed", { requestId: "inspect-1" });
  expect(lastSent(ws)).toEqual({
    type: "workspace.label.delete.inspect.request",
    name: "Reviewed",
    requestId: "inspect-1",
  });
  answer(ws, "workspace.label.delete.inspect.response", { affectedWorkspaceCount: 2 });
  await expect(inspected).resolves.toStrictEqual({ affectedWorkspaceCount: 2 });

  const deleted = labels.delete("Reviewed", { requestId: "delete-1" });
  expect(lastSent(ws)).toEqual({
    type: "workspace.label.delete.request",
    name: "Reviewed",
    requestId: "delete-1",
  });
  answer(ws, "workspace.label.delete.response", { affectedWorkspaceCount: 2 });
  await expect(deleted).resolves.toStrictEqual({ affectedWorkspaceCount: 2 });
  await client.close();
});

function answerLabelSubscription(
  ws: FakeWebSocket,
  subscriptionId: string,
  labels: object[] = [],
): void {
  answer(ws, "workspace.label.list.response", {
    subscriptionId,
    labels,
    sync: EMPTY_LABEL_SYNC,
  });
}

function sendLabelChange(ws: FakeWebSocket, subscriptionId: string, payload: object): void {
  ws.message(
    sessionMessage({
      type: "workspace.label.update",
      payload: { subscriptionId, generation: "g", ...payload },
    }),
  );
}

test.each(["unsubscribe", "release", "dispose"])(
  "a workspace label subscription delivers typed changes until %s",
  async (ending) => {
    const { client, ws } = await connectClient(WORKSPACE_FEATURES);
    const updates: PaseoWorkspaceLabelUpdate[] = [];
    const subscription = client.workspaces.labels.subscribe((update) => updates.push(update));
    expect(lastSent(ws)).toMatchObject({ type: "workspace.label.list.request", subscribe: {} });
    answerLabelSubscription(ws, "labels-1");
    await expect(subscription.ready).resolves.toBeUndefined();
    const label = { name: "Review", color: "sky" };

    sendLabelChange(ws, "labels-1", { kind: "upsert", label, previousName: "Look", seq: 1 });
    sendLabelChange(ws, "labels-1", { kind: "upsert", label, seq: 2 });
    sendLabelChange(ws, "labels-1", { kind: "remove", name: "Review", seq: 3 });

    expect(updates).toStrictEqual([
      { type: "upsert", label, previousName: "Look" },
      { type: "upsert", label },
      { type: "remove", name: "Review" },
    ]);

    if (ending === "unsubscribe") subscription();
    else if (ending === "release") await subscription.release();
    else await client.dispose();

    await expect
      .poll(() => lastSent(ws))
      .toMatchObject({ type: "subscription.release.request", subscriptionId: "labels-1" });
    sendLabelChange(ws, "labels-1", { kind: "remove", name: "Review", seq: 4 });
    expect(updates).toHaveLength(3);
    await client.close();
  },
);

test("a workspace label subscription delivers the fresh catalog after a reconnect", async () => {
  const { client, ws } = await connectClient(WORKSPACE_FEATURES);
  const updates: PaseoWorkspaceLabelUpdate[] = [];
  const subscription = client.workspaces.labels.subscribe((update) => updates.push(update));
  answerLabelSubscription(ws, "labels-first");
  await subscription.ready;

  const next = await reconnect(client, ws, WORKSPACE_FEATURES, "workspace.label.list.request");
  expect(updates).toEqual([]);
  answerLabelSubscription(next, "labels-second", [{ name: "Missed", color: "teal" }]);

  await vi.waitFor(() =>
    expect(updates).toStrictEqual([
      { type: "subscription_restored", labels: [{ name: "Missed", color: "teal" }] },
    ]),
  );
  await client.close();
});

test("a refused workspace label subscription rejects ready and delivers an error", async () => {
  const { client, ws } = await connectClient(WORKSPACE_FEATURES);
  const updates: PaseoWorkspaceLabelUpdate[] = [];
  const subscription = client.workspaces.labels.subscribe((update) => updates.push(update));

  answer(ws, "rpc_error", {
    requestType: "workspace.label.list.request",
    error: "Not authorized",
  });

  await expect(subscription.ready).rejects.toThrow("Not authorized");
  expect(updates).toStrictEqual([
    { type: "error", error: expect.stringContaining("Not authorized") },
  ]);
  await client.close();
});

const ATTENTION_FEATURES = { ownedSubscriptions: true, explicitEventSubscriptions: true };

const ATTENTION_EVENT: PaseoAgentAttentionEvent = {
  type: "attention",
  agentId: "agent_sdk",
  reason: "permission",
  timestamp: "2026-05-16T00:00:00.000Z",
};

function sendAttention(ws: FakeWebSocket, subscriptionId: string): void {
  const { type: _type, ...attention } = ATTENTION_EVENT;
  const notification = {
    title: "Agent needs permission",
    body: "Run a command",
    data: { serverId: "srv_sdk_test", agentId: attention.agentId, reason: attention.reason },
  };
  ws.message(
    sessionMessage({
      type: "agent_attention_required",
      payload: { subscriptionId, ...attention, shouldNotify: true, notification },
    }),
  );
}

async function subscribeAttention() {
  const { client, ws } = await connectClient(ATTENTION_FEATURES);
  const events: PaseoAgentAttentionEvent[] = [];
  const subscription = client.agents.subscribeAttention((event) => events.push(event));
  const request = lastSent(ws);
  acknowledgeObservation(ws, "attention-1");
  await subscription.ready;
  return { client, ws, events, subscription, request };
}

test("an attention subscription delivers events without notification fields", async () => {
  const { client, ws, events, request } = await subscribeAttention();
  // No `notifications`: the subscriber must not take the in-app notification from the app.
  expect(request).toStrictEqual({
    type: "session.events.set_subscription.request",
    events: ["agent_attention_required"],
    requestId: expect.any(String),
  });

  sendAttention(ws, "attention-1");

  expect(events).toStrictEqual([ATTENTION_EVENT]);
  await client.close();
});

test.each(["unsubscribe", "release", "dispose"])(
  "%s stops an attention subscription and releases it on the host",
  async (ending) => {
    const { client, ws, events, subscription } = await subscribeAttention();

    if (ending === "unsubscribe") subscription();
    else if (ending === "release") await subscription.release();
    else await client.dispose();
    await vi.waitFor(() =>
      expect(releaseRequests(ws)).toMatchObject([{ subscriptionId: "attention-1" }]),
    );
    sendAttention(ws, "attention-1");

    expect(events).toStrictEqual([]);
    await client.close();
  },
);

test("an attention subscription keeps delivering after a reconnect", async () => {
  const { client, ws, events } = await subscribeAttention();

  const next = await reconnect(client, ws, ATTENTION_FEATURES);
  acknowledgeObservation(next, "attention-2");
  sendAttention(next, "attention-2");

  expect(events).toStrictEqual([ATTENTION_EVENT]);
  await client.close();
});

test.each(["setup", "reconnect"])(
  "an attention subscription the host refuses at %s delivers an error event",
  async (phase) => {
    const { client, ws } = await connectClient(ATTENTION_FEATURES);
    const events: PaseoAgentAttentionEvent[] = [];
    const subscription = client.agents.subscribeAttention((event) => events.push(event));
    let host = ws;
    if (phase === "reconnect") {
      acknowledgeObservation(ws, "attention-1");
      await subscription.ready;
      host = await reconnect(client, ws, ATTENTION_FEATURES);
    }

    answer(host, "rpc_error", {
      requestType: "session.events.set_subscription.request",
      error: "Not authorized",
    });

    await vi.waitFor(() =>
      expect(events).toStrictEqual([
        { type: "error", error: expect.stringContaining("Not authorized") },
      ]),
    );
    if (phase === "setup") await expect(subscription.ready).rejects.toThrow("Not authorized");
    await client.close();
  },
);

const WEB_SCRIPT = {
  scriptName: "web",
  type: "service" as const,
  hostname: "web.localhost",
  port: 3000,
  proxyUrl: null,
  lifecycle: "running" as const,
  health: "healthy" as const,
  exitCode: null,
  terminalId: "terminal_web",
};

test("workspace scripts are listed, started and stopped", async () => {
  const { client, ws } = await connectClient(WORKSPACE_FEATURES);
  const { scripts } = client.workspaces.ref("workspace_sdk");

  const listed = scripts.list({ requestId: "list-1" });
  expect(lastSent(ws)).toEqual({
    type: "workspace.script.list.request",
    workspaceId: "workspace_sdk",
    requestId: "list-1",
  });
  answer(ws, "workspace.script.list.response", {
    workspaceId: "workspace_sdk",
    scripts: [WEB_SCRIPT],
    error: null,
  });
  await expect(listed).resolves.toStrictEqual([WEB_SCRIPT]);

  for (const operation of ["start", "stop"] as const) {
    const changed = scripts[operation]("web", { requestId: `${operation}-1` });
    expect(lastSent(ws)).toEqual({
      type: `workspace.script.${operation}.request`,
      workspaceId: "workspace_sdk",
      scriptName: "web",
      requestId: `${operation}-1`,
    });
    answer(ws, `workspace.script.${operation}.response`, {
      workspaceId: "workspace_sdk",
      scriptName: "web",
      script: WEB_SCRIPT,
      error: null,
    });
    await expect(changed).resolves.toStrictEqual(WEB_SCRIPT);

    const refused = scripts[operation]("web");
    answer(ws, `workspace.script.${operation}.response`, {
      workspaceId: "workspace_sdk",
      scriptName: "web",
      script: null,
      error: `Cannot ${operation} web`,
    });
    await expect(refused).rejects.toThrow(`Cannot ${operation} web`);
  }

  const failed = scripts.list();
  answer(ws, "workspace.script.list.response", {
    workspaceId: "workspace_sdk",
    scripts: [],
    error: "Workspace not found",
  });
  await expect(failed).rejects.toThrow("Workspace not found");
  await client.close();
});

const deadlineCalls = [
  ...Object.entries(requestOptionCalls).map(([name, { call }]) => ({ name, call, host: {} })),
  // The same call reaches an older host through another request.
  {
    name: "usage.list on an older host",
    call: requestOptionCalls["usage.list"].call,
    host: { usageSources: false, providerUsageList: true },
  },
];

test.each(deadlineCalls)(
  "$name waits for the host as long as timeoutMs",
  async ({ call, host }) => {
    const { client } = await connectClient({
      ...WORKSPACE_FEATURES,
      ...everyGatedFeature,
      ...host,
    });
    vi.useFakeTimers();
    try {
      let failure: unknown;
      void call(client, { timeoutMs: 90_000 }).catch((error: unknown) => {
        failure = error;
      });

      await vi.advanceTimersByTimeAsync(89_999);
      expect(failure).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(failure).toMatchObject({ message: expect.stringContaining("90000ms") });
    } finally {
      vi.useRealTimers();
    }
    await client.close();
  },
);

test("workspace restore without timeoutMs waits until the host answers", async () => {
  const { client, ws } = await connectClient(WORKSPACE_FEATURES);
  vi.useFakeTimers();
  try {
    const restored = client.workspaces.ref("w").restore({ requestId: "restore-1" });
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    answer(ws, "workspace.recovery.restore.response", {
      workspaceId: "w",
      accepted: true,
      error: null,
    });
    await expect(restored).resolves.toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
  await client.close();
});

const TERMINAL_SNAPSHOT = {
  id: "terminal_sdk",
  workspaceId: "workspace_sdk",
  cwd: "/repo/sdk",
  name: "Terminal 1",
};

function answerTerminalSubscription(ws: FakeWebSocket, subscriptionId: string, slot: number): void {
  answer(ws, "subscribe_terminal_response", {
    terminalId: TERMINAL_SNAPSHOT.id,
    slot,
    subscriptionId,
    error: null,
  });
}

function sendTerminalFrame(
  ws: FakeWebSocket,
  opcode: TerminalStreamOpcode,
  slot: number,
  payload = "",
): void {
  ws.onmessage?.({ data: encodeTerminalStreamFrame({ opcode, slot, payload }) });
}

function sendTerminalExit(ws: FakeWebSocket, subscriptionId: string, error?: string): void {
  ws.message(
    sessionMessage({
      type: "terminal_stream_exit",
      payload: {
        terminalId: TERMINAL_SNAPSHOT.id,
        subscriptionId,
        ...(error ? { error } : {}),
      },
    }),
  );
}

async function subscribeTerminal(options?: { signal?: AbortSignal }) {
  const { client, ws } = await connectClient(WORKSPACE_FEATURES);
  const events: PaseoTerminalStreamEvent[] = [];
  const subscription = client.terminals
    .ref(TERMINAL_SNAPSHOT.id)
    .subscribe((event) => events.push(event), options);
  answerTerminalSubscription(ws, "stream-1", 7);
  await subscription.ready;
  return { client, ws, events, subscription };
}

function releaseRequests(ws: FakeWebSocket): unknown[] {
  return ws.sent
    .map((frame) => parseSentSessionMessage(frame))
    .filter((message) => message?.type === "subscription.release.request");
}

/** Waits for a release the client started on its own, whether or not the host accepts it. */
async function released(ws: FakeWebSocket, subscription: PaseoTerminalSubscription): Promise<void> {
  await vi.waitFor(() => expect(releaseRequests(ws)).toHaveLength(1));
  // Releasing again returns the release already under way.
  await subscription.release().catch(() => {});
}

const bytes = (text: string) => new TextEncoder().encode(text);

test("a terminal subscription streams replay then live bytes, without wire slots, until exit", async () => {
  const { client, ws, events, subscription } = await subscribeTerminal();
  expect(parseSentSessionMessage(ws.sent.at(-1))).toMatchObject({
    type: "subscribe_terminal_request",
    terminalId: "terminal_sdk",
    restore: { mode: "full-snapshot" },
  });

  const size = { rows: 24, cols: 80, retainedHistoryLines: 3 };
  sendTerminalFrame(ws, TerminalStreamOpcode.ReplayBegin, 7, JSON.stringify(size));
  sendTerminalFrame(ws, TerminalStreamOpcode.ReplayData, 7, "history");
  sendTerminalFrame(ws, TerminalStreamOpcode.ReplayEnd, 7);
  sendTerminalFrame(ws, TerminalStreamOpcode.Output, 7, "live");
  sendTerminalExit(ws, "stream-1");
  await released(ws, subscription);
  sendTerminalFrame(ws, TerminalStreamOpcode.Output, 7, "late");

  expect(events).toStrictEqual([
    { type: "replay", replay: { type: "begin", ...size } },
    { type: "replay", replay: { type: "data", data: bytes("history") } },
    { type: "replay", replay: { type: "end" } },
    { type: "output", data: bytes("live") },
    { type: "exit" },
  ]);
  expect(releaseRequests(ws)).toMatchObject([{ subscriptionId: "stream-1" }]);
  await client.close();
});

test("a failed terminal observation ends the stream with its reason", async () => {
  const { client, ws, events, subscription } = await subscribeTerminal();

  sendTerminalExit(ws, "stream-1", "Terminal snapshot failed");
  await released(ws, subscription);

  expect(events).toStrictEqual([{ type: "exit", error: "Terminal snapshot failed" }]);
  await client.close();
});

test("a refused terminal subscription rejects ready and delivers an error", async () => {
  const { client, ws } = await connectClient(WORKSPACE_FEATURES);
  const events: PaseoTerminalStreamEvent[] = [];
  const subscription = client.terminals
    .ref("terminal_gone")
    .subscribe((event) => events.push(event), {
      restore: { mode: "live" },
      requestId: "subscribe-1",
    });
  expect(parseSentSessionMessage(ws.sent.at(-1))).toMatchObject({
    type: "subscribe_terminal_request",
    requestId: "subscribe-1",
    restore: { mode: "live" },
  });

  answer(ws, "subscribe_terminal_response", {
    terminalId: "terminal_gone",
    error: "Terminal not found",
  });

  await expect(subscription.ready).rejects.toThrow("Terminal not found");
  expect(events).toStrictEqual([
    { type: "error", error: expect.stringContaining("Terminal not found") },
  ]);
  await client.close();
});

test.each(["unsubscribe", "release", "abort", "dispose"])(
  "%s stops a terminal subscription silently and releases its slot",
  async (ending) => {
    const controller = new AbortController();
    const { client, ws, events, subscription } = await subscribeTerminal({
      signal: controller.signal,
    });

    if (ending === "unsubscribe") subscription();
    else if (ending === "release") await subscription.release();
    else if (ending === "abort") controller.abort();
    else await client.dispose();
    await released(ws, subscription);
    sendTerminalFrame(ws, TerminalStreamOpcode.Output, 7, "late");

    expect(events).toStrictEqual([]);
    expect(releaseRequests(ws)).toMatchObject([{ subscriptionId: "stream-1" }]);
    await client.close();
  },
);

test.each(["release", "abort", "dispose"])(
  "%s before the host answers a terminal subscription reports no error",
  async (ending) => {
    const { client, ws } = await connectClient(WORKSPACE_FEATURES);
    const controller = new AbortController();
    const events: PaseoTerminalStreamEvent[] = [];
    const subscription = client.terminals
      .ref("terminal_sdk")
      .subscribe((event) => events.push(event), { signal: controller.signal });

    let ended: Promise<void> | undefined;
    if (ending === "release") ended = subscription.release();
    else if (ending === "abort") controller.abort();
    else ended = client.dispose();
    answerTerminalSubscription(ws, "stream-1", 7);
    await ended;
    await released(ws, subscription);

    await expect(subscription.ready).rejects.toThrow("Subscription released");
    expect(events).toStrictEqual([]);
    expect(releaseRequests(ws)).toMatchObject([{ subscriptionId: "stream-1" }]);
    await client.close();
  },
);

test.each(["release", "exit", "abort"])(
  "after %s the API forgets a terminal subscription even when the host refuses the release",
  async (ending) => {
    const controller = new AbortController();
    const { client, ws, subscription } = await subscribeTerminal({ signal: controller.signal });
    ws.releaseError = "Release refused";
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());

    if (ending === "release")
      await expect(subscription.release()).rejects.toThrow("Release refused");
    else if (ending === "exit") sendTerminalExit(ws, "stream-1");
    else controller.abort();
    await released(ws, subscription);

    await expect(client.dispose()).resolves.toBeUndefined();
    await client.close();
  },
);

test("a terminal subscription gets a fresh stream after a reconnect", async () => {
  const { client, ws, events } = await subscribeTerminal();

  const next = await reconnect(client, ws, WORKSPACE_FEATURES, "subscribe_terminal_request");
  answerTerminalSubscription(next, "stream-2", 9);
  sendTerminalFrame(next, TerminalStreamOpcode.Output, 9, "again");

  expect(events).toStrictEqual([{ type: "output", data: bytes("again") }]);
  await client.close();
});

test("renaming a terminal updates its cached title", async () => {
  const { client, ws } = await connectClient(WORKSPACE_FEATURES);
  const terminal = client.terminals.ref(TERMINAL_SNAPSHOT);

  const renamed = terminal.rename("  Build  ", { requestId: "rename-1" });
  expect(lastSent(ws)).toEqual({
    type: "terminal.rename.request",
    terminalId: "terminal_sdk",
    title: "  Build  ",
    requestId: "rename-1",
  });
  answer(ws, "terminal.rename.response", { success: true, error: null });
  await expect(renamed).resolves.toBeUndefined();
  expect(terminal.current()).toStrictEqual({ ...TERMINAL_SNAPSHOT, title: "Build" });

  const refused = terminal.rename("   ");
  answer(ws, "terminal.rename.response", { success: false, error: "Title is required" });
  await expect(refused).rejects.toThrow("Title is required");
  expect(terminal.current()?.title).toBe("Build");
  await client.close();
});

test("listed terminals carry their titles", async () => {
  const { client, ws } = await connectClient(WORKSPACE_FEATURES);

  const listed = client.terminals.list();
  answer(ws, "list_terminals_response", {
    terminals: [{ ...TERMINAL_SNAPSHOT, title: "vim" }],
  });

  await expect(listed).resolves.toMatchObject({ entries: [{ title: "vim" }] });
  await client.close();
});

const SCHEDULE_SUMMARY = {
  id: "schedule-1",
  name: "Triage",
  prompt: "Triage new issues",
  cadence: { type: "cron" as const, expression: "0 9 * * 1-5", timezone: "Europe/Madrid" },
  target: {
    type: "new-agent" as const,
    config: { provider: "codex", model: "gpt-5.5", cwd: "/repo/sdk" },
  },
  status: "active" as const,
  createdAt: "2026-05-16T00:00:00.000Z",
  updatedAt: "2026-05-16T00:00:00.000Z",
  nextRunAt: "2026-05-18T07:00:00.000Z",
  lastRunAt: null,
  pausedAt: null,
  expiresAt: null,
  maxRuns: null,
};

const SCHEDULE_RUN = {
  id: "run-1",
  scheduledFor: "2026-05-16T07:00:00.000Z",
  startedAt: "2026-05-16T07:00:00.000Z",
  endedAt: "2026-05-16T07:05:00.000Z",
  status: "succeeded" as const,
  agentId: SCHEDULE_AGENT_ID,
  workspaceId: "workspace_sdk",
  output: "done",
  error: null,
};

const STORED_SCHEDULE = { ...SCHEDULE_SUMMARY, runs: [SCHEDULE_RUN] };

test("schedules create sends agent config in the daemon's wire shape", async () => {
  const { client, ws } = await connectClient({});

  const created = client.schedules.create({
    prompt: "Triage new issues",
    name: "Triage",
    cadence: { type: "cron", expression: "0 9 * * 1-5", timezone: "Europe/Madrid" },
    target: {
      type: "new-agent",
      config: {
        provider: "codex/openai/gpt-5.5",
        cwd: "/repo/sdk",
        modeId: "auto",
        thinkingOptionId: "high",
        options: { service_tier: "fast" },
        systemPrompt: "Be brief.",
        mcpServers: { docs: { type: "http", url: "https://example.test/mcp" } },
        title: "Triage run",
        archiveOnFinish: false,
        isolation: "worktree",
      },
    },
    maxRuns: 3,
    expiresAt: "2026-06-01T00:00:00.000Z",
    runOnCreate: true,
    requestId: "create-1",
  });
  expect(lastSent(ws)).toEqual({
    type: "schedule/create",
    requestId: "create-1",
    prompt: "Triage new issues",
    name: "Triage",
    cadence: { type: "cron", expression: "0 9 * * 1-5", timezone: "Europe/Madrid" },
    target: {
      type: "new-agent",
      config: {
        provider: "codex",
        model: "openai/gpt-5.5",
        cwd: "/repo/sdk",
        modeId: "auto",
        thinkingOptionId: "high",
        providerOptions: { service_tier: "fast" },
        systemPrompt: "Be brief.",
        mcpServers: { docs: { type: "http", url: "https://example.test/mcp" } },
        title: "Triage run",
        archiveOnFinish: false,
        isolation: "worktree",
      },
    },
    maxRuns: 3,
    expiresAt: "2026-06-01T00:00:00.000Z",
    runOnCreate: true,
  });
  answer(ws, "schedule/create/response", { schedule: SCHEDULE_SUMMARY, error: null });

  await expect(created).resolves.toStrictEqual(SCHEDULE_SUMMARY);
  await client.close();
});

test("schedules create rejects a new-agent provider without a model before sending", async () => {
  const { client, ws } = await connectClient({});
  const framesBefore = ws.sent.length;

  await expect(
    client.schedules.create({
      prompt: "p",
      cadence: { type: "cron", expression: "0 9 * * *" },
      target: { type: "new-agent", config: { provider: "codex", cwd: "/repo/sdk" } },
    }),
  ).rejects.toThrow('"provider/model"');
  expect(ws.sent).toHaveLength(framesBefore);
  await client.close();
});

test("schedules writes reject an interval cadence from untyped callers before sending", async () => {
  const { client, ws } = await connectClient({});
  const framesBefore = ws.sent.length;
  // A JavaScript script copying the cadence of an older stored schedule.
  const interval = { type: "every", everyMs: 60_000 } as never;

  await expect(
    client.schedules.create({
      prompt: "p",
      cadence: interval,
      target: { type: "agent", agentId: SCHEDULE_AGENT_ID },
    }),
  ).rejects.toThrow('cadence of type "cron"');
  await expect(client.schedules.update("schedule-1", { cadence: interval })).rejects.toThrow(
    'cadence of type "cron"',
  );
  expect(ws.sent).toHaveLength(framesBefore);
  await client.close();
});

test("schedules update sends only the changed fields, splitting provider and model", async () => {
  const { client, ws } = await connectClient({});

  const updated = client.schedules.update("schedule-1", {
    name: null,
    cadence: { type: "cron", expression: "0 10 * * *" },
    newAgentConfig: { provider: "claude/opus", modeId: null, cwd: "/repo/other" },
    maxRuns: null,
    requestId: "update-1",
  });
  expect(lastSent(ws)).toEqual({
    type: "schedule/update",
    requestId: "update-1",
    scheduleId: "schedule-1",
    name: null,
    cadence: { type: "cron", expression: "0 10 * * *" },
    newAgentConfig: { provider: "claude", model: "opus", modeId: null, cwd: "/repo/other" },
    maxRuns: null,
  });
  answer(ws, "schedule/update/response", { schedule: STORED_SCHEDULE, error: null });

  await expect(updated).resolves.toStrictEqual(STORED_SCHEDULE);
  await client.close();
});

test("schedules read and control a schedule without the wire envelope", async () => {
  const { client, ws } = await connectClient({});
  // A schedule stored before cron became the only cadence new writes accept.
  const legacy = { ...SCHEDULE_SUMMARY, cadence: { type: "every" as const, everyMs: 60_000 } };

  const listed = client.schedules.list({ requestId: "list-1" });
  expect(lastSent(ws)).toEqual({ type: "schedule/list", requestId: "list-1" });
  answer(ws, "schedule/list/response", { schedules: [legacy], error: null });
  await expect(listed).resolves.toStrictEqual([legacy]);

  const inspected = client.schedules.inspect("schedule-1", { requestId: "inspect-1" });
  expect(lastSent(ws)).toEqual({
    type: "schedule/inspect",
    requestId: "inspect-1",
    scheduleId: "schedule-1",
  });
  answer(ws, "schedule/inspect/response", { schedule: STORED_SCHEDULE, error: null });
  await expect(inspected).resolves.toStrictEqual(STORED_SCHEDULE);

  const logged = client.schedules.logs("schedule-1", { requestId: "logs-1" });
  expect(lastSent(ws)).toMatchObject({ type: "schedule/logs", scheduleId: "schedule-1" });
  answer(ws, "schedule/logs/response", { runs: [SCHEDULE_RUN], error: null });
  await expect(logged).resolves.toStrictEqual([SCHEDULE_RUN]);

  for (const operation of ["pause", "resume"] as const) {
    const changed = client.schedules[operation]("schedule-1");
    expect(lastSent(ws)).toMatchObject({
      type: `schedule/${operation}`,
      scheduleId: "schedule-1",
    });
    answer(ws, `schedule/${operation}/response`, { schedule: SCHEDULE_SUMMARY, error: null });
    await expect(changed).resolves.toStrictEqual(SCHEDULE_SUMMARY);
  }

  const ran = client.schedules.runOnce("schedule-1");
  expect(lastSent(ws)).toMatchObject({ type: "schedule/run-once", scheduleId: "schedule-1" });
  answer(ws, "schedule/run-once/response", { schedule: STORED_SCHEDULE, error: null });
  await expect(ran).resolves.toStrictEqual(STORED_SCHEDULE);

  const deleted = client.schedules.delete("schedule-1");
  expect(lastSent(ws)).toMatchObject({ type: "schedule/delete", scheduleId: "schedule-1" });
  answer(ws, "schedule/delete/response", { scheduleId: "schedule-1", error: null });
  await expect(deleted).resolves.toBeUndefined();
  await client.close();
});

const failedScheduleResponses: Record<string, { response: string; payload: object }> = {
  "schedules.list": { response: "schedule/list/response", payload: { schedules: [] } },
  "schedules.inspect": { response: "schedule/inspect/response", payload: { schedule: null } },
  "schedules.logs": { response: "schedule/logs/response", payload: { runs: [] } },
  "schedules.create": { response: "schedule/create/response", payload: { schedule: null } },
  "schedules.update": { response: "schedule/update/response", payload: { schedule: null } },
  "schedules.pause": { response: "schedule/pause/response", payload: { schedule: null } },
  "schedules.resume": { response: "schedule/resume/response", payload: { schedule: null } },
  "schedules.delete": { response: "schedule/delete/response", payload: { scheduleId: "s" } },
  "schedules.runOnce": { response: "schedule/run-once/response", payload: { schedule: null } },
};

test.each(Object.entries(failedScheduleResponses))(
  "%s rejects with the host's error",
  async (name, { response, payload }) => {
    const { client, ws } = await connectClient({});

    const result = requestOptionCalls[name].call(client);
    answer(ws, response, { ...payload, error: "Schedule store is unavailable" });

    await expect(result).rejects.toThrow("Schedule store is unavailable");
    await client.close();
  },
);

test("schedules run once waits for the whole run unless timeoutMs is set", async () => {
  const { client, ws } = await connectClient({});
  vi.useFakeTimers();
  try {
    const ran = client.schedules.runOnce("schedule-1", { requestId: "run-once-1" });
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    answer(ws, "schedule/run-once/response", { schedule: STORED_SCHEDULE, error: null });
    await expect(ran).resolves.toStrictEqual(STORED_SCHEDULE);
  } finally {
    vi.useRealTimers();
  }
  await client.close();
});

const RECENT_PROVIDER_SESSION = {
  providerId: "codex",
  providerLabel: "Codex",
  providerHandleId: "thread-1",
  cwd: "/repo/sdk",
  title: "Fix the login",
  firstPromptPreview: "fix the login",
  lastPromptPreview: null,
  lastActivityAt: "2026-05-16T00:00:00.000Z",
};

test("recent provider sessions are listed with the given filters", async () => {
  const { client, ws } = await connectClient({ importSessionSearch: true });

  const listed = client.agents.listRecentProviderSessions({
    requestId: "sessions-1",
    cwd: "/repo/sdk",
    providers: ["codex"],
    since: "2026-05-01T00:00:00.000Z",
    limit: 5,
    query: "  login ",
  });
  expect(lastSent(ws)).toStrictEqual({
    type: "fetch_recent_provider_sessions_request",
    requestId: "sessions-1",
    cwd: "/repo/sdk",
    providers: ["codex"],
    since: "2026-05-01T00:00:00.000Z",
    limit: 5,
    query: "login",
  });
  const page = {
    entries: [RECENT_PROVIDER_SESSION],
    filteredAlreadyImportedCount: 2,
    providerErrors: [{ provider: "claude", message: "Not installed" }],
  };
  answer(ws, "fetch_recent_provider_sessions_response", page);

  await expect(listed).resolves.toStrictEqual(page);
  await client.close();
});

test("a blank query lists everything, on a host that cannot search too", async () => {
  const { client, ws } = await connectClient({});

  const listed = client.agents.listRecentProviderSessions({ query: "   " });
  expect(lastSent(ws)).toStrictEqual({
    type: "fetch_recent_provider_sessions_request",
    requestId: expect.any(String),
  });
  answer(ws, "fetch_recent_provider_sessions_response", { entries: [] });

  await expect(listed).resolves.toStrictEqual({ entries: [] });
  await client.close();
});

test("importing a provider session returns a handle on the agent", async () => {
  const { client, ws } = await connectClient({ importSessionWorkspaceTarget: true });

  const imported = client.agents.import({
    ...PROVIDER_SESSION,
    requestId: "import-1",
    workspaceId: "workspace_sdk",
    labels: { team: "core" },
  });
  expect(lastSent(ws)).toStrictEqual({
    type: "import_agent_request",
    requestId: "import-1",
    ...PROVIDER_SESSION,
    workspaceId: "workspace_sdk",
    labels: { team: "core" },
  });
  answer(ws, "status", {
    status: "agent_resumed",
    agentId: "agent_sdk",
    timelineSize: 0,
    agent: createAgent({ title: "Fix the login" }),
  });

  const agent = await imported;
  expect(agent.id).toBe("agent_sdk");
  expect(agent.title).toBe("Fix the login");
  const refreshed = agent.refresh();
  await answerSnapshotRead(ws, { title: "Login fixed" });
  await refreshed;
  expect(agent.title).toBe("Login fixed");
  await client.close();
});

test("an import into a new workspace needs no workspace-target support", async () => {
  const { client, ws } = await connectClient({});

  const imported = client.agents.import({ ...PROVIDER_SESSION, newWorkspace: true });
  expect(lastSent(ws)).toMatchObject({ type: "import_agent_request", newWorkspace: true });
  answer(ws, "status", {
    status: "agent_resumed",
    agentId: "agent_sdk",
    timelineSize: 0,
    agent: createAgent(),
  });

  await expect(imported).resolves.toMatchObject({ id: "agent_sdk" });
  await client.close();
});

test("an import naming both workspace targets is refused on any host", async () => {
  const { client, ws } = await connectClient({});
  const both = { ...PROVIDER_SESSION, workspaceId: "w", newWorkspace: true as const };
  const framesBefore = ws.sent.length;

  // @ts-expect-error a JavaScript caller can pass both
  await expect(client.agents.import(both)).rejects.toThrow(
    "Pass workspaceId or newWorkspace, not both",
  );
  expect(ws.sent).toHaveLength(framesBefore);
  await client.close();
});

test("a failed import rejects with the host's error", async () => {
  const { client, ws } = await connectClient({});

  const imported = client.agents.import(PROVIDER_SESSION);
  answer(ws, "status", { status: "agent_create_failed", error: "Session not found" });

  await expect(imported).rejects.toThrow("Session not found");
  await client.close();
});

const USAGE_REPORT = {
  id: "codex:work",
  account: { label: "Work" },
  fetchedAt: "2026-05-16T00:10:00.000Z",
  sourceId: "codex",
  sourceLabel: "Codex",
  report: { status: "available" as const, windows: [] },
};
const SECOND_USAGE_REPORT = {
  ...USAGE_REPORT,
  id: "claude:home",
  sourceId: "claude",
  sourceLabel: "Claude",
  report: { status: "not_fetched" as const },
};

test("usage.list streams each report to onReport and resolves with all of them", async () => {
  const { client, ws } = await connectClient({ usageSources: true, providerUsageList: true });
  const heard: string[] = [];

  const listed = client.usage.list({
    requestId: "usage-1",
    forceRefresh: true,
    reportIds: ["codex:work", "claude:home"],
    onReport: (report) => {
      heard.push(report.id);
      throw new Error("a listener failure is not a list failure");
    },
  });
  expect(lastSent(ws)).toEqual({
    type: "usage.list_reports.request",
    requestId: "usage-1",
    forceRefresh: true,
    reportIds: ["codex:work", "claude:home"],
  });
  answer(ws, "usage.list_reports.update", { report: USAGE_REPORT });
  expect(heard).toEqual(["codex:work"]);
  answer(ws, "usage.list_reports.update", { report: SECOND_USAGE_REPORT });
  answer(ws, "usage.list_reports.response", { error: null });

  await expect(listed).resolves.toStrictEqual({ reports: [USAGE_REPORT, SECOND_USAGE_REPORT] });
  expect(heard).toEqual(["codex:work", "claude:home"]);
  await client.close();
});

test("usage.list asks for an agent's reports and rejects with the host's error", async () => {
  const { client, ws } = await connectClient({ usageSources: true });

  const listed = client.usage.list({ agentId: "agent_sdk" });
  expect(lastSent(ws)).toMatchObject({ type: "usage.list_reports.request", agentId: "agent_sdk" });
  answer(ws, "usage.list_reports.response", { error: "Unknown agent: agent_sdk" });

  await expect(listed).rejects.toThrow("Unknown agent: agent_sdk");
  await client.close();
});

const LEGACY_USAGE = {
  fetchedAt: "2026-05-16T00:10:00.000Z",
  providers: [
    {
      providerId: "codex",
      displayName: "Codex",
      status: "available",
      planLabel: null,
      windows: [],
    },
    {
      providerId: "claude",
      displayName: "Claude",
      status: "error",
      planLabel: null,
      windows: [],
      error: "offline",
    },
  ],
};

test("usage.list reads an older host and reports each entry to onReport", async () => {
  const { client, ws } = await connectClient({ providerUsageList: true });
  const heard: string[] = [];

  const listed = client.usage.list({
    requestId: "usage-legacy",
    forceRefresh: true,
    onReport: (report) => {
      heard.push(report.id);
      throw new Error("a listener failure is not a list failure");
    },
  });
  expect(lastSent(ws)).toEqual({
    type: "provider.usage.list.request",
    requestId: "usage-legacy",
  });
  answer(ws, "provider.usage.list.response", LEGACY_USAGE);

  const { reports } = await listed;
  expect(reports.map((report) => [report.id, report.report.status])).toEqual([
    ["codex", "available"],
    ["claude", "error"],
  ]);
  expect(heard).toEqual(["codex", "claude"]);
  await client.close();
});

test("usage.list narrows an older host's reports to reportIds", async () => {
  const { client, ws } = await connectClient({ providerUsageList: true });
  const heard: string[] = [];

  const listed = client.usage.list({
    reportIds: ["claude"],
    onReport: (report) => heard.push(report.id),
  });
  answer(ws, "provider.usage.list.response", LEGACY_USAGE);

  expect((await listed).reports.map((report) => report.id)).toEqual(["claude"]);
  expect(heard).toEqual(["claude"]);
  await client.close();
});

test.each([
  ["a current host", { usageSources: true }],
  ["an older host", { providerUsageList: true }],
  ["a host without usage", {}],
] as [string, Record<string, boolean>][])(
  "usage.list refuses agentId with reportIds on %s",
  async (_host, features) => {
    const { client, ws } = await connectClient(features);
    const both = { agentId: "agent_sdk", reportIds: ["codex"] };
    const framesBefore = ws.sent.length;

    // @ts-expect-error a JavaScript caller can pass both
    await expect(client.usage.list(both)).rejects.toThrow(
      "agentId and reportIds cannot be combined",
    );
    expect(ws.sent).toHaveLength(framesBefore);
    await client.close();
  },
);

const SDK_PROJECT = {
  projectId: "project_sdk",
  projectKey: "sdk",
  projectDisplayName: "SDK",
  projectRootPath: "/repo/sdk",
  projectKind: "git" as const,
};
const PROJECT_FEATURES = { projectAdd: true, projectRemove: true };

test("projects.add resolves to the project the host registered", async () => {
  const { client, ws } = await connectClient(PROJECT_FEATURES);

  const added = client.projects.add("/repo/sdk", { requestId: "add-1" });
  expect(lastSent(ws)).toEqual({
    type: "project.add.request",
    cwd: "/repo/sdk",
    requestId: "add-1",
  });
  answer(ws, "project.add.response", { project: SDK_PROJECT, error: null });
  await expect(added).resolves.toStrictEqual(SDK_PROJECT);

  const refused = client.projects.add("/missing");
  answer(ws, "project.add.response", { project: null, error: "Directory not found: /missing" });
  await expect(refused).rejects.toThrow("Directory not found: /missing");
  await client.close();
});

test.each([
  { name: "returns the name the host saved", requested: "  Storefront  ", saved: "Storefront" },
  { name: "resets to the derived name", requested: null, saved: null },
])("projects.rename $name", async ({ requested, saved }) => {
  const { client, ws } = await connectClient(PROJECT_FEATURES);

  const renamed = client.projects.rename("project_sdk", requested, { requestId: "rename-1" });
  expect(lastSent(ws)).toEqual({
    type: "project.rename.request",
    projectId: "project_sdk",
    customName: requested,
    requestId: "rename-1",
  });
  answer(ws, "project.rename.response", {
    projectId: "project_sdk",
    accepted: true,
    customName: saved,
    error: null,
  });

  await expect(renamed).resolves.toStrictEqual({ customName: saved });
  await client.close();
});

test("projects.rename rejects with the host's reason", async () => {
  const { client, ws } = await connectClient(PROJECT_FEATURES);

  const renamed = client.projects.rename("project_gone", "Storefront");
  answer(ws, "project.rename.response", {
    projectId: "project_gone",
    accepted: false,
    customName: null,
    error: "Project not found",
  });

  await expect(renamed).rejects.toThrow("Project not found");
  await client.close();
});

function answerProjectRemove(ws: FakeWebSocket, payload: object): void {
  answer(ws, "project.remove.response", {
    projectId: "project_sdk",
    removedWorkspaceIds: [],
    error: null,
    ...payload,
  });
}

test.each([
  { name: "by default", options: {}, sent: {} },
  { name: "with force", options: { force: true }, sent: { force: true } },
])("projects.remove reports the archived workspaces $name", async ({ options, sent }) => {
  const { client, ws } = await connectClient(PROJECT_FEATURES);

  const removed = client.projects.remove("project_sdk", { ...options, requestId: "remove-1" });
  expect(lastSent(ws)).toEqual({
    type: "project.remove.request",
    projectId: "project_sdk",
    requestId: "remove-1",
    ...sent,
  });
  answerProjectRemove(ws, { accepted: true, removedWorkspaceIds: ["wks_1"] });

  await expect(removed).resolves.toStrictEqual({
    status: "removed",
    removedWorkspaceIds: ["wks_1"],
  });
  await client.close();
});

test.each([
  { name: "before anything was archived", removedWorkspaceIds: [] },
  { name: "after some workspaces were archived", removedWorkspaceIds: ["wks_1"] },
])("projects.remove resolves to blocked $name", async ({ removedWorkspaceIds }) => {
  const { client, ws } = await connectClient(PROJECT_FEATURES);
  const blocked = [{ workspaceId: "wks_2", warnings: [{ message: "Uncommitted changes" }] }];

  const removed = client.projects.remove("project_sdk");
  answerProjectRemove(ws, {
    accepted: false,
    error: "Uncommitted changes",
    blocked,
    removedWorkspaceIds,
  });

  await expect(removed).resolves.toStrictEqual({
    status: "blocked",
    blocked,
    removedWorkspaceIds,
  });
  await client.close();
});

test("projects.remove rejects when the host refuses without warnings", async () => {
  const { client, ws } = await connectClient(PROJECT_FEATURES);

  const removed = client.projects.remove("project_sdk");
  answerProjectRemove(ws, { accepted: false, error: "The project was kept." });

  await expect(removed).rejects.toThrow("The project was kept.");
  await client.close();
});

test("projects.remove without timeoutMs waits until the host answers", async () => {
  const { client, ws } = await connectClient(PROJECT_FEATURES);
  vi.useFakeTimers();
  try {
    const removed = client.projects.remove("project_sdk");
    let failure: unknown;
    void removed.catch((error: unknown) => {
      failure = error;
    });

    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(failure).toBeUndefined();
    answerProjectRemove(ws, { accepted: true });

    await expect(removed).resolves.toStrictEqual({ status: "removed", removedWorkspaceIds: [] });
  } finally {
    vi.useRealTimers();
  }
  await client.close();
});

test("re-exports DictationStreamError with structured retry metadata", () => {
  const missingModelIds = ["sherpa-en"];
  const error = new DictationStreamError("Model missing", {
    retryable: false,
    reasonCode: "model_missing",
    missingModelIds,
  });
  missingModelIds.push("mutated");

  expect(error).toBeInstanceOf(Error);
  expect(error).toBeInstanceOf(DictationStreamError);
  expect(error.name).toBe("DictationStreamError");
  expect(error.message).toBe("Model missing");
  expect(error.retryable).toBe(false);
  expect(error.reasonCode).toBe("model_missing");
  expect(error.missingModelIds).toEqual(["sherpa-en"]);

  const minimal = new DictationStreamError("Temporary outage", { retryable: true });
  expect(minimal.retryable).toBe(true);
  expect(minimal.reasonCode).toBeUndefined();
  expect(minimal.missingModelIds).toBeUndefined();
});

test("agent.waitForMessage sends the specific message ID and returns its complete result", async () => {
  const { client, ws } = await connectClient({ agentMessageWait: true });
  const agent = client.agents.ref("agent_sdk");
  const waiting = agent.waitForMessage("chosen-id");
  expect(lastSent(ws)).toEqual({
    type: "agent.message.wait.request",
    requestId: expect.any(String),
    agentId: "agent_sdk",
    messageId: "chosen-id",
    timeoutMs: 600_000,
  });
  const completed = {
    agentId: "agent_sdk",
    messageId: "chosen-id",
    turnId: "turn-1",
    status: "completed",
    reply: "Full reply",
    sharedTurn: false,
    permission: null,
    error: null,
  };
  answer(ws, "agent.message.wait.response", completed);
  await expect(waiting).resolves.toEqual(completed);
  await client.close();
});

test("agent.waitForMessage rejects an older host without sending a wait RPC", async () => {
  const { client, ws } = await connectClient({});
  const sentBeforeWait = ws.sent.length;
  await expect(client.agents.ref("agent_sdk").waitForMessage("chosen-id")).rejects.toMatchObject({
    name: "HostFeatureUnsupportedError",
    feature: "agentMessageWait",
  });
  expect(ws.sent).toHaveLength(sentBeforeWait);
  await client.close();
});

test("agent.send returns the generated ID even when the daemon omits it", async () => {
  const { client, ws } = await connectClient({});
  const sending = client.agents.ref("agent_sdk").send("This gets an ID.");
  const request = lastSent(ws);
  expect(request).toMatchObject({
    type: "send_agent_message_request",
    messageId: expect.any(String),
  });
  answer(ws, "send_agent_message_response", { agentId: "agent_sdk", accepted: true, error: null });
  await expect(sending).resolves.toEqual({ messageId: request.messageId });
  await client.close();
});
