import { createFixedRelayControl } from "./test-utils/relay-control.js";
import { createNodePtyTerminalManager as createTerminalManager } from "../terminal/test-utils/node-pty-terminal.js";
import {
  createWorkspaceRuntimeStore,
  type WorkspaceRuntimeStore,
} from "./workspace-runtime-store/index.js";
import { WorkspaceScriptRuntimeStore } from "./workspace-script-runtime-store.js";
import { createAgentMessageDeliveryStub } from "./test-utils/session-stubs.js";
import {
  createMessageReceiptsStub,
  createTestCreationService,
  createTestProjectConfigResources,
} from "./test-utils/session-stubs.js";
import { execSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join, parse, resolve as resolvePath } from "path";
import pino from "pino";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";

import {
  assertPullRequestAutoMergeDisableReady,
  assertPullRequestAutoMergeEnableReady,
} from "../services/github-service.js";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { ProjectIconStore } from "../utils/project-custom-icon.js";
import type { UsageReportEntry, WorkspaceDescriptorPayload } from "@getpaseo/protocol/messages";
import {
  decodeFileTransferFrame,
  encodeFileTransferFrame,
  FileTransferOpcode,
  type FileTransferFrame,
} from "@getpaseo/protocol/binary-frames/index";
import { Session } from "./session.js";
import { createAgentQueueBackend, type AgentQueueBackend } from "./session/agent-queue-source.js";
import {
  createAgentMessageDelivery,
  createMemoryAgentMessageQueueStore,
} from "./agent/agent-messages/index.js";
import { createTestMessageReceipts } from "./test-utils/receipt-stores.js";
import {
  terminalCleanupRecordPath,
  terminalWorkerDirectory,
  writeTerminalCleanupRecord,
} from "../terminal/terminal-worker-record.js";
import { OWNER_PERMISSIONS, type DaemonPermission } from "./authorization/index.js";
import { DownloadTokenStore } from "./file-download/token-store.js";
import { StructuredAgentFallbackError } from "./agent/agent-response-loop.js";
import type { StoredAgentRecord } from "./agent/agent-storage.js";
import type { AgentManagerEvent } from "./agent/agent-manager.js";
import type { TimelineHead, TimelineScope } from "./agent/timeline/index.js";
import { DeferredTimelineBackend } from "./agent/timeline/testing.js";
import type { ProviderSnapshotManager } from "./agent/provider-snapshot-manager.js";
import { AccessError } from "./access/index.js";
import { WorkspaceLabelError, type WorkspaceLabelService } from "./workspace-labels/index.js";
import {
  createPersistedProjectRecord,
  createPersistedWorkspaceRecord,
} from "./workspace-registry.js";
import { deriveProjectKey } from "./project-key.js";
import type { SessionOptions } from "./session.js";
import { SessionOutboundMessageSchema } from "@getpaseo/protocol/messages";
import type { SessionInboundMessage, SessionOutboundMessage } from "./messages.js";
import {
  asSessionInternals as asSessionInternalsHelper,
  asAgentManager,
  asAgentStorage,
  type AgentStorageStub,
  asDownloadTokenStore,
  asPushNotifications,
  asLiveHeartbeats,
  asScheduleService,
  asCheckoutDiffManager,
  asGitHubService,
  asWorkspaceGitService,
  asDaemonConfigStore,
  findByType,
  createProviderSnapshot,
  createProviderSnapshotManagerStub,
} from "./test-utils/session-stubs.js";
import { workspaceReadsFromListAll } from "./test-utils/workspace-reads.js";
import { isPlatform } from "../test-utils/platform.js";
import {
  GitHubAuthenticationError,
  GitHubCliMissingError,
  GitHubCommandError,
  type GitHubService,
} from "../services/github-service.js";
import type { CheckDetails, ForgeService } from "../services/forge-service.js";
import type { GitHubPullRequestStatusFacts } from "../services/github-facts.js";

interface SessionHandlerInternals {
  interruptAgentIfRunning(agentId: string): Promise<void>;
  handleSendAgentMessage(
    agentId: string,
    text: string,
    messageId?: string,
    images?: Array<{ data: string; mimeType: string }>,
    attachments?: unknown[],
    runOptions?: unknown,
    options?: { spokenInput?: boolean },
  ): Promise<{ ok: true } | { ok: false; error: string }>;
  handleCheckoutMergeRequest(params: unknown): Promise<unknown>;
  handleCheckoutMergeFromBaseRequest(params: unknown): Promise<unknown>;
  handleCheckoutCommitRequest(params: unknown): Promise<unknown>;
  handleCheckoutPrCreateRequest(params: unknown): Promise<unknown>;
  handleCheckoutPrMergeRequest(params: unknown): Promise<unknown>;
  handleCheckoutForgeSetAutoMergeRequest(params: unknown): Promise<unknown>;
  handleCheckoutPullRequest(params: unknown): Promise<unknown>;
  handleCheckoutPushRequest(params: unknown): Promise<unknown>;
  handleCheckoutRefreshRequest(params: unknown): Promise<unknown>;
  handleCheckoutStatusRequest(params: unknown): Promise<unknown>;
  describeWorkspaceRecord(...args: unknown[]): Promise<WorkspaceDescriptorPayload>;
  describeWorkspaceRecordWithGitData(...args: unknown[]): Promise<WorkspaceDescriptorPayload>;
  handleValidateBranchRequest(params: unknown): Promise<unknown>;
  handleCheckoutSwitchBranchRequest(params: unknown): Promise<unknown>;
  handleBranchSuggestionsRequest(params: unknown): Promise<unknown>;
  handleStashListRequest(params: unknown): Promise<unknown>;
  handleStashSaveRequest(params: unknown): Promise<unknown>;
  handleStashPopRequest(params: unknown): Promise<unknown>;
  createPaseoWorktree(params: unknown): Promise<unknown>;
  handleStartWorkspaceScriptRequest(params: unknown): Promise<unknown>;
}

function asSessionInternals(session: Session): SessionHandlerInternals {
  return asSessionInternalsHelper<SessionHandlerInternals>(session);
}

function createBinaryMessageHandler(
  binaryMessages: Uint8Array[] | undefined,
): ((frame: Uint8Array) => void) | undefined {
  if (!binaryMessages) {
    return undefined;
  }
  return (frame) => {
    binaryMessages.push(frame);
  };
}

test("interruptAgentIfRunning rejects when graceful cancellation is refused", async () => {
  const agentId = "11111111-1111-4111-8111-111111111111";
  const session = createSessionForTest({
    agentManager: {
      getAgent: vi.fn(() => ({ id: agentId, provider: "codex", lifecycle: "running" })),
      hasInFlightRun: vi.fn(() => true),
      cancelAgentRun: vi.fn(async () => ({ status: "refused" as const })),
    },
  });

  await expect(asSessionInternals(session).interruptAgentIfRunning(agentId)).rejects.toThrow(
    "active run cancellation was not acknowledged",
  );
});

test("cancel_agent_request reports refusal only through its response", async () => {
  const agentId = "11111111-1111-4111-8111-111111111111";
  const messages: SessionOutboundMessage[] = [];
  const getAgent = vi
    .fn()
    .mockReturnValueOnce({ id: agentId, provider: "codex", lifecycle: "running" })
    .mockReturnValue(null);
  const session = createSessionForTest({
    messages,
    agentManager: {
      getAgent,
      hasInFlightRun: vi.fn(() => true),
      cancelAgentRun: vi.fn(async () => ({ status: "refused" as const })),
    },
  });

  await session.handleMessage({
    type: "cancel_agent_request",
    agentId,
    requestId: "cancel-refused",
  });

  expect(messages).toEqual([
    {
      type: "cancel_agent_response",
      payload: {
        requestId: "cancel-refused",
        agentId,
        agent: null,
        error:
          "Cannot stop agent 11111111-1111-4111-8111-111111111111 because its active run cancellation was not acknowledged",
      },
    },
  ]);
});

test("legacy cancel_agent_request reports refusal through the activity log", async () => {
  const agentId = "11111111-1111-4111-8111-111111111111";
  const messages: SessionOutboundMessage[] = [];
  const session = createSessionForTest({
    messages,
    agentManager: {
      getAgent: vi.fn(() => ({ id: agentId, provider: "codex", lifecycle: "running" })),
      hasInFlightRun: vi.fn(() => true),
      cancelAgentRun: vi.fn(async () => ({ status: "refused" as const })),
    },
  });

  await session.handleMessage({ type: "cancel_agent_request", agentId });

  expect(messages).toEqual([
    {
      type: "activity_log",
      payload: {
        id: expect.any(String),
        timestamp: expect.any(Date),
        type: "error",
        content:
          "Failed to cancel running agent on request: Cannot stop agent 11111111-1111-4111-8111-111111111111 because its active run cancellation was not acknowledged",
      },
    },
  ]);
});

const checkoutGitMocks = vi.hoisted(() => ({
  checkoutResolvedBranch: vi.fn(),
  commitChanges: vi.fn(),
  createPullRequest: vi.fn(),
  getCachedCheckoutShortstat: vi.fn(),
  getCheckoutStatus: vi.fn(),
  listBranchSuggestions: vi.fn(),
  mergeFromBase: vi.fn(),
  mergeToBase: vi.fn(),
  pullCurrentBranch: vi.fn(),
  pushCurrentBranch: vi.fn(),
  renameCurrentBranch: vi.fn(),
  resolveBranchCheckout: vi.fn(),
  warmCheckoutShortstatInBackground: vi.fn(),
}));

const agentResponseMocks = vi.hoisted(() => ({
  generateStructuredAgentResponseWithFallback: vi.fn(),
}));

const spawnMocks = vi.hoisted(() => ({
  spawnWorkspaceScript: vi.fn(),
}));

const gitCommandMocks = vi.hoisted(() => ({
  runGitCommand: vi.fn(),
}));

const paseoWorktreeServiceMocks = vi.hoisted(() => ({
  createPaseoWorktree: vi.fn(),
}));

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

vi.mock("../utils/checkout-git.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/checkout-git.js")>();
  return {
    ...actual,
    checkoutResolvedBranch: checkoutGitMocks.checkoutResolvedBranch,
    commitChanges: checkoutGitMocks.commitChanges,
    createPullRequest: checkoutGitMocks.createPullRequest,
    getCachedCheckoutShortstat: checkoutGitMocks.getCachedCheckoutShortstat,
    getCheckoutStatus: checkoutGitMocks.getCheckoutStatus,
    listBranchSuggestions: checkoutGitMocks.listBranchSuggestions,
    mergeFromBase: checkoutGitMocks.mergeFromBase,
    mergeToBase: checkoutGitMocks.mergeToBase,
    pullCurrentBranch: checkoutGitMocks.pullCurrentBranch,
    pushCurrentBranch: checkoutGitMocks.pushCurrentBranch,
    renameCurrentBranch: checkoutGitMocks.renameCurrentBranch,
    resolveBranchCheckout: checkoutGitMocks.resolveBranchCheckout,
    warmCheckoutShortstatInBackground: checkoutGitMocks.warmCheckoutShortstatInBackground,
  };
});

vi.mock("./paseo-worktree-service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./paseo-worktree-service.js")>();
  return {
    ...actual,
    createPaseoWorktree: paseoWorktreeServiceMocks.createPaseoWorktree,
  };
});

vi.mock("../utils/run-git-command.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/run-git-command.js")>();
  return {
    ...actual,
    runGitCommand: gitCommandMocks.runGitCommand,
  };
});

vi.mock("./agent/agent-response-loop.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./agent/agent-response-loop.js")>();
  return {
    ...actual,
    generateStructuredAgentResponseWithFallback:
      agentResponseMocks.generateStructuredAgentResponseWithFallback,
  };
});

vi.mock("./worktree-bootstrap.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./worktree-bootstrap.js")>();
  return {
    ...actual,
    spawnWorkspaceScript: spawnMocks.spawnWorkspaceScript,
  };
});

type SessionAgentManagerOption =
  | {
      agentManager?: { [K in keyof SessionOptions["agentManager"]]?: unknown };
      realAgentManager?: never;
    }
  | {
      realAgentManager: SessionOptions["agentManager"];
      agentManager?: never;
    };

type SessionAgentStorageOption =
  | {
      agentStorage?: AgentStorageStub;
      realAgentStorage?: never;
    }
  | {
      realAgentStorage: SessionOptions["agentStorage"];
      agentStorage?: never;
    };

interface SessionForTestBaseOptions {
  workspaceRuntimeStore?: WorkspaceRuntimeStore;
  sendToSource?: SessionOptions["onMessageToSource"];
  clientId?: string;
  permissions?: readonly DaemonPermission[];
  github?: Partial<ForgeService & GitHubService>;
  checkoutDiffManager?: { scheduleRefreshForCwd: ReturnType<typeof vi.fn> };
  workspaceGitService?: {
    getCheckout?: ReturnType<typeof vi.fn>;
    getCheckoutDiff?: ReturnType<typeof vi.fn>;
    getGitSnapshot?: ReturnType<typeof vi.fn>;
    getSnapshot?: ReturnType<typeof vi.fn>;
    suggestBranchesForCwd?: ReturnType<typeof vi.fn>;
    listStashes?: ReturnType<typeof vi.fn>;
    validateBranchRef?: ReturnType<typeof vi.fn>;
    hasLocalBranch?: ReturnType<typeof vi.fn>;
    resolveRepoRemoteUrl?: ReturnType<typeof vi.fn>;
    resolveRepoRoot?: ReturnType<typeof vi.fn>;
    resolveForge?: ReturnType<typeof vi.fn>;
    getWorkspaceGitMetadata?: ReturnType<typeof vi.fn>;
    getProjectSlug?: ReturnType<typeof vi.fn>;
  };
  workspaceRegistry?: { get: ReturnType<typeof vi.fn> };
  projectRegistry?: Partial<SessionOptions["projectRegistry"]>;
  terminalManager?: SessionOptions["terminalManager"];
  scriptRuntimeStore?: SessionOptions["scriptRuntimeStore"];
  getDaemonTcpPort?: () => number | null;
  getDaemonTcpHost?: () => string | null;
  providerSnapshotManager?: ProviderSnapshotManager;
  hubExecutionAgents?: SessionOptions["hubExecutionAgents"];
  stt?: SessionOptions["stt"];
  voice?: SessionOptions["voice"];
  paseoHome?: string;
  serverId?: SessionOptions["serverId"];
  daemonVersion?: SessionOptions["daemonVersion"];
  daemonRuntimeConfig?: SessionOptions["daemonRuntimeConfig"];
  downloadTokenStore?: SessionOptions["downloadTokenStore"];
  pushNotifications?: SessionOptions["pushNotifications"];
  messages?: unknown[];
  targetedMessages?: Array<{ source: object; message: SessionOutboundMessage }>;
  binaryMessages?: Uint8Array[];
  clientCapabilities?: SessionOptions["clientCapabilities"];
  pluginRuntime?: SessionOptions["pluginRuntime"];
  orchestrationSkills?: SessionOptions["orchestrationSkills"];
  workspaceLabelService?: WorkspaceLabelService;
  filesystem?: SessionOptions["filesystem"];
  agentMessages?: SessionOptions["agentMessages"];
  agentQueue?: AgentQueueBackend;
  messageReceipts?: SessionOptions["messageReceipts"];
  logger?: pino.Logger;
}

type SessionForTestOptions = SessionForTestBaseOptions &
  SessionAgentManagerOption &
  SessionAgentStorageOption;

function resolveSessionAgentDeps(options: SessionForTestOptions): {
  agentManager: SessionOptions["agentManager"];
  agentStorage: SessionOptions["agentStorage"];
} {
  return {
    agentManager:
      options.realAgentManager ??
      asAgentManager({
        listAgents: vi.fn(() => []),
        listProviderAvailability: vi.fn(async () => []),
        invalidateProviderAvailability: vi.fn(),
        listProviderSubagentActivity: vi.fn(() => []),
        getAgentBackgroundWorkSummary: () => undefined,
        getAgentWaitingOn: () => 0,
        getAgentLocalWaitingOn: () => 0,
        subscribe: vi.fn(() => () => {}),
        stopPendingResume: async () => {},
        ...options.agentManager,
      }),
    agentStorage:
      options.realAgentStorage ??
      asAgentStorage({
        get: vi.fn().mockResolvedValue(undefined),
        list: vi.fn().mockResolvedValue([]),
        ...options.agentStorage,
      }),
  };
}

function createSessionForTest(options: SessionForTestOptions = {}): Session {
  const logger = options.logger ?? pino({ level: "silent" });
  const github = options.github ?? {
    invalidate: vi.fn(),
    searchIssuesAndPrs: vi.fn(),
    createPullRequest: vi.fn(),
    mergePullRequest: vi.fn(),
  };
  const checkoutDiffManager = options.checkoutDiffManager ?? {
    scheduleRefreshForCwd: vi.fn(),
  };
  const workspaceGitService = {
    getCheckout: vi.fn(),
    getCheckoutDiff: vi.fn(),
    getGitSnapshot: vi.fn(),
    getSnapshot: vi.fn(),
    suggestBranchesForCwd: vi.fn(),
    listStashes: vi.fn(),

    validateBranchRef: vi.fn(),
    hasLocalBranch: vi.fn(),
    resolveRepoRemoteUrl: vi.fn(),
    resolveRepoRoot: vi.fn(),
    getWorkspaceGitMetadata: vi.fn(),
    resolveForge: vi.fn().mockResolvedValue({ forge: "github", service: github }),
    // Mirror production: invalidateForge resolves the forge and busts the
    // adapter's cache. The resolved forge here is github, so delegate to it.
    invalidateForge: vi.fn((cwd: string) => github.invalidate({ cwd })),
    getProjectSlug: vi.fn(),
    ...options.workspaceGitService,
  };
  const messages = options.messages ?? [];

  const sessionOptions: SessionOptions = {
    workspaceRuntimeStore: options.workspaceRuntimeStore ?? createWorkspaceRuntimeStore(),
    messageReceipts: options.messageReceipts ?? createMessageReceiptsStub(),
    agentMessages: options.agentMessages ?? createAgentMessageDeliveryStub(),
    agentQueue: options.agentQueue,
    creationService: createTestCreationService(),
    ...createTestProjectConfigResources(),
    clientId: options.clientId ?? "test-client",
    onMessage: (message) => messages.push(message),
    ...(options.targetedMessages
      ? {
          onMessageToSource: (source: object, message: SessionOutboundMessage) =>
            options.targetedMessages?.push({ source, message }),
        }
      : {
          onMessageToSource: (_source: object, message: SessionOutboundMessage) =>
            messages.push(message),
        }),
    onBinaryMessage: createBinaryMessageHandler(options.binaryMessages),
    clientCapabilities: options.clientCapabilities,
    logger,
    downloadTokenStore: options.downloadTokenStore ?? asDownloadTokenStore(),
    pushNotifications: options.pushNotifications ?? asPushNotifications(),
    paseoHome: options.paseoHome ?? "/tmp/paseo-home",
    projectIconStore: new ProjectIconStore({
      paseoHome: options.paseoHome ?? "/tmp/paseo-home",
    }),
    ...resolveSessionAgentDeps(options),
    projectRegistry: {
      list: vi.fn().mockResolvedValue([]),
      get: vi.fn(),
      getOrCreateActiveByRoot: vi.fn(),
      upsert: vi.fn(),
      archive: vi.fn(),
      remove: vi.fn(),
      initialize: vi.fn(),
      existsOnDisk: vi.fn(),
      ...options.projectRegistry,
    },
    workspaceRegistry: {
      listActive: async () => [],
      get: vi.fn(),
      list: vi.fn().mockResolvedValue([]),
      listMetadataByIds: async function (ids: readonly string[]) {
        const out = new Map();
        const getWorkspace = this.get as
          | ((id: string) => Promise<{
              workspaceId: string;
              projectId?: string | null;
              background?: boolean;
              archivedAt?: string | null;
            } | null>)
          | undefined;
        for (const id of ids) {
          const ws = await getWorkspace?.(id);
          if (ws) {
            out.set(id, {
              workspaceId: ws.workspaceId,
              projectId: ws.projectId ?? null,
              background: ws.background === true,
              archivedAt: ws.archivedAt ?? null,
            });
          }
        }
        return out;
      },
      listWorkspaceIdsByFilter: async function (filter) {
        const listAll =
          (this.listAll as (() => Promise<PersistedWorkspaceRecord[]>) | undefined) ??
          (this.listActive as (() => Promise<PersistedWorkspaceRecord[]>) | undefined) ??
          (async () => []);
        return workspaceReadsFromListAll.listWorkspaceIdsByFilter.call({ listAll }, filter);
      },
      ...options.workspaceRegistry,
    },
    workspaceLabelService: options.workspaceLabelService,
    filesystem: options.filesystem,
    scheduleService: asScheduleService(),
    liveHeartbeats: asLiveHeartbeats(),
    checkoutDiffManager: asCheckoutDiffManager(checkoutDiffManager),
    github: asGitHubService(github),
    workspaceGitService: asWorkspaceGitService(workspaceGitService),
    daemonConfigStore: asDaemonConfigStore({
      readServicePorts: async () => undefined,
      get: vi.fn(() => ({
        mcp: { injectIntoAgents: false },
        providers: {},
      })),
      onChange: vi.fn(() => () => {}),
    }),
    pluginRuntime: options.pluginRuntime,
    orchestrationSkills: options.orchestrationSkills,
    stt: options.stt ?? null,
    tts: null,
    terminalManager: options.terminalManager ?? null,
    providerSnapshotManager:
      options.providerSnapshotManager ?? createProviderSnapshotManagerStub().manager,
    hubExecutionAgents: options.hubExecutionAgents,
    scriptRuntimeStore: options.scriptRuntimeStore,
    getDaemonTcpPort: options.getDaemonTcpPort,
    getDaemonTcpHost: options.getDaemonTcpHost,
    voice: options.voice,
    serverId: options.serverId,
    daemonVersion: options.daemonVersion,
    daemonRuntimeConfig: options.daemonRuntimeConfig,
    permissions: options.permissions ?? OWNER_PERMISSIONS,
    getPluginRpcCaller: () => ({
      account: {
        id: "owner",
        service: false,
        label: "Owner",
        permissions: options.permissions ?? OWNER_PERMISSIONS,
        metadata: {},
      },
      origin: { transport: "local_ipc" },
      scopedSession: {
        principalId: "owner",
        accountId: "owner",
        authMethod: "local_credential",
        transport: "local_ipc",
      },
    }),
  };
  if (options.sendToSource) sessionOptions.onMessageToSource = options.sendToSource;
  return new Session(sessionOptions);
}

test("routes host-scoped agent skills requests through the daemon owner", async () => {
  const messages: SessionOutboundMessage[] = [];
  const status = {
    state: "up-to-date" as const,
    ops: [],
    available: ["paseo"],
    installed: ["paseo"],
    selection: { mode: "all" as const },
  };
  const orchestrationSkills: NonNullable<SessionOptions["orchestrationSkills"]> = {
    getStatus: vi.fn(async () => status),
    reconcile: vi.fn(async () => status),
    uninstall: vi.fn(async () => status),
    saveSelection: vi.fn(async () => ({ ...status, confirmationRequired: null })),
    importLegacySelectionIfUnset: vi.fn(async (selection) => ({
      imported: true,
      selection,
    })),
    autoUpdate: vi.fn(async () => status),
  };
  const session = createSessionForTest({ messages, orchestrationSkills });

  await session.handleMessage({
    type: "agent.skills.save_selection.request",
    requestId: "save-skills",
    selection: { mode: "custom", skills: ["paseo"] },
    confirmedRemovals: ["paseo-loop"],
  });

  expect(orchestrationSkills.saveSelection).toHaveBeenCalledWith(
    { mode: "custom", skills: ["paseo"] },
    ["paseo-loop"],
  );
  expect(messages).toContainEqual({
    type: "agent.skills.save_selection.response",
    payload: { requestId: "save-skills", ...status, confirmationRequired: null },
  });
});

test("routes plugin requests and releases its owned catalog subscription on cleanup", async () => {
  const messages: SessionOutboundMessage[] = [];
  const listeners = new Set<(pluginId: string) => void>();
  const releasePluginSubscription = vi.fn((listener: (pluginId: string) => void) => {
    listeners.delete(listener);
  });
  const plugin = {
    id: "example",
    path: "/plugins/example",
    enabled: true,
    status: "running" as const,
  };
  const pluginRuntime: NonNullable<SessionOptions["pluginRuntime"]> = {
    before: async (_name, request) => {
      return request;
    },
    emit: () => {},
    hasWorktreeManager: () => false,
    createWorktree: async () => null,
    removeWorktree: async () => null,
    restoreWorktree: async () => null,
    listPlugins: async () => [plugin],
    getLogs: () => [
      {
        sequence: 1,
        timestamp: "2026-08-16T12:00:00.000Z",
        stream: "stdout",
        message: "ready",
      },
    ],
    installDirectory: async () => plugin,
    inspectDirectory: async () => ({ id: "example" }),
    reloadPlugin: async () => plugin,
    enablePlugin: async () => plugin,
    disablePlugin: async () => ({ ...plugin, enabled: false, status: "disabled" }),
    setPluginRequired: async (_id, required) => ({ ...plugin, required }),
    removePlugin: async () => undefined,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => releasePluginSubscription(listener);
    },
    catalog: () => [{ id: "example", clientBundle: "bundle" }],
    invokePluginRpc: async () => ({ output: { ok: true }, requiredPermissions: ["daemon.manage"] }),
    listUsageReports: async () => [],
    listLegacyUsage: async () => ({ fetchedAt: "2026-01-01T00:00:00.000Z", providers: [] }),
  };
  const session = createSessionForTest({ messages, pluginRuntime });

  await session.handleMessage({
    type: "session.events.set_subscription.request",
    requestId: "catalog",
    events: ["status.plugin_catalog_changed"],
  });
  messages.length = 0;
  await session.handleMessage({ type: "plugin.list.request", requestId: "list" });
  await session.handleMessage({
    type: "plugin.logs.get.request",
    requestId: "logs",
    pluginId: "example",
  });
  await session.handleMessage({
    type: "plugin.directory.install.request",
    requestId: "install",
    path: "/plugins/example",
  });
  await session.handleMessage({
    type: "plugin.reload.request",
    requestId: "reload",
    pluginId: "example",
  });
  await session.handleMessage({
    type: "plugin.disable.request",
    requestId: "disable",
    pluginId: "example",
  });
  await session.handleMessage({
    type: "plugin.set_required.request",
    requestId: "set-required",
    pluginId: "example",
    required: true,
  });
  await session.handleMessage({
    type: "plugin.remove.request",
    requestId: "remove",
    pluginId: "example",
  });
  for (const listener of listeners) listener("example");

  expect(messages.map((message) => message.type)).toEqual([
    "plugin.list.response",
    "plugin.logs.get.response",
    "plugin.directory.install.response",
    "plugin.reload.response",
    "plugin.disable.response",
    "plugin.set_required.response",
    "plugin.remove.response",
    "status",
  ]);
  expect(messages.at(-1)).toEqual({
    type: "status",
    payload: { status: "plugin_catalog_changed", pluginId: "example" },
  });
  await session.cleanup();
  expect(listeners.size).toBe(0);
  expect(releasePluginSubscription).toHaveBeenCalledOnce();
});

interface SessionCleanupInternals {
  unsubscribeSetupObservation: () => void;
  unsubscribeAgentEvents: (() => void) | null;
  unsubscribeProjectMutations: (() => void) | null;
  agentQueue: { close: () => void };
  archiveHeads: { close: () => void };
  agentUpdates: { dispose: () => void };
  providerCatalogSession: { dispose: () => void };
  terminalController: { dispose: () => void };
  checkoutSession: { cleanup: () => void };
  workspaceObservation: { dispose: () => void };
}

test("cleanup runs every dispose step even when delivery.close rejects, then propagates the error", async () => {
  const session = createSessionForTest();
  const internals = asSessionInternalsHelper<SessionCleanupInternals>(session);
  const calls: string[] = [];
  const record = (name: string, original?: () => void) => () => {
    calls.push(name);
    original?.();
  };

  const deliveryError = new Error("delivery close failed");
  session.delivery.close = async () => {
    calls.push("delivery");
    throw deliveryError;
  };
  internals.unsubscribeSetupObservation = record(
    "unsubscribeSetupObservation",
    internals.unsubscribeSetupObservation,
  );
  internals.unsubscribeAgentEvents = record("unsubscribeAgentEvents");
  internals.unsubscribeProjectMutations = record("unsubscribeProjectMutations");
  const agentQueueClose = internals.agentQueue.close.bind(internals.agentQueue);
  internals.agentQueue.close = record("agentQueue", agentQueueClose);
  const archiveHeadsClose = internals.archiveHeads.close.bind(internals.archiveHeads);
  internals.archiveHeads.close = record("archiveHeads", archiveHeadsClose);
  const agentUpdatesDispose = internals.agentUpdates.dispose.bind(internals.agentUpdates);
  internals.agentUpdates.dispose = record("agentUpdates", agentUpdatesDispose);
  const providerCatalogDispose = internals.providerCatalogSession.dispose.bind(
    internals.providerCatalogSession,
  );
  internals.providerCatalogSession.dispose = record(
    "providerCatalogSession",
    providerCatalogDispose,
  );
  const terminalDispose = internals.terminalController.dispose.bind(internals.terminalController);
  internals.terminalController.dispose = record("terminalController", terminalDispose);
  const checkoutCleanup = internals.checkoutSession.cleanup.bind(internals.checkoutSession);
  internals.checkoutSession.cleanup = record("checkoutSession", checkoutCleanup);
  const workspaceObservationDispose = internals.workspaceObservation.dispose.bind(
    internals.workspaceObservation,
  );
  internals.workspaceObservation.dispose = record(
    "workspaceObservation",
    workspaceObservationDispose,
  );

  await expect(session.cleanup()).rejects.toBe(deliveryError);

  const expectedSteps = [
    "unsubscribeSetupObservation",
    "delivery",
    "unsubscribeAgentEvents",
    "agentQueue",
    "archiveHeads",
    "unsubscribeProjectMutations",
    "agentUpdates",
    "providerCatalogSession",
    "terminalController",
    "checkoutSession",
    "workspaceObservation",
  ];
  expect(calls).toHaveLength(expectedSteps.length);
  expect(new Set(calls)).toEqual(new Set(expectedSteps));
});

test("cleanup clears unsubscribe handles and throws AggregateError when multiple steps fail", async () => {
  const session = createSessionForTest();
  const internals = asSessionInternalsHelper<SessionCleanupInternals>(session);
  const calls: string[] = [];

  const deliveryError = new Error("delivery close failed");
  const unsubscribeError = new Error("agent events unsubscribe failed");
  const terminalError = new Error("terminal dispose failed");

  session.delivery.close = async () => {
    calls.push("delivery");
    throw deliveryError;
  };
  internals.unsubscribeAgentEvents = () => {
    calls.push("unsubscribeAgentEvents");
    throw unsubscribeError;
  };
  const terminalDispose = internals.terminalController.dispose.bind(internals.terminalController);
  internals.terminalController.dispose = () => {
    calls.push("terminalController");
    terminalDispose();
    throw terminalError;
  };
  const workspaceObservationDispose = internals.workspaceObservation.dispose.bind(
    internals.workspaceObservation,
  );
  internals.workspaceObservation.dispose = () => {
    calls.push("workspaceObservation");
    workspaceObservationDispose();
  };

  let caught: unknown;
  try {
    await session.cleanup();
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(AggregateError);
  expect((caught as AggregateError).errors).toEqual([
    deliveryError,
    unsubscribeError,
    terminalError,
  ]);
  expect(internals.unsubscribeAgentEvents).toBeNull();
  const expectedSteps = [
    "delivery",
    "unsubscribeAgentEvents",
    "terminalController",
    "workspaceObservation",
  ];
  expect(calls).toHaveLength(expectedSteps.length);
  expect(new Set(calls)).toEqual(new Set(expectedSteps));
});

test("pushes reports the daemon updates on its own only while a source asks for them", async () => {
  const messages: SessionOutboundMessage[] = [];
  const listeners = new Set<(report: UsageReportEntry) => void>();
  const pluginRuntime = {
    subscribe: () => () => {},
    subscribeUsageReports: (listener: (report: UsageReportEntry) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as NonNullable<SessionOptions["pluginRuntime"]>;
  const session = createSessionForTest({ messages, pluginRuntime });
  const report: UsageReportEntry = {
    id: "claude:account",
    account: {},
    fetchedAt: "2026-11-27T12:00:00.000Z",
    sourceId: "claude",
    sourceLabel: "Claude",
    report: { status: "available", windows: [{ id: "five_hour", label: "Session", usedPct: 73 }] },
  };

  expect(listeners.size).toBe(0);
  await session.handleMessage({
    type: "session.events.set_subscription.request",
    requestId: "usage",
    events: ["status.usage_report_changed"],
  });
  expect(listeners.size).toBe(1);
  messages.length = 0;
  for (const listener of listeners) listener(report);
  expect(messages).toEqual([
    { type: "status", payload: { status: "usage_report_changed", report } },
  ]);

  await session.handleMessage({
    type: "session.events.set_subscription.request",
    requestId: "none",
    events: [],
  });
  expect(listeners.size).toBe(0);
  await session.cleanup();
});

test("losing daemon.manage releases the session's plugin subscriptions", async () => {
  const messages: SessionOutboundMessage[] = [];
  const release = vi.fn();
  const pluginRuntime = {
    subscribe: () => () => {},
    subscribePluginRpc: () => ({
      ready: Promise.resolve(),
      requiredPermissions: ["daemon.manage"] as const,
      attach: () => {},
      release,
    }),
  } as unknown as NonNullable<SessionOptions["pluginRuntime"]>;
  const session = createSessionForTest({ messages, pluginRuntime });

  await session.handleMessage({
    type: "plugin.rpc.subscribe.request",
    requestId: "watch",
    pluginId: "example",
    method: "screen.capture",
    input: {},
  });
  expect(messages.map((message) => message.type)).toContain("plugin.rpc.subscribe.response");
  session.setPermissions(["daemon.read"]);

  // Bytes have no outbound permission check, so the stream itself has to end.
  await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
});

test("losing daemon.manage during a plugin RPC returns access_denied and emits access.denied.after", async () => {
  const messages: SessionOutboundMessage[] = [];
  const binaryMessages: Uint8Array[] = [];
  const emittedAudit: Array<{ name: string; event: unknown }> = [];
  const outputs = new Map<string, (output: unknown) => void>();
  const pluginRuntime = {
    subscribe: () => () => {},
    emit: (name: string, event: unknown) => {
      emittedAudit.push({ name, event });
    },
    invokePluginRpc: (_pluginId: string, method: string) =>
      new Promise((resolve) =>
        outputs.set(method, (output) =>
          resolve({ output, requiredPermissions: ["daemon.manage"] }),
        ),
      ),
  } as unknown as NonNullable<SessionOptions["pluginRuntime"]>;
  const session = createSessionForTest({
    messages,
    binaryMessages,
    pluginRuntime,
    clientCapabilities: { [CLIENT_CAPS.pluginBinaryPayloads]: true },
  });
  const invoke = (method: string) =>
    session.handleMessage({
      type: "plugin.rpc.invoke.request",
      requestId: method,
      pluginId: "example",
      method,
      input: {},
    });

  const pending = [invoke("capture.json"), invoke("capture.bytes")];
  await vi.waitFor(() => expect(outputs.size).toBe(2));
  session.setPermissions(["daemon.read"]);
  outputs.get("capture.json")?.({ width: 1 });
  outputs.get("capture.bytes")?.(new Uint8Array([1, 2, 3]));
  await Promise.all(pending);

  expect(messages.filter((message) => message.type === "plugin.rpc.invoke.response")).toEqual([]);
  expect(binaryMessages).toEqual([]);
  expect(messages.filter((message) => message.type === "rpc_error")).toEqual([
    expect.objectContaining({
      type: "rpc_error",
      payload: expect.objectContaining({
        requestId: "capture.json",
        requestType: "plugin.rpc.invoke.request",
        code: "access_denied",
      }),
    }),
    expect.objectContaining({
      type: "rpc_error",
      payload: expect.objectContaining({
        requestId: "capture.bytes",
        requestType: "plugin.rpc.invoke.request",
        code: "access_denied",
      }),
    }),
  ]);
  expect(emittedAudit).toEqual([
    expect.objectContaining({
      name: "access.denied.after",
      event: expect.objectContaining({
        operation: "plugin.rpc:example.capture.json",
        requirement: { kind: "any_permission", permissions: ["daemon.manage"] },
      }),
    }),
    expect.objectContaining({
      name: "access.denied.after",
      event: expect.objectContaining({
        operation: "plugin.rpc:example.capture.bytes",
        requirement: { kind: "any_permission", permissions: ["daemon.manage"] },
      }),
    }),
  ]);
});

test("Error handling message logs requestType without plugin fields for non-RPC failures", async () => {
  const entries: Array<Record<string, unknown>> = [];
  const logger = pino(
    { level: "error" },
    {
      write(line: string) {
        const entry = JSON.parse(line) as Record<string, unknown>;
        if (entry.msg === "Error handling message") entries.push(entry);
      },
    },
  );
  const session = createSessionForTest({ logger });
  try {
    await session.handleMessage({
      type: "plugin.registry.list.request",
      requestId: "r-reg",
    });

    expect(entries).toEqual([
      expect.objectContaining({
        requestType: "plugin.registry.list.request",
        err: expect.objectContaining({ message: "Plugin service is unavailable" }),
      }),
    ]);
    expect(entries[0]).not.toHaveProperty("pluginId");
    expect(entries[0]).not.toHaveProperty("method");
    expect(entries[0]).not.toHaveProperty("input");
  } finally {
    await session.cleanup();
  }
});

test("leaves out the client bundles a catalog request already holds", async () => {
  const messages: SessionOutboundMessage[] = [];
  const pluginRuntime: NonNullable<SessionOptions["pluginRuntime"]> = {
    before: async (_name, request) => request,
    emit: () => {},
    hasWorktreeManager: () => false,
    createWorktree: async () => null,
    removeWorktree: async () => null,
    restoreWorktree: async () => null,
    listPlugins: async () => [],
    getLogs: () => [],
    installDirectory: async () => {
      throw new Error("Unexpected install");
    },
    inspectDirectory: async () => ({ id: "unused" }),
    reloadPlugin: async () => {
      throw new Error("Unexpected reload");
    },
    enablePlugin: async () => {
      throw new Error("Unexpected enable");
    },
    disablePlugin: async () => {
      throw new Error("Unexpected disable");
    },
    removePlugin: async () => undefined,
    subscribe: () => () => {},
    catalog: () => [
      { id: "cached", clientBundle: "cached bundle", clientBundleHash: "hash-cached" },
      { id: "changed", clientBundle: "new bundle", clientBundleHash: "hash-new" },
      { id: "added", clientBundle: "added bundle", clientBundleHash: "hash-added" },
    ],
    invokePluginRpc: async () => ({ output: null, requiredPermissions: ["daemon.manage"] }),
    listUsageReports: async () => [],
    listLegacyUsage: async () => ({ fetchedAt: "2026-01-01T00:00:00.000Z", providers: [] }),
  };
  const session = createSessionForTest({ messages, pluginRuntime });

  await session.handleMessage({
    type: "plugin.catalog.get.request",
    requestId: "reconnect",
    cachedClientBundles: [
      { id: "cached", clientBundleHash: "hash-cached" },
      { id: "changed", clientBundleHash: "hash-old" },
      { id: "removed", clientBundleHash: "hash-removed" },
    ],
  });
  // Clients from before cachedClientBundles always receive every bundle.
  await session.handleMessage({ type: "plugin.catalog.get.request", requestId: "legacy" });

  expect(messages).toEqual([
    {
      type: "plugin.catalog.get.response",
      payload: {
        requestId: "reconnect",
        plugins: [
          { id: "cached", clientBundleHash: "hash-cached" },
          { id: "changed", clientBundle: "new bundle", clientBundleHash: "hash-new" },
          { id: "added", clientBundle: "added bundle", clientBundleHash: "hash-added" },
        ],
      },
    },
    {
      type: "plugin.catalog.get.response",
      payload: {
        requestId: "legacy",
        plugins: [
          { id: "cached", clientBundle: "cached bundle", clientBundleHash: "hash-cached" },
          { id: "changed", clientBundle: "new bundle", clientBundleHash: "hash-new" },
          { id: "added", clientBundle: "added bundle", clientBundleHash: "hash-added" },
        ],
      },
    },
  ]);
  await session.cleanup();
});

describe("workspace label subscriptions", () => {
  type LabelSubscription = Awaited<ReturnType<WorkspaceLabelService["subscribe"]>>;
  type LabelChange = Parameters<Parameters<WorkspaceLabelService["subscribe"]>[0]["onChange"]>[0];

  function labelSubscription(requestId: string): LabelSubscription {
    return {
      snapshot: {
        labels: [],
        sync: {
          mode: "snapshot",
          generation: `generation-${requestId}`,
          headSeq: 0,
          removals: [],
        },
      },
      unsubscribe: vi.fn(),
    };
  }

  function labelListRequest(requestId: string) {
    return {
      type: "workspace.label.list.request" as const,
      requestId,
      subscribe: { subscriptionId: `subscription-${requestId}` },
    };
  }

  test("an overlapping request cannot reactivate its superseded subscription", async () => {
    const first = deferred<LabelSubscription>();
    const callbacks: Array<(change: LabelChange) => void> = [];
    const service = {
      subscribe: async (input: Parameters<WorkspaceLabelService["subscribe"]>[0]) => {
        callbacks.push(input.onChange);
        return callbacks.length === 1 ? first.promise : labelSubscription("b");
      },
    } as unknown as WorkspaceLabelService;
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages, workspaceLabelService: service });

    const requestA = session.handleMessage(labelListRequest("a"));
    await Promise.resolve();
    await session.handleMessage(labelListRequest("b"));
    const firstSubscription = labelSubscription("a");
    first.resolve(firstSubscription);
    await requestA;

    expect(firstSubscription.unsubscribe).toHaveBeenCalledOnce();
    callbacks[0]?.({
      kind: "remove",
      name: "Old",
      generation: "generation-a",
      seq: 1,
    });
    callbacks[1]?.({
      kind: "remove",
      name: "Current",
      generation: "generation-b",
      seq: 1,
    });
    expect(messages.filter((message) => message.type === "workspace.label.update")).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ name: "Current" }) }),
    ]);
  });

  test("a superseded failure cannot clear the current subscription or survive cleanup", async () => {
    const first = deferred<LabelSubscription>();
    const callbacks: Array<(change: LabelChange) => void> = [];
    const current = labelSubscription("b");
    const service = {
      subscribe: async (input: Parameters<WorkspaceLabelService["subscribe"]>[0]) => {
        callbacks.push(input.onChange);
        return callbacks.length === 1 ? first.promise : current;
      },
    } as unknown as WorkspaceLabelService;
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages, workspaceLabelService: service });

    const requestA = session.handleMessage(labelListRequest("a"));
    await Promise.resolve();
    await session.handleMessage(labelListRequest("b"));
    first.reject(new Error("old request failed"));
    await requestA;

    callbacks[1]?.({
      kind: "remove",
      name: "Current",
      generation: "generation-b",
      seq: 1,
    });
    expect(messages.filter((message) => message.type === "workspace.label.update")).toHaveLength(1);
    await session.cleanup();
    expect(current.unsubscribe).toHaveBeenCalledOnce();
    callbacks[1]?.({
      kind: "remove",
      name: "After cleanup",
      generation: "generation-b",
      seq: 2,
    });
    expect(messages.filter((message) => message.type === "workspace.label.update")).toHaveLength(1);
  });
});

describe("workspace label editing", () => {
  test("answers one edit with the label it produced and the assignments it rewrote", async () => {
    const calls: unknown[] = [];
    const service = {
      update: async (input: unknown) => {
        calls.push(input);
        return { label: { name: "Priority", color: "sky" }, affectedWorkspaceCount: 3 };
      },
    } as unknown as WorkspaceLabelService;
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages, workspaceLabelService: service });

    await session.handleMessage({
      type: "workspace.label.update.request",
      requestId: "request-edit",
      name: "Urgent",
      newName: "Priority",
      color: "sky",
    });

    expect(calls).toEqual([
      expect.objectContaining({ name: "Urgent", newName: "Priority", color: "sky" }),
    ]);
    expect(messages).toEqual([
      {
        type: "workspace.label.update.response",
        payload: {
          requestId: "request-edit",
          label: { name: "Priority", color: "sky" },
          affectedWorkspaceCount: 3,
        },
      },
    ]);
  });

  test("reports a name collision as a coded error and emits no response", async () => {
    const service = {
      update: async () => {
        throw new WorkspaceLabelError("label_name_taken", "A label with that name already exists");
      },
    } as unknown as WorkspaceLabelService;
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages, workspaceLabelService: service });

    await session.handleMessage({
      type: "workspace.label.update.request",
      requestId: "request-collision",
      name: "Urgent",
      newName: "Waiting",
      color: "teal",
    });

    expect(messages).toEqual([
      {
        type: "rpc_error",
        payload: {
          requestId: "request-collision",
          requestType: "workspace.label.update.request",
          code: "label_name_taken",
          error: "A label with that name already exists",
        },
      },
    ]);
  });
});

describe("session authorization permissions", () => {
  test("routes named-agent validation through the session source", async () => {
    const messages: SessionOutboundMessage[] = [];
    const providers = createProviderSnapshotManagerStub();
    providers.validateAgentConfiguration.mockResolvedValue([
      { path: ["model"], message: "Model is unavailable" },
    ]);
    const session = createSessionForTest({
      messages,
      providerSnapshotManager: providers.manager,
      hubExecutionAgents: {
        create: vi.fn(),
        control: vi.fn(),
        subscribe: vi.fn(() => () => undefined),
        invalidateAuthority: vi.fn(),
      },
    });

    await session.handleMessage({
      type: "hub.execution.agent.validate.request",
      requestId: "validate-agent",
      provider: "codex",
      model: "missing",
    });

    expect(providers.validateAgentConfiguration).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "codex", model: "missing" }),
    );
    expect(messages).toContainEqual({
      type: "hub.execution.agent.validate.response",
      payload: {
        requestId: "validate-agent",
        valid: false,
        issues: [{ path: ["model"], message: "Model is unavailable" }],
        error: null,
      },
    });
  });

  test("rejects an operation without its semantic permission", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      permissions: ["hub.execute"],
      messages,
    });

    await session.handleMessage({ type: "ping", requestId: "restricted-ping", clientSentAt: 42 });

    expect(messages).toEqual([
      {
        type: "rpc_error",
        payload: {
          requestId: "restricted-ping",
          requestType: "ping",
          error: "Session is not authorized for ping",
          code: "access_denied",
        },
      },
    ]);
  });

  test("replaces a session's permissions without reconstructing the session", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ permissions: ["hub.execute"], messages });

    await session.handleMessage({
      type: "ping",
      requestId: "before-scope-change",
      clientSentAt: 1,
    });
    session.setPermissions(["daemon.read"]);
    await session.handleMessage({ type: "ping", requestId: "after-scope-change", clientSentAt: 2 });

    expect(messages).toEqual([
      {
        type: "rpc_error",
        payload: {
          requestId: "before-scope-change",
          requestType: "ping",
          error: "Session is not authorized for ping",
          code: "access_denied",
        },
      },
      {
        type: "pong",
        payload: {
          requestId: "after-scope-change",
          clientSentAt: 2,
          serverReceivedAt: expect.any(Number),
          serverSentAt: expect.any(Number),
        },
      },
    ]);
  });
});

describe("project command-center RPCs", () => {
  test("clone into a filesystem root passes the containment check", async () => {
    const targetDirectory = parse(resolvePath(tmpdir())).root;
    const checkoutPath = resolvePath(targetDirectory, "repo");
    const messages: SessionOutboundMessage[] = [];
    const ensureDirectory = vi
      .fn()
      .mockRejectedValueOnce(new Error("stop after containment check"));
    const session = createSessionForTest({
      messages,
      filesystem: { isDirectory: async () => true, ensureDirectory },
    });

    await session.handleMessage({
      type: "project.github.clone.request",
      repo: "https://example.invalid/owner/repo.git",
      targetDirectory,
      requestId: "req-clone-root",
    });

    expect(ensureDirectory).toHaveBeenCalledWith(targetDirectory);
    expect(messages).toEqual([
      {
        type: "project.github.clone.response",
        payload: {
          requestId: "req-clone-root",
          repo: "owner/repo",
          checkoutPath,
          project: null,
          error: "stop after containment check",
        },
      },
    ]);
  });

  test("returns normalized repositories from the host GitHub service", async () => {
    const messages: SessionOutboundMessage[] = [];
    const searchRepositories = vi.fn().mockResolvedValue([
      {
        id: "R_paseo",
        name: "paseo",
        nameWithOwner: "getpaseo/paseo",
        description: "Development environment in your pocket",
        visibility: "public",
        updatedAt: "2026-07-15T10:00:00Z",
        cloneUrl: "git@github.com:getpaseo/paseo.git",
      },
    ]);
    const session = createSessionForTest({ messages, github: { searchRepositories } });

    await session.handleMessage({
      type: "workspace.github.search_repositories.request",
      query: "paseo",
      limit: 10,
      requestId: "req-repositories",
    });

    expect(searchRepositories).toHaveBeenCalledWith({
      cwd: expect.any(String),
      query: "paseo",
      limit: 10,
    });
    expect(messages).toEqual([
      {
        type: "workspace.github.search_repositories.response",
        payload: {
          status: "success",
          requestId: "req-repositories",
          repositories: [
            {
              id: "R_paseo",
              name: "paseo",
              nameWithOwner: "getpaseo/paseo",
              description: "Development environment in your pocket",
              visibility: "public",
              updatedAt: "2026-07-15T10:00:00Z",
              cloneUrl: "git@github.com:getpaseo/paseo.git",
            },
          ],
          available: true,
          error: null,
        },
      },
    ]);
  });

  test.each([
    {
      error: new GitHubCliMissingError(),
      expected: {
        status: "unavailable",
        requestId: "req-repositories-error",
        reason: "gh_missing",
        repositories: [],
        available: false,
        error: "GitHub CLI (gh) is not installed or not in PATH",
      },
    },
    {
      error: new GitHubAuthenticationError({ stderr: "gh auth login" }),
      expected: {
        status: "unauthenticated",
        requestId: "req-repositories-error",
        repositories: [],
        available: false,
        error: "GitHub CLI is not authenticated. Run gh auth login on the host.",
      },
    },
    {
      error: new GitHubCommandError({
        args: ["search", "repos", "paseo"],
        cwd: "/tmp",
        exitCode: 1,
        stderr: "GitHub API unavailable",
      }),
      expected: {
        status: "error",
        requestId: "req-repositories-error",
        repositories: [],
        available: true,
        error: "GitHub API unavailable",
      },
    },
  ])("maps GitHub runtime failures to $expected.status", async ({ error, expected }) => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      github: { searchRepositories: vi.fn().mockRejectedValue(error) },
    });

    await session.handleMessage({
      type: "workspace.github.search_repositories.request",
      query: "paseo",
      requestId: "req-repositories-error",
    });

    expect(messages).toEqual([
      {
        type: "workspace.github.search_repositories.response",
        payload: expected,
      },
    ]);
  });

  test("creates a directory and returns its normalized Project descriptor", async () => {
    const parentDirectory = realpathSync(mkdtempSync(join(tmpdir(), "paseo-project-session-")));
    const directoryPath = join(parentDirectory, "new-project");
    const messages: SessionOutboundMessage[] = [];
    const projectAllocation = vi.fn(async (input) =>
      createPersistedProjectRecord({
        projectId: "prj_created_directory",
        rootPath: input.rootPath,
        kind: input.kind,
        displayName: input.displayName,
        createdAt: input.timestamp,
        updatedAt: input.timestamp,
      }),
    );
    const session = createSessionForTest({
      messages,
      projectRegistry: {
        getOrCreateActiveByRoot: projectAllocation,
      },
      workspaceGitService: {
        getCheckout: vi.fn(async (cwd: string) => ({
          cwd,
          isGit: false as const,
          currentBranch: null,
          remoteUrl: null,
          worktreeRoot: null,
          isPaseoOwnedWorktree: false as const,
          mainRepoRoot: null,
        })),
      },
    });

    try {
      await session.handleMessage({
        type: "project.create_directory.request",
        parentPath: parentDirectory,
        name: "new-project",
        requestId: "req-create-directory",
      });

      expect(existsSync(directoryPath)).toBe(true);
      expect(projectAllocation).toHaveBeenCalledWith({
        rootPath: directoryPath,
        kind: "non_git",
        displayName: "new-project",
        projectKey: deriveProjectKey({
          rootPath: directoryPath,
          remoteUrl: null,
          worktreeRoot: null,
          mainRepoRoot: null,
        }),
        timestamp: expect.any(String),
      });
      expect(messages).toEqual([
        {
          type: "project.create_directory.response",
          payload: {
            requestId: "req-create-directory",
            directoryPath,
            project: {
              projectId: "prj_created_directory",
              projectDisplayName: "new-project",
              projectCustomName: null,
              projectCustomIconRevision: null,
              projectIconRevision: "automatic:none:v1",
              projectRootPath: directoryPath,
              projectKind: "non_git",
            },
            error: null,
            errorCode: null,
          },
        },
      ]);
    } finally {
      rmSync(parentDirectory, { recursive: true, force: true });
    }
  });

  test("rolls back the directory when Project registration fails", async () => {
    const parentDirectory = realpathSync(mkdtempSync(join(tmpdir(), "paseo-project-session-")));
    const directoryPath = join(parentDirectory, "unregistered");
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      projectRegistry: {
        getOrCreateActiveByRoot: vi.fn().mockRejectedValue(new Error("registry unavailable")),
      },
      workspaceGitService: {
        getCheckout: vi.fn(async (cwd: string) => ({
          cwd,
          isGit: false as const,
          currentBranch: null,
          remoteUrl: null,
          worktreeRoot: null,
          isPaseoOwnedWorktree: false as const,
          mainRepoRoot: null,
        })),
      },
    });

    try {
      await session.handleMessage({
        type: "project.create_directory.request",
        parentPath: parentDirectory,
        name: "unregistered",
        requestId: "req-registration-failure",
      });

      expect(existsSync(directoryPath)).toBe(false);
      expect(messages).toEqual([
        {
          type: "project.create_directory.response",
          payload: {
            requestId: "req-registration-failure",
            directoryPath,
            project: null,
            error: "Failed to register project: registry unavailable",
            errorCode: "registration_failed",
          },
        },
      ]);
    } finally {
      rmSync(parentDirectory, { recursive: true, force: true });
    }
  });
});

describe("file explorer binary responses", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeRoot(): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "file-explorer-session-test-")));
    tempDirs.push(root);
    return root;
  }

  test("old clients get legacy JSON file content from a new daemon", async () => {
    const cwd = makeRoot();
    writeFileSync(join(cwd, "logo.png"), "hello");
    const messages: unknown[] = [];
    const binaryMessages: Uint8Array[] = [];
    const session = createSessionForTest({ messages, binaryMessages });

    await session.handleMessage({
      type: "file_explorer_request",
      cwd,
      path: "logo.png",
      mode: "file",
      requestId: "req-old-client",
    });

    expect(binaryMessages).toEqual([]);
    expect(messages).toEqual([
      {
        type: "file_explorer_response",
        payload: expect.objectContaining({
          cwd,
          path: "logo.png",
          mode: "file",
          directory: null,
          error: null,
          requestId: "req-old-client",
          file: expect.objectContaining({
            kind: "image",
            encoding: "base64",
            content: "aGVsbG8=",
            mimeType: "image/png",
            size: 5,
          }),
        }),
      },
    ]);
  });

  test("new clients get binary file frames without legacy JSON content", async () => {
    const cwd = makeRoot();
    writeFileSync(join(cwd, "logo.png"), "hello");
    const messages: unknown[] = [];
    const binaryMessages: Uint8Array[] = [];
    const session = createSessionForTest({ messages, binaryMessages });

    await session.handleMessage({
      type: "file_explorer_request",
      cwd,
      path: "logo.png",
      mode: "file",
      requestId: "req-new-client",
      acceptBinary: true,
    });

    expect(messages).toEqual([]);
    expect(binaryMessages).toHaveLength(3);

    const frames = binaryMessages.map((frame) => decodeFileTransferFrame(frame));
    expect(frames[0]).toEqual({
      opcode: FileTransferOpcode.FileBegin,
      requestId: "req-new-client",
      metadata: {
        mime: "image/png",
        size: 5,
        encoding: "binary",
        modifiedAt: expect.any(String),
        revision: expect.any(String),
      },
      payload: new Uint8Array(),
    });
    expect(frames[1]).toEqual({
      opcode: FileTransferOpcode.FileChunk,
      requestId: "req-new-client",
      payload: new TextEncoder().encode("hello"),
    });
    expect(frames[2]).toEqual({
      opcode: FileTransferOpcode.FileEnd,
      requestId: "req-new-client",
      payload: new Uint8Array(),
    });
  });
});

describe("workspace file access (behavior preservation)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeDir(prefix: string): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    tempDirs.push(dir);
    return dir;
  }

  function uploadFrame(args: Parameters<typeof encodeFileTransferFrame>[0]): FileTransferFrame {
    const frame = decodeFileTransferFrame(encodeFileTransferFrame(args));
    if (!frame) {
      throw new Error("Expected a file transfer frame");
    }
    return frame;
  }

  test("file_explorer list returns directory entries", async () => {
    const cwd = makeDir("file-access-list-");
    writeFileSync(join(cwd, "a.txt"), "alpha");
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages });

    await session.handleMessage({
      type: "file_explorer_request",
      cwd,
      path: ".",
      mode: "list",
      requestId: "req-list",
    });

    expect(messages).toHaveLength(1);
    const message = messages[0];
    if (message.type !== "file_explorer_response") {
      throw new Error(`expected file_explorer_response, got ${message.type}`);
    }
    expect(message.payload.error).toBeNull();
    expect(message.payload.directory).not.toBeNull();
  });

  test("file_explorer rejects an empty cwd with an error envelope", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages });

    await session.handleMessage({
      type: "file_explorer_request",
      cwd: "   ",
      path: ".",
      mode: "list",
      requestId: "req-empty",
    });

    expect(messages).toEqual([
      {
        type: "file_explorer_response",
        payload: expect.objectContaining({
          error: "cwd is required",
          directory: null,
          file: null,
          requestId: "req-empty",
        }),
      },
    ]);
  });

  test("file_download_token issues a token for a real file", async () => {
    const cwd = makeDir("file-access-token-");
    writeFileSync(join(cwd, "report.txt"), "hello world");
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      downloadTokenStore: new DownloadTokenStore({ ttlMs: 60_000 }),
    });

    await session.handleMessage({
      type: "file_download_token_request",
      cwd,
      path: "report.txt",
      requestId: "req-token",
    });

    expect(messages).toHaveLength(1);
    const message = messages[0];
    if (message.type !== "file_download_token_response") {
      throw new Error(`expected file_download_token_response, got ${message.type}`);
    }
    expect(message.payload.error).toBeNull();
    expect(typeof message.payload.token).toBe("string");
    expect(message.payload.fileName).toBe("report.txt");
    expect(message.payload.size).toBe(11);
  });

  test("file_download_token rejects an empty cwd with an error envelope", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages });

    await session.handleMessage({
      type: "file_download_token_request",
      cwd: "",
      path: "report.txt",
      requestId: "req-token-empty",
    });

    expect(messages).toEqual([
      {
        type: "file_download_token_response",
        payload: expect.objectContaining({
          token: null,
          error: "cwd is required",
          requestId: "req-token-empty",
        }),
      },
    ]);
  });

  test("project_icon responds for a workspace cwd", async () => {
    const cwd = makeDir("file-access-icon-");
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages });

    await session.handleMessage({
      type: "project_icon_request",
      cwd,
      requestId: "req-icon",
    });

    expect(messages).toHaveLength(1);
    const message = messages[0];
    if (message.type !== "project_icon_response") {
      throw new Error(`expected project_icon_response, got ${message.type}`);
    }
    expect(message.payload.cwd).toBe(cwd);
    expect(message.payload.error).toBeNull();
  });

  test("file upload round-trips bytes through binary frames", async () => {
    const paseoHome = makeDir("file-access-upload-");
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages, paseoHome });

    const source = {};
    await session.handleMessage(
      {
        type: "file.upload.request",
        fileName: "notes.txt",
        mimeType: "text/plain",
        size: 11,
        modifiedAt: "2026-05-02T00:00:00.000Z",
        requestId: "req-upload",
      },
      source,
    );
    await session.handleBinaryFrame(
      {
        kind: "file_transfer",
        frame: uploadFrame({
          opcode: FileTransferOpcode.FileBegin,
          requestId: "req-upload",
          metadata: {
            mime: "text/plain",
            size: 11,
            encoding: "binary",
            modifiedAt: "2026-05-02T00:00:00.000Z",
            fileName: "notes.txt",
          },
        }),
      },
      source,
    );
    await session.handleBinaryFrame(
      {
        kind: "file_transfer",
        frame: uploadFrame({
          opcode: FileTransferOpcode.FileChunk,
          requestId: "req-upload",
          payload: new TextEncoder().encode("hello world"),
        }),
      },
      source,
    );
    await session.handleBinaryFrame(
      {
        kind: "file_transfer",
        frame: uploadFrame({
          opcode: FileTransferOpcode.FileEnd,
          requestId: "req-upload",
        }),
      },
      source,
    );

    const response = messages.find((message) => message.type === "file.upload.response");
    if (response?.type !== "file.upload.response") {
      throw new Error("expected a file.upload.response message");
    }
    expect(response.payload.error).toBeNull();
    expect(response.payload.file?.fileName).toBe("notes.txt");
    expect(response.payload.file?.size).toBe(11);
  });
});

function createStoredAgentRecord(
  overrides: Pick<StoredAgentRecord, "id" | "cwd"> & Partial<StoredAgentRecord>,
): StoredAgentRecord {
  return {
    id: overrides.id,
    provider: overrides.provider ?? "codex",
    cwd: overrides.cwd,
    workspaceId: overrides.workspaceId,
    createdAt: overrides.createdAt ?? "2026-01-01T00:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-01-01T00:00:00.000Z",
    lastUserMessageAt: overrides.lastUserMessageAt ?? null,
    title: overrides.title ?? null,
    labels: overrides.labels ?? {},
    lastStatus: overrides.lastStatus ?? "idle",
    lastModeId: overrides.lastModeId ?? null,
    config: overrides.config ?? null,
    runtimeInfo: overrides.runtimeInfo,
    features: overrides.features,
    lastCapabilities: overrides.lastCapabilities,
    lastAvailableModes: overrides.lastAvailableModes,
    lastCommands: overrides.lastCommands,
    persistence: overrides.persistence ?? null,
    lastError: overrides.lastError,
    lastSettledTurnId: overrides.lastSettledTurnId,
    requiresAttention: overrides.requiresAttention,
    attentionReason: overrides.attentionReason,
    attentionTimestamp: overrides.attentionTimestamp,
    internal: overrides.internal,
    archivedAt: overrides.archivedAt ?? null,
  };
}

describe("plugin timeline append RPC", () => {
  test("stamps the plugin identity and returns the timeline position", async () => {
    const messages: SessionOutboundMessage[] = [];
    const appendTimelineItem = vi
      .fn()
      .mockResolvedValue({ seq: 7, epoch: "epoch-1", retirementCount: 0 });
    const session = createSessionForTest({
      clientId: "plugin:review",
      messages,
      agentManager: { appendTimelineItem },
    });

    await session.handleMessage({
      type: "agent.timeline.append.request",
      requestId: "append-1",
      agentId: "agent-1",
      item: {
        type: "plugin",
        id: "review-1",
        kind: "review",
        version: 1,
        data: { status: "running" },
      },
    });

    expect(appendTimelineItem).toHaveBeenCalledWith("agent-1", {
      type: "plugin",
      id: "review-1",
      pluginId: "review",
      kind: "review",
      version: 1,
      data: { status: "running" },
    });
    expect(messages).toContainEqual({
      type: "agent.timeline.append.response",
      payload: { requestId: "append-1", seq: 7, epoch: "epoch-1" },
    });
  });

  test("rejects append requests from non-plugin sessions", async () => {
    const messages: SessionOutboundMessage[] = [];
    const appendTimelineItem = vi.fn();
    const session = createSessionForTest({ messages, agentManager: { appendTimelineItem } });

    await session.handleMessage({
      type: "agent.timeline.append.request",
      requestId: "append-1",
      agentId: "agent-1",
      item: { type: "plugin", id: "review-1", kind: "review", version: 1, data: {} },
    });

    expect(appendTimelineItem).not.toHaveBeenCalled();
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: "rpc_error",
        payload: expect.objectContaining({ requestId: "append-1", code: "handler_error" }),
      }),
    );
  });

  test("rejects plugin data larger than the append budget", async () => {
    const messages: SessionOutboundMessage[] = [];
    const appendTimelineItem = vi.fn();
    const session = createSessionForTest({
      clientId: "plugin:review",
      messages,
      agentManager: { appendTimelineItem },
    });

    await session.handleMessage({
      type: "agent.timeline.append.request",
      requestId: "append-large",
      agentId: "agent-1",
      item: {
        type: "plugin",
        id: "review-1",
        kind: "review",
        version: 1,
        data: { text: "x".repeat(64 * 1024) },
      },
    });

    expect(appendTimelineItem).not.toHaveBeenCalled();
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: "rpc_error",
        payload: expect.objectContaining({
          requestId: "append-large",
          code: "handler_error",
          error: expect.stringContaining("65536 bytes"),
        }),
      }),
    );
  });

  test.each(["repro.card", "Review", "review_card", "1review", ""])(
    "rejects the kind %j that no client renderer can register",
    async (kind) => {
      const messages: SessionOutboundMessage[] = [];
      const appendTimelineItem = vi.fn();
      const session = createSessionForTest({
        clientId: "plugin:review",
        messages,
        agentManager: { appendTimelineItem },
      });

      await session.handleMessage({
        type: "agent.timeline.append.request",
        requestId: "append-kind",
        agentId: "agent-1",
        item: { type: "plugin", id: "review-1", kind, version: 1, data: {} },
      });

      expect(appendTimelineItem).not.toHaveBeenCalled();
      expect(messages).toContainEqual({
        type: "rpc_error",
        payload: {
          requestId: "append-kind",
          requestType: "agent.timeline.append.request",
          error: `Request failed: Plugin timeline item kind must start with a lowercase letter and contain only lowercase letters, digits, and dashes: ${JSON.stringify(kind)}`,
          code: "handler_error",
        },
      });
    },
  );
});

describe("agent detach RPC", () => {
  test("detaches a stored subagent and emits the updated standalone agent", async () => {
    const messages: unknown[] = [];
    const childBefore = createStoredAgentRecord({
      id: "child-agent",
      cwd: "/tmp/child",
      workspaceId: "workspace-child",
      title: "Child",
      labels: {
        [PARENT_AGENT_ID_LABEL]: "parent-agent",
        topic: "handoff",
      },
    });
    const childAfter = createStoredAgentRecord({
      ...childBefore,
      updatedAt: "2026-01-01T00:00:01.000Z",
      labels: { topic: "handoff" },
    });
    const workspace = {
      workspaceId: "workspace-child",
      projectId: "project-child",
      cwd: "/tmp/child",
      kind: "worktree" as const,
      displayName: "Child workspace",
      title: null,
      branch: "child",
      baseBranch: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      archivedAt: null,
    };
    const project = {
      projectId: "project-child",
      rootPath: "/tmp/child",
      kind: "git" as const,
      displayName: "Project",
      customName: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      archivedAt: null,
    };
    let storedChild = childBefore;
    const detachAgent = vi.fn().mockImplementation(async () => {
      storedChild = childAfter;
      return {
        record: childAfter,
        live: false,
        previousParentAgentId: "parent-agent",
      };
    });
    const getAgent = vi.fn(() => null);

    const session = createSessionForTest({
      messages,
      agentManager: {
        getAgent,
        detachAgent,
      },
      agentStorage: {
        list: vi.fn().mockResolvedValue([]),
        get: vi.fn(async () => storedChild),
      },
      workspaceRegistry: {
        get: vi.fn().mockResolvedValue(workspace),
        list: vi.fn().mockResolvedValue([workspace]),
      },
      projectRegistry: {
        get: vi.fn().mockResolvedValue(project),
        list: vi.fn().mockResolvedValue([project]),
      },
    });

    await session.handleMessage({
      type: "fetch_agents_request",
      requestId: "subscribe-agents",
      subscribe: { subscriptionId: "agents-sub" },
    });
    messages.splice(0);

    await session.handleMessage({
      type: "agent.detach.request",
      agentId: childBefore.id,
      requestId: "detach-1",
    });

    expect(detachAgent).toHaveBeenCalledWith("child-agent");
    expect(messages).toContainEqual({
      type: "agent_update",
      payload: {
        kind: "upsert",
        agent: expect.objectContaining({
          id: "child-agent",
          labels: { topic: "handoff" },
          workspaceId: "workspace-child",
        }),
        project: expect.objectContaining({
          projectKey: "project-child",
          workspaceName: "Child workspace",
        }),
      },
    });
    expect(messages).toContainEqual({
      type: "agent.detach.response",
      payload: {
        requestId: "detach-1",
        agentId: "child-agent",
        accepted: true,
        error: null,
      },
    });
  });
});

function createProjectRecord(rootPath: string, archivedAt: string | null = null) {
  return {
    projectId: `project:${rootPath}`,
    rootPath,
    kind: "git" as const,
    displayName: "Project",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt,
  };
}

describe("project config RPC authorization", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeRoot(): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "project-config-session-test-")));
    tempDirs.push(root);
    return root;
  }

  test("read_project_config_request accepts the same root with a trailing slash", async () => {
    const repoRoot = makeRoot();
    writeFileSync(join(repoRoot, "paseo.json"), JSON.stringify({ worktree: { setup: "npm ci" } }));
    const messages: unknown[] = [];
    const session = createSessionForTest({
      messages,
      projectRegistry: { list: vi.fn().mockResolvedValue([createProjectRecord(repoRoot)]) },
    });

    await session.handleMessage({
      type: "read_project_config_request",
      requestId: "read-trailing-slash-1",
      repoRoot: `${repoRoot}/`,
    });

    expect(messages).toEqual([
      {
        type: "read_project_config_response",
        payload: {
          requestId: "read-trailing-slash-1",
          repoRoot,
          ok: true,
          config: { worktree: { setup: "npm ci" } },
          revision: expect.objectContaining({
            mtimeMs: expect.any(Number),
            size: expect.any(Number),
          }),
        },
      },
    ]);
  });

  // POSIX-only: creates a directory symlink without Windows privileges.
  test.skipIf(isPlatform("win32"))(
    "read_project_config_request accepts a symlink to an active project root",
    async () => {
      const repoRoot = makeRoot();
      writeFileSync(
        join(repoRoot, "paseo.json"),
        JSON.stringify({ worktree: { setup: "npm ci" } }),
      );
      const linkRoot = join(makeRoot(), "link");
      symlinkSync(repoRoot, linkRoot, "dir");
      const messages: unknown[] = [];
      const session = createSessionForTest({
        messages,
        projectRegistry: { list: vi.fn().mockResolvedValue([createProjectRecord(repoRoot)]) },
      });

      await session.handleMessage({
        type: "read_project_config_request",
        requestId: "read-symlink-1",
        repoRoot: linkRoot,
      });

      expect(messages).toEqual([
        {
          type: "read_project_config_response",
          payload: {
            requestId: "read-symlink-1",
            repoRoot,
            ok: true,
            config: { worktree: { setup: "npm ci" } },
            revision: expect.objectContaining({
              mtimeMs: expect.any(Number),
              size: expect.any(Number),
            }),
          },
        },
      ]);
    },
  );

  test("read_project_config_request rejects archived and unknown roots with project_not_found", async () => {
    const archivedRoot = makeRoot();
    const unknownRoot = makeRoot();
    const messages: unknown[] = [];
    const session = createSessionForTest({
      messages,
      projectRegistry: {
        list: vi
          .fn()
          .mockResolvedValue([createProjectRecord(archivedRoot, "2026-01-02T00:00:00.000Z")]),
      },
    });

    await session.handleMessage({
      type: "read_project_config_request",
      requestId: "archived-1",
      repoRoot: archivedRoot,
    });
    await session.handleMessage({
      type: "read_project_config_request",
      requestId: "unknown-1",
      repoRoot: unknownRoot,
    });

    expect(messages).toEqual([
      {
        type: "read_project_config_response",
        payload: {
          requestId: "archived-1",
          repoRoot: archivedRoot,
          ok: false,
          error: { code: "project_not_found" },
        },
      },
      {
        type: "read_project_config_response",
        payload: {
          requestId: "unknown-1",
          repoRoot: unknownRoot,
          ok: false,
          error: { code: "project_not_found" },
        },
      },
    ]);
  });

  test("read_project_config_request emits raw lifecycle forms for a known project root", async () => {
    const repoRoot = makeRoot();
    writeFileSync(
      join(repoRoot, "paseo.json"),
      JSON.stringify({ worktree: { setup: "npm install", teardown: ["npm run clean"] } }),
    );
    const messages: unknown[] = [];
    const session = createSessionForTest({
      messages,
      projectRegistry: { list: vi.fn().mockResolvedValue([createProjectRecord(repoRoot)]) },
    });

    await session.handleMessage({
      type: "read_project_config_request",
      requestId: "read-1",
      repoRoot,
    });

    expect(messages).toEqual([
      {
        type: "read_project_config_response",
        payload: {
          requestId: "read-1",
          repoRoot,
          ok: true,
          config: { worktree: { setup: "npm install", teardown: ["npm run clean"] } },
          revision: expect.objectContaining({
            mtimeMs: expect.any(Number),
            size: expect.any(Number),
          }),
        },
      },
    ]);
  });

  test("write_project_config_request emits stale and write-failed inline domain failures", async () => {
    const staleRoot = makeRoot();
    writeFileSync(join(staleRoot, "paseo.json"), JSON.stringify({ worktree: { setup: "old" } }));
    const writeFailedRoot = join(makeRoot(), "not-a-directory");
    writeFileSync(writeFailedRoot, "file");
    const messages: unknown[] = [];
    const session = createSessionForTest({
      messages,
      projectRegistry: {
        list: vi
          .fn()
          .mockResolvedValue([
            createProjectRecord(staleRoot),
            createProjectRecord(writeFailedRoot),
          ]),
      },
    });

    await session.handleMessage({
      type: "write_project_config_request",
      requestId: "stale-1",
      repoRoot: staleRoot,
      config: { worktree: { setup: "new" } },
      expectedRevision: { mtimeMs: 1, size: 1 },
    });
    await session.handleMessage({
      type: "write_project_config_request",
      requestId: "write-failed-1",
      repoRoot: writeFailedRoot,
      config: { worktree: { setup: "new" } },
      expectedRevision: null,
    });

    expect(messages).toEqual([
      {
        type: "write_project_config_response",
        payload: {
          requestId: "stale-1",
          repoRoot: staleRoot,
          ok: false,
          error: {
            code: "stale_project_config",
            currentRevision: expect.objectContaining({
              mtimeMs: expect.any(Number),
              size: expect.any(Number),
            }),
          },
        },
      },
      {
        type: "write_project_config_response",
        payload: {
          requestId: "write-failed-1",
          repoRoot: writeFailedRoot,
          ok: false,
          error: { code: "write_failed" },
        },
      },
    ]);
  });
});

test("push token registration can be revoked by the connected client", async () => {
  const registered: string[] = [];
  const renewed: string[] = [];
  const revoked: string[] = [];
  const messages: unknown[] = [];
  const session = createSessionForTest({
    messages,
    pushNotifications: asPushNotifications({
      register: (token: string) => registered.push(token),
      renew: (token: string) => renewed.push(token),
      revoke: (token: string) => revoked.push(token),
    }),
  });

  await session.handleMessage({
    type: "register_push_token",
    token: "ExponentPushToken[test-device]",
  });
  await session.handleMessage({
    type: "push.unregister.request",
    token: "ExponentPushToken[test-device]",
    requestId: "revoke-1",
  });
  await session.handleMessage({
    type: "client_heartbeat",
    deviceType: "mobile",
    focusedAgentId: null,
    lastActivityAt: "2026-08-10T00:00:00.000Z",
    appVisible: false,
  });

  expect(registered).toEqual(["ExponentPushToken[test-device]"]);
  expect(renewed).toEqual([]);
  expect(revoked).toEqual(["ExponentPushToken[test-device]"]);
  expect(messages).toEqual([
    {
      type: "push.unregister.response",
      payload: { requestId: "revoke-1" },
    },
  ]);
});

test("push token registration forwards notification preferences", async () => {
  const registered: Array<{ token: string; preferences: unknown }> = [];
  const session = createSessionForTest({
    pushNotifications: asPushNotifications({
      register: (token: string, preferences?: unknown) => registered.push({ token, preferences }),
    }),
  });

  const preferences = {
    enabled: true,
    events: {
      agentPermission: true,
      agentError: true,
      agentFinished: true,
      terminalNeedsInput: true,
      terminalFinished: false,
    },
    plugins: {
      enabled: true,
      muted: ["review-bot"],
    },
  };

  await session.handleMessage({
    type: "register_push_token",
    token: "ExponentPushToken[prefs-device]",
    preferences,
  });

  expect(registered).toEqual([
    {
      token: "ExponentPushToken[prefs-device]",
      preferences,
    },
  ]);
});

test("push token revocation only acknowledges durable removal", async () => {
  const registered: string[] = [];
  const renewed: string[] = [];
  const messages: SessionOutboundMessage[] = [];
  const session = createSessionForTest({
    messages,
    pushNotifications: asPushNotifications({
      register: (token: string) => registered.push(token),
      renew: (token: string) => renewed.push(token),
      revoke: () => {
        throw new Error("disk full");
      },
    }),
  });

  await session.handleMessage({
    type: "register_push_token",
    token: "ExponentPushToken[test-device]",
  });
  await session.handleMessage({
    type: "push.unregister.request",
    token: "ExponentPushToken[test-device]",
    requestId: "revoke-failed",
  });
  await session.handleMessage({
    type: "client_heartbeat",
    deviceType: "mobile",
    focusedAgentId: null,
    lastActivityAt: "2026-08-10T00:00:00.000Z",
    appVisible: false,
  });

  expect(registered).toEqual(["ExponentPushToken[test-device]"]);
  expect(renewed).toEqual(["ExponentPushToken[test-device]"]);
  expect(messages.some((message) => message.type === "push.unregister.response")).toBe(false);
  expect(messages).toContainEqual({
    type: "rpc_error",
    payload: {
      requestId: "revoke-failed",
      requestType: "push.unregister.request",
      error: "Request failed: disk full",
      code: "handler_error",
    },
  });
});

test("refusing to unregister someone else's phone is an answer, not a failure", async () => {
  const messages: SessionOutboundMessage[] = [];
  const session = createSessionForTest({
    messages,
    pushNotifications: asPushNotifications({
      revoke: () => {
        throw new AccessError("permission_denied", "This device is registered to another account", {
          kind: "any_permission",
          permissions: ["access.manage"],
        });
      },
    }),
  });

  await session.handleMessage({
    type: "push.unregister.request",
    token: "ExponentPushToken[test-device]",
    requestId: "revoke-refused",
  });

  expect(messages).toEqual([
    {
      type: "rpc_error",
      payload: {
        requestId: "revoke-refused",
        requestType: "push.unregister.request",
        error: "This device is registered to another account",
        code: "permission_denied",
      },
    },
  ]);
});

describe("daemon status + pairing RPC", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeHome(): string {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "daemon-session-test-")));
    tempDirs.push(home);
    return home;
  }

  test("daemon.get_status.request reports identity, runtime config, and mapped providers", async () => {
    const messages: unknown[] = [];
    const session = createSessionForTest({
      messages,
      paseoHome: makeHome(),
      serverId: "srv-test",
      daemonVersion: "9.9.9",
      daemonRuntimeConfig: { listen: "127.0.0.1:6767", relay: null },
      agentManager: {
        listProviderAvailability: vi.fn().mockResolvedValue([
          { provider: "claude", available: true },
          { provider: "codex", available: false, error: "boom" },
        ]),
      },
    });

    await session.handleMessage({ type: "daemon.get_status.request", requestId: "status-1" });

    expect(messages).toEqual([
      {
        type: "daemon.get_status.response",
        payload: {
          requestId: "status-1",
          serverId: "srv-test",
          version: "9.9.9",
          pid: process.pid,
          nodePath: process.execPath,
          startedAt: null,
          listen: "127.0.0.1:6767",
          relay: null,
          providers: [
            { provider: "claude", available: true, error: null },
            { provider: "codex", available: false, error: "boom" },
          ],
          terminalCleanupUnconfirmed: [],
        },
      },
    ]);
  });

  test("daemon.get_status.request reports what a terminal cleanup could not confirm gone", async () => {
    const messages: unknown[] = [];
    const paseoHome = makeHome();
    const unresolved = {
      pid: 4242,
      role: "terminal program" as const,
      reason: "still alive" as const,
      detail: "survived SIGKILL",
    };
    await writeTerminalCleanupRecord(paseoHome, {
      recordId: "closing-record",
      pid: 4241,
      bootId: null,
      createdAt: new Date().toISOString(),
      identity: { startedAt: "Thu Jan  1 00:00:00 1970", commandLine: "worker" },
      protocolVersion: 1,
      paseoVersion: "0.0.0-test",
      socketPath: join(paseoHome, "closing.sock"),
      secret: "closing-secret",
      terminals: [{ id: "t1", pid: 4242, startedAt: "Thu Jan  1 00:00:00 1970" }],
      closing: { unresolved: [unresolved] },
    });
    const session = createSessionForTest({
      messages,
      paseoHome,
      serverId: "srv-test",
      daemonVersion: "9.9.9",
      daemonRuntimeConfig: { listen: "127.0.0.1:6767", relay: null },
      agentManager: { listProviderAvailability: vi.fn().mockResolvedValue([]) },
    });

    await session.handleMessage({ type: "daemon.get_status.request", requestId: "status-2" });

    expect(messages).toEqual([
      expect.objectContaining({
        type: "daemon.get_status.response",
        payload: expect.objectContaining({ terminalCleanupUnconfirmed: [unresolved] }),
      }),
    ]);
  });

  test("daemon.get_status.request fails when a terminal cleanup record cannot be read", async () => {
    const messages: unknown[] = [];
    const paseoHome = makeHome();
    mkdirSync(terminalWorkerDirectory(paseoHome), { recursive: true });
    const cleanupPath = terminalCleanupRecordPath(paseoHome, "closing-record");
    writeFileSync(cleanupPath, "{ not json");
    const session = createSessionForTest({
      messages,
      paseoHome,
      serverId: "srv-test",
      daemonVersion: "9.9.9",
      daemonRuntimeConfig: { listen: "127.0.0.1:6767", relay: null },
      agentManager: { listProviderAvailability: vi.fn().mockResolvedValue([]) },
    });

    await session.handleMessage({ type: "daemon.get_status.request", requestId: "status-3" });

    expect(messages).toContainEqual(
      expect.objectContaining({
        type: "rpc_error",
        payload: expect.objectContaining({
          requestId: "status-3",
          error: expect.stringContaining(cleanupPath),
        }),
      }),
    );
    expect(messages).not.toContainEqual(
      expect.objectContaining({ type: "daemon.get_status.response" }),
    );
  });

  test("daemon.get_status.request falls back to a null/empty status when provider listing fails", async () => {
    const messages: unknown[] = [];
    const session = createSessionForTest({
      messages,
      paseoHome: makeHome(),
      serverId: "srv-test",
      daemonVersion: "9.9.9",
      daemonRuntimeConfig: { listen: "127.0.0.1:6767", relay: null },
      agentManager: {
        listProviderAvailability: vi.fn().mockRejectedValue(new Error("provider listing failed")),
      },
    });

    await session.handleMessage({
      type: "daemon.get_status.request",
      requestId: "status-fallback-1",
    });

    expect(messages).toEqual([
      {
        type: "daemon.get_status.response",
        payload: {
          requestId: "status-fallback-1",
          serverId: "srv-test",
          version: "9.9.9",
          pid: process.pid,
          nodePath: process.execPath,
          startedAt: null,
          listen: null,
          relay: null,
          providers: [],
          terminalCleanupUnconfirmed: [],
        },
      },
    ]);
  });

  test("daemon.get_pairing_offer.request returns an empty offer when relay is disabled", async () => {
    const messages: unknown[] = [];
    const session = createSessionForTest({
      messages,
      paseoHome: makeHome(),
      daemonRuntimeConfig: {
        listen: "127.0.0.1:6767",
        relay: createFixedRelayControl({
          enabled: false,
          endpoint: "relay.paseo.sh:443",
          publicEndpoint: "relay.paseo.sh:443",
          useTls: true,
          publicUseTls: true,
          requireProtectedSecurity: true,
        }),
      },
    });

    await session.handleMessage({
      type: "daemon.get_pairing_offer.request",
      requestId: "pairing-1",
    });

    expect(messages).toEqual([
      {
        type: "daemon.get_pairing_offer.response",
        payload: {
          requestId: "pairing-1",
          url: "",
          qr: null,
          relayEnabled: false,
        },
      },
    ]);
  });
});

function createWorkspaceGitSnapshot(
  cwd: string,
  overrides?: {
    git?: Record<string, unknown>;
    forge?: Record<string, unknown>;
  },
) {
  return {
    cwd,
    git: {
      isGit: true,
      repoRoot: cwd,
      mainRepoRoot: null,
      currentBranch: "feature/service",
      remoteUrl: "https://github.com/getpaseo/paseo.git",
      isPaseoOwnedWorktree: false,
      isDirty: true,
      baseRef: "main",
      aheadBehind: { ahead: 2, behind: 1 },
      aheadOfOrigin: 2,
      behindOfOrigin: 1,
      hasRemote: true,
      diffStat: { additions: 3, deletions: 1 },
      ...overrides?.git,
    },
    forge: {
      featuresEnabled: false,
      pullRequest: null,
      error: null,
      ...overrides?.forge,
    },
  };
}

function createTerminalManagerStub(options?: { setTerminalTitle?: ReturnType<typeof vi.fn> }): {
  setTerminalTitle: ReturnType<typeof vi.fn>;
  subscribeTerminalsChanged: ReturnType<typeof vi.fn>;
  subscribeTerminalWorkspaceContributionChanged: ReturnType<typeof vi.fn>;
} {
  return {
    setTerminalTitle: options?.setTerminalTitle ?? vi.fn(),
    subscribeTerminalsChanged: vi.fn(() => () => {}),
    subscribeTerminalWorkspaceContributionChanged: vi.fn(() => () => {}),
  };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("session provider refresh cwd routing", () => {
  test("routes no-cwd provider snapshot refreshes through settings refresh", async () => {
    const {
      manager: providerSnapshotManager,
      refreshSettingsSnapshot,
      refreshSnapshotForCwd,
    } = createProviderSnapshotManagerStub();
    const session = createSessionForTest({ providerSnapshotManager });

    await session.handleMessage({
      type: "refresh_providers_snapshot_request",
      providers: ["codex"],
      requestId: "refresh-settings",
    });

    expect(refreshSettingsSnapshot).toHaveBeenCalledWith({
      providers: ["codex"],
    });
    expect(refreshSnapshotForCwd).not.toHaveBeenCalled();
  });

  test("routes cwd provider snapshot refreshes through workspace refresh", async () => {
    const {
      manager: providerSnapshotManager,
      refreshSnapshotForCwd,
      refreshSettingsSnapshot,
    } = createProviderSnapshotManagerStub();
    const session = createSessionForTest({ providerSnapshotManager });

    await session.handleMessage({
      type: "refresh_providers_snapshot_request",
      cwd: "/tmp/workspace-refresh",
      providers: ["codex"],
      requestId: "refresh-workspace",
    });

    expect(refreshSnapshotForCwd).toHaveBeenCalledWith({
      cwd: "/tmp/workspace-refresh",
      providers: ["codex"],
    });
    expect(refreshSettingsSnapshot).not.toHaveBeenCalled();
  });

  test("get_providers_snapshot_request forwards cwd to the provider authority", async () => {
    const messages: unknown[] = [];
    const workspaceCwd = resolvePath("/tmp/session-provider-snapshot");
    const { manager: providerSnapshotManager, getSnapshot } = createProviderSnapshotManagerStub();
    const session = createSessionForTest({ messages, providerSnapshotManager });

    await session.handleMessage({
      type: "get_providers_snapshot_request",
      cwd: workspaceCwd,
      requestId: "snapshot-workspace",
    });

    expect(getSnapshot).toHaveBeenCalledWith(workspaceCwd);
  });

  test("preserves legacy model and mode list requests without cwd as global", async () => {
    const messages: unknown[] = [];
    const {
      manager: providerSnapshotManager,
      getSnapshot,
      warmUpSnapshotForCwd,
    } = createProviderSnapshotManagerStub();
    getSnapshot.mockReturnValue(
      createProviderSnapshot([
        {
          provider: "codex",
          status: "loading",
          enabled: true,
        },
      ]),
    );
    const session = createSessionForTest({ messages, providerSnapshotManager });

    await session.handleMessage({
      type: "list_provider_models_request",
      provider: "codex",
      requestId: "models-home",
    });
    await session.handleMessage({
      type: "list_provider_modes_request",
      provider: "codex",
      requestId: "modes-home",
    });

    expect(getSnapshot).toHaveBeenCalledWith(undefined);
    expect(warmUpSnapshotForCwd).toHaveBeenCalledWith({
      cwd: undefined,
      providers: ["codex"],
    });
  });

  test("legacy model list request treats disabled snapshot entries as unavailable without warming", async () => {
    const messages: unknown[] = [];
    const { manager: providerSnapshotManager, warmUpSnapshotForCwd } =
      createProviderSnapshotManagerStub();
    providerSnapshotManager.getSnapshot = vi.fn(() =>
      createProviderSnapshot([
        {
          provider: "codex",
          status: "loading",
          enabled: false,
        },
      ]),
    );
    const session = createSessionForTest({ messages, providerSnapshotManager });

    await session.handleMessage({
      type: "list_provider_models_request",
      provider: "codex",
      requestId: "models-disabled",
    });

    expect(warmUpSnapshotForCwd).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "list_provider_models_response",
      payload: {
        provider: "codex",
        error: "Provider codex is disabled",
        fetchedAt: expect.any(String),
        requestId: "models-disabled",
      },
    });
  });

  test("legacy mode list request treats disabled snapshot entries as unavailable without warming", async () => {
    const messages: unknown[] = [];
    const { manager: providerSnapshotManager, warmUpSnapshotForCwd } =
      createProviderSnapshotManagerStub();
    providerSnapshotManager.getSnapshot = vi.fn(() =>
      createProviderSnapshot([
        {
          provider: "codex",
          status: "loading",
          enabled: false,
        },
      ]),
    );
    const session = createSessionForTest({ messages, providerSnapshotManager });

    await session.handleMessage({
      type: "list_provider_modes_request",
      provider: "codex",
      requestId: "modes-disabled",
    });

    expect(warmUpSnapshotForCwd).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "list_provider_modes_response",
      payload: {
        provider: "codex",
        error: "Provider codex is disabled",
        fetchedAt: expect.any(String),
        requestId: "modes-disabled",
      },
    });
  });

  test("list_provider_models_request awaits warmup and emits ready models", async () => {
    const messages: unknown[] = [];
    const warmupDeferred = deferred<void>();
    const {
      manager: providerSnapshotManager,
      getSnapshot,
      warmUpSnapshotForCwd,
    } = createProviderSnapshotManagerStub();
    getSnapshot.mockReturnValueOnce(
      createProviderSnapshot([
        {
          provider: "codex",
          status: "loading",
          enabled: true,
        },
      ]),
    );
    getSnapshot.mockReturnValue(
      createProviderSnapshot([
        {
          provider: "codex",
          status: "ready",
          enabled: true,
          models: [{ provider: "codex", id: "gpt-5.4", label: "GPT-5.4" }],
          modes: [],
          fetchedAt: "2026-05-28T00:00:00.000Z",
        },
      ]),
    );
    warmUpSnapshotForCwd.mockReturnValue(warmupDeferred.promise);
    const session = createSessionForTest({ messages, providerSnapshotManager });

    const responsePromise = session.handleMessage({
      type: "list_provider_models_request",
      provider: "codex",
      requestId: "models-loading-home",
    });

    expect(warmUpSnapshotForCwd).toHaveBeenCalledWith({
      cwd: undefined,
      providers: ["codex"],
    });
    warmupDeferred.resolve();
    await responsePromise;

    expect(messages).toContainEqual({
      type: "list_provider_models_response",
      payload: {
        provider: "codex",
        models: [
          {
            provider: "codex",
            id: "gpt-5.4",
            label: "GPT-5.4",
          },
        ],
        error: null,
        fetchedAt: "2026-05-28T00:00:00.000Z",
        requestId: "models-loading-home",
      },
    });
  });
});

describe("session checkout merge handling", () => {
  test("uses workspace git service snapshot for merge-to-base preflight", async () => {
    const messages: unknown[] = [];
    const github = { invalidate: vi.fn() };
    const checkoutDiffManager = { scheduleRefreshForCwd: vi.fn() };
    const workspaceGitService = {
      getGitSnapshot: vi.fn().mockResolvedValue(
        createWorkspaceGitSnapshot("/tmp/request-worktree", {
          git: {
            isGit: true,
            baseRef: "main",
            isDirty: false,
          },
        }),
      ),
      getSnapshot: vi.fn().mockResolvedValue({}),
    };
    const session = createSessionForTest({
      github,
      checkoutDiffManager,
      workspaceGitService,
      messages,
    });

    checkoutGitMocks.mergeToBase.mockResolvedValue("/tmp/base-worktree");

    await session.handleMessage({
      type: "checkout_merge_request",
      cwd: "/tmp/request-worktree",
      baseRef: "main",
      requestId: "request-1",
    });

    expect(workspaceGitService.getGitSnapshot).toHaveBeenCalledWith("/tmp/request-worktree");
    expect(checkoutGitMocks.getCheckoutStatus).not.toHaveBeenCalled();
    expect(checkoutGitMocks.mergeToBase).toHaveBeenCalledWith(
      "/tmp/request-worktree",
      {
        baseRef: "main",
        mode: "merge",
      },
      { paseoHome: "/tmp/paseo-home" },
    );
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/base-worktree", {
      force: true,
      includeForge: true,
      reason: "merge-to-base",
    });
    expect(workspaceGitService.getGitSnapshot).toHaveBeenCalledWith("/tmp/request-worktree", {
      force: true,
      reason: "merge-to-base",
    });
    expect(github.invalidate).toHaveBeenCalledTimes(1);
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/base-worktree" });
    expect(checkoutDiffManager.scheduleRefreshForCwd).toHaveBeenCalledWith("/tmp/request-worktree");
    expect(messages).toContainEqual({
      type: "checkout_merge_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-1",
      },
    });
  });

  test("uses snapshot dirty state for merge-from-base clean target preflight", async () => {
    const messages: unknown[] = [];
    const workspaceGitService = {
      getGitSnapshot: vi.fn().mockResolvedValue(
        createWorkspaceGitSnapshot("/tmp/request-worktree", {
          git: {
            isDirty: true,
          },
        }),
      ),
    };
    const session = createSessionForTest({ workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_merge_from_base_request",
      cwd: "/tmp/request-worktree",
      baseRef: "main",
      requireCleanTarget: true,
      requestId: "request-merge-from-base",
    });

    expect(workspaceGitService.getGitSnapshot).toHaveBeenCalledWith("/tmp/request-worktree");
    expect(messages).toContainEqual({
      type: "checkout_merge_from_base_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: false,
        error: {
          code: "UNKNOWN",
          message: "Working directory has uncommitted changes.",
        },
        requestId: "request-merge-from-base",
      },
    });
  });

  test("forces a workspace git snapshot refresh after merge-from-base succeeds", async () => {
    const messages: unknown[] = [];
    const github = { invalidate: vi.fn() };
    const workspaceGitService = {
      getGitSnapshot: vi.fn().mockResolvedValue(
        createWorkspaceGitSnapshot("/tmp/request-worktree", {
          git: {
            isDirty: false,
          },
        }),
      ),
      getSnapshot: vi.fn().mockResolvedValue({}),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });
    checkoutGitMocks.mergeFromBase.mockResolvedValue(undefined);

    await session.handleMessage({
      type: "checkout_merge_from_base_request",
      cwd: "/tmp/request-worktree",
      baseRef: "main",
      requireCleanTarget: true,
      requestId: "request-merge-from-base-success",
    });

    expect(checkoutGitMocks.mergeFromBase).toHaveBeenCalledWith(
      "/tmp/request-worktree",
      {
        baseRef: "main",
        requireCleanTarget: true,
      },
      { paseoHome: "/tmp/paseo-home", worktreesRoot: undefined },
    );
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "merge-from-base",
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/request-worktree" });
    expect(messages).toContainEqual({
      type: "checkout_merge_from_base_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-merge-from-base-success",
      },
    });
  });
});

describe("session checkout commit handling", () => {
  const tempDirs: string[] = [];
  const PRE_CHANGE_COMMIT_PROMPT = `Write a concise git commit message for the changes below.

Concise, imperative mood, no trailing period.

Return JSON only with a single field 'message'.

Files changed:
M\tfile.txt\t(+1 -0)

diff --git a/file.txt b/file.txt
+hello
`;

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeRoot(): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "commit-metadata-session-test-")));
    tempDirs.push(root);
    return root;
  }

  function writeConfig(repoRoot: string, config: unknown): void {
    writeFileSync(join(repoRoot, "paseo.json"), `${JSON.stringify(config)}\n`);
  }

  async function generateCommitPromptWithConfig(config: unknown): Promise<string> {
    const repoRoot = makeRoot();
    if (typeof config === "string") {
      writeFileSync(join(repoRoot, "paseo.json"), config);
    } else if (config !== undefined) {
      writeConfig(repoRoot, config);
    }

    const workspaceGitService = {
      getCheckoutDiff: vi.fn().mockResolvedValue({
        diff: "diff --git a/file.txt b/file.txt\n+hello\n",
        structured: [
          {
            path: "file.txt",
            additions: 1,
            deletions: 0,
            isNew: false,
            isDeleted: false,
            hunks: [],
            status: "ok",
          },
        ],
      }),
      getSnapshot: vi.fn().mockResolvedValue({}),
      resolveRepoRoot: vi.fn().mockResolvedValue(repoRoot),
    };
    agentResponseMocks.generateStructuredAgentResponseWithFallback.mockResolvedValue({
      message: "Update file",
    });
    checkoutGitMocks.commitChanges.mockResolvedValue({});
    const session = createSessionForTest({ workspaceGitService });

    await session.handleMessage({
      type: "checkout_commit_request",
      cwd: join(repoRoot, "nested"),
      message: "",
      addAll: true,
      requestId: "request-generated-commit",
    });

    return String(
      agentResponseMocks.generateStructuredAgentResponseWithFallback.mock.calls[0]?.[0].prompt,
    );
  }

  test("forces a workspace git snapshot refresh after committing", async () => {
    const messages: unknown[] = [];
    const checkoutDiffManager = { scheduleRefreshForCwd: vi.fn() };
    const workspaceGitService = {
      getGitSnapshot: vi.fn().mockResolvedValue({}),
      getSnapshot: vi.fn().mockResolvedValue({}),
    };
    const session = createSessionForTest({ checkoutDiffManager, workspaceGitService, messages });

    checkoutGitMocks.commitChanges.mockResolvedValue({});

    await session.handleMessage({
      type: "checkout_commit_request",
      cwd: "/tmp/request-worktree",
      message: "Ship it",
      addAll: true,
      requestId: "request-commit",
    });

    expect(checkoutGitMocks.commitChanges).toHaveBeenCalledWith(
      "/tmp/request-worktree",
      { message: "Ship it", addAll: true },
      undefined,
    );
    expect(workspaceGitService.getGitSnapshot).toHaveBeenCalledTimes(1);
    expect(workspaceGitService.getGitSnapshot).toHaveBeenCalledWith("/tmp/request-worktree", {
      force: true,
      reason: "commit-changes",
    });
    expect(workspaceGitService.getSnapshot).not.toHaveBeenCalled();
    expect(checkoutDiffManager.scheduleRefreshForCwd).toHaveBeenCalledWith("/tmp/request-worktree");
    expect(messages).toContainEqual({
      type: "checkout_commit_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-commit",
      },
    });
  });

  test("generates commit messages from checkout diffs read through the workspace git service", async () => {
    const messages: unknown[] = [];
    const workspaceGitService = {
      getCheckoutDiff: vi.fn().mockResolvedValue({
        diff: "diff --git a/file.txt b/file.txt\n+hello\n",
        structured: [
          {
            path: "file.txt",
            additions: 1,
            deletions: 0,
            isNew: false,
            isDeleted: false,
            hunks: [],
            status: "ok",
          },
        ],
      }),
      getSnapshot: vi.fn().mockResolvedValue({}),
    };
    agentResponseMocks.generateStructuredAgentResponseWithFallback.mockResolvedValue({
      message: "Update file",
    });
    checkoutGitMocks.commitChanges.mockResolvedValue({});
    const session = createSessionForTest({ workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_commit_request",
      cwd: "/tmp/request-worktree",
      message: "",
      addAll: true,
      requestId: "request-generated-commit",
    });

    expect(workspaceGitService.getCheckoutDiff).toHaveBeenCalledTimes(1);
    expect(workspaceGitService.getCheckoutDiff).toHaveBeenCalledWith("/tmp/request-worktree", {
      mode: "uncommitted",
      includeStructured: true,
    });
    expect(agentResponseMocks.generateStructuredAgentResponseWithFallback).toHaveBeenCalledWith(
      expect.objectContaining({
        persistSession: false,
        agentConfigOverrides: expect.objectContaining({
          title: "Commit generator",
          internal: true,
        }),
      }),
    );
    expect(checkoutGitMocks.commitChanges).toHaveBeenCalledWith(
      "/tmp/request-worktree",
      { message: "Update file", addAll: true },
      undefined,
    );
    expect(messages).toContainEqual({
      type: "checkout_commit_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-generated-commit",
      },
    });
  });

  test.each([
    ["paseo.json missing", undefined],
    ["paseo.json exists but invalid JSON", "{ nope"],
    ["paseo.json valid but missing metadataGeneration", {}],
    ["metadataGeneration is schema-invalid", { metadataGeneration: "not an object" }],
    [
      "metadataGeneration exists but missing commitMessage",
      { metadataGeneration: { pullRequest: { instructions: "Write a punchy PR." } } },
    ],
    [
      "commitMessage exists but instructions is undefined",
      { metadataGeneration: { commitMessage: {} } },
    ],
    [
      "commitMessage exists but instructions is empty",
      { metadataGeneration: { commitMessage: { instructions: "" } } },
    ],
    [
      "commitMessage exists but instructions is whitespace-only",
      { metadataGeneration: { commitMessage: { instructions: "   \n\t " } } },
    ],
  ])("renders the default commit style when no override applies (%s)", async (_name, config) => {
    const prompt = await generateCommitPromptWithConfig(config);

    expect(prompt).toBe(PRE_CHANGE_COMMIT_PROMPT);
  });

  test("commit instructions replace the default commit style", async () => {
    const prompt = await generateCommitPromptWithConfig({
      metadataGeneration: {
        commitMessage: {
          instructions: "Use conventional commits.\nAccept XML-ish <scope> text.",
        },
      },
    });

    expect(prompt).toContain("Use conventional commits.\nAccept XML-ish <scope> text.");
    expect(prompt).not.toContain("Concise, imperative mood, no trailing period.");

    const contractIndex = prompt.indexOf("Write a concise git commit message");
    const styleIndex = prompt.indexOf("Use conventional commits.");
    const jsonContractIndex = prompt.indexOf("Return JSON only");
    const fileListIndex = prompt.indexOf("Files changed:");
    const patchIndex = prompt.indexOf("diff --git");

    expect(contractIndex).toBeGreaterThanOrEqual(0);
    expect(contractIndex).toBeLessThan(styleIndex);
    expect(styleIndex).toBeLessThan(jsonContractIndex);
    expect(jsonContractIndex).toBeLessThan(fileListIndex);
    expect(fileListIndex).toBeLessThan(patchIndex);
  });

  test("keeps the commit fallback when structured generation fails", async () => {
    const messages: unknown[] = [];
    const workspaceGitService = {
      getCheckoutDiff: vi.fn().mockResolvedValue({
        diff: "diff --git a/file.txt b/file.txt\n+hello\n",
        structured: [],
      }),
      getSnapshot: vi.fn().mockResolvedValue({}),
      resolveRepoRoot: vi.fn().mockResolvedValue(makeRoot()),
    };
    agentResponseMocks.generateStructuredAgentResponseWithFallback.mockRejectedValue(
      new StructuredAgentFallbackError([]),
    );
    checkoutGitMocks.commitChanges.mockResolvedValue({});
    const session = createSessionForTest({ workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_commit_request",
      cwd: "/tmp/request-worktree",
      message: "",
      addAll: true,
      requestId: "request-generated-commit-fallback",
    });

    expect(checkoutGitMocks.commitChanges).toHaveBeenCalledWith(
      "/tmp/request-worktree",
      { message: "Update files", addAll: true },
      undefined,
    );
    expect(messages).toContainEqual({
      type: "checkout_commit_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-generated-commit-fallback",
      },
    });
  });

  test("does not force a workspace git snapshot refresh when commit fails", async () => {
    const messages: unknown[] = [];
    const workspaceGitService = { getSnapshot: vi.fn().mockResolvedValue({}) };
    const session = createSessionForTest({ workspaceGitService, messages });
    checkoutGitMocks.commitChanges.mockRejectedValue(new Error("nothing to commit"));

    await session.handleMessage({
      type: "checkout_commit_request",
      cwd: "/tmp/request-worktree",
      message: "Ship it",
      addAll: true,
      requestId: "request-commit-failure",
    });

    expect(workspaceGitService.getSnapshot).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "checkout_commit_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: false,
        error: {
          code: "UNKNOWN",
          message: "nothing to commit",
        },
        requestId: "request-commit-failure",
      },
    });
  });
});

describe("session checkout pull request creation", () => {
  const tempDirs: string[] = [];
  const PRE_CHANGE_PULL_REQUEST_PROMPT = `Write a pull request title and body for the changes below.

Clear, descriptive title; body explaining what changed and why.

Return JSON only with fields 'title' and 'body'.

Files changed:
M\tfile.txt\t(+1 -0)

diff --git a/file.txt b/file.txt
+hello
`;

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeRoot(): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pr-metadata-session-test-")));
    tempDirs.push(root);
    return root;
  }

  function writeConfig(repoRoot: string, config: unknown): void {
    writeFileSync(join(repoRoot, "paseo.json"), `${JSON.stringify(config)}\n`);
  }

  async function generatePullRequestCallWithConfig(config: unknown): Promise<unknown> {
    const repoRoot = makeRoot();
    if (typeof config === "string") {
      writeFileSync(join(repoRoot, "paseo.json"), config);
    } else if (config !== undefined) {
      writeConfig(repoRoot, config);
    }

    const workspaceGitService = {
      getCheckoutDiff: vi.fn().mockResolvedValue({
        diff: "diff --git a/file.txt b/file.txt\n+hello\n",
        structured: [
          {
            path: "file.txt",
            additions: 1,
            deletions: 0,
            isNew: false,
            isDeleted: false,
            hunks: [],
            status: "ok",
          },
        ],
      }),
      resolveRepoRoot: vi.fn().mockResolvedValue(repoRoot),
    };
    agentResponseMocks.generateStructuredAgentResponseWithFallback.mockResolvedValue({
      title: "Update file",
      body: "Updates file.",
    });
    checkoutGitMocks.createPullRequest.mockResolvedValue({
      url: "https://github.com/getpaseo/paseo/pull/1",
      number: 1,
    });
    const session = createSessionForTest({ workspaceGitService });

    await session.handleMessage({
      type: "checkout_pr_create_request",
      cwd: join(repoRoot, "nested"),
      baseRef: "main",
      title: "",
      body: "",
      requestId: "request-generated-pr",
    });

    return agentResponseMocks.generateStructuredAgentResponseWithFallback.mock.calls[0]?.[0];
  }

  async function generatePullRequestPromptWithConfig(config: unknown): Promise<string> {
    const call = await generatePullRequestCallWithConfig(config);
    return String((call as { prompt?: unknown } | undefined)?.prompt);
  }

  test("generates PR text from checkout diffs read through the workspace git service", async () => {
    const messages: unknown[] = [];
    const workspaceGitService = {
      getCheckoutDiff: vi.fn().mockResolvedValue({
        diff: "diff --git a/file.txt b/file.txt\n+hello\n",
        structured: [
          {
            path: "file.txt",
            additions: 1,
            deletions: 0,
            isNew: false,
            isDeleted: false,
            hunks: [],
            status: "ok",
          },
        ],
      }),
    };
    agentResponseMocks.generateStructuredAgentResponseWithFallback.mockResolvedValue({
      title: "Update file",
      body: "Updates file.",
    });
    checkoutGitMocks.createPullRequest.mockResolvedValue({
      url: "https://github.com/getpaseo/paseo/pull/1",
      number: 1,
    });
    const session = createSessionForTest({ workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_pr_create_request",
      cwd: "/tmp/request-worktree",
      baseRef: "main",
      title: "",
      body: "",
      requestId: "request-generated-pr",
    });

    expect(workspaceGitService.getCheckoutDiff).toHaveBeenCalledTimes(1);
    expect(workspaceGitService.getCheckoutDiff).toHaveBeenCalledWith("/tmp/request-worktree", {
      mode: "base",
      baseRef: "main",
      includeStructured: true,
    });
    expect(agentResponseMocks.generateStructuredAgentResponseWithFallback).toHaveBeenCalledWith(
      expect.objectContaining({
        persistSession: false,
        agentConfigOverrides: expect.objectContaining({
          title: "PR generator",
          internal: true,
        }),
      }),
    );
    expect(checkoutGitMocks.createPullRequest).toHaveBeenCalledWith(
      "/tmp/request-worktree",
      {
        title: "Update file",
        body: "Updates file.",
        base: "main",
      },
      expect.anything(),
      { paseoHome: "/tmp/paseo-home", worktreesRoot: undefined },
    );
    expect(messages).toContainEqual({
      type: "checkout_pr_create_response",
      payload: {
        cwd: "/tmp/request-worktree",
        url: "https://github.com/getpaseo/paseo/pull/1",
        number: 1,
        error: null,
        requestId: "request-generated-pr",
      },
    });
  });

  test.each([
    ["paseo.json missing", undefined],
    ["paseo.json exists but invalid JSON", "{ nope"],
    ["paseo.json valid but missing metadataGeneration", {}],
    ["metadataGeneration is schema-invalid", { metadataGeneration: "not an object" }],
    [
      "metadataGeneration exists but missing pullRequest",
      { metadataGeneration: { commitMessage: { instructions: "Use conventional commits." } } },
    ],
    [
      "pullRequest exists but instructions is undefined",
      { metadataGeneration: { pullRequest: {} } },
    ],
    [
      "pullRequest exists but instructions is empty",
      { metadataGeneration: { pullRequest: { instructions: "" } } },
    ],
    [
      "pullRequest exists but instructions is whitespace-only",
      { metadataGeneration: { pullRequest: { instructions: "   \n\t " } } },
    ],
  ])("renders the default PR style when no override applies (%s)", async (_name, config) => {
    const prompt = await generatePullRequestPromptWithConfig(config);

    expect(prompt).toBe(PRE_CHANGE_PULL_REQUEST_PROMPT);
  });

  test("PR instructions replace the default PR style", async () => {
    const prompt = await generatePullRequestPromptWithConfig({
      metadataGeneration: {
        pullRequest: {
          instructions: "Use a terse title.\nKeep literal <ticket> text.",
        },
      },
    });

    expect(prompt).toContain("Use a terse title.\nKeep literal <ticket> text.");
    expect(prompt).not.toContain("Clear, descriptive title; body explaining what changed and why.");

    const contractIndex = prompt.indexOf("Write a pull request title and body");
    const styleIndex = prompt.indexOf("Use a terse title.");
    const jsonContractIndex = prompt.indexOf("Return JSON only");
    const fileListIndex = prompt.indexOf("Files changed:");
    const patchIndex = prompt.indexOf("diff --git");

    expect(contractIndex).toBeGreaterThanOrEqual(0);
    expect(contractIndex).toBeLessThan(styleIndex);
    expect(styleIndex).toBeLessThan(jsonContractIndex);
    expect(jsonContractIndex).toBeLessThan(fileListIndex);
    expect(fileListIndex).toBeLessThan(patchIndex);
  });

  test("keeps PR generation as one structured call with title and body schema", async () => {
    const call = await generatePullRequestCallWithConfig({
      metadataGeneration: {
        pullRequest: {
          instructions: "Use release-note style.",
        },
      },
    });
    const schema = (call as { schema?: { safeParse?: (value: unknown) => { success: boolean } } })
      .schema;

    expect(agentResponseMocks.generateStructuredAgentResponseWithFallback).toHaveBeenCalledTimes(1);
    expect(call).toMatchObject({
      schemaName: "PullRequest",
      persistSession: false,
      agentConfigOverrides: {
        title: "PR generator",
        internal: true,
      },
    });
    expect(schema?.safeParse?.({ title: "Update file", body: "Updates file." }).success).toBe(true);
    expect(schema?.safeParse?.({ title: "Update file" }).success).toBe(false);
  });

  test("keeps the PR fallback when structured generation fails", async () => {
    const messages: unknown[] = [];
    const workspaceGitService = {
      getCheckoutDiff: vi.fn().mockResolvedValue({
        diff: "diff --git a/file.txt b/file.txt\n+hello\n",
        structured: [],
      }),
      resolveRepoRoot: vi.fn().mockResolvedValue(makeRoot()),
    };
    agentResponseMocks.generateStructuredAgentResponseWithFallback.mockRejectedValue(
      new StructuredAgentFallbackError([]),
    );
    checkoutGitMocks.createPullRequest.mockResolvedValue({
      url: "https://github.com/getpaseo/paseo/pull/9",
      number: 9,
    });
    const session = createSessionForTest({ workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_pr_create_request",
      cwd: "/tmp/request-worktree",
      baseRef: "main",
      title: "",
      body: "",
      requestId: "request-generated-pr-fallback",
    });

    expect(checkoutGitMocks.createPullRequest).toHaveBeenCalledWith(
      "/tmp/request-worktree",
      {
        title: "Update changes",
        body: "Automated PR generated by Paseo.",
        base: "main",
      },
      expect.anything(),
      { paseoHome: "/tmp/paseo-home", worktreesRoot: undefined },
    );
    expect(messages).toContainEqual({
      type: "checkout_pr_create_response",
      payload: {
        cwd: "/tmp/request-worktree",
        url: "https://github.com/getpaseo/paseo/pull/9",
        number: 9,
        error: null,
        requestId: "request-generated-pr-fallback",
      },
    });
  });

  test("forces workspace git and GitHub refresh after creating a pull request", async () => {
    const messages: unknown[] = [];
    const github = { invalidate: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({}),
    };
    checkoutGitMocks.createPullRequest.mockResolvedValue({
      url: "https://github.com/getpaseo/paseo/pull/2",
      number: 2,
    });
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_pr_create_request",
      cwd: "/tmp/request-worktree",
      baseRef: "main",
      title: "Update file",
      body: "Updates file.",
      requestId: "request-pr-create",
    });

    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "create-pr",
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/request-worktree" });
    expect(messages).toContainEqual({
      type: "checkout_pr_create_response",
      payload: {
        cwd: "/tmp/request-worktree",
        url: "https://github.com/getpaseo/paseo/pull/2",
        number: 2,
        error: null,
        requestId: "request-pr-create",
      },
    });
  });
});

describe("session checkout pull request merge", () => {
  test("merges the current pull request and refreshes GitHub state", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      mergePullRequest: vi.fn().mockResolvedValue({ success: true }),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({
        forge: {
          pullRequest: {
            number: 42,
            forgeSpecific: {
              forge: "github",
              mergeStateStatus: "CLEAN",
              autoMergeRequest: null,
              viewerCanEnableAutoMerge: false,
              viewerCanDisableAutoMerge: false,
              viewerCanMergeAsAdmin: false,
              viewerCanUpdateBranch: false,
              repository: {
                autoMergeAllowed: true,
                mergeCommitAllowed: true,
                squashMergeAllowed: true,
                rebaseMergeAllowed: true,
                viewerDefaultMergeMethod: "SQUASH",
              },
              isMergeQueueEnabled: false,
              isInMergeQueue: false,
            },
          },
        },
      }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_pr_merge_request",
      cwd: "/tmp/request-worktree",
      mergeMethod: "squash",
      requestId: "request-pr-merge",
    });

    expect(github.mergePullRequest).toHaveBeenCalledWith({
      cwd: "/tmp/request-worktree",
      prNumber: 42,
      mergeMethod: "squash",
      status: {
        number: 42,
        forgeSpecific: {
          forge: "github",
          mergeStateStatus: "CLEAN",
          autoMergeRequest: null,
          viewerCanEnableAutoMerge: false,
          viewerCanDisableAutoMerge: false,
          viewerCanMergeAsAdmin: false,
          viewerCanUpdateBranch: false,
          repository: {
            autoMergeAllowed: true,
            mergeCommitAllowed: true,
            squashMergeAllowed: true,
            rebaseMergeAllowed: true,
            viewerDefaultMergeMethod: "SQUASH",
          },
          isMergeQueueEnabled: false,
          isInMergeQueue: false,
        },
      },
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenNthCalledWith(1, "/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "merge-pr-validation",
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenNthCalledWith(2, "/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "merge-pr",
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/request-worktree" });
    expect(messages).toContainEqual({
      type: "checkout_pr_merge_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-pr-merge",
      },
    });
  });

  test("rejects direct merge when fresh GitHub facts block a warm clean snapshot", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      mergePullRequest: vi.fn(
        async (input: { status?: { forgeSpecific?: { mergeStateStatus?: string | null } } }) => {
          if (input.status?.forgeSpecific?.mergeStateStatus === "BLOCKED") {
            throw new Error("GitHub does not report this pull request as ready for direct merge");
          }
          return { success: true };
        },
      ),
    };
    const createSnapshot = (mergeStateStatus: "CLEAN" | "BLOCKED") => ({
      forge: {
        pullRequest: {
          number: 42,
          forgeSpecific: {
            forge: "github",
            mergeStateStatus,
            autoMergeRequest: null,
            viewerCanEnableAutoMerge: false,
            viewerCanDisableAutoMerge: false,
            viewerCanMergeAsAdmin: false,
            viewerCanUpdateBranch: false,
            repository: {
              autoMergeAllowed: true,
              mergeCommitAllowed: true,
              squashMergeAllowed: true,
              rebaseMergeAllowed: true,
              viewerDefaultMergeMethod: "SQUASH",
            },
            isMergeQueueEnabled: false,
            isInMergeQueue: false,
          },
        },
      },
    });
    const workspaceGitService = {
      getSnapshot: vi.fn(async (_cwd: string, options?: { force?: boolean }) =>
        createSnapshot(options?.force ? "BLOCKED" : "CLEAN"),
      ),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_pr_merge_request",
      cwd: "/tmp/request-worktree",
      mergeMethod: "squash",
      requestId: "request-pr-merge-fresh-blocked",
    });

    expect(workspaceGitService.getSnapshot).toHaveBeenCalledTimes(1);
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "merge-pr-validation",
    });
    expect(github.mergePullRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        status: expect.objectContaining({
          forgeSpecific: expect.objectContaining({ mergeStateStatus: "BLOCKED" }),
        }),
      }),
    );
    expect(github.invalidate).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "checkout_pr_merge_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: false,
        error: {
          code: "UNKNOWN",
          message: "GitHub does not report this pull request as ready for direct merge",
        },
        requestId: "request-pr-merge-fresh-blocked",
      },
    });
  });

  test("delegates direct merge when the current change request lacks GitHub-only merge facts", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      mergePullRequest: vi.fn().mockResolvedValue({ success: true }),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({
        forge: {
          pullRequest: {
            number: 42,
            mergeable: "MERGEABLE",
          },
        },
      }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_pr_merge_request",
      cwd: "/tmp/request-worktree",
      mergeMethod: "squash",
      requestId: "request-pr-merge-missing-github-facts",
    });

    expect(github.mergePullRequest).toHaveBeenCalledWith({
      cwd: "/tmp/request-worktree",
      prNumber: 42,
      mergeMethod: "squash",
      status: {
        number: 42,
        mergeable: "MERGEABLE",
      },
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/request-worktree" });
    expect(workspaceGitService.getSnapshot).toHaveBeenNthCalledWith(1, "/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "merge-pr-validation",
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenNthCalledWith(2, "/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "merge-pr",
    });
    expect(messages).toContainEqual({
      type: "checkout_pr_merge_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-pr-merge-missing-github-facts",
      },
    });
  });

  test("surfaces merge errors verbatim", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      mergePullRequest: vi.fn().mockRejectedValue(new Error("base branch has conflicts")),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({
        forge: {
          pullRequest: {
            number: 42,
            forgeSpecific: {
              forge: "github",
              mergeStateStatus: "CLEAN",
              autoMergeRequest: null,
              viewerCanEnableAutoMerge: false,
              viewerCanDisableAutoMerge: false,
              viewerCanMergeAsAdmin: false,
              viewerCanUpdateBranch: false,
              repository: {
                autoMergeAllowed: true,
                mergeCommitAllowed: true,
                squashMergeAllowed: true,
                rebaseMergeAllowed: true,
                viewerDefaultMergeMethod: "SQUASH",
              },
              isMergeQueueEnabled: false,
              isInMergeQueue: false,
            },
          },
        },
      }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_pr_merge_request",
      cwd: "/tmp/request-worktree",
      mergeMethod: "merge",
      requestId: "request-pr-merge-failure",
    });

    expect(messages).toContainEqual({
      type: "checkout_pr_merge_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: false,
        error: {
          code: "UNKNOWN",
          message: "base branch has conflicts",
        },
        requestId: "request-pr-merge-failure",
      },
    });
  });
});

describe("session checkout pull request auto-merge", () => {
  const autoMergeGithubFacts = (
    overrides: Partial<GitHubPullRequestStatusFacts> = {},
  ): GitHubPullRequestStatusFacts & { forge: "github" } => ({
    forge: "github",
    mergeStateStatus: "BLOCKED",
    autoMergeRequest: null,
    viewerCanEnableAutoMerge: true,
    viewerCanDisableAutoMerge: false,
    viewerCanMergeAsAdmin: false,
    viewerCanUpdateBranch: false,
    repository: {
      autoMergeAllowed: true,
      mergeCommitAllowed: true,
      squashMergeAllowed: true,
      rebaseMergeAllowed: true,
      viewerDefaultMergeMethod: "SQUASH",
    },
    isMergeQueueEnabled: false,
    isInMergeQueue: false,
    ...overrides,
  });

  test("enables auto-merge for the current pull request and refreshes GitHub state", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      enablePullRequestAutoMerge: vi.fn(async (input) => {
        assertPullRequestAutoMergeEnableReady(input);
        return { success: true };
      }),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({
        forge: {
          pullRequest: {
            number: 42,
            mergeable: "MERGEABLE",
            forgeSpecific: autoMergeGithubFacts(),
          },
        },
      }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout.forge.set_auto_merge.request",
      cwd: "/tmp/request-worktree",
      enabled: true,
      mergeMethod: "squash",
      requestId: "request-pr-auto-merge-enable",
    });

    expect(github.enablePullRequestAutoMerge).toHaveBeenCalledWith({
      cwd: "/tmp/request-worktree",
      prNumber: 42,
      mergeMethod: "squash",
      status: {
        number: 42,
        mergeable: "MERGEABLE",
        forgeSpecific: autoMergeGithubFacts(),
      },
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenNthCalledWith(1, "/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "auto-merge-validation",
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenNthCalledWith(2, "/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "enable-pr-auto-merge",
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/request-worktree" });
    expect(messages).toContainEqual({
      type: "checkout.forge.set_auto_merge.response",
      payload: {
        cwd: "/tmp/request-worktree",
        enabled: true,
        success: true,
        error: null,
        requestId: "request-pr-auto-merge-enable",
      },
    });
  });

  test("disables auto-merge for the current pull request and refreshes GitHub state", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      disablePullRequestAutoMerge: vi.fn(async (input) => {
        assertPullRequestAutoMergeDisableReady(input);
        return { success: true };
      }),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({
        forge: {
          pullRequest: {
            number: 42,
            forgeSpecific: autoMergeGithubFacts({
              autoMergeRequest: {
                enabledAt: "2026-05-13T17:00:00Z",
                mergeMethod: "SQUASH",
                enabledBy: "moboudra",
              },
              viewerCanEnableAutoMerge: false,
              viewerCanDisableAutoMerge: true,
            }),
          },
        },
      }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout.forge.set_auto_merge.request",
      cwd: "/tmp/request-worktree",
      enabled: false,
      requestId: "request-pr-auto-merge-disable",
    });

    expect(github.disablePullRequestAutoMerge).toHaveBeenCalledWith({
      cwd: "/tmp/request-worktree",
      prNumber: 42,
      status: {
        number: 42,
        forgeSpecific: autoMergeGithubFacts({
          autoMergeRequest: {
            enabledAt: "2026-05-13T17:00:00Z",
            mergeMethod: "SQUASH",
            enabledBy: "moboudra",
          },
          viewerCanEnableAutoMerge: false,
          viewerCanDisableAutoMerge: true,
        }),
      },
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenNthCalledWith(1, "/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "auto-merge-validation",
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenNthCalledWith(2, "/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "disable-pr-auto-merge",
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/request-worktree" });
    expect(messages).toContainEqual({
      type: "checkout.forge.set_auto_merge.response",
      payload: {
        cwd: "/tmp/request-worktree",
        enabled: false,
        success: true,
        error: null,
        requestId: "request-pr-auto-merge-disable",
      },
    });
  });

  test("surfaces auto-merge errors verbatim", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      enablePullRequestAutoMerge: vi.fn().mockRejectedValue(new Error("auto-merge is disabled")),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({
        forge: {
          pullRequest: {
            number: 42,
            forgeSpecific: autoMergeGithubFacts(),
          },
        },
      }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout.forge.set_auto_merge.request",
      cwd: "/tmp/request-worktree",
      enabled: true,
      mergeMethod: "merge",
      requestId: "request-pr-auto-merge-failure",
    });

    expect(messages).toContainEqual({
      type: "checkout.forge.set_auto_merge.response",
      payload: {
        cwd: "/tmp/request-worktree",
        enabled: true,
        success: false,
        error: {
          code: "UNKNOWN",
          message: "auto-merge is disabled",
        },
        requestId: "request-pr-auto-merge-failure",
      },
    });
  });

  test("rejects auto-merge enable when the requested method is disabled", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      enablePullRequestAutoMerge: vi.fn(async (input) => {
        assertPullRequestAutoMergeEnableReady(input);
        return { success: true };
      }),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({
        forge: {
          pullRequest: {
            number: 42,
            forgeSpecific: autoMergeGithubFacts({
              repository: {
                autoMergeAllowed: true,
                mergeCommitAllowed: true,
                squashMergeAllowed: false,
                rebaseMergeAllowed: true,
                viewerDefaultMergeMethod: "MERGE",
              },
            }),
          },
        },
      }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout.forge.set_auto_merge.request",
      cwd: "/tmp/request-worktree",
      enabled: true,
      mergeMethod: "squash",
      requestId: "request-pr-auto-merge-method-disabled",
    });

    // The adapter owns the readiness precondition and rejects before any side
    // effect, so it is invoked but the mutation never completes (no invalidate).
    expect(github.enablePullRequestAutoMerge).toHaveBeenCalled();
    expect(github.invalidate).not.toHaveBeenCalled();
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "auto-merge-validation",
    });
    expect(messages).toContainEqual({
      type: "checkout.forge.set_auto_merge.response",
      payload: {
        cwd: "/tmp/request-worktree",
        enabled: true,
        success: false,
        error: {
          code: "UNKNOWN",
          message: "Auto-merge is not available because squash is disabled",
        },
        requestId: "request-pr-auto-merge-method-disabled",
      },
    });
  });

  test("rejects auto-merge disable when the viewer cannot disable it", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      disablePullRequestAutoMerge: vi.fn(async (input) => {
        assertPullRequestAutoMergeDisableReady(input);
        return { success: true };
      }),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({
        forge: {
          pullRequest: {
            number: 42,
            forgeSpecific: autoMergeGithubFacts({
              autoMergeRequest: {
                enabledAt: "2026-05-13T17:00:00Z",
                mergeMethod: "SQUASH",
                enabledBy: "someone-else",
              },
              viewerCanEnableAutoMerge: false,
              viewerCanDisableAutoMerge: false,
            }),
          },
        },
      }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout.forge.set_auto_merge.request",
      cwd: "/tmp/request-worktree",
      enabled: false,
      requestId: "request-pr-auto-merge-disable-forbidden",
    });

    // The adapter owns the readiness precondition and rejects before any side
    // effect, so it is invoked but the mutation never completes (no invalidate).
    expect(github.disablePullRequestAutoMerge).toHaveBeenCalled();
    expect(github.invalidate).not.toHaveBeenCalled();
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "auto-merge-validation",
    });
    expect(messages).toContainEqual({
      type: "checkout.forge.set_auto_merge.response",
      payload: {
        cwd: "/tmp/request-worktree",
        enabled: false,
        success: false,
        error: {
          code: "UNKNOWN",
          message: "GitHub does not allow this viewer to disable auto-merge",
        },
        requestId: "request-pr-auto-merge-disable-forbidden",
      },
    });
  });

  test("rejects auto-merge disable requests that include a merge method", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      disablePullRequestAutoMerge: vi.fn(async (input) => {
        assertPullRequestAutoMergeDisableReady(input);
        return { success: true };
      }),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue({
        forge: {
          pullRequest: {
            number: 42,
            forgeSpecific: autoMergeGithubFacts({
              autoMergeRequest: {
                enabledAt: "2026-05-13T17:00:00Z",
                mergeMethod: "SQUASH",
                enabledBy: "moboudra",
              },
              viewerCanEnableAutoMerge: false,
              viewerCanDisableAutoMerge: true,
            }),
          },
        },
      }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout.forge.set_auto_merge.request",
      cwd: "/tmp/request-worktree",
      enabled: false,
      mergeMethod: "squash",
      requestId: "request-pr-auto-merge-disable-with-method",
    });

    expect(github.disablePullRequestAutoMerge).not.toHaveBeenCalled();
    expect(github.invalidate).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "checkout.forge.set_auto_merge.response",
      payload: {
        cwd: "/tmp/request-worktree",
        enabled: false,
        success: false,
        error: {
          code: "UNKNOWN",
          message: "mergeMethod is not allowed when disabling auto-merge",
        },
        requestId: "request-pr-auto-merge-disable-with-method",
      },
    });
  });
});

describe("session checkout pull and push handling", () => {
  test("forces workspace git and GitHub refresh after pulling", async () => {
    const messages: unknown[] = [];
    const github = { invalidate: vi.fn() };
    const workspaceGitService = { getSnapshot: vi.fn().mockResolvedValue({}) };
    const session = createSessionForTest({ github, workspaceGitService, messages });
    checkoutGitMocks.pullCurrentBranch.mockResolvedValue({ output: "Fast-forward" });

    await session.handleMessage({
      type: "checkout_pull_request",
      cwd: "/tmp/request-worktree",
      requestId: "request-pull",
    });

    expect(checkoutGitMocks.pullCurrentBranch).toHaveBeenCalledWith(
      "/tmp/request-worktree",
      { rebase: undefined },
      undefined,
    );
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "pull",
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/request-worktree" });
    expect(messages).toContainEqual({
      type: "checkout_pull_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        output: "Fast-forward",
        error: null,
        requestId: "request-pull",
      },
    });
  });

  test("forces workspace git and GitHub refresh after pushing", async () => {
    const messages: unknown[] = [];
    const github = { invalidate: vi.fn() };
    const workspaceGitService = { getSnapshot: vi.fn().mockResolvedValue({}) };
    const session = createSessionForTest({ github, workspaceGitService, messages });
    checkoutGitMocks.pushCurrentBranch.mockResolvedValue({ output: "main -> main" });

    await session.handleMessage({
      type: "checkout_push_request",
      cwd: "/tmp/request-worktree",
      requestId: "request-push",
    });

    expect(checkoutGitMocks.pushCurrentBranch).toHaveBeenCalledWith(
      "/tmp/request-worktree",
      { forceWithLease: undefined },
      { paseoHome: "/tmp/paseo-home", worktreesRoot: undefined },
    );
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/request-worktree", {
      force: true,
      includeForge: true,
      reason: "push",
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/request-worktree" });
    expect(messages).toContainEqual({
      type: "checkout_push_response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        output: "main -> main",
        error: null,
        requestId: "request-push",
      },
    });
  });
});

describe("session checkout refresh handling", () => {
  test("forces a git, GitHub, and diff refresh on demand", async () => {
    const messages: unknown[] = [];
    const github = { invalidate: vi.fn() };
    const workspaceGitService = { getSnapshot: vi.fn().mockResolvedValue({}) };
    const checkoutDiffManager = { scheduleRefreshForCwd: vi.fn() };
    const session = createSessionForTest({
      github,
      workspaceGitService,
      checkoutDiffManager,
      messages,
    });

    await session.handleMessage({
      type: "checkout.refresh.request",
      cwd: "/tmp/request-worktree",
      requestId: "request-refresh",
    });

    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/request-worktree" });
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith(
      "/tmp/request-worktree",
      expect.anything(),
    );
    expect(checkoutDiffManager.scheduleRefreshForCwd).toHaveBeenCalledWith("/tmp/request-worktree");
    expect(messages).toContainEqual({
      type: "checkout.refresh.response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: true,
        error: null,
        requestId: "request-refresh",
      },
    });
  });

  test("reports an error when the snapshot refresh fails", async () => {
    const messages: unknown[] = [];
    const github = { invalidate: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockRejectedValue(new Error("not a git repository")),
    };
    const checkoutDiffManager = { scheduleRefreshForCwd: vi.fn() };
    const session = createSessionForTest({
      github,
      workspaceGitService,
      checkoutDiffManager,
      messages,
    });

    await session.handleMessage({
      type: "checkout.refresh.request",
      cwd: "/tmp/request-worktree",
      requestId: "request-refresh-error",
    });

    expect(checkoutDiffManager.scheduleRefreshForCwd).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "checkout.refresh.response",
      payload: {
        cwd: "/tmp/request-worktree",
        success: false,
        error: { code: "UNKNOWN", message: "not a git repository" },
        requestId: "request-refresh-error",
      },
    });
  });
});

describe("session checkout status handling", () => {
  test("returns checkout status from the workspace git service snapshot", async () => {
    const messages: unknown[] = [];
    const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn() };
    const workspaceGitService = {
      getGitSnapshot: vi
        .fn()
        .mockResolvedValue(createWorkspaceGitSnapshot("/tmp/service-worktree")),
      getSnapshot: vi.fn(),
    };
    const session = createSessionForTest({ workspaceRuntimeStore, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_status_request",
      cwd: "/tmp/service-worktree",
      requestId: "request-status",
    });

    expect(workspaceGitService.getGitSnapshot).toHaveBeenCalledTimes(1);
    expect(workspaceGitService.getGitSnapshot).toHaveBeenCalledWith("/tmp/service-worktree", {
      force: true,
      reason: "checkout-status-catchup",
    });
    expect(workspaceGitService.getSnapshot).not.toHaveBeenCalled();
    expect(checkoutGitMocks.getCheckoutStatus).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "checkout_status_response",
      payload: {
        cwd: "/tmp/service-worktree",
        isGit: true,
        repoRoot: "/tmp/service-worktree",
        mainRepoRoot: null,
        currentBranch: "feature/service",
        isDirty: true,
        headShortSha: null,
        baseRef: "main",
        aheadBehind: { ahead: 2, behind: 1 },
        aheadOfOrigin: 2,
        behindOfOrigin: 1,
        upstreamRef: null,
        hasRemote: true,
        remoteUrl: "https://github.com/getpaseo/paseo.git",
        isPaseoOwnedWorktree: false,
        error: null,
        requestId: "request-status",
      },
    });
  });

  test("returns fresh service data on the first checkout status read for a cwd", async () => {
    const messages: unknown[] = [];
    const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn(() => null) };
    const workspaceGitService = {
      getGitSnapshot: vi.fn().mockResolvedValue(
        createWorkspaceGitSnapshot("/tmp/cold-worktree", {
          git: {
            currentBranch: "fresh-branch",
            isDirty: false,
            aheadBehind: { ahead: 4, behind: 0 },
            aheadOfOrigin: 4,
            behindOfOrigin: 0,
          },
        }),
      ),
      getSnapshot: vi.fn(),
    };
    const session = createSessionForTest({ workspaceRuntimeStore, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout_status_request",
      cwd: "/tmp/cold-worktree",
      requestId: "request-cold-status",
    });

    expect(workspaceRuntimeStore.get).not.toHaveBeenCalled();
    expect(workspaceGitService.getGitSnapshot).toHaveBeenCalledTimes(1);
    expect(workspaceGitService.getSnapshot).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "checkout_status_response",
      payload: expect.objectContaining({
        cwd: "/tmp/cold-worktree",
        isGit: true,
        currentBranch: "fresh-branch",
        isDirty: false,
        aheadBehind: { ahead: 4, behind: 0 },
        error: null,
        requestId: "request-cold-status",
      }),
    });
  });
});

describe("session workspace descriptors", () => {
  test("fetch_workspaces_request includes project placement for a GitHub-backed workspace", async () => {
    const messages: unknown[] = [];
    const workspace = {
      workspaceId: "ws-gh",
      projectId: "prj_app",
      cwd: "/repo/app",
      kind: "local_checkout" as const,
      displayName: "app",
      branch: "app",
      archivedAt: null,
    };
    const project = {
      projectId: "prj_app",
      projectKey: "remote:github.com/acme/app",
      rootPath: "/repo/app",
      kind: "git" as const,
      displayName: "acme/app",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      archivedAt: null,
    };
    const session = createSessionForTest({
      workspaceRuntimeStore: {
        ...createWorkspaceRuntimeStore(),
        get: vi.fn(() =>
          createWorkspaceGitSnapshot("/repo/app", {
            git: {
              remoteUrl: "https://github.com/acme/app.git",
              currentBranch: "main",
              isPaseoOwnedWorktree: false,
              mainRepoRoot: null,
            },
          }),
        ),
      },
      messages,
      workspaceRegistry: { get: vi.fn(), listActive: vi.fn().mockResolvedValue([workspace]) },
      projectRegistry: {
        list: vi.fn().mockResolvedValue([project]),
        get: vi.fn().mockResolvedValue(project),
      },
      workspaceGitService: {
        getSnapshot: vi.fn(),

        registerWorkspace: vi.fn(() => () => {}),
      },
    });

    await session.handleMessage({
      type: "fetch_workspaces_request",
      requestId: "fetch-workspaces-gh",
    });

    expect(messages).toContainEqual({
      type: "fetch_workspaces_response",
      payload: expect.objectContaining({
        requestId: "fetch-workspaces-gh",
        entries: [
          expect.objectContaining({
            id: "ws-gh",
            projectId: "prj_app",
            project: expect.objectContaining({
              projectKey: "prj_app",
              projectName: "acme/app",
              workspaceName: "app",
              checkout: expect.objectContaining({
                cwd: "/repo/app",
                isGit: true,
                currentBranch: "app",
                remoteUrl: null,
                worktreeRoot: "/repo/app",
                isPaseoOwnedWorktree: false,
                mainRepoRoot: null,
              }),
            }),
          }),
        ],
      }),
    });
  });

  test("fetch_workspaces_request includes repo-root fallback placement for a workspace without remote", async () => {
    const messages: unknown[] = [];
    const workspace = {
      workspaceId: "ws-local",
      projectId: "/repo/local",
      cwd: "/repo/local",
      kind: "local_checkout" as const,
      displayName: "local",
      branch: "local",
      archivedAt: null,
    };
    const project = {
      projectId: "/repo/local",
      rootPath: "/repo/local",
      kind: "git" as const,
      displayName: "local",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      archivedAt: null,
    };
    const session = createSessionForTest({
      workspaceRuntimeStore: {
        ...createWorkspaceRuntimeStore(),
        get: vi.fn(() =>
          createWorkspaceGitSnapshot("/repo/local", {
            git: {
              remoteUrl: null,
              currentBranch: "main",
              isPaseoOwnedWorktree: false,
              mainRepoRoot: null,
            },
          }),
        ),
      },
      messages,
      workspaceRegistry: { get: vi.fn(), listActive: vi.fn().mockResolvedValue([workspace]) },
      projectRegistry: { list: vi.fn().mockResolvedValue([project]), get: vi.fn() },
      workspaceGitService: {
        getSnapshot: vi.fn(),

        registerWorkspace: vi.fn(() => () => {}),
      },
    });

    await session.handleMessage({
      type: "fetch_workspaces_request",
      requestId: "fetch-workspaces-local",
    });

    expect(messages).toContainEqual({
      type: "fetch_workspaces_response",
      payload: expect.objectContaining({
        requestId: "fetch-workspaces-local",
        entries: [
          expect.objectContaining({
            id: "ws-local",
            project: expect.objectContaining({
              projectKey: "/repo/local",
              projectName: "local",
              workspaceName: "local",
              checkout: expect.objectContaining({
                cwd: "/repo/local",
                isGit: true,
                currentBranch: "local",
                remoteUrl: null,
                worktreeRoot: "/repo/local",
                isPaseoOwnedWorktree: false,
                mainRepoRoot: null,
              }),
            }),
          }),
        ],
      }),
    });
  });

  test("reads descriptor diff stat from the workspace runtime store", async () => {
    const workspaceRuntimeStore = {
      ...createWorkspaceRuntimeStore(),
      get: vi.fn(() =>
        createWorkspaceGitSnapshot("/tmp/workspace", {
          git: { diffStat: { additions: 7, deletions: 2 } },
        }),
      ),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn(),
    };
    const session = createSessionForTest({ workspaceRuntimeStore, workspaceGitService });
    checkoutGitMocks.getCachedCheckoutShortstat.mockReturnValue({
      additions: 99,
      deletions: 88,
    });

    const descriptor = await asSessionInternals(session).describeWorkspaceRecord(
      {
        workspaceId: "workspace-1",
        projectId: "project-1",
        cwd: "/tmp/workspace",
        kind: "checkout",
        displayName: "Workspace",
      },
      {
        projectId: "project-1",
        rootPath: "/tmp/workspace",
        displayName: "Project",
        kind: "git",
      },
    );

    expect(workspaceRuntimeStore.get).toHaveBeenCalledWith("/tmp/workspace");
    expect(workspaceGitService.getSnapshot).not.toHaveBeenCalled();
    expect(checkoutGitMocks.getCachedCheckoutShortstat).not.toHaveBeenCalled();
    expect(checkoutGitMocks.warmCheckoutShortstatInBackground).not.toHaveBeenCalled();
    expect(descriptor.diffStat).toEqual({ additions: 7, deletions: 2 });
  });

  test("does not cold-load git data while describing a workspace", async () => {
    const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn(() => null) };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue(createWorkspaceGitSnapshot("/tmp/workspace")),
    };
    const session = createSessionForTest({ workspaceRuntimeStore, workspaceGitService });

    const descriptor = await asSessionInternals(session).describeWorkspaceRecordWithGitData(
      {
        workspaceId: "workspace-1",
        projectId: "project-1",
        cwd: "/tmp/workspace",
        kind: "checkout",
        displayName: "Workspace",
      },
      {
        projectId: "project-1",
        rootPath: "/tmp/workspace",
        displayName: "Project",
        kind: "git",
      },
    );

    expect(workspaceRuntimeStore.get).toHaveBeenCalledWith("/tmp/workspace");
    expect(workspaceGitService.getSnapshot).not.toHaveBeenCalled();
    expect(descriptor.diffStat).toBeNull();
    expect(descriptor.gitRuntime).toBeUndefined();
  });
});

describe("session branch validation", () => {
  test("validates branches through the workspace git service", async () => {
    const messages: unknown[] = [];
    const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn(),

      validateBranchRef: vi
        .fn()
        .mockResolvedValue({ kind: "remote-only", name: "feature", remoteRef: "origin/feature" }),
    };
    const session = createSessionForTest({ workspaceRuntimeStore, workspaceGitService, messages });

    await session.handleMessage({
      type: "validate_branch_request",
      cwd: "/tmp/repo",
      branchName: "feature",
      requestId: "request-validate-service",
    });

    expect(workspaceGitService.validateBranchRef).toHaveBeenCalledTimes(1);
    expect(workspaceGitService.validateBranchRef).toHaveBeenCalledWith("/tmp/repo", "feature");
    expect(checkoutGitMocks.resolveBranchCheckout).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "validate_branch_response",
      payload: {
        exists: true,
        resolvedRef: "origin/feature",
        isRemote: true,
        error: null,
        requestId: "request-validate-service",
      },
    });
  });

  test("does not validate tags as branches", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "paseo-session-branch-validation-"));
    const repoDir = join(tempDir, "repo");

    try {
      execSync(`git init -b main ${repoDir}`);
      execSync("git config user.email 'test@test.com'", { cwd: repoDir });
      execSync("git config user.name 'Test'", { cwd: repoDir });
      writeFileSync(join(repoDir, "README.md"), "hello\n");
      execSync("git add README.md", { cwd: repoDir });
      execSync("git -c commit.gpgsign=false commit -m init", { cwd: repoDir });
      execSync("git tag v1", { cwd: repoDir });

      const messages: unknown[] = [];
      const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn() };
      const workspaceGitService = {
        getSnapshot: vi.fn(),

        validateBranchRef: vi.fn().mockResolvedValue({ kind: "not-found" }),
      };
      const session = createSessionForTest({
        workspaceRuntimeStore,
        workspaceGitService,
        messages,
      });

      await session.handleMessage({
        type: "validate_branch_request",
        cwd: repoDir,
        branchName: "v1",
        requestId: "request-validate-tag",
      });

      expect(messages).toContainEqual({
        type: "validate_branch_response",
        payload: {
          exists: false,
          resolvedRef: null,
          isRemote: false,
          error: null,
          requestId: "request-validate-tag",
        },
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("session checkout switch branch handling", () => {
  test("forces a workspace git snapshot refresh after switching branches", async () => {
    const messages: unknown[] = [];
    const github = { invalidate: vi.fn() };
    const workspaceGitService = {
      getGitSnapshot: vi.fn().mockResolvedValue(
        createWorkspaceGitSnapshot("/tmp/repo", {
          git: {
            isDirty: false,
          },
        }),
      ),
      getSnapshot: vi.fn().mockResolvedValue({}),
      validateBranchRef: vi.fn().mockResolvedValue({ kind: "local", name: "release" }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });
    checkoutGitMocks.checkoutResolvedBranch.mockResolvedValue({ source: "local" });

    await session.handleMessage({
      type: "checkout_switch_branch_request",
      cwd: "/tmp/repo",
      branch: "release",
      requestId: "request-switch",
    });

    expect(checkoutGitMocks.checkoutResolvedBranch).toHaveBeenCalledWith({
      cwd: "/tmp/repo",
      resolution: { kind: "local", name: "release" },
    });
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/repo", {
      force: true,
      includeForge: true,
      reason: "switch-branch",
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/repo" });
    expect(messages).toContainEqual({
      type: "checkout_switch_branch_response",
      payload: {
        cwd: "/tmp/repo",
        success: true,
        branch: "release",
        source: "local",
        error: null,
        requestId: "request-switch",
      },
    });
  });
});

describe("session checkout rename branch handling", () => {
  test("rejects invalid branch slugs without renaming", async () => {
    const messages: unknown[] = [];
    const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn(),
    };
    const session = createSessionForTest({ workspaceRuntimeStore, workspaceGitService, messages });

    await session.handleMessage({
      type: "checkout.rename_branch.request",
      cwd: "/tmp/repo",
      branch: "Feature Name",
      requestId: "request-rename-invalid",
    });

    expect(checkoutGitMocks.renameCurrentBranch).not.toHaveBeenCalled();
    expect(workspaceGitService.getSnapshot).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "checkout.rename_branch.response",
      payload: {
        cwd: "/tmp/repo",
        success: false,
        currentBranch: null,
        error: {
          code: "UNKNOWN",
          message:
            "Branch name must contain only lowercase letters, numbers, hyphens, and forward slashes",
        },
        requestId: "request-rename-invalid",
      },
    });
  });

  test("reports null current branch when branch rename fails", async () => {
    const messages: unknown[] = [];
    const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn(),
    };
    const session = createSessionForTest({ workspaceRuntimeStore, workspaceGitService, messages });
    checkoutGitMocks.renameCurrentBranch.mockRejectedValue(new Error("branch already exists"));

    await session.handleMessage({
      type: "checkout.rename_branch.request",
      cwd: "/tmp/repo",
      branch: "feature/new-name",
      requestId: "request-rename-failure",
    });

    expect(checkoutGitMocks.renameCurrentBranch).toHaveBeenCalledWith(
      "/tmp/repo",
      "feature/new-name",
    );
    expect(workspaceRuntimeStore.get).not.toHaveBeenCalled();
    expect(workspaceGitService.getSnapshot).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "checkout.rename_branch.response",
      payload: {
        cwd: "/tmp/repo",
        success: false,
        currentBranch: null,
        error: {
          code: "UNKNOWN",
          message: "branch already exists",
        },
        requestId: "request-rename-failure",
      },
    });
  });

  test("forces workspace git refresh after renaming the current branch", async () => {
    const messages: unknown[] = [];
    const github = { invalidate: vi.fn() };
    const workspaceRuntimeStore = {
      ...createWorkspaceRuntimeStore(),
      get: vi.fn(() =>
        createWorkspaceGitSnapshot("/tmp/repo", {
          git: { currentBranch: "feature/old-name" },
        }),
      ),
    };
    const workspaceGitService = {
      getSnapshot: vi.fn().mockResolvedValue(
        createWorkspaceGitSnapshot("/tmp/repo", {
          git: {
            currentBranch: "feature/new-name",
            isDirty: false,
          },
        }),
      ),
    };
    const session = createSessionForTest({
      workspaceRuntimeStore,
      github,
      workspaceGitService,
      messages,
    });
    checkoutGitMocks.renameCurrentBranch.mockResolvedValue({
      previousBranch: "feature/old-name",
      currentBranch: "feature/new-name",
    });

    await session.handleMessage({
      type: "checkout.rename_branch.request",
      cwd: "/tmp/repo",
      branch: "feature/new-name",
      requestId: "request-rename-success",
    });

    expect(checkoutGitMocks.renameCurrentBranch).toHaveBeenCalledWith(
      "/tmp/repo",
      "feature/new-name",
    );
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith("/tmp/repo", {
      force: true,
      includeForge: true,
      reason: "rename-branch",
    });
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: "/tmp/repo" });
    expect(messages).toContainEqual({
      type: "checkout.rename_branch.response",
      payload: {
        cwd: "/tmp/repo",
        success: true,
        currentBranch: "feature/new-name",
        error: null,
        requestId: "request-rename-success",
      },
    });
  });
});

describe("session terminal listing", () => {
  const scopedRequests = [
    {
      label: "unscoped",
      request: { type: "list_terminals_request" as const, requestId: "req-all" },
    },
    {
      label: "cwd-scoped",
      request: {
        type: "list_terminals_request" as const,
        cwd: "/work/repo",
        requestId: "req-cwd",
      },
    },
    {
      label: "workspaceId-scoped",
      request: {
        type: "list_terminals_request" as const,
        workspaceId: "ws-1",
        requestId: "req-ws",
      },
    },
  ];

  describe.each([
    {
      failure: "manager missing",
      manager: () => null,
      error: "Terminal manager not available",
    },
    {
      failure: "enumeration failed",
      manager: () => ({
        ...createTerminalManager(),
        listDirectories: () => ["/work/repo"],
        getTerminals: async () => {
          throw new Error("worker IPC timeout");
        },
      }),
      error: "worker IPC timeout",
    },
    {
      failure: "worker unavailable",
      manager: () => ({
        ...createTerminalManager(),
        getUnavailableError: () => new Error("worker unavailable"),
      }),
      error: "worker unavailable",
    },
  ])("$failure", ({ manager, error }) => {
    test.each(scopedRequests)(
      "reports a handler error for a $label request",
      async ({ request }) => {
        const messages: unknown[] = [];
        const session = createSessionForTest({ terminalManager: manager(), messages });
        await session.handleMessage(request);
        expect(messages).toContainEqual({
          type: "rpc_error",
          payload: expect.objectContaining({
            requestId: request.requestId,
            requestType: request.type,
            code: "handler_error",
            error: `Request failed: ${error}`,
          }),
        });
      },
    );
  });

  test.each(scopedRequests)(
    "returns an empty list for a healthy $label request",
    async ({ request }) => {
      const messages: unknown[] = [];
      const session = createSessionForTest({ terminalManager: createTerminalManager(), messages });
      await session.handleMessage(request);
      expect(messages).toContainEqual({
        type: "list_terminals_response",
        payload: expect.objectContaining({ requestId: request.requestId, terminals: [] }),
      });
    },
  );
});

describe("session terminal rename handling", () => {
  test("rejects an empty terminal title without calling the terminal manager", async () => {
    const messages: unknown[] = [];
    const terminalManager = createTerminalManagerStub();
    const session = createSessionForTest({ terminalManager, messages });

    await session.handleMessage({
      type: "terminal.rename.request",
      terminalId: "terminal-1",
      title: "   ",
      requestId: "request-empty-title",
    });

    expect(terminalManager.setTerminalTitle).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "terminal.rename.response",
      payload: {
        requestId: "request-empty-title",
        success: false,
        error: "Title is required",
      },
    });
  });

  test("reports when the terminal manager cannot find the terminal", async () => {
    const messages: unknown[] = [];
    const terminalManager = createTerminalManagerStub({
      setTerminalTitle: vi.fn(() => false),
    });
    const session = createSessionForTest({ terminalManager, messages });

    await session.handleMessage({
      type: "terminal.rename.request",
      terminalId: "missing-terminal",
      title: "Renamed terminal",
      requestId: "request-missing-terminal",
    });

    expect(terminalManager.setTerminalTitle).toHaveBeenCalledWith(
      "missing-terminal",
      "Renamed terminal",
    );
    expect(messages).toContainEqual({
      type: "terminal.rename.response",
      payload: {
        requestId: "request-missing-terminal",
        success: false,
        error: "Terminal not found",
      },
    });
  });

  test("trims and sets a valid terminal title", async () => {
    const messages: unknown[] = [];
    const terminalManager = createTerminalManagerStub({
      setTerminalTitle: vi.fn(() => true),
    });
    const session = createSessionForTest({ terminalManager, messages });

    await session.handleMessage({
      type: "terminal.rename.request",
      terminalId: "terminal-1",
      title: "  Renamed terminal  ",
      requestId: "request-title-success",
    });

    expect(terminalManager.setTerminalTitle).toHaveBeenCalledWith("terminal-1", "Renamed terminal");
    expect(messages).toContainEqual({
      type: "terminal.rename.response",
      payload: {
        requestId: "request-title-success",
        success: true,
        error: null,
      },
    });
  });
});

describe("session branch suggestions handling", () => {
  test("lists branch suggestions through the workspace git service", async () => {
    const messages: unknown[] = [];
    const branchDetails = [
      { name: "feature/service", committerDate: 10, hasLocal: true, hasRemote: false },
    ];
    const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn(),
      suggestBranchesForCwd: vi.fn().mockResolvedValue(branchDetails),
    };
    const session = createSessionForTest({ workspaceRuntimeStore, workspaceGitService, messages });

    await session.handleMessage({
      type: "branch_suggestions_request",
      cwd: "/tmp/repo",
      query: "service",
      limit: 5,
      requestId: "request-branches",
    });

    expect(workspaceGitService.suggestBranchesForCwd).toHaveBeenCalledTimes(1);
    expect(workspaceGitService.suggestBranchesForCwd).toHaveBeenCalledWith("/tmp/repo", {
      query: "service",
      limit: 5,
    });
    expect(checkoutGitMocks.listBranchSuggestions).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "branch_suggestions_response",
      payload: {
        branches: ["feature/service"],
        branchDetails,
        error: null,
        requestId: "request-branches",
      },
    });
  });
});

describe("session stash list handling", () => {
  test("lists stashes through the workspace git service", async () => {
    const messages: unknown[] = [];
    const entries = [
      {
        index: 0,
        message: "paseo-auto-stash: feature",
        branch: "feature",
        isPaseo: true,
      },
    ];
    const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn() };
    const workspaceGitService = {
      getSnapshot: vi.fn(),
      listStashes: vi.fn().mockResolvedValue(entries),
    };
    const session = createSessionForTest({ workspaceRuntimeStore, workspaceGitService, messages });

    await session.handleMessage({
      type: "stash_list_request",
      cwd: "/tmp/repo",
      paseoOnly: true,
      requestId: "request-stashes",
    });

    expect(workspaceGitService.listStashes).toHaveBeenCalledTimes(1);
    expect(workspaceGitService.listStashes).toHaveBeenCalledWith("/tmp/repo", {
      paseoOnly: true,
    });
    expect(messages).toContainEqual({
      type: "stash_list_response",
      payload: { cwd: "/tmp/repo", entries, error: null, requestId: "request-stashes" },
    });
  });
});

describe("session stash mutation handling", () => {
  test("forces a workspace git snapshot refresh after pushing a stash", async () => {
    const messages: unknown[] = [];
    const workspaceGitService = {
      getGitSnapshot: vi.fn().mockResolvedValue({}),
      getSnapshot: vi.fn().mockResolvedValue({}),
    };
    const session = createSessionForTest({ workspaceGitService, messages });
    gitCommandMocks.runGitCommand.mockResolvedValue({
      stdout: "",
      stderr: "",
      exitCode: 0,
      signal: null,
      truncated: false,
    });

    await session.handleMessage({
      type: "stash_save_request",
      cwd: "/tmp/repo",
      branch: "feature",
      requestId: "request-stash-push",
    });

    expect(gitCommandMocks.runGitCommand).toHaveBeenCalledWith(
      ["stash", "push", "--include-untracked", "-m", "paseo-auto-stash: feature"],
      { cwd: "/tmp/repo", timeout: 120_000 },
    );
    expect(workspaceGitService.getGitSnapshot).toHaveBeenCalledWith("/tmp/repo", {
      force: true,
      reason: "stash-push",
    });
    expect(workspaceGitService.getSnapshot).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "stash_save_response",
      payload: {
        cwd: "/tmp/repo",
        success: true,
        error: null,
        requestId: "request-stash-push",
      },
    });
  });

  test("forces a workspace git snapshot refresh after popping a stash", async () => {
    const messages: unknown[] = [];
    const workspaceGitService = {
      getGitSnapshot: vi.fn().mockResolvedValue({}),
      getSnapshot: vi.fn().mockResolvedValue({}),
    };
    const session = createSessionForTest({ workspaceGitService, messages });
    gitCommandMocks.runGitCommand.mockResolvedValue({
      stdout: "",
      stderr: "",
      exitCode: 0,
      signal: null,
      truncated: false,
    });

    await session.handleMessage({
      type: "stash_pop_request",
      cwd: "/tmp/repo",
      stashIndex: 0,
      requestId: "request-stash-pop",
    });

    expect(gitCommandMocks.runGitCommand).toHaveBeenCalledWith(["stash", "pop", "stash@{0}"], {
      cwd: "/tmp/repo",
      timeout: 120_000,
    });
    expect(workspaceGitService.getGitSnapshot).toHaveBeenCalledWith("/tmp/repo", {
      force: true,
      reason: "stash-pop",
    });
    expect(workspaceGitService.getSnapshot).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "stash_pop_response",
      payload: {
        cwd: "/tmp/repo",
        success: true,
        error: null,
        requestId: "request-stash-pop",
      },
    });
  });
});

describe("session paseo worktree creation handling", () => {
  test("forces workspace git refreshes for the source repo and created worktree", async () => {
    const workspaceGitService = {
      getGitSnapshot: vi.fn().mockResolvedValue({}),
      getSnapshot: vi.fn().mockResolvedValue({}),
    };
    const session = createSessionForTest({ workspaceGitService });
    paseoWorktreeServiceMocks.createPaseoWorktree.mockResolvedValue({
      repoRoot: "/tmp/repo",
      worktree: {
        branchName: "feature/new-worktree",
        worktreePath: "/tmp/paseo/worktrees/new-worktree",
      },
      workspace: {
        workspaceId: "workspace-new-worktree",
        projectId: "project-repo",
        cwd: "/tmp/paseo/worktrees/new-worktree",
        kind: "worktree",
        displayName: "feature/new-worktree",
      },
      created: true,
    });

    await asSessionInternals(session).createPaseoWorktree({
      cwd: "/tmp/repo",
      worktreeSlug: "new-worktree",
    });

    expect(workspaceGitService.getGitSnapshot).toHaveBeenCalledWith("/tmp/repo", {
      force: true,
      reason: "create-worktree",
    });
    expect(workspaceGitService.getGitSnapshot).toHaveBeenCalledWith(
      "/tmp/paseo/worktrees/new-worktree",
      {
        force: true,
        reason: "create-worktree",
      },
    );
    expect(workspaceGitService.getSnapshot).not.toHaveBeenCalled();
  });
});

describe("session workspace script handling", () => {
  test("passes the project slug and cached branch into workspace script spawning", async () => {
    const messages: unknown[] = [];
    const snapshot = createWorkspaceGitSnapshot("/tmp/repo", {
      git: {
        currentBranch: "feature/service-scripts",
        remoteUrl: "https://github.com/getpaseo/paseo.git",
      },
    });
    const workspaceRuntimeStore = { ...createWorkspaceRuntimeStore(), get: vi.fn(() => snapshot) };
    const workspaceGitService = {
      getProjectSlug: vi.fn().mockResolvedValue("paseo"),
    };
    const workspaceRegistry = {
      get: vi.fn().mockResolvedValue({
        workspaceId: "workspace-1",
        cwd: "/tmp/repo",
      }),
    };
    spawnMocks.spawnWorkspaceScript.mockResolvedValue({
      scriptName: "api",
      terminalId: "terminal-1",
    });
    const session = createSessionForTest({
      workspaceRuntimeStore,
      workspaceGitService,
      workspaceRegistry,
      terminalManager: {
        subscribeTerminalsChanged: vi.fn(() => () => {}),
        subscribeTerminalWorkspaceContributionChanged: vi.fn(() => () => {}),
      },
      scriptRuntimeStore: new WorkspaceScriptRuntimeStore(),
      getDaemonTcpPort: () => 6767,
      getDaemonTcpHost: () => "127.0.0.1",
      messages,
    });

    await asSessionInternals(session).handleStartWorkspaceScriptRequest({
      type: "start_workspace_script_request",
      workspaceId: "workspace-1",
      scriptName: "api",
      requestId: "request-script",
    });

    expect(spawnMocks.spawnWorkspaceScript).toHaveBeenCalledWith(
      expect.objectContaining({
        repoRoot: "/tmp/repo",
        workspaceId: "workspace-1",
        branchName: "feature/service-scripts",
        scriptName: "api",
        daemonListenHost: "127.0.0.1",
      }),
    );
    expect(messages).toContainEqual({
      type: "start_workspace_script_response",
      payload: {
        requestId: "request-script",
        workspaceId: "workspace-1",
        scriptName: "api",
        terminalId: "terminal-1",
        error: null,
      },
    });
  });
});

describe("session pull request timeline handling", () => {
  test("routes GitHub search requests through ForgeService", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      searchIssuesAndPrs: vi.fn().mockResolvedValue({
        githubFeaturesEnabled: true,
        items: [
          {
            kind: "change_request",
            forge: "github",
            number: 42,
            title: "Ship search",
            url: "https://github.com/getpaseo/paseo/pull/42",
            state: "OPEN",
            body: null,
            labels: [],
            baseRefName: "main",
            headRefName: "feature",
            updatedAt: "2026-04-18T13:00:00Z",
          },
        ],
      }),
    };
    const gitlab = {
      searchIssuesAndPrs: vi.fn().mockResolvedValue({
        featuresEnabled: true,
        authState: "authenticated",
        items: [],
      }),
    };
    const workspaceGitService = {
      resolveForge: vi.fn().mockResolvedValue({ forge: "gitlab", service: gitlab }),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "github_search_request",
      cwd: "/tmp/repo",
      query: "search",
      limit: 5,
      kinds: ["github-pr"],
      requestId: "request-search",
    });

    expect(github.searchIssuesAndPrs).toHaveBeenCalledWith({
      cwd: "/tmp/repo",
      query: "search",
      limit: 5,
      kinds: ["github-pr"],
    });
    expect(gitlab.searchIssuesAndPrs).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "github_search_response",
      payload: {
        items: [
          {
            kind: "pr",
            forge: "github",
            number: 42,
            title: "Ship search",
            url: "https://github.com/getpaseo/paseo/pull/42",
            state: "OPEN",
            body: null,
            labels: [],
            baseRefName: "main",
            headRefName: "feature",
            updatedAt: "2026-04-18T13:00:00Z",
          },
        ],
        featuresEnabled: true,
        authState: "authenticated",
        githubFeaturesEnabled: true,
        error: null,
        requestId: "request-search",
      },
    });
  });

  test("reports no remote when forge search has no resolved forge", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      searchIssuesAndPrs: vi.fn(),
    };
    const workspaceGitService = {
      resolveForge: vi.fn().mockResolvedValue(null),
    };
    const session = createSessionForTest({ github, workspaceGitService, messages });

    await session.handleMessage({
      type: "forge.search.request",
      cwd: "/tmp/repo",
      query: "search",
      limit: 5,
      kinds: ["change_request"],
      requestId: "request-search",
    });

    expect(github.searchIssuesAndPrs).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "forge.search.response",
      payload: {
        items: [],
        authState: "no_remote",
        error: null,
        requestId: "request-search",
      },
    });
  });

  test("passes request identity to ForgeService and emits timeline items", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      isAuthenticated: vi.fn().mockResolvedValue(true),
      getPullRequestTimeline: vi.fn().mockResolvedValue({
        prNumber: 42,
        repoOwner: "getpaseo",
        repoName: "paseo",
        items: [
          {
            id: "review-1",
            kind: "review",
            author: "octocat",
            authorUrl: "https://github.com/octocat",
            avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4",
            body: "Looks good",
            createdAt: 1710000000000,
            url: "https://github.com/getpaseo/paseo/pull/42#pullrequestreview-1",
            reviewState: "approved",
          },
        ],
        truncated: false,
        error: null,
      }),
    };
    const session = createSessionForTest({ github, messages });

    await session.handleMessage({
      type: "pull_request_timeline_request",
      cwd: "/tmp/repo",
      prNumber: 42,
      repoOwner: "getpaseo",
      repoName: "paseo",
      requestId: "request-1",
    });

    expect(github.getPullRequestTimeline).toHaveBeenCalledWith({
      cwd: "/tmp/repo",
      prNumber: 42,
      repoOwner: "getpaseo",
      repoName: "paseo",
    });
    expect(messages).toContainEqual({
      type: "pull_request_timeline_response",
      payload: {
        cwd: "/tmp/repo",
        prNumber: 42,
        items: [
          {
            id: "review-1",
            kind: "review",
            author: "octocat",
            authorUrl: "https://github.com/octocat",
            avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4",
            body: "Looks good",
            createdAt: 1710000000000,
            url: "https://github.com/getpaseo/paseo/pull/42#pullrequestreview-1",
            reviewState: "approved",
          },
        ],
        truncated: false,
        error: null,
        requestId: "request-1",
        githubFeaturesEnabled: true,
      },
    });
  });

  test.each([
    { prNumber: 0, repoOwner: "getpaseo", repoName: "paseo" },
    { prNumber: -1, repoOwner: "getpaseo", repoName: "paseo" },
    { prNumber: 42, repoOwner: "get paseo", repoName: "paseo" },
    { prNumber: 42, repoOwner: "getpaseo/cli", repoName: "paseo" },
    { prNumber: 42, repoOwner: "get$paseo", repoName: "paseo" },
    { prNumber: 42, repoOwner: "getpaseo", repoName: "pa seo" },
    { prNumber: 42, repoOwner: "getpaseo", repoName: "paseo/app" },
    { prNumber: 42, repoOwner: "getpaseo", repoName: "paseo!" },
  ])("returns an unknown error when request identity is invalid: %j", async (identity) => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      isAuthenticated: vi.fn().mockResolvedValue(true),
      getPullRequestTimeline: vi.fn(),
    };
    const session = createSessionForTest({ github, messages });

    await session.handleMessage({
      type: "pull_request_timeline_request",
      cwd: "/tmp/repo",
      ...identity,
      requestId: "request-invalid",
    });

    expect(github.isAuthenticated).not.toHaveBeenCalled();
    expect(github.getPullRequestTimeline).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "pull_request_timeline_response",
      payload: {
        cwd: "/tmp/repo",
        prNumber: identity.prNumber,
        items: [],
        truncated: false,
        error: {
          kind: "unknown",
          message: "Pull request timeline request has invalid PR identity",
        },
        requestId: "request-invalid",
        githubFeaturesEnabled: true,
      },
    });
  });

  test("disables GitHub features when gh auth is unavailable", async () => {
    const messages: unknown[] = [];
    const github = {
      invalidate: vi.fn(),
      isAuthenticated: vi.fn().mockResolvedValue(false),
      getPullRequestTimeline: vi.fn(),
    };
    const session = createSessionForTest({ github, messages });

    await session.handleMessage({
      type: "pull_request_timeline_request",
      cwd: "/tmp/repo",
      prNumber: 42,
      repoOwner: "getpaseo",
      repoName: "paseo",
      requestId: "request-3",
    });

    expect(github.getPullRequestTimeline).not.toHaveBeenCalled();
    expect(messages).toContainEqual({
      type: "pull_request_timeline_response",
      payload: {
        cwd: "/tmp/repo",
        prNumber: 42,
        items: [],
        truncated: false,
        error: {
          kind: "unknown",
          message: "GitHub CLI is unavailable or not authenticated",
        },
        requestId: "request-3",
        githubFeaturesEnabled: false,
      },
    });
  });

  test("emits GitHub check details responses", async () => {
    const messages: unknown[] = [];
    const checkDetailRequests: Array<{
      cwd: string;
      repoOwner: string;
      repoName: string;
      checkRunId: number;
      workflowRunId?: number;
    }> = [];
    const checkDetails: CheckDetails = {
      checkRunId: 12345,
      workflowRunId: 456,
      name: "server-tests",
      status: "completed",
      conclusion: "failure",
      url: "https://github.com/getpaseo/paseo/actions/runs/456/job/789",
      detailsUrl: "https://github.com/getpaseo/paseo/actions/runs/456/job/789",
      output: { title: "Tests failed", summary: "1 failure", text: "Assertion failed" },
      annotations: [],
      failedJobs: [],
      truncated: false,
    };
    const github: Partial<ForgeService> = {
      invalidate() {},
      async isAuthenticated() {
        return true;
      },
      async getCheckDetails(request) {
        checkDetailRequests.push({
          cwd: request.cwd,
          repoOwner: request.repoOwner,
          repoName: request.repoName,
          checkRunId: request.checkRunId,
          workflowRunId: request.workflowRunId,
        });
        return checkDetails;
      },
    };
    const session = createSessionForTest({ github, messages });

    await session.handleMessage({
      type: "checkout.forge.get_check_details.request",
      cwd: "/tmp/repo",
      repoOwner: "getpaseo",
      repoName: "paseo",
      checkRunId: 12345,
      workflowRunId: 456,
      requestId: "request-check-details",
    });

    expect(checkDetailRequests).toEqual([
      {
        cwd: "/tmp/repo",
        repoOwner: "getpaseo",
        repoName: "paseo",
        checkRunId: 12345,
        workflowRunId: 456,
      },
    ]);

    expect(messages).toContainEqual({
      type: "checkout.forge.get_check_details.response",
      payload: {
        cwd: "/tmp/repo",
        success: true,
        details: {
          checkRunId: 12345,
          workflowRunId: 456,
          name: "server-tests",
          status: "completed",
          conclusion: "failure",
          url: "https://github.com/getpaseo/paseo/actions/runs/456/job/789",
          detailsUrl: "https://github.com/getpaseo/paseo/actions/runs/456/job/789",
          output: { title: "Tests failed", summary: "1 failure", text: "Assertion failed" },
          annotations: [],
          failedJobs: [],
          truncated: false,
        },
        error: null,
        requestId: "request-check-details",
      },
    });
  });
});

describe("schedule dispatch routing", () => {
  // Each schedule/* type must reach its domain handler. The injected service stub
  // is unstubbed, so every handler's own try/catch emits its domain rpc_error code.
  // handleMessage receives already-parsed messages, so these fixtures only need to
  // satisfy the TS union here — zod parsing happens upstream at the transport.
  const routingCases: Array<{ msg: SessionInboundMessage; code: string }> = [
    {
      msg: {
        type: "schedule/create",
        requestId: "rt-sched-create",
        prompt: "p",
        cadence: { type: "every", everyMs: 1000 },
        target: { type: "agent", agentId: "00000000-0000-0000-0000-000000000000" },
      },
      code: "schedule_request_failed",
    },
    { msg: { type: "schedule/list", requestId: "rt-sched-list" }, code: "schedule_request_failed" },
    {
      msg: { type: "schedule/inspect", requestId: "rt-sched-inspect", scheduleId: "s1" },
      code: "schedule_request_failed",
    },
    {
      msg: { type: "schedule/logs", requestId: "rt-sched-logs", scheduleId: "s1" },
      code: "schedule_request_failed",
    },
    {
      msg: { type: "schedule/pause", requestId: "rt-sched-pause", scheduleId: "s1" },
      code: "schedule_request_failed",
    },
    {
      msg: { type: "schedule/resume", requestId: "rt-sched-resume", scheduleId: "s1" },
      code: "schedule_request_failed",
    },
    {
      msg: { type: "schedule/delete", requestId: "rt-sched-delete", scheduleId: "s1" },
      code: "schedule_request_failed",
    },
    {
      msg: { type: "schedule/run-once", requestId: "rt-sched-run-once", scheduleId: "s1" },
      code: "schedule_request_failed",
    },
    {
      msg: { type: "schedule/update", requestId: "rt-sched-update", scheduleId: "s1", name: "new" },
      code: "schedule_request_failed",
    },
  ];

  test.each(routingCases)("routes $msg.type to its domain handler", async ({ msg, code }) => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({ messages });

    await session.handleMessage(msg);

    const routed = messages
      .filter(
        (m): m is Extract<SessionOutboundMessage, { type: "rpc_error" }> => m.type === "rpc_error",
      )
      .find((m) => m.payload.requestId === msg.requestId);
    expect(routed, `${msg.type} did not route to a handler (silent no-op)`).toBeDefined();
    expect(routed?.payload.code).toBe(code);
  });
});

test("replaces a capable session's complete viewed timeline set", async () => {
  const messages: SessionOutboundMessage[] = [];
  const session = createSessionForTest({ messages });
  session.updateClientCapabilities({ selective_agent_timeline: true });

  await session.handleMessage({
    type: "agent.timeline.set_subscription.request",
    agentIds: ["agent-b", "agent-a", "agent-a"],
    requestId: "timeline-subscription-1",
  });

  expect(messages).toEqual([
    {
      type: "agent.timeline.set_subscription.response",
      payload: {
        agentIds: ["agent-a", "agent-b"],
        requestId: "timeline-subscription-1",
      },
    },
  ]);
});

test("acknowledges a timeline subscription only to its socket source", async () => {
  const messages: SessionOutboundMessage[] = [];
  const targetedMessages: Array<{ source: object; message: SessionOutboundMessage }> = [];
  const session = createSessionForTest({ messages, targetedMessages });
  const capableSocket = {};
  session.updateClientCapabilities({ selective_agent_timeline: true }, capableSocket);

  await session.handleMessage(
    {
      type: "agent.timeline.set_subscription.request",
      agentIds: ["agent-a"],
      requestId: "timeline-subscription-targeted",
    },
    capableSocket,
  );

  expect(messages).toEqual([]);
  expect(targetedMessages).toEqual([
    {
      source: capableSocket,
      message: {
        type: "agent.timeline.set_subscription.response",
        payload: {
          agentIds: ["agent-a"],
          requestId: "timeline-subscription-targeted",
          subscriptionId: expect.any(String),
        },
      },
    },
  ]);
});

test("unions viewed timelines across socket sources and removes detached sources", async () => {
  const messages: SessionOutboundMessage[] = [];
  const agentEventListeners: Array<(event: AgentManagerEvent) => void> = [];
  const session = createSessionForTest({
    messages,
    agentManager: {
      getAgent: (id: string) => ({ id, internal: false }),
      subscribe: vi.fn((listener: (event: AgentManagerEvent) => void) => {
        agentEventListeners.push(listener);
        return () => {};
      }),
    },
  });
  session.updateClientCapabilities({ selective_agent_timeline: true });
  const firstSocket = {};
  const secondSocket = {};
  session.updateClientCapabilities({ selective_agent_timeline: true }, firstSocket);
  session.updateClientCapabilities({ selective_agent_timeline: true }, secondSocket);

  await session.handleMessage(
    {
      type: "agent.timeline.set_subscription.request",
      agentIds: ["agent-a"],
      requestId: "timeline-subscription-a",
    },
    firstSocket,
  );
  await session.handleMessage(
    {
      type: "agent.timeline.set_subscription.request",
      agentIds: ["agent-b"],
      requestId: "timeline-subscription-b",
    },
    secondSocket,
  );
  messages.length = 0;

  if (agentEventListeners.length === 0) throw new Error("Agent event listener was not installed");
  const forward = (event: AgentManagerEvent) => {
    for (const listener of agentEventListeners) listener(event);
  };
  forward({
    type: "agent_stream",
    agentId: "agent-a",
    event: {
      type: "timeline",
      provider: "mock",
      item: { type: "assistant_message", messageId: "message-a", text: "A" },
    },
  });
  forward({
    type: "agent_stream",
    agentId: "agent-b",
    event: {
      type: "timeline",
      provider: "mock",
      item: { type: "assistant_message", messageId: "message-b", text: "B" },
    },
  });
  expect(messages.filter((message) => message.type === "agent_stream")).toHaveLength(2);

  const legacySocket = {};
  session.updateClientCapabilities(null, legacySocket);
  expect(session.supportsForSource(CLIENT_CAPS.selectiveAgentTimeline, legacySocket)).toBe(false);
  expect(session.supportsForSource(CLIENT_CAPS.selectiveAgentTimeline, firstSocket)).toBe(true);
  messages.length = 0;
  forward({
    type: "agent_stream",
    agentId: "agent-not-viewed",
    event: {
      type: "timeline",
      provider: "mock",
      item: { type: "assistant_message", messageId: "message-legacy", text: "legacy" },
    },
  });
  expect(messages.some((message) => message.type === "agent_stream")).toBe(true);

  session.clearAgentTimelineSubscription(legacySocket);

  session.clearAgentTimelineSubscription(firstSocket);
  messages.length = 0;
  forward({
    type: "agent_stream",
    agentId: "agent-a",
    event: {
      type: "timeline",
      provider: "mock",
      item: { type: "assistant_message", messageId: "message-a-2", text: "detached A" },
    },
  });
  forward({
    type: "agent_stream",
    agentId: "agent-b",
    event: {
      type: "timeline",
      provider: "mock",
      item: { type: "assistant_message", messageId: "message-b-2", text: "retained B" },
    },
  });
  expect(
    messages.flatMap((message) =>
      message.type === "agent_stream" ? [message.payload.agentId] : [],
    ),
  ).toEqual(["agent-b"]);
});

test("keeps selective delivery scoped per socket when a retained session also has a legacy socket", async () => {
  const messages: SessionOutboundMessage[] = [];
  const targetedMessages: Array<{ source: object; message: SessionOutboundMessage }> = [];
  const agentEventListeners: Array<(event: AgentManagerEvent) => void> = [];
  const session = createSessionForTest({
    messages,
    targetedMessages,
    agentManager: {
      getAgent: (id: string) => ({ id, internal: false }),
      subscribe: vi.fn((listener: (event: AgentManagerEvent) => void) => {
        agentEventListeners.push(listener);
        return () => {};
      }),
    },
  });
  const legacySocket = {};
  const selectiveSocket = {};
  session.updateClientCapabilities(null, legacySocket);
  session.updateClientCapabilities({ selective_agent_timeline: true }, selectiveSocket);
  await session.handleMessage(
    {
      type: "agent.timeline.set_subscription.request",
      agentIds: ["viewed-agent"],
      requestId: "timeline-subscription-selective",
    },
    selectiveSocket,
  );
  targetedMessages.length = 0;

  const listener = agentEventListeners[0];
  if (!listener) throw new Error("Agent event listener was not installed");
  listener({
    type: "agent_stream",
    agentId: "not-viewed-agent",
    event: {
      type: "timeline",
      provider: "mock",
      item: { type: "assistant_message", messageId: "message-global", text: "global" },
    },
  });

  expect(messages).toEqual([]);
  expect(targetedMessages).toEqual([
    {
      source: legacySocket,
      message: expect.objectContaining({
        type: "agent_stream",
        payload: expect.objectContaining({ agentId: "not-viewed-agent" }),
      }),
    },
  ]);
});

test("sends project updates only to capable sockets in a retained session", async () => {
  const messages: SessionOutboundMessage[] = [];
  const targetedMessages: Array<{ source: object; message: SessionOutboundMessage }> = [];
  const session = createSessionForTest({ messages, targetedMessages });
  const legacySocket = {};
  const capableSocket = {};
  session.updateClientCapabilities(null, legacySocket);
  session.updateClientCapabilities({ [CLIENT_CAPS.projectUpdates]: true }, capableSocket);

  await session.emitProjectUpdate({
    kind: "upsert",
    project: createPersistedProjectRecord({
      projectId: "project-capable-socket",
      rootPath: "/tmp/project-capable-socket",
      kind: "git",
      displayName: "project-capable-socket",
      createdAt: "2026-07-17T00:00:00.000Z",
      updatedAt: "2026-07-17T00:00:00.000Z",
    }),
  });

  expect(messages).toEqual([]);
  expect(targetedMessages).toEqual([
    {
      source: capableSocket,
      message: expect.objectContaining({
        type: "project.update",
        payload: expect.objectContaining({ kind: "upsert" }),
      }),
    },
  ]);
});

test("project.list returns every active project descriptor", async () => {
  const messages: SessionOutboundMessage[] = [];
  const active = createPersistedProjectRecord({
    projectId: "project-active",
    projectKey: "remote:github.com/acme/app",
    rootPath: "/tmp/project-active",
    kind: "git",
    displayName: "acme/app",
    createdAt: "2026-07-17T00:00:00.000Z",
    updatedAt: "2026-07-17T00:00:00.000Z",
  });
  const archived = createPersistedProjectRecord({
    projectId: "project-archived",
    rootPath: "/tmp/project-archived",
    kind: "non_git",
    displayName: "archived",
    createdAt: "2026-07-17T00:00:00.000Z",
    updatedAt: "2026-07-17T00:00:00.000Z",
    archivedAt: "2026-07-18T00:00:00.000Z",
  });
  const session = createSessionForTest({
    messages,
    projectRegistry: { list: vi.fn().mockResolvedValue([active, archived]) },
  });

  await session.handleMessage({ type: "project.list.request", requestId: "projects-1" });

  expect(messages).toEqual([
    {
      type: "project.list.response",
      payload: {
        requestId: "projects-1",
        projects: [
          {
            projectId: "project-active",
            projectKey: "remote:github.com/acme/app",
            projectDisplayName: "acme/app",
            projectCustomName: null,
            projectCustomIconRevision: null,
            projectIconRevision: "automatic:none:v1",
            projectRootPath: "/tmp/project-active",
            projectKind: "git",
          },
        ],
      },
    },
  ]);
});

describe("agent config setters", () => {
  function liveAgentManager(overrides: { [K in keyof SessionOptions["agentManager"]]?: unknown }): {
    [K in keyof SessionOptions["agentManager"]]?: unknown;
  } {
    return {
      waitForAgentClose: vi.fn().mockResolvedValue(undefined),
      getAgent: vi.fn(() => ({ id: "agent-1" })),
      waitForProviderSwitchUnlessAborted: vi.fn(async () => undefined),
      ...overrides,
    };
  }

  test("set_agent_mode_request: success emits accepted response carrying the notice", async () => {
    const messages: SessionOutboundMessage[] = [];
    const notice = { type: "info", message: "Switched to plan mode" } as const;
    const session = createSessionForTest({
      messages,
      agentManager: liveAgentManager({ applyAgentConfig: vi.fn().mockResolvedValue(notice) }),
    });

    await session.handleMessage({
      type: "set_agent_mode_request",
      agentId: "agent-1",
      modeId: "plan",
      requestId: "req-mode-ok",
    });

    expect(messages).toEqual([
      {
        type: "set_agent_mode_response",
        payload: {
          requestId: "req-mode-ok",
          agentId: "agent-1",
          accepted: true,
          error: null,
          notice,
        },
      },
    ]);
  });

  test("set_agent_mode_request: failure emits the activity_log error frame before the rejected response", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      agentManager: liveAgentManager({
        applyAgentConfig: vi.fn().mockRejectedValue(new Error("mode boom")),
      }),
    });

    await session.handleMessage({
      type: "set_agent_mode_request",
      agentId: "agent-1",
      modeId: "plan",
      requestId: "req-mode-err",
    });

    expect(messages.map((m) => m.type)).toEqual(["activity_log", "set_agent_mode_response"]);
    expect(messages[0]).toEqual({
      type: "activity_log",
      payload: {
        id: expect.any(String),
        timestamp: expect.any(Date),
        type: "error",
        content: "Failed to set agent mode: mode boom",
      },
    });
    expect(messages[1]).toEqual({
      type: "set_agent_mode_response",
      payload: {
        requestId: "req-mode-err",
        agentId: "agent-1",
        accepted: false,
        error: "mode boom",
      },
    });
  });

  test("set_agent_model_request: success emits accepted response with no notice", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      agentManager: liveAgentManager({ applyAgentConfig: vi.fn().mockResolvedValue(null) }),
    });

    await session.handleMessage({
      type: "set_agent_model_request",
      agentId: "agent-1",
      modelId: "claude-opus-4-8",
      requestId: "req-model-ok",
    });

    expect(messages).toEqual([
      {
        type: "set_agent_model_response",
        payload: { requestId: "req-model-ok", agentId: "agent-1", accepted: true, error: null },
      },
    ]);
  });

  test("set_agent_model_request: failure emits the activity_log error frame before the rejected response", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      agentManager: liveAgentManager({
        applyAgentConfig: vi.fn().mockRejectedValue(new Error("model boom")),
      }),
    });

    await session.handleMessage({
      type: "set_agent_model_request",
      agentId: "agent-1",
      modelId: "claude-opus-4-8",
      requestId: "req-model-err",
    });

    expect(messages.map((m) => m.type)).toEqual(["activity_log", "set_agent_model_response"]);
    expect(messages[0]).toEqual({
      type: "activity_log",
      payload: {
        id: expect.any(String),
        timestamp: expect.any(Date),
        type: "error",
        content: "Failed to set agent model: model boom",
      },
    });
    expect(messages[1]).toEqual({
      type: "set_agent_model_response",
      payload: {
        requestId: "req-model-err",
        agentId: "agent-1",
        accepted: false,
        error: "model boom",
      },
    });
  });

  test("set_agent_feature_request: success emits accepted response with no notice", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      agentManager: liveAgentManager({ applyAgentConfig: vi.fn().mockResolvedValue(null) }),
    });

    await session.handleMessage({
      type: "set_agent_feature_request",
      agentId: "agent-1",
      featureId: "web_search",
      value: true,
      requestId: "req-feature-ok",
    });

    expect(messages).toEqual([
      {
        type: "set_agent_feature_response",
        payload: { requestId: "req-feature-ok", agentId: "agent-1", accepted: true, error: null },
      },
    ]);
  });

  test("set_agent_feature_request: failure emits the activity_log error frame before the rejected response", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      agentManager: liveAgentManager({
        applyAgentConfig: vi.fn().mockRejectedValue(new Error("feature boom")),
      }),
    });

    await session.handleMessage({
      type: "set_agent_feature_request",
      agentId: "agent-1",
      featureId: "web_search",
      value: true,
      requestId: "req-feature-err",
    });

    expect(messages.map((m) => m.type)).toEqual(["activity_log", "set_agent_feature_response"]);
    expect(messages[0]).toEqual({
      type: "activity_log",
      payload: {
        id: expect.any(String),
        timestamp: expect.any(Date),
        type: "error",
        content: "Failed to set agent feature: feature boom",
      },
    });
    expect(messages[1]).toEqual({
      type: "set_agent_feature_response",
      payload: {
        requestId: "req-feature-err",
        agentId: "agent-1",
        accepted: false,
        error: "feature boom",
      },
    });
  });

  test("set_agent_thinking_request: success emits accepted response carrying the notice", async () => {
    const messages: SessionOutboundMessage[] = [];
    const notice = { type: "warning", message: "Thinking budget reduced" } as const;
    const session = createSessionForTest({
      messages,
      agentManager: liveAgentManager({ applyAgentConfig: vi.fn().mockResolvedValue(notice) }),
    });

    await session.handleMessage({
      type: "set_agent_thinking_request",
      agentId: "agent-1",
      thinkingOptionId: "high",
      requestId: "req-thinking-ok",
    });

    expect(messages).toEqual([
      {
        type: "set_agent_thinking_response",
        payload: {
          requestId: "req-thinking-ok",
          agentId: "agent-1",
          accepted: true,
          error: null,
          notice,
        },
      },
    ]);
  });

  test("set_agent_thinking_request: failure emits the activity_log error frame before the rejected response", async () => {
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      agentManager: liveAgentManager({
        applyAgentConfig: vi.fn().mockRejectedValue(new Error("thinking boom")),
      }),
    });

    await session.handleMessage({
      type: "set_agent_thinking_request",
      agentId: "agent-1",
      thinkingOptionId: "high",
      requestId: "req-thinking-err",
    });

    expect(messages.map((m) => m.type)).toEqual(["activity_log", "set_agent_thinking_response"]);
    expect(messages[0]).toEqual({
      type: "activity_log",
      payload: {
        id: expect.any(String),
        timestamp: expect.any(Date),
        type: "error",
        content: "Failed to set agent thinking option: thinking boom",
      },
    });
    expect(messages[1]).toEqual({
      type: "set_agent_thinking_response",
      payload: {
        requestId: "req-thinking-err",
        agentId: "agent-1",
        accepted: false,
        error: "thinking boom",
      },
    });
  });
});

test("provider snapshots preserve versionless visibility while capabilities update independently", async () => {
  const messages: SessionOutboundMessage[] = [];
  const { manager } = createProviderSnapshotManagerStub();
  manager.getSnapshot = () =>
    createProviderSnapshot([
      {
        provider: "codex",
        status: "ready",
        enabled: true,
        modes: [{ id: "default", label: "Default", icon: "Sparkles" }],
      },
      { provider: "plugin-provider", status: "ready", enabled: true },
    ]);
  const session = createSessionForTest({ messages, providerSnapshotManager: manager });
  const source = {};
  session.updateClientCapabilities(null, source);
  const read = async () => {
    messages.length = 0;
    await session.handleMessage(
      {
        type: "get_providers_snapshot_request",
        requestId: "visibility",
      },
      source,
    );
    return findByType(messages, "get_providers_snapshot_response")!.payload;
  };
  const versionless = await read();
  expect(versionless.entries.map((entry) => entry.provider)).toEqual(["codex"]);
  expect(versionless.entries[0]!.modes![0]!.icon).toBe("ShieldCheck");
  session.updateClientCapabilities(
    {
      [CLIENT_CAPS.customModeIcons]: true,
      [CLIENT_CAPS.providerSnapshotReferences]: true,
    },
    source,
  );
  const iconsOnly = await read();
  expect(iconsOnly.entries.map((entry) => entry.provider)).toEqual(["codex"]);
  expect(iconsOnly.entries[0]!.modes![0]!.icon).toBe("Sparkles");
  expect(iconsOnly.snapshotHash).toBeUndefined();
  session.updateClientCapabilities(
    { [CLIENT_CAPS.customModeIcons]: true, [CLIENT_CAPS.providerSnapshotReferences]: true },
    source,
    "0.1.45",
  );
  expect((await read()).entries.map((entry) => entry.provider)).toEqual([
    "codex",
    "plugin-provider",
  ]);
  session.updateClientCapabilities(
    {
      [CLIENT_CAPS.compactProviderSnapshots]: true,
      [CLIENT_CAPS.providerSnapshotReferences]: true,
    },
    source,
    "0.1.45",
  );
  const references = await read();
  expect(references.entries).toEqual([]);
  expect(references.compactSnapshot!.entries.map((entry) => entry.provider)).toEqual([
    "codex",
    "plugin-provider",
  ]);
  expect(references.compactSnapshot!.entries[0]!.modes![0]!.icon).toBe("ShieldCheck");
});

test("a failing direct source observes fire-and-forget file replies without unhandled rejections", async () => {
  const root = mkdtempSync(join(tmpdir(), "session-send-failure-"));
  writeFileSync(join(root, "readme.txt"), "source reply");
  let attempts = 0;
  const unhandled: unknown[] = [];
  const collect = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", collect);
  const session = createSessionForTest({
    sendToSource: async () => {
      attempts++;
      throw new Error("Physical source closed during send");
    },
  });
  try {
    const source = {};
    session.updateClientCapabilities(null, source);
    await session.handleMessage(
      {
        type: "file_explorer_request",
        requestId: "direct-file",
        cwd: root,
        path: "readme.txt",
        mode: "file",
        acceptBinary: false,
      },
      source,
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    expect(attempts).toBeGreaterThan(0);
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", collect);
    await session.cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});

test("answers an agent background work list request", async () => {
  const messages: SessionOutboundMessage[] = [];
  const session = createSessionForTest({
    messages,
    permissions: ["workspace.read", "workspace.write"],
    agentManager: {
      waitForAgentClose: vi.fn().mockResolvedValue(undefined),
      getAgent: vi.fn(() => ({ id: "agent-a" })),
      getAgentBackgroundWorkSummary: () => ({ count: 1 }),
      listAgentBackgroundWork: vi.fn(() => [
        {
          id: "bash-1",
          kind: "shell",
          description: "sleep 20",
          canStop: true,
          stopToken: "provider-token",
          startedAt: "2026-10-06T10:00:00.000Z",
        },
      ]),
    },
  });

  await session.handleMessage({
    type: "agent.background_work.list.request",
    agentId: "agent-a",
    requestId: "list-1",
  });

  expect(messages).toContainEqual({
    type: "agent.background_work.list.response",
    payload: {
      requestId: "list-1",
      agentId: "agent-a",
      items: [
        {
          id: "bash-1",
          kind: "shell",
          description: "sleep 20",
          canStop: true,
          stopToken: "provider-token",
          startedAt: "2026-10-06T10:00:00.000Z",
        },
      ],
      error: null,
    },
  });
});

const heartbeatBackgroundWork = {
  id: "heartbeat:heartbeat-a",
  kind: "heartbeat",
  description: "Check progress",
  startedAt: "2026-10-06T10:00:00.000Z",
  canStop: true,
  stopToken: "heartbeat-token",
};

const changeRequestBackgroundWork = {
  id: "daemon:change-request-watch:https://github.com/owner/repo/pull/42",
  kind: "monitor",
  description: "owner/repo #42",
  startedAt: heartbeatBackgroundWork.startedAt,
  canStop: true,
  stopToken: "watch-token",
};

test.each([
  { permissions: ["workspace.read"], canStop: false },
  { permissions: ["workspace.read", "automation.manage"], canStop: false },
  { permissions: ["workspace.read", "workspace.write"], canStop: false },
  { permissions: ["workspace.read", "hub.execute", "automation.manage"], canStop: true },
] satisfies Array<{ permissions: DaemonPermission[]; canStop: boolean }>)(
  "filters dormant daemon controls for $permissions on list and update",
  async ({ permissions, canStop }) => {
    const messages: SessionOutboundMessage[] = [];
    const inventory = [heartbeatBackgroundWork, changeRequestBackgroundWork];
    let listener: ((event: AgentManagerEvent) => void) | undefined;
    const record = createStoredAgentRecord({ id: "agent-a", cwd: "/tmp/repo" });
    const session = createSessionForTest({
      messages,
      permissions,
      agentManager: {
        getAgent: () => undefined,
        getAgentBackgroundWorkSummary: () => ({ count: inventory.length }),
        listAgentBackgroundWork: () => inventory,
        subscribe: (callback: (event: AgentManagerEvent) => void) => {
          listener = callback;
          return () => {};
        },
      },
      agentStorage: { get: async () => record },
    });
    await session.handleMessage({
      type: "session.events.set_subscription.request",
      requestId: "subscribe-heartbeat",
      events: ["agent.background_work.update"],
    });
    await session.handleMessage({
      type: "agent.background_work.list.request",
      requestId: "list-heartbeat",
      agentId: record.id,
    });
    if (!listener) throw new Error("Agent event listener was not installed");
    listener({
      type: "background_work",
      agentId: record.id,
      items: inventory,
    });

    const items = canStop
      ? inventory
      : inventory.map(({ canStop: _canStop, stopToken: _token, ...item }) => item);
    expect(findByType(messages, "agent.background_work.list.response")?.payload).toEqual({
      requestId: "list-heartbeat",
      agentId: record.id,
      items,
      error: null,
    });
    await expect
      .poll(() => findByType(messages, "agent.background_work.update")?.payload)
      .toEqual({ agentId: record.id, items });

    await session.cleanup();
  },
);

test("publishes the current dormant inventory when an older update waits on storage", async () => {
  const messages: SessionOutboundMessage[] = [];
  const record = createStoredAgentRecord({ id: "agent-a", cwd: "/tmp/repo" });
  const pendingRecord = deferred<StoredAgentRecord>();
  let firstRead = true;
  let listener: ((event: AgentManagerEvent) => void) | undefined;
  let items = [heartbeatBackgroundWork];
  const session = createSessionForTest({
    messages,
    agentManager: {
      getAgent: () => null,
      getAgentBackgroundWorkSummary: () => (items.length ? { count: items.length } : undefined),
      listAgentBackgroundWork: () => items,
      subscribe: (callback: (event: AgentManagerEvent) => void) => {
        listener = callback;
        return () => {};
      },
    },
    agentStorage: {
      get: async () => {
        if (!firstRead) return record;
        firstRead = false;
        return pendingRecord.promise;
      },
    },
  });
  await session.handleMessage({
    type: "session.events.set_subscription.request",
    requestId: "subscribe-delayed-inventory",
    events: ["agent.background_work.update"],
  });

  if (!listener) throw new Error("Agent event listener was not installed");
  listener({ type: "background_work", agentId: record.id, items });
  items = [];
  listener({ type: "background_work", agentId: record.id, items });
  await expect
    .poll(() => findByType(messages, "agent.background_work.update")?.payload.items)
    .toEqual([]);

  pendingRecord.resolve(record);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const updates = messages.filter((message) => message.type === "agent.background_work.update");
  expect(updates.every((message) => message.payload.items.length === 0)).toBe(true);
  await session.cleanup();
});

test("passes the automation grant to the dormant background work stop operation", async () => {
  const messages: SessionOutboundMessage[] = [];
  const stops: Parameters<SessionOptions["agentManager"]["stopAgentBackgroundWork"]>[0][] = [];
  const record = createStoredAgentRecord({ id: "agent-a", cwd: "/tmp/repo" });
  const session = createSessionForTest({
    messages,
    permissions: ["workspace.read", "automation.manage"],
    agentManager: {
      getAgent: () => undefined,
      stopAgentBackgroundWork: async (
        request: Parameters<SessionOptions["agentManager"]["stopAgentBackgroundWork"]>[0],
      ) => {
        stops.push(request);
      },
    },
    agentStorage: { get: async () => record },
  });
  const request = {
    type: "agent.background_work.stop.request",
    requestId: "stop-heartbeat",
    agentId: record.id,
    itemId: heartbeatBackgroundWork.id,
    stopToken: heartbeatBackgroundWork.stopToken,
  } as const;
  await session.handleMessage({ ...request, requestId: "stop-heartbeat-read-only" });
  expect(findByType(messages, "rpc_error")?.payload.code).toBe("access_denied");
  session.setPermissions(["workspace.read", "workspace.write"]);
  await session.handleMessage(request);
  session.setPermissions(["workspace.read", "workspace.write", "automation.manage"]);
  await session.handleMessage({ ...request, requestId: "stop-heartbeat-owner" });

  const { agentId, itemId, stopToken } = request;
  expect(stops).toEqual([
    { agentId, itemId, stopToken, canManageAutomation: false },
    { agentId, itemId, stopToken, canManageAutomation: true },
  ]);
  expect(findByType(messages, "agent.background_work.stop.response")?.payload.error).toBeNull();
  await session.cleanup();
});

function createStoredAgentSessionFixture(options: {
  records: StoredAgentRecord[];
  workspaceId: string;
  projectId: string;
  displayName?: string;
  projectName?: string;
  agentManager?: SessionForTestOptions["agentManager"];
}) {
  const { records, workspaceId, projectId } = options;
  const first = records[0];
  const messages: SessionOutboundMessage[] = [];
  const storedById = new Map(records.map((record) => [record.id, record]));
  const workspace = createPersistedWorkspaceRecord({
    workspaceId,
    projectId,
    cwd: first.cwd,
    kind: "directory",
    displayName: options.displayName ?? "Workspace",
    createdAt: first.createdAt,
    updatedAt: first.updatedAt,
  });
  const project = createPersistedProjectRecord({
    projectId: workspace.projectId,
    rootPath: workspace.cwd,
    kind: "non_git",
    displayName: options.projectName ?? "Project",
    createdAt: first.createdAt,
    updatedAt: first.updatedAt,
  });
  const providers = createProviderSnapshotManagerStub();
  providers.listRegisteredProviderIds.mockReturnValue([
    ...new Set(records.map((record) => record.provider)),
  ]);
  const session = createSessionForTest({
    messages,
    providerSnapshotManager: providers.manager,
    permissions: ["workspace.read"],
    agentManager: {
      getAgent: () => undefined,
      ...options.agentManager,
    },
    agentStorage: {
      get: async (agentId: string) => storedById.get(agentId) ?? null,
      records: () => [...storedById.values()],
      // Tests here ask for agents by their full ID.
      listIdsByPrefix: async (agentId: string) => (storedById.has(agentId) ? [agentId] : []),
    },
    workspaceRegistry: { get: async () => workspace },
    projectRegistry: { get: async () => project },
  });
  return { messages, session };
}

test("projects dormant heartbeat counts in directory snapshots and live updates", async () => {
  let listener: ((event: AgentManagerEvent) => void) | undefined;
  let count = 1;
  const record = createStoredAgentRecord({
    id: "agent-a",
    workspaceId: "workspace-a",
    cwd: "/tmp/repo",
  });
  const { messages, session } = createStoredAgentSessionFixture({
    records: [record],
    workspaceId: "workspace-a",
    projectId: "project-a",
    agentManager: {
      getAgentBackgroundWorkSummary: () => (count ? { count } : undefined),
      subscribe: (callback: (event: AgentManagerEvent) => void) => {
        listener = callback;
        return () => {};
      },
    },
  });

  await session.handleMessage({
    type: "fetch_agents_request",
    requestId: "list-heartbeat-agents",
    subscribe: { subscriptionId: "heartbeat-agents" },
  });
  expect(findByType(messages, "fetch_agents_response")?.payload.entries).toMatchObject([
    { agent: { id: record.id, backgroundWork: { count: 1 } } },
  ]);

  if (!listener) throw new Error("Agent event listener was not installed");
  count = 0;
  listener({ type: "background_work", agentId: record.id, items: [] });
  await expect
    .poll(() => findByType(messages, "agent_update")?.payload)
    .toMatchObject({
      kind: "upsert",
      agent: { id: record.id },
    });
  const update = findByType(messages, "agent_update")?.payload;
  expect(update?.kind === "upsert" && update.agent.backgroundWork).toBeUndefined();
  await session.cleanup();
});

test("reports an unavailable inventory for a stored agent without loading it", async () => {
  const messages: SessionOutboundMessage[] = [];
  const loadAgentFromRecord = vi.fn();
  const createAgent = vi.fn();
  const listAgentBackgroundWork = vi.fn(() => []);
  const session = createSessionForTest({
    messages,
    agentManager: {
      waitForAgentClose: vi.fn().mockResolvedValue(undefined),
      getAgent: () => undefined,
      getRegisteredProviderIds: vi.fn(() => ["claude"]),
      loadAgentFromRecord,
      createAgent,
      listAgentBackgroundWork,
    },
    agentStorage: {
      get: vi.fn().mockResolvedValue(
        createStoredAgentRecord({
          id: "agent-a",
          cwd: "/tmp/repo",
          provider: "claude",
          persistence: { provider: "claude", sessionId: "session-a" },
        }),
      ),
    },
  });

  await session.handleMessage({
    type: "agent.background_work.list.request",
    agentId: "agent-a",
    requestId: "list-stored",
  });

  expect(messages).toContainEqual({
    type: "agent.background_work.list.response",
    payload: {
      requestId: "list-stored",
      agentId: "agent-a",
      items: [],
      error: "Background work inventory is unavailable",
    },
  });
  expect(loadAgentFromRecord).not.toHaveBeenCalled();
  expect(createAgent).not.toHaveBeenCalled();
  expect(listAgentBackgroundWork).not.toHaveBeenCalled();
});

test.each([
  {
    name: "an archived agent",
    record: createStoredAgentRecord({
      id: "agent-a",
      cwd: "/tmp/repo",
      archivedAt: "2026-10-06T10:00:00.000Z",
    }),
    error: "Agent is archived: agent-a",
  },
  { name: "an unknown agent", record: undefined, error: "Unknown agent 'agent-a'" },
  {
    name: "an internal agent",
    record: createStoredAgentRecord({ id: "agent-a", cwd: "/tmp/repo", internal: true }),
    error: "Unknown agent 'agent-a'",
  },
])("rejects background work control and updates for $name that is not loaded", async (scenario) => {
  const messages: SessionOutboundMessage[] = [];
  let listener: ((event: AgentManagerEvent) => void) | undefined;
  const session = createSessionForTest({
    messages,
    agentManager: {
      waitForAgentClose: vi.fn().mockResolvedValue(undefined),
      getAgent: () => undefined,
      getRegisteredProviderIds: vi.fn(() => ["codex"]),
      loadAgentFromRecord: vi.fn(),
      createAgent: vi.fn(),
      subscribe: (callback: (event: AgentManagerEvent) => void) => {
        listener = callback;
        return () => {};
      },
    },
    agentStorage: { get: vi.fn().mockResolvedValue(scenario.record) },
  });

  await session.handleMessage({
    type: "session.events.set_subscription.request",
    requestId: "subscribe-background-work",
    events: ["agent.background_work.update"],
  });
  await session.handleMessage({
    type: "agent.background_work.list.request",
    agentId: "agent-a",
    requestId: "list-rejected",
  });

  await session.handleMessage({
    type: "agent.background_work.stop.request",
    requestId: "stop-rejected",
    agentId: "agent-a",
    itemId: heartbeatBackgroundWork.id,
    stopToken: heartbeatBackgroundWork.stopToken,
  });
  if (!listener) throw new Error("Agent event listener was not installed");
  listener({ type: "background_work", agentId: "agent-a", items: [heartbeatBackgroundWork] });
  await new Promise<void>((resolve) => setImmediate(resolve));

  expect(messages).toContainEqual({
    type: "agent.background_work.list.response",
    payload: { requestId: "list-rejected", agentId: "agent-a", items: [], error: scenario.error },
  });
  expect(findByType(messages, "agent.background_work.stop.response")?.payload.error).toBe(
    scenario.error,
  );
  expect(findByType(messages, "agent.background_work.update")).toBeUndefined();
  await session.cleanup();
});

test("never pushes background work to an old app", async () => {
  const messages: SessionOutboundMessage[] = [];
  const targetedMessages: Array<{ source: object; message: SessionOutboundMessage }> = [];
  const agentEventListeners: Array<(event: AgentManagerEvent) => void> = [];
  const session = createSessionForTest({
    messages,
    targetedMessages,
    agentManager: {
      getAgent: vi.fn(() => undefined),
      subscribe: vi.fn((listener: (event: AgentManagerEvent) => void) => {
        agentEventListeners.push(listener);
        return () => {};
      }),
    },
    agentStorage: { get: async () => createStoredAgentRecord({ id: "agent-a", cwd: "/tmp/repo" }) },
  });
  // provider_subagents makes subagent updates flow to this legacy socket, so the
  // manager listener is installed for it.
  const legacySocket = {};
  session.updateClientCapabilities({ provider_subagents: true }, legacySocket);
  const listener = agentEventListeners[0];
  if (!listener) throw new Error("Agent event listener was not installed");

  listener({
    type: "background_work",
    agentId: "agent-a",
    items: [
      { id: "bash-1", kind: "shell", description: null, startedAt: "2026-10-06T10:00:00.000Z" },
    ],
  });

  await new Promise<void>((resolve) => setImmediate(resolve));
  const pushed = [...messages, ...targetedMessages.map((entry) => entry.message)];
  expect(pushed.some((message) => message.type === "agent.background_work.update")).toBe(false);
});

test("pushes background work only to clients that subscribed to it", async () => {
  const messages: SessionOutboundMessage[] = [];
  const agentEventListeners: Array<(event: AgentManagerEvent) => void> = [];
  const event: AgentManagerEvent = {
    type: "background_work",
    agentId: "agent-a",
    items: [
      { id: "bash-1", kind: "shell", description: null, startedAt: "2026-10-06T10:00:00.000Z" },
    ],
  };
  const session = createSessionForTest({
    messages,
    agentManager: {
      getAgent: vi.fn(() => undefined),
      getAgentBackgroundWorkSummary: () => ({ count: event.items.length }),
      listAgentBackgroundWork: () => event.items,
      subscribe: vi.fn((listener: (event: AgentManagerEvent) => void) => {
        agentEventListeners.push(listener);
        return () => {};
      }),
    },
    agentStorage: { get: async () => createStoredAgentRecord({ id: "agent-a", cwd: "/tmp/repo" }) },
  });
  const forward = () => {
    for (const listener of agentEventListeners) listener(event);
  };

  // Subscribe to an unrelated event so the manager listener is installed, then prove
  // a client that did not ask for background work never receives it.
  await session.handleMessage({
    type: "session.events.set_subscription.request",
    requestId: "events-1",
    events: ["agent.provider_subagents.update"],
  });
  if (agentEventListeners.length === 0) throw new Error("Agent event listener was not installed");
  forward();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(messages.some((message) => message.type === "agent.background_work.update")).toBe(false);

  await session.handleMessage({
    type: "session.events.set_subscription.request",
    requestId: "events-2",
    events: ["agent.background_work.update"],
  });
  messages.length = 0;

  forward();

  await expect
    .poll(() => messages)
    .toContainEqual(
      expect.objectContaining({
        type: "agent.background_work.update",
        payload: expect.objectContaining({ agentId: "agent-a", items: event.items }),
      }),
    );
});

test("does not publish internal agents' background work to subscribed clients", async () => {
  const messages: SessionOutboundMessage[] = [];
  let listener: ((event: AgentManagerEvent) => void) | undefined;
  const session = createSessionForTest({
    messages,
    agentManager: {
      getAgent: () => ({ id: "internal-agent", internal: true }) as never,
      subscribe: (callback: (event: AgentManagerEvent) => void) => {
        listener = callback;
        return () => {};
      },
    },
  });
  await session.handleMessage({
    type: "session.events.set_subscription.request",
    requestId: "subscribe-internal-background",
    events: ["agent.background_work.update"],
  });
  messages.length = 0;
  if (!listener) throw new Error("Agent event listener was not installed");
  listener({
    type: "background_work",
    agentId: "internal-agent",
    items: [
      { id: "work", kind: "shell", description: "private", startedAt: "2026-10-06T10:00:00.000Z" },
    ],
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(messages.some((message) => message.type === "agent.background_work.update")).toBe(false);
});

test("deduplicates repeated command names in list_commands_response for drafts", async () => {
  const duplicateCommands = [
    {
      name: "goal",
      description: "Run until goal is finished",
      argumentHint: "",
      kind: "command" as const,
    },
    {
      name: "plan",
      description: "Plan carefully before executing a task.",
      argumentHint: "",
      kind: "command" as const,
    },
    {
      name: "plan",
      description: "Local plan skill description",
      argumentHint: "",
      kind: "skill" as const,
    },
  ];
  const expected = [duplicateCommands[0], duplicateCommands[1]];

  const draftMessages: SessionOutboundMessage[] = [];
  const draftSession = createSessionForTest({
    messages: draftMessages,
    agentManager: {
      getAgent: () => undefined,
      listDraftCommands: async () => duplicateCommands,
    },
    agentStorage: { get: async () => null },
  });
  await draftSession.handleMessage({
    type: "list_commands_request",
    agentId: "draft-1",
    requestId: "req-draft",
    draftConfig: { provider: "antigravity", cwd: "/tmp/repo" },
  });
  expect(findByType(draftMessages, "list_commands_response")).toMatchObject({
    payload: {
      agentId: "draft-1",
      requestId: "req-draft",
      error: null,
      commands: expected,
    },
  });
});

async function createRealSessionCommandsHarness(options?: {
  onBeforeClose?: () => Promise<void>;
  timelineBackend?: DeferredTimelineBackend;
}) {
  const [
    { randomUUID },
    { createTestLogger },
    { AgentManager },
    { TestAgentStorage },
    { AgentTimeline },
    { createTestAgentClient },
    { seedCommittedProviderSwitch },
  ] = await Promise.all([
    import("node:crypto"),
    import("../test-utils/test-logger.js"),
    import("./agent/agent-manager.js"),
    import("./test-utils/agent-storage.js"),
    import("./agent/timeline/index.js"),
    import("./test-utils/fake-agent-client.js"),
    import("./agent/test-utils/agent-loading.js"),
  ]);
  const workdir = mkdtempSync(join(tmpdir(), "session-commands-e2e-"));
  const logger = createTestLogger();
  const storage = new TestAgentStorage(join(workdir, "agents"), logger);
  const timeline = new AgentTimeline(options?.timelineBackend);
  const claudeCommands = [
    { name: "plan", description: "Plan", argumentHint: "", kind: "command" as const },
  ];
  const codexCommands = [
    {
      name: "codex-only",
      description: "Codex command",
      argumentHint: "",
      kind: "command" as const,
    },
  ];

  function createCommandsClient(
    provider: "claude" | "codex" | "opencode",
    commands: typeof claudeCommands | "unsupported",
  ) {
    let resumes = 0;
    let listCalls = 0;
    const client = createTestAgentClient(provider, {
      commands,
      beforeResumeSession: async () => {
        resumes += 1;
      },
      closeSession: options?.onBeforeClose,
      onListCommands: ({ resumePurpose }) => {
        if (resumePurpose === "history") {
          throw new Error("listCommands must never run on a history-only session");
        }
        listCalls += 1;
      },
    });
    return {
      client,
      getResumes: () => resumes,
      getListCalls: () => listCalls,
    };
  }

  const claude = createCommandsClient("claude", claudeCommands);
  const codex = createCommandsClient("codex", codexCommands);
  const opencode = createCommandsClient("opencode", "unsupported");
  const manager = new AgentManager({
    clients: { claude: claude.client, codex: codex.client, opencode: opencode.client },
    registry: storage,
    timeline,
    logger,
  });
  const messages: SessionOutboundMessage[] = [];
  const session = createSessionForTest({
    messages,
    realAgentManager: manager,
    realAgentStorage: storage,
  });
  const cleanup = async () => {
    for (const agent of manager.listAgents()) {
      await manager.closeAgent(agent.id).catch(() => undefined);
    }
    rmSync(workdir, { recursive: true, force: true });
  };
  return {
    randomUUID,
    workdir,
    storage,
    timeline,
    manager,
    session,
    messages,
    claude,
    codex,
    opencode,
    claudeCommands,
    codexCommands,
    seedCommittedProviderSwitch,
    cleanup,
  };
}

test("legacy pre-upgrade record wakes once through real manager and storage and serves persisted commands thereafter", async () => {
  const h = await createRealSessionCommandsHarness();
  try {
    const legacyId = h.randomUUID();
    await h.storage.upsert(
      createStoredAgentRecord({
        id: legacyId,
        cwd: h.workdir,
        provider: "claude",
        lastStatus: "closed",
        persistence: { provider: "claude", sessionId: "session-legacy-real" },
      }),
    );
    await h.session.handleMessage({
      type: "list_commands_request",
      agentId: legacyId,
      requestId: "req-legacy-real-1",
    });
    expect(h.claude.getResumes()).toBe(1);
    expect(
      h.messages.find(
        (m) => m.type === "list_commands_response" && m.payload.requestId === "req-legacy-real-1",
      ),
    ).toMatchObject({ payload: { commands: h.claudeCommands, error: null } });
    expect((await h.storage.get(legacyId))?.lastCommands).toEqual(h.claudeCommands);
    await h.manager.closeAgent(legacyId);
    await h.session.handleMessage({
      type: "list_commands_request",
      agentId: legacyId,
      requestId: "req-legacy-real-2",
    });
    expect(h.claude.getResumes()).toBe(1);
    expect(
      h.messages.find(
        (m) => m.type === "list_commands_response" && m.payload.requestId === "req-legacy-real-2",
      ),
    ).toMatchObject({ payload: { commands: h.claudeCommands, error: null } });
  } finally {
    await h.cleanup();
  }
});

test("unsupported provider persists null on first request and returns empty list with zero wake afterwards", async () => {
  const h = await createRealSessionCommandsHarness();
  try {
    const unsupportedId = h.randomUUID();
    await h.storage.upsert(
      createStoredAgentRecord({
        id: unsupportedId,
        cwd: h.workdir,
        provider: "opencode",
        lastStatus: "closed",
        persistence: { provider: "opencode", sessionId: "session-unsupported-real" },
      }),
    );
    await h.session.handleMessage({
      type: "list_commands_request",
      agentId: unsupportedId,
      requestId: "req-unsup-1",
    });
    expect(h.opencode.getResumes()).toBe(1);
    expect((await h.storage.get(unsupportedId))?.lastCommands).toBeNull();
    expect(
      h.messages.find(
        (m) => m.type === "list_commands_response" && m.payload.requestId === "req-unsup-1",
      ),
    ).toMatchObject({
      payload: { commands: [], error: "Agent does not support listing commands" },
    });
    await h.manager.closeAgent(unsupportedId);
    await h.session.handleMessage({
      type: "list_commands_request",
      agentId: unsupportedId,
      requestId: "req-unsup-2",
    });
    expect(h.opencode.getResumes()).toBe(1);
    expect(
      h.messages.find(
        (m) => m.type === "list_commands_response" && m.payload.requestId === "req-unsup-2",
      ),
    ).toMatchObject({ payload: { commands: [], error: null } });
  } finally {
    await h.cleanup();
  }
});

test("reload and resume report the stored row count without reading the whole history", async () => {
  const backend = new DeferredTimelineBackend();
  const h = await createRealSessionCommandsHarness({ timelineBackend: backend });
  try {
    const agent = await h.manager.createAgent(
      { provider: "claude", cwd: h.workdir },
      h.randomUUID(),
      { workspaceId: undefined },
    );
    await h.manager.runAgent(agent.id, "Say hello", { clientMessageId: "hello" });
    const stored = await h.manager.fetchTimeline(agent.id, { limit: 0 });
    expect(stored.rows).toHaveLength(2);
    const persistence = h.manager.getAgent(agent.id)!.persistence!;
    const readsBefore = backend.fullHistoryReads;

    await h.session.handleMessage({
      type: "refresh_agent_request",
      agentId: agent.id,
      requestId: "req-reload",
    });
    await h.session.handleMessage({
      type: "resume_agent_request",
      handle: persistence,
      requestId: "req-resume",
    });

    const replies = h.messages.flatMap((message) =>
      message.type === "status" ? [message.payload] : [],
    );
    expect(replies).toMatchObject([
      { status: "agent_refreshed", requestId: "req-reload", timelineSize: 2 },
      // Resume by handle opens a new agent holding the fake provider's replay.
      { status: "agent_resumed", requestId: "req-resume", timelineSize: 1 },
    ]);
    expect(backend.fullHistoryReads).toBe(readsBefore);
  } finally {
    await h.cleanup();
  }
});

test("committed provider switch crash reconciles before trusting stored commands", async () => {
  const h = await createRealSessionCommandsHarness();
  try {
    const switchedId = h.randomUUID();
    await h.storage.upsert(
      createStoredAgentRecord({
        id: switchedId,
        cwd: h.workdir,
        provider: "claude",
        lastStatus: "closed",
        persistence: { provider: "claude", sessionId: "session-claude-old" },
        lastCommands: h.claudeCommands,
      }),
    );
    await h.seedCommittedProviderSwitch({
      timeline: h.timeline,
      agentId: switchedId,
      messageId: "msg-switch-crash-cmd",
      fromProvider: "claude",
      fromSessionId: "session-claude-old",
      toProvider: "codex",
      toSessionId: "session-codex-new",
      toModeId: "auto",
    });
    await h.session.handleMessage({
      type: "list_commands_request",
      agentId: switchedId,
      requestId: "req-switch-crash",
    });
    expect(h.codex.getResumes()).toBe(1);
    expect(
      h.messages.find(
        (m) => m.type === "list_commands_response" && m.payload.requestId === "req-switch-crash",
      ),
    ).toMatchObject({ payload: { commands: h.codexCommands, error: null } });
    expect((await h.storage.get(switchedId))?.provider).toBe("codex");
    expect((await h.storage.get(switchedId))?.lastCommands).toEqual(h.codexCommands);
  } finally {
    await h.cleanup();
  }
});

test("legacy resident history-only session upgrades to interactive before listing commands", async () => {
  const h = await createRealSessionCommandsHarness();
  try {
    const historyId = h.randomUUID();
    const historyCwd = join(h.workdir, "missing-then-restored");
    await h.storage.upsert(
      createStoredAgentRecord({
        id: historyId,
        cwd: historyCwd,
        provider: "claude",
        lastStatus: "closed",
        persistence: { provider: "claude", sessionId: "session-history-upgrade" },
      }),
    );
    await h.manager.resumeAgentFromPersistence(
      { provider: "claude", sessionId: "session-history-upgrade" },
      { cwd: historyCwd },
      historyId,
      undefined,
      { purpose: "history" },
    );
    mkdirSync(historyCwd, { recursive: true });
    const listCallsBefore = h.claude.getListCalls();
    const resumesBefore = h.claude.getResumes();
    await h.session.handleMessage({
      type: "list_commands_request",
      agentId: historyId,
      requestId: "req-history-upgrade",
    });
    expect(h.claude.getResumes()).toBe(resumesBefore + 1);
    expect(h.claude.getListCalls()).toBe(listCallsBefore + 1);
    expect((await h.storage.get(historyId))?.lastCommands).toEqual(h.claudeCommands);
    expect(
      h.messages.find(
        (m) => m.type === "list_commands_response" && m.payload.requestId === "req-history-upgrade",
      ),
    ).toMatchObject({ payload: { commands: h.claudeCommands, error: null } });
  } finally {
    await h.cleanup();
  }
});

test("serves resident history-only session from persisted lastCommands without waking or calling listCommands", async () => {
  const h = await createRealSessionCommandsHarness();
  try {
    const historyId = h.randomUUID();
    const historyCwd = join(h.workdir, "missing-history-dir");
    const persistedCommands = [
      ...h.claudeCommands,
      { name: "plan", description: "Duplicate", argumentHint: "", kind: "command" as const },
    ];
    await h.storage.upsert(
      createStoredAgentRecord({
        id: historyId,
        cwd: historyCwd,
        provider: "claude",
        lastStatus: "closed",
        persistence: { provider: "claude", sessionId: "session-history-cached" },
        lastCommands: persistedCommands,
      }),
    );
    await h.manager.resumeAgentFromPersistence(
      { provider: "claude", sessionId: "session-history-cached" },
      { cwd: historyCwd },
      historyId,
      undefined,
      { purpose: "history" },
    );
    const listCallsBefore = h.claude.getListCalls();
    const resumesBefore = h.claude.getResumes();
    await h.session.handleMessage({
      type: "list_commands_request",
      agentId: historyId,
      requestId: "req-history-cached",
    });
    expect(h.claude.getListCalls()).toBe(listCallsBefore);
    expect(h.claude.getResumes()).toBe(resumesBefore);
    expect(
      h.messages.find(
        (m) => m.type === "list_commands_response" && m.payload.requestId === "req-history-cached",
      ),
    ).toMatchObject({ payload: { commands: h.claudeCommands, error: null } });
  } finally {
    await h.cleanup();
  }
});

test("list_commands_request during an in-flight close falls back to persisted commands instead of throwing", async () => {
  const closeEntered = deferred<void>();
  const closeGate = deferred<void>();
  const h = await createRealSessionCommandsHarness({
    onBeforeClose: async () => {
      closeEntered.resolve();
      await closeGate.promise;
    },
  });
  try {
    const created = await h.manager.createAgent({ provider: "claude", cwd: h.workdir }, undefined, {
      workspaceId: undefined,
    });
    expect(await h.manager.queryLiveAgentCommands(created.id)).toEqual({
      kind: "commands",
      commands: h.claudeCommands,
    });
    const listCallsBeforeClose = h.claude.getListCalls();
    const closePromise = h.manager.closeAgent(created.id);
    await closeEntered.promise;

    const listPromise = h.session.handleMessage({
      type: "list_commands_request",
      agentId: created.id,
      requestId: "req-during-close",
    });
    closeGate.resolve();
    await Promise.all([closePromise, listPromise]);

    expect(h.claude.getListCalls()).toBe(listCallsBeforeClose);
    expect(h.claude.getResumes()).toBe(0);
    expect(
      h.messages.find(
        (m) => m.type === "list_commands_response" && m.payload.requestId === "req-during-close",
      ),
    ).toMatchObject({ payload: { commands: h.claudeCommands, error: null } });
  } finally {
    closeGate.resolve();
    await h.cleanup();
  }
});

test("archived agent returns empty commands with zero wake even with lastCommands undefined", async () => {
  const record = createStoredAgentRecord({
    id: "archived-commands-agent",
    cwd: "/tmp/repo",
    provider: "claude",
    archivedAt: "2026-01-01T00:00:00.000Z",
    persistence: { provider: "claude", sessionId: "session-archived" },
  });
  const loadAgentFromRecord = vi.fn();
  const queryLiveAgentCommands = vi.fn(async () => ({
    kind: "commands" as const,
    commands: [{ name: "should-not-run", description: "Nope", argumentHint: "" }],
  }));
  const messages: SessionOutboundMessage[] = [];
  const session = createSessionForTest({
    messages,
    agentManager: {
      getAgent: () => undefined,
      getRegisteredProviderIds: () => ["claude"],
      queryLiveAgentCommands,
      loadAgentFromRecord,
    },
    agentStorage: { get: async () => record },
  });

  await session.handleMessage({
    type: "list_commands_request",
    agentId: "archived-commands-agent",
    requestId: "req-archived",
  });

  expect(findByType(messages, "list_commands_response")).toMatchObject({
    payload: {
      agentId: "archived-commands-agent",
      requestId: "req-archived",
      commands: [],
      error: "Agent not found: archived-commands-agent",
    },
  });
  expect(queryLiveAgentCommands).not.toHaveBeenCalled();
  expect(loadAgentFromRecord).not.toHaveBeenCalled();
});

test("a chat whose row is stored before the subscribe answer is told it is behind", async () => {
  const backend = new ObservedHeadBackend();
  const { workdir, manager, session, messages, cleanup } = await createRealSessionCommandsHarness({
    timelineBackend: backend,
  });
  onTestFinished(cleanup);
  const source = {};
  session.updateClientCapabilities(
    { [CLIENT_CAPS.ownedSubscriptions]: true, [CLIENT_CAPS.selectiveAgentTimeline]: true },
    source,
  );
  const cursors: Record<string, { epoch: string; seq: number }> = {};
  for (let index = 0; index < 2; index += 1) {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {});
    const { epoch, seq } = await manager.appendTimelineItem(agent.id, {
      type: "assistant_message",
      text: "Already on screen",
    });
    cursors[agent.id] = { epoch, seq };
  }
  messages.length = 0;

  // The second chat is being compared when the first, already compared, stores a row.
  const compared: string[] = [];
  backend.beforeHead = async (agentId) => {
    compared.push(agentId);
    if (compared.length !== 2) return;
    await manager.appendTimelineItem(compared[0], {
      type: "assistant_message",
      text: "Stored before the answer",
    });
  };
  await session.handleMessage(
    {
      type: "agent.timeline.set_subscription.request",
      requestId: "subscribe",
      agentIds: Object.keys(cursors),
      cursors,
    },
    source,
  );

  const [missed, unchanged] = compared;
  const delivered = messages.filter(
    (message) =>
      message.type === "agent_stream" ||
      message.type === "agent.timeline.set_subscription.response",
  );
  // The client learns the subscription's ID from the answer, so it drops the row sent before it.
  expect(delivered).toEqual([
    expect.objectContaining({
      type: "agent_stream",
      payload: expect.objectContaining({ agentId: missed, seq: cursors[missed].seq + 1 }),
    }),
    expect.objectContaining({
      type: "agent.timeline.set_subscription.response",
      payload: expect.objectContaining({
        timelines: { [missed]: "behind", [unchanged]: "current" },
        agents: { [unchanged]: expect.objectContaining({ id: unchanged }) },
      }),
    }),
  ]);
});

/** Runs a callback before each read of a chat's position. */
class ObservedHeadBackend extends DeferredTimelineBackend {
  beforeHead: (agentId: string) => Promise<void> = async () => {};
  override async head(scope: TimelineScope): Promise<TimelineHead | null> {
    await this.beforeHead(scope.agentId);
    return super.head(scope);
  }
}

describe("non-agent activeTurnBehavior queue in Session", () => {
  test("queues behind a running turn, preserves title/mode/attachments/dedup, and dispatches unwrapped", async () => {
    const receiptDir = mkdtempSync(join(tmpdir(), "paseo-session-queue-"));
    let running = true;
    const listeners = new Set<(id: string) => void>();
    const dispatched: Array<{
      prompt: unknown;
      sessionMode?: string;
      clearPendingPermissions: boolean;
      idleOnly: boolean;
    }> = [];
    const setTitles: Array<[string, string]> = [];
    const agentMessages = createAgentMessageDelivery({
      store: createMemoryAgentMessageQueueStore(),
      paseoHome: receiptDir,
      isRunning: () => running,
      canSteer: () => true,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      dispatch: async (request) => {
        dispatched.push({
          prompt: request.prompt,
          sessionMode: request.sessionMode,
          clearPendingPermissions: request.clearPendingPermissions,
          idleOnly: request.idleOnly,
        });
        return { disposition: "turn_started", started: Promise.resolve() };
      },
      onError: (error) => {
        throw error;
      },
    });
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      agentMessages,
      messageReceipts: createTestMessageReceipts(receiptDir),
      paseoHome: receiptDir,
      agentManager: {
        waitForAgentClose: async () => undefined,
        getAgent: (id: string) =>
          id === "agent-1"
            ? ({
                id: "agent-1",
                provider: "claude",
                cwd: receiptDir,
                lifecycle: running ? "running" : "idle",
                status: running ? "running" : "idle",
                activeTurnId: running ? "turn-1" : null,
                activeForegroundTurnId: running ? "turn-1" : null,
                activeTurnStartedAt: running ? new Date("2026-12-02T12:00:00.000Z") : null,
                createdAt: new Date("2026-12-02T12:00:00.000Z"),
                updatedAt: new Date("2026-12-02T12:00:05.000Z"),
                lastUserMessageAt: new Date("2026-12-02T12:00:00.000Z"),
                config: { provider: "claude", cwd: receiptDir, title: null },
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
                pendingPermissions: new Map(),
                persistence: null,
                labels: {},
                attention: { requiresAttention: false },
                internal: false,
                background: false,
              } as never)
            : undefined,
        updateAgentMetadata: async (id: string, { title }: { title: string }) => {
          setTitles.push([id, title]);
        },
      },
      agentStorage: {
        get: async (id: string) =>
          id === "agent-1"
            ? ({ id: "agent-1", title: null, lastUserMessageAt: null } as never)
            : null,
      },
    });

    try {
      await session.handleMessage({
        type: "send_agent_message_request",
        requestId: "req-1",
        agentId: "agent-1",
        text: "Approve decision D4",
        messageId: "msg-d4",
        sessionMode: "plan",
        activeTurnBehavior: "queue",
        images: [{ data: "aW1n", mimeType: "image/png" }],
      });

      expect(findByType(messages, "send_agent_message_response")).toMatchObject({
        payload: {
          requestId: "req-1",
          agentId: "agent-1",
          accepted: true,
          deliveryStatus: "queued",
          activeTurnBehavior: "queue",
          messageId: "msg-d4",
          error: null,
        },
      });
      expect(dispatched).toEqual([]);
      expect(setTitles).toEqual([["agent-1", "Approve decision D4"]]);

      // Finish the active turn so the queued non-agent message dispatches.
      running = false;
      for (const listener of listeners) listener("agent-1");
      await expect.poll(() => dispatched.length).toBe(1);

      expect(dispatched[0]).toEqual({
        prompt: [
          { type: "text", text: "Approve decision D4" },
          { type: "image", data: "aW1n", mimeType: "image/png" },
          {
            type: "text",
            mimeType: "text/plain",
            contextKind: "image_paths",
            text: expect.stringMatching(
              /^<paseo-image-paths>\nOriginal image paths \(in order\):\n1\. .+uploads.+\n<\/paseo-image-paths>$/,
            ),
          },
        ],
        sessionMode: "plan",
        clearPendingPermissions: false,
        idleOnly: true,
      });

      // Replaying the same messageId deduplicates without dispatching a second turn.
      messages.length = 0;
      await session.handleMessage({
        type: "send_agent_message_request",
        requestId: "req-2",
        agentId: "agent-1",
        text: "Approve decision D4",
        messageId: "msg-d4",
        sessionMode: "plan",
        activeTurnBehavior: "queue",
        images: [{ data: "aW1n", mimeType: "image/png" }],
      });
      expect(findByType(messages, "send_agent_message_response")).toMatchObject({
        payload: {
          requestId: "req-2",
          agentId: "agent-1",
          accepted: true,
          error: null,
        },
      });
      expect(dispatched).toHaveLength(1);
    } finally {
      await agentMessages.close();
      rmSync(receiptDir, { recursive: true, force: true });
    }
  });

  test("retries of compound provider switches carrying inline images share the same fingerprint", async () => {
    const receiptDir = mkdtempSync(join(tmpdir(), "paseo-session-switch-img-"));
    let running = true;
    const listeners = new Set<(id: string) => void>();
    const dispatched: Array<{ prompt: unknown; providerSwitch?: unknown }> = [];
    const messageReceipts = createTestMessageReceipts(receiptDir);
    const agentMessages = createAgentMessageDelivery({
      store: createMemoryAgentMessageQueueStore(),
      paseoHome: receiptDir,
      isRunning: () => running,
      canSteer: () => true,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      dispatch: async (request) => {
        request.admit();
        dispatched.push({
          prompt: request.prompt,
          providerSwitch: request.providerSwitch,
        });
        return { disposition: "turn_started", started: Promise.resolve() };
      },
      onDelivered: async ({ recipientId, id, fingerprint }) => {
        if (fingerprint) {
          await messageReceipts.complete({ agentId: recipientId, messageId: id, fingerprint });
        }
      },
      onError: (error) => {
        throw error;
      },
    });
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      agentMessages,
      messageReceipts,
      paseoHome: receiptDir,
      agentManager: {
        waitForAgentClose: async () => undefined,
        getAgent: (id: string) =>
          id === "agent-1"
            ? ({
                id: "agent-1",
                provider: "claude",
                cwd: receiptDir,
                lifecycle: running ? "running" : "idle",
                status: running ? "running" : "idle",
                activeTurnId: running ? "turn-1" : null,
                activeForegroundTurnId: running ? "turn-1" : null,
                activeTurnStartedAt: running ? new Date("2026-12-02T12:00:00.000Z") : null,
                createdAt: new Date("2026-12-02T12:00:00.000Z"),
                updatedAt: new Date("2026-12-02T12:00:05.000Z"),
                lastUserMessageAt: new Date("2026-12-02T12:00:00.000Z"),
                config: { provider: "claude", cwd: receiptDir, title: null },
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
                pendingPermissions: new Map(),
                persistence: null,
                labels: {},
                attention: { requiresAttention: false },
                internal: false,
                background: false,
              } as never)
            : undefined,
        updateAgentMetadata: async () => undefined,
      },
      agentStorage: {
        get: async (id: string) =>
          id === "agent-1"
            ? ({ id: "agent-1", title: null, lastUserMessageAt: null } as never)
            : null,
      },
    });

    try {
      await session.handleMessage({
        type: "agent.provider.switch.request",
        requestId: "req-switch-1",
        agentId: "agent-1",
        provider: "codex",
        text: "Switch with screenshot",
        messageId: "msg-switch-img",
        activeTurnBehavior: "queue",
        images: [{ data: "aW1n", mimeType: "image/png" }],
      });
      expect(findByType(messages, "agent.provider.switch.response")).toMatchObject({
        payload: {
          requestId: "req-switch-1",
          agentId: "agent-1",
          accepted: true,
          deliveryStatus: "queued",
          messageId: "msg-switch-img",
          error: null,
        },
      });

      // Retrying with identical inline bytes and messageId deduplicates despite a fresh upload path.
      messages.length = 0;
      await session.handleMessage({
        type: "agent.provider.switch.request",
        requestId: "req-switch-2",
        agentId: "agent-1",
        provider: "codex",
        text: "Switch with screenshot",
        messageId: "msg-switch-img",
        activeTurnBehavior: "queue",
        images: [{ data: "aW1n", mimeType: "image/png" }],
      });
      expect(findByType(messages, "agent.provider.switch.response")).toMatchObject({
        payload: {
          requestId: "req-switch-2",
          agentId: "agent-1",
          accepted: true,
          deliveryStatus: "queued",
          messageId: "msg-switch-img",
          error: null,
        },
      });

      running = false;
      for (const listener of listeners) listener("agent-1");
      await expect.poll(() => dispatched.length).toBe(1);
      expect(dispatched[0]).toMatchObject({
        providerSwitch: { provider: "codex" },
        prompt: [
          { type: "text", text: "Switch with screenshot" },
          { type: "image", data: "aW1n", mimeType: "image/png" },
          {
            type: "text",
            mimeType: "text/plain",
            contextKind: "image_paths",
            text: expect.stringMatching(
              /^<paseo-image-paths>\nOriginal image paths \(in order\):\n1\. .+uploads.+\n<\/paseo-image-paths>$/,
            ),
          },
        ],
      });

      // Reusing the same messageId with different inline image bytes still conflicts.
      messages.length = 0;
      await session.handleMessage({
        type: "agent.provider.switch.request",
        requestId: "req-switch-conflict",
        agentId: "agent-1",
        provider: "codex",
        text: "Switch with screenshot",
        messageId: "msg-switch-img",
        activeTurnBehavior: "queue",
        images: [{ data: "ZGlmZg==", mimeType: "image/png" }],
      });
      expect(findByType(messages, "agent.provider.switch.response")).toMatchObject({
        payload: {
          requestId: "req-switch-conflict",
          agentId: "agent-1",
          accepted: false,
        },
      });
      expect(dispatched).toHaveLength(1);
    } finally {
      await agentMessages.close();
      rmSync(receiptDir, { recursive: true, force: true });
    }
  });
});

describe("agent.queue RPCs and live updates in Session", () => {
  test("lists queued items with mapped senders and attachments, and rejects unknown or archived agents", async () => {
    const receiptDir = mkdtempSync(join(tmpdir(), "paseo-queue-list-"));
    const listeners = new Set<(id: string) => void>();
    const agentMessages = createAgentMessageDelivery({
      store: createMemoryAgentMessageQueueStore(),
      paseoHome: receiptDir,
      isRunning: () => true,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      dispatch: async () => ({ disposition: "turn_started", started: Promise.resolve() }),
      onError: (error) => {
        throw error;
      },
    });
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      agentMessages,
      messageReceipts: createTestMessageReceipts(receiptDir),
      paseoHome: receiptDir,
      agentManager: {
        getAgent: (id: string) => {
          if (id === "agent-1") {
            return { id: "agent-1", status: "running", config: { title: "Recipient" } } as never;
          }
          if (id === "internal-1") {
            return { id: "internal-1", internal: true, status: "running", config: {} } as never;
          }
          return undefined;
        },
      },
      agentStorage: {
        get: async (id: string) => {
          if (id === "agent-1") return { id: "agent-1", title: "Recipient" } as never;
          if (id === "archived-1") {
            return { id: "archived-1", archivedAt: "2026-11-30T00:00:00.000Z" } as never;
          }
          if (id === "internal-1") return { id: "internal-1", internal: true } as never;
          return null;
        },
      },
    });

    try {
      const attachment = {
        type: "text" as const,
        fileName: "notes.txt",
        mimeType: "text/plain",
        content: "hello",
      };
      await agentMessages.enqueue({
        recipientId: "agent-1",
        messageId: "m-user",
        text: "Human follow-up",
        attachments: [attachment],
        activeTurnBehavior: "queue",
      });
      await agentMessages.enqueue({
        recipientId: "agent-1",
        messageId: "m-agent",
        text: "Worker reply",
        source: { kind: "agent-message", agentId: "worker-1", serverId: "srv-2", title: "Worker" },
        activeTurnBehavior: "queue",
      });
      await agentMessages.enqueue({
        recipientId: "agent-1",
        messageId: "m-notify",
        text: "Finished",
        source: {
          kind: "agent-notification",
          agentId: "worker-2",
          title: "Helper",
          event: "finished",
        },
        activeTurnBehavior: "queue",
      });
      await agentMessages.enqueue({
        recipientId: "agent-1",
        messageId: "m-cr",
        text: "CI failed",
        source: { kind: "change-request-update", url: "https://github.com/org/repo/pull/7" },
        activeTurnBehavior: "queue",
      });

      await session.handleMessage({
        type: "agent.queue.sync.request",
        requestId: "req-list",
        args: { agentId: "agent-1" },
      });

      const listResponse = findByType(messages, "agent.queue.sync.response");
      expect(listResponse?.payload).toMatchObject({
        requestId: "req-list",
        sync: { mode: "snapshot", epoch: expect.any(String), headSeq: 5, reason: "no_cursor" },
        error: null,
        snapshot: {
          meta: { held: false },
          items: [
            {
              seq: expect.any(Number),
              value: {
                id: "m-user",
                seq: 1,
                text: "Human follow-up",
                attachments: [attachment],
                sender: { kind: "user" },
                held: false,
                state: "queued",
              },
            },
            {
              seq: expect.any(Number),
              value: {
                id: "m-agent",
                seq: 2,
                text: "Worker reply",
                sender: {
                  kind: "agent_message",
                  agentId: "worker-1",
                  serverId: "srv-2",
                  title: "Worker",
                },
                held: false,
                state: "queued",
              },
            },
            {
              seq: expect.any(Number),
              value: {
                id: "m-notify",
                seq: 3,
                text: "Finished",
                sender: {
                  kind: "agent_notification",
                  agentId: "worker-2",
                  title: "Helper",
                  event: "finished",
                },
                held: false,
                state: "queued",
              },
            },
            {
              seq: expect.any(Number),
              value: {
                id: "m-cr",
                seq: 4,
                text: "CI failed",
                sender: {
                  kind: "change_request_update",
                  url: "https://github.com/org/repo/pull/7",
                },
                held: false,
                state: "queued",
              },
            },
          ],
        },
      });
      expect("attachments" in listResponse!.payload.snapshot!.items[1]!.value).toBe(false);

      for (const [index, badId] of ["missing-1", "internal-1", "archived-1"].entries()) {
        messages.length = 0;
        await session.handleMessage({
          type: "agent.queue.sync.request",
          requestId: `bad-${index}`,
          args: { agentId: badId },
        });
        expect(findByType(messages, "agent.queue.sync.response")?.payload).toEqual({
          requestId: `bad-${index}`,
          error: expect.any(String),
          errorCode: "not_found",
        });
      }
    } finally {
      await session.cleanup();
      await agentMessages.close();
      rmSync(receiptDir, { recursive: true, force: true });
    }
  });

  test("withdraws queued messages cleanly, distinguishes not_found and already_dispatching, and suppresses AbortError logs", async () => {
    const receiptDir = mkdtempSync(join(tmpdir(), "paseo-queue-withdraw-"));
    let running = true;
    const inFlight = deferred<"turn_started">();
    const agentMessages = createAgentMessageDelivery({
      store: createMemoryAgentMessageQueueStore(),
      paseoHome: receiptDir,
      isRunning: () => running,
      canSteer: () => true,
      dispatch: async () => ({ disposition: await inFlight.promise, started: Promise.resolve() }),
      onError: (error) => {
        throw error;
      },
    });
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      agentMessages,
      messageReceipts: createTestMessageReceipts(receiptDir),
      paseoHome: receiptDir,
      agentManager: {
        waitForAgentClose: async () => undefined,
        updateAgentMetadata: async () => {},
        getAgent: (id: string) =>
          id === "agent-1"
            ? ({ id: "agent-1", status: "running", config: { title: "Agent 1" } } as never)
            : undefined,
      },
      agentStorage: {
        get: async (id: string) => (id === "agent-1" ? ({ id: "agent-1" } as never) : null),
      },
    });

    try {
      await session.handleMessage({
        type: "send_agent_message_request",
        requestId: "send-1",
        agentId: "agent-1",
        text: "Withdraw me",
        activeTurnBehavior: "queue",
      });
      const sendResponse = findByType(messages, "send_agent_message_response");
      const generatedId = sendResponse?.payload.messageId;
      expect(typeof generatedId).toBe("string");

      messages.length = 0;
      await session.handleMessage({
        type: "agent.queue.withdraw.request",
        requestId: "withdraw-1",
        agentId: "agent-1",
        messageId: generatedId!,
      });
      expect(findByType(messages, "agent.queue.withdraw.response")?.payload).toMatchObject({
        requestId: "withdraw-1",
        agentId: "agent-1",
        messageId: generatedId,
        withdrawn: true,
        item: {
          id: generatedId,
          text: "Withdraw me",
          sender: { kind: "user" },
        },
        reason: null,
        error: null,
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(findByType(messages, "activity_log")).toBeUndefined();

      messages.length = 0;
      await session.handleMessage({
        type: "agent.queue.withdraw.request",
        requestId: "withdraw-missing",
        agentId: "agent-1",
        messageId: generatedId!,
      });
      expect(findByType(messages, "agent.queue.withdraw.response")?.payload).toEqual({
        requestId: "withdraw-missing",
        agentId: "agent-1",
        messageId: generatedId,
        withdrawn: false,
        item: null,
        reason: "not_found",
        error: null,
      });

      const dispatching = agentMessages.enqueue({
        recipientId: "agent-1",
        messageId: "m-dispatching",
        text: "Going out",
        activeTurnBehavior: "interrupt",
      });
      await expect
        .poll(async () => (await agentMessages.list("agent-1")).items[0]?.state)
        .toBe("dispatching");

      messages.length = 0;
      await session.handleMessage({
        type: "agent.queue.withdraw.request",
        requestId: "withdraw-busy",
        agentId: "agent-1",
        messageId: "m-dispatching",
      });
      expect(findByType(messages, "agent.queue.withdraw.response")?.payload).toEqual({
        requestId: "withdraw-busy",
        agentId: "agent-1",
        messageId: "m-dispatching",
        withdrawn: false,
        item: null,
        reason: "already_dispatching",
        error: null,
      });

      inFlight.resolve("turn_started");
      await dispatching;
      await expect.poll(async () => (await agentMessages.list("agent-1")).items.length).toBe(0);
    } finally {
      running = false;
      inFlight.resolve("turn_started");
      await session.cleanup();
      await agentMessages.close();
      rmSync(receiptDir, { recursive: true, force: true });
    }
  });

  test("promotes queued messages and distinguishes not_found and already_dispatching", async () => {
    const receiptDir = mkdtempSync(join(tmpdir(), "paseo-queue-promote-"));
    const inFlight = deferred<"turn_started">();
    const dispatchedBehaviors: string[] = [];
    const agentMessages = createAgentMessageDelivery({
      store: createMemoryAgentMessageQueueStore(),
      paseoHome: receiptDir,
      isRunning: () => true,
      canSteer: () => true,
      dispatch: async (request) => {
        dispatchedBehaviors.push(request.activeTurnBehavior);
        return { disposition: await inFlight.promise, started: Promise.resolve() };
      },
      onError: (error) => {
        throw error;
      },
    });
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      agentMessages,
      messageReceipts: createTestMessageReceipts(receiptDir),
      paseoHome: receiptDir,
      agentManager: {
        getAgent: (id: string) =>
          id === "agent-1"
            ? ({ id: "agent-1", status: "running", config: {} } as never)
            : undefined,
      },
      agentStorage: {
        get: async (id: string) => (id === "agent-1" ? ({ id: "agent-1" } as never) : null),
      },
    });

    try {
      await agentMessages.enqueue({
        recipientId: "agent-1",
        messageId: "m-1",
        text: "First queued",
        activeTurnBehavior: "queue",
      });

      const promoteOk = session.handleMessage({
        type: "agent.queue.promote.request",
        requestId: "promote-ok",
        agentId: "agent-1",
        messageId: "m-1",
        activeTurnBehavior: "steer",
      });
      await expect.poll(() => dispatchedBehaviors).toEqual(["steer"]);
      expect(findByType(messages, "agent.queue.promote.response")).toBeUndefined();

      messages.length = 0;
      await session.handleMessage({
        type: "agent.queue.promote.request",
        requestId: "promote-busy",
        agentId: "agent-1",
        messageId: "m-1",
        activeTurnBehavior: "interrupt",
      });
      expect(findByType(messages, "agent.queue.promote.response")?.payload).toEqual({
        requestId: "promote-busy",
        agentId: "agent-1",
        messageId: "m-1",
        promoted: false,
        reason: "already_dispatching",
        error: null,
      });

      messages.length = 0;
      await session.handleMessage({
        type: "agent.queue.promote.request",
        requestId: "promote-missing",
        agentId: "agent-1",
        messageId: "missing-msg",
        activeTurnBehavior: "interrupt",
      });
      expect(findByType(messages, "agent.queue.promote.response")?.payload).toEqual({
        requestId: "promote-missing",
        agentId: "agent-1",
        messageId: "missing-msg",
        promoted: false,
        reason: "not_found",
        error: null,
      });

      messages.length = 0;
      inFlight.resolve("turn_started");
      await promoteOk;
      expect(findByType(messages, "agent.queue.promote.response")?.payload).toEqual({
        requestId: "promote-ok",
        agentId: "agent-1",
        messageId: "m-1",
        promoted: true,
        dispatchedIds: ["m-1"],
        reason: null,
        error: null,
      });
      await expect.poll(async () => (await agentMessages.list("agent-1")).items.length).toBe(0);
    } finally {
      inFlight.resolve("turn_started");
      await session.cleanup();
      await agentMessages.close();
      rmSync(receiptDir, { recursive: true, force: true });
    }
  });

  test("pushes agent.queue.update only to owned subscribers, never for internal agents, and catches reconnects up with changes", async () => {
    const receiptDir = mkdtempSync(join(tmpdir(), "paseo-queue-push-"));
    const agentMessages = createAgentMessageDelivery({
      store: createMemoryAgentMessageQueueStore(),
      paseoHome: receiptDir,
      isRunning: () => true,
      dispatch: async () => ({ disposition: "turn_started", started: Promise.resolve() }),
      onError: (error) => {
        throw error;
      },
    });
    const agentManager = {
      getAgent: (id: string) =>
        id === "internal-1" ? ({ id: "internal-1", internal: true } as never) : undefined,
    };
    const agentStorage = {
      get: async (id: string) =>
        id === "internal-1"
          ? createStoredAgentRecord({ id: "internal-1", cwd: "/tmp/repo", internal: true })
          : createStoredAgentRecord({ id: "agent-1", cwd: "/tmp/repo" }),
    };
    const agentQueue = createAgentQueueBackend({ agentMessages });

    const legacyMessages: SessionOutboundMessage[] = [];
    const legacyTargeted: Array<{ source: object; message: SessionOutboundMessage }> = [];
    const legacySession = createSessionForTest({
      messages: legacyMessages,
      targetedMessages: legacyTargeted,
      agentMessages,
      agentQueue,
      agentStorage,
    });
    legacySession.updateClientCapabilities({ provider_subagents: true }, {});

    const subscribedMessages: SessionOutboundMessage[] = [];
    const subscribedSource = {};
    const subscribedSession = createSessionForTest({
      messages: subscribedMessages,
      agentMessages,
      agentQueue,
      agentManager,
      agentStorage,
    });
    subscribedSession.updateClientCapabilities({ owned_subscriptions: true }, subscribedSource);

    try {
      await agentMessages.enqueue({
        recipientId: "agent-1",
        messageId: "m-before-sub",
        text: "Early",
        activeTurnBehavior: "queue",
      });

      await subscribedSession.handleMessage(
        {
          type: "agent.queue.sync.request",
          requestId: "sub-queue",
          args: { agentId: "agent-1" },
          subscribe: {},
        },
        subscribedSource,
      );
      const initialResponse = findByType(subscribedMessages, "agent.queue.sync.response");
      expect(initialResponse?.payload).toMatchObject({
        requestId: "sub-queue",
        subscriptionId: expect.any(String),
        sync: { mode: "snapshot", epoch: expect.any(String), headSeq: 2 },
        snapshot: {
          meta: { held: false },
          items: [{ seq: 1, value: expect.objectContaining({ id: "m-before-sub" }) }],
        },
        error: null,
      });
      const subId = initialResponse!.payload.subscriptionId!;
      const epoch = initialResponse!.payload.sync!.epoch;
      subscribedMessages.length = 0;

      // An internal agent's queue is never readable, so its changes never reach anyone.
      await subscribedSession.handleMessage(
        {
          type: "agent.queue.sync.request",
          requestId: "sub-internal",
          args: { agentId: "internal-1" },
          subscribe: {},
        },
        subscribedSource,
      );
      expect(findByType(subscribedMessages, "agent.queue.sync.response")?.payload).toEqual({
        requestId: "sub-internal",
        error: "Unknown agent 'internal-1'",
        errorCode: "not_found",
      });
      await agentMessages.enqueue({
        recipientId: "internal-1",
        messageId: "m-internal",
        text: "Private",
        activeTurnBehavior: "queue",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(subscribedMessages.some((m) => m.type === "agent.queue.update")).toBe(false);

      const queueUpdates = () =>
        subscribedMessages.flatMap((m) => (m.type === "agent.queue.update" ? [m.payload] : []));

      // Only the new item travels, chained to the response by prevSeq.
      await agentMessages.enqueue({
        recipientId: "agent-1",
        messageId: "m-visible",
        text: "Visible",
        activeTurnBehavior: "queue",
      });
      await expect.poll(() => queueUpdates().length).toBe(1);
      expect(queueUpdates()[0]).toEqual({
        subscriptionId: subId,
        epoch,
        prevSeq: 2,
        seq: 3,
        event: {
          upserts: [{ seq: 3, value: expect.objectContaining({ id: "m-visible" }) }],
          removals: [],
        },
      });
      const legacyAll = [...legacyMessages, ...legacyTargeted.map((e) => e.message)];
      expect(legacyAll.some((m) => m.type === "agent.queue.update")).toBe(false);

      // Queue RPCs flush pending updates ahead of their own response so optimistic overlays settle
      // on the same turn without an extra sync round trip.
      const beforeWithdraw = subscribedMessages.length;
      await subscribedSession.handleMessage(
        {
          type: "agent.queue.withdraw.request",
          requestId: "withdraw-order",
          agentId: "agent-1",
          messageId: "m-visible",
        },
        subscribedSource,
      );
      const afterWithdraw = subscribedMessages.slice(beforeWithdraw).map((m) => m.type);
      expect(afterWithdraw.indexOf("agent.queue.update")).toBeGreaterThanOrEqual(0);
      expect(afterWithdraw.indexOf("agent.queue.update")).toBeLessThan(
        afterWithdraw.indexOf("agent.queue.withdraw.response"),
      );

      // Clearing the queue (archive/delete) pushes tombstones for every item.
      await agentMessages.clearRecipient("agent-1", "archived");
      await expect.poll(() => queueUpdates().length).toBe(3);
      expect(queueUpdates()[2]).toMatchObject({
        prevSeq: 4,
        seq: 5,
        event: {
          upserts: [],
          removals: [{ id: "m-before-sub", seq: 5 }],
        },
      });

      // A client reconnecting with its cursor gets only what it missed.
      const reconnectedMessages: SessionOutboundMessage[] = [];
      const reconnectedSource = {};
      const reconnectedSession = createSessionForTest({
        messages: reconnectedMessages,
        agentMessages,
        agentQueue,
        agentManager,
        agentStorage,
      });
      reconnectedSession.updateClientCapabilities({ owned_subscriptions: true }, reconnectedSource);
      try {
        await reconnectedSession.handleMessage(
          {
            type: "agent.queue.sync.request",
            requestId: "reconnect-1",
            args: { agentId: "agent-1" },
            subscribe: {},
            sync: { epoch, afterSeq: 3 },
          },
          reconnectedSource,
        );
        expect(findByType(reconnectedMessages, "agent.queue.sync.response")?.payload).toEqual({
          requestId: "reconnect-1",
          subscriptionId: expect.any(String),
          sync: { mode: "changes", epoch, headSeq: 5 },
          delta: {
            upserts: [],
            removals: [
              { id: "m-visible", seq: 4 },
              { id: "m-before-sub", seq: 5 },
            ],
          },
          error: null,
        });
      } finally {
        await reconnectedSession.cleanup();
      }
    } finally {
      await legacySession.cleanup();
      await subscribedSession.cleanup();
      agentQueue.close();
      await agentMessages.close();
      rmSync(receiptDir, { recursive: true, force: true });
    }
  });
});

describe("session agent_update and agent_stream ordering", () => {
  test("delivers queued agent_update snapshots ahead of agent_stream turn_completed and keeps subsequent stream events ordered", async () => {
    const messages: SessionOutboundMessage[] = [];
    let listener: ((event: AgentManagerEvent) => void) | null = null;
    const record = createStoredAgentRecord({
      id: "agent-order",
      cwd: "/tmp/order-repo",
      workspaceId: "ws-order",
      provider: "antigravity",
      title: "Order Test",
    });
    const workspace = createPersistedWorkspaceRecord({
      workspaceId: "ws-order",
      projectId: "proj-order",
      cwd: record.cwd,
      kind: "directory",
      displayName: "Order Workspace",
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    });
    const project = createPersistedProjectRecord({
      projectId: workspace.projectId,
      rootPath: workspace.cwd,
      kind: "non_git",
      displayName: "order-repo",
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    });
    const storageReads: Array<{ resolve: (value: StoredAgentRecord | null) => void }> = [];
    const providers = createProviderSnapshotManagerStub();
    providers.listRegisteredProviderIds.mockReturnValue(["antigravity"]);

    const makeManaged = (
      lifecycle: "running" | "idle",
      activeTurnId: string | null,
      usage?: { inputTokens: number; outputTokens: number },
    ): ManagedAgent =>
      ({
        id: record.id,
        provider: record.provider,
        cwd: record.cwd,
        workspaceId: record.workspaceId,
        lifecycle,
        activeTurnId,
        activeForegroundTurnId: activeTurnId,
        activeTurnStartedAt: activeTurnId ? new Date("2026-12-02T12:00:00.000Z") : null,
        createdAt: new Date(record.createdAt),
        updatedAt: new Date("2026-12-02T12:00:05.000Z"),
        lastUserMessageAt: new Date("2026-12-02T12:00:00.000Z"),
        config: { provider: record.provider, cwd: record.cwd },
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
        pendingPermissions: new Map(),
        persistence: null,
        lastUsage: usage,
        labels: {},
        attention: { requiresAttention: false },
        internal: false,
        background: false,
      }) as unknown as ManagedAgent;

    const session = createSessionForTest({
      messages,
      providerSnapshotManager: providers.manager,
      permissions: ["workspace.read"],
      agentManager: {
        getAgent: () => undefined,
        getAgentBackgroundWorkSummary: () => undefined,
        subscribe: (callback: (event: AgentManagerEvent) => void) => {
          listener = callback;
          return () => {};
        },
      },
      agentStorage: {
        get: () =>
          new Promise<StoredAgentRecord | null>((resolve) => {
            storageReads.push({ resolve });
          }),
      },
      workspaceRegistry: { get: vi.fn(async () => workspace) },
      projectRegistry: { get: async () => project },
    });

    try {
      session.updateClientCapabilities({ all_providers: true });
      await session.handleMessage({
        type: "fetch_agents_request",
        requestId: "sub-agents",
        subscribe: { subscriptionId: "agents-sub" },
      });
      messages.length = 0;

      if (!listener) throw new Error("Agent event listener was not installed");

      // Mirror Antigravity turn end with interleaved stream events:
      // U1 (running, usage_updated) -> S1 (timeline) -> U2 (idle) -> S2 (turn_completed) -> S3 (turn_started).
      listener({
        type: "agent_state",
        agent: makeManaged("running", "turn-1", { inputTokens: 100, outputTokens: 20 }),
      });
      listener({
        type: "agent_stream",
        agentId: record.id,
        event: {
          type: "timeline",
          provider: "antigravity",
          item: { type: "assistant_message", text: "ok" },
          turnId: "turn-1",
        },
        timestamp: "2026-12-02T12:00:04.999Z",
      });
      listener({
        type: "agent_state",
        agent: makeManaged("idle", null, { inputTokens: 100, outputTokens: 20 }),
      });
      listener({
        type: "agent_stream",
        agentId: record.id,
        event: { type: "turn_completed", provider: "antigravity", turnId: "turn-1" },
        timestamp: "2026-12-02T12:00:05.000Z",
      });
      listener({
        type: "agent_stream",
        agentId: record.id,
        event: { type: "turn_started", provider: "antigravity", turnId: "turn-2" },
        timestamp: "2026-12-02T12:00:05.001Z",
      });

      // While the first storage read is still pending, no stream event may cut ahead.
      await expect.poll(() => storageReads.length).toBe(1);
      expect(messages.filter((m) => m.type === "agent_stream")).toEqual([]);

      // Complete both agent_update storage reads in order.
      storageReads.shift()!.resolve(record);
      await expect.poll(() => storageReads.length).toBe(1);
      storageReads.shift()!.resolve(record);

      const relevantMessages = () =>
        messages.filter((m) => m.type === "agent_update" || m.type === "agent_stream");
      await expect.poll(() => relevantMessages().length).toBe(5);

      const sequence = relevantMessages().map((m) =>
        m.type === "agent_update"
          ? `agent_update:${m.payload.kind === "upsert" ? `${m.payload.agent.status}:${m.payload.agent.activeTurn?.turnId ?? "null"}` : "remove"}`
          : `agent_stream:${m.payload.event.type}:${"turnId" in m.payload.event ? (m.payload.event.turnId ?? "null") : "none"}`,
      );

      expect(sequence).toEqual([
        "agent_update:running:turn-1",
        "agent_stream:timeline:turn-1",
        "agent_update:idle:null",
        "agent_stream:turn_completed:turn-1",
        "agent_stream:turn_started:turn-2",
      ]);
    } finally {
      await session.cleanup();
    }
  });

  function createModernAgentSteerFixture(options: {
    prefix: string;
    dispatch: Parameters<typeof createAgentMessageDelivery>[0]["dispatch"];
    onDelivered?: (input: {
      recipientId: string;
      id: string;
      fingerprint?: string;
      messageReceipts: MessageReceipts;
    }) => Promise<void>;
  }) {
    const receiptDir = mkdtempSync(join(tmpdir(), options.prefix));
    const messageReceipts = createTestMessageReceipts(receiptDir);
    const records = new Map<string, StoredAgentRecord>([
      [
        "agent-1",
        createStoredAgentRecord({ id: "agent-1", cwd: receiptDir, lastStatus: "running" }),
      ],
      [
        "sender-1",
        createStoredAgentRecord({
          id: "sender-1",
          cwd: receiptDir,
          title: "Sender",
          lastStatus: "running",
        }),
      ],
    ]);
    const agentMessages = createAgentMessageDelivery({
      store: createMemoryAgentMessageQueueStore(),
      paseoHome: receiptDir,
      isRunning: () => true,
      canSteer: () => true,
      ...(options.onDelivered
        ? {
            onDelivered: (delivered) => options.onDelivered!({ ...delivered, messageReceipts }),
          }
        : {}),
      dispatch: options.dispatch,
      onError: (error) => {
        throw error;
      },
    });
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForTest({
      messages,
      agentMessages,
      messageReceipts,
      paseoHome: receiptDir,
      agentManager: {
        getAgent: (id: string) => {
          const record = records.get(id);
          return record
            ? {
                ...makeRaceManagedAgent(record),
                lifecycle: "running",
                config: { provider: "codex", cwd: record.cwd, title: record.title ?? undefined },
              }
            : undefined;
        },
      },
      agentStorage: {
        get: async (id: string) => records.get(id),
      },
    });
    session.updateClientCapabilities({ agent_active_turn_behaviors: true });
    return {
      session,
      messages,
      async cleanup() {
        await session.cleanup();
        await agentMessages.close();
        rmSync(receiptDir, { recursive: true, force: true });
      },
    };
  }

  test("agent-originated send_agent_message defaults omitted activeTurnBehavior to steer for modern clients and keeps explicit queue", async () => {
    const dispatched: Array<{ activeTurnBehavior: string; idleOnly: boolean }> = [];
    const fixture = createModernAgentSteerFixture({
      prefix: "paseo-agent-default-steer-",
      dispatch: async (request) => {
        dispatched.push({
          activeTurnBehavior: request.activeTurnBehavior,
          idleOnly: request.idleOnly,
        });
        return { disposition: "steered" };
      },
    });

    try {
      await fixture.session.handleMessage({
        type: "send_agent_message_request",
        requestId: "req-default",
        agentId: "agent-1",
        sourceAgentId: "sender-1",
        text: "Steer by default",
        messageId: "msg-steer-default",
      });
      const defaultResponse = findByType(fixture.messages, "send_agent_message_response");
      expect(defaultResponse).toMatchObject({
        payload: {
          requestId: "req-default",
          accepted: true,
          disposition: "steered",
          activeTurnBehavior: "steer",
          guidance: expect.stringContaining("Steered the running turn."),
        },
      });
      expect(defaultResponse?.payload).not.toHaveProperty("deliveryStatus");
      expect(dispatched).toEqual([{ activeTurnBehavior: "steer", idleOnly: false }]);

      fixture.messages.length = 0;
      await fixture.session.handleMessage({
        type: "send_agent_message_request",
        requestId: "req-explicit-queue",
        agentId: "agent-1",
        sourceAgentId: "sender-1",
        text: "Wait explicitly",
        messageId: "msg-explicit-queue",
        activeTurnBehavior: "queue",
      });
      expect(findByType(fixture.messages, "send_agent_message_response")).toMatchObject({
        payload: {
          requestId: "req-explicit-queue",
          accepted: true,
          deliveryStatus: "queued",
          activeTurnBehavior: "queue",
        },
      });
    } finally {
      await fixture.cleanup();
    }
  });

  test("concurrent idempotent send_agent_message_request retries receive the steered receipt while completion is pending without deadlocking MessageReceipts", async () => {
    const gate = deferred<void>();
    const deliveredGate = deferred<void>();
    let dispatchCount = 0;
    const fixture = createModernAgentSteerFixture({
      prefix: "paseo-steer-retry-",
      onDelivered: async ({ recipientId, id, fingerprint, messageReceipts }) => {
        await deliveredGate.promise;
        if (fingerprint) {
          await messageReceipts.complete({ agentId: recipientId, messageId: id, fingerprint });
        }
      },
      dispatch: async (request) => {
        dispatchCount += 1;
        await gate.promise;
        if (!request.admit()) throw new Error("not admitted");
        return { disposition: "steered" };
      },
    });

    try {
      const first = fixture.session.handleMessage({
        type: "send_agent_message_request",
        requestId: "req-retry-1",
        agentId: "agent-1",
        sourceAgentId: "sender-1",
        text: "Steer once",
        messageId: "msg-idem-steer",
      });
      const second = fixture.session.handleMessage({
        type: "send_agent_message_request",
        requestId: "req-retry-2",
        agentId: "agent-1",
        sourceAgentId: "sender-1",
        text: "Steer once",
        messageId: "msg-idem-steer",
      });
      await vi.waitFor(() => expect(dispatchCount).toBe(1));
      gate.resolve();
      await Promise.all([first, second]);

      const responses = fixture.messages.filter(
        (m): m is Extract<SessionOutboundMessage, { type: "send_agent_message_response" }> =>
          m.type === "send_agent_message_response",
      );
      expect(responses).toHaveLength(2);
      for (const requestId of ["req-retry-1", "req-retry-2"] as const) {
        const response = responses.find((r) => r.payload.requestId === requestId);
        expect(response?.payload).toMatchObject({
          requestId,
          accepted: true,
          disposition: "steered",
          activeTurnBehavior: "steer",
          messageId: "msg-idem-steer",
          guidance: expect.stringContaining("Steered the running turn."),
          error: null,
        });
        expect(response?.payload).not.toHaveProperty("deliveryStatus");
      }
      expect(dispatchCount).toBe(1);
    } finally {
      deliveredGate.resolve();
      await fixture.cleanup();
    }
  });

  test("handleRefreshAgentRequest does not overwrite an intervening archive with a stale pre-archive snapshot", async () => {
    const messages: SessionOutboundMessage[] = [];
    const cwd = "/tmp/paseo-refresh-archive-race";
    const workspaceId = "ws-refresh-race";
    const project = createPersistedProjectRecord({
      projectId: cwd,
      rootPath: cwd,
      kind: "non_git",
      displayName: "repo",
      createdAt: "2026-12-01T09:00:00.000Z",
      updatedAt: "2026-12-01T09:00:00.000Z",
    });
    const workspace = createPersistedWorkspaceRecord({
      workspaceId,
      projectId: cwd,
      cwd,
      kind: "directory",
      displayName: "repo",
      createdAt: "2026-12-01T09:00:00.000Z",
      updatedAt: "2026-12-01T09:00:00.000Z",
    });

    let storedRecord: StoredAgentRecord = {
      id: "agent-refresh-race",
      provider: "codex",
      cwd,
      workspaceId,
      createdAt: "2026-12-01T09:00:00.000Z",
      updatedAt: "2026-12-01T10:00:00.000Z",
      lastActivityAt: "2026-12-01T10:00:00.000Z",
      lastUserMessageAt: null,
      title: "Race Test",
      labels: {},
      lastStatus: "idle",
      lastModeId: null,
      config: { provider: "codex", cwd },
      persistence: { provider: "codex", sessionId: "thread-race" },
      requiresAttention: false,
      attentionReason: null,
      attentionTimestamp: null,
      archivedAt: null,
    };

    const providers = createProviderSnapshotManagerStub();
    providers.listRegisteredProviderIds.mockReturnValue(["codex"]);

    const preArchiveSnapshot = {
      id: storedRecord.id,
      provider: "codex",
      cwd,
      workspaceId,
      session: null,
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: false,
        supportsMcpServers: false,
        supportsReasoningStream: false,
        supportsToolInvocations: false,
      },
      config: { provider: "codex", cwd },
      lifecycle: "idle",
      createdAt: new Date(storedRecord.createdAt),
      updatedAt: new Date("2026-12-01T10:00:01.000Z"),
      availableModes: [],
      currentModeId: null,
      pendingPermissions: new Map(),
      persistence: storedRecord.persistence,
      lastUserMessageAt: null,
      labels: {},
      attention: { requiresAttention: false },
      internal: false,
      background: false,
    };

    let liveAgent: typeof preArchiveSnapshot | null = preArchiveSnapshot;
    let releaseReconcile!: () => void;
    const reconcileGate = new Promise<void>((resolve) => {
      releaseReconcile = resolve;
    });
    let markEnteredReconcile!: () => void;
    const enteredReconcile = new Promise<void>((resolve) => {
      markEnteredReconcile = resolve;
    });

    const session = createSessionForTest({
      messages,
      providerSnapshotManager: providers.manager,
      agentManager: {
        effectiveOptionsFor: () => ({}),
        waitForAgentClose: async () => undefined,
        reconcilePendingProviderSwitch: async () => undefined,
        loadAgentFromRecord: async () => preArchiveSnapshot,
        getAgent: (id: string) => (id === storedRecord.id ? liveAgent : null),
        hasStoredHistory: async () => true,
        reloadAgentSession: async () => preArchiveSnapshot,
        reconcileProviderHistory: async () => {
          markEnteredReconcile();
          await reconcileGate;
          return { kind: "unchanged" };
        },
        describeTimeline: async () => ({ size: 0 }),
        archiveAgentForClient: async (_agentId: string) => {
          const archivedAt = "2026-12-01T10:05:00.000Z";
          liveAgent = null;
          storedRecord = {
            ...storedRecord,
            lastStatus: "closed",
            archivedAt,
            updatedAt: archivedAt,
          };
          return { archivedAt };
        },
        unarchiveSnapshot: async () => false,
        notifyAgentState: () => {},
        cancelAgentRun: async () => ({ status: "not_running" }),
        hasInFlightRun: () => false,
        getRegisteredProviderIds: () => ["codex"],
      },
      agentStorage: {
        get: async (id: string) => (id === storedRecord.id ? storedRecord : null),
        upsert: async (record: StoredAgentRecord) => {
          storedRecord = record;
        },
        records: () => [storedRecord],
      },
      workspaceRegistry: { get: async (id: string) => (id === workspaceId ? workspace : null) },
      projectRegistry: { get: async (id: string) => (id === cwd ? project : null) },
    });

    try {
      session.updateClientCapabilities({ all_providers: true });
      await session.handleMessage({
        type: "fetch_agents_request",
        requestId: "sub-all",
        filter: { includeArchived: true },
        subscribe: { subscriptionId: "sub-all" },
      });
      messages.length = 0;

      const refreshPromise = session.handleMessage({
        type: "refresh_agent_request",
        agentId: storedRecord.id,
        requestId: "req-refresh",
      });

      await enteredReconcile;
      await session.handleMessage({
        type: "archive_agent_request",
        agentId: storedRecord.id,
        requestId: "req-archive",
      });

      releaseReconcile();
      await refreshPromise;

      expect(findByType(messages, "rpc_error")).toBeUndefined();
      expect(
        messages.find((m) => m.type === "status" && m.payload.status === "agent_refreshed"),
      ).toBeDefined();

      const agentUpserts = messages
        .filter((m) => m.type === "agent_update" && m.payload.kind === "upsert")
        .map((m) => {
          if (m.type !== "agent_update" || m.payload.kind !== "upsert")
            throw new Error("unreachable");
          return { status: m.payload.agent.status, archivedAt: m.payload.agent.archivedAt };
        });

      expect(agentUpserts).toEqual([{ status: "closed", archivedAt: "2026-12-01T10:05:00.000Z" }]);
    } finally {
      await session.cleanup();
    }
  });

  function makeRaceManagedAgent(record: StoredAgentRecord) {
    return {
      id: record.id,
      provider: "codex" as const,
      cwd: record.cwd,
      workspaceId: record.workspaceId,
      session: null,
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: false,
        supportsMcpServers: false,
        supportsReasoningStream: false,
        supportsToolInvocations: false,
      },
      config: { provider: "codex" as const, cwd: record.cwd },
      lifecycle: "closed" as const,
      createdAt: new Date(record.createdAt),
      updatedAt: new Date(record.updatedAt),
      availableModes: [],
      currentModeId: null,
      pendingPermissions: new Map(),
      persistence: record.persistence,
      lastUserMessageAt: null,
      labels: {},
      attention: { requiresAttention: false },
      internal: false,
    };
  }

  test("archive_agent_request does not emit a stale remove when unarchive overtakes archiveAgentCommand before emitStoredRecord", async () => {
    const messages: SessionOutboundMessage[] = [];
    const cwd = "/tmp/paseo-archive-unarchive-race";
    const workspaceId = cwd;
    const project = createPersistedProjectRecord({
      projectId: cwd,
      rootPath: cwd,
      kind: "non_git",
      displayName: "repo",
      createdAt: "2026-12-01T09:00:00.000Z",
      updatedAt: "2026-12-01T09:00:00.000Z",
    });
    const workspace = createPersistedWorkspaceRecord({
      workspaceId,
      projectId: cwd,
      cwd,
      kind: "directory",
      displayName: "repo",
      createdAt: "2026-12-01T09:00:00.000Z",
      updatedAt: "2026-12-01T09:00:00.000Z",
    });

    let storedRecord: StoredAgentRecord = {
      id: "agent-archive-unarchive-race",
      provider: "codex",
      cwd,
      workspaceId,
      createdAt: "2026-12-01T09:00:00.000Z",
      updatedAt: "2026-12-01T10:00:00.000Z",
      lastActivityAt: "2026-12-01T10:00:00.000Z",
      lastUserMessageAt: null,
      title: "Race Target",
      labels: {},
      lastStatus: "idle",
      lastModeId: null,
      config: { provider: "codex", cwd },
      persistence: { provider: "codex", sessionId: "thread-race-1" },
      requiresAttention: false,
      attentionReason: null,
      attentionTimestamp: null,
      archivedAt: null,
    };

    const providers = createProviderSnapshotManagerStub();
    providers.listRegisteredProviderIds.mockReturnValue(["codex"]);
    let releaseArchiveStorageRead!: () => void;
    const blockArchiveStorageRead = new Promise<void>((resolve) => {
      releaseArchiveStorageRead = resolve;
    });
    let markArchiveCommandPaused!: () => void;
    const archiveCommandPaused = new Promise<void>((resolve) => {
      markArchiveCommandPaused = resolve;
    });
    let archiveReadCount = 0;

    let session!: ReturnType<typeof createSessionForTest>;
    let emitManagerEvent!: (event: unknown) => void;
    session = createSessionForTest({
      messages,
      providerSnapshotManager: providers.manager,
      agentManager: {
        subscribe: (listener: (event: unknown) => void) => {
          emitManagerEvent = listener;
          return () => {};
        },
        effectiveOptionsFor: () => ({}),
        getAgent: () => null,
        archiveAgentForClient: async () => {
          const archivedAt = "2026-12-01T10:05:00.000Z";
          storedRecord = {
            ...storedRecord,
            lastStatus: "closed",
            archivedAt,
            updatedAt: archivedAt,
          };
          return { archivedAt };
        },
        unarchiveSnapshot: async () => {
          if (!storedRecord.archivedAt) return false;
          storedRecord = {
            ...storedRecord,
            archivedAt: null,
            updatedAt: "2026-12-01T10:06:00.000Z",
          };
          return true;
        },
        notifyAgentState: () => {
          emitManagerEvent?.({
            type: "agent_state",
            agent: makeRaceManagedAgent(storedRecord),
          });
        },
        getRegisteredProviderIds: () => ["codex"],
      },
      agentStorage: {
        get: async (id: string) => {
          if (id !== storedRecord.id) return null;
          archiveReadCount += 1;
          // Pause the stale post-archiveAgentForClient read inside archiveAgentCommand.
          if (archiveReadCount === 1) {
            const staleSnapshot = { ...storedRecord };
            markArchiveCommandPaused();
            await blockArchiveStorageRead;
            return staleSnapshot;
          }
          return storedRecord;
        },
        upsert: async (record: StoredAgentRecord) => {
          storedRecord = record;
        },
        records: () => [storedRecord],
      },
      workspaceRegistry: { get: async (id: string) => (id === workspaceId ? workspace : null) },
      projectRegistry: { get: async (id: string) => (id === cwd ? project : null) },
    });

    try {
      session.updateClientCapabilities({ all_providers: true });
      await session.handleMessage({
        type: "fetch_agents_request",
        requestId: "sub-active-only",
        filter: { includeArchived: false },
        subscribe: { subscriptionId: "sub-active-only" },
      });
      messages.length = 0;

      const archivePromise = session.handleMessage({
        type: "archive_agent_request",
        agentId: storedRecord.id,
        requestId: "req-archive",
      });
      await archiveCommandPaused;

      // Concurrent unarchive runs before archiveAgentForClose calls emitStoredRecord.
      await session.handleMessage({
        type: "agent.unarchive.request",
        agentId: storedRecord.id,
        requestId: "req-unarchive",
      });

      releaseArchiveStorageRead();
      await archivePromise;

      const updates = messages
        .filter((m) => m.type === "agent_update")
        .map((m) => (m.type === "agent_update" ? m.payload.kind : null));
      expect(updates.at(-1)).toBe("upsert");
      expect(updates).not.toContain("remove");
    } finally {
      await session.cleanup();
    }
  });

  test("handleRefreshAgentRequest fallback forwardStoredAgent does not emit stale unarchived upsert after intervening archive", async () => {
    const messages: SessionOutboundMessage[] = [];
    const cwd = "/tmp/paseo-refresh-stored-race";
    const workspaceId = cwd;
    const project = createPersistedProjectRecord({
      projectId: cwd,
      rootPath: cwd,
      kind: "non_git",
      displayName: "repo",
      createdAt: "2026-12-01T09:00:00.000Z",
      updatedAt: "2026-12-01T09:00:00.000Z",
    });
    const workspace = createPersistedWorkspaceRecord({
      workspaceId,
      projectId: cwd,
      cwd,
      kind: "directory",
      displayName: "repo",
      createdAt: "2026-12-01T09:00:00.000Z",
      updatedAt: "2026-12-01T09:00:00.000Z",
    });

    let storedRecord: StoredAgentRecord = {
      id: "agent-refresh-stored-race",
      provider: "codex",
      cwd,
      workspaceId,
      createdAt: "2026-12-01T09:00:00.000Z",
      updatedAt: "2026-12-01T10:00:00.000Z",
      lastActivityAt: "2026-12-01T10:00:00.000Z",
      lastUserMessageAt: null,
      title: "Stored Refresh Race",
      labels: {},
      lastStatus: "closed",
      lastModeId: null,
      config: { provider: "codex", cwd },
      persistence: { provider: "codex", sessionId: "thread-race-2" },
      requiresAttention: false,
      attentionReason: null,
      attentionTimestamp: null,
      archivedAt: null,
    };

    const providers = createProviderSnapshotManagerStub();
    providers.listRegisteredProviderIds.mockReturnValue(["codex"]);
    let releaseSlowEnrich!: () => void;
    const slowEnrichGate = new Promise<void>((resolve) => {
      releaseSlowEnrich = resolve;
    });
    let markEnteredSlowEnrich!: () => void;
    const enteredSlowEnrich = new Promise<void>((resolve) => {
      markEnteredSlowEnrich = resolve;
    });

    let holdLiveUpdateStorageRead = false;
    let reconciledOnce = false;
    let markPostReconcileGet!: () => void;
    const postReconcileGet = new Promise<void>((resolve) => {
      markPostReconcileGet = resolve;
    });
    let emitManagerEvent!: (event: unknown) => void;

    const session = createSessionForTest({
      messages,
      providerSnapshotManager: providers.manager,
      agentManager: {
        subscribe: (listener: (event: unknown) => void) => {
          emitManagerEvent = listener;
          return () => {};
        },
        effectiveOptionsFor: () => ({}),
        waitForAgentClose: async () => undefined,
        reconcilePendingProviderSwitch: async () => undefined,
        loadAgentFromRecord: async () => makeRaceManagedAgent(storedRecord),
        unarchiveSnapshot: async () => false,
        notifyAgentState: () => {},
        hasStoredHistory: async () => true,
        getAgent: () => null,
        reconcileProviderHistory: async () => {
          reconciledOnce = true;
          return { kind: "unchanged" };
        },
        describeTimeline: async () => ({ size: 0 }),
        getRegisteredProviderIds: () => ["codex"],
      },
      agentStorage: {
        get: async (id: string) => {
          if (id !== storedRecord.id) return null;
          if (holdLiveUpdateStorageRead) {
            holdLiveUpdateStorageRead = false;
            markEnteredSlowEnrich();
            await slowEnrichGate;
          }
          if (reconciledOnce) {
            markPostReconcileGet();
          }
          return storedRecord;
        },
        upsert: async (record: StoredAgentRecord) => {
          storedRecord = record;
        },
        records: () => [storedRecord],
      },
      workspaceRegistry: { get: async (id: string) => (id === workspaceId ? workspace : null) },
      projectRegistry: { get: async (id: string) => (id === cwd ? project : null) },
    });

    try {
      session.updateClientCapabilities({ all_providers: true });
      await session.handleMessage({
        type: "fetch_agents_request",
        requestId: "sub-all",
        filter: { includeArchived: false },
        subscribe: { subscriptionId: "sub-all" },
      });
      messages.length = 0;

      // Drive an in-flight manager update via the public subscription so forwardStoredAgent queues behind it.
      holdLiveUpdateStorageRead = true;
      emitManagerEvent({
        type: "agent_state",
        agent: makeRaceManagedAgent(storedRecord),
      });
      await enteredSlowEnrich;

      // Refresh reads unarchived storedRecord, queues forwardStoredAgent behind the in-flight event.
      const refreshPromise = session.handleMessage({
        type: "refresh_agent_request",
        agentId: storedRecord.id,
        requestId: "req-refresh",
      });
      await postReconcileGet;
      // Drain microtask continuations past `await this.agentStorage.get(agentId)` so forwardStoredAgent queues before archiving.
      await new Promise<void>((resolve) => setImmediate(resolve));

      // Intervening archive lands in storage before forwardStoredAgent executes in liveAgentUpdateTails.
      const archivedAt = "2026-12-01T10:08:00.000Z";
      storedRecord = { ...storedRecord, archivedAt, updatedAt: archivedAt };
      releaseSlowEnrich();
      await refreshPromise;

      const updates = messages
        .filter((m) => m.type === "agent_update")
        .map((m) => (m.type === "agent_update" ? m.payload.kind : null));
      expect(updates).toEqual(["remove"]);
    } finally {
      await session.cleanup();
    }
  });

  test("concurrent agent.unarchive.request waits for an in-flight unarchive agent_update flush before responding", async () => {
    const messages: SessionOutboundMessage[] = [];
    const cwd = "/tmp/paseo-concurrent-unarchive";
    const workspaceId = cwd;
    const project = createPersistedProjectRecord({
      projectId: cwd,
      rootPath: cwd,
      kind: "non_git",
      displayName: "repo",
      createdAt: "2026-12-01T09:00:00.000Z",
      updatedAt: "2026-12-01T09:00:00.000Z",
    });
    const workspace = createPersistedWorkspaceRecord({
      workspaceId,
      projectId: cwd,
      cwd,
      kind: "directory",
      displayName: "repo",
      createdAt: "2026-12-01T09:00:00.000Z",
      updatedAt: "2026-12-01T09:00:00.000Z",
    });
    let storedRecord: StoredAgentRecord = {
      id: "agent-concurrent-unarchive",
      provider: "codex",
      cwd,
      workspaceId,
      createdAt: "2026-12-01T09:00:00.000Z",
      updatedAt: "2026-12-01T10:00:00.000Z",
      lastActivityAt: "2026-12-01T10:00:00.000Z",
      lastUserMessageAt: null,
      title: "Concurrent Unarchive",
      labels: {},
      lastStatus: "closed",
      lastModeId: null,
      config: { provider: "codex", cwd },
      persistence: { provider: "codex", sessionId: "thread-conc" },
      requiresAttention: false,
      attentionReason: null,
      attentionTimestamp: null,
      archivedAt: "2026-12-01T10:01:00.000Z",
    };

    const providers = createProviderSnapshotManagerStub();
    providers.listRegisteredProviderIds.mockReturnValue(["codex"]);
    let releasePlacement!: () => void;
    const blockPlacement = new Promise<void>((resolve) => {
      releasePlacement = resolve;
    });
    let markEnteredPlacement!: () => void;
    const enteredPlacement = new Promise<void>((resolve) => {
      markEnteredPlacement = resolve;
    });
    let markReqBReachedFlush!: () => void;
    const reqBReachedFlush = new Promise<void>((resolve) => {
      markReqBReachedFlush = resolve;
    });
    let holdPlacementAfterSubscribe = false;
    let unarchiveAttempts = 0;
    let emitManagerEvent!: (event: unknown) => void;

    const session = createSessionForTest({
      messages,
      providerSnapshotManager: providers.manager,
      agentManager: {
        subscribe: (listener: (event: unknown) => void) => {
          emitManagerEvent = listener;
          return () => {};
        },
        effectiveOptionsFor: () => ({}),
        getAgent: () => null,
        unarchiveSnapshot: async () => {
          unarchiveAttempts += 1;
          if (!storedRecord.archivedAt) return false;
          storedRecord = {
            ...storedRecord,
            archivedAt: null,
            updatedAt: "2026-12-01T10:02:00.000Z",
          };
          return true;
        },
        notifyAgentState: () => {
          emitManagerEvent?.({
            type: "agent_state",
            agent: makeRaceManagedAgent(storedRecord),
          });
        },
        getRegisteredProviderIds: () => ["codex"],
      },
      agentStorage: {
        get: async (id: string) => {
          if (id !== storedRecord.id) return null;
          if (unarchiveAttempts >= 2) {
            markReqBReachedFlush();
          }
          return storedRecord;
        },
        upsert: async (record: StoredAgentRecord) => {
          storedRecord = record;
        },
        records: () => [storedRecord],
      },
      workspaceRegistry: {
        get: async (id: string) => {
          if (id !== workspaceId) return null;
          if (holdPlacementAfterSubscribe) {
            holdPlacementAfterSubscribe = false;
            markEnteredPlacement();
            await blockPlacement;
          }
          return workspace;
        },
      },
      projectRegistry: { get: async (id: string) => (id === cwd ? project : null) },
    });

    try {
      session.updateClientCapabilities({ all_providers: true });
      await session.handleMessage({
        type: "fetch_agents_request",
        requestId: "sub-all",
        filter: { includeArchived: true },
        subscribe: { subscriptionId: "sub-all" },
      });
      messages.length = 0;
      holdPlacementAfterSubscribe = true;

      const reqA = session.handleMessage({
        type: "agent.unarchive.request",
        agentId: storedRecord.id,
        requestId: "req-unarchive-a",
      });
      await enteredPlacement;

      // Second concurrent unarchive sees archivedAt already cleared while reqA's upsert is still queued.
      let reqBSettled = false;
      const reqB = (async () => {
        await session.handleMessage({
          type: "agent.unarchive.request",
          agentId: storedRecord.id,
          requestId: "req-unarchive-b",
        });
        reqBSettled = true;
      })();
      await reqBReachedFlush;
      // Drain all runnable microtasks to prove reqB is waiting on the flush promise rather than merely mid-tick.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(reqBSettled).toBe(false);

      releasePlacement();
      await Promise.all([reqA, reqB]);

      const eventOrder = messages
        .filter((m) => m.type === "agent_update" || m.type === "agent.unarchive.response")
        .map((m) => (m.type === "agent.unarchive.response" ? m.payload.requestId : "agent_update"));
      expect(eventOrder[0]).toBe("agent_update");
      expect(eventOrder.slice(1).sort()).toEqual(["req-unarchive-a", "req-unarchive-b"]);
    } finally {
      await session.cleanup();
    }
  });

  test("agent.unarchive.request rejects live internal agents with Unknown agent", async () => {
    const messages: SessionOutboundMessage[] = [];
    const unarchiveSnapshot = vi.fn(async () => true);
    const session = createSessionForTest({
      messages,
      agentManager: {
        getAgent: (agentId: string) =>
          agentId === "internal-live" ? { id: "internal-live", internal: true } : null,
        unarchiveSnapshot,
      },
      agentStorage: {
        get: async () => null,
      },
    });

    try {
      await session.handleMessage({
        type: "agent.unarchive.request",
        agentId: "internal-live",
        requestId: "req-unarchive-internal",
      });

      expect(unarchiveSnapshot).not.toHaveBeenCalled();
      expect(messages).toContainEqual({
        type: "agent.unarchive.response",
        payload: {
          requestId: "req-unarchive-internal",
          agentId: "internal-live",
          error: "Unknown agent 'internal-live'",
        },
      });
    } finally {
      await session.cleanup();
    }
  });

  test("stored_agent_updated updates workspace observation and preserves projected modes and Rewind capabilities", async () => {
    const messages: SessionOutboundMessage[] = [];
    const cwd = "/tmp/paseo-stored-agent-updated";
    const workspaceId = cwd;
    const project = createPersistedProjectRecord({
      projectId: cwd,
      rootPath: cwd,
      kind: "non_git",
      displayName: "repo",
      createdAt: "2026-12-01T09:00:00.000Z",
      updatedAt: "2026-12-01T09:00:00.000Z",
    });
    const workspace = createPersistedWorkspaceRecord({
      workspaceId,
      projectId: cwd,
      cwd,
      kind: "directory",
      displayName: "repo",
      createdAt: "2026-12-01T09:00:00.000Z",
      updatedAt: "2026-12-01T09:00:00.000Z",
    });
    let storedRecord: StoredAgentRecord = {
      id: "agent-stored-update-1",
      provider: "claude",
      cwd,
      workspaceId,
      createdAt: "2026-12-01T09:00:00.000Z",
      updatedAt: "2026-12-01T10:00:00.000Z",
      lastActivityAt: "2026-12-01T10:00:00.000Z",
      title: "Asleep chat",
      lastStatus: "idle",
      lastModeId: "plan",
      requiresAttention: true,
      attentionReason: "finished",
      attentionTimestamp: "2026-12-01T10:00:00.000Z",
      labels: {},
      metadata: {},
      config: { modeId: "plan" },
      persistence: { provider: "claude", sessionId: "sess-1" },
      archivedAt: null,
    };
    let emitManagerEvent: (event: AgentManagerEvent) => void = () => {
      throw new Error("Expected session to subscribe to agentManager");
    };
    const providers = createProviderSnapshotManagerStub();
    providers.listRegisteredProviderIds.mockReturnValue(["claude"]);
    providers.peek.mockReturnValue({
      modes: [{ id: "plan", label: "Plan" }],
    });

    const session = createSessionForTest({
      messages,
      providerSnapshotManager: providers.manager,
      agentManager: {
        subscribe: (listener: (event: AgentManagerEvent) => void) => {
          emitManagerEvent = listener;
          return () => {};
        },
        getAgent: () => null,
        listAgents: () => [],
        effectiveOptionsFor: () => ({}),
        resolveCapabilitiesFor: () => ({
          supportsStreaming: true,
          supportsSessionPersistence: true,
          supportsDynamicModes: true,
          supportsMcpServers: true,
          supportsReasoningStream: true,
          supportsToolInvocations: true,
          supportsRewindConversation: true,
          supportsRewindFiles: true,
          supportsRewindBoth: true,
        }),
      },
      agentStorage: {
        get: async (id: string) => (id === storedRecord.id ? storedRecord : null),
        records: () => [storedRecord],
      },
      workspaceRegistry: {
        get: async (id: string) => (id === workspaceId ? workspace : null),
        listActive: async () => [workspace],
      },
      projectRegistry: { get: async (id: string) => (id === cwd ? project : null) },
    });

    try {
      session.updateClientCapabilities({ all_providers: true });
      await session.handleMessage({
        type: "fetch_workspaces_request",
        requestId: "sub-ws",
        filter: undefined,
        subscribe: { subscriptionId: "sub-ws" },
      });
      await session.handleMessage({
        type: "fetch_agents_request",
        requestId: "sub-all",
        filter: { includeArchived: false },
        subscribe: { subscriptionId: "sub-all" },
      });
      messages.length = 0;

      const isAgentUpsert = (
        m: SessionOutboundMessage,
      ): m is Extract<SessionOutboundMessage, { type: "agent_update" }> & {
        payload: { kind: "upsert" };
      } => m.type === "agent_update" && m.payload.kind === "upsert";
      const isWorkspaceUpsert = (
        m: SessionOutboundMessage,
      ): m is Extract<SessionOutboundMessage, { type: "workspace_update" }> & {
        payload: { kind: "upsert" };
      } =>
        m.type === "workspace_update" &&
        m.payload.kind === "upsert" &&
        m.payload.workspace.id === workspaceId;

      // Clear attention on asleep agent via stored_agent_updated.
      storedRecord = {
        ...storedRecord,
        updatedAt: "2026-12-01T10:05:00.000Z",
        requiresAttention: false,
        attentionReason: null,
        attentionTimestamp: null,
      };
      emitManagerEvent({ type: "stored_agent_updated", record: storedRecord });
      await vi.waitFor(() => {
        expect(messages.some(isAgentUpsert)).toBe(true);
        expect(messages.some(isWorkspaceUpsert)).toBe(true);
      });

      const upsert = messages.find(isAgentUpsert);
      if (!upsert) {
        throw new Error("Expected upsert");
      }
      expect(upsert.payload.agent.availableModes).toEqual([{ id: "plan", label: "Plan" }]);
      expect(upsert.payload.agent.capabilities.supportsRewindConversation).toBe(true);
      expect(upsert.payload.agent.capabilities.supportsRewindBoth).toBe(true);
      expect(upsert.payload.agent.requiresAttention).toBe(false);
      expect(messages.findLast(isWorkspaceUpsert)?.payload.workspace).toMatchObject({
        id: workspaceId,
        status: "done",
      });

      // Mark unread via stored_agent_updated publishes workspace attention state.
      messages.length = 0;
      storedRecord = {
        ...storedRecord,
        updatedAt: "2026-12-01T10:06:00.000Z",
        requiresAttention: true,
        attentionReason: "finished",
        attentionTimestamp: "2026-12-01T10:06:00.000Z",
      };
      emitManagerEvent({ type: "stored_agent_updated", record: storedRecord });
      await vi.waitFor(() => {
        expect(messages.some(isWorkspaceUpsert)).toBe(true);
      });
      expect(messages.findLast(isWorkspaceUpsert)?.payload.workspace).toMatchObject({
        id: workspaceId,
        status: "attention",
      });

      // Archive the unread asleep agent via stored_agent_updated clears workspace attention back to done.
      messages.length = 0;
      storedRecord = {
        ...storedRecord,
        updatedAt: "2026-12-01T10:07:00.000Z",
        archivedAt: "2026-12-01T10:07:00.000Z",
        requiresAttention: false,
        attentionReason: null,
        attentionTimestamp: null,
      };
      emitManagerEvent({ type: "stored_agent_updated", record: storedRecord });
      await vi.waitFor(() => {
        expect(messages.some(isWorkspaceUpsert)).toBe(true);
      });
      expect(messages.findLast(isWorkspaceUpsert)?.payload.workspace).toMatchObject({
        id: workspaceId,
        status: "done",
      });
    } finally {
      await session.cleanup();
    }
  });
});

describe("session snapshot lastSettledTurnId round-trip", () => {
  test("carries lastSettledTurnId across fetch_agent and wait_for_finish_response.final for stored agents", async () => {
    const storedSettled = createStoredAgentRecord({
      id: "agent-stored-settled",
      cwd: "/tmp/settle-repo",
      workspaceId: "ws-settle",
      provider: "codex",
      title: "Stored Settled",
      lastSettledTurnId: "turn-stored-7",
    });
    const storedUnsettled = createStoredAgentRecord({
      id: "agent-stored-unsettled",
      cwd: "/tmp/settle-repo",
      workspaceId: "ws-settle",
      provider: "codex",
      title: "Stored Unsettled",
    });
    const { messages, session } = createStoredAgentSessionFixture({
      records: [storedSettled, storedUnsettled],
      workspaceId: "ws-settle",
      projectId: "proj-settle",
      displayName: "Settle Workspace",
      projectName: "settle-repo",
      agentManager: {
        getLastAssistantMessage: async () => "done",
        waitForProviderSwitchUnlessAborted: async () => {},
      },
    });

    try {
      session.updateClientCapabilities({ all_providers: true });

      const cases: Array<{ label: string; agentId: string; expected: string | null }> = [
        { label: "stored-settled", agentId: storedSettled.id, expected: "turn-stored-7" },
        { label: "stored-unsettled", agentId: storedUnsettled.id, expected: null },
      ];
      for (const { label, agentId, expected } of cases) {
        messages.length = 0;
        await session.handleMessage({
          type: "fetch_agent_request",
          requestId: `fetch-${label}`,
          agentId,
        });
        await session.handleMessage({
          type: "wait_for_finish_request",
          requestId: `wait-${label}`,
          agentId,
        });
        const fetched = SessionOutboundMessageSchema.parse(
          findByType(messages, "fetch_agent_response"),
        );
        const waited = SessionOutboundMessageSchema.parse(
          findByType(messages, "wait_for_finish_response"),
        );
        expect(
          fetched.type === "fetch_agent_response" ? fetched.payload.agent?.lastSettledTurnId : null,
        ).toBe(expected);
        expect(
          waited.type === "wait_for_finish_response"
            ? waited.payload.final?.lastSettledTurnId
            : null,
        ).toBe(expected);
      }
    } finally {
      await session.cleanup();
    }
  });
});

describe("handleWaitForFinish long timeouts", () => {
  test("chains timeouts past the 32-bit timer limit and cancels chained timers on early finish", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const record = createStoredAgentRecord({
      id: "agent-long-server-wait",
      cwd: "/tmp/wait-repo",
      workspaceId: "ws-wait",
      provider: "codex",
      title: "Long Wait Agent",
    });

    let resolveEvent:
      | ((result: { status: "idle"; permission: false; lastMessage: string | null }) => void)
      | null = null;
    const { messages, session } = createStoredAgentSessionFixture({
      records: [record],
      workspaceId: "ws-wait",
      projectId: "proj-wait",
      agentManager: {
        getAgent: (agentId: string) =>
          agentId === record.id
            ? {
                id: record.id,
                provider: "codex" as const,
                cwd: record.cwd,
                workspaceId: record.workspaceId,
                session: null,
                capabilities: {
                  supportsStreaming: true,
                  supportsSessionPersistence: true,
                  supportsDynamicModes: false,
                  supportsMcpServers: false,
                  supportsReasoningStream: false,
                  supportsToolInvocations: false,
                },
                config: {
                  provider: "codex" as const,
                  cwd: record.cwd,
                  title: record.title ?? undefined,
                },
                lifecycle: "running" as const,
                createdAt: new Date(record.createdAt),
                updatedAt: new Date(record.updatedAt),
                availableModes: [],
                currentModeId: null,
                pendingPermissions: new Map(),
                persistence: record.persistence,
                lastUserMessageAt: null,
                labels: {},
                attention: { requiresAttention: false },
                internal: false,
              }
            : undefined,
        waitForProviderSwitchUnlessAborted: async () => {},
        waitForAgentEvent: (_agentId: string, opts?: { signal?: AbortSignal }) =>
          new Promise((resolve, reject) => {
            resolveEvent = resolve;
            const onAbort = () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            };
            if (opts?.signal?.aborted) {
              onAbort();
              return;
            }
            opts?.signal?.addEventListener("abort", onAbort, { once: true });
          }),
      },
    });

    try {
      session.updateClientCapabilities({ all_providers: true });
      const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
      const maxTimerDelayMs = 2_147_483_647;

      // 1. Waits the full 30 days across multiple timer hops before timing out.
      const timeoutRequest = session.handleMessage({
        type: "wait_for_finish_request",
        requestId: "req-timeout-30d",
        agentId: record.id,
        timeoutMs: thirtyDaysMs,
      });

      await vi.advanceTimersByTimeAsync(maxTimerDelayMs);
      expect(messages.filter((m) => m.type === "wait_for_finish_response")).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(thirtyDaysMs - maxTimerDelayMs - 1);
      expect(messages.filter((m) => m.type === "wait_for_finish_response")).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1);
      await timeoutRequest;
      const timeoutResponse = findByType(messages, "wait_for_finish_response");
      expect(timeoutResponse.payload).toMatchObject({
        requestId: "req-timeout-30d",
        status: "timeout",
      });
      expect(vi.getTimerCount()).toBe(0);

      // 2. Completing mid-chain cancels the pending next hop cleanly.
      messages.length = 0;
      resolveEvent = null;
      const finishRequest = session.handleMessage({
        type: "wait_for_finish_request",
        requestId: "req-finish-mid-chain",
        agentId: record.id,
        timeoutMs: thirtyDaysMs,
      });

      await vi.advanceTimersByTimeAsync(maxTimerDelayMs);
      expect(vi.getTimerCount()).toBe(1);
      expect(resolveEvent).not.toBeNull();
      resolveEvent!({ status: "idle", permission: false, lastMessage: "done" });
      await finishRequest;

      const finishResponse = findByType(messages, "wait_for_finish_response");
      expect(finishResponse.payload).toMatchObject({
        requestId: "req-finish-mid-chain",
        status: "idle",
        lastMessage: "done",
      });
      expect(vi.getTimerCount()).toBe(0);

      // 3. Session cleanup (client disconnect) mid-chain cancels the pending chained timer.
      messages.length = 0;
      const abortedRequest = session.handleMessage({
        type: "wait_for_finish_request",
        requestId: "req-abort-mid-chain",
        agentId: record.id,
        timeoutMs: thirtyDaysMs,
      });

      await vi.advanceTimersByTimeAsync(maxTimerDelayMs);
      expect(vi.getTimerCount()).toBe(1);
      await session.cleanup();
      await abortedRequest;
      expect(messages.filter((m) => m.type === "wait_for_finish_response")).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      await session.cleanup();
    }
  });
});
