import { WorkspaceArchiveOperations } from "./workspace-archive-operations.js";
import { normalizePathForIdentity } from "../utils/path.js";
import { AgentProjector } from "./agent/agent-projections.js";
import { AgentDirectory } from "./agent/directory.js";
import { projectTestStoredAgent } from "./agent/test-utils/agent-projector.js";
import {
  createWorkspaceRuntimeStore,
  type WorkspaceRuntimeStore,
} from "./workspace-runtime-store/index.js";
import { createAgentMessageDeliveryStub } from "./test-utils/session-stubs.js";
import { LITERAL_SEARCH_NAMES, LITERAL_SEARCHES } from "./test-utils/literal-search.js";
import {
  createMessageReceiptsStub,
  createTestCreationService,
  createTestProjectConfigResources,
} from "./test-utils/session-stubs.js";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate as waitForImmediate } from "node:timers/promises";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { z } from "zod";

import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { createTestLogger } from "../test-utils/test-logger.js";
import { createTestProjectConfigStore } from "../test-utils/project-config-store.js";
import { Session } from "./session.js";
import type { SessionOptions } from "./session.js";
import { ProjectIconStore } from "../utils/project-custom-icon.js";
import { getProjectIcon } from "../utils/project-icon.js";
import { readFile } from "node:fs/promises";
import { OWNER_PERMISSIONS } from "./authorization/index.js";
import type { AgentUpdatesService } from "./session/agent-updates/agent-updates-service.js";
import type { WorkspaceUpdatesService } from "./session/workspace-updates/workspace-updates-service.js";
import type {
  AgentSnapshotPayload,
  SessionInboundMessage,
  SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import type { TerminalManager } from "../terminal/terminal-manager.js";
import { createNodePtyTerminalManager as createTerminalManager } from "../terminal/test-utils/node-pty-terminal.js";
import { AgentManager, type AgentManagerEvent, type ManagedAgent } from "./agent/agent-manager.js";
import type { ProviderSubagentDescriptor } from "./agent/provider-subagents/store.js";
import { WorkspaceProvisioningError } from "./session/workspace-provisioning/workspace-provisioning-service.js";
import { type StoredAgentRecord } from "./agent/agent-storage.js";
import {
  TestAgentStorage as AgentStorage,
  readAllTestAgentRecords,
} from "./test-utils/agent-storage.js";
import type {
  AgentClient,
  AgentCreateSessionOptions,
  AgentLaunchContext,
  AgentPersistenceHandle,
  AgentRunResult,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
} from "./agent/agent-sdk-types.js";
import { createWorktree } from "../utils/worktree.js";
import { createRealpathAwarePathMatcher } from "../utils/path.js";
import {
  readPaseoWorktreeMetadata,
  writePaseoWorktreeFirstAgentBranchAutoNameMetadata,
  writePaseoWorktreeMetadata,
} from "../utils/worktree-metadata.js";
import {
  WorkspaceGitServiceImpl,
  type WorkspaceGitRuntimeSnapshot,
} from "./workspace-git-service.js";
import type { CheckoutSnapshotFacts, CheckoutStatusGit } from "../utils/checkout-git.js";
import pino from "pino";
import type { GeneratedWorkspaceName } from "./worktree-branch-name-generator.js";
import { WorkspaceAutoName } from "./workspace-auto-name.js";
import type { ForgeService } from "../services/forge-service.js";
import { createNoopWorkspaceGitService } from "./test-utils/workspace-git-service-stub.js";
import { deriveProjectKey } from "./project-key.js";
import {
  asSessionLogger,
  asAgentManager,
  asAgentStorage,
  type AgentStorageStub,
  asDownloadTokenStore,
  asPushNotifications,
  asLiveHeartbeats,
  asScheduleService,
  asCheckoutDiffManager,
  asDaemonConfigStore,
  asTerminalManager,
  asSessionInternals,
  createProviderSnapshotManagerStub,
  isSessionOutboundMessage,
  filterByType,
  findByType,
} from "./test-utils/session-stubs.js";
import {
  FileBackedProjectRegistry,
  createPersistedProjectRecord,
  createPersistedWorkspaceRecord,
  type PersistedProjectRecord,
  type PersistedWorkspaceRecord,
  type WorkspaceMutation,
} from "./workspace-registry.js";
import { interceptDatabase, type RecordedQuery } from "./test-utils/database.js";
import {
  createTestWorkspaceRegistry,
  explainQuery,
  openTestWorkspaceDatabase,
} from "./test-utils/workspace-registry.js";
import { workspaceReadsFromListAll } from "./test-utils/workspace-reads.js";

const REPO_CWD = path.resolve("/tmp/repo");
const UNREGISTERED_CWD = path.resolve("/tmp/unregistered");

const terminalManagers: TerminalManager[] = [];

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function flushWorkspaceUpdateBackgroundWork(): Promise<void> {
  await waitForImmediate();
}

afterEach(async () => {
  while (terminalManagers.length > 0) {
    const manager = terminalManagers.pop();
    if (manager) {
      manager.killAll();
    }
  }
  await flushTerminalContributionWork();
});

interface SessionTestAccess {
  projectRegistry: {
    list(...args: unknown[]): Promise<unknown[]>;
    archive(projectId: string, archivedAt: string): Promise<void>;
    get(id: string): Promise<unknown>;
    upsert(record: unknown): Promise<unknown>;
    remove(projectId: string): Promise<void>;
  };
  agentStorage: {
    get(agentId: string): Promise<unknown>;
    upsert(record: unknown): Promise<void>;
  };
  agentManager: {
    listAgents(): unknown[];
    getAgent(agentId: string): unknown;
    reloadAgentSession(agentId: string, overrides?: unknown, options?: unknown): Promise<unknown>;
    listImportableSessions(options?: unknown): Promise<{
      sessions: unknown[];
      providerErrors: Array<{ provider: string; message: string }>;
    }>;
    importProviderSession(input: unknown): Promise<unknown>;
    resumeAgentFromPersistence(
      handle: unknown,
      overrides?: unknown,
      preferredId?: string,
      extras?: unknown,
    ): Promise<unknown>;
    hasStoredHistory(agentId: string): Promise<boolean>;
    reconcileProviderHistory(agentId: string): Promise<unknown>;
    describeTimeline(agentId: string): Promise<{ size: number }>;
    setTitle(agentId: string, title: string): Promise<unknown>;
  };
  workspaceRegistry: {
    listActive(...args: unknown[]): Promise<unknown[]>;
    listAll(...args: unknown[]): Promise<unknown[]>;
    archive(workspaceId: string, archivedAt: string): Promise<void>;
    get(workspaceId: string): Promise<unknown>;
    update(
      workspaceId: string,
      updater: (record: PersistedWorkspaceRecord) => PersistedWorkspaceRecord,
    ): Promise<unknown>;
    upsert(record: unknown): Promise<unknown>;
  };
  agentUpdates: AgentUpdatesService;
  interruptAgentIfRunning(agentId: string): unknown;
  reconcileWorkspaceRecord(workspaceId: string): Promise<{
    changed: boolean;
    workspace?: Record<string, unknown> | null;
    removedWorkspaceId?: string | null;
    [key: string]: unknown;
  }>;
  handleArchiveAgentRequest(agentId: string, requestId: string): Promise<unknown>;
  handleMessage(message: unknown, source?: object): Promise<unknown>;
  handleCreatePaseoWorktreeRequest(params: unknown): Promise<unknown>;
  listAgentPayloads(...args: unknown[]): Promise<unknown[]>;
  listFetchWorkspacesEntries(params: unknown): Promise<ListFetchResult>;
  listFetchAgentsEntries(params: unknown): Promise<ListFetchResult>;
  resolveAgentIdentifier(identifier: string): Promise<unknown>;
  getAgentPayloadById(agentId: string): Promise<unknown>;
  buildProjectPlacementForWorkspaceId(workspaceId: string): Promise<unknown>;
  buildProjectPlacement(cwd: string): Promise<unknown>;
  buildWorkspaceDescriptorMap(...args: unknown[]): Promise<Map<string, unknown>>;
  describeWorkspaceRecord(...args: unknown[]): Promise<unknown>;
  describeWorkspaceRecordWithGitData(...args: unknown[]): Promise<unknown>;
  markWorkspaceArchiving(workspaceIds: Iterable<string>, archivingAt: string): void;
  clearWorkspaceArchiving(workspaceIds: Iterable<string>): void;
  workspaceUpdates: WorkspaceUpdatesService;
  emitWorkspaceUpdatesForExternalWorkspaceIds(workspaceIds: Iterable<string>): Promise<void>;
  updateClientCapabilities(capabilities: Record<string, unknown> | null, source?: object): void;
  publish: Session["publish"];
  emit(message: unknown): void;
  onMessage(message: unknown): void;
  paseoHome: string;
  terminalManager: {
    killTerminal(id: string): unknown;
    clearTerminalAttention?(id: string): Promise<boolean>;
  } | null;
  workspaceRuntimeStore: WorkspaceRuntimeStore;
  workspaceGitService: {
    getCheckout: (cwd: string) => Promise<unknown>;
    getSnapshot: (cwd: string, options?: unknown) => Promise<WorkspaceGitRuntimeSnapshot>;
    registerWorkspace: (params: { cwd: string }, listener: unknown) => { unsubscribe: () => void };
  };
  filesystem: {
    isDirectory(cwd: string): Promise<boolean>;
    ensureDirectory(cwd: string): Promise<void>;
  };
}

interface ListFetchResult {
  entries: Array<Record<string, unknown>>;
  pageInfo: Record<string, unknown>;
  nextCursor?: string | null;
  total?: number;
  [key: string]: unknown;
}

type TestSession = SessionTestAccess;

function asTestSession(session: Session | TestSession): TestSession {
  return asSessionInternals<TestSession>(session);
}

type AgentUpdatesSubscriptionFilter = Parameters<
  AgentUpdatesService["beginSubscription"]
>[0]["filter"];

async function activateAgentUpdatesSubscription(
  session: TestSession,
  subscriptionId: string,
  filter?: AgentUpdatesSubscriptionFilter,
): Promise<void> {
  await session.handleMessage({
    type: "fetch_agents_request",
    requestId: subscriptionId,
    filter,
    subscribe: { subscriptionId },
  });
}

const AgentIdEntrySchema = z.object({ agent: z.object({ id: z.string() }) });

function makeAgent(input: {
  id: string;
  cwd: string;
  workspaceId?: string;
  status: AgentSnapshotPayload["status"];
  updatedAt: string;
  pendingPermissions?: number;
  requiresAttention?: boolean;
  attentionReason?: AgentSnapshotPayload["attentionReason"];
  attentionTimestamp?: string | null;
  labels?: Record<string, string>;
  backgroundWork?: AgentSnapshotPayload["backgroundWork"];
  waitingOn?: number;
}): AgentSnapshotPayload {
  const pendingPermissionCount = input.pendingPermissions ?? 0;
  return {
    id: input.id,
    provider: "codex",
    cwd: input.cwd,
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    model: null,
    thinkingOptionId: null,
    effectiveThinkingOptionId: null,
    createdAt: input.updatedAt,
    updatedAt: input.updatedAt,
    lastUserMessageAt: null,
    status: input.status,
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
    pendingPermissions: Array.from({ length: pendingPermissionCount }, (_, index) => ({
      id: `perm-${input.id}-${index}`,
      provider: "codex",
      name: "tool",
      kind: "tool",
    })),
    persistence: null,
    runtimeInfo: {
      provider: "codex",
      sessionId: null,
    },
    title: null,
    labels: input.labels ?? {},
    requiresAttention: input.requiresAttention ?? false,
    attentionReason: input.attentionReason ?? null,
    attentionTimestamp: input.attentionTimestamp ?? null,
    ...(input.backgroundWork ? { backgroundWork: input.backgroundWork } : {}),
    ...(input.waitingOn === undefined ? {} : { waitingOn: input.waitingOn }),
    archivedAt: null,
  };
}

function makeStoredAgent(input: {
  id: string;
  status?: StoredAgentRecord["lastStatus"];
  cwd: string;
  updatedAt: string;
  requiresAttention?: boolean;
  attentionReason?: StoredAgentRecord["attentionReason"];
  workspaceId?: string;
  labels?: Record<string, string>;
}): StoredAgentRecord {
  return {
    id: input.id,
    provider: "codex",
    cwd: input.cwd,
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    createdAt: input.updatedAt,
    updatedAt: input.updatedAt,
    lastActivityAt: input.updatedAt,
    lastUserMessageAt: null,
    title: null,
    labels: input.labels ?? {},
    lastStatus: input.status ?? "closed",
    lastAvailableModes: [],
    lastModeId: null,
    config: { provider: "codex", cwd: input.cwd },
    runtimeInfo: { provider: "codex", sessionId: null },
    features: [],
    persistence: null,
    lastError: null,
    requiresAttention: input.requiresAttention ?? false,
    attentionReason: input.attentionReason ?? null,
    attentionTimestamp: input.requiresAttention ? input.updatedAt : null,
    internal: false,
    archivedAt: null,
  };
}

function makeManagedAgent(input: {
  id: string;
  cwd: string;
  workspaceId?: string;
  lifecycle: AgentSnapshotPayload["status"];
  updatedAt: string;
  activeTurn?: { turnId: string; startedAt: string };
}) {
  const now = new Date(input.updatedAt);
  const snapshot = makeAgent({
    id: input.id,
    cwd: input.cwd,
    workspaceId: input.workspaceId,
    status: input.lifecycle,
    updatedAt: input.updatedAt,
  });

  return {
    ...snapshot,
    lifecycle: snapshot.status,
    config: {
      provider: snapshot.provider,
      cwd: snapshot.cwd,
    },
    createdAt: now,
    updatedAt: now,
    pendingPermissions: new Map(),
    bufferedPermissionResolutions: new Map(),
    inFlightPermissionResponses: new Set(),
    pendingTurnClaim: null,
    persistence: null,
    lastUserMessageAt: null,
    attention: {
      requiresAttention: false,
      attentionReason: null,
      attentionTimestamp: now,
    },
    foregroundTurnWaiters: new Set(),
    unsubscribeSession: null,
    session: null,
    activeForegroundTurnId: input.lifecycle === "running" ? "turn-1" : null,
    activeTurnId: input.activeTurn?.turnId ?? null,
    activeTurnStartedAt: input.activeTurn ? new Date(input.activeTurn.startedAt) : null,
  };
}

function makeImportableProviderSession(input: {
  provider: string;
  sessionId: string;
  nativeHandle?: string;
  cwd: string;
  title?: string | null;
  lastActivityAt: string;
  firstPrompt?: string;
}): {
  provider: string;
  providerHandleId: string;
  cwd: string;
  title: string | null;
  firstPromptPreview: string | null;
  lastPromptPreview: string | null;
  lastActivityAt: Date;
} {
  return {
    provider: input.provider,
    providerHandleId: input.nativeHandle ?? input.sessionId,
    cwd: input.cwd,
    title: input.title ?? null,
    firstPromptPreview: input.firstPrompt ?? null,
    lastPromptPreview: input.firstPrompt ?? null,
    lastActivityAt: new Date(input.lastActivityAt),
  };
}

function agentIdsFromEntries(entries: Array<Record<string, unknown>>) {
  return entries.map((entry) => AgentIdEntrySchema.parse(entry).agent.id);
}

function createWorkspaceRuntimeSnapshot(
  cwd: string,
  overrides?: {
    git?: Partial<WorkspaceGitRuntimeSnapshot["git"]>;
    forge?: Partial<WorkspaceGitRuntimeSnapshot["forge"]>;
  },
): WorkspaceGitRuntimeSnapshot {
  const base: WorkspaceGitRuntimeSnapshot = {
    cwd,
    git: {
      isGit: true,
      repoRoot: cwd,
      mainRepoRoot: null,
      currentBranch: "main",
      remoteUrl: "https://github.com/acme/repo.git",
      isPaseoOwnedWorktree: false,
      isDirty: false,
      baseRef: "main",
      aheadBehind: { ahead: 0, behind: 0 },
      aheadOfOrigin: 0,
      behindOfOrigin: 0,
      hasRemote: true,
      diffStat: { additions: 1, deletions: 0 },
    },
    forge: {
      featuresEnabled: true,
      pullRequest: {
        url: "https://github.com/acme/repo/pull/123",
        title: "Runtime payloads",
        state: "open",
        baseRefName: "main",
        headRefName: "feature/runtime-payloads",
        isMerged: false,
      },
      error: null,
    },
  };

  return {
    cwd,
    git: {
      ...base.git,
      ...overrides?.git,
    },
    forge: {
      ...base.forge,
      ...overrides?.forge,
      pullRequest:
        overrides?.forge && "pullRequest" in overrides.forge
          ? (overrides.forge.pullRequest ?? null)
          : base.forge.pullRequest,
      error:
        overrides?.forge && "error" in overrides.forge
          ? (overrides.forge.error ?? null)
          : base.forge.error,
    },
  };
}

const CREATE_AGENT_TEST_CAPABILITIES = {
  supportsStreaming: false,
  supportsSessionPersistence: true,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: false,
} as const;

class CreateAgentTestSession implements AgentSession {
  readonly provider = "codex";
  readonly id = "create-agent-test-session";
  readonly capabilities = CREATE_AGENT_TEST_CAPABILITIES;

  constructor(private readonly config: AgentSessionConfig) {}

  async run(): Promise<AgentRunResult> {
    return { sessionId: this.id, finalText: "", timeline: [] };
  }

  async startTurn(): Promise<{ turnId: string }> {
    return { turnId: "turn-1" };
  }

  subscribe(): () => void {
    return () => {};
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

  async getRuntimeInfo() {
    return {
      provider: this.provider,
      sessionId: this.id,
      model: this.config.model ?? null,
      modeId: this.config.modeId ?? null,
    };
  }

  async getAvailableModes() {
    return [];
  }

  async getCurrentMode() {
    return null;
  }

  async setMode(): Promise<void> {}

  getPendingPermissions() {
    return [];
  }

  async respondToPermission(): Promise<void> {}

  describePersistence(): AgentPersistenceHandle {
    return { provider: this.provider, sessionId: this.id };
  }

  async interrupt(): Promise<void> {}

  async close(): Promise<void> {}
}

class CreateAgentTestClient implements AgentClient {
  readonly provider = "codex";
  readonly capabilities = CREATE_AGENT_TEST_CAPABILITIES;

  async createSession(
    config: AgentSessionConfig,
    _launchContext?: AgentLaunchContext,
    _options?: AgentCreateSessionOptions,
  ): Promise<AgentSession> {
    return new CreateAgentTestSession(config);
  }

  async resumeSession(
    _handle: AgentPersistenceHandle,
    overrides?: Partial<AgentSessionConfig>,
  ): Promise<AgentSession> {
    return new CreateAgentTestSession({
      provider: this.provider,
      cwd: overrides?.cwd ?? process.cwd(),
    });
  }

  async fetchCatalog() {
    return {
      models: [{ provider: this.provider, id: "gpt-test", label: "GPT Test", isDefault: true }],
      modes: [],
    };
  }

  async isAvailable(): Promise<boolean> {
    return true;
  }
}

interface WorkspaceSessionOptions {
  appVersion?: string | null;
  onMessage?: (message: SessionOutboundMessage) => void;
  onMessageToSource?: SessionOptions["onMessageToSource"];
  onWorkspaceRecovered?: SessionOptions["onWorkspaceRecovered"];
  workspaceArchiveOperations?: WorkspaceArchiveOperations;
  workspaceRuntimeStore?: WorkspaceRuntimeStore;
  workspaceGitService?: ReturnType<typeof createNoopWorkspaceGitService>;
  terminalManager?: TerminalManager | null;
  agentManager?: { [K in keyof SessionOptions["agentManager"]]?: unknown };
  registeredProviders?: string[];
  onStoredProjection?: (id: string) => void;
  agentStorage?: AgentStorageStub;
  /** Real storage, for reads the database answers. Replaces the fake. */
  databaseAgentStorage?: AgentStorage;
  projectRegistry?: SessionOptions["projectRegistry"];
  projectIconStore?: ProjectIconStore;
  workspaceRegistry?: SessionOptions["workspaceRegistry"];
  scope?: SessionOptions["scope"];
  github?: ForgeService;
  paseoHome?: string;
  worktreesRoot?: string;
  renameCurrentBranch?: (
    cwd: string,
    newName: string,
  ) => Promise<{ previousBranch: string | null; currentBranch: string | null }>;
  generateWorkspaceName?: () => Promise<GeneratedWorkspaceName | null>;
  onWarn?: (fields: unknown) => void;
}
function createSessionForWorkspaceTests(options: WorkspaceSessionOptions = {}): TestSession {
  const logger = {
    child: () => logger,
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(options.onWarn),
    error: vi.fn(),
  };
  const agentManager = asAgentManager({
    subscribe: () => () => {},
    listAgents: () => [],
    listProviderSubagentActivity: () => [],
    getSessionStoreProviders: (provider: string) => [provider],
    getAgent: () => null,
    getLastAssistantMessage: async () => null,
    archiveAgent: async () => ({ archivedAt: new Date().toISOString() }),
    archiveSnapshot: async () => ({}),
    unarchiveSnapshot: async () => true,
    clearAgentAttention: async () => {},
    markAgentUnread: async () => {},
    notifyAgentState: () => {},
    ...options.agentManager,
  });
  const workspaceRegistry: SessionOptions["workspaceRegistry"] = options.workspaceRegistry ?? {
    initialize: async () => {},
    hasPersistedState: async () => true,
    listActive: async function () {
      return (await this.listAll()).filter((record) => !record.archivedAt);
    },
    ...workspaceReadsFromListAll,
    listAll: async () => [
      createPersistedWorkspaceRecord({
        workspaceId: "ws-repo-running",
        projectId: "proj-repo-running",
        cwd: REPO_CWD,
        kind: "directory",
        displayName: "repo",
        createdAt: "2026-03-01T12:00:00.000Z",
        updatedAt: "2026-03-01T12:00:00.000Z",
      }),
    ],
    get: async function (workspaceId: string) {
      return (await this.listAll()).find((record) => record.workspaceId === workspaceId) ?? null;
    },
    update: async (workspaceId, updater) => {
      if (workspaceId !== "ws-repo-running") {
        return null;
      }
      return updater(
        createPersistedWorkspaceRecord({
          workspaceId: "ws-repo-running",
          projectId: "proj-repo-running",
          cwd: REPO_CWD,
          kind: "directory",
          displayName: "repo",
          createdAt: "2026-03-01T12:00:00.000Z",
          updatedAt: "2026-03-01T12:00:00.000Z",
        }),
      );
    },
    upsert: async () => {},
    archive: async () => {},
    remove: async () => {},
  };
  const workspaceGitService = options.workspaceGitService ?? createNoopWorkspaceGitService();
  const providerSnapshotManager = createProviderSnapshotManagerStub().manager;
  const { registeredProviders } = options;
  if (registeredProviders)
    providerSnapshotManager.listRegisteredProviderIds = () => registeredProviders;

  const { onStoredProjection } = options;
  let agentProjector: SessionOptions["agentProjector"];
  if (onStoredProjection) {
    const projector = new AgentProjector({ agentManager, providerSnapshotManager });
    agentProjector = {
      projectStored(record, opts) {
        onStoredProjection(record.id);
        return projector.projectStored(record, opts);
      },
    };
  }
  const session = asTestSession(
    new Session({
      agentProjector,
      workspaceArchiveOperations: options.workspaceArchiveOperations,
      workspaceRuntimeStore: options.workspaceRuntimeStore ?? createWorkspaceRuntimeStore(),
      messageReceipts: createMessageReceiptsStub(),
      agentMessages: createAgentMessageDeliveryStub(),
      creationService: createTestCreationService(),
      ...createTestProjectConfigResources(),
      clientId: "test-client",
      permissions: OWNER_PERMISSIONS,
      scope: options.scope,
      appVersion: options.appVersion ?? null,
      onMessage: options.onMessage ?? vi.fn(),
      onMessageToSource: options.onMessageToSource,
      onWorkspaceRecovered: options.onWorkspaceRecovered,
      logger: asSessionLogger(logger),
      downloadTokenStore: asDownloadTokenStore(),
      pushNotifications: asPushNotifications(),
      paseoHome: options.paseoHome ?? "/tmp/paseo-test",
      worktreesRoot: options.worktreesRoot,
      agentManager,
      agentStorage:
        options.databaseAgentStorage ??
        asAgentStorage({
          get: async () => null,
          upsert: async () => {},
          ...options.agentStorage,
        }),
      projectIconStore:
        options.projectIconStore ??
        new ProjectIconStore({
          paseoHome: options.paseoHome ?? "/tmp/paseo-test",
          worktreesRoot: options.worktreesRoot,
        }),
      projectRegistry: options.projectRegistry ?? {
        initialize: async () => {},
        existsOnDisk: async () => true,
        list: async () => [],
        get: async () => null,
        getOrCreateActiveByRoot: async (input) =>
          createPersistedProjectRecord({
            projectId: "prj_0000000000000000",
            rootPath: input.rootPath,
            kind: input.kind,
            displayName: input.displayName,
            createdAt: input.timestamp,
            updatedAt: input.timestamp,
          }),
        upsert: async () => {},
        archive: async () => {},
        remove: async () => {},
      },
      workspaceRegistry,
      filesystem: { isDirectory: async () => true, ensureDirectory: async () => {} },
      scheduleService: asScheduleService(),
      liveHeartbeats: asLiveHeartbeats(),
      checkoutDiffManager: asCheckoutDiffManager({
        subscribe: async () => ({
          initial: { cwd: "/tmp", files: [], error: null },
          unsubscribe: () => {},
        }),
        scheduleRefreshForCwd: () => {},
        onWorkspaceStateMayHaveChanged: () => {},
        invalidateForge: () => {},
        getMetrics: () => ({
          checkoutDiffTargetCount: 0,
          checkoutDiffSubscriptionCount: 0,
          checkoutDiffWatcherCount: 0,
          checkoutDiffFallbackRefreshTargetCount: 0,
        }),
        dispose: () => {},
      }),
      github: options.github,
      workspaceGitService,
      workspaceAutoName: new WorkspaceAutoName({
        agentManager,
        workspaceRegistry,
        workspaceGitService,
        providerSnapshotManager,
        projectConfigStore: createTestProjectConfigStore(),
        readDaemonConfig: () => ({ metadataGeneration: { providers: [] } }),
        gitMutation: { notifyGitMutation: async () => {} },
        emitWorkspaceUpdateForCwd: async () => {},
        emitWorkspaceUpdateForWorkspaceId: async () => {},
        logger: asSessionLogger(logger),
        generateWorkspaceName: options.generateWorkspaceName,
      }),
      renameCurrentBranch: options.renameCurrentBranch,
      daemonConfigStore: asDaemonConfigStore({
        get: () => ({ mcp: { injectIntoAgents: false }, providers: {} }),
        onChange: () => () => {},
      }),
      mcpBaseUrl: null,
      stt: null,
      tts: null,
      providerSnapshotManager,
      terminalManager: options.terminalManager ?? null,
    }),
  );
  return session;
}

test("project.list.request catches up by sequence on the existing RPC", async () => {
  const emitted: SessionOutboundMessage[] = [];
  let project = createPersistedProjectRecord({
    projectId: "project-sequenced",
    rootPath: "/repo/sequenced",
    kind: "git",
    displayName: "Before",
    createdAt: "2026-08-12T08:00:00.000Z",
    updatedAt: "2026-08-12T08:00:00.000Z",
  });
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => emitted.push(message),
    projectRegistry: {
      initialize: async () => {},
      existsOnDisk: async () => true,
      list: async () => [project],
      get: async () => project,
      getOrCreateActiveByRoot: async () => project,
      upsert: async () => {},
      archive: async () => {},
      remove: async () => {},
    },
  });

  await session.handleMessage({
    type: "project.list.request",
    requestId: "initial",
    sync: {},
  });
  const initial = findByType(emitted, "project.list.response")?.payload;
  expect(initial?.sync).toMatchObject({ mode: "snapshot", headSeq: 1 });

  project = { ...project, displayName: "After", updatedAt: "2026-08-12T08:01:00.000Z" };
  await session.handleMessage({
    type: "project.list.request",
    requestId: "catch-up",
    sync: {
      generation: initial?.sync?.generation,
      afterSeq: initial?.sync?.headSeq,
    },
  });
  const responses = filterByType(emitted, "project.list.response");
  expect(responses.at(-1)?.payload).toMatchObject({
    requestId: "catch-up",
    projects: [{ projectId: "project-sequenced", projectDisplayName: "After", syncSeq: 2 }],
    sync: { mode: "changes", headSeq: 2, removals: [] },
  });
});

test("agent updates preserve queued live transitions across stored metadata reads", async () => {
  const running = makeManagedAgent({
    id: "agent-coherent",
    cwd: REPO_CWD,
    workspaceId: "ws-repo-running",
    lifecycle: "running",
    updatedAt: "2026-07-31T10:00:01.000Z",
    activeTurn: {
      turnId: "turn-running",
      startedAt: "2026-07-31T10:00:00.500Z",
    },
  }) as unknown as ManagedAgent;
  const idle = makeManagedAgent({
    id: "agent-coherent",
    cwd: REPO_CWD,
    workspaceId: "ws-repo-running",
    lifecycle: "idle",
    updatedAt: "2026-07-31T10:00:02.000Z",
  }) as unknown as ManagedAgent;
  running.config.model = "running-model";
  idle.config = running.config;
  const stored = makeStoredAgent({
    id: "agent-coherent",
    cwd: REPO_CWD,
    updatedAt: "2026-07-31T10:00:03.000Z",
  });
  stored.title = "Stored title";
  const storageReadStarted = deferred<void>();
  const firstStorageRead = deferred<StoredAgentRecord | null>();
  const emittedAgentUpdates: Extract<
    SessionOutboundMessage,
    { type: "agent_update" }
  >["payload"][] = [];
  const twoUpdatesEmitted = deferred<void>();
  let storageReadCount = 0;
  let forwardAgentEvent: ((event: AgentManagerEvent) => void) | null = null;
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => {
      if (message.type !== "agent_update") return;
      emittedAgentUpdates.push(message.payload);
      if (emittedAgentUpdates.length === 2) twoUpdatesEmitted.resolve();
    },
    agentManager: {
      subscribe: (listener: (event: AgentManagerEvent) => void) => {
        forwardAgentEvent = listener;
        return () => {};
      },
      getAgent: () => idle,
    },
    agentStorage: {
      get: async () => {
        storageReadCount += 1;
        if (storageReadCount === 1) {
          storageReadStarted.resolve();
          return firstStorageRead.promise;
        }
        return stored;
      },
    },
  });
  session.projectRegistry.get = async () =>
    createPersistedProjectRecord({
      projectId: "proj-repo-running",
      rootPath: REPO_CWD,
      kind: "non_git",
      displayName: "repo",
      createdAt: "2026-07-31T10:00:00.000Z",
      updatedAt: "2026-07-31T10:00:00.000Z",
    });
  await activateAgentUpdatesSubscription(session, "sub-coherent");
  if (!forwardAgentEvent) throw new Error("Agent event listener was not installed");

  forwardAgentEvent({ type: "agent_state", agent: running });
  await storageReadStarted.promise;
  idle.config.model = "idle-model";
  forwardAgentEvent({ type: "agent_state", agent: idle });
  idle.config.model = "mutated-after-queue";
  firstStorageRead.resolve(stored);
  await twoUpdatesEmitted.promise;

  expect(emittedAgentUpdates).toEqual([
    expect.objectContaining({
      kind: "upsert",
      agent: expect.objectContaining({
        status: "running",
        activeTurn: {
          turnId: "turn-running",
          startedAt: "2026-07-31T10:00:00.500Z",
        },
        updatedAt: "2026-07-31T10:00:01.000Z",
        model: "running-model",
        title: "Stored title",
      }),
    }),
    expect.objectContaining({
      kind: "upsert",
      agent: expect.objectContaining({
        status: "idle",
        activeTurn: null,
        updatedAt: "2026-07-31T10:00:02.000Z",
        model: "idle-model",
        title: "Stored title",
      }),
    }),
  ]);
});

test("client heartbeat clears attention for the focused terminal", async () => {
  const clearedTerminalIds: string[] = [];
  const session = createSessionForWorkspaceTests({
    terminalManager: asTerminalManager({
      subscribeTerminalsChanged: () => () => {},
      clearTerminalAttention: async (terminalId: string) => {
        clearedTerminalIds.push(terminalId);
        return true;
      },
    }),
  });

  const source = {};
  await session.handleMessage(
    {
      type: "client_heartbeat",
      deviceType: "web",
      focusedAgentId: null,
      focusedTerminalId: "terminal-1",
      lastActivityAt: "2026-06-13T12:00:00.000Z",
      appVisible: true,
    },
    source,
  );

  expect(clearedTerminalIds).toEqual(["terminal-1"]);
  expect(session.getClientActivity(source)).toMatchObject({
    focusedAgentId: null,
    focusedTerminalId: "terminal-1",
    appVisible: true,
  });
});

test("create_agent_request keeps requested child cwd when grouped under an existing parent workspace", async () => {
  const workdir = mkdtempSync(path.join(tmpdir(), "paseo-create-agent-cwd-"));
  try {
    const parent = path.join(workdir, "parent");
    const child = path.join(parent, "child");
    mkdirSync(child, { recursive: true });

    const logger = {
      child: () => logger,
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const agentStorage = new AgentStorage(path.join(workdir, "agents"), asSessionLogger(logger));
    const agentManager = new AgentManager({
      clients: { codex: new CreateAgentTestClient() },
      registry: agentStorage,
      logger: asSessionLogger(logger),
      idFactory: () => "00000000-0000-4000-8000-000000000551",
    });
    const projectRegistry = new FileBackedProjectRegistry(
      path.join(workdir, "projects.json"),
      asSessionLogger(logger),
    );
    const workspaceRegistry = createTestWorkspaceRegistry({
      paseoHome: workdir,
      logger: asSessionLogger(logger),
    });
    const workspaceGitService = createNoopWorkspaceGitService({
      getCheckout: async (cwd: string) => ({
        cwd,
        isGit: true,
        currentBranch: "main",
        remoteUrl: null,
        worktreeRoot: parent,
        isPaseoOwnedWorktree: false,
        mainRepoRoot: null,
      }),
    });

    await projectRegistry.upsert(
      createPersistedProjectRecord({
        projectId: "proj-parent",
        rootPath: parent,
        kind: "git",
        displayName: "parent",
        createdAt: "2026-05-07T00:00:00.000Z",
        updatedAt: "2026-05-07T00:00:00.000Z",
      }),
    );
    await workspaceRegistry.upsert(
      createPersistedWorkspaceRecord({
        workspaceId: "ws-parent",
        projectId: "proj-parent",
        cwd: parent,
        kind: "local_checkout",
        displayName: "parent",
        createdAt: "2026-05-07T00:00:00.000Z",
        updatedAt: "2026-05-07T00:00:00.000Z",
      }),
    );

    const emitted: SessionOutboundMessage[] = [];
    const session = asTestSession(
      new Session({
        workspaceRuntimeStore: createWorkspaceRuntimeStore(),
        messageReceipts: createMessageReceiptsStub(),
        agentMessages: createAgentMessageDeliveryStub(),
        creationService: createTestCreationService(),
        ...createTestProjectConfigResources(),
        clientId: "test-client",
        serverId: "test-server",
        permissions: OWNER_PERMISSIONS,
        appVersion: null,
        onMessage: (message) => emitted.push(message),
        logger: asSessionLogger(logger),
        downloadTokenStore: asDownloadTokenStore(),
        pushNotifications: asPushNotifications(),
        paseoHome: path.join(workdir, "paseo-home"),
        projectIconStore: new ProjectIconStore({ paseoHome: path.join(workdir, "paseo-home") }),
        agentManager,
        agentStorage,
        projectRegistry,
        workspaceRegistry,
        scheduleService: asScheduleService(),
        liveHeartbeats: asLiveHeartbeats(),
        checkoutDiffManager: asCheckoutDiffManager({
          subscribe: async () => ({
            initial: { cwd: child, files: [], error: null },
            unsubscribe: () => {},
          }),
          scheduleRefreshForCwd: () => {},
          onWorkspaceStateMayHaveChanged: () => {},
          invalidateForge: () => {},
          getMetrics: () => ({
            checkoutDiffTargetCount: 0,
            checkoutDiffSubscriptionCount: 0,
            checkoutDiffWatcherCount: 0,
            checkoutDiffFallbackRefreshTargetCount: 0,
          }),
          dispose: () => {},
        }),
        workspaceGitService,
        daemonConfigStore: asDaemonConfigStore({
          get: () => ({ mcp: { injectIntoAgents: false }, providers: {} }),
          onChange: () => () => {},
        }),
        mcpBaseUrl: null,
        stt: null,
        tts: null,
        providerSnapshotManager: createProviderSnapshotManagerStub().manager,
        terminalManager: null,
      }),
    );
    await session.handleMessage({
      type: "create_agent_request",
      requestId: "req-create-child",
      config: { provider: "codex", cwd: child },
      attachments: [],
    });

    const [createdAgent] = agentManager.listAgents();
    expect(createdAgent?.cwd).toBe(child);
    const createdWorkspace = await workspaceRegistry.get(createdAgent!.workspaceId!);
    expect(createdWorkspace).not.toBeNull();
    await expect(projectRegistry.get(createdWorkspace!.projectId)).resolves.toMatchObject({
      projectKey: deriveProjectKey({
        rootPath: child,
        remoteUrl: null,
        worktreeRoot: null,
        mainRepoRoot: null,
        serverId: "test-server",
      }),
    });
    await expect(
      session.buildProjectPlacementForWorkspaceId(createdAgent!.workspaceId!),
    ).resolves.toMatchObject({
      projectKey: createdWorkspace!.projectId,
      checkout: { cwd: child },
    });
    expect(findByType(emitted, "status")?.payload).toMatchObject({
      status: "agent_created",
      agent: { cwd: child },
    });
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("create_agent_request launches from an exact subdirectory in a created worktree", async () => {
  const workdir = mkdtempSync(path.join(tmpdir(), "paseo-create-agent-worktree-cwd-"));
  try {
    const parent = path.join(workdir, "parent");
    const child = path.join(parent, "packages", "app");
    mkdirSync(child, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: parent, stdio: "pipe" });
    execFileSync("git", ["config", "user.email", "test@getpaseo.local"], {
      cwd: parent,
      stdio: "pipe",
    });
    execFileSync("git", ["config", "user.name", "Paseo Test"], { cwd: parent, stdio: "pipe" });
    writeFileSync(path.join(child, "README.md"), "app\n");
    execFileSync("git", ["add", "."], { cwd: parent, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: parent, stdio: "pipe" });

    const logger = {
      child: () => logger,
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const agentStorage = new AgentStorage(path.join(workdir, "agents"), asSessionLogger(logger));
    const agentManager = new AgentManager({
      clients: { codex: new CreateAgentTestClient() },
      registry: agentStorage,
      logger: asSessionLogger(logger),
      idFactory: () => "00000000-0000-4000-8000-000000000552",
    });
    const projectRegistry = new FileBackedProjectRegistry(
      path.join(workdir, "projects.json"),
      asSessionLogger(logger),
    );
    const workspaceRegistry = createTestWorkspaceRegistry({
      paseoHome: workdir,
      logger: asSessionLogger(logger),
    });
    const workspaceGitService = createNoopWorkspaceGitService({
      getCheckout: async (cwd: string) => ({
        cwd,
        isGit: true,
        currentBranch: "main",
        remoteUrl: null,
        worktreeRoot: parent,
        isPaseoOwnedWorktree: false,
        mainRepoRoot: null,
      }),
      resolveRepoRoot: async () => parent,
    });
    await projectRegistry.upsert(
      createPersistedProjectRecord({
        projectId: "proj-parent",
        rootPath: parent,
        kind: "git",
        displayName: "parent",
        createdAt: "2026-05-07T00:00:00.000Z",
        updatedAt: "2026-05-07T00:00:00.000Z",
      }),
    );
    await workspaceRegistry.upsert(
      createPersistedWorkspaceRecord({
        workspaceId: "ws-parent",
        projectId: "proj-parent",
        cwd: parent,
        kind: "local_checkout",
        displayName: "parent",
        createdAt: "2026-05-07T00:00:00.000Z",
        updatedAt: "2026-05-07T00:00:00.000Z",
      }),
    );

    const emitted: SessionOutboundMessage[] = [];
    const session = new Session({
      workspaceRuntimeStore: createWorkspaceRuntimeStore(),
      messageReceipts: createMessageReceiptsStub(),
      agentMessages: createAgentMessageDeliveryStub(),
      creationService: createTestCreationService(),
      ...createTestProjectConfigResources(),
      clientId: "test-client",
      permissions: OWNER_PERMISSIONS,
      appVersion: null,
      onMessage: (message) => emitted.push(message),
      logger: asSessionLogger(logger),
      downloadTokenStore: asDownloadTokenStore(),
      pushNotifications: asPushNotifications(),
      paseoHome: path.join(workdir, "paseo-home"),
      projectIconStore: new ProjectIconStore({ paseoHome: path.join(workdir, "paseo-home") }),
      agentManager,
      agentStorage,
      projectRegistry,
      workspaceRegistry,
      scheduleService: asScheduleService(),
      liveHeartbeats: asLiveHeartbeats(),
      checkoutDiffManager: asCheckoutDiffManager({
        subscribe: async () => ({
          initial: { cwd: child, files: [], error: null },
          unsubscribe: () => {},
        }),
        scheduleRefreshForCwd: () => {},
        onWorkspaceStateMayHaveChanged: () => {},
        getMetrics: () => ({
          checkoutDiffTargetCount: 0,
          checkoutDiffSubscriptionCount: 0,
          checkoutDiffWatcherCount: 0,
          checkoutDiffFallbackRefreshTargetCount: 0,
        }),
        dispose: () => {},
      }),
      workspaceGitService,
      workspaceAutoName: new WorkspaceAutoName({
        agentManager,
        workspaceRegistry,
        workspaceGitService,
        providerSnapshotManager: createProviderSnapshotManagerStub().manager,
        projectConfigStore: createTestProjectConfigStore(),
        readDaemonConfig: () => ({ metadataGeneration: { providers: [] } }),
        gitMutation: { notifyGitMutation: async () => {} },
        emitWorkspaceUpdateForCwd: async () => {},
        emitWorkspaceUpdateForWorkspaceId: async () => {},
        logger: asSessionLogger(logger),
      }),
      daemonConfigStore: asDaemonConfigStore({
        get: () => ({ mcp: { injectIntoAgents: false }, providers: {} }),
        onChange: () => () => {},
      }),
      mcpBaseUrl: null,
      stt: null,
      tts: null,
      providerSnapshotManager: createProviderSnapshotManagerStub().manager,
      terminalManager: null,
    });

    await session.handleMessage({
      type: "create_agent_request",
      requestId: "req-create-worktree-child",
      config: { provider: "codex", cwd: child },
      attachments: [],
      worktree: { mode: "branch-off", newBranch: "feature/created-worktree" },
    });

    const [createdAgent] = agentManager.listAgents();
    const createdWorktreeRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: createdAgent!.cwd,
      stdio: "pipe",
    })
      .toString()
      .trim();
    expect(
      createRealpathAwarePathMatcher(path.join(createdWorktreeRoot, "packages", "app"))(
        createdAgent?.cwd ?? "",
      ),
    ).toBe(true);
    expect(findByType(emitted, "status")?.payload).toMatchObject({
      status: "agent_created",
      agent: { cwd: createdAgent?.cwd },
    });
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("create_agent_request does not title an existing workspace from the agent prompt", async () => {
  vi.useFakeTimers();
  const workdir = mkdtempSync(path.join(tmpdir(), "paseo-create-agent-existing-title-"));
  const errors: string[] = [];
  const logger = pino({ level: "error" }, { write: (entry) => errors.push(entry) });
  const agentStorage = new AgentStorage(path.join(workdir, "agents"), asSessionLogger(logger));
  const agentManager = new AgentManager({
    clients: { codex: new CreateAgentTestClient() },
    registry: agentStorage,
    logger: asSessionLogger(logger),
    idFactory: () => "00000000-0000-4000-8000-000000000552",
  });
  try {
    const cwd = path.join(workdir, "repo");
    mkdirSync(cwd, { recursive: true });

    const projectRegistry = new FileBackedProjectRegistry(
      path.join(workdir, "projects.json"),
      asSessionLogger(logger),
    );
    const workspaceRegistry = createTestWorkspaceRegistry({
      paseoHome: workdir,
      logger: asSessionLogger(logger),
    });

    await projectRegistry.upsert(
      createPersistedProjectRecord({
        projectId: "proj-existing",
        rootPath: cwd,
        kind: "git",
        displayName: "repo",
        createdAt: "2026-05-07T00:00:00.000Z",
        updatedAt: "2026-05-07T00:00:00.000Z",
      }),
    );
    await workspaceRegistry.upsert(
      createPersistedWorkspaceRecord({
        workspaceId: "ws-existing",
        projectId: "proj-existing",
        cwd,
        kind: "local_checkout",
        displayName: "repo",
        title: null,
        createdAt: "2026-05-07T00:00:00.000Z",
        updatedAt: "2026-05-07T00:00:00.000Z",
      }),
    );

    let generateCalls = 0;
    const session = asTestSession(
      new Session({
        workspaceRuntimeStore: createWorkspaceRuntimeStore(),
        messageReceipts: createMessageReceiptsStub(),
        agentMessages: createAgentMessageDeliveryStub(),
        creationService: createTestCreationService(),
        ...createTestProjectConfigResources(),
        clientId: "test-client",
        permissions: OWNER_PERMISSIONS,
        appVersion: null,
        onMessage: vi.fn(),
        logger: asSessionLogger(logger),
        downloadTokenStore: asDownloadTokenStore(),
        pushNotifications: asPushNotifications(),
        paseoHome: path.join(workdir, "paseo-home"),
        projectIconStore: new ProjectIconStore({ paseoHome: path.join(workdir, "paseo-home") }),
        agentManager,
        agentStorage,
        projectRegistry,
        workspaceRegistry,
        scheduleService: asScheduleService(),
        liveHeartbeats: asLiveHeartbeats(),
        checkoutDiffManager: asCheckoutDiffManager({
          subscribe: async () => ({
            initial: { cwd, files: [], error: null },
            unsubscribe: () => {},
          }),
          scheduleRefreshForCwd: () => {},
          onWorkspaceStateMayHaveChanged: () => {},
          invalidateForge: () => {},
          getMetrics: () => ({
            checkoutDiffTargetCount: 0,
            checkoutDiffSubscriptionCount: 0,
            checkoutDiffWatcherCount: 0,
            checkoutDiffFallbackRefreshTargetCount: 0,
          }),
          dispose: () => {},
        }),
        workspaceGitService: createNoopWorkspaceGitService(),
        daemonConfigStore: asDaemonConfigStore({
          get: () => ({ mcp: { injectIntoAgents: false }, providers: {} }),
          onChange: () => () => {},
        }),
        mcpBaseUrl: null,
        stt: null,
        tts: null,
        generateWorkspaceName: async () => {
          generateCalls += 1;
          return { title: "Generated title that must not be written", branch: null };
        },
        providerSnapshotManager: createProviderSnapshotManagerStub().manager,
        terminalManager: null,
      }),
    );

    await session.handleMessage({
      type: "create_agent_request",
      requestId: "req-create-existing-title",
      workspaceId: "ws-existing",
      config: { provider: "codex", cwd },
      initialPrompt: "Fix login bug\nwith better validation",
      attachments: [],
    });
    await vi.runAllTimersAsync();

    const [createdAgent] = agentManager.listAgents();
    expect(createdAgent?.workspaceId).toBe("ws-existing");
    expect(generateCalls).toBe(0);
    await expect(workspaceRegistry.get("ws-existing")).resolves.toMatchObject({
      title: null,
      updatedAt: "2026-05-07T00:00:00.000Z",
    });
  } finally {
    // Fake timers do not drain filesystem writes started by the initial prompt.
    await agentManager.flush();
    vi.useRealTimers();
    rmSync(workdir, { recursive: true, force: true });
  }
  // Also catch writes that teardown would otherwise abandon after deleting their directory.
  await agentManager.flush();
  expect(errors).toEqual([]);
});

test("create_agent_request starts the first agent with the auto-generated workspace title when auto-name lands first", async () => {
  vi.useFakeTimers();
  const workdir = mkdtempSync(path.join(tmpdir(), "paseo-create-agent-auto-named-title-"));
  const errors: string[] = [];
  const logger = pino({ level: "error" }, { write: (entry) => errors.push(entry) });
  const agentStorage = new AgentStorage(path.join(workdir, "agents"), asSessionLogger(logger));
  const agentManager = new AgentManager({
    clients: { codex: new CreateAgentTestClient() },
    registry: agentStorage,
    logger: asSessionLogger(logger),
    idFactory: () => "00000000-0000-4000-8000-000000000554",
  });
  try {
    const cwd = path.join(workdir, "repo");
    mkdirSync(cwd, { recursive: true });

    const projectRegistry = new FileBackedProjectRegistry(
      path.join(workdir, "projects.json"),
      asSessionLogger(logger),
    );
    const workspaceRegistry = createTestWorkspaceRegistry({
      paseoHome: workdir,
      logger: asSessionLogger(logger),
    });

    await projectRegistry.upsert(
      createPersistedProjectRecord({
        projectId: "proj-auto-named-title",
        rootPath: cwd,
        kind: "git",
        displayName: "repo",
        createdAt: "2026-05-07T00:00:00.000Z",
        updatedAt: "2026-05-07T00:00:00.000Z",
      }),
    );
    // Auto-name already landed: the workspace carries the generated title before any agent exists.
    await workspaceRegistry.upsert(
      createPersistedWorkspaceRecord({
        workspaceId: "ws-auto-named-title",
        projectId: "proj-auto-named-title",
        cwd,
        kind: "local_checkout",
        displayName: "repo",
        title: "Generated login fix",
        createdAt: "2026-05-07T00:00:00.000Z",
        updatedAt: "2026-05-07T00:00:00.000Z",
      }),
    );

    const session = asTestSession(
      new Session({
        workspaceRuntimeStore: createWorkspaceRuntimeStore(),
        messageReceipts: createMessageReceiptsStub(),
        agentMessages: createAgentMessageDeliveryStub(),
        creationService: createTestCreationService(),
        ...createTestProjectConfigResources(),
        clientId: "test-client",
        permissions: OWNER_PERMISSIONS,
        appVersion: null,
        onMessage: vi.fn(),
        logger: asSessionLogger(logger),
        downloadTokenStore: asDownloadTokenStore(),
        pushNotifications: asPushNotifications(),
        paseoHome: path.join(workdir, "paseo-home"),
        projectIconStore: new ProjectIconStore({ paseoHome: path.join(workdir, "paseo-home") }),
        agentManager,
        agentStorage,
        projectRegistry,
        workspaceRegistry,
        scheduleService: asScheduleService(),
        checkoutDiffManager: asCheckoutDiffManager({
          subscribe: async () => ({
            initial: { cwd, files: [], error: null },
            unsubscribe: () => {},
          }),
          scheduleRefreshForCwd: () => {},
          onWorkspaceStateMayHaveChanged: () => {},
          invalidateForge: () => {},
          getMetrics: () => ({
            checkoutDiffTargetCount: 0,
            checkoutDiffSubscriptionCount: 0,
            checkoutDiffWatcherCount: 0,
            checkoutDiffFallbackRefreshTargetCount: 0,
          }),
          dispose: () => {},
        }),
        workspaceGitService: createNoopWorkspaceGitService(),
        daemonConfigStore: asDaemonConfigStore({
          get: () => ({ mcp: { injectIntoAgents: false }, providers: {} }),
          onChange: () => () => {},
        }),
        mcpBaseUrl: null,
        stt: null,
        tts: null,
        generateWorkspaceName: async () => ({ title: "Generated login fix", branch: null }),
        providerSnapshotManager: createProviderSnapshotManagerStub().manager,
        terminalManager: null,
      }),
    );

    await session.handleMessage({
      type: "create_agent_request",
      requestId: "req-create-auto-named-title",
      workspaceId: "ws-auto-named-title",
      config: { provider: "codex", cwd },
      initialPrompt: "Fix login bug",
      attachments: [],
    });
    await vi.runAllTimersAsync();

    const [createdAgent] = agentManager.listAgents();
    expect(createdAgent?.workspaceId).toBe("ws-auto-named-title");
    expect((await agentStorage.get(createdAgent!.id))?.title).toBe("Generated login fix");
    await expect(workspaceRegistry.get("ws-auto-named-title")).resolves.toMatchObject({
      title: "Generated login fix",
      updatedAt: "2026-05-07T00:00:00.000Z",
    });
  } finally {
    // Fake timers do not drain filesystem writes started by the initial prompt.
    await agentManager.flush();
    vi.useRealTimers();
    rmSync(workdir, { recursive: true, force: true });
  }
  // Also catch writes that teardown would otherwise abandon after deleting their directory.
  await agentManager.flush();
  expect(errors).toEqual([]);
});

test("create_agent_request keeps the prompt-derived title for agents added after the first", async () => {
  vi.useFakeTimers();
  const workdir = mkdtempSync(path.join(tmpdir(), "paseo-create-agent-second-title-"));
  const errors: string[] = [];
  const logger = pino({ level: "error" }, { write: (entry) => errors.push(entry) });
  const agentStorage = new AgentStorage(path.join(workdir, "agents"), asSessionLogger(logger));
  let nextAgentId = 556;
  const agentManager = new AgentManager({
    clients: { codex: new CreateAgentTestClient() },
    registry: agentStorage,
    logger: asSessionLogger(logger),
    idFactory: () => `00000000-0000-4000-8000-000000000${nextAgentId++}`,
  });
  try {
    const cwd = path.join(workdir, "repo");
    mkdirSync(cwd, { recursive: true });

    const projectRegistry = new FileBackedProjectRegistry(
      path.join(workdir, "projects.json"),
      asSessionLogger(logger),
    );
    const workspaceRegistry = createTestWorkspaceRegistry({
      paseoHome: workdir,
      logger: asSessionLogger(logger),
    });

    await projectRegistry.upsert(
      createPersistedProjectRecord({
        projectId: "proj-second-title",
        rootPath: cwd,
        kind: "git",
        displayName: "repo",
        createdAt: "2026-05-07T00:00:00.000Z",
        updatedAt: "2026-05-07T00:00:00.000Z",
      }),
    );
    // Auto-name already landed: the workspace carries the generated title before any agent exists.
    await workspaceRegistry.upsert(
      createPersistedWorkspaceRecord({
        workspaceId: "ws-second-title",
        projectId: "proj-second-title",
        cwd,
        kind: "local_checkout",
        displayName: "repo",
        title: "Generated login fix",
        createdAt: "2026-05-07T00:00:00.000Z",
        updatedAt: "2026-05-07T00:00:00.000Z",
      }),
    );

    const session = asTestSession(
      new Session({
        workspaceRuntimeStore: createWorkspaceRuntimeStore(),
        messageReceipts: createMessageReceiptsStub(),
        agentMessages: createAgentMessageDeliveryStub(),
        creationService: createTestCreationService(),
        ...createTestProjectConfigResources(),
        clientId: "test-client",
        permissions: OWNER_PERMISSIONS,
        appVersion: null,
        onMessage: vi.fn(),
        logger: asSessionLogger(logger),
        downloadTokenStore: asDownloadTokenStore(),
        pushNotifications: asPushNotifications(),
        paseoHome: path.join(workdir, "paseo-home"),
        projectIconStore: new ProjectIconStore({ paseoHome: path.join(workdir, "paseo-home") }),
        agentManager,
        agentStorage,
        projectRegistry,
        workspaceRegistry,
        scheduleService: asScheduleService(),
        checkoutDiffManager: asCheckoutDiffManager({
          subscribe: async () => ({
            initial: { cwd, files: [], error: null },
            unsubscribe: () => {},
          }),
          scheduleRefreshForCwd: () => {},
          onWorkspaceStateMayHaveChanged: () => {},
          invalidateForge: () => {},
          getMetrics: () => ({
            checkoutDiffTargetCount: 0,
            checkoutDiffSubscriptionCount: 0,
            checkoutDiffWatcherCount: 0,
            checkoutDiffFallbackRefreshTargetCount: 0,
          }),
          dispose: () => {},
        }),
        workspaceGitService: createNoopWorkspaceGitService(),
        daemonConfigStore: asDaemonConfigStore({
          get: () => ({ mcp: { injectIntoAgents: false }, providers: {} }),
          onChange: () => () => {},
        }),
        mcpBaseUrl: null,
        stt: null,
        tts: null,
        generateWorkspaceName: async () => ({ title: "Generated login fix", branch: null }),
        providerSnapshotManager: createProviderSnapshotManagerStub().manager,
        terminalManager: null,
      }),
    );

    await session.handleMessage({
      type: "create_agent_request",
      requestId: "req-create-second-title-first",
      workspaceId: "ws-second-title",
      config: { provider: "codex", cwd },
      initialPrompt: "Fix login bug",
      attachments: [],
    });
    await vi.runAllTimersAsync();
    const [firstAgent] = agentManager.listAgents();
    expect(firstAgent?.workspaceId).toBe("ws-second-title");

    await session.handleMessage({
      type: "create_agent_request",
      requestId: "req-create-second-title-second",
      workspaceId: "ws-second-title",
      config: { provider: "codex", cwd },
      initialPrompt: "Fix logout bug",
      attachments: [],
    });
    await vi.runAllTimersAsync();

    const secondAgent = agentManager.listAgents().find((agent) => agent.id !== firstAgent?.id);
    expect(secondAgent?.workspaceId).toBe("ws-second-title");
    expect((await agentStorage.get(secondAgent!.id))?.title).toBe("Fix logout bug");
  } finally {
    // Fake timers do not drain filesystem writes started by the initial prompt.
    await agentManager.flush();
    vi.useRealTimers();
    rmSync(workdir, { recursive: true, force: true });
  }
  // Also catch writes that teardown would otherwise abandon after deleting their directory.
  await agentManager.flush();
  expect(errors).toEqual([]);
});

test("create_agent_request does not publish the pre-prompt snapshot after the prompt starts", async () => {
  vi.useFakeTimers();
  const workdir = mkdtempSync(path.join(tmpdir(), "paseo-create-agent-live-state-"));
  const logger = createTestLogger();
  const agentStorage = new AgentStorage(path.join(workdir, "agents"), asSessionLogger(logger));
  // The test session's turn starts and then reports nothing, like a provider
  // that stays quiet until its turn ends.
  const agentManager = new AgentManager({
    clients: { codex: new CreateAgentTestClient() },
    registry: agentStorage,
    logger: asSessionLogger(logger),
    idFactory: () => "00000000-0000-4000-8000-000000000553",
  });
  try {
    const cwd = path.join(workdir, "repo");
    mkdirSync(cwd, { recursive: true });

    const projectRegistry = new FileBackedProjectRegistry(
      path.join(workdir, "projects.json"),
      asSessionLogger(logger),
    );
    const workspaceRegistry = createTestWorkspaceRegistry({
      paseoHome: workdir,
      logger: asSessionLogger(logger),
    });

    await projectRegistry.upsert(
      createPersistedProjectRecord({
        projectId: "proj-live-state",
        rootPath: cwd,
        kind: "git",
        displayName: "repo",
        createdAt: "2026-05-07T00:00:00.000Z",
        updatedAt: "2026-05-07T00:00:00.000Z",
      }),
    );
    await workspaceRegistry.upsert(
      createPersistedWorkspaceRecord({
        workspaceId: "ws-live-state",
        projectId: "proj-live-state",
        cwd,
        kind: "local_checkout",
        displayName: "repo",
        title: null,
        createdAt: "2026-05-07T00:00:00.000Z",
        updatedAt: "2026-05-07T00:00:00.000Z",
      }),
    );

    const agentUpdates: Extract<SessionOutboundMessage, { type: "agent_update" }>["payload"][] = [];
    const session = asTestSession(
      new Session({
        workspaceRuntimeStore: createWorkspaceRuntimeStore(),
        messageReceipts: createMessageReceiptsStub(),
        agentMessages: createAgentMessageDeliveryStub(),
        creationService: createTestCreationService(),
        ...createTestProjectConfigResources(),
        clientId: "test-client",
        permissions: OWNER_PERMISSIONS,
        appVersion: null,
        onMessage: (message) => {
          if (message.type === "agent_update") agentUpdates.push(message.payload);
        },
        logger: asSessionLogger(logger),
        downloadTokenStore: asDownloadTokenStore(),
        pushNotifications: asPushNotifications(),
        paseoHome: path.join(workdir, "paseo-home"),
        projectIconStore: new ProjectIconStore({ paseoHome: path.join(workdir, "paseo-home") }),
        agentManager,
        agentStorage,
        projectRegistry,
        workspaceRegistry,
        scheduleService: asScheduleService(),
        liveHeartbeats: asLiveHeartbeats(),
        checkoutDiffManager: asCheckoutDiffManager({
          subscribe: async () => ({
            initial: { cwd, files: [], error: null },
            unsubscribe: () => {},
          }),
          scheduleRefreshForCwd: () => {},
          onWorkspaceStateMayHaveChanged: () => {},
          invalidateForge: () => {},
          getMetrics: () => ({
            checkoutDiffTargetCount: 0,
            checkoutDiffSubscriptionCount: 0,
            checkoutDiffWatcherCount: 0,
            checkoutDiffFallbackRefreshTargetCount: 0,
          }),
          dispose: () => {},
        }),
        workspaceGitService: createNoopWorkspaceGitService(),
        daemonConfigStore: asDaemonConfigStore({
          get: () => ({ mcp: { injectIntoAgents: false }, providers: {} }),
          onChange: () => () => {},
        }),
        mcpBaseUrl: null,
        stt: null,
        tts: null,
        generateWorkspaceName: async () => null,
        providerSnapshotManager: createProviderSnapshotManagerStub().manager,
        terminalManager: null,
      }),
    );
    await activateAgentUpdatesSubscription(session, "sub-live-state");

    await session.handleMessage({
      type: "create_agent_request",
      requestId: "req-create-live-state",
      workspaceId: "ws-live-state",
      config: { provider: "codex", cwd },
      initialPrompt: "Print the report",
      attachments: [],
    });
    await vi.runAllTimersAsync();

    const [createdAgent] = agentManager.listAgents();
    expect(createdAgent?.lifecycle).toBe("running");
    const upserts = agentUpdates.flatMap((update) =>
      update.kind === "upsert" && update.agent.id === createdAgent?.id ? [update.agent] : [],
    );
    expect(upserts.length).toBeGreaterThan(0);
    // A client keeps the last update it hears, so the latest one must be the running agent.
    expect(upserts.at(-1)).toMatchObject({ status: "running" });
    const updatedAt = upserts.map((agent) => Date.parse(agent.updatedAt));
    expect(updatedAt).toEqual([...updatedAt].sort((left, right) => left - right));
  } finally {
    // Drain snapshot writes before removing their storage directory.
    await agentManager.flush();
    vi.useRealTimers();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("unsupported persisted agents are excluded from active lists but preserved in history payloads", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const storedRecord: StoredAgentRecord = {
    id: "agent-unsupported",
    provider: "gemini",
    cwd: path.resolve("/tmp/history"),
    workspaceId: "ws-repo-running",
    createdAt: "2026-04-13T10:13:11.457Z",
    updatedAt: "2026-04-13T10:16:06.556Z",
    lastActivityAt: "2026-04-13T10:16:06.556Z",
    lastUserMessageAt: "2026-04-13T10:13:11.911Z",
    title: "Interactive Session",
    labels: {},
    metadata: {},
    lastStatus: "closed",
    lastModeId: "default",
    config: {
      modeId: "default",
      model: "gemini-2.5-flash",
    },
    runtimeInfo: {
      provider: "gemini",
      sessionId: "61c738df-7ba4-49c2-a8fd-07c1395ad1c7",
      model: "gemini-2.5-flash",
      modeId: "default",
    },
    persistence: {
      provider: "gemini",
      sessionId: "61c738df-7ba4-49c2-a8fd-07c1395ad1c7",
    },
    archivedAt: "2026-04-13T10:16:06.514Z",
  };

  const session = createSessionForWorkspaceTests({
    appVersion: "0.1.45",
    onMessage: (message) => {
      if (isSessionOutboundMessage(message)) emitted.push(message);
    },
    agentStorage: {
      records: () => [storedRecord],
      get: async (agentId: string) => (agentId === storedRecord.id ? storedRecord : null),
    },
  });
  session.projectRegistry.get = async (projectId: string) =>
    projectId === "proj-repo-running"
      ? createPersistedProjectRecord({
          projectId: "proj-repo-running",
          rootPath: REPO_CWD,
          kind: "non_git",
          displayName: "repo",
          createdAt: "2026-03-01T12:00:00.000Z",
          updatedAt: "2026-03-01T12:00:00.000Z",
        })
      : null;

  await expect(session.listAgentPayloads()).resolves.toEqual([]);

  await expect(session.listAgentPayloads({ includeUnavailablePersisted: true })).resolves.toEqual(
    [],
  );

  session.updateClientCapabilities({ [CLIENT_CAPS.allProviders]: true });
  await session.handleMessage({
    type: "fetch_agent_history_request",
    requestId: "req-unsupported-history",
  });
  const historyResponse = findByType(emitted, "fetch_agent_history_response");
  expect(historyResponse?.payload.entries.map((entry) => entry.agent)).toEqual([
    expect.objectContaining({
      id: "agent-unsupported",
      provider: "gemini",
      providerUnavailable: true,
      persistence: null,
    }),
  ]);

  await expect(session.getAgentPayloadById("agent-unsupported")).resolves.toEqual(
    expect.objectContaining({
      id: "agent-unsupported",
      provider: "gemini",
      providerUnavailable: true,
      persistence: null,
    }),
  );
});

test("agent_update placement does not refresh git snapshots", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const getSnapshot = vi.fn(async () => {
    throw new Error("getSnapshot should not be called for agent_update placement");
  });
  const workspaceGitService = {
    ...createNoopWorkspaceGitService(),
    getSnapshot,
  };
  const session = asTestSession(
    createSessionForWorkspaceTests({
      onMessage: (message) => emitted.push(message),
      workspaceGitService,
    }),
  );
  const project = createPersistedProjectRecord({
    projectId: "proj-1",
    rootPath: REPO_CWD,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-1",
    projectId: project.projectId,
    cwd: REPO_CWD,
    kind: "local_checkout",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });

  session.projectRegistry.get = async (id: string) => (id === project.projectId ? project : null);
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    workspace,
  ];
  session.workspaceRegistry.get = async (id: string) =>
    id === workspace.workspaceId ? workspace : null;
  await activateAgentUpdatesSubscription(session, "sub-agents", {});

  await session.agentUpdates.forwardLiveAgent(
    makeManagedAgent({
      id: "agent-1",
      cwd: REPO_CWD,
      workspaceId: workspace.workspaceId,
      lifecycle: "running",
      updatedAt: "2026-03-30T15:00:00.000Z",
    }),
  );

  expect(getSnapshot).not.toHaveBeenCalled();
  expect(emitted.find((message) => message.type === "agent_update")?.payload).toMatchObject({
    kind: "upsert",
    agent: {
      id: "agent-1",
      status: "running",
    },
    project: {
      projectKey: "proj-1",
      projectName: "repo",
    },
  });
});

test("agent_update emits remove when the agent has no workspaceId", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const getSnapshot = vi.fn(async () => {
    throw new Error("getSnapshot should not be called for unregistered agent_update placement");
  });
  const project = createPersistedProjectRecord({
    projectId: "proj-1",
    rootPath: REPO_CWD,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-03-30T15:00:00.000Z",
    updatedAt: "2026-03-30T15:00:00.000Z",
  });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-1",
    projectId: project.projectId,
    cwd: REPO_CWD,
    kind: "local_checkout",
    displayName: "main",
    createdAt: "2026-03-30T15:00:00.000Z",
    updatedAt: "2026-03-30T15:00:00.000Z",
  });
  const session = asTestSession(
    createSessionForWorkspaceTests({
      onMessage: (message) => emitted.push(message),
      workspaceGitService: {
        ...createNoopWorkspaceGitService(),
        getSnapshot,
      },
    }),
  );
  session.projectRegistry.get = async (id: string) => (id === project.projectId ? project : null);
  session.workspaceRegistry.listActive = async () => [workspace];
  session.workspaceRegistry.get = async (id: string) =>
    id === workspace.workspaceId ? workspace : null;

  await activateAgentUpdatesSubscription(session, "sub-agents", {});

  // First include the agent in the subscription, then forward an update with no workspaceId.
  await session.agentUpdates.forwardLiveAgent(
    makeManagedAgent({
      id: "agent-1",
      cwd: REPO_CWD,
      workspaceId: workspace.workspaceId,
      lifecycle: "running",
      updatedAt: "2026-03-30T15:00:00.000Z",
    }),
  );
  emitted.length = 0;

  await session.agentUpdates.forwardLiveAgent(
    makeManagedAgent({
      id: "agent-1",
      cwd: UNREGISTERED_CWD,
      lifecycle: "running",
      updatedAt: "2026-03-30T15:00:01.000Z",
    }),
  );

  expect(getSnapshot).not.toHaveBeenCalled();
  const update = emitted.find((message) => message.type === "agent_update");
  expect(update?.payload).toMatchObject({
    kind: "remove",
    agentId: "agent-1",
  });
});

test("archive emits an authoritative agent_update upsert for subscribed clients", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const archivedRecord = {
    id: "agent-1",
    provider: "codex",
    cwd: REPO_CWD,
    workspaceId: "ws-1",
    createdAt: "2026-03-30T15:00:00.000Z",
    updatedAt: "2026-03-30T15:00:00.000Z",
    lastActivityAt: "2026-03-30T15:00:00.000Z",
    lastUserMessageAt: null,
    lastStatus: "idle",
    lastModeId: null,
    runtimeInfo: null,
    config: {
      provider: "codex",
      cwd: REPO_CWD,
    },
    persistence: null,
    title: "Archive me",
    labels: {},
    requiresAttention: false,
    attentionReason: null,
    attentionTimestamp: null,
    archivedAt: null,
  };

  const logger = {
    child: () => logger,
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };

  const session = asTestSession(
    new Session({
      workspaceRuntimeStore: createWorkspaceRuntimeStore(),
      messageReceipts: createMessageReceiptsStub(),
      agentMessages: createAgentMessageDeliveryStub(),
      creationService: createTestCreationService(),
      ...createTestProjectConfigResources(),
      clientId: "test-client",
      permissions: OWNER_PERMISSIONS,
      onMessage: (message) => emitted.push(message),
      logger: asSessionLogger(logger),
      downloadTokenStore: asDownloadTokenStore(),
      pushNotifications: asPushNotifications(),
      paseoHome: "/tmp/paseo-test",
      projectIconStore: new ProjectIconStore({ paseoHome: "/tmp/paseo-test" }),
      agentManager: asAgentManager({
        subscribe: () => () => {},
        listAgents: () => [],
        getAgent: () => null,
        archiveAgentForClient: async () => {
          const archivedAt = new Date().toISOString();
          Object.assign(archivedRecord, {
            archivedAt,
            updatedAt: archivedAt,
          });
          return { archivedAt };
        },
        notifyAgentState: () => {},
      }),
      agentStorage: asAgentStorage({
        records: () => [archivedRecord],
        get: async (agentId: string) => (agentId === archivedRecord.id ? archivedRecord : null),
        upsert: async (record: typeof archivedRecord) => {
          Object.assign(archivedRecord, record);
        },
      }),
      projectRegistry: (() => {
        const proj = createPersistedProjectRecord({
          projectId: "proj-1",
          rootPath: REPO_CWD,
          kind: "non_git",
          displayName: "repo",
          createdAt: "2026-03-01T12:00:00.000Z",
          updatedAt: "2026-03-01T12:00:00.000Z",
        });
        return {
          initialize: async () => {},
          existsOnDisk: async () => true,
          list: async () => [proj],
          get: async (id: string) => (id === "proj-1" ? proj : null),
          upsert: async () => {},
          archive: async () => {},
          remove: async () => {},
        };
      })(),
      workspaceRegistry: (() => {
        const ws = createPersistedWorkspaceRecord({
          workspaceId: "ws-1",
          projectId: "proj-1",
          cwd: REPO_CWD,
          kind: "directory",
          displayName: "repo",
          createdAt: "2026-03-01T12:00:00.000Z",
          updatedAt: "2026-03-01T12:00:00.000Z",
        });
        return {
          initialize: async () => {},
          hasPersistedState: async () => true,
          listActive: async function () {
            return (await this.listAll()).filter((record) => !record.archivedAt);
          },
          ...workspaceReadsFromListAll,
          listAll: async () => [ws],
          get: async (id: string) => (id === "ws-1" ? ws : null),
          upsert: async () => {},
          archive: async () => {},
          remove: async () => {},
        };
      })(),
      scheduleService: asScheduleService(),
      liveHeartbeats: asLiveHeartbeats(),
      checkoutDiffManager: asCheckoutDiffManager({
        subscribe: async () => ({
          initial: { cwd: REPO_CWD, files: [], error: null },
          unsubscribe: () => {},
        }),
        scheduleRefreshForCwd: () => {},
        onWorkspaceStateMayHaveChanged: () => {},
        invalidateForge: () => {},
        getMetrics: () => ({
          checkoutDiffTargetCount: 0,
          checkoutDiffSubscriptionCount: 0,
          checkoutDiffWatcherCount: 0,
          checkoutDiffFallbackRefreshTargetCount: 0,
        }),
        dispose: () => {},
      }),
      workspaceGitService: createNoopWorkspaceGitService(),
      daemonConfigStore: asDaemonConfigStore({
        get: () => ({ mcp: { injectIntoAgents: false }, providers: {} }),
        onChange: () => () => {},
      }),
      mcpBaseUrl: null,
      stt: null,
      tts: null,
      providerSnapshotManager: createProviderSnapshotManagerStub().manager,
      terminalManager: null,
    }),
  );

  await activateAgentUpdatesSubscription(session, "sub-agents", { includeArchived: true });

  await session.handleArchiveAgentRequest("agent-1", "req-archive");

  const update = emitted.find((message) => message.type === "agent_update");
  expect(update?.payload).toMatchObject({
    kind: "upsert",
    agent: {
      id: "agent-1",
      archivedAt: expect.any(String),
    },
  });
  expect(emitted.find((message) => message.type === "agent_archived")?.payload).toMatchObject({
    agentId: "agent-1",
    archivedAt: expect.any(String),
    requestId: "req-archive",
  });
});

test("workspace clear attention responds with an error instead of timing out", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests({ onMessage: (message) => emitted.push(message) });
  session.workspaceRegistry.get = async () => null;

  await session.handleMessage({
    type: "workspace.clear_attention.request",
    workspaceId: "missing-workspace",
    requestId: "req-1",
  });

  expect(findByType(emitted, "workspace.clear_attention.response").payload).toMatchObject({
    requestId: "req-1",
    workspaceId: "missing-workspace",
    clearedAgentIds: [],
    success: false,
    error: "Workspace not found: missing-workspace",
  });
});

test("workspace mark unread selects the newest finished workspace root", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: REPO_CWD,
    projectId: REPO_CWD,
    cwd: REPO_CWD,
    kind: "directory",
    displayName: "repo",
    createdAt: "2026-03-30T15:00:00.000Z",
    updatedAt: "2026-03-30T15:00:00.000Z",
  });
  const project = createPersistedProjectRecord({
    projectId: REPO_CWD,
    rootPath: REPO_CWD,
    kind: "non_git",
    displayName: "repo",
    createdAt: "2026-03-30T15:00:00.000Z",
    updatedAt: "2026-03-30T15:00:00.000Z",
  });
  const storedRecords = new Map<string, StoredAgentRecord>([
    [
      "root-agent",
      makeStoredAgent({
        id: "root-agent",
        cwd: REPO_CWD,
        workspaceId: workspace.workspaceId,
        updatedAt: "2026-03-30T16:00:00.000Z",
      }),
    ],
    [
      "newer-child",
      makeStoredAgent({
        id: "newer-child",
        cwd: REPO_CWD,
        workspaceId: workspace.workspaceId,
        updatedAt: "2026-03-30T17:00:00.000Z",
        labels: { "paseo.parent-agent-id": "root-agent" },
      }),
    ],
  ]);
  const markedAgentIds: string[] = [];
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => emitted.push(message),
    agentManager: {
      markAgentUnread: async (agentId: string) => {
        markedAgentIds.push(agentId);
      },
    },
  });

  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    workspace,
  ];
  session.workspaceRegistry.get = async (id: string) =>
    id === workspace.workspaceId ? workspace : null;
  session.projectRegistry.list = async () => [project];
  session.projectRegistry.get = async (id: string) => (id === project.projectId ? project : null);
  session.listAgentPayloads = async () =>
    Array.from(storedRecords.values()).map((record) =>
      makeAgent({
        id: record.id,
        cwd: record.cwd,
        workspaceId: record.workspaceId,
        status: record.lastStatus,
        updatedAt: record.updatedAt,
        requiresAttention: record.requiresAttention,
        attentionReason: record.attentionReason,
        attentionTimestamp: record.attentionTimestamp,
        labels: record.labels,
      }),
    );

  await session.handleMessage({
    type: "workspace.mark_unread.request",
    workspaceId: workspace.workspaceId,
    requestId: "req-mark-unread",
  });

  expect(markedAgentIds).toEqual(["root-agent"]);
  expect(findByType(emitted, "workspace.mark_unread.response").payload).toEqual({
    requestId: "req-mark-unread",
    workspaceId: workspace.workspaceId,
    markedAgentId: "root-agent",
    success: true,
    error: null,
  });
});

test("workspace mark unread selects a finished cross-workspace child with scoped parent context", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: REPO_CWD,
    projectId: REPO_CWD,
    cwd: REPO_CWD,
    kind: "directory",
    displayName: "repo",
    createdAt: "2026-03-30T15:00:00.000Z",
    updatedAt: "2026-03-30T15:00:00.000Z",
  });
  const project = createPersistedProjectRecord({
    projectId: REPO_CWD,
    rootPath: REPO_CWD,
    kind: "non_git",
    displayName: "repo",
    createdAt: "2026-03-30T15:00:00.000Z",
    updatedAt: "2026-03-30T15:00:00.000Z",
  });
  const storedRecords = new Map<string, StoredAgentRecord>([
    [
      "root-agent",
      makeStoredAgent({
        id: "root-agent",
        cwd: REPO_CWD,
        workspaceId: "parent-workspace",
        updatedAt: "2026-03-30T16:00:00.000Z",
      }),
    ],
    [
      "newer-child",
      makeStoredAgent({
        id: "newer-child",
        cwd: REPO_CWD,
        workspaceId: workspace.workspaceId,
        updatedAt: "2026-03-30T17:00:00.000Z",
        labels: { "paseo.parent-agent-id": "root-agent" },
      }),
    ],
  ]);
  const markedAgentIds: string[] = [];
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => emitted.push(message),
    agentManager: {
      markAgentUnread: async (agentId: string) => {
        markedAgentIds.push(agentId);
      },
    },
  });

  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    workspace,
  ];
  session.workspaceRegistry.get = async (id: string) =>
    id === workspace.workspaceId ? workspace : null;
  session.projectRegistry.list = async () => [project];
  session.projectRegistry.get = async (id: string) => (id === project.projectId ? project : null);
  const home = mkdtempSync(path.join(tmpdir(), "mark-unread-parent-"));
  const storage = new AgentStorage(path.join(home, "agents"), pino({ level: "silent" }));
  for (const record of storedRecords.values()) await storage.upsert(record);
  const directory = new AgentDirectory({
    storage,
    manager: { listAgents: () => [], listBusyAgentIds: () => [] },
    workspaces: {
      get: async () => null,
      listMetadataByIds: async () => new Map(),
      listWorkspaceIdsByFilter: async () => [],
    },
    projectLive: async () => {
      throw new Error("No live agents");
    },
    projectStored: (record) => projectTestStoredAgent(record, { validProviders: ["codex"] }),
    isProviderVisible: () => true,
    registeredProviders: () => ["codex"],
  });
  session.listAgentPayloads = (filter) =>
    directory.list(filter as Parameters<AgentDirectory["list"]>[0]);
  try {
    await session.handleMessage({
      type: "workspace.mark_unread.request",
      workspaceId: workspace.workspaceId,
      requestId: "req-mark-unread",
    });

    expect(markedAgentIds).toEqual(["newer-child"]);
    expect(findByType(emitted, "workspace.mark_unread.response").payload).toEqual({
      requestId: "req-mark-unread",
      workspaceId: workspace.workspaceId,
      markedAgentId: "newer-child",
      success: true,
      error: null,
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("workspace mark unread marks a read errored root agent", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: REPO_CWD,
    projectId: REPO_CWD,
    cwd: REPO_CWD,
    kind: "directory",
    displayName: "repo",
    createdAt: "2026-03-30T15:00:00.000Z",
    updatedAt: "2026-03-30T15:00:00.000Z",
  });
  const markedAgentIds: string[] = [];
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => emitted.push(message),
    agentManager: {
      markAgentUnread: async (agentId: string) => {
        markedAgentIds.push(agentId);
      },
    },
  });
  session.workspaceRegistry.get = async (id: string) =>
    id === workspace.workspaceId ? workspace : null;
  session.listAgentPayloads = async () => [
    makeAgent({
      id: "errored-agent",
      cwd: REPO_CWD,
      workspaceId: workspace.workspaceId,
      status: "error",
      updatedAt: "2026-03-30T16:00:00.000Z",
      requiresAttention: false,
    }),
  ];

  await session.handleMessage({
    type: "workspace.mark_unread.request",
    workspaceId: workspace.workspaceId,
    requestId: "req-mark-unread",
  });

  expect(markedAgentIds).toEqual(["errored-agent"]);
  expect(findByType(emitted, "workspace.mark_unread.response").payload).toMatchObject({
    markedAgentId: "errored-agent",
    success: true,
  });
});

test("workspace mark unread rejects workspaces without a read root agent", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: REPO_CWD,
    projectId: REPO_CWD,
    cwd: REPO_CWD,
    kind: "directory",
    displayName: "repo",
    createdAt: "2026-03-30T15:00:00.000Z",
    updatedAt: "2026-03-30T15:00:00.000Z",
  });
  const session = createSessionForWorkspaceTests({ onMessage: (message) => emitted.push(message) });
  session.workspaceRegistry.get = async (id: string) =>
    id === workspace.workspaceId ? workspace : null;
  session.listAgentPayloads = async () => [];

  await session.handleMessage({
    type: "workspace.mark_unread.request",
    workspaceId: workspace.workspaceId,
    requestId: "req-mark-unread",
  });

  expect(findByType(emitted, "workspace.mark_unread.response").payload).toEqual({
    requestId: "req-mark-unread",
    workspaceId: workspace.workspaceId,
    markedAgentId: null,
    success: false,
    error: `Workspace has no read agent to mark unread: ${workspace.workspaceId}`,
  });
});

test("close_items_request archives agents and kills terminals in one batch", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const archivedAt = "2026-04-01T00:00:00.000Z";
  const sessionLogger = {
    child: () => sessionLogger,
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  const archivedRecord = {
    id: "agent-1",
    provider: "codex",
    cwd: REPO_CWD,
    workspaceId: "ws-close",
    model: null,
    thinkingOptionId: null,
    effectiveThinkingOptionId: null,
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
    lastUserMessageAt: null,
    status: "idle",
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
    runtimeInfo: { provider: "codex", sessionId: null },
    title: null,
    labels: {},
    requiresAttention: false,
    attentionReason: null,
    attentionTimestamp: null,
    archivedAt: null,
  };
  const killTerminal = vi.fn();
  const archiveAgentForClient = vi.fn(async () => ({ archivedAt }));
  const session = asTestSession(
    new Session({
      workspaceRuntimeStore: createWorkspaceRuntimeStore(),
      messageReceipts: createMessageReceiptsStub(),
      agentMessages: createAgentMessageDeliveryStub(),
      creationService: createTestCreationService(),
      ...createTestProjectConfigResources(),
      clientId: "test-client",
      permissions: OWNER_PERMISSIONS,
      onMessage: (message) => emitted.push(message),
      logger: asSessionLogger(sessionLogger),
      downloadTokenStore: asDownloadTokenStore(),
      pushNotifications: asPushNotifications(),
      paseoHome: "/tmp/paseo-test",
      projectIconStore: new ProjectIconStore({ paseoHome: "/tmp/paseo-test" }),
      agentManager: asAgentManager({
        subscribe: () => () => {},
        listAgents: () => [],
        getAgent: (agentId: string) => (agentId === "agent-1" ? { id: agentId } : null),
        archiveAgentForClient,
        notifyAgentState: () => {},
      }),
      agentStorage: asAgentStorage({
        get: async (agentId: string) => {
          if (agentId !== "agent-1") {
            return null;
          }
          archivedRecord.archivedAt = archivedAt;
          archivedRecord.updatedAt = archivedAt;
          return archivedRecord;
        },
      }),
      projectRegistry: (() => {
        const proj = createPersistedProjectRecord({
          projectId: "proj-close",
          rootPath: REPO_CWD,
          kind: "non_git",
          displayName: "repo",
          createdAt: "2026-03-01T12:00:00.000Z",
          updatedAt: "2026-03-01T12:00:00.000Z",
        });
        return {
          initialize: async () => {},
          existsOnDisk: async () => true,
          list: async () => [proj],
          get: async (id: string) => (id === "proj-close" ? proj : null),
          upsert: async () => {},
          archive: async () => {},
          remove: async () => {},
        };
      })(),
      workspaceRegistry: (() => {
        const ws = createPersistedWorkspaceRecord({
          workspaceId: "ws-close",
          projectId: "proj-close",
          cwd: REPO_CWD,
          kind: "directory",
          displayName: "repo",
          createdAt: "2026-03-01T12:00:00.000Z",
          updatedAt: "2026-03-01T12:00:00.000Z",
        });
        return {
          initialize: async () => {},
          hasPersistedState: async () => true,
          listActive: async function () {
            return (await this.listAll()).filter((record) => !record.archivedAt);
          },
          ...workspaceReadsFromListAll,
          listAll: async () => [ws],
          get: async (id: string) => (id === "ws-close" ? ws : null),
          upsert: async () => {},
          archive: async () => {},
          remove: async () => {},
        };
      })(),
      scheduleService: asScheduleService(),
      liveHeartbeats: asLiveHeartbeats(),
      checkoutDiffManager: asCheckoutDiffManager({
        subscribe: async () => ({
          initial: { cwd: "/tmp", files: [], error: null },
          unsubscribe: () => {},
        }),
        scheduleRefreshForCwd: () => {},
        onWorkspaceStateMayHaveChanged: () => {},
        invalidateForge: () => {},
        getMetrics: () => ({
          checkoutDiffTargetCount: 0,
          checkoutDiffSubscriptionCount: 0,
          checkoutDiffWatcherCount: 0,
          checkoutDiffFallbackRefreshTargetCount: 0,
        }),
        dispose: () => {},
      }),
      workspaceGitService: createNoopWorkspaceGitService(),
      daemonConfigStore: asDaemonConfigStore({
        get: () => ({ mcp: { injectIntoAgents: false }, providers: {} }),
        onChange: () => () => {},
      }),
      mcpBaseUrl: null,
      stt: null,
      tts: null,
      providerSnapshotManager: createProviderSnapshotManagerStub().manager,
      terminalManager: asTerminalManager({
        killTerminal,
        subscribeTerminalsChanged: () => () => {},
      }),
    }),
  );

  await activateAgentUpdatesSubscription(session, "sub-agents", { includeArchived: true });

  await session.handleMessage({
    type: "close_items_request",
    agentIds: ["agent-1"],
    terminalIds: ["term-1"],
    requestId: "req-close-items",
  });

  expect(archiveAgentForClient).toHaveBeenCalledWith("agent-1");
  expect(killTerminal).toHaveBeenCalledWith("term-1");
  expect(emitted.find((message) => message.type === "close_items_response")?.payload).toEqual({
    agents: [{ agentId: "agent-1", archivedAt }],
    terminals: [{ terminalId: "term-1", success: true }],
    requestId: "req-close-items",
  });
  expect(emitted.find((message) => message.type === "agent_update")?.payload).toMatchObject({
    kind: "upsert",
    agent: {
      id: "agent-1",
      archivedAt,
    },
  });
});

test("close_items_request archives stored agents that are not currently loaded", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const sessionLogger = {
    child: () => sessionLogger,
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  const liveArchivedAt = "2026-04-01T00:00:00.000Z";
  const storedAgentId = "agent-stored";
  const liveRecord = {
    ...makeAgent({
      id: "agent-live",
      cwd: REPO_CWD,
      status: "idle",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
    archivedAt: null as string | null,
  };
  const storedRecord = {
    ...makeAgent({
      id: storedAgentId,
      cwd: REPO_CWD,
      status: "idle",
      updatedAt: "2026-03-01T12:05:00.000Z",
    }),
    archivedAt: null as string | null,
  };
  const upsertStoredRecord = vi.fn(async (record: typeof storedRecord) => {
    if (record.id === storedAgentId) {
      storedRecord.archivedAt = record.archivedAt;
      storedRecord.updatedAt = record.updatedAt;
      storedRecord.status = record.status;
      storedRecord.requiresAttention = record.requiresAttention;
      storedRecord.attentionReason = record.attentionReason;
      storedRecord.attentionTimestamp = record.attentionTimestamp;
    }
  });

  const session = asTestSession(
    new Session({
      workspaceRuntimeStore: createWorkspaceRuntimeStore(),
      messageReceipts: createMessageReceiptsStub(),
      agentMessages: createAgentMessageDeliveryStub(),
      creationService: createTestCreationService(),
      ...createTestProjectConfigResources(),
      clientId: "test-client",
      permissions: OWNER_PERMISSIONS,
      onMessage: (message) => emitted.push(message),
      logger: asSessionLogger(sessionLogger),
      downloadTokenStore: asDownloadTokenStore(),
      pushNotifications: asPushNotifications(),
      paseoHome: "/tmp/paseo-test",
      projectIconStore: new ProjectIconStore({ paseoHome: "/tmp/paseo-test" }),
      agentManager: asAgentManager({
        subscribe: () => () => {},
        listAgents: () => [],
        getAgent: (agentId: string) => (agentId === "agent-live" ? { id: agentId } : null),
        archiveAgentForClient: async (agentId: string) => {
          if (agentId === "agent-live") {
            liveRecord.archivedAt = liveArchivedAt;
            liveRecord.updatedAt = liveArchivedAt;
            return { archivedAt: liveArchivedAt };
          }
          if (agentId !== storedAgentId) {
            throw new Error(`Unexpected archive: ${agentId}`);
          }
          const archivedAt = new Date().toISOString();
          storedRecord.archivedAt = archivedAt;
          storedRecord.updatedAt = archivedAt;
          storedRecord.status = "completed";
          storedRecord.requiresAttention = false;
          storedRecord.attentionReason = null;
          storedRecord.attentionTimestamp = null;
          return { archivedAt };
        },
        notifyAgentState: () => {},
      }),
      agentStorage: asAgentStorage({
        get: async (agentId: string) => {
          if (agentId === "agent-live") {
            return liveRecord;
          }
          if (agentId === storedAgentId) {
            return storedRecord;
          }
          return null;
        },
        upsert: upsertStoredRecord,
      }),
      projectRegistry: (() => {
        const proj = createPersistedProjectRecord({
          projectId: "proj-stored",
          rootPath: REPO_CWD,
          kind: "non_git",
          displayName: "repo",
          createdAt: "2026-03-01T12:00:00.000Z",
          updatedAt: "2026-03-01T12:00:00.000Z",
        });
        return {
          initialize: async () => {},
          existsOnDisk: async () => true,
          list: async () => [proj],
          get: async (id: string) => (id === "proj-stored" ? proj : null),
          upsert: async () => {},
          archive: async () => {},
          remove: async () => {},
        };
      })(),
      workspaceRegistry: (() => {
        const ws = createPersistedWorkspaceRecord({
          workspaceId: "ws-stored",
          projectId: "proj-stored",
          cwd: REPO_CWD,
          kind: "directory",
          displayName: "repo",
          createdAt: "2026-03-01T12:00:00.000Z",
          updatedAt: "2026-03-01T12:00:00.000Z",
        });
        return {
          initialize: async () => {},
          hasPersistedState: async () => true,
          listActive: async function () {
            return (await this.listAll()).filter((record) => !record.archivedAt);
          },
          ...workspaceReadsFromListAll,
          listAll: async () => [ws],
          get: async (id: string) => (id === "ws-stored" ? ws : null),
          upsert: async () => {},
          archive: async () => {},
          remove: async () => {},
        };
      })(),
      scheduleService: asScheduleService(),
      liveHeartbeats: asLiveHeartbeats(),
      checkoutDiffManager: asCheckoutDiffManager({
        subscribe: async () => ({
          initial: { cwd: "/tmp", files: [], error: null },
          unsubscribe: () => {},
        }),
        scheduleRefreshForCwd: () => {},
        onWorkspaceStateMayHaveChanged: () => {},
        invalidateForge: () => {},
        getMetrics: () => ({
          checkoutDiffTargetCount: 0,
          checkoutDiffSubscriptionCount: 0,
          checkoutDiffWatcherCount: 0,
          checkoutDiffFallbackRefreshTargetCount: 0,
        }),
        dispose: () => {},
      }),
      workspaceGitService: createNoopWorkspaceGitService(),
      daemonConfigStore: asDaemonConfigStore({
        get: () => ({ mcp: { injectIntoAgents: false }, providers: {} }),
        onChange: () => () => {},
      }),
      mcpBaseUrl: null,
      stt: null,
      tts: null,
      providerSnapshotManager: createProviderSnapshotManagerStub().manager,
      terminalManager: null,
    }),
  );

  await activateAgentUpdatesSubscription(session, "sub-agents", { includeArchived: true });

  await session.handleMessage({
    type: "close_items_request",
    agentIds: ["agent-live", storedAgentId],
    terminalIds: [],
    requestId: "req-close-stored",
  });

  expect(storedRecord.archivedAt).toEqual(expect.any(String));
  expect(emitted.find((message) => message.type === "close_items_response")?.payload).toEqual({
    agents: [
      { agentId: "agent-live", archivedAt: liveArchivedAt },
      { agentId: storedAgentId, archivedAt: storedRecord.archivedAt },
    ],
    terminals: [],
    requestId: "req-close-stored",
  });
  expect(sessionLogger.warn).not.toHaveBeenCalled();
});

test("close_items_request continues after an archive failure", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const sessionLogger = {
    child: () => sessionLogger,
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  const archivedAt = "2026-04-01T00:00:00.000Z";
  const goodRecord = {
    ...makeAgent({
      id: "agent-good",
      cwd: REPO_CWD,
      workspaceId: "ws-err",
      status: "idle",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
    archivedAt: null as string | null,
  };
  const killTerminalBestEffort = vi.fn();
  const session = asTestSession(
    new Session({
      workspaceRuntimeStore: createWorkspaceRuntimeStore(),
      messageReceipts: createMessageReceiptsStub(),
      agentMessages: createAgentMessageDeliveryStub(),
      creationService: createTestCreationService(),
      ...createTestProjectConfigResources(),
      clientId: "test-client",
      permissions: OWNER_PERMISSIONS,
      onMessage: (message) => emitted.push(message),
      logger: asSessionLogger(sessionLogger),
      downloadTokenStore: asDownloadTokenStore(),
      pushNotifications: asPushNotifications(),
      paseoHome: "/tmp/paseo-test",
      projectIconStore: new ProjectIconStore({ paseoHome: "/tmp/paseo-test" }),
      agentManager: asAgentManager({
        subscribe: () => () => {},
        listAgents: () => [],
        getAgent: (agentId: string) =>
          agentId === "agent-bad" || agentId === "agent-good" ? { id: agentId } : null,
        archiveAgentForClient: async (agentId: string) => {
          if (agentId === "agent-bad") {
            throw new Error("archive failed");
          }
          return { archivedAt };
        },
        notifyAgentState: () => {},
      }),
      agentStorage: asAgentStorage({
        get: async (agentId: string) => {
          if (agentId !== "agent-good") {
            return null;
          }
          goodRecord.archivedAt = archivedAt;
          goodRecord.updatedAt = archivedAt;
          return goodRecord;
        },
      }),
      projectRegistry: (() => {
        const proj = createPersistedProjectRecord({
          projectId: "proj-err",
          rootPath: REPO_CWD,
          kind: "non_git",
          displayName: "repo",
          createdAt: "2026-03-01T12:00:00.000Z",
          updatedAt: "2026-03-01T12:00:00.000Z",
        });
        return {
          initialize: async () => {},
          existsOnDisk: async () => true,
          list: async () => [proj],
          get: async (id: string) => (id === "proj-err" ? proj : null),
          upsert: async () => {},
          archive: async () => {},
          remove: async () => {},
        };
      })(),
      workspaceRegistry: (() => {
        const ws = createPersistedWorkspaceRecord({
          workspaceId: "ws-err",
          projectId: "proj-err",
          cwd: REPO_CWD,
          kind: "directory",
          displayName: "repo",
          createdAt: "2026-03-01T12:00:00.000Z",
          updatedAt: "2026-03-01T12:00:00.000Z",
        });
        return {
          initialize: async () => {},
          hasPersistedState: async () => true,
          listActive: async function () {
            return (await this.listAll()).filter((record) => !record.archivedAt);
          },
          ...workspaceReadsFromListAll,
          listAll: async () => [ws],
          get: async (id: string) => (id === "ws-err" ? ws : null),
          upsert: async () => {},
          archive: async () => {},
          remove: async () => {},
        };
      })(),
      scheduleService: asScheduleService(),
      liveHeartbeats: asLiveHeartbeats(),
      checkoutDiffManager: asCheckoutDiffManager({
        subscribe: async () => ({
          initial: { cwd: "/tmp", files: [], error: null },
          unsubscribe: () => {},
        }),
        scheduleRefreshForCwd: () => {},
        onWorkspaceStateMayHaveChanged: () => {},
        invalidateForge: () => {},
        getMetrics: () => ({
          checkoutDiffTargetCount: 0,
          checkoutDiffSubscriptionCount: 0,
          checkoutDiffWatcherCount: 0,
          checkoutDiffFallbackRefreshTargetCount: 0,
        }),
        dispose: () => {},
      }),
      workspaceGitService: createNoopWorkspaceGitService(),
      daemonConfigStore: asDaemonConfigStore({
        get: () => ({ mcp: { injectIntoAgents: false }, providers: {} }),
        onChange: () => () => {},
      }),
      mcpBaseUrl: null,
      stt: null,
      tts: null,
      providerSnapshotManager: createProviderSnapshotManagerStub().manager,
      terminalManager: asTerminalManager({
        killTerminal: killTerminalBestEffort,
        subscribeTerminalsChanged: () => () => {},
      }),
    }),
  );

  await activateAgentUpdatesSubscription(session, "sub-agents", { includeArchived: true });

  await session.handleMessage({
    type: "close_items_request",
    agentIds: ["agent-bad", "agent-good"],
    terminalIds: ["term-1"],
    requestId: "req-close-best-effort",
  });

  expect(killTerminalBestEffort).toHaveBeenCalledWith("term-1");
  expect(emitted.find((message) => message.type === "close_items_response")?.payload).toEqual({
    agents: [{ agentId: "agent-good", archivedAt }],
    failedAgents: [{ agentId: "agent-bad", error: "archive failed" }],
    terminals: [{ terminalId: "term-1", success: true }],
    requestId: "req-close-best-effort",
  });
  expect(emitted.find((message) => message.type === "agent_update")?.payload).toMatchObject({
    kind: "upsert",
    agent: {
      id: "agent-good",
      archivedAt,
    },
  });
  expect(sessionLogger.warn).toHaveBeenCalled();
});

test("close_items_request bounds archive concurrency and emits one workspace update per affected workspace", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const sessionLogger = {
    child: () => sessionLogger,
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  const archivedAt = "2026-04-01T00:00:00.000Z";
  const agentIds = Array.from({ length: 12 }, (_, index) => `agent-batch-${index}`);
  const records = new Map(
    agentIds.map((id, index) => [
      id,
      {
        ...makeAgent({
          id,
          cwd: REPO_CWD,
          workspaceId: index < 8 ? "ws-a" : "ws-b",
          status: "idle",
          updatedAt: "2026-03-01T12:00:00.000Z",
        }),
        archivedAt: null as string | null,
      },
    ]),
  );

  let inFlight = 0;
  let maxInFlight = 0;
  const archiveGates: Array<{ agentId: string; release: () => void }> = [];
  const agentSubscribers = new Set<(event: unknown) => void>();
  const project = createPersistedProjectRecord({
    projectId: "proj-batch",
    rootPath: REPO_CWD,
    kind: "non_git",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspaces = ["ws-a", "ws-b"].map((workspaceId) =>
    createPersistedWorkspaceRecord({
      workspaceId,
      projectId: "proj-batch",
      cwd: REPO_CWD,
      kind: "directory",
      displayName: workspaceId,
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
  );
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => emitted.push(message),
    agentManager: {
      subscribe: (listener: (event: unknown) => void) => {
        agentSubscribers.add(listener);
        return () => agentSubscribers.delete(listener);
      },
      listAgents: () => [],
      getAgent: (agentId: string) => (records.has(agentId) ? { id: agentId } : null),
      archiveAgentForClient: async (agentId: string) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise<void>((resolve) => {
          archiveGates.push({ agentId, release: resolve });
        });
        inFlight -= 1;
        const record = records.get(agentId);
        if (record) {
          record.archivedAt = archivedAt;
          record.updatedAt = archivedAt;
          for (const listener of agentSubscribers) {
            listener({
              type: "agent_state",
              agent: {
                id: record.id,
                provider: record.provider,
                cwd: record.cwd,
                workspaceId: record.workspaceId,
                owner: record.owner,
                session: null,
                capabilities: {
                  supportsModes: false,
                  supportsThinkingOptions: false,
                  supportsProviderOptions: false,
                  supportsSessionPersistence: true,
                  supportsSlashCommands: false,
                  supportsSteer: false,
                  supportsSubagents: false,
                  supportsFileSearch: false,
                  supportsPlanMode: false,
                },
                config: {
                  provider: record.provider,
                  cwd: record.cwd,
                  title: record.title,
                },
                runtimeInfo: record.runtimeInfo,
                lifecycle: "closed",
                createdAt: new Date(record.createdAt),
                updatedAt: new Date(archivedAt),
                availableModes: [],
                effectiveOptions: {},
                pendingPermissions: new Map(),
                lastStatus: record.lastStatus,
                attention: { requiresAttention: false },
                internal: false,
              },
            });
          }
        }
        return { archivedAt };
      },
      notifyAgentState: () => {},
    },
    agentStorage: {
      records: () => Array.from(records.values()),
      get: async (agentId: string) => records.get(agentId) ?? null,
    },
    projectRegistry: {
      initialize: async () => {},
      existsOnDisk: async () => true,
      list: async () => [project],
      get: async (id: string) => (id === "proj-batch" ? project : null),
      upsert: async () => {},
      archive: async () => {},
      remove: async () => {},
    },
    workspaceRegistry: {
      initialize: async () => {},
      hasPersistedState: async () => true,
      listActive: async () => workspaces,
      ...workspaceReadsFromListAll,
      listAll: async () => workspaces,
      get: async (id: string) => workspaces.find((ws) => ws.workspaceId === id) ?? null,
      update: async () => null,
      upsert: async () => {},
      archive: async () => {},
      remove: async () => {},
    },
    terminalManager: asTerminalManager({
      listDirectories: () => [],
      getTerminals: () => [],
      killTerminal: vi.fn(),
      subscribeTerminalsChanged: () => () => {},
    }),
  });

  session.buildWorkspaceDescriptorMap = async () =>
    new Map(
      (["ws-a", "ws-b", "ws-other"] as const).map((workspaceId) => {
        const activeCount = Array.from(records.values()).filter(
          (record) => record.workspaceId === workspaceId && !record.archivedAt,
        ).length;
        const isOther = workspaceId === "ws-other";
        let status: "running" | "idle" | "done" = "done";
        let activityAt: string | null = null;
        if (isOther) {
          status = "running";
          activityAt = "2026-04-01T00:01:00.000Z";
        } else if (activeCount > 0) {
          status = "idle";
          activityAt = `2026-04-01T00:00:0${activeCount}.000Z`;
        }
        return [
          workspaceId,
          {
            id: workspaceId,
            projectId: "proj-batch",
            projectDisplayName: "repo",
            projectRootPath: REPO_CWD,
            projectKind: "non_git",
            workspaceKind: "directory",
            name: workspaceId,
            status,
            activityAt,
          },
        ];
      }),
    );

  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "sub-ws",
    filter: undefined,
    subscribe: { subscriptionId: "sub-ws" },
  });
  expect(filterByType(emitted, "rpc_error")).toEqual([]);
  await activateAgentUpdatesSubscription(session, "sub-agents", { includeArchived: true });
  emitted.length = 0;

  const closeRequest = session.handleMessage({
    type: "close_items_request",
    agentIds,
    terminalIds: [],
    requestId: "req-close-bounded",
  });
  await vi.waitFor(() => expect(archiveGates).toHaveLength(5));
  expect(inFlight).toBe(5);
  // Unrelated workspaces continue emitting immediately while ws-a/ws-b are batched.
  await session.emitWorkspaceUpdateForWorkspaceId("ws-other");
  expect(
    filterByType(emitted, "workspace_update").map((message) =>
      message.payload.kind === "upsert" ? message.payload.workspace.id : null,
    ),
  ).toEqual(["ws-other"]);

  for (const gate of archiveGates.splice(0, 5)) gate.release();
  await vi.waitFor(() => expect(archiveGates).toHaveLength(5));
  expect(inFlight).toBe(5);
  for (const gate of archiveGates.splice(0, 5)) gate.release();
  await vi.waitFor(() => expect(archiveGates).toHaveLength(2));
  expect(inFlight).toBe(2);
  for (const gate of archiveGates.splice(0, 2)) gate.release();
  await closeRequest;

  expect(maxInFlight).toBe(5);
  await vi.waitFor(() => expect(filterByType(emitted, "workspace_update")).toHaveLength(3));
  const workspaceUpdates = filterByType(emitted, "workspace_update");
  expect(
    workspaceUpdates
      .map((message) => (message.payload.kind === "upsert" ? message.payload.workspace.id : null))
      .sort(),
  ).toEqual(["ws-a", "ws-b", "ws-other"]);

  const response = emitted.find((message) => message.type === "close_items_response")?.payload;
  expect(response).toEqual({
    agents: agentIds.map((agentId) => ({ agentId, archivedAt })),
    terminals: [],
    requestId: "req-close-bounded",
  });
});

test("close_items_request still kills terminals and responds when batched workspace update fails", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const archivedAt = "2026-04-01T00:00:00.000Z";
  const record = {
    ...makeAgent({
      id: "agent-ws-err",
      cwd: REPO_CWD,
      workspaceId: "ws-err-batch",
      status: "idle",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
    archivedAt: null as string | null,
  };
  const project = createPersistedProjectRecord({
    projectId: "proj-ws-err",
    rootPath: REPO_CWD,
    kind: "non_git",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const ws = createPersistedWorkspaceRecord({
    workspaceId: "ws-err-batch",
    projectId: "proj-ws-err",
    cwd: REPO_CWD,
    kind: "directory",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const killTerminal = vi.fn();
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => emitted.push(message),
    agentManager: {
      subscribe: () => () => {},
      listAgents: () => [],
      getAgent: (agentId: string) => (agentId === record.id ? { id: agentId } : null),
      archiveAgentForClient: async () => {
        record.archivedAt = archivedAt;
        record.updatedAt = archivedAt;
        return { archivedAt };
      },
      notifyAgentState: () => {},
    },
    agentStorage: {
      records: () => [record],
      get: async (agentId: string) => (agentId === record.id ? record : null),
    },
    projectRegistry: {
      initialize: async () => {},
      existsOnDisk: async () => true,
      list: async () => [project],
      get: async (id: string) => (id === "proj-ws-err" ? project : null),
      upsert: async () => {},
      archive: async () => {},
      remove: async () => {},
    },
    workspaceRegistry: {
      initialize: async () => {},
      hasPersistedState: async () => true,
      listActive: async () => [ws],
      ...workspaceReadsFromListAll,
      listAll: async () => [ws],
      get: async (id: string) => (id === "ws-err-batch" ? ws : null),
      update: async () => null,
      upsert: async () => {},
      archive: async () => {},
      remove: async () => {},
    },
    terminalManager: asTerminalManager({
      listDirectories: () => [],
      getTerminals: () => [],
      killTerminal,
      subscribeTerminalsChanged: () => () => {},
    }),
  });

  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "sub-ws-err",
    filter: undefined,
    subscribe: { subscriptionId: "sub-ws-err" },
  });
  session.buildWorkspaceDescriptorMap = async () => {
    throw new Error("workspace snapshot rebuild failed");
  };
  emitted.length = 0;

  await session.handleMessage({
    type: "close_items_request",
    agentIds: [record.id],
    terminalIds: ["term-after-batch-err"],
    requestId: "req-close-ws-err",
  });

  expect(killTerminal).toHaveBeenCalledWith("term-after-batch-err");
  expect(emitted.find((message) => message.type === "close_items_response")?.payload).toEqual({
    agents: [{ agentId: record.id, archivedAt }],
    terminals: [{ terminalId: "term-after-batch-err", success: true }],
    requestId: "req-close-ws-err",
  });
});

test("non-git workspace uses deterministic directory name and no unknown branch fallback", async () => {
  const session = createSessionForWorkspaceTests();
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    createPersistedWorkspaceRecord({
      workspaceId: "ws-non-git",
      projectId: "proj-non-git",
      cwd: "/tmp/non-git",
      kind: "directory",
      displayName: "non-git",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
  ];
  session.listAgentPayloads = async () => [
    makeAgent({
      id: "a1",
      cwd: "/tmp/non-git",
      status: "idle",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
  ];
  const result = await session.listFetchWorkspacesEntries({
    type: "fetch_workspaces_request",
    requestId: "req-1",
  });

  expect(result.entries).toHaveLength(1);
  expect(result.entries[0]?.name).toBe("non-git");
  expect(result.entries[0]?.name).not.toBe("Unknown branch");
});

test("workspace placements preserve checkout facts independently from the project", async () => {
  const session = createSessionForWorkspaceTests();
  const manualWorktree = createPersistedWorkspaceRecord({
    workspaceId: "ws-manual-worktree",
    projectId: "proj-manual-worktree",
    cwd: "/tmp/manual-worktree",
    kind: "worktree",
    displayName: "manual",
    isPaseoOwnedWorktree: false,
    mainRepoRoot: "/tmp/main-repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const explicitDirectory = createPersistedWorkspaceRecord({
    workspaceId: "ws-explicit-directory",
    projectId: "proj-manual-worktree",
    cwd: "/tmp/plain-directory",
    kind: "directory",
    displayName: "plain",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const paseoSubdirectory = createPersistedWorkspaceRecord({
    workspaceId: "ws-paseo-subdirectory",
    projectId: "proj-manual-worktree",
    cwd: "/tmp/paseo-worktree/packages/app",
    kind: "worktree",
    displayName: "app",
    isPaseoOwnedWorktree: true,
    mainRepoRoot: "/tmp/main-repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const project = createPersistedProjectRecord({
    projectId: "proj-manual-worktree",
    rootPath: "/tmp/main-repo",
    kind: "git",
    displayName: "main",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  session.workspaceRegistry.get = async (workspaceId: string) =>
    [manualWorktree, explicitDirectory, paseoSubdirectory].find(
      (workspace) => workspace.workspaceId === workspaceId,
    ) ?? null;
  session.projectRegistry.get = async () => project;
  session.workspaceRuntimeStore.get = (cwd: string) =>
    cwd === paseoSubdirectory.cwd
      ? createWorkspaceRuntimeSnapshot(cwd, {
          git: { repoRoot: "/tmp/paseo-worktree" },
        })
      : null;

  await expect(
    session.buildProjectPlacementForWorkspaceId(manualWorktree.workspaceId),
  ).resolves.toEqual(
    expect.objectContaining({
      checkout: expect.objectContaining({
        isGit: true,
        isPaseoOwnedWorktree: false,
        mainRepoRoot: "/tmp/main-repo",
      }),
    }),
  );
  await expect(
    session.buildProjectPlacementForWorkspaceId(explicitDirectory.workspaceId),
  ).resolves.toEqual(
    expect.objectContaining({
      checkout: expect.objectContaining({
        isGit: false,
        isPaseoOwnedWorktree: false,
        mainRepoRoot: null,
      }),
    }),
  );
  await expect(
    session.buildProjectPlacementForWorkspaceId(paseoSubdirectory.workspaceId),
  ).resolves.toEqual(
    expect.objectContaining({
      checkout: expect.objectContaining({
        cwd: paseoSubdirectory.cwd,
        worktreeRoot: "/tmp/paseo-worktree",
      }),
    }),
  );
});

function storedAgentSession(
  registeredProviders: string[],
  options: Pick<WorkspaceSessionOptions, "onMessage" | "onStoredProjection"> = {},
) {
  const storedAgents: StoredAgentRecord[] = [];
  const session = createSessionForWorkspaceTests({
    ...options,
    registeredProviders,
    agentStorage: { records: () => storedAgents },
  });
  return { session, storedAgents };
}

test("active-scoped fetch_agents includes only unarchived agents in active workspaces", async () => {
  const { session, storedAgents } = storedAgentSession(["codex"]);
  const archivedAt = "2026-03-02T12:00:00.000Z";
  const activeProject = createPersistedProjectRecord({
    projectId: "proj-active",
    rootPath: "/tmp/active",
    kind: "non_git",
    displayName: "active",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const archivedProject = createPersistedProjectRecord({
    projectId: "proj-archived",
    rootPath: "/tmp/archived-project",
    kind: "non_git",
    displayName: "archived project",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
    archivedAt,
  });
  const activeWorkspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-active",
    projectId: activeProject.projectId,
    cwd: "/tmp/active",
    kind: "directory",
    displayName: "active",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const archivedWorkspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-archived",
    projectId: activeProject.projectId,
    cwd: "/tmp/archived-workspace",
    kind: "directory",
    displayName: "archived workspace",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
    archivedAt,
  });
  const workspaceInArchivedProject = createPersistedWorkspaceRecord({
    workspaceId: "ws-archived-project",
    projectId: archivedProject.projectId,
    cwd: "/tmp/archived-project",
    kind: "directory",
    displayName: "archived project",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });

  session.projectRegistry.list = async () => [activeProject, archivedProject];
  session.projectRegistry.get = async (projectId: string) =>
    [activeProject, archivedProject].find((project) => project.projectId === projectId) ?? null;
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    activeWorkspace,
    archivedWorkspace,
    workspaceInArchivedProject,
  ];
  storedAgents.push(
    makeStoredAgent({
      id: "agent-active",
      cwd: "/tmp/active",
      workspaceId: "ws-active",
      status: "idle",
      updatedAt: "2026-03-01T12:04:00.000Z",
    }),
    makeStoredAgent({
      id: "agent-subdir",
      cwd: "/tmp/active/packages/app",
      workspaceId: "ws-active",
      status: "idle",
      updatedAt: "2026-03-01T12:03:00.000Z",
    }),
    makeStoredAgent({
      id: "agent-archived-workspace",
      cwd: "/tmp/archived-workspace",
      workspaceId: "ws-archived",
      status: "idle",
      updatedAt: "2026-03-01T12:02:00.000Z",
    }),
    makeStoredAgent({
      id: "agent-archived-project",
      cwd: "/tmp/archived-project",
      workspaceId: "ws-archived-project",
      status: "idle",
      updatedAt: "2026-03-01T12:01:00.000Z",
    }),
    {
      ...makeStoredAgent({
        id: "agent-archived",
        cwd: "/tmp/active",
        workspaceId: "ws-active",
        status: "idle",
        updatedAt: "2026-03-01T12:00:00.000Z",
      }),
      archivedAt,
    },
  );

  const result = await session.listFetchAgentsEntries({
    type: "fetch_agents_request",
    requestId: "req-active-agents",
    scope: "active",
    filter: { includeArchived: true },
  });

  expect(agentIdsFromEntries(result.entries)).toEqual(["agent-active", "agent-subdir"]);
  expect(result.pageInfo.hasMore).toBe(false);
});

test("active-scoped fetch_agents pages within active scope instead of global history", async () => {
  const { session, storedAgents } = storedAgentSession(["codex"]);
  const project = createPersistedProjectRecord({
    projectId: "proj-active-pages",
    rootPath: "/tmp/pages",
    kind: "non_git",
    displayName: "pages",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const activeOne = createPersistedWorkspaceRecord({
    workspaceId: "ws-active-one",
    projectId: project.projectId,
    cwd: "/tmp/pages/one",
    kind: "directory",
    displayName: "one",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const activeTwo = createPersistedWorkspaceRecord({
    workspaceId: "ws-active-two",
    projectId: project.projectId,
    cwd: "/tmp/pages/two",
    kind: "directory",
    displayName: "two",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const archivedWorkspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-stale",
    projectId: project.projectId,
    cwd: "/tmp/pages/stale",
    kind: "directory",
    displayName: "stale",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
    archivedAt: "2026-03-02T12:00:00.000Z",
  });

  session.projectRegistry.list = async () => [project];
  session.projectRegistry.get = async () => project;
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    activeOne,
    activeTwo,
    archivedWorkspace,
  ];
  storedAgents.push(
    makeStoredAgent({
      id: "active-one",
      cwd: "/tmp/pages/one",
      workspaceId: "ws-active-one",
      status: "idle",
      updatedAt: "2026-03-01T12:03:00.000Z",
    }),
    makeStoredAgent({
      id: "stale-between",
      cwd: "/tmp/pages/stale",
      workspaceId: "ws-stale",
      status: "idle",
      updatedAt: "2026-03-01T12:02:00.000Z",
    }),
    makeStoredAgent({
      id: "active-two",
      cwd: "/tmp/pages/two",
      workspaceId: "ws-active-two",
      status: "idle",
      updatedAt: "2026-03-01T12:01:00.000Z",
    }),
  );

  const firstPage = await session.listFetchAgentsEntries({
    type: "fetch_agents_request",
    requestId: "req-active-page-1",
    scope: "active",
    page: { limit: 1 },
  });
  const secondPage = await session.listFetchAgentsEntries({
    type: "fetch_agents_request",
    requestId: "req-active-page-2",
    scope: "active",
    page: { limit: 1, cursor: firstPage.pageInfo.nextCursor },
  });

  expect(agentIdsFromEntries(firstPage.entries)).toEqual(["active-one"]);
  expect(firstPage.pageInfo.hasMore).toBe(true);
  expect(agentIdsFromEntries(secondPage.entries)).toEqual(["active-two"]);
  expect(secondPage.pageInfo.hasMore).toBe(false);
});

test("legacy unscoped fetch_agents keeps global workspace behavior", async () => {
  const { session, storedAgents } = storedAgentSession(["codex"]);
  const legacyRoot = path.resolve("/tmp/legacy");
  const activeCwd = path.join(legacyRoot, "active");
  const archivedCwd = path.join(legacyRoot, "archived");
  const project = createPersistedProjectRecord({
    projectId: "proj-legacy-global",
    rootPath: legacyRoot,
    kind: "non_git",
    displayName: "legacy",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const activeWorkspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-legacy-active",
    projectId: project.projectId,
    cwd: activeCwd,
    kind: "directory",
    displayName: "active",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const archivedWorkspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-legacy-archived",
    projectId: project.projectId,
    cwd: archivedCwd,
    kind: "directory",
    displayName: "archived",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
    archivedAt: "2026-03-02T12:00:00.000Z",
  });

  session.projectRegistry.get = async () => project;
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    activeWorkspace,
    archivedWorkspace,
  ];
  session.workspaceRegistry.get = async (workspaceId: string) =>
    [activeWorkspace, archivedWorkspace].find(
      (workspace) => workspace.workspaceId === workspaceId,
    ) ?? null;
  storedAgents.push(
    makeStoredAgent({
      id: "legacy-active",
      cwd: activeCwd,
      workspaceId: "ws-legacy-active",
      status: "idle",
      updatedAt: "2026-03-01T12:01:00.000Z",
    }),
    makeStoredAgent({
      id: "legacy-archived-workspace",
      cwd: archivedCwd,
      workspaceId: "ws-legacy-archived",
      status: "idle",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
  );

  const result = await session.listFetchAgentsEntries({
    type: "fetch_agents_request",
    requestId: "req-legacy-global",
  });

  expect(agentIdsFromEntries(result.entries)).toEqual([
    "legacy-active",
    "legacy-archived-workspace",
  ]);
});

/** A session over real agent storage, for history: the database answers its reads. */
function databaseAgentSession(
  registeredProviders: string[],
  options: Pick<WorkspaceSessionOptions, "onStoredProjection"> = {},
) {
  const agentStorage = new AgentStorage(
    path.join(tmpdir(), `agent-history-${randomUUID()}`),
    createTestLogger(),
  );
  const session = createSessionForWorkspaceTests({
    ...options,
    registeredProviders,
    databaseAgentStorage: agentStorage,
  });
  async function store(...records: StoredAgentRecord[]) {
    for (const record of records) await agentStorage.upsert(record);
  }
  return { session, store };
}

async function historySession(ids: string[], registeredProviders: string[]) {
  const emitted: SessionOutboundMessage[] = [];

  const historyCwd = path.resolve("/tmp/history");
  const project = createPersistedProjectRecord({
    projectId: "proj-history",
    rootPath: historyCwd,
    kind: "non_git",
    displayName: "history",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-history",
    projectId: project.projectId,
    cwd: historyCwd,
    kind: "directory",
    displayName: "history",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
    archivedAt: "2026-03-02T12:00:00.000Z",
  });

  const projected: string[] = [];
  const { session, store } = databaseAgentSession(registeredProviders, {
    onStoredProjection: (id) => projected.push(id),
  });
  await store(
    ...ids.map((id) => ({
      ...makeStoredAgent({
        id,
        workspaceId: workspace.workspaceId,
        cwd: historyCwd,
        updatedAt: workspace.updatedAt,
        status: "idle",
      }),
      archivedAt: workspace.archivedAt,
    })),
  );
  session.emit = (message) => {
    if (isSessionOutboundMessage(message)) emitted.push(message);
  };
  session.projectRegistry.get = async () => project;
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    workspace,
  ];
  session.workspaceRegistry.get = async () => workspace;
  return { session, emitted, projected, store };
}

test("a small history page leaves distant archives unprojected", async () => {
  async function firstPageProjectionCount(length: number) {
    const ids = Array.from({ length }, (_, i) => String(i).padStart(4, "0"));
    const { session, emitted, projected } = await historySession(ids, []);
    session.updateClientCapabilities({ [CLIENT_CAPS.projectlessWorkspaces]: true });
    await session.handleMessage({
      type: "fetch_agent_history_request",
      requestId: "small",
      page: { limit: 2 },
      sort: [{ key: "archived_at", direction: "desc" }],
    });
    const result = findByType(emitted, "fetch_agent_history_response");
    expect(result?.payload.entries.map(({ agent }) => agent.id)).toEqual(ids.slice(0, 2));
    expect(projected).toEqual(expect.arrayContaining(ids.slice(0, 2)));
    expect(projected).not.toContain(ids.at(-1));
    return projected.length;
  }
  const small = await firstPageProjectionCount(100);
  expect(await firstPageProjectionCount(1000)).toBe(small);
});

test("fetch_agent_history_request pages tied archives from an unavailable provider", async () => {
  const { session, emitted } = await historySession(["c", "b", "a"], []);
  session.updateClientCapabilities({ [CLIENT_CAPS.projectlessWorkspaces]: true });
  async function page(cursor?: string) {
    await session.handleMessage({
      type: "fetch_agent_history_request",
      requestId: cursor ?? "first",
      page: { limit: 2, cursor },
      sort: [{ key: "archived_at", direction: "desc" }],
    });
    const response = emitted.pop();
    if (response?.type !== "fetch_agent_history_response") throw Error(JSON.stringify(response));
    return response.payload;
  }
  const first = await page();
  expect(first.entries.map(({ agent }) => agent.id)).toEqual(["a", "b"]);
  expect(first.entries.every(({ agent }) => agent.providerUnavailable)).toBe(true);
  expect(first.pageInfo.hasMore).toBe(true);
  const cursor = first.pageInfo.nextCursor;
  if (!cursor) throw Error("missing history cursor");
  const second = await page(cursor);
  expect(second.entries.map(({ agent }) => agent.id)).toEqual(["c"]);
  expect(second.entries[0]?.agent.providerUnavailable).toBe(true);
  expect(second.pageInfo).toMatchObject({ nextCursor: null, hasMore: false });
});

test("fetch_agent_history_request searches titles literally and ignoring case", async () => {
  const { session, emitted, store } = await historySession([], ["codex"]);
  const records = LITERAL_SEARCH_NAMES.map((title, index) =>
    Object.assign(
      makeStoredAgent({
        id: `agent-${index}`,
        workspaceId: "ws-history",
        cwd: path.resolve("/tmp/history"),
        updatedAt: "2026-03-01T12:00:00.000Z",
        status: "idle",
      }),
      { title },
    ),
  );
  await store(...records);
  async function found(search: string) {
    await session.handleMessage({ type: "fetch_agent_history_request", requestId: search, search });
    const response = emitted.pop();
    if (response?.type !== "fetch_agent_history_response") throw Error(JSON.stringify(response));
    return response.payload.entries.map(({ agent }) => agent.title);
  }

  for (const { query, name } of LITERAL_SEARCHES) {
    expect(await found(query), query).toEqual([name]);
  }
});

test("fetch_agent_history_request pages archived historical rows separately", async () => {
  const { session, emitted } = await historySession(["history-archived"], ["codex"]);
  await session.handleMessage({
    type: "fetch_agent_history_request",
    requestId: "req-history",
    page: { limit: 25 },
  });

  expect(emitted).toEqual([
    {
      type: "fetch_agent_history_response",
      payload: expect.objectContaining({
        requestId: "req-history",
        entries: [
          expect.objectContaining({
            agent: expect.objectContaining({ id: "history-archived" }),
          }),
        ],
        pageInfo: {
          nextCursor: null,
          prevCursor: null,
          hasMore: false,
        },
      }),
    },
  ]);
  expect(session.agentUpdates.hasSubscription()).toBe(false);
});

test("fetch_agent_history_request lists a workspace's archived agents and searches their titles", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const { session, store } = databaseAgentSession(["codex"]);
  const cwd = path.resolve("/tmp/archived-only");
  const project = createPersistedProjectRecord({
    projectId: "proj-archived-only",
    rootPath: cwd,
    kind: "non_git",
    displayName: "archived-only",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-archived-only",
    projectId: project.projectId,
    cwd,
    kind: "directory",
    displayName: "archived-only",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const otherWorkspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-other",
    projectId: project.projectId,
    cwd,
    kind: "directory",
    displayName: "other",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });

  session.emit = (message) => {
    if (isSessionOutboundMessage(message)) emitted.push(message);
  };
  session.projectRegistry.get = async () => project;
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    workspace,
    otherWorkspace,
  ];
  session.workspaceRegistry.get = async (workspaceId) =>
    workspaceId === otherWorkspace.workspaceId ? otherWorkspace : workspace;
  const agent = (
    id: string,
    workspaceId: string,
    archivedAt: string | null,
    title: string,
    updatedAt = archivedAt ?? "2026-03-05T12:00:00.000Z",
  ) => ({
    ...makeStoredAgent({ id, cwd, workspaceId, status: "idle", updatedAt }),
    title,
    archivedAt,
  });
  await store(
    agent("active", "ws-archived-only", null, "Fix relay reconnect"),
    // Written to after it was archived, so its update time is later than the newer archive.
    agent(
      "archived-earlier",
      "ws-archived-only",
      "2026-03-02T12:00:00.000Z",
      "Fix relay handshake",
      "2026-03-06T12:00:00.000Z",
    ),
    agent("archived-newer", "ws-archived-only", "2026-03-03T12:00:00.000Z", "Polish sidebar"),
    agent("archived-elsewhere", "ws-other", "2026-03-04T12:00:00.000Z", "Fix relay timeout"),
  );

  await session.handleMessage({
    type: "fetch_agent_history_request",
    requestId: "req-archived-only",
    filter: { workspaceId: "ws-archived-only", archivedOnly: true },
    sort: [{ key: "archived_at", direction: "desc" }],
    page: { limit: 25 },
  });

  const response = filterByType(emitted, "fetch_agent_history_response")[0];
  expect(response.payload.entries.map((entry) => entry.agent.id)).toEqual([
    "archived-newer",
    "archived-earlier",
  ]);

  await session.handleMessage({
    type: "fetch_agents_request",
    requestId: "req-archived-only-directory",
    filter: { workspaceId: "ws-archived-only", archivedOnly: true },
  });
  const directory = filterByType(emitted, "fetch_agents_response")[0];
  expect(directory.payload.entries.map((entry) => entry.agent.id).sort()).toEqual([
    "archived-earlier",
    "archived-newer",
  ]);

  // Within one workspace its name, branch and project match every row, so only titles are searched.
  const search = async (requestId: string, query: string) => {
    await session.handleMessage({
      type: "fetch_agent_history_request",
      requestId,
      filter: { workspaceId: "ws-archived-only", archivedOnly: true },
      search: query,
      sort: [{ key: "archived_at", direction: "desc" }],
      page: { limit: 25 },
    });
    const found = filterByType(emitted, "fetch_agent_history_response").find(
      (message) => message.payload.requestId === requestId,
    );
    return found?.payload.entries.map((entry) => entry.agent.id);
  };
  expect(await search("req-title", "relay")).toEqual(["archived-earlier"]);
  expect(await search("req-workspace-name", "archived-only")).toEqual([]);
});

test("fetch_agent_history_request pages a workspace's archived agents without their subagents", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const { session, store } = databaseAgentSession(["codex"]);
  const cwd = path.resolve("/tmp/archived-roots");
  const project = createPersistedProjectRecord({
    projectId: "proj-archived-roots",
    rootPath: cwd,
    kind: "non_git",
    displayName: "archived-roots",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-archived-roots",
    projectId: project.projectId,
    cwd,
    kind: "directory",
    displayName: "archived-roots",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  session.emit = (message) => {
    if (isSessionOutboundMessage(message)) emitted.push(message);
  };
  session.projectRegistry.get = async () => project;
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    workspace,
  ];
  session.workspaceRegistry.get = async () => workspace;
  const archived = (id: string, archivedAt: string, parentId?: string) => ({
    ...makeStoredAgent({
      id,
      cwd,
      workspaceId: workspace.workspaceId,
      status: "idle",
      updatedAt: archivedAt,
      ...(parentId ? { labels: { [PARENT_AGENT_ID_LABEL]: parentId } } : {}),
    }),
    archivedAt,
  });
  // The parent archive cascades to its children at the same instant; a detached agent has no parent.
  await store(
    archived("standalone", "2026-03-02T12:00:00.000Z"),
    archived("detached", "2026-03-03T12:00:00.000Z"),
    archived("parent", "2026-03-04T12:00:00.000Z"),
    archived("child-1", "2026-03-04T12:00:00.000Z", "parent"),
    archived("child-2", "2026-03-04T12:00:00.000Z", "parent"),
    archived("child-3", "2026-03-04T12:00:00.000Z", "parent"),
  );

  const fetchPage = async (requestId: string, cursor?: string) => {
    await session.handleMessage({
      type: "fetch_agent_history_request",
      requestId,
      filter: { workspaceId: workspace.workspaceId, archivedOnly: true, excludeSubagents: true },
      sort: [{ key: "archived_at", direction: "desc" }],
      page: cursor ? { limit: 2, cursor } : { limit: 2 },
    });
    const response = filterByType(emitted, "fetch_agent_history_response").find(
      (message) => message.payload.requestId === requestId,
    );
    if (!response) throw new Error(`No response to ${requestId}`);
    return response.payload;
  };

  const first = await fetchPage("req-roots-1");
  expect(first.entries.map((entry) => entry.agent.id)).toEqual(["parent", "detached"]);
  expect(first.pageInfo.hasMore).toBe(true);
  const second = await fetchPage("req-roots-2", first.pageInfo.nextCursor ?? undefined);
  expect(second.entries.map((entry) => entry.agent.id)).toEqual(["standalone"]);
  expect(second.pageInfo.hasMore).toBe(false);
});

test("fetch_agent_history_request filters across history and paginates chronologically", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const { session, store } = databaseAgentSession(["codex"]);
  const historyCwd = path.resolve("/tmp/history-search");
  const project = createPersistedProjectRecord({
    projectId: "proj-search",
    rootPath: historyCwd,
    kind: "non_git",
    displayName: "history-search",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-search",
    projectId: project.projectId,
    cwd: historyCwd,
    kind: "directory",
    displayName: "history-search",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });

  session.emit = (message) => {
    if (isSessionOutboundMessage(message)) emitted.push(message);
  };
  session.projectRegistry.get = async () => project;
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    workspace,
  ];
  session.workspaceRegistry.get = async () => workspace;
  await store(
    // Search keeps chronological order, skipping unrelated rows between pages.
    {
      ...makeStoredAgent({
        id: "weak",
        cwd: historyCwd,
        workspaceId: "ws-search",
        status: "idle",
        updatedAt: "2026-03-03T12:00:00.000Z",
      }),
      title: "Unbilled usage report",
    },
    {
      ...makeStoredAgent({
        id: "unrelated",
        cwd: historyCwd,
        workspaceId: "ws-search",
        status: "idle",
        updatedAt: "2026-03-02T12:00:00.000Z",
      }),
      title: "Terminal resize fix",
    },
    {
      ...makeStoredAgent({
        id: "strong",
        cwd: historyCwd,
        workspaceId: "ws-search",
        status: "idle",
        updatedAt: "2026-03-01T12:00:00.000Z",
      }),
      title: "Add Stripe billing",
    },
  );

  await session.handleMessage({
    type: "fetch_agent_history_request",
    requestId: "req-search-truncated",
    search: "bill",
    page: { limit: 1 },
  });

  expect(emitted).toHaveLength(1);
  const first = filterByType(emitted, "fetch_agent_history_response")[0];
  expect(first.payload.entries.map((entry) => entry.agent.id)).toEqual(["weak"]);
  expect(first.payload.pageInfo.hasMore).toBe(true);
  expect(first.payload.entries[0].searchScore).toBeUndefined();
  await session.handleMessage({
    type: "fetch_agent_history_request",
    requestId: "req-search-next",
    search: "bill",
    page: { limit: 1, cursor: first.payload.pageInfo.nextCursor! },
  });
  expect(emitted).toHaveLength(2);
  const second = filterByType(emitted, "fetch_agent_history_response")[1];
  expect(second.payload.entries.map((entry) => entry.agent.id)).toEqual(["strong"]);
  expect(second.payload.pageInfo.hasMore).toBe(false);
});

test("fetch_agent_history_request rejects a malformed search cursor", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const { session, store } = databaseAgentSession(["codex"]);
  const historyCwd = path.resolve("/tmp/history-cursor");
  const project = createPersistedProjectRecord({
    projectId: "proj-cursor",
    rootPath: historyCwd,
    kind: "non_git",
    displayName: "history-cursor",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-cursor",
    projectId: project.projectId,
    cwd: historyCwd,
    kind: "directory",
    displayName: "history-cursor",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });

  session.emit = (message) => {
    if (isSessionOutboundMessage(message)) emitted.push(message);
  };
  session.projectRegistry.get = async () => project;
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    workspace,
  ];
  session.workspaceRegistry.get = async () => workspace;
  await store({
    ...makeStoredAgent({
      id: "match",
      cwd: historyCwd,
      workspaceId: "ws-cursor",
      status: "idle",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
    title: "Add Stripe billing",
  });

  // Search uses the same validated chronological cursor as unfiltered history.
  await session.handleMessage({
    type: "fetch_agent_history_request",
    requestId: "req-cursor",
    search: "billing",
    page: { limit: 25, cursor: "eyJpZCI6ImFnZW50In0=" },
  });

  expect(emitted).toEqual([
    {
      type: "rpc_error",
      payload: expect.objectContaining({
        requestId: "req-cursor",
        requestType: "fetch_agent_history_request",
        code: "invalid_cursor",
      }),
    },
  ]);
});

test("fetch_agent_history_request skips rows whose workspace project record is missing", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const { session, store } = databaseAgentSession(["codex"]);
  const stableCwd = path.resolve("/tmp/stable-history");
  const orphanCwd = path.resolve("/tmp/orphan-history");
  const stableProject = createPersistedProjectRecord({
    projectId: "proj-stable-history",
    rootPath: stableCwd,
    kind: "non_git",
    displayName: "stable history",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const stableWorkspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-stable-history",
    projectId: stableProject.projectId,
    cwd: stableCwd,
    kind: "directory",
    displayName: "stable history",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const orphanWorkspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-orphan-history",
    projectId: orphanCwd,
    cwd: orphanCwd,
    kind: "local_checkout",
    displayName: "main",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });

  session.emit = (message) => {
    if (isSessionOutboundMessage(message)) emitted.push(message);
  };
  session.projectRegistry.get = async (projectId: string) =>
    projectId === stableProject.projectId ? stableProject : null;
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    stableWorkspace,
    orphanWorkspace,
  ];
  session.workspaceRegistry.get = async (workspaceId: string) =>
    [stableWorkspace, orphanWorkspace].find((workspace) => workspace.workspaceId === workspaceId) ??
    null;
  await store(
    makeStoredAgent({
      id: "history-orphan",
      cwd: orphanCwd,
      workspaceId: orphanWorkspace.workspaceId,
      status: "idle",
      updatedAt: "2026-03-01T12:01:00.000Z",
    }),
    makeStoredAgent({
      id: "history-stable",
      cwd: stableCwd,
      workspaceId: stableWorkspace.workspaceId,
      status: "closed",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
  );

  await session.handleMessage({
    type: "fetch_agent_history_request",
    requestId: "req-history-orphan",
    page: { limit: 25 },
  });

  expect(emitted).toEqual([
    {
      type: "fetch_agent_history_response",
      payload: expect.objectContaining({
        requestId: "req-history-orphan",
        entries: [
          expect.objectContaining({
            agent: expect.objectContaining({ id: "history-stable" }),
            project: expect.objectContaining({
              projectKey: stableProject.projectId,
              projectName: "stable history",
              workspaceName: "stable history",
            }),
          }),
        ],
        pageInfo: {
          nextCursor: null,
          prevCursor: null,
          hasMore: false,
        },
      }),
    },
  ]);
});

test("fetch_recent_provider_sessions_request lists importable provider sessions by handle", async () => {
  const emitted: Array<{ type: string; payload: unknown }> = [];
  const session = createSessionForWorkspaceTests();

  session.emit = (message) => emitted.push(message as { type: string; payload: unknown });
  session.agentManager.listAgents = () => [
    {
      provider: "codex",
      persistence: {
        provider: "codex",
        sessionId: "live-session",
        nativeHandle: "live-handle",
      },
    },
  ];
  const importableSessions = [
    makeImportableProviderSession({
      provider: "codex",
      sessionId: "outside-filter",
      nativeHandle: "outside-filter-handle",
      cwd: "/tmp/elsewhere",
      title: "Outside filter",
      lastActivityAt: "2026-04-30T12:05:00.000Z",
    }),
    makeImportableProviderSession({
      provider: "codex",
      sessionId: "stored-session",
      nativeHandle: "stored-handle",
      cwd: "/tmp/recent",
      title: "Already stored",
      lastActivityAt: "2026-04-30T12:04:00.000Z",
      firstPrompt: "stored prompt",
    }),
    makeImportableProviderSession({
      provider: "claude",
      sessionId: "wrong-provider",
      cwd: "/tmp/recent",
      title: "Wrong provider",
      lastActivityAt: "2026-04-30T12:03:00.000Z",
    }),
    makeImportableProviderSession({
      provider: "codex",
      sessionId: "older-session",
      nativeHandle: "older-handle",
      cwd: "/tmp/recent",
      title: "Older than since",
      lastActivityAt: "2026-04-29T23:59:59.000Z",
    }),
    makeImportableProviderSession({
      provider: "codex",
      sessionId: "newer-session",
      nativeHandle: "newer-handle",
      cwd: "/tmp/recent",
      title: "Newer import",
      lastActivityAt: "2026-04-30T12:02:00.000Z",
      firstPrompt: "newer prompt",
    }),
    makeImportableProviderSession({
      provider: "codex",
      sessionId: "second-session",
      nativeHandle: "second-handle",
      cwd: "/tmp/recent",
      title: "Second import",
      lastActivityAt: "2026-04-30T12:00:00.000Z",
      firstPrompt: "second prompt",
    }),
    makeImportableProviderSession({
      provider: "codex",
      sessionId: "third-session",
      nativeHandle: "third-handle",
      cwd: "/tmp/recent",
      title: "Third import",
      lastActivityAt: "2026-04-30T11:59:00.000Z",
      firstPrompt: "third prompt",
    }),
    makeImportableProviderSession({
      provider: "codex",
      sessionId: "live-session",
      nativeHandle: "live-handle",
      cwd: "/tmp/recent",
      title: "Already live",
      lastActivityAt: "2026-04-30T12:01:00.000Z",
      firstPrompt: "live prompt",
    }),
  ];
  // The real AgentManager filters by providerFilter at the fan-out level
  // (Phase 1). Mirror that here so the mock matches the contract.
  session.agentManager.listImportableSessions = async (options?: unknown) => {
    const providerFilter = (options as { providerFilter?: Set<string> } | undefined)
      ?.providerFilter;
    return {
      sessions: providerFilter
        ? importableSessions.filter((entry) => providerFilter.has(entry.provider))
        : importableSessions,
      providerErrors: [],
    };
  };
  session.agentStorage.readImportHoldings = async () => ({
    sessions: [
      { provider: "codex", handle: "stored-session", isSessionId: true },
      { provider: "codex", handle: "stored-handle", isSessionId: false },
    ],
    restorableAgentIds: new Set<string>(),
  });

  await session.handleMessage({
    type: "fetch_recent_provider_sessions_request",
    requestId: "req-recent-provider-sessions",
    cwd: "/tmp/recent",
    providers: ["codex"],
    since: "2026-04-30T00:00:00.000Z",
    limit: 2,
  });

  expect(emitted).toEqual([
    {
      type: "fetch_recent_provider_sessions_response",
      payload: {
        requestId: "req-recent-provider-sessions",
        entries: [
          {
            providerId: "codex",
            providerLabel: "Codex",
            providerHandleId: "newer-handle",
            cwd: "/tmp/recent",
            title: "Newer import",
            firstPromptPreview: "newer prompt",
            lastPromptPreview: "newer prompt",
            lastActivityAt: "2026-04-30T12:02:00.000Z",
          },
          {
            providerId: "codex",
            providerLabel: "Codex",
            providerHandleId: "second-handle",
            cwd: "/tmp/recent",
            title: "Second import",
            firstPromptPreview: "second prompt",
            lastPromptPreview: "second prompt",
            lastActivityAt: "2026-04-30T12:00:00.000Z",
          },
        ],
        filteredAlreadyImportedCount: 2,
      },
    },
  ]);
});

test("fetch_recent_provider_sessions_request forwards providerFilter to agent manager", async () => {
  const emitted: Array<{ type: string; payload: unknown }> = [];
  const session = createSessionForWorkspaceTests();
  let capturedOptions: { providerFilter?: Set<string>; limit?: number } | undefined;

  session.emit = (message) => emitted.push(message as { type: string; payload: unknown });
  session.agentManager.listAgents = () => [];
  session.agentManager.listImportableSessions = async (options?: unknown) => {
    capturedOptions = options as { providerFilter?: Set<string>; limit?: number };
    return {
      sessions: [],
      providerErrors: [{ provider: "claude", message: "Claude listing failed" }],
    };
  };

  await session.handleMessage({
    type: "fetch_recent_provider_sessions_request",
    requestId: "req-provider-filter",
    cwd: "/tmp/recent",
    providers: ["claude"],
  });

  expect(capturedOptions?.providerFilter).toBeInstanceOf(Set);
  expect(Array.from(capturedOptions?.providerFilter ?? [])).toEqual(["claude"]);
  expect(emitted).toEqual([
    {
      type: "fetch_recent_provider_sessions_response",
      payload: {
        requestId: "req-provider-filter",
        entries: [],
        providerErrors: [{ provider: "claude", message: "Claude listing failed" }],
      },
    },
  ]);
});

test("fetch_recent_provider_sessions_request reports filteredAlreadyImportedCount when all candidates are already imported", async () => {
  const emitted: Array<{ type: string; payload: unknown }> = [];
  const session = createSessionForWorkspaceTests();

  session.emit = (message) => emitted.push(message as { type: string; payload: unknown });
  session.agentManager.listAgents = () => [
    {
      provider: "codex",
      persistence: {
        provider: "codex",
        sessionId: "live-session",
        nativeHandle: "live-handle",
      },
    },
  ];
  session.agentManager.listImportableSessions = async () => ({
    sessions: [
      {
        provider: "codex",
        providerHandleId: "live-handle",
        cwd: "/tmp/recent",
        title: "Already live",
        firstPromptPreview: "live prompt",
        lastPromptPreview: "live prompt",
        lastActivityAt: new Date("2026-04-30T12:01:00.000Z"),
      },
    ],
    providerErrors: [],
  });

  await session.handleMessage({
    type: "fetch_recent_provider_sessions_request",
    requestId: "req-all-imported",
    cwd: "/tmp/recent",
    providers: ["codex"],
  });

  expect(emitted).toEqual([
    {
      type: "fetch_recent_provider_sessions_response",
      payload: {
        requestId: "req-all-imported",
        entries: [],
        filteredAlreadyImportedCount: 1,
      },
    },
  ]);
});

test("fetch_agent_request still resolves archived historical agents", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests();
  const agent = {
    ...makeAgent({
      id: "archived-history-agent",
      cwd: path.resolve("/tmp/history-detail"),
      workspaceId: "ws-history-detail",
      status: "idle",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
    archivedAt: "2026-03-02T12:00:00.000Z",
    title: "Archived History Agent",
  };
  session.emit = (message) => {
    if (isSessionOutboundMessage(message)) emitted.push(message);
  };
  session.resolveAgentIdentifier = async (identifier: string) =>
    identifier === "Archived History Agent"
      ? { ok: true, agentId: agent.id }
      : { ok: false, notFound: true, error: `Agent not found: ${identifier}` };
  session.getAgentPayloadById = async (agentId: string) => (agentId === agent.id ? agent : null);
  session.buildProjectPlacementForWorkspaceId = async () => ({
    projectKey: "proj-history-detail",
    projectName: "history detail",
    checkout: {
      cwd: agent.cwd,
      isGit: false,
      currentBranch: null,
      remoteUrl: null,
      worktreeRoot: null,
      isPaseoOwnedWorktree: false,
      mainRepoRoot: null,
    },
  });

  await session.handleMessage({
    type: "fetch_agent_request",
    requestId: "req-agent-detail",
    agentId: "Archived History Agent",
  });

  expect(emitted).toEqual([
    {
      type: "fetch_agent_response",
      payload: {
        requestId: "req-agent-detail",
        agent,
        project: expect.objectContaining({
          projectKey: "proj-history-detail",
        }),
        error: null,
      },
    },
  ]);
});

test("git branch workspace uses branch as canonical name", async () => {
  const session = createSessionForWorkspaceTests();
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    createPersistedWorkspaceRecord({
      workspaceId: "ws-repo-branch",
      projectId: "proj-repo-branch",
      cwd: "/tmp/repo-branch",
      kind: "local_checkout",
      displayName: "feature/name-from-server",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
  ];
  session.listAgentPayloads = async () => [
    makeAgent({
      id: "a1",
      cwd: "/tmp/repo-branch",
      status: "running",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
  ];
  session.buildProjectPlacement = async (cwd: string) => ({
    projectKey: cwd,
    projectName: "repo-branch",
    checkout: {
      cwd,
      isGit: true,
      currentBranch: "feature/name-from-server",
      remoteUrl: "https://github.com/acme/repo-branch.git",
      worktreeRoot: cwd,
      isPaseoOwnedWorktree: false,
      mainRepoRoot: null,
    },
  });
  const result = await session.listFetchWorkspacesEntries({
    type: "fetch_workspaces_request",
    requestId: "req-branch",
  });

  expect(result.entries).toHaveLength(1);
  expect(result.entries[0]?.name).toBe("feature/name-from-server");
});

test("branch/detached policies and dominant status bucket are deterministic", async () => {
  const session = createSessionForWorkspaceTests();
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    createPersistedWorkspaceRecord({
      workspaceId: "ws-repo-status",
      projectId: "proj-repo-status",
      cwd: REPO_CWD,
      kind: "local_checkout",
      displayName: "repo",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
  ];
  session.listAgentPayloads = async () => [
    makeAgent({
      id: "a1",
      cwd: REPO_CWD,
      workspaceId: "ws-repo-status",
      status: "running",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
    makeAgent({
      id: "a2",
      cwd: REPO_CWD,
      workspaceId: "ws-repo-status",
      status: "error",
      updatedAt: "2026-03-01T12:01:00.000Z",
    }),
    makeAgent({
      id: "a3",
      cwd: REPO_CWD,
      workspaceId: "ws-repo-status",
      status: "idle",
      updatedAt: "2026-03-01T12:02:00.000Z",
      pendingPermissions: 1,
    }),
  ];
  const result = await session.listFetchWorkspacesEntries({
    type: "fetch_workspaces_request",
    requestId: "req-2",
  });

  expect(result.entries).toHaveLength(1);
  expect(result.entries[0]?.name).toBe("repo");
  expect(result.entries[0]?.status).toBe("needs_input");
});

test("an idle agent with background work makes its workspace waiting only for clients that know the state", async () => {
  const deliveries = new Map<object, SessionOutboundMessage[]>();
  const session = createSessionForWorkspaceTests({
    onMessageToSource: (source, message) => {
      deliveries.set(source, [...(deliveries.get(source) ?? []), message]);
    },
  });
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    createPersistedWorkspaceRecord({
      workspaceId: "ws-waiting",
      projectId: "proj-waiting",
      cwd: REPO_CWD,
      kind: "local_checkout",
      displayName: "repo",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
  ];
  session.listAgentPayloads = async () => [
    makeAgent({
      id: "a1",
      cwd: REPO_CWD,
      workspaceId: "ws-waiting",
      status: "idle",
      updatedAt: "2026-03-01T12:00:00.000Z",
      backgroundWork: { count: 1 },
    }),
  ];

  const olderApp = {};
  const currentApp = {};
  session.updateClientCapabilities({}, olderApp);
  session.updateClientCapabilities({ [CLIENT_CAPS.workspaceWaitingStatus]: true }, currentApp);
  for (const source of [olderApp, currentApp]) {
    await session.handleMessage(
      { type: "fetch_workspaces_request", requestId: "fetch-waiting" },
      source,
    );
  }

  const statusSeenBy = (source: object) =>
    filterByType(deliveries.get(source) ?? [], "fetch_workspaces_response").map((message) =>
      message.payload.entries.map((entry) => entry.status),
    );
  expect(statusSeenBy(currentApp)).toEqual([["waiting"]]);
  expect(statusSeenBy(olderApp)).toEqual([["running"]]);
});

test("subdirectory agents contribute to their owning workspace descriptor", async () => {
  const session = createSessionForWorkspaceTests();
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    createPersistedWorkspaceRecord({
      workspaceId: "ws-repo-subdir",
      projectId: "proj-repo-subdir",
      cwd: REPO_CWD,
      kind: "local_checkout",
      displayName: "main",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
  ];
  // The agent runs in a subdirectory but carries its owning workspaceId; the
  // subdir cwd is cosmetic and never drives attribution.
  session.listAgentPayloads = async () => [
    makeAgent({
      id: "a1",
      cwd: "/tmp/repo/packages/app",
      workspaceId: "ws-repo-subdir",
      status: "running",
      updatedAt: "2026-03-01T12:03:00.000Z",
    }),
  ];

  const result = await session.listFetchWorkspacesEntries({
    type: "fetch_workspaces_request",
    requestId: "req-subdir-agent",
  });

  expect(result.entries).toHaveLength(1);
  expect(result.entries[0]).toMatchObject({
    id: "ws-repo-subdir",
    status: "running",
    activityAt: null,
  });
});

test("workspace update stream keeps persisted workspace visible after agents stop", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const logger = {
    child: () => logger,
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };

  const session = asTestSession(
    new Session({
      workspaceRuntimeStore: createWorkspaceRuntimeStore(),
      messageReceipts: createMessageReceiptsStub(),
      agentMessages: createAgentMessageDeliveryStub(),
      creationService: createTestCreationService(),
      ...createTestProjectConfigResources(),
      clientId: "test-client",
      permissions: OWNER_PERMISSIONS,
      onMessage: (message) => emitted.push(message),
      logger: asSessionLogger(logger),
      downloadTokenStore: asDownloadTokenStore(),
      pushNotifications: asPushNotifications(),
      paseoHome: "/tmp/paseo-test",
      projectIconStore: new ProjectIconStore({ paseoHome: "/tmp/paseo-test" }),
      agentManager: asAgentManager({
        subscribe: () => () => {},
        listAgents: () => [],
        getAgent: () => null,
      }),
      agentStorage: asAgentStorage({
        get: async () => null,
      }),
      projectRegistry: {
        initialize: async () => {},
        existsOnDisk: async () => true,
        list: async () => [],
        get: async () => null,
        upsert: async () => {},
        archive: async () => {},
        remove: async () => {},
      },
      workspaceRegistry: {
        initialize: async () => {},
        hasPersistedState: async () => true,
        listActive: async function () {
          return (await this.listAll()).filter((record) => !record.archivedAt);
        },
        ...workspaceReadsFromListAll,
        listAll: async () => [
          createPersistedWorkspaceRecord({
            workspaceId: "ws-repo-running",
            projectId: "proj-repo-running",
            cwd: REPO_CWD,
            kind: "directory",
            displayName: "repo",
            createdAt: "2026-03-01T12:00:00.000Z",
            updatedAt: "2026-03-01T12:00:00.000Z",
          }),
        ],
        get: async (workspaceId: string) =>
          workspaceId === "ws-repo-running"
            ? createPersistedWorkspaceRecord({
                workspaceId: "ws-repo-running",
                projectId: "proj-repo-running",
                cwd: REPO_CWD,
                kind: "directory",
                displayName: "repo",
                createdAt: "2026-03-01T12:00:00.000Z",
                updatedAt: "2026-03-01T12:00:00.000Z",
              })
            : null,
        upsert: async () => {},
        archive: async () => {},
        remove: async () => {},
      },
      scheduleService: asScheduleService(),
      liveHeartbeats: asLiveHeartbeats(),
      checkoutDiffManager: asCheckoutDiffManager({
        subscribe: async () => ({
          initial: { cwd: "/tmp", files: [], error: null },
          unsubscribe: () => {},
        }),
        scheduleRefreshForCwd: () => {},
        onWorkspaceStateMayHaveChanged: () => {},
        invalidateForge: () => {},
        getMetrics: () => ({
          checkoutDiffTargetCount: 0,
          checkoutDiffSubscriptionCount: 0,
          checkoutDiffWatcherCount: 0,
          checkoutDiffFallbackRefreshTargetCount: 0,
        }),
        dispose: () => {},
      }),
      workspaceGitService: createNoopWorkspaceGitService(),
      daemonConfigStore: asDaemonConfigStore({
        get: () => ({ mcp: { injectIntoAgents: false }, providers: {} }),
        onChange: () => () => {},
      }),
      mcpBaseUrl: null,
      stt: null,
      tts: null,
      providerSnapshotManager: createProviderSnapshotManagerStub().manager,
      terminalManager: null,
    }),
  );

  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "sub-1",
    filter: undefined,
    subscribe: { subscriptionId: "sub-1" },
  });
  expect(filterByType(emitted, "rpc_error")).toEqual([]);
  session.buildWorkspaceDescriptorMap = async () =>
    new Map([
      [
        "ws-repo-running",
        {
          id: "ws-repo-running",
          projectId: "proj-repo-running",
          projectDisplayName: "repo",
          projectRootPath: REPO_CWD,
          projectKind: "non_git",
          workspaceKind: "directory",
          name: "repo",
          status: "running",
          activityAt: "2026-03-01T12:00:00.000Z",
        },
      ],
    ]);
  await session.workspaceUpdates.emitForCwd(REPO_CWD);

  session.buildWorkspaceDescriptorMap = async () =>
    new Map([
      [
        "ws-repo-running",
        {
          id: "ws-repo-running",
          projectId: "proj-repo-running",
          projectDisplayName: "repo",
          projectRootPath: REPO_CWD,
          projectKind: "non_git",
          workspaceKind: "directory",
          name: "repo",
          status: "done",
          activityAt: null,
        },
      ],
    ]);
  await session.workspaceUpdates.emitForCwd(REPO_CWD);

  const workspaceUpdates = filterByType(emitted, "workspace_update");
  expect(workspaceUpdates).toHaveLength(2);
  expect(workspaceUpdates[0]?.payload.kind).toBe("upsert");
  expect(workspaceUpdates[1]?.payload).toEqual({
    kind: "upsert",
    workspace: {
      id: "ws-repo-running",
      projectId: "proj-repo-running",
      projectDisplayName: "repo",
      projectRootPath: REPO_CWD,
      projectKind: "non_git",
      workspaceKind: "directory",
      name: "repo",
      status: "done",
      activityAt: null,
    },
  });
});

test("archiving the last workspace emits a remove carrying the now-empty project", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => emitted.push(message),
  });

  const project = createPersistedProjectRecord({
    projectId: "proj-empty-after-archive",
    rootPath: REPO_CWD,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const archivedWorkspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-last",
    projectId: project.projectId,
    cwd: REPO_CWD,
    kind: "local_checkout",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
    archivedAt: "2026-03-02T12:00:00.000Z",
  });

  session.projectRegistry.list = async () => [project];
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    archivedWorkspace,
  ];
  session.workspaceRegistry.get = async (workspaceId: string) =>
    workspaceId === archivedWorkspace.workspaceId ? archivedWorkspace : null;

  archivedWorkspace.archivedAt = null;
  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "sub-1",
    subscribe: { subscriptionId: "sub-1" },
  });
  archivedWorkspace.archivedAt = "2026-03-02T12:00:00.000Z";
  // The archived workspace no longer resolves to an active descriptor.
  session.buildWorkspaceDescriptorMap = async () => new Map();

  await session.workspaceUpdates.emitForWorkspaceIds([archivedWorkspace.workspaceId]);

  const removeUpdate = filterByType(emitted, "workspace_update").find(
    (message) => message.payload.kind === "remove",
  );
  expect(removeUpdate?.payload).toEqual({
    kind: "remove",
    id: archivedWorkspace.workspaceId,
    emptyProject: {
      projectId: project.projectId,
      projectDisplayName: "repo",
      projectCustomName: null,
      projectCustomIconRevision: null,
      projectRootPath: REPO_CWD,
      projectKind: "git",
    },
  });
});

test("project.remove.request archives active workspaces and removes the project record", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => emitted.push(message),
  });
  const project = createPersistedProjectRecord({
    projectId: "proj-remove-with-workspace",
    projectKey: "remote:github.com/acme/remove-with-workspace",
    rootPath: REPO_CWD,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-project-remove",
    projectId: project.projectId,
    cwd: REPO_CWD,
    kind: "local_checkout",
    displayName: "main",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const projects = new Map<string, PersistedProjectRecord>([[project.projectId, project]]);
  const workspaces = new Map<string, PersistedWorkspaceRecord>([
    [workspace.workspaceId, workspace],
  ]);

  session.projectRegistry.get = async (projectId: string) => projects.get(projectId) ?? null;
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.projectRegistry.remove = async (projectId: string) => {
    projects.delete(projectId);
  };
  session.workspaceRegistry.get = async (workspaceId: string) =>
    workspaces.get(workspaceId) ?? null;
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());
  session.workspaceRegistry.archive = async (workspaceId: string, archivedAt: string) => {
    const existing = workspaces.get(workspaceId);
    if (!existing) return;
    workspaces.set(workspaceId, { ...existing, updatedAt: archivedAt, archivedAt });
  };
  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "sub-project-remove",
    filter: undefined,
    subscribe: { subscriptionId: "sub-project-remove" },
  });
  session.listAgentPayloads = async () => [];
  session.buildWorkspaceDescriptorMap = async (options: { workspaceIds?: Iterable<string> }) => {
    const workspaceIds = Array.from(options.workspaceIds ?? workspaces.keys());
    const descriptors = new Map<string, unknown>();
    for (const workspaceId of workspaceIds) {
      const record = workspaces.get(workspaceId);
      if (!record || record.archivedAt) continue;
      descriptors.set(workspaceId, {
        id: record.workspaceId,
        projectId: record.projectId,
        projectDisplayName: "repo",
        projectRootPath: REPO_CWD,
        projectKind: "git",
        workspaceKind: record.kind,
        name: record.displayName,
        status: "idle",
        activityAt: null,
      });
    }
    return descriptors;
  };

  await session.handleMessage({
    type: "project.remove.request",
    projectId: project.projectId,
    requestId: "req-remove-project",
  });

  expect(projects.has(project.projectId)).toBe(false);
  expect(workspaces.get(workspace.workspaceId)).toEqual({
    ...workspace,
    updatedAt: expect.any(String),
    archivedAt: expect.any(String),
  });
  expect(findByType(emitted, "project.remove.response")?.payload).toEqual({
    requestId: "req-remove-project",
    projectId: project.projectId,
    accepted: true,
    removedWorkspaceIds: [workspace.workspaceId],
    error: null,
  });
  const workspaceUpdates = filterByType(emitted, "workspace_update");
  expect(workspaceUpdates.at(-1)?.payload).toEqual({
    kind: "remove",
    id: workspace.workspaceId,
    removedProjectId: project.projectId,
  });
});

test("project.remove.request removes an already-empty project", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => emitted.push(message),
  });
  const project = createPersistedProjectRecord({
    projectId: "proj-remove-empty",
    rootPath: REPO_CWD,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const archivedWorkspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-project-remove-empty",
    projectId: project.projectId,
    cwd: REPO_CWD,
    kind: "local_checkout",
    displayName: "main",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
    archivedAt: "2026-03-02T12:00:00.000Z",
  });
  const projects = new Map<string, PersistedProjectRecord>([[project.projectId, project]]);
  const workspaces = new Map<string, PersistedWorkspaceRecord>([
    [archivedWorkspace.workspaceId, archivedWorkspace],
  ]);

  session.projectRegistry.get = async (projectId: string) => projects.get(projectId) ?? null;
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.projectRegistry.remove = async (projectId: string) => {
    projects.delete(projectId);
  };
  session.workspaceRegistry.get = async (workspaceId: string) =>
    workspaces.get(workspaceId) ?? null;
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());
  session.workspaceRegistry.archive = async (workspaceId: string, archivedAt: string) => {
    const existing = workspaces.get(workspaceId);
    if (!existing) return;
    workspaces.set(workspaceId, { ...existing, updatedAt: archivedAt, archivedAt });
  };
  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "sub-empty-project-remove",
    subscribe: { subscriptionId: "sub-empty-project-remove" },
  });
  session.listAgentPayloads = async () => [];
  session.buildWorkspaceDescriptorMap = async () => new Map();

  await session.handleMessage({
    type: "project.remove.request",
    projectId: project.projectId,
    requestId: "req-remove-empty-project",
  });

  expect(projects.has(project.projectId)).toBe(false);
  expect(workspaces.get(archivedWorkspace.workspaceId)).toEqual(archivedWorkspace);
  expect(findByType(emitted, "project.remove.response")?.payload).toEqual({
    requestId: "req-remove-empty-project",
    projectId: project.projectId,
    accepted: true,
    removedWorkspaceIds: [],
    error: null,
  });
  expect(filterByType(emitted, "workspace_update")).toEqual([
    {
      type: "workspace_update",
      payload: {
        kind: "remove",
        id: archivedWorkspace.workspaceId,
        removedProjectId: project.projectId,
      },
    },
  ]);
});

test("project.remove.request leaves the project intact when archiving a workspace fails partway", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => emitted.push(message),
  });
  session.updateClientCapabilities({ [CLIENT_CAPS.workspaceArchiveWarnings]: true });

  const project = createPersistedProjectRecord({
    projectId: "proj-remove-partial-fail",
    rootPath: REPO_CWD,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const wsShallow = createPersistedWorkspaceRecord({
    workspaceId: "ws-shallow",
    projectId: project.projectId,
    cwd: REPO_CWD,
    kind: "local_checkout",
    displayName: "main",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const wsDeep = createPersistedWorkspaceRecord({
    workspaceId: "ws-deep",
    projectId: project.projectId,
    cwd: path.join(REPO_CWD, "packages", "nested"),
    kind: "directory",
    displayName: "nested",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const projects = new Map<string, PersistedProjectRecord>([[project.projectId, project]]);
  const workspaces = new Map<string, PersistedWorkspaceRecord>([
    [wsShallow.workspaceId, wsShallow],
    [wsDeep.workspaceId, wsDeep],
  ]);
  const archiveOrder: string[] = [];

  session.projectRegistry.get = async (projectId: string) => projects.get(projectId) ?? null;
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.projectRegistry.remove = async (projectId: string) => {
    projects.delete(projectId);
  };
  session.workspaceRegistry.get = async (workspaceId: string) =>
    workspaces.get(workspaceId) ?? null;
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values()).filter((w) => !w.archivedAt);
  session.workspaceRegistry.archive = async (workspaceId: string, archivedAt: string) => {
    archiveOrder.push(workspaceId);
    if (workspaceId === wsShallow.workspaceId) {
      throw new Error("disk error archiving shallow workspace");
    }
    const existing = workspaces.get(workspaceId);
    if (!existing) return;
    workspaces.set(workspaceId, { ...existing, updatedAt: archivedAt, archivedAt });
  };
  session.listAgentPayloads = async () => [];
  session.buildWorkspaceDescriptorMap = async () => new Map();

  await session.handleMessage({
    type: "project.remove.request",
    projectId: project.projectId,
    requestId: "req-remove-partial-fail",
  });

  // Deeper workspace archives first; when the second workspace fails, the project stays in
  // projectRegistry so the already-archived deeper workspace remains restorable.
  expect(archiveOrder).toEqual([wsDeep.workspaceId, wsShallow.workspaceId]);
  expect(projects.has(project.projectId)).toBe(true);
  expect(workspaces.get(wsDeep.workspaceId)?.archivedAt).toBeTruthy();
  expect(workspaces.get(wsShallow.workspaceId)?.archivedAt).toBeNull();
  expect(findByType(emitted, "project.remove.response")?.payload).toEqual({
    requestId: "req-remove-partial-fail",
    projectId: project.projectId,
    accepted: false,
    removedWorkspaceIds: [wsDeep.workspaceId],
    error: expect.stringContaining(wsShallow.workspaceId),
  });
});

test("project.remove.request blocks on running agent with nothing mutated, and force proceeds", async () => {
  const emitted: SessionOutboundMessage[] = [];
  let running = true;
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => emitted.push(message),
    agentManager: {
      listAgents: () =>
        running
          ? [
              {
                id: "agent-running-1",
                workspaceId: "ws-running-agent",
                lifecycle: "running",
                activeTurnId: "turn-1",
              },
            ]
          : [],
      archiveAgent: async () => {
        running = false;
        return { archivedAt: new Date().toISOString() };
      },
    },
  });
  session.updateClientCapabilities({ [CLIENT_CAPS.workspaceArchiveWarnings]: true });

  const project = createPersistedProjectRecord({
    projectId: "proj-running-agent",
    rootPath: REPO_CWD,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-running-agent",
    projectId: project.projectId,
    cwd: REPO_CWD,
    kind: "local_checkout",
    displayName: "main",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const projects = new Map<string, PersistedProjectRecord>([[project.projectId, project]]);
  const workspaces = new Map<string, PersistedWorkspaceRecord>([
    [workspace.workspaceId, workspace],
  ]);

  session.projectRegistry.get = async (projectId: string) => projects.get(projectId) ?? null;
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.projectRegistry.remove = async (projectId: string) => {
    projects.delete(projectId);
  };
  session.workspaceRegistry.get = async (workspaceId: string) =>
    workspaces.get(workspaceId) ?? null;
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values()).filter((w) => !w.archivedAt);
  session.workspaceRegistry.archive = async (workspaceId: string, archivedAt: string) => {
    const existing = workspaces.get(workspaceId);
    if (!existing) return;
    workspaces.set(workspaceId, { ...existing, updatedAt: archivedAt, archivedAt });
  };
  session.listAgentPayloads = async () => [];
  session.buildWorkspaceDescriptorMap = async () => new Map();

  await session.handleMessage({
    type: "project.remove.request",
    projectId: project.projectId,
    requestId: "req-remove-running-blocked",
  });

  expect(projects.has(project.projectId)).toBe(true);
  expect(workspaces.get(workspace.workspaceId)?.archivedAt).toBeNull();
  expect(running).toBe(true);
  expect(findByType(emitted, "project.remove.response")?.payload).toEqual({
    requestId: "req-remove-running-blocked",
    projectId: project.projectId,
    accepted: false,
    removedWorkspaceIds: [],
    error: "1 agent is still running and will be stopped.",
    blocked: [
      {
        workspaceId: workspace.workspaceId,
        warnings: [
          {
            code: "agents.running",
            params: { count: 1 },
            message: "1 agent is still running and will be stopped.",
          },
        ],
      },
    ],
  });

  emitted.length = 0;
  await session.handleMessage({
    type: "project.remove.request",
    projectId: project.projectId,
    force: true,
    requestId: "req-remove-running-forced",
  });

  expect(projects.has(project.projectId)).toBe(false);
  expect(workspaces.get(workspace.workspaceId)?.archivedAt).toBeTruthy();
  expect(findByType(emitted, "project.remove.response")?.payload).toEqual({
    requestId: "req-remove-running-forced",
    projectId: project.projectId,
    accepted: true,
    removedWorkspaceIds: [workspace.workspaceId],
    error: null,
  });
});

test("project.remove.request leaves the project intact when a workspace becomes blocked mid-flight", async () => {
  const emitted: SessionOutboundMessage[] = [];
  let runningOnSecond = false;
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => emitted.push(message),
    agentManager: {
      listAgents: () =>
        runningOnSecond
          ? [
              {
                id: "agent-midflight",
                workspaceId: "ws-mid-shallow",
                lifecycle: "running",
                activeTurnId: "turn-mid",
              },
            ]
          : [],
    },
  });
  session.updateClientCapabilities({ [CLIENT_CAPS.workspaceArchiveWarnings]: true });

  const project = createPersistedProjectRecord({
    projectId: "proj-midflight-block",
    rootPath: REPO_CWD,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const wsShallow = createPersistedWorkspaceRecord({
    workspaceId: "ws-mid-shallow",
    projectId: project.projectId,
    cwd: REPO_CWD,
    kind: "local_checkout",
    displayName: "main",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const wsDeep = createPersistedWorkspaceRecord({
    workspaceId: "ws-mid-deep",
    projectId: project.projectId,
    cwd: path.join(REPO_CWD, "sub"),
    kind: "directory",
    displayName: "sub",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const projects = new Map<string, PersistedProjectRecord>([[project.projectId, project]]);
  const workspaces = new Map<string, PersistedWorkspaceRecord>([
    [wsShallow.workspaceId, wsShallow],
    [wsDeep.workspaceId, wsDeep],
  ]);

  session.projectRegistry.get = async (projectId: string) => projects.get(projectId) ?? null;
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.projectRegistry.remove = async (projectId: string) => {
    projects.delete(projectId);
  };
  session.workspaceRegistry.get = async (workspaceId: string) =>
    workspaces.get(workspaceId) ?? null;
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values()).filter((w) => !w.archivedAt);
  session.workspaceRegistry.archive = async (workspaceId: string, archivedAt: string) => {
    const existing = workspaces.get(workspaceId);
    if (!existing) return;
    workspaces.set(workspaceId, { ...existing, updatedAt: archivedAt, archivedAt });
    // An agent starts on the remaining workspace after inspect succeeded.
    if (workspaceId === wsDeep.workspaceId) {
      runningOnSecond = true;
    }
  };
  session.listAgentPayloads = async () => [];
  session.buildWorkspaceDescriptorMap = async () => new Map();

  await session.handleMessage({
    type: "project.remove.request",
    projectId: project.projectId,
    requestId: "req-remove-midflight-block",
  });

  expect(projects.has(project.projectId)).toBe(true);
  expect(workspaces.get(wsDeep.workspaceId)?.archivedAt).toBeTruthy();
  expect(workspaces.get(wsShallow.workspaceId)?.archivedAt).toBeNull();
  expect(findByType(emitted, "project.remove.response")?.payload).toEqual({
    requestId: "req-remove-midflight-block",
    projectId: project.projectId,
    accepted: false,
    removedWorkspaceIds: [wsDeep.workspaceId],
    error: "1 agent is still running and will be stopped.",
    blocked: [
      {
        workspaceId: wsShallow.workspaceId,
        warnings: [
          {
            code: "agents.running",
            params: { count: 1 },
            message: "1 agent is still running and will be stopped.",
          },
        ],
      },
    ],
  });
});

test("project.remove.request keeps the project when disposal leaves a directory behind", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const tempRoot = mkdtempSync(path.join(tmpdir(), "project-remove-left-behind-"));
  const leftBehindPath = path.join(tempRoot, "wt-stuck");
  mkdirSync(leftBehindPath, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: leftBehindPath, stdio: "pipe" });
  writeFileSync(
    path.join(leftBehindPath, "paseo.json"),
    JSON.stringify({
      worktree: { teardown: ["node -e \"console.error('td-stuck'); process.exit(1)\""] },
    }),
  );
  try {
    const project = createPersistedProjectRecord({
      projectId: "proj-left-behind",
      rootPath: tempRoot,
      kind: "git",
      displayName: "repo",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    });
    // A Paseo-owned worktree whose teardown script fails naturally triggers prepareDisposal
    // failure and returns directoryLeftBehind through WorkspaceArchive.archiveSet.
    const wsStuck = createPersistedWorkspaceRecord({
      workspaceId: "ws-stuck-disposal",
      projectId: project.projectId,
      cwd: leftBehindPath,
      worktreeRoot: leftBehindPath,
      mainRepoRoot: tempRoot,
      isPaseoOwnedWorktree: true,
      kind: "worktree",
      displayName: "wt-stuck",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    });
    const wsRemaining = createPersistedWorkspaceRecord({
      workspaceId: "ws-untouched-main",
      projectId: project.projectId,
      cwd: tempRoot,
      kind: "local_checkout",
      displayName: "main",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    });
    const projects = new Map<string, PersistedProjectRecord>([[project.projectId, project]]);
    const workspaces = new Map<string, PersistedWorkspaceRecord>([
      [wsStuck.workspaceId, wsStuck],
      [wsRemaining.workspaceId, wsRemaining],
    ]);

    const session = createSessionForWorkspaceTests({
      onMessage: (message) => emitted.push(message),
    });
    session.updateClientCapabilities({ [CLIENT_CAPS.workspaceArchiveWarnings]: true });

    session.projectRegistry.get = async (projectId: string) => projects.get(projectId) ?? null;
    session.projectRegistry.list = async () => Array.from(projects.values());
    session.projectRegistry.remove = async (projectId: string) => {
      projects.delete(projectId);
    };
    session.workspaceRegistry.get = async (workspaceId: string) =>
      workspaces.get(workspaceId) ?? null;
    session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
      Array.from(workspaces.values()).filter((w) => !w.archivedAt);
    session.workspaceRegistry.archive = async (workspaceId: string, archivedAt: string) => {
      const existing = workspaces.get(workspaceId);
      if (!existing) return;
      workspaces.set(workspaceId, { ...existing, updatedAt: archivedAt, archivedAt });
    };
    session.listAgentPayloads = async () => [];
    session.buildWorkspaceDescriptorMap = async () => new Map();

    await session.handleMessage({
      type: "project.remove.request",
      projectId: project.projectId,
      force: true,
      requestId: "req-remove-left-behind",
    });

    expect(projects.has(project.projectId)).toBe(true);
    expect(workspaces.get(wsStuck.workspaceId)?.archivedAt).toBeTruthy();
    expect(workspaces.get(wsRemaining.workspaceId)?.archivedAt).toBeNull();
    const response = findByType(emitted, "project.remove.response")?.payload;
    expect(response).toEqual({
      requestId: "req-remove-left-behind",
      projectId: project.projectId,
      accepted: false,
      removedWorkspaceIds: [wsStuck.workspaceId],
      error: expect.stringContaining(leftBehindPath),
    });
    expect(response?.error).toContain("td-stuck");
    expect(response?.error).toContain("The project was kept.");
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("create paseo worktree response preserves an explicit non-Git project", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const createdAt = "2026-05-12T12:00:00.000Z";
  vi.setSystemTime(new Date(createdAt));
  const tempDir = realpathSync(mkdtempSync(path.join(tmpdir(), "session-worktree-test-")));
  const repoDir = path.join(tempDir, "repo");
  const paseoHome = path.join(tempDir, "paseo-home");
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@test.com"], {
    cwd: repoDir,
    stdio: "pipe",
  });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "pipe" });
  writeFileSync(path.join(repoDir, "file.txt"), "hello\n");
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "initial"], {
    cwd: repoDir,
    stdio: "pipe",
  });
  const workspaceGitService = createNoopWorkspaceGitService();
  workspaceGitService.getSnapshot = vi.fn(async (cwd: string) => {
    if (cwd === repoDir) {
      return createWorkspaceRuntimeSnapshot(cwd, {
        git: {
          repoRoot: repoDir,
          currentBranch: "main",
          remoteUrl: null,
          isPaseoOwnedWorktree: false,
          mainRepoRoot: null,
        },
      });
    }

    if (cwd.includes("worktree-123")) {
      return createWorkspaceRuntimeSnapshot(cwd, {
        git: {
          repoRoot: cwd,
          currentBranch: "worktree-123",
          remoteUrl: null,
          isPaseoOwnedWorktree: true,
          mainRepoRoot: repoDir,
        },
      });
    }

    return createWorkspaceRuntimeSnapshot(cwd, {
      git: {
        repoRoot: cwd,
        currentBranch: "main",
        remoteUrl: null,
        isPaseoOwnedWorktree: false,
        mainRepoRoot: null,
      },
    });
  });
  const session = asTestSession(
    createSessionForWorkspaceTests({
      workspaceGitService,
    }),
  );

  const workspaces = new Map();
  const explicitProject = createPersistedProjectRecord({
    projectId: "prj_explicit_non_git",
    rootPath: path.join(tempDir, "selected-project"),
    kind: "non_git",
    displayName: "Selected project",
    createdAt,
    updatedAt: createdAt,
  });
  const projects = new Map([[explicitProject.projectId, explicitProject]]);
  session.paseoHome = paseoHome;
  session.workspaceRegistry.get = async (lookupWorkspaceId: string) =>
    workspaces.get(lookupWorkspaceId) ?? null;
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());
  session.workspaceRegistry.upsert = async (
    record: ReturnType<typeof createPersistedWorkspaceRecord>,
  ) => {
    workspaces.set(record.workspaceId, record);
  };
  session.projectRegistry.get = async (projectId: string) => projects.get(projectId) ?? null;
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.projectRegistry.getOrCreateActiveByRoot = async (input) => {
    const existing = Array.from(projects.values()).find(
      (project) => !project.archivedAt && project.rootPath === input.rootPath,
    );
    if (existing) return existing;
    const project = createPersistedProjectRecord({
      projectId: `prj_${projects.size.toString().padStart(16, "0")}`,
      rootPath: input.rootPath,
      kind: input.kind,
      displayName: input.displayName,
      createdAt: input.timestamp,
      updatedAt: input.timestamp,
    });
    projects.set(project.projectId, project);
    return project;
  };
  session.projectRegistry.upsert = async (
    record: ReturnType<typeof createPersistedProjectRecord>,
  ) => {
    projects.set(record.projectId, record);
  };
  session.emit = (message: unknown) => {
    if (isSessionOutboundMessage(message)) emitted.push(message);
  };
  try {
    await session.handleCreatePaseoWorktreeRequest({
      type: "create_paseo_worktree_request",
      cwd: repoDir,
      projectId: explicitProject.projectId,
      worktreeSlug: "worktree-123",
      requestId: "req-worktree",
    });
  } finally {
    vi.useRealTimers();
    rmSync(tempDir, { recursive: true, force: true });
  }

  const response = findByType(emitted, "create_paseo_worktree_response");

  expect(response?.payload.error).toBeNull();
  expect(response?.payload.workspace).toMatchObject({
    projectId: explicitProject.projectId,
    projectDisplayName: explicitProject.displayName,
    projectRootPath: explicitProject.rootPath,
    projectKind: "non_git",
    workspaceKind: "worktree",
    name: "worktree-123",
    status: "done",
    statusEnteredAt: createdAt,
  });
  expect(response?.payload.workspace?.id).toMatch(/^wks_[0-9a-f]{16}$/);
  expect(response?.payload.workspace?.workspaceDirectory).toContain(path.join("worktree-123"));
  expect(workspaces.has(response?.payload.workspace?.id ?? "")).toBe(true);
  expect(projects.get(explicitProject.projectId)).toEqual({
    ...explicitProject,
    projectKey: deriveProjectKey({
      rootPath: explicitProject.rootPath,
      remoteUrl: null,
      worktreeRoot: null,
      mainRepoRoot: null,
    }),
  });
});

test("workspace updates stay scoped to the matching cwd", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const archivedWorkspaceIds: string[] = [];
  const missingRoot = path.join(tmpdir(), `paseo-scoped-workspace-${Date.now()}`);
  rmSync(missingRoot, { recursive: true, force: true });
  const mainCwd = path.join(missingRoot, "main");
  const featureCwd = path.join(missingRoot, "feature");
  const session = createSessionForWorkspaceTests();
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    createPersistedWorkspaceRecord({
      workspaceId: "ws-repo-main",
      projectId: "proj-repo-main",
      cwd: mainCwd,
      kind: "local_checkout",
      displayName: "main",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
    createPersistedWorkspaceRecord({
      workspaceId: "ws-repo-feature",
      projectId: "proj-repo-main",
      cwd: featureCwd,
      kind: "worktree",
      displayName: "feature",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
  ];
  session.workspaceRegistry.archive = async (workspaceId) => {
    archivedWorkspaceIds.push(workspaceId);
  };
  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "sub-dedup",
    filter: undefined,
    subscribe: { subscriptionId: "sub-dedup" },
  });
  await flushWorkspaceUpdateBackgroundWork();
  session.buildWorkspaceDescriptorMap = async () =>
    new Map([
      [
        "ws-repo-feature",
        {
          id: "ws-repo-feature",
          projectId: "proj-repo-main",
          projectDisplayName: "repo",
          projectRootPath: mainCwd,
          projectKind: "git",
          workspaceKind: "worktree",
          name: "feature",
          status: "running",
          activityAt: "2026-03-01T12:00:00.000Z",
        },
      ],
    ]);
  session.onMessage = (message: unknown) => {
    if (isSessionOutboundMessage(message)) emitted.push(message);
  };

  await session.workspaceUpdates.emitForCwd(featureCwd);
  await flushWorkspaceUpdateBackgroundWork();

  const workspaceUpdates = filterByType(emitted, "workspace_update");
  expect(workspaceUpdates).toEqual([
    {
      type: "workspace_update",
      payload: {
        kind: "upsert",
        workspace: expect.objectContaining({ id: "ws-repo-feature" }),
      },
    },
  ]);
  expect(archivedWorkspaceIds).toEqual([]);
});

async function runBehindCheckoutRemoval(message: SessionInboundMessage) {
  const queued = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let entered = false;

  class ObservedArchiveOperations extends WorkspaceArchiveOperations {
    override withCheckout<T>(checkoutPath: string, run: () => Promise<T>): Promise<T> {
      const result = super.withCheckout(checkoutPath, () => {
        entered = true;
        return run();
      });
      queued.resolve();
      return result;
    }
  }

  const operations = new ObservedArchiveOperations();
  const removal = operations.withBacking(normalizePathForIdentity(REPO_CWD), () => release.promise);
  const emitted: SessionOutboundMessage[] = [];
  const root = mkdtempSync(path.join(tmpdir(), "checkout-queue-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const workspaceRegistry = createTestWorkspaceRegistry({
    paseoHome: root,
    logger: pino({ level: "silent" }),
  });
  const timestamp = "2026-03-01T12:00:00.000Z";
  const projectRegistry = new FileBackedProjectRegistry(
    path.join(root, "projects.json"),
    pino({ level: "silent" }),
  );
  await projectRegistry.initialize();
  await projectRegistry.upsert(
    createPersistedProjectRecord({
      projectId: "prj_checkout",
      rootPath: REPO_CWD,
      displayName: "repo",
      kind: "git",
      createdAt: timestamp,
      updatedAt: timestamp,
    }),
  );
  await workspaceRegistry.initialize();
  await workspaceRegistry.upsert(
    createPersistedWorkspaceRecord({
      workspaceId: "ws-archived",
      projectId: "prj_checkout",
      cwd: REPO_CWD,
      worktreeRoot: REPO_CWD,
      kind: "worktree",
      displayName: "repo",
      createdAt: timestamp,
      updatedAt: timestamp,
      archivedAt: timestamp,
    }),
  );
  const session = createSessionForWorkspaceTests({
    workspaceArchiveOperations: operations,
    projectRegistry,
    workspaceRegistry,
    onMessage: (response) => emitted.push(response),
  });
  onTestFinished(() => session.cleanup());
  const request = session.handleMessage(message);
  try {
    expect(
      await Promise.race([queued.promise.then(() => "queued"), request.then(() => "finished")]),
    ).toBe("queued");
    expect(entered).toBe(false);
  } finally {
    release.resolve();
    await Promise.all([removal, request]);
  }
  expect(entered).toBe(true);
  return { emitted, workspaceRegistry };
}

test("Open Project queues behind removal of the same checkout", async () => {
  const { emitted } = await runBehindCheckoutRemoval({
    type: "open_project_request",
    requestId: "open",
    cwd: REPO_CWD,
  });
  expect(findByType(emitted, "open_project_response")?.payload).toMatchObject({
    requestId: "open",
    error: null,
    workspace: { workspaceDirectory: REPO_CWD },
  });
});

test("Restore queues behind removal of the same checkout", async () => {
  const workspaceId = "ws-archived";
  const { emitted, workspaceRegistry } = await runBehindCheckoutRemoval({
    type: "workspace.recovery.restore.request",
    requestId: "restore",
    workspaceId,
  });
  expect(findByType(emitted, "workspace.recovery.restore.response")?.payload).toMatchObject({
    requestId: "restore",
    workspaceId,
    accepted: true,
    error: null,
  });
  expect((await workspaceRegistry.get(workspaceId))?.archivedAt).toBeNull();
});

test("open_project_request registers a workspace before any agent exists", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests();
  const projects = new Map<string, ReturnType<typeof createPersistedProjectRecord>>();
  const workspaces = new Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>();

  session.emit = (message) => {
    if (isSessionOutboundMessage(message)) emitted.push(message);
  };
  session.projectRegistry.get = async (projectId: string) => projects.get(projectId) ?? null;
  session.projectRegistry.getOrCreateActiveByRoot = async (allocation) => {
    const project = createPersistedProjectRecord({
      projectId: "prj_githubruntime",
      rootPath: allocation.rootPath,
      kind: allocation.kind,
      displayName: allocation.displayName,
      createdAt: allocation.timestamp,
      updatedAt: allocation.timestamp,
    });
    projects.set(project.projectId, project);
    return project;
  };
  session.projectRegistry.upsert = async (
    record: ReturnType<typeof createPersistedProjectRecord>,
  ) => {
    projects.set(record.projectId, record);
  };
  session.workspaceRegistry.get = async (lookupWorkspaceId: string) =>
    workspaces.get(lookupWorkspaceId) ?? null;
  session.workspaceRegistry.upsert = async (
    record: ReturnType<typeof createPersistedWorkspaceRecord>,
  ) => {
    workspaces.set(record.workspaceId, record);
  };
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());
  session.buildProjectPlacement = async (cwd: string) => ({
    projectKey: cwd,
    projectName: "repo",
    checkout: {
      cwd,
      isGit: false,
      currentBranch: null,
      remoteUrl: null,
      worktreeRoot: null,
      isPaseoOwnedWorktree: false,
      mainRepoRoot: null,
    },
  });

  await session.handleMessage({
    type: "open_project_request",
    cwd: REPO_CWD,
    requestId: "req-open",
  });

  const registeredWorkspace = Array.from(workspaces.values()).find(
    (workspace) => workspace.cwd === REPO_CWD,
  );
  expect(registeredWorkspace).toBeTruthy();
  const response = findByType(emitted, "open_project_response");
  expect(response?.payload.error).toBeNull();
  expect(response?.payload.workspace?.id).toBe(registeredWorkspace?.workspaceId);
});

test("import_agent_request registers a workspace for a never-seen cwd", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => {
      if (isSessionOutboundMessage(message)) emitted.push(message);
    },
  });
  const projects = new Map<string, ReturnType<typeof createPersistedProjectRecord>>();
  const workspaces = new Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>();
  const importedCwd = path.resolve("/tmp/imported-project");

  session.projectRegistry.get = async (projectId: string) => projects.get(projectId) ?? null;
  session.projectRegistry.upsert = async (
    record: ReturnType<typeof createPersistedProjectRecord>,
  ) => {
    projects.set(record.projectId, record);
  };
  session.workspaceRegistry.get = async (lookupWorkspaceId: string) =>
    workspaces.get(lookupWorkspaceId) ?? null;
  session.workspaceRegistry.upsert = async (
    record: ReturnType<typeof createPersistedWorkspaceRecord>,
  ) => {
    workspaces.set(record.workspaceId, record);
  };
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());
  session.buildProjectPlacement = async (cwd: string) => ({
    projectKey: cwd,
    projectName: "imported",
    checkout: {
      cwd,
      isGit: false,
      currentBranch: null,
      remoteUrl: null,
      worktreeRoot: null,
      isPaseoOwnedWorktree: false,
      mainRepoRoot: null,
    },
  });

  const managed = makeManagedAgent({
    id: "imported-agent",
    cwd: importedCwd,
    lifecycle: "idle",
    updatedAt: "2026-05-21T00:00:00.000Z",
  });
  session.agentManager.listAgents = () => [managed];
  session.agentManager.importProviderSession = async () => managed;
  session.agentManager.describeTimeline = async () => ({ size: 0 });
  session.agentManager.setTitle = async () => undefined;
  session.agentStorage.get = async () => null;
  session.agentUpdates.forwardLiveAgent = async () => undefined;

  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "sub-import",
    filter: undefined,
    subscribe: { subscriptionId: "sub-import" },
  });
  session.buildWorkspaceDescriptorMap = async () => {
    const workspace = Array.from(workspaces.values()).find(
      (candidate) => candidate.cwd === importedCwd,
    );
    if (!workspace) {
      return new Map();
    }
    return new Map([
      [
        workspace.workspaceId,
        {
          id: workspace.workspaceId,
          projectId: workspace.projectId,
          projectDisplayName: "imported-project",
          projectRootPath: importedCwd,
          workspaceDirectory: importedCwd,
          projectKind: "non_git",
          workspaceKind: "directory",
          name: "imported-project",
          status: "done",
          activityAt: null,
        },
      ],
    ]);
  };

  await session.handleMessage({
    type: "import_agent_request",
    requestId: "req-import",
    providerId: "codex",
    providerHandleId: "session-xyz",
    cwd: importedCwd,
  });

  const importedWorkspace = Array.from(workspaces.values()).find(
    (workspace) => workspace.cwd === importedCwd,
  );
  expect(importedWorkspace).toBeTruthy();
  const workspaceUpdates = filterByType(emitted, "workspace_update");
  expect(workspaceUpdates.length).toBeGreaterThan(0);
  expect(
    workspaceUpdates.some(
      (update) =>
        update.payload.kind === "upsert" &&
        update.payload.workspace.workspaceDirectory === importedCwd,
    ),
  ).toBe(true);
});

test("import_agent_request seeds and broadcasts the imported session title on an auto-created workspace", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => {
      if (isSessionOutboundMessage(message)) emitted.push(message);
    },
  });
  const projects = new Map<string, ReturnType<typeof createPersistedProjectRecord>>();
  const workspaces = new Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>();
  const importedCwd = path.resolve("/tmp/imported-titled-project");

  session.projectRegistry.get = async (projectId: string) => projects.get(projectId) ?? null;
  session.projectRegistry.upsert = async (
    record: ReturnType<typeof createPersistedProjectRecord>,
  ) => {
    projects.set(record.projectId, record);
  };
  session.workspaceRegistry.get = async (lookupWorkspaceId: string) =>
    workspaces.get(lookupWorkspaceId) ?? null;
  session.workspaceRegistry.upsert = async (
    record: ReturnType<typeof createPersistedWorkspaceRecord>,
  ) => {
    workspaces.set(record.workspaceId, record);
  };
  session.workspaceRegistry.update = async (
    lookupWorkspaceId: string,
    updater: (
      existing: ReturnType<typeof createPersistedWorkspaceRecord>,
    ) => ReturnType<typeof createPersistedWorkspaceRecord>,
  ) => {
    const existing = workspaces.get(lookupWorkspaceId);
    if (!existing) return null;
    const next = updater(existing);
    workspaces.set(lookupWorkspaceId, next);
    return next;
  };
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());
  session.buildProjectPlacement = async (cwd: string) => ({
    projectKey: cwd,
    projectName: "imported-titled-project",
    checkout: {
      cwd,
      isGit: false,
      currentBranch: null,
      remoteUrl: null,
      worktreeRoot: null,
      isPaseoOwnedWorktree: false,
      mainRepoRoot: null,
    },
  });

  const managed = makeManagedAgent({
    id: "imported-titled-agent",
    cwd: importedCwd,
    lifecycle: "idle",
    updatedAt: "2026-05-21T00:00:00.000Z",
  });
  session.agentManager.listAgents = () => [managed];
  session.agentManager.importProviderSession = async () => managed;
  session.agentManager.describeTimeline = async () => ({ size: 0 });
  session.agentManager.setTitle = async () => undefined;
  session.agentStorage.get = async (agentId: string) =>
    agentId === managed.id
      ? {
          id: managed.id,
          provider: "codex",
          cwd: importedCwd,
          title: "Compare two projects",
          createdAt: "2026-05-21T00:00:00.000Z",
          updatedAt: "2026-05-21T00:00:00.000Z",
        }
      : null;
  session.agentUpdates.forwardLiveAgent = async () => undefined;

  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "sub-import-titled",
    filter: undefined,
    subscribe: { subscriptionId: "sub-import-titled" },
  });

  await session.handleMessage({
    type: "import_agent_request",
    requestId: "req-import-titled",
    providerId: "codex",
    providerHandleId: "session-titled",
    cwd: importedCwd,
    newWorkspace: true,
  });

  const importedWorkspace = Array.from(workspaces.values()).find(
    (workspace) => workspace.cwd === importedCwd,
  );
  expect(importedWorkspace?.title).toBe("Compare two projects");
  const workspaceUpdates = filterByType(emitted, "workspace_update");
  expect(
    workspaceUpdates.some(
      (update) =>
        update.payload.kind === "upsert" &&
        update.payload.workspace.workspaceDirectory === importedCwd &&
        update.payload.workspace.name === "Compare two projects",
    ),
  ).toBe(true);
});

test("import_agent_request imports into the workspace that opened the import sheet", async () => {
  const session = createSessionForWorkspaceTests();
  const workspaceId = "ws-repo-running";
  let importedWorkspaceId: string | undefined;
  let workspaceCreated = false;

  session.projectRegistry.get = async () =>
    createPersistedProjectRecord({
      projectId: "proj-repo-running",
      rootPath: REPO_CWD,
      kind: "non_git",
      displayName: "repo",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    });
  session.workspaceRegistry.upsert = async () => {
    workspaceCreated = true;
  };

  session.agentManager.importProviderSession = async (input: unknown) => {
    importedWorkspaceId = (input as { workspaceId: string }).workspaceId;
    return makeManagedAgent({
      id: "imported-agent",
      cwd: REPO_CWD,
      workspaceId: importedWorkspaceId,
      lifecycle: "idle",
      updatedAt: "2026-05-21T00:00:00.000Z",
    });
  };
  session.agentManager.describeTimeline = async () => ({ size: 0 });
  session.agentStorage.get = async () => null;
  session.agentUpdates.forwardLiveAgent = async () => undefined;

  await session.handleMessage({
    type: "import_agent_request",
    requestId: "req-import-current-workspace",
    providerId: "codex",
    providerHandleId: "session-xyz",
    cwd: REPO_CWD,
    workspaceId,
  });

  expect(importedWorkspaceId).toBe(workspaceId);
  expect(workspaceCreated).toBe(false);
});

test.each([
  { thrown: new Error("provider session is unavailable"), errorCode: "unknown" },
  {
    thrown: new WorkspaceProvisioningError("archived_project", "proj-repo-running"),
    errorCode: "archived_project",
  },
])(
  "import_agent_request maps an import failure to agent_create_failed ($errorCode)",
  async ({ thrown, errorCode }) => {
    const emitted: SessionOutboundMessage[] = [];
    const session = createSessionForWorkspaceTests({
      onMessage: (message) => emitted.push(message),
    });
    session.projectRegistry.get = async () =>
      createPersistedProjectRecord({
        projectId: "proj-repo-running",
        rootPath: REPO_CWD,
        kind: "non_git",
        displayName: "repo",
        createdAt: "2026-03-01T12:00:00.000Z",
        updatedAt: "2026-03-01T12:00:00.000Z",
      });
    session.agentManager.importProviderSession = async () => {
      throw thrown;
    };

    await session.handleMessage({
      type: "import_agent_request",
      requestId: "req-failed-import",
      providerId: "codex",
      providerHandleId: "stale-session",
      cwd: REPO_CWD,
      workspaceId: "ws-repo-running",
    });

    expect(findByType(emitted, "status")?.payload).toMatchObject({
      status: "agent_create_failed",
      requestId: "req-failed-import",
      error: thrown.message,
      errorCode,
    });
  },
);

test("open_project_response returns immediately even when the GitHub fetch is slow", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests();
  const projects = new Map<string, ReturnType<typeof createPersistedProjectRecord>>();
  const workspaces = new Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>();
  const cwd = path.resolve("/tmp/slow-github-repo");

  session.emit = (message) => {
    if (isSessionOutboundMessage(message)) emitted.push(message);
  };
  session.projectRegistry.get = async (projectId: string) => projects.get(projectId) ?? null;
  session.projectRegistry.upsert = async (
    record: ReturnType<typeof createPersistedProjectRecord>,
  ) => {
    projects.set(record.projectId, record);
  };
  session.workspaceRegistry.get = async (lookupWorkspaceId: string) =>
    workspaces.get(lookupWorkspaceId) ?? null;
  session.workspaceRegistry.upsert = async (
    record: ReturnType<typeof createPersistedWorkspaceRecord>,
  ) => {
    workspaces.set(record.workspaceId, record);
  };
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());
  session.workspaceGitService.getCheckout = async (requestedCwd: string) => ({
    cwd: requestedCwd,
    isGit: true,
    currentBranch: "main",
    remoteUrl: "https://github.com/acme/slow.git",
    worktreeRoot: requestedCwd,
    isPaseoOwnedWorktree: false,
    mainRepoRoot: null,
  });
  let resolveSnapshot: (snapshot: WorkspaceGitRuntimeSnapshot) => void = () => {};
  const snapshotPromise = new Promise<WorkspaceGitRuntimeSnapshot>((resolve) => {
    resolveSnapshot = resolve;
  });
  session.workspaceGitService.getSnapshot = (requestedCwd: string) => {
    void requestedCwd;
    return snapshotPromise;
  };

  const start = Date.now();
  await session.handleMessage({
    type: "open_project_request",
    cwd,
    requestId: "req-slow-github",
  });
  const elapsedMs = Date.now() - start;

  expect(elapsedMs).toBeLessThan(500);

  const response = findByType(emitted, "open_project_response");
  expect(response?.payload.error).toBeNull();
  expect(response?.payload.workspace?.id).toMatch(/^wks_[0-9a-f]{16}$/);
  expect(response?.payload.workspace?.workspaceDirectory).toBe(cwd);
  expect(response?.payload.workspace?.gitRuntime).toBeUndefined();
  expect(response?.payload.workspace?.githubRuntime).toBeUndefined();

  resolveSnapshot(createWorkspaceRuntimeSnapshot(cwd));
});

test("open_project_request emits a workspace_update with githubRuntime once the snapshot resolves", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests({ onMessage: (message) => emitted.push(message) });
  const projects = new Map<string, ReturnType<typeof createPersistedProjectRecord>>();
  const workspaces = new Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>();
  const cwd = path.resolve("/tmp/github-runtime-repo");
  const snapshot = createWorkspaceRuntimeSnapshot(cwd);

  let listener: ((snapshot: WorkspaceGitRuntimeSnapshot) => void) | null = null;
  const peeked = { value: null as WorkspaceGitRuntimeSnapshot | null };

  session.projectRegistry.get = async (projectId: string) => projects.get(projectId) ?? null;
  session.projectRegistry.getOrCreateActiveByRoot = async (allocation) => {
    const project = createPersistedProjectRecord({
      projectId: "prj_githubruntime",
      rootPath: allocation.rootPath,
      kind: allocation.kind,
      displayName: allocation.displayName,
      createdAt: allocation.timestamp,
      updatedAt: allocation.timestamp,
    });
    projects.set(project.projectId, project);
    return project;
  };
  session.projectRegistry.upsert = async (
    record: ReturnType<typeof createPersistedProjectRecord>,
  ) => {
    projects.set(record.projectId, record);
  };
  session.workspaceRegistry.get = async (lookupWorkspaceId: string) =>
    workspaces.get(lookupWorkspaceId) ?? null;
  session.workspaceRegistry.upsert = async (
    record: ReturnType<typeof createPersistedWorkspaceRecord>,
  ) => {
    workspaces.set(record.workspaceId, record);
  };
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());
  session.workspaceGitService.getCheckout = async (requestedCwd: string) => ({
    cwd: requestedCwd,
    isGit: true,
    currentBranch: "main",
    remoteUrl: "https://github.com/acme/repo.git",
    worktreeRoot: requestedCwd,
    isPaseoOwnedWorktree: false,
    mainRepoRoot: null,
  });
  session.workspaceRuntimeStore.get = () => peeked.value;
  session.workspaceGitService.registerWorkspace = (
    _params,
    incomingListener: (snapshot: WorkspaceGitRuntimeSnapshot) => void,
  ) => {
    listener = incomingListener;
    return { unsubscribe: () => {} };
  };
  session.workspaceGitService.getSnapshot = async () => {
    peeked.value = snapshot;
    listener?.(snapshot);
    return snapshot;
  };
  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "sub-open-project",
    filter: undefined,
    subscribe: { subscriptionId: "sub-open-project" },
  });
  await session.handleMessage({
    type: "open_project_request",
    cwd,
    requestId: "req-runtime-update",
  });

  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));

  const updates = filterByType(emitted, "workspace_update");
  const upsertedWithGitHub = updates
    .map((update) => update.payload)
    .filter(
      (payload): payload is WorkspaceUpsertPayload =>
        payload.kind === "upsert" && payload.workspace.workspaceDirectory === cwd,
    )
    .find((payload) => payload.workspace.githubRuntime?.pullRequest);
  expect(upsertedWithGitHub?.workspace.githubRuntime?.pullRequest).toEqual(
    expect.objectContaining({ url: "https://github.com/acme/repo/pull/123" }),
  );
});

interface WorkspaceUpsertPayload {
  kind: "upsert";
  workspace: {
    id: string;
    workspaceDirectory?: string;
    githubRuntime?: {
      pullRequest?: { url?: string } | null;
    } | null;
  };
}

test("open_project_request does not match a new child directory to an existing parent workspace", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests();
  const projects = new Map<string, ReturnType<typeof createPersistedProjectRecord>>();
  const workspaces = new Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>();
  const home = path.resolve("/home/developer");
  const worktree = path.join(home, ".paseo", "worktrees", "project-config-lifecycle-textarea");

  projects.set(
    home,
    createPersistedProjectRecord({
      projectId: home,
      rootPath: home,
      kind: "non_git",
      displayName: "developer",
      createdAt: "2026-04-24T09:00:00.000Z",
      updatedAt: "2026-04-24T09:00:00.000Z",
    }),
  );
  workspaces.set(
    home,
    createPersistedWorkspaceRecord({
      workspaceId: home,
      projectId: home,
      cwd: home,
      kind: "directory",
      displayName: "developer",
      createdAt: "2026-04-24T09:00:00.000Z",
      updatedAt: "2026-04-24T09:00:00.000Z",
    }),
  );

  session.emit = (message) => {
    if (isSessionOutboundMessage(message)) emitted.push(message);
  };
  session.projectRegistry.get = async (projectId: string) => projects.get(projectId) ?? null;
  session.projectRegistry.upsert = async (
    record: ReturnType<typeof createPersistedProjectRecord>,
  ) => {
    projects.set(record.projectId, record);
  };
  session.workspaceRegistry.get = async (lookupWorkspaceId: string) =>
    workspaces.get(lookupWorkspaceId) ?? null;
  session.workspaceRegistry.upsert = async (
    record: ReturnType<typeof createPersistedWorkspaceRecord>,
  ) => {
    workspaces.set(record.workspaceId, record);
  };
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());

  await session.handleMessage({
    type: "open_project_request",
    cwd: worktree,
    requestId: "req-open-worktree-under-home",
  });

  const response = findByType(emitted, "open_project_response");
  expect(response?.payload.error).toBeNull();
  expect(response?.payload.workspace?.id).toMatch(/^wks_[0-9a-f]{16}$/);
  expect(response?.payload.workspace?.workspaceDirectory).toBe(worktree);
  expect(Array.from(workspaces.values()).some((workspace) => workspace.cwd === worktree)).toBe(
    true,
  );
});

test("open_project_request does not unarchive an archived parent workspace for a new child directory", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests();
  const projects = new Map<string, ReturnType<typeof createPersistedProjectRecord>>();
  const workspaces = new Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>();
  const home = path.resolve("/home/developer");
  const worktree = path.join(home, ".paseo", "worktrees", "project-config-lifecycle-textarea");
  const archivedAt = "2026-04-24T08:00:00.000Z";

  projects.set(
    home,
    createPersistedProjectRecord({
      projectId: home,
      rootPath: home,
      kind: "non_git",
      displayName: "moboudra",
      createdAt: "2026-04-24T07:00:00.000Z",
      updatedAt: archivedAt,
      archivedAt,
    }),
  );
  workspaces.set(
    home,
    createPersistedWorkspaceRecord({
      workspaceId: home,
      projectId: home,
      cwd: home,
      kind: "directory",
      displayName: "moboudra",
      createdAt: "2026-04-24T07:00:00.000Z",
      updatedAt: archivedAt,
      archivedAt,
    }),
  );

  session.emit = (message) => {
    if (isSessionOutboundMessage(message)) emitted.push(message);
  };
  session.projectRegistry.get = async (projectId: string) => projects.get(projectId) ?? null;
  session.projectRegistry.upsert = async (
    record: ReturnType<typeof createPersistedProjectRecord>,
  ) => {
    projects.set(record.projectId, record);
  };
  session.workspaceRegistry.get = async (lookupWorkspaceId: string) =>
    workspaces.get(lookupWorkspaceId) ?? null;
  session.workspaceRegistry.upsert = async (
    record: ReturnType<typeof createPersistedWorkspaceRecord>,
  ) => {
    workspaces.set(record.workspaceId, record);
  };
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());

  await session.handleMessage({
    type: "open_project_request",
    cwd: worktree,
    requestId: "req-open-worktree-under-archived-home",
  });

  const response = findByType(emitted, "open_project_response");
  expect(response?.payload.error).toBeNull();
  expect(response?.payload.workspace?.id).toMatch(/^wks_[0-9a-f]{16}$/);
  expect(response?.payload.workspace?.workspaceDirectory).toBe(worktree);
  expect(workspaces.get(home)?.archivedAt).toBe(archivedAt);
  expect(projects.get(home)?.archivedAt).toBe(archivedAt);
});

test("open_project_request reclassifies an archived directory workspace when git metadata becomes available", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests();
  const projects = new Map<string, ReturnType<typeof createPersistedProjectRecord>>();
  const workspaces = new Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>();
  const repoRoot = path.resolve("/home/developer/dev/paseo");
  const cwd = path.join(
    path.resolve("/home/developer"),
    ".paseo",
    "worktrees",
    "orchestrate",
    "desktop-daemon-settings",
  );
  const archivedAt = "2026-04-24T09:48:36.168Z";
  const workspaceId = "ws-desktop-daemon-settings";

  projects.set(
    cwd,
    createPersistedProjectRecord({
      projectId: cwd,
      rootPath: cwd,
      kind: "non_git",
      displayName: "desktop-daemon-settings",
      createdAt: "2026-04-24T09:46:43.146Z",
      updatedAt: archivedAt,
      archivedAt,
    }),
  );
  workspaces.set(
    workspaceId,
    createPersistedWorkspaceRecord({
      workspaceId,
      projectId: cwd,
      cwd,
      kind: "directory",
      displayName: "desktop-daemon-settings",
      createdAt: "2026-04-24T09:46:43.146Z",
      updatedAt: archivedAt,
      archivedAt,
    }),
  );

  session.emit = (message) => {
    if (isSessionOutboundMessage(message)) emitted.push(message);
  };
  session.projectRegistry.get = async (projectId: string) => projects.get(projectId) ?? null;
  session.projectRegistry.upsert = async (
    record: ReturnType<typeof createPersistedProjectRecord>,
  ) => {
    projects.set(record.projectId, record);
  };
  session.workspaceRegistry.get = async (lookupWorkspaceId: string) =>
    workspaces.get(lookupWorkspaceId) ?? null;
  session.workspaceRegistry.upsert = async (
    record: ReturnType<typeof createPersistedWorkspaceRecord>,
  ) => {
    workspaces.set(record.workspaceId, record);
  };
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());
  session.workspaceGitService.getCheckout = async () => ({
    cwd,
    isGit: true,
    currentBranch: "feature/desktop-daemon-settings",
    remoteUrl: "git@github.com:getpaseo/paseo.git",
    worktreeRoot: cwd,
    isPaseoOwnedWorktree: false,
    mainRepoRoot: repoRoot,
  });
  session.workspaceGitService.getSnapshot = async () =>
    createWorkspaceRuntimeSnapshot(cwd, {
      git: {
        isGit: true,
        repoRoot: cwd,
        currentBranch: "feature/desktop-daemon-settings",
        remoteUrl: "git@github.com:getpaseo/paseo.git",
        isPaseoOwnedWorktree: false,
        mainRepoRoot: repoRoot,
      },
    });

  await session.handleMessage({
    type: "open_project_request",
    cwd,
    requestId: "req-open-archived-directory-now-git",
  });

  const response = findByType(emitted, "open_project_response");

  expect(response?.payload.error).toBeNull();
  expect(response?.payload.workspace?.projectId).toMatch(/^prj_[0-9a-f]{16}$/);
  expect(projects.get(cwd)?.archivedAt).toBe(archivedAt);
  expect(workspaces.get(workspaceId)?.archivedAt).toBe(archivedAt);
});

test("open_project_request reclassifies an active directory workspace when git metadata becomes available", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests();
  const projects = new Map<string, ReturnType<typeof createPersistedProjectRecord>>();
  const workspaces = new Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>();
  const repoRoot = path.resolve("/home/developer/dev/paseo");
  const cwd = path.join(
    path.resolve("/home/developer"),
    ".paseo",
    "worktrees",
    "orchestrate",
    "desktop-daemon-settings",
  );

  projects.set(
    cwd,
    createPersistedProjectRecord({
      projectId: cwd,
      rootPath: cwd,
      kind: "non_git",
      displayName: "desktop-daemon-settings",
      createdAt: "2026-04-24T09:46:43.146Z",
      updatedAt: "2026-04-24T09:46:43.146Z",
    }),
  );
  projects.set(
    repoRoot,
    createPersistedProjectRecord({
      projectId: repoRoot,
      rootPath: repoRoot,
      kind: "git",
      displayName: "paseo",
      createdAt: "2026-04-24T09:40:00.000Z",
      updatedAt: "2026-04-24T09:40:00.000Z",
    }),
  );
  const workspaceId = "ws-desktop-daemon-settings-active";
  const repoWorkspaceId = "ws-paseo-main";
  workspaces.set(
    workspaceId,
    createPersistedWorkspaceRecord({
      workspaceId,
      projectId: cwd,
      cwd,
      kind: "directory",
      displayName: "desktop-daemon-settings",
      createdAt: "2026-04-24T09:46:43.146Z",
      updatedAt: "2026-04-24T09:46:43.146Z",
    }),
  );
  workspaces.set(
    repoWorkspaceId,
    createPersistedWorkspaceRecord({
      workspaceId: repoWorkspaceId,
      projectId: repoRoot,
      cwd: repoRoot,
      kind: "local_checkout",
      displayName: "main",
      createdAt: "2026-04-24T09:40:00.000Z",
      updatedAt: "2026-04-24T09:40:00.000Z",
    }),
  );

  session.emit = (message) => {
    if (isSessionOutboundMessage(message)) emitted.push(message);
  };
  session.projectRegistry.get = async (projectId: string) => projects.get(projectId) ?? null;
  session.projectRegistry.upsert = async (
    record: ReturnType<typeof createPersistedProjectRecord>,
  ) => {
    projects.set(record.projectId, record);
  };
  session.workspaceRegistry.get = async (lookupWorkspaceId: string) =>
    workspaces.get(lookupWorkspaceId) ?? null;
  session.workspaceRegistry.upsert = async (
    record: ReturnType<typeof createPersistedWorkspaceRecord>,
  ) => {
    workspaces.set(record.workspaceId, record);
  };
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());
  session.workspaceGitService.getCheckout = async (requestedCwd: string) => ({
    cwd: requestedCwd,
    isGit: true,
    currentBranch: requestedCwd === repoRoot ? "main" : "feature/desktop-daemon-settings",
    remoteUrl: "git@github.com:getpaseo/paseo.git",
    worktreeRoot: requestedCwd,
    isPaseoOwnedWorktree: false,
    mainRepoRoot: requestedCwd === repoRoot ? null : repoRoot,
  });
  session.workspaceGitService.getSnapshot = async (requestedCwd: string) =>
    createWorkspaceRuntimeSnapshot(requestedCwd, {
      git: {
        isGit: true,
        repoRoot: requestedCwd,
        currentBranch: requestedCwd === repoRoot ? "main" : "feature/desktop-daemon-settings",
        remoteUrl: "git@github.com:getpaseo/paseo.git",
        isPaseoOwnedWorktree: false,
        mainRepoRoot: requestedCwd === repoRoot ? null : repoRoot,
      },
    });

  await session.handleMessage({
    type: "open_project_request",
    cwd,
    requestId: "req-open-active-directory-now-git",
  });

  const response = findByType(emitted, "open_project_response");

  expect(response?.payload.error).toBeNull();
  expect(response?.payload.workspace?.projectId).toBe(cwd);
  expect(workspaces.get(workspaceId)?.projectId).toBe(cwd);
});

test("open_project_request gives a plain git worktree its own exact-root project", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests();
  const projects = new Map<string, ReturnType<typeof createPersistedProjectRecord>>();
  const workspaces = new Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>();
  const repoRoot = path.resolve("/home/developer/dev/paseo");
  const cwd = path.join(
    path.resolve("/home/developer"),
    ".paseo",
    "worktrees",
    "orchestrate",
    "desktop-daemon-settings",
  );

  projects.set(
    repoRoot,
    createPersistedProjectRecord({
      projectId: repoRoot,
      rootPath: repoRoot,
      kind: "git",
      displayName: "paseo",
      createdAt: "2026-04-24T09:46:43.146Z",
      updatedAt: "2026-04-24T09:46:43.146Z",
    }),
  );
  workspaces.set(
    repoRoot,
    createPersistedWorkspaceRecord({
      workspaceId: repoRoot,
      projectId: repoRoot,
      cwd: repoRoot,
      kind: "local_checkout",
      displayName: "main",
      createdAt: "2026-04-24T09:46:43.146Z",
      updatedAt: "2026-04-24T09:46:43.146Z",
    }),
  );

  session.emit = (message) => {
    if (isSessionOutboundMessage(message)) emitted.push(message);
  };
  session.projectRegistry.get = async (projectId: string) => projects.get(projectId) ?? null;
  session.projectRegistry.upsert = async (
    record: ReturnType<typeof createPersistedProjectRecord>,
  ) => {
    projects.set(record.projectId, record);
  };
  session.workspaceRegistry.get = async (lookupWorkspaceId: string) =>
    workspaces.get(lookupWorkspaceId) ?? null;
  session.workspaceRegistry.upsert = async (
    record: ReturnType<typeof createPersistedWorkspaceRecord>,
  ) => {
    workspaces.set(record.workspaceId, record);
  };
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());
  session.workspaceGitService.getCheckout = async (requestedCwd: string) => ({
    cwd: requestedCwd,
    isGit: true,
    currentBranch: requestedCwd === repoRoot ? "main" : "feature/desktop-daemon-settings",
    remoteUrl: "git@github.com:getpaseo/paseo.git",
    worktreeRoot: requestedCwd,
    isPaseoOwnedWorktree: false,
    mainRepoRoot: requestedCwd === repoRoot ? null : repoRoot,
  });
  session.workspaceGitService.getSnapshot = async (requestedCwd: string) =>
    createWorkspaceRuntimeSnapshot(requestedCwd, {
      git: {
        isGit: true,
        repoRoot: requestedCwd,
        currentBranch: requestedCwd === repoRoot ? "main" : "feature/desktop-daemon-settings",
        remoteUrl: "git@github.com:getpaseo/paseo.git",
        isPaseoOwnedWorktree: false,
        mainRepoRoot: requestedCwd === repoRoot ? null : repoRoot,
      },
    });

  await session.handleMessage({
    type: "open_project_request",
    cwd,
    requestId: "req-open-plain-git-worktree",
  });

  const response = findByType(emitted, "open_project_response");

  expect(response?.payload.error).toBeNull();
  expect(response?.payload.workspace?.projectId).toMatch(/^prj_[0-9a-f]{16}$/);
  const worktreeWorkspace = Array.from(workspaces.values()).find(
    (workspace) => workspace.cwd === cwd,
  );
  expect(worktreeWorkspace?.projectId).toMatch(/^prj_[0-9a-f]{16}$/);
});

test("open_project_request keeps archived records and allocates a fresh workspace", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests();
  const projects = new Map<string, ReturnType<typeof createPersistedProjectRecord>>();
  const workspaces = new Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>();

  const cwd = REPO_CWD;
  const workspaceId = "ws-repo-archived";
  projects.set(
    cwd,
    createPersistedProjectRecord({
      projectId: cwd,
      rootPath: cwd,
      kind: "non_git",
      displayName: "repo",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-10T00:00:00.000Z",
      archivedAt: "2026-03-10T00:00:00.000Z",
    }),
  );
  workspaces.set(
    workspaceId,
    createPersistedWorkspaceRecord({
      workspaceId,
      projectId: cwd,
      cwd,
      kind: "directory",
      displayName: "repo",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-10T00:00:00.000Z",
      archivedAt: "2026-03-10T00:00:00.000Z",
    }),
  );

  session.emit = (message) => {
    if (isSessionOutboundMessage(message)) emitted.push(message);
  };
  session.projectRegistry.get = async (projectId: string) => projects.get(projectId) ?? null;
  session.projectRegistry.upsert = async (
    record: ReturnType<typeof createPersistedProjectRecord>,
  ) => {
    projects.set(record.projectId, record);
  };
  session.workspaceRegistry.get = async (lookupWorkspaceId: string) =>
    workspaces.get(lookupWorkspaceId) ?? null;
  session.workspaceRegistry.upsert = async (
    record: ReturnType<typeof createPersistedWorkspaceRecord>,
  ) => {
    workspaces.set(record.workspaceId, record);
  };
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());

  await session.handleMessage({
    type: "open_project_request",
    cwd,
    requestId: "req-open-unarchive",
  });

  expect(workspaces.get(workspaceId)?.archivedAt).not.toBeNull();
  expect(projects.get(cwd)?.archivedAt).not.toBeNull();
  const response = findByType(emitted, "open_project_response");
  expect(response?.payload.error).toBeNull();
  expect(response?.payload.workspace?.id).not.toBe(workspaceId);
  expect(response?.payload.workspace?.projectId).toMatch(/^prj_[0-9a-f]{16}$/);
});

test("open_project_request does not repurpose an orphaned archived workspace", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests();
  const projects = new Map<string, ReturnType<typeof createPersistedProjectRecord>>();
  const workspaces = new Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>();

  const cwd = REPO_CWD;
  const workspaceId = "ws-repo-project-removed";
  workspaces.set(
    workspaceId,
    createPersistedWorkspaceRecord({
      workspaceId,
      projectId: cwd,
      cwd,
      kind: "directory",
      displayName: "repo",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-10T00:00:00.000Z",
      archivedAt: "2026-03-10T00:00:00.000Z",
    }),
  );

  session.emit = (message) => {
    if (isSessionOutboundMessage(message)) emitted.push(message);
  };
  session.projectRegistry.get = async (projectId: string) => projects.get(projectId) ?? null;
  session.projectRegistry.upsert = async (
    record: ReturnType<typeof createPersistedProjectRecord>,
  ) => {
    projects.set(record.projectId, record);
  };
  session.workspaceRegistry.get = async (lookupWorkspaceId: string) =>
    workspaces.get(lookupWorkspaceId) ?? null;
  session.workspaceRegistry.upsert = async (
    record: ReturnType<typeof createPersistedWorkspaceRecord>,
  ) => {
    workspaces.set(record.workspaceId, record);
  };
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());

  await session.handleMessage({
    type: "open_project_request",
    cwd,
    requestId: "req-open-removed-project",
  });

  expect(projects.get(cwd)).toBeUndefined();
  expect(workspaces.get(workspaceId)?.archivedAt).not.toBeNull();
  const response = findByType(emitted, "open_project_response");
  expect(response?.payload.error).toBeNull();
  expect(response?.payload.workspace?.id).not.toBe(workspaceId);
  expect(response?.payload.workspace?.projectId).toMatch(/^prj_[0-9a-f]{16}$/);
});

test("workspace recovery stays accepted when git observer warming fails", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const workspaceGitService = createNoopWorkspaceGitService({
    registerWorkspace: () => {
      throw new Error("git watcher unavailable");
    },
  });
  const session = createSessionForWorkspaceTests({
    appVersion: "0.1.105",
    workspaceGitService,
    onMessage: (message) => {
      if (isSessionOutboundMessage(message)) emitted.push(message);
    },
  });
  const archivedAt = "2026-03-10T00:00:00.000Z";
  let project = createPersistedProjectRecord({
    projectId: REPO_CWD,
    rootPath: REPO_CWD,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: archivedAt,
    archivedAt,
  });
  let workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-recovery-warm-failure",
    projectId: project.projectId,
    cwd: REPO_CWD,
    kind: "directory",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: archivedAt,
    archivedAt,
  });

  session.filesystem.isDirectory = async () => true;
  session.projectRegistry.get = async (projectId: string) =>
    projectId === project.projectId ? project : null;
  session.projectRegistry.list = async () => [project];
  session.projectRegistry.upsert = async (record: PersistedProjectRecord) => {
    project = record;
  };
  session.workspaceRegistry.get = async (workspaceId: string) =>
    workspaceId === workspace.workspaceId ? workspace : null;
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    workspace,
  ];
  session.workspaceRegistry.upsert = async (record: PersistedWorkspaceRecord) => {
    workspace = record;
  };
  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "sub-recovery-warm-failure",
    filter: undefined,
    subscribe: { subscriptionId: "sub-recovery-warm-failure" },
  });
  session.listAgentPayloads = async () => [];

  await session.handleMessage({
    type: "workspace.recovery.restore.request",
    requestId: "req-recovery-warm-failure",
    workspaceId: workspace.workspaceId,
  });

  expect(workspace.archivedAt).toBeNull();
  expect(findByType(emitted, "workspace.recovery.restore.response")?.payload).toEqual({
    requestId: "req-recovery-warm-failure",
    workspaceId: workspace.workspaceId,
    accepted: true,
    error: null,
  });
  expect(findByType(emitted, "workspace_update")?.payload).toMatchObject({
    kind: "upsert",
    workspace: { id: workspace.workspaceId },
  });
});

test("refresh_agent_request leaves workspace archival independent when its directory exists", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => {
      if (isSessionOutboundMessage(message)) emitted.push(message);
    },
  });
  const projects = new Map<string, ReturnType<typeof createPersistedProjectRecord>>();
  const workspaces = new Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>();

  const cwd = path.resolve("/tmp/paseo-unit2-existing-dir");
  session.filesystem.isDirectory = async () => true;
  const workspaceId = "ws-repo-archived";
  const agentId = "agent-archived";
  projects.set(
    cwd,
    createPersistedProjectRecord({
      projectId: cwd,
      rootPath: cwd,
      kind: "non_git",
      displayName: "repo",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-10T00:00:00.000Z",
      archivedAt: "2026-03-10T00:00:00.000Z",
    }),
  );
  workspaces.set(
    workspaceId,
    createPersistedWorkspaceRecord({
      workspaceId,
      projectId: cwd,
      cwd,
      kind: "directory",
      displayName: "repo",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-10T00:00:00.000Z",
      archivedAt: "2026-03-10T00:00:00.000Z",
    }),
  );

  const storedAgent: StoredAgentRecord = {
    ...makeStoredAgent({ id: agentId, cwd, updatedAt: "2026-03-10T00:00:00.000Z" }),
    workspaceId,
    archivedAt: "2026-03-10T00:00:00.000Z",
  };

  session.projectRegistry.get = async (projectId: string) => projects.get(projectId) ?? null;
  session.projectRegistry.upsert = async (
    record: ReturnType<typeof createPersistedProjectRecord>,
  ) => {
    projects.set(record.projectId, record);
  };
  session.workspaceRegistry.get = async (lookupWorkspaceId: string) =>
    workspaces.get(lookupWorkspaceId) ?? null;
  session.workspaceRegistry.upsert = async (
    record: ReturnType<typeof createPersistedWorkspaceRecord>,
  ) => {
    workspaces.set(record.workspaceId, record);
  };
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());

  session.agentStorage.get = async (id: string) => (id === agentId ? storedAgent : null);
  session.agentStorage.upsert = async () => {};

  const managed = makeManagedAgent({
    id: agentId,
    cwd,
    workspaceId,
    lifecycle: "idle",
    updatedAt: "2026-03-10T00:00:00.000Z",
  });
  session.agentManager.getAgent = () => managed;
  session.interruptAgentIfRunning = async () => undefined;
  session.agentManager.reloadAgentSession = async () => managed;
  session.agentManager.hasStoredHistory = async () => true;
  session.agentManager.reconcileProviderHistory = async () => ({ kind: "unchanged" });
  session.agentManager.describeTimeline = async () => ({ size: 0 });
  session.agentUpdates.forwardLiveAgent = async () => undefined;

  await session.handleMessage({
    type: "refresh_agent_request",
    agentId,
    requestId: "req-refresh-unarchive",
  });

  expect(workspaces.get(workspaceId)?.archivedAt).toBe("2026-03-10T00:00:00.000Z");
  expect(projects.get(cwd)?.archivedAt).toBe("2026-03-10T00:00:00.000Z");
  expect(findByType(emitted, "rpc_error")).toBeUndefined();
});

test("refresh_agent_request leaves workspace archival independent when its directory is missing", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => {
      if (isSessionOutboundMessage(message)) emitted.push(message);
    },
  });
  const projects = new Map<string, ReturnType<typeof createPersistedProjectRecord>>();
  const workspaces = new Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>();

  const cwd = path.resolve("/tmp/paseo-missing-workspace-dir");
  session.filesystem.isDirectory = async () => false;
  const workspaceId = "ws-missing-dir";
  const agentId = "agent-missing-dir";
  projects.set(
    cwd,
    createPersistedProjectRecord({
      projectId: cwd,
      rootPath: cwd,
      kind: "non_git",
      displayName: "missing",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-10T00:00:00.000Z",
      archivedAt: "2026-03-10T00:00:00.000Z",
    }),
  );
  workspaces.set(
    workspaceId,
    createPersistedWorkspaceRecord({
      workspaceId,
      projectId: cwd,
      cwd,
      kind: "directory",
      displayName: "missing",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-10T00:00:00.000Z",
      archivedAt: "2026-03-10T00:00:00.000Z",
    }),
  );

  const storedAgent: StoredAgentRecord = {
    ...makeStoredAgent({ id: agentId, cwd, updatedAt: "2026-03-10T00:00:00.000Z" }),
    workspaceId,
    archivedAt: "2026-03-10T00:00:00.000Z",
  };

  session.projectRegistry.get = async (projectId: string) => projects.get(projectId) ?? null;
  session.projectRegistry.upsert = async (
    record: ReturnType<typeof createPersistedProjectRecord>,
  ) => {
    projects.set(record.projectId, record);
  };
  session.workspaceRegistry.get = async (lookupWorkspaceId: string) =>
    workspaces.get(lookupWorkspaceId) ?? null;
  session.workspaceRegistry.upsert = async (
    record: ReturnType<typeof createPersistedWorkspaceRecord>,
  ) => {
    workspaces.set(record.workspaceId, record);
  };
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());

  session.agentStorage.get = async (id: string) => (id === agentId ? storedAgent : null);
  session.agentStorage.upsert = async () => {};

  const managed = makeManagedAgent({
    id: agentId,
    cwd,
    workspaceId,
    lifecycle: "idle",
    updatedAt: "2026-03-10T00:00:00.000Z",
  });
  session.agentManager.getAgent = () => managed;
  session.interruptAgentIfRunning = async () => undefined;
  session.agentManager.reloadAgentSession = async () => managed;
  session.agentManager.hasStoredHistory = async () => true;
  session.agentManager.reconcileProviderHistory = async () => ({ kind: "unchanged" });
  session.agentManager.describeTimeline = async () => ({ size: 0 });
  session.agentUpdates.forwardLiveAgent = async () => undefined;

  await session.handleMessage({
    type: "refresh_agent_request",
    agentId,
    requestId: "req-refresh-missing-dir",
  });

  expect(workspaces.get(workspaceId)?.archivedAt).toBe("2026-03-10T00:00:00.000Z");
  expect(projects.get(cwd)?.archivedAt).toBe("2026-03-10T00:00:00.000Z");
});

test("refresh_agent_request does not recreate or unarchive a deleted worktree", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests({
    appVersion: "0.1.105",
    onMessage: (message) => {
      if (isSessionOutboundMessage(message)) emitted.push(message);
    },
  });
  const projects = new Map<string, ReturnType<typeof createPersistedProjectRecord>>();
  const workspaces = new Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>();

  const cwd = path.resolve("/tmp/paseo-deleted-worktree-dir");
  session.filesystem.isDirectory = async () => false;
  const workspaceId = "ws-deleted-worktree";
  const agentId = "agent-deleted-worktree";
  projects.set(
    cwd,
    createPersistedProjectRecord({
      projectId: cwd,
      rootPath: cwd,
      kind: "git",
      displayName: "worktree-project",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-10T00:00:00.000Z",
      archivedAt: "2026-03-10T00:00:00.000Z",
    }),
  );
  workspaces.set(
    workspaceId,
    createPersistedWorkspaceRecord({
      workspaceId,
      projectId: cwd,
      cwd,
      kind: "worktree",
      branch: "feature/keep",
      displayName: "feature/keep",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-10T00:00:00.000Z",
      archivedAt: "2026-03-10T00:00:00.000Z",
    }),
  );

  const storedAgent: StoredAgentRecord = {
    ...makeStoredAgent({ id: agentId, cwd, updatedAt: "2026-03-10T00:00:00.000Z" }),
    workspaceId,
    archivedAt: "2026-03-10T00:00:00.000Z",
  };

  session.projectRegistry.get = async (projectId: string) => projects.get(projectId) ?? null;
  session.projectRegistry.upsert = async (
    record: ReturnType<typeof createPersistedProjectRecord>,
  ) => {
    projects.set(record.projectId, record);
  };
  session.workspaceRegistry.get = async (lookupWorkspaceId: string) =>
    workspaces.get(lookupWorkspaceId) ?? null;
  session.workspaceRegistry.upsert = async (
    record: ReturnType<typeof createPersistedWorkspaceRecord>,
  ) => {
    workspaces.set(record.workspaceId, record);
  };
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());

  session.agentStorage.get = async (id: string) => (id === agentId ? storedAgent : null);
  session.agentStorage.upsert = async () => {};

  const managed = makeManagedAgent({
    id: agentId,
    cwd,
    workspaceId,
    lifecycle: "idle",
    updatedAt: "2026-03-10T00:00:00.000Z",
  });
  session.agentManager.getAgent = () => managed;
  session.interruptAgentIfRunning = async () => undefined;
  session.agentManager.reloadAgentSession = async () => managed;
  session.agentManager.hasStoredHistory = async () => true;
  session.agentManager.reconcileProviderHistory = async () => ({ kind: "unchanged" });
  session.agentManager.describeTimeline = async () => ({ size: 0 });
  session.agentUpdates.forwardLiveAgent = async () => undefined;

  await session.handleMessage({
    type: "refresh_agent_request",
    agentId,
    requestId: "req-refresh-recreate-worktree",
  });

  expect(workspaces.get(workspaceId)?.archivedAt).toBe("2026-03-10T00:00:00.000Z");
  expect(workspaces.get(workspaceId)?.workspaceId).toBe(workspaceId);
  expect(findByType(emitted, "rpc_error")).toBeUndefined();
});

test("refresh_agent_request does not inspect an archived worktree branch", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => {
      if (isSessionOutboundMessage(message)) emitted.push(message);
    },
  });
  const projects = new Map<string, ReturnType<typeof createPersistedProjectRecord>>();
  const workspaces = new Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>();

  const cwd = path.resolve("/tmp/paseo-deleted-worktree-fail");
  session.filesystem.isDirectory = async () => false;
  const workspaceId = "ws-deleted-worktree-fail";
  const agentId = "agent-deleted-worktree-fail";
  projects.set(
    cwd,
    createPersistedProjectRecord({
      projectId: cwd,
      rootPath: cwd,
      kind: "git",
      displayName: "worktree-project",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-10T00:00:00.000Z",
      archivedAt: "2026-03-10T00:00:00.000Z",
    }),
  );
  workspaces.set(
    workspaceId,
    createPersistedWorkspaceRecord({
      workspaceId,
      projectId: cwd,
      cwd,
      kind: "worktree",
      branch: "feature/gone",
      displayName: "feature/gone",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-10T00:00:00.000Z",
      archivedAt: "2026-03-10T00:00:00.000Z",
    }),
  );

  const storedAgent: StoredAgentRecord = {
    ...makeStoredAgent({ id: agentId, cwd, updatedAt: "2026-03-10T00:00:00.000Z" }),
    workspaceId,
    archivedAt: "2026-03-10T00:00:00.000Z",
  };

  session.projectRegistry.get = async (projectId: string) => projects.get(projectId) ?? null;
  session.projectRegistry.upsert = async (
    record: ReturnType<typeof createPersistedProjectRecord>,
  ) => {
    projects.set(record.projectId, record);
  };
  session.workspaceRegistry.get = async (lookupWorkspaceId: string) =>
    workspaces.get(lookupWorkspaceId) ?? null;
  session.workspaceRegistry.upsert = async (
    record: ReturnType<typeof createPersistedWorkspaceRecord>,
  ) => {
    workspaces.set(record.workspaceId, record);
  };
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());

  session.agentStorage.get = async (id: string) => (id === agentId ? storedAgent : null);
  session.agentStorage.upsert = async () => {};

  const managed = makeManagedAgent({
    id: agentId,
    cwd,
    workspaceId,
    lifecycle: "idle",
    updatedAt: "2026-03-10T00:00:00.000Z",
  });
  session.agentManager.getAgent = () => managed;
  session.interruptAgentIfRunning = async () => undefined;
  session.agentManager.reloadAgentSession = async () => managed;
  session.agentManager.hasStoredHistory = async () => true;
  session.agentManager.reconcileProviderHistory = async () => ({ kind: "unchanged" });
  session.agentManager.describeTimeline = async () => ({ size: 0 });
  session.agentUpdates.forwardLiveAgent = async () => undefined;

  await session.handleMessage({
    type: "refresh_agent_request",
    agentId,
    requestId: "req-refresh-recreate-fail",
  });

  expect(workspaces.get(workspaceId)?.archivedAt).toBe("2026-03-10T00:00:00.000Z");
  expect(findByType(emitted, "rpc_error")).toBeUndefined();
});

function createRecreateWorktreeRepo(): { tempDir: string; repoDir: string } {
  const tempDir = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-recreate-worktree-")));
  const repoDir = path.join(tempDir, "repo");
  execFileSync("git", ["init", "-b", "main", repoDir], { stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@getpaseo.local"], {
    cwd: repoDir,
    stdio: "pipe",
  });
  execFileSync("git", ["config", "user.name", "Paseo Test"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: repoDir, stdio: "pipe" });
  writeFileSync(path.join(repoDir, "README.md"), "main\n");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir, stdio: "pipe" });
  return { tempDir, repoDir };
}

test("legacy refresh_agent_request restores a real deleted worktree", async () => {
  const { tempDir, repoDir } = createRecreateWorktreeRepo();
  const branch = "feature/keep";
  execFileSync("git", ["branch", branch], { cwd: repoDir, stdio: "pipe" });

  const worktreesRoot = path.join(tempDir, "worktrees");
  const paseoHome = path.join(tempDir, "paseo-home");
  const created = await createWorktree({
    cwd: repoDir,
    worktreeSlug: "keep",
    source: { kind: "checkout-branch", branchName: branch },

    paseoHome,
    worktreesRoot,
  });
  const worktreePath = realpathSync(created.worktreePath);
  // Simulate archive: drop the worktree dir but keep the branch.
  rmSync(worktreePath, { recursive: true, force: true });
  execFileSync("git", ["worktree", "prune"], { cwd: repoDir, stdio: "pipe" });
  expect(existsSync(worktreePath)).toBe(false);

  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests({
    appVersion: "0.1.104",
    paseoHome,
    worktreesRoot,
    onMessage: (message) => {
      if (isSessionOutboundMessage(message)) emitted.push(message);
    },
  });
  // Real directory probe so the missing worktree reads as gone and the repo root as present.
  session.filesystem.isDirectory = async (target: string) =>
    existsSync(target) && statSync(target).isDirectory();

  const projects = new Map<string, ReturnType<typeof createPersistedProjectRecord>>();
  const workspaces = new Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>();
  const workspaceId = "ws-real-recreate";
  const agentId = "agent-real-recreate";
  const projectId = repoDir;
  projects.set(
    projectId,
    createPersistedProjectRecord({
      projectId,
      rootPath: repoDir,
      kind: "git",
      displayName: "worktree-project",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-10T00:00:00.000Z",
      archivedAt: "2026-03-10T00:00:00.000Z",
    }),
  );
  workspaces.set(
    workspaceId,
    createPersistedWorkspaceRecord({
      workspaceId,
      projectId,
      cwd: worktreePath,
      kind: "worktree",
      branch,
      displayName: branch,
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-10T00:00:00.000Z",
      archivedAt: "2026-03-10T00:00:00.000Z",
    }),
  );

  const storedAgent: StoredAgentRecord = {
    ...makeStoredAgent({ id: agentId, cwd: worktreePath, updatedAt: "2026-03-10T00:00:00.000Z" }),
    workspaceId,
    archivedAt: "2026-03-10T00:00:00.000Z",
  };

  session.projectRegistry.get = async (id: string) => projects.get(id) ?? null;
  session.projectRegistry.upsert = async (
    record: ReturnType<typeof createPersistedProjectRecord>,
  ) => {
    projects.set(record.projectId, record);
  };
  session.workspaceRegistry.get = async (id: string) => workspaces.get(id) ?? null;
  session.workspaceRegistry.upsert = async (
    record: ReturnType<typeof createPersistedWorkspaceRecord>,
  ) => {
    workspaces.set(record.workspaceId, record);
  };
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());
  session.agentStorage.get = async (id: string) => (id === agentId ? storedAgent : null);
  session.agentStorage.upsert = async () => {};

  const managed = makeManagedAgent({
    id: agentId,
    cwd: worktreePath,
    workspaceId,
    lifecycle: "idle",
    updatedAt: "2026-03-10T00:00:00.000Z",
  });
  session.agentManager.getAgent = () => managed;
  session.interruptAgentIfRunning = async () => undefined;
  session.agentManager.reloadAgentSession = async () => managed;
  session.agentManager.hasStoredHistory = async () => true;
  session.agentManager.reconcileProviderHistory = async () => ({ kind: "unchanged" });
  session.agentManager.describeTimeline = async () => ({ size: 0 });
  session.agentUpdates.forwardLiveAgent = async () => undefined;

  await session.handleMessage({
    type: "refresh_agent_request",
    agentId,
    requestId: "req-refresh-real-recreate",
  });

  expect(findByType(emitted, "rpc_error")).toBeUndefined();
  expect(existsSync(worktreePath)).toBe(true);
  expect(workspaces.get(workspaceId)?.workspaceId).toBe(workspaceId);
  expect(workspaces.get(workspaceId)?.cwd).toBe(worktreePath);
  expect(workspaces.get(workspaceId)?.archivedAt).toBeNull();

  rmSync(tempDir, { recursive: true, force: true });
});

test.skip("open_project_request collapses a git subdirectory onto the repo root workspace", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests();
  const projects = new Map<string, ReturnType<typeof createPersistedProjectRecord>>();
  const workspaces = new Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>();
  const repoRoot = REPO_CWD;
  const subdir = "/tmp/repo/packages/app";

  session.emit = (message) => {
    if (isSessionOutboundMessage(message)) emitted.push(message);
  };
  session.projectRegistry.get = async (projectId: string) => projects.get(projectId) ?? null;
  session.projectRegistry.upsert = async (
    record: ReturnType<typeof createPersistedProjectRecord>,
  ) => {
    projects.set(record.projectId, record);
  };
  session.workspaceRegistry.get = async (lookupWorkspaceId: string) =>
    workspaces.get(lookupWorkspaceId) ?? null;
  session.workspaceRegistry.upsert = async (
    record: ReturnType<typeof createPersistedWorkspaceRecord>,
  ) => {
    workspaces.set(record.workspaceId, record);
  };
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());
  session.buildProjectPlacement = async (cwd: string) => ({
    projectKey: repoRoot,
    projectName: "repo",
    checkout: {
      cwd,
      isGit: true,
      currentBranch: "main",
      remoteUrl: null,
      worktreeRoot: repoRoot,
      isPaseoOwnedWorktree: false,
      mainRepoRoot: null,
    },
  });

  await session.handleMessage({
    type: "open_project_request",
    cwd: subdir,
    requestId: "req-open-subdir",
  });

  expect(workspaces.get(repoRoot)).toBeTruthy();
  expect(workspaces.has(subdir)).toBe(false);
  const response = findByType(emitted, "open_project_response");
  expect(response?.payload.error).toBeNull();
  expect(response?.payload.workspace?.id).toBe(repoRoot);
});

test("legacy editor RPC requests return daemon unsupported errors", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => emitted.push(message),
  });

  await session.handleMessage({
    type: "list_available_editors_request",
    requestId: "req-editors",
  });
  await session.handleMessage({
    type: "open_in_editor_request",
    requestId: "req-open-editor",
    editorId: "vscode",
    path: REPO_CWD,
  });

  const listResponse = findByType(emitted, "list_available_editors_response");
  const openResponse = findByType(emitted, "open_in_editor_response");
  expect(listResponse?.payload.editors).toEqual([]);
  expect(listResponse?.payload.error).toBe(
    "Editor opening moved to the desktop app and is no longer supported by the daemon",
  );
  expect(openResponse?.payload.error).toBe(
    "Editor opening moved to the desktop app and is no longer supported by the daemon",
  );
});

test("archive_workspace_request hides non-destructive workspace records", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests();
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-repo-archive",
    projectId: "proj-repo-archive",
    cwd: REPO_CWD,
    kind: "directory",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });

  session.emit = (message) => {
    if (isSessionOutboundMessage(message)) emitted.push(message);
  };
  session.workspaceRegistry.get = async () => workspace;
  session.workspaceRegistry.archive = async (_workspaceId: string, archivedAt: string) => {
    workspace.archivedAt = archivedAt;
  };
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    workspace,
  ];
  session.projectRegistry.archive = async () => {};

  await session.handleMessage({
    type: "archive_workspace_request",
    workspaceId: "ws-repo-archive",
    requestId: "req-archive",
  });

  expect(workspace.archivedAt).toBeTruthy();
  const response = emitted.find((message) => message.type === "archive_workspace_response") as
    | { payload: Record<string, unknown> }
    | undefined;
  expect(response?.payload.error).toBeNull();
});

test("archive_workspace_request archives a worktree-kind workspace and removes the directory on last reference", async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), "session-worktree-kind-archive-"));
  const repoDir = path.join(tempDir, "repo");
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@getpaseo.local"], {
    cwd: repoDir,
    stdio: "pipe",
  });
  execFileSync("git", ["config", "user.name", "Paseo Test"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "initial"], {
    cwd: repoDir,
    stdio: "pipe",
  });

  const paseoHome = path.join(tempDir, ".paseo");
  const worktree = await createWorktree({
    cwd: repoDir,
    worktreeSlug: "worktree-kind-archive",
    source: {
      kind: "branch-off",
      baseBranch: "main",
      branchName: "worktree-kind-archive",
    },

    paseoHome,
  });

  const workspaceId = "ws-worktree-kind-archive";
  const projectId = "proj-worktree-kind-archive";
  const workspace = createPersistedWorkspaceRecord({
    workspaceId,
    projectId,
    cwd: worktree.worktreePath,
    kind: "worktree",
    worktreeRoot: worktree.worktreePath,
    mainRepoRoot: repoDir,
    isPaseoOwnedWorktree: true,
    displayName: "worktree-kind-archive",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const project = createPersistedProjectRecord({
    projectId,
    rootPath: repoDir,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });

  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests({
    workspaceGitService: createNoopWorkspaceGitService({
      getSnapshot: async (): Promise<WorkspaceGitRuntimeSnapshot> => ({
        cwd: worktree.worktreePath,
        git: {
          isGit: true,
          repoRoot: repoDir,
          mainRepoRoot: repoDir,
          currentBranch: "worktree-kind-archive",
          remoteUrl: null,
          isPaseoOwnedWorktree: true,
          isDirty: false,
          baseRef: null,
          aheadBehind: null,
          aheadOfOrigin: null,
          behindOfOrigin: null,
          hasRemote: false,
          diffStat: null,
        },
        forge: {
          featuresEnabled: false,
          pullRequest: null,
          error: null,
        },
      }),
    }),
  });
  session.paseoHome = paseoHome;
  session.emit = (message) => {
    if (isSessionOutboundMessage(message)) emitted.push(message);
  };
  session.workspaceRegistry.get = async () => workspace;
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    workspace,
  ];
  session.workspaceRegistry.archive = async (_id: string, archivedAt: string) => {
    workspace.archivedAt = archivedAt;
  };
  session.projectRegistry.list = async () => [project];

  try {
    await session.handleMessage({
      type: "archive_workspace_request",
      workspaceId,
      requestId: "req-worktree-kind-archive",
    });

    expect(workspace.archivedAt).toBeTruthy();
    expect(existsSync(worktree.worktreePath)).toBe(false);
    const response = emitted.find((message) => message.type === "archive_workspace_response") as
      | { payload: Record<string, unknown> }
      | undefined;
    expect(response?.payload.error).toBeNull();
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test.skip("opening a new worktree reconciles older local workspaces into the remote project", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests();
  const projects = new Map<string, ReturnType<typeof createPersistedProjectRecord>>();
  const workspaces = new Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>();

  const tempDir = realpathSync(mkdtempSync(path.join(tmpdir(), "session-workspace-reconcile-")));
  const mainWorkspaceId = path.join(tempDir, "inkwell");
  const worktreeWorkspaceId = path.join(mainWorkspaceId, ".paseo", "worktrees", "feature-a");
  const localProjectId = mainWorkspaceId;
  const remoteProjectId = "remote:github.com/zimakki/inkwell";

  mkdirSync(worktreeWorkspaceId, { recursive: true });

  projects.set(
    localProjectId,
    createPersistedProjectRecord({
      projectId: localProjectId,
      rootPath: mainWorkspaceId,
      kind: "git",
      displayName: "inkwell",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
  );
  workspaces.set(
    mainWorkspaceId,
    createPersistedWorkspaceRecord({
      workspaceId: mainWorkspaceId,
      projectId: localProjectId,
      cwd: mainWorkspaceId,
      kind: "local_checkout",
      displayName: "main",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
  );

  session.emit = (message) => {
    if (isSessionOutboundMessage(message)) emitted.push(message);
  };
  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "sub-reconcile",
    filter: undefined,
    subscribe: { subscriptionId: "sub-reconcile" },
  });
  session.listAgentPayloads = async () => [];
  session.projectRegistry.get = async (projectId: string) => projects.get(projectId) ?? null;
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.projectRegistry.upsert = async (
    record: ReturnType<typeof createPersistedProjectRecord>,
  ) => {
    projects.set(record.projectId, record);
  };
  session.projectRegistry.archive = async (projectId: string, archivedAt: string) => {
    const existing = projects.get(projectId);
    if (!existing) return;
    projects.set(projectId, { ...existing, archivedAt, updatedAt: archivedAt });
  };
  session.workspaceRegistry.get = async (lookupWorkspaceId: string) =>
    workspaces.get(lookupWorkspaceId) ?? null;
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());
  session.workspaceRegistry.upsert = async (
    record: ReturnType<typeof createPersistedWorkspaceRecord>,
  ) => {
    workspaces.set(record.workspaceId, record);
  };
  session.buildProjectPlacement = async (cwd: string) => ({
    projectKey: remoteProjectId,
    projectName: "zimakki/inkwell",
    checkout: {
      cwd,
      isGit: true,
      currentBranch: cwd === mainWorkspaceId ? "main" : "feature-a",
      remoteUrl: "https://github.com/zimakki/inkwell.git",
      worktreeRoot: cwd,
      isPaseoOwnedWorktree: cwd !== mainWorkspaceId,
      mainRepoRoot: cwd === mainWorkspaceId ? null : mainWorkspaceId,
    },
  });

  try {
    await session.handleMessage({
      type: "open_project_request",
      cwd: worktreeWorkspaceId,
      requestId: "req-open-worktree",
    });

    const mainWorkspaceProjectId = workspaces.get(mainWorkspaceId)?.projectId;
    expect([localProjectId, remoteProjectId]).toContain(mainWorkspaceProjectId);
    expect(workspaces.get(worktreeWorkspaceId)?.projectId).toBe(remoteProjectId);
    expect(Boolean(projects.get(localProjectId)?.archivedAt)).toBe(
      mainWorkspaceProjectId === remoteProjectId,
    );

    const workspaceUpdates = filterByType(emitted, "workspace_update");
    expect(workspaceUpdates).toHaveLength(1);
    const firstUpdate = workspaceUpdates[0];
    expect(firstUpdate?.payload.kind === "upsert" ? firstUpdate.payload.workspace.id : null).toBe(
      worktreeWorkspaceId,
    );
    expect(
      firstUpdate?.payload.kind === "upsert" ? firstUpdate.payload.workspace.projectId : null,
    ).toBe(remoteProjectId);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test.skip("fetch_workspaces_request reconciles remote URL changes for existing workspaces", async () => {
  const session = createSessionForWorkspaceTests();
  const projects = new Map<string, ReturnType<typeof createPersistedProjectRecord>>();
  const workspaces = new Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>();

  const tempDir = realpathSync(mkdtempSync(path.join(tmpdir(), "session-workspace-fetch-")));
  const mainWorkspaceId = path.join(tempDir, "inkwell");
  const worktreeWorkspaceId = path.join(mainWorkspaceId, ".paseo", "worktrees", "feature-a");
  const oldProjectId = "remote:github.com/old-owner/inkwell";
  const newProjectId = "remote:github.com/new-owner/inkwell";

  mkdirSync(worktreeWorkspaceId, { recursive: true });

  projects.set(
    oldProjectId,
    createPersistedProjectRecord({
      projectId: oldProjectId,
      rootPath: mainWorkspaceId,
      kind: "git",
      displayName: "old-owner/inkwell",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
  );

  for (const [workspaceId, displayName] of [
    [mainWorkspaceId, "main"],
    [worktreeWorkspaceId, "feature-a"],
  ] as const) {
    workspaces.set(
      workspaceId,
      createPersistedWorkspaceRecord({
        workspaceId,
        projectId: oldProjectId,
        cwd: workspaceId,
        kind: workspaceId === mainWorkspaceId ? "local_checkout" : "worktree",
        displayName,
        createdAt: "2026-03-01T12:00:00.000Z",
        updatedAt: "2026-03-01T12:00:00.000Z",
      }),
    );
  }

  session.listAgentPayloads = async () => [];
  session.projectRegistry.get = async (projectId: string) => projects.get(projectId) ?? null;
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.projectRegistry.upsert = async (
    record: ReturnType<typeof createPersistedProjectRecord>,
  ) => {
    projects.set(record.projectId, record);
  };
  session.projectRegistry.archive = async (projectId: string, archivedAt: string) => {
    const existing = projects.get(projectId);
    if (!existing) return;
    projects.set(projectId, { ...existing, archivedAt, updatedAt: archivedAt });
  };
  session.workspaceRegistry.get = async (lookupWorkspaceId: string) =>
    workspaces.get(lookupWorkspaceId) ?? null;
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());
  session.workspaceRegistry.upsert = async (
    record: ReturnType<typeof createPersistedWorkspaceRecord>,
  ) => {
    workspaces.set(record.workspaceId, record);
  };
  session.buildProjectPlacement = async (cwd: string) => ({
    projectKey: newProjectId,
    projectName: "new-owner/inkwell",
    checkout: {
      cwd,
      isGit: true,
      currentBranch: cwd === mainWorkspaceId ? "main" : "feature-a",
      remoteUrl: "https://github.com/new-owner/inkwell.git",
      worktreeRoot: cwd,
      isPaseoOwnedWorktree: cwd !== mainWorkspaceId,
      mainRepoRoot: cwd === mainWorkspaceId ? null : mainWorkspaceId,
    },
  });

  try {
    await session.reconcileWorkspaceRecord(mainWorkspaceId);
    await session.reconcileWorkspaceRecord(worktreeWorkspaceId);

    const result = await session.listFetchWorkspacesEntries({
      type: "fetch_workspaces_request",
      requestId: "req-fetch-reconcile",
    });

    expect(result.entries.map((entry) => entry["projectId"])).toEqual([newProjectId, newProjectId]);
    expect(workspaces.get(mainWorkspaceId)?.projectId).toBe(newProjectId);
    expect(workspaces.get(worktreeWorkspaceId)?.projectId).toBe(newProjectId);
    expect(projects.get(oldProjectId)?.archivedAt).toBeTruthy();
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test.skip("reconcile archives stale subdirectory workspace records when collapsing to the repo root", async () => {
  const session = createSessionForWorkspaceTests();
  const projects = new Map<string, ReturnType<typeof createPersistedProjectRecord>>();
  const workspaces = new Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>();

  const tempDir = realpathSync(mkdtempSync(path.join(tmpdir(), "session-workspace-collapse-")));
  const repoRoot = path.join(tempDir, "repo");
  const subdirWorkspaceId = path.join(repoRoot, "packages", "app");
  const projectId = "remote:github.com/acme/repo";

  mkdirSync(subdirWorkspaceId, { recursive: true });

  projects.set(
    projectId,
    createPersistedProjectRecord({
      projectId,
      rootPath: repoRoot,
      kind: "git",
      displayName: "acme/repo",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
  );
  workspaces.set(
    repoRoot,
    createPersistedWorkspaceRecord({
      workspaceId: repoRoot,
      projectId,
      cwd: repoRoot,
      kind: "local_checkout",
      displayName: "main",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
  );
  workspaces.set(
    subdirWorkspaceId,
    createPersistedWorkspaceRecord({
      workspaceId: subdirWorkspaceId,
      projectId,
      cwd: subdirWorkspaceId,
      kind: "directory",
      displayName: "app",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
  );

  session.projectRegistry.get = async (nextProjectId: string) =>
    projects.get(nextProjectId) ?? null;
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.projectRegistry.upsert = async (
    record: ReturnType<typeof createPersistedProjectRecord>,
  ) => {
    projects.set(record.projectId, record);
  };
  session.workspaceRegistry.get = async (lookupWorkspaceId: string) =>
    workspaces.get(lookupWorkspaceId) ?? null;
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());
  session.workspaceRegistry.upsert = async (
    record: ReturnType<typeof createPersistedWorkspaceRecord>,
  ) => {
    workspaces.set(record.workspaceId, record);
  };
  session.workspaceRegistry.archive = async (workspaceId: string, archivedAt: string) => {
    const existing = workspaces.get(workspaceId);
    if (!existing) return;
    workspaces.set(workspaceId, { ...existing, archivedAt, updatedAt: archivedAt });
  };
  session.buildProjectPlacement = async (cwd: string) => ({
    projectKey: projectId,
    projectName: "acme/repo",
    checkout: {
      cwd,
      isGit: true,
      currentBranch: "main",
      remoteUrl: "https://github.com/acme/repo.git",
      worktreeRoot: repoRoot,
      isPaseoOwnedWorktree: false,
      mainRepoRoot: null,
    },
  });

  try {
    const result = await session.reconcileWorkspaceRecord(subdirWorkspaceId);

    expect(result.changed).toBe(true);
    expect(result.workspace?.["workspaceId"]).toBe(repoRoot);
    expect(result.removedWorkspaceId).toBe(subdirWorkspaceId);
    expect(workspaces.get(repoRoot)?.archivedAt).toBeNull();
    expect(workspaces.get(subdirWorkspaceId)?.archivedAt).toBeTruthy();
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("listWorkspaceDescriptorsSnapshot keeps git workspaces on the baseline descriptor path", async () => {
  const session = createSessionForWorkspaceTests();
  const project = createPersistedProjectRecord({
    projectId: "proj-baseline",
    rootPath: REPO_CWD,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-baseline",
    projectId: project.projectId,
    cwd: REPO_CWD,
    kind: "local_checkout",
    displayName: "main",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });

  session.listAgentPayloads = async () => [];
  session.projectRegistry.list = async () => [project];
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    workspace,
  ];

  const baselineDescriptor = {
    id: workspace.workspaceId,
    projectId: project.projectId,
    projectDisplayName: project.displayName,
    projectRootPath: project.rootPath,
    projectKind: project.kind,
    workspaceKind: workspace.kind,
    name: "main",
    archivingAt: null,
    status: "done",
    statusEnteredAt: workspace.createdAt,
    activityAt: null,
    diffStat: null,
  } as const;
  const gitDescriptor = {
    ...baselineDescriptor,
    diffStat: { additions: 3, deletions: 1 },
  } as const;

  const describeWorkspaceRecord = vi.fn(async () => baselineDescriptor);
  const describeWorkspaceRecordWithGitData = vi.fn(async () => gitDescriptor);
  session.describeWorkspaceRecord = describeWorkspaceRecord;
  session.describeWorkspaceRecordWithGitData = describeWorkspaceRecordWithGitData;

  const descriptors = Array.from(
    (
      await session.buildWorkspaceDescriptorMap({
        includeGitData: false,
      })
    ).values(),
  );

  expect(describeWorkspaceRecord).toHaveBeenCalledWith(workspace, project);
  expect(describeWorkspaceRecordWithGitData).not.toHaveBeenCalled();
  expect(descriptors).toEqual([
    {
      ...baselineDescriptor,
      createdAt: workspace.createdAt,
      lastUserMessageAt: null,
      waitingOn: 0,
      heartbeatCount: 0,
    },
  ]);
});

test("lists Git runtime for a checkout explicitly owned by a non-Git project", async () => {
  const session = createSessionForWorkspaceTests();
  const project = createPersistedProjectRecord({
    projectId: "proj-explicit-directory",
    rootPath: "/tmp/explicit-directory",
    kind: "non_git",
    displayName: "directory project",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-explicit-checkout",
    projectId: project.projectId,
    cwd: REPO_CWD,
    kind: "local_checkout",
    displayName: "main",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  session.listAgentPayloads = async () => [];
  session.projectRegistry.list = async () => [project];
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    workspace,
  ];
  session.workspaceRuntimeStore.get = () => createWorkspaceRuntimeSnapshot(REPO_CWD);

  const descriptors = Array.from(
    (await session.buildWorkspaceDescriptorMap({ includeGitData: true })).values(),
  ) as Array<{ gitRuntime?: { currentBranch: string | null }; githubRuntime?: unknown }>;

  expect(descriptors[0]).toMatchObject({
    gitRuntime: { currentBranch: "main" },
    githubRuntime: expect.any(Object),
  });
});

test("lists where the workspace's forge is on the web so every client builds the same links", async () => {
  const session = createSessionForWorkspaceTests();
  const project = createPersistedProjectRecord({
    projectId: "proj-forge-web",
    rootPath: REPO_CWD,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-forge-web",
    projectId: project.projectId,
    cwd: REPO_CWD,
    kind: "local_checkout",
    displayName: "main",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  session.listAgentPayloads = async () => [];
  session.projectRegistry.list = async () => [project];
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    workspace,
  ];
  session.workspaceRuntimeStore.get = () => ({
    ...createWorkspaceRuntimeSnapshot(REPO_CWD),
    forgeWeb: { host: "github.com", referenceRepository: "main-owner/repo" },
  });

  const [descriptor] = (
    await session.buildWorkspaceDescriptorMap({ includeGitData: true })
  ).values();

  expect(descriptor?.forgeWeb).toEqual({
    host: "github.com",
    referenceRepository: "main-owner/repo",
  });
});

test("buildWorkspaceDescriptorMap computes statusEnteredAt from runtime agent fields", async () => {
  const setupSession = () => {
    const session = createSessionForWorkspaceTests();
    const project = createPersistedProjectRecord({
      projectId: "proj-status-entered",
      rootPath: REPO_CWD,
      kind: "git",
      displayName: "repo",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    });
    const workspace = createPersistedWorkspaceRecord({
      workspaceId: "ws-status-entered",
      projectId: project.projectId,
      cwd: "/tmp/repo",
      kind: "worktree",
      displayName: "feature",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    });
    session.projectRegistry.list = async () => [project];
    session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
      workspace,
    ];
    return { session, workspace };
  };

  const buildDescriptor = (session: TestSession, workspaceId: string) =>
    session.buildWorkspaceDescriptorMap({ includeGitData: false }).then((map) => {
      const descriptor = map.get(workspaceId);
      expect(descriptor).toBeDefined();
      return descriptor!;
    });

  // 1. Empty workspace — no agents contribute. The workspace entered its
  // initial "done" bucket when it was created.
  {
    const { session, workspace } = setupSession();
    session.listAgentPayloads = async () => [];
    const descriptor = await buildDescriptor(session, workspace.workspaceId);
    expect(descriptor.status).toBe("done");
    expect(descriptor.statusEnteredAt).toBe(workspace.createdAt);
  }

  // Agents own the workspace by id; cwd is incidental.
  const owned = (input: Parameters<typeof makeAgent>[0]) =>
    makeAgent({ ...input, workspaceId: "ws-status-entered" });

  // 2. Single idle agent (derives to "done") — statusEnteredAt uses the
  // agent's updatedAt as a best-effort timestamp.
  {
    const { session, workspace } = setupSession();
    const updatedAt = "2026-05-12T09:30:00.000Z";
    session.listAgentPayloads = async () => [
      owned({
        id: "agent-done",
        cwd: workspace.cwd,
        status: "idle",
        updatedAt,
      }),
    ];
    const descriptor = await buildDescriptor(session, workspace.workspaceId);
    expect(descriptor.status).toBe("done");
    expect(descriptor.statusEnteredAt).toBe(updatedAt);
  }

  // 3. A root agent that is still initializing does not make the workspace
  // look like it is actively working.
  {
    const { session, workspace } = setupSession();
    const updatedAt = "2026-05-12T09:45:00.000Z";
    session.listAgentPayloads = async () => [
      owned({
        id: "agent-initializing",
        cwd: workspace.cwd,
        status: "initializing",
        updatedAt,
      }),
    ];
    const descriptor = await buildDescriptor(session, workspace.workspaceId);
    expect(descriptor.status).toBe("done");
    expect(descriptor.statusEnteredAt).toBe(updatedAt);
  }

  // 4. Highest-priority across all buckets: a "needs_input" agent beats
  // a "running" agent beats a "done" agent. statusEnteredAt is the winning
  // bucket's newest agent timestamp.
  {
    const { session, workspace } = setupSession();
    const doneUpdatedAt = "2026-05-12T09:30:00.000Z";
    const runningUpdatedAt = "2026-05-12T10:00:00.000Z";
    const needsInputUpdatedAt = "2026-05-12T10:15:00.000Z";
    session.listAgentPayloads = async () => [
      owned({
        id: "agent-done",
        cwd: workspace.cwd,
        status: "idle",
        updatedAt: doneUpdatedAt,
      }),
      owned({
        id: "agent-running",
        cwd: workspace.cwd,
        status: "running",
        updatedAt: runningUpdatedAt,
      }),
      owned({
        id: "agent-needs-input",
        cwd: workspace.cwd,
        status: "idle",
        updatedAt: needsInputUpdatedAt,
        pendingPermissions: 1,
      }),
    ];
    const descriptor = await buildDescriptor(session, workspace.workspaceId);
    expect(descriptor.status).toBe("needs_input");
    expect(descriptor.statusEnteredAt).toBe(needsInputUpdatedAt);
  }

  // 5. Same-bucket: keep the previous bucket entry time even when newer
  // agents contribute to the same winning bucket.
  {
    const { session, workspace } = setupSession();
    const earlyUpdatedAt = "2026-05-12T08:00:00.000Z";
    const lateUpdatedAt = "2026-05-12T08:30:00.000Z";
    session.listAgentPayloads = async () => [
      owned({
        id: "agent-done-early",
        cwd: workspace.cwd,
        status: "idle",
        updatedAt: earlyUpdatedAt,
      }),
    ];
    const first = await buildDescriptor(session, workspace.workspaceId);
    expect(first.status).toBe("done");
    expect(first.statusEnteredAt).toBe(earlyUpdatedAt);

    // Second call: same winning bucket, newer agent updatedAt must not move
    // the workspace bucket entry time forward.
    session.listAgentPayloads = async () => [
      owned({
        id: "agent-done-early",
        cwd: workspace.cwd,
        status: "idle",
        updatedAt: earlyUpdatedAt,
      }),
      owned({
        id: "agent-done-late",
        cwd: workspace.cwd,
        status: "idle",
        updatedAt: lateUpdatedAt,
      }),
    ];
    const second = await buildDescriptor(session, workspace.workspaceId);
    expect(second.status).toBe("done");
    expect(second.statusEnteredAt).toBe(earlyUpdatedAt);
  }

  // 5. Priority unmasking: a higher-priority bucket clears, revealing a
  // lower-priority one. The unmask time must be "now".
  {
    const { session, workspace } = setupSession();
    const unmaskTime = "2026-05-12T12:00:00.000Z";
    vi.setSystemTime(new Date(unmaskTime));
    const doneUpdatedAt = "2026-05-12T08:00:00.000Z";
    const needsInputUpdatedAt = "2026-05-12T07:00:00.000Z";
    session.listAgentPayloads = async () => [
      owned({
        id: "agent-done",
        cwd: workspace.cwd,
        status: "idle",
        updatedAt: doneUpdatedAt,
      }),
      owned({
        id: "agent-needs-input",
        cwd: workspace.cwd,
        status: "idle",
        updatedAt: needsInputUpdatedAt,
        pendingPermissions: 1,
      }),
    ];
    const first = await buildDescriptor(session, workspace.workspaceId);
    expect(first.status).toBe("needs_input");

    // Drop the needs_input agent. The unmask time is "now", not doneUpdatedAt.
    session.listAgentPayloads = async () => [
      owned({
        id: "agent-done",
        cwd: workspace.cwd,
        status: "idle",
        updatedAt: doneUpdatedAt,
      }),
    ];
    const second = await buildDescriptor(session, workspace.workspaceId);
    expect(second.status).toBe("done");
    expect(second.statusEnteredAt).toBe(unmaskTime);
    vi.useRealTimers();
  }

  // 6. Attention agent uses attentionTimestamp as the entered-at signal.
  {
    const { session, workspace } = setupSession();
    const attentionTs = "2026-05-12T11:00:00.000Z";
    const updatedAt = "2026-05-12T10:00:00.000Z";
    session.listAgentPayloads = async () => [
      owned({
        id: "agent-attention",
        cwd: workspace.cwd,
        status: "idle",
        updatedAt,
        requiresAttention: true,
        attentionReason: "finished",
        attentionTimestamp: attentionTs,
      }),
    ];
    const descriptor = await buildDescriptor(session, workspace.workspaceId);
    expect(descriptor.status).toBe("attention");
    // attentionTimestamp takes priority over updatedAt
    expect(descriptor.statusEnteredAt).toBe(attentionTs);
  }
});

test("same-cwd workspace descriptors compute agent status per workspaceId", async () => {
  const session = createSessionForWorkspaceTests();
  const project = createPersistedProjectRecord({
    projectId: "proj-same-cwd-status",
    rootPath: REPO_CWD,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspaceA = createPersistedWorkspaceRecord({
    workspaceId: "ws-same-cwd-a",
    projectId: project.projectId,
    cwd: REPO_CWD,
    kind: "local_checkout",
    displayName: "main",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspaceB = createPersistedWorkspaceRecord({
    workspaceId: "ws-same-cwd-b",
    projectId: project.projectId,
    cwd: REPO_CWD,
    kind: "local_checkout",
    displayName: "second view",
    createdAt: "2026-03-01T12:00:01.000Z",
    updatedAt: "2026-03-01T12:00:01.000Z",
  });
  session.projectRegistry.list = async () => [project];
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    workspaceA,
    workspaceB,
  ];

  // A running agent owned by A leaves the sibling B done — status is per id.
  session.listAgentPayloads = async () => [
    makeAgent({
      id: "agent-running-a",
      cwd: REPO_CWD,
      workspaceId: workspaceA.workspaceId,
      status: "running",
      updatedAt: "2026-05-12T10:00:00.000Z",
    }),
  ];
  const runningDescriptors = await session.buildWorkspaceDescriptorMap({ includeGitData: false });
  expect(runningDescriptors.get(workspaceA.workspaceId)?.status).toBe("running");
  expect(runningDescriptors.get(workspaceB.workspaceId)?.status).toBe("done");

  // An attention agent owned by B leaves the sibling A done.
  session.listAgentPayloads = async () => [
    makeAgent({
      id: "agent-attention-b",
      cwd: REPO_CWD,
      workspaceId: workspaceB.workspaceId,
      status: "idle",
      updatedAt: "2026-05-12T11:00:00.000Z",
      requiresAttention: true,
      attentionReason: "finished",
      attentionTimestamp: "2026-05-12T11:00:00.000Z",
    }),
  ];
  const attentionDescriptors = await session.buildWorkspaceDescriptorMap({ includeGitData: false });
  expect(attentionDescriptors.get(workspaceA.workspaceId)?.status).toBe("done");
  expect(attentionDescriptors.get(workspaceB.workspaceId)?.status).toBe("attention");
});

test("buildWorkspaceDescriptorMap keeps a done workspace recent after its agents are archived", async () => {
  const session = createSessionForWorkspaceTests();
  const project = createPersistedProjectRecord({
    projectId: "proj-archive-status-entered",
    rootPath: REPO_CWD,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-archive-status-entered",
    projectId: project.projectId,
    cwd: "/tmp/repo/archive-status-entered",
    kind: "worktree",
    displayName: "feature",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const doneEnteredAt = "2026-05-12T09:30:00.000Z";
  const archivedAt = "2026-05-12T09:45:00.000Z";

  session.projectRegistry.list = async () => [project];
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    workspace,
  ];
  session.listAgentPayloads = async () => [
    makeAgent({
      id: "agent-done",
      cwd: workspace.cwd,
      workspaceId: workspace.workspaceId,
      status: "idle",
      updatedAt: doneEnteredAt,
    }),
  ];

  const first = await session.buildWorkspaceDescriptorMap({ includeGitData: false });
  expect(first.get(workspace.workspaceId)?.status).toBe("done");
  expect(first.get(workspace.workspaceId)?.statusEnteredAt).toBe(doneEnteredAt);

  session.listAgentPayloads = async () => [
    {
      ...makeAgent({
        id: "agent-done",
        cwd: workspace.cwd,
        workspaceId: workspace.workspaceId,
        status: "idle",
        updatedAt: doneEnteredAt,
      }),
      archivedAt,
    },
  ];

  const second = await session.buildWorkspaceDescriptorMap({ includeGitData: false });
  expect(second.get(workspace.workspaceId)).toMatchObject({
    status: "done",
    statusEnteredAt: doneEnteredAt,
  });

  const { session: restarted, store } = databaseAgentSession(["codex"]);
  restarted.projectRegistry.list = async () => [project];
  restarted.workspaceRegistry.listActive = async () => [workspace];
  await store({
    id: "agent-done",
    provider: "codex",
    cwd: workspace.cwd,
    workspaceId: workspace.workspaceId,
    createdAt: workspace.createdAt,
    updatedAt: archivedAt,
    archivedAt,
    labels: {},
  });
  const restored = await restarted.buildWorkspaceDescriptorMap({ includeGitData: false });
  expect(restored.get(workspace.workspaceId)).toMatchObject({
    status: "done",
    statusEnteredAt: archivedAt,
  });
});

test("buildWorkspaceDescriptorMap stamps workspace archiving state", async () => {
  const session = createSessionForWorkspaceTests();
  const archivingAt = "2026-04-30T20:45:00.000Z";
  const project = createPersistedProjectRecord({
    projectId: "proj-archiving-map",
    rootPath: REPO_CWD,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-archiving-map",
    projectId: project.projectId,
    cwd: "/tmp/repo/worktree",
    kind: "worktree",
    displayName: "feature",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });

  session.listAgentPayloads = async () => [];
  session.projectRegistry.list = async () => [project];
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    workspace,
  ];

  const readArchivingAt = async () =>
    (
      await session.buildWorkspaceDescriptorMap({
        includeGitData: false,
      })
    ).get(workspace.workspaceId)?.archivingAt;

  await expect(readArchivingAt()).resolves.toBeNull();

  session.markWorkspaceArchiving([workspace.workspaceId], archivingAt);
  await expect(readArchivingAt()).resolves.toBe(archivingAt);

  session.clearWorkspaceArchiving([workspace.workspaceId]);
  await expect(readArchivingAt()).resolves.toBeNull();
});

test("workspace update emits include archiving state and dedupes unchanged emits", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests({ onMessage: (message) => emitted.push(message) });
  const archivingAt = "2026-04-30T20:45:00.000Z";
  const project = createPersistedProjectRecord({
    projectId: "proj-archiving-emit",
    rootPath: REPO_CWD,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-archiving-emit",
    projectId: project.projectId,
    cwd: "/tmp/repo/worktree",
    kind: "worktree",
    displayName: "feature",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });

  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "sub-archiving",
    filter: undefined,
    subscribe: { subscriptionId: "sub-archiving" },
  });
  session.listAgentPayloads = async () => [];
  session.projectRegistry.list = async () => [project];
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    workspace,
  ];

  emitted.length = 0;
  session.markWorkspaceArchiving([workspace.workspaceId], archivingAt);

  await session.workspaceUpdates.emitForWorkspaceIds([workspace.workspaceId]);
  await session.workspaceUpdates.emitForWorkspaceIds([workspace.workspaceId]);

  expect(emitted).toEqual([
    {
      type: "workspace_update",
      payload: {
        kind: "upsert",
        workspace: expect.objectContaining({
          id: workspace.workspaceId,
          archivingAt,
        }),
      },
    },
  ]);
});

test("a workspace update goes out when what an agent waits on changes, not when it is reported unchanged", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests({ onMessage: (message) => emitted.push(message) });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-waiting-count",
    projectId: "proj-waiting-count",
    cwd: REPO_CWD,
    kind: "local_checkout",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    workspace,
  ];
  session.updateClientCapabilities({ [CLIENT_CAPS.workspaceWaitingStatus]: true });
  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "sub-waiting-count",
    filter: undefined,
    subscribe: { subscriptionId: "sub-waiting-count" },
  });
  const report = async (waitingOn: number) => {
    session.listAgentPayloads = async () => [
      makeAgent({
        id: "lead",
        cwd: REPO_CWD,
        workspaceId: workspace.workspaceId,
        status: "idle",
        updatedAt: "2026-03-01T12:00:00.000Z",
        waitingOn,
      }),
    ];
    emitted.length = 0;
    await session.workspaceUpdates.emitForWorkspaceIds([workspace.workspaceId]);
    return filterByType(emitted, "workspace_update").flatMap((message) =>
      message.payload.kind === "upsert"
        ? [[message.payload.workspace.status, message.payload.workspace.waitingOn]]
        : [],
    );
  };

  expect(await report(3)).toEqual([["waiting", 3]]);
  expect(await report(3)).toEqual([]);
  expect(await report(2)).toEqual([["waiting", 2]]);
  expect(await report(0)).toEqual([["done", 0]]);
});

test("a heartbeat change updates only its own workspace and leaves it done", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests({ onMessage: (message) => emitted.push(message) });
  const workspaces = ["ws-heartbeat", "ws-unrelated"].map((workspaceId) =>
    createPersistedWorkspaceRecord({
      workspaceId,
      projectId: `proj-${workspaceId}`,
      cwd: `${REPO_CWD}-${workspaceId}`,
      kind: "local_checkout",
      displayName: workspaceId,
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
  );
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => workspaces;
  session.updateClientCapabilities({ [CLIENT_CAPS.workspaceWaitingStatus]: true });
  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "sub-heartbeats",
    filter: undefined,
    subscribe: { subscriptionId: "sub-heartbeats" },
  });
  const report = async (heartbeatCount: number) => {
    session.listAgentPayloads = async () =>
      workspaces.map((workspace) =>
        makeAgent({
          id: `lead-${workspace.workspaceId}`,
          cwd: workspace.cwd,
          workspaceId: workspace.workspaceId,
          status: "idle",
          updatedAt: "2026-03-01T12:00:00.000Z",
          waitingOn: 0,
          ...(workspace.workspaceId === "ws-heartbeat" && heartbeatCount > 0
            ? { backgroundWork: { count: heartbeatCount, runningCount: 0, heartbeatCount } }
            : {}),
        }),
      );
    emitted.length = 0;
    await session.workspaceUpdates.emitForWorkspaceIds(
      workspaces.map((workspace) => workspace.workspaceId),
    );
    return filterByType(emitted, "workspace_update").flatMap((message) =>
      message.payload.kind === "upsert"
        ? [
            [
              message.payload.workspace.id,
              message.payload.workspace.status,
              message.payload.workspace.waitingOn,
              message.payload.workspace.heartbeatCount,
            ],
          ]
        : [],
    );
  };

  await report(0);
  expect(await report(2)).toEqual([["ws-heartbeat", "done", 0, 2]]);
  expect(await report(2)).toEqual([]);
  expect(await report(1)).toEqual([["ws-heartbeat", "done", 0, 1]]);
  expect(await report(0)).toEqual([["ws-heartbeat", "done", 0, 0]]);
});

test("a live workspace update shows a waiting workspace as running to an app that predates waiting", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests({ onMessage: (message) => emitted.push(message) });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-waiting-live-old-app",
    projectId: "proj-waiting-live-old-app",
    cwd: REPO_CWD,
    kind: "local_checkout",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    workspace,
  ];
  // No workspaceWaitingStatus capability: an app from before the waiting state.
  session.updateClientCapabilities({});
  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "sub-waiting-live-old-app",
    filter: undefined,
    subscribe: { subscriptionId: "sub-waiting-live-old-app" },
  });
  session.listAgentPayloads = async () => [
    makeAgent({
      id: "lead",
      cwd: REPO_CWD,
      workspaceId: workspace.workspaceId,
      status: "idle",
      updatedAt: "2026-03-01T12:00:00.000Z",
      waitingOn: 2,
    }),
  ];
  emitted.length = 0;
  await session.workspaceUpdates.emitForWorkspaceIds([workspace.workspaceId]);

  const statuses = filterByType(emitted, "workspace_update").flatMap((message) =>
    message.payload.kind === "upsert" ? [message.payload.workspace.status] : [],
  );
  expect(statuses).toEqual(["running"]);
});

test("fetching one waiting workspace shows it as running to an app that predates waiting", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests({ onMessage: (message) => emitted.push(message) });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-waiting-fetch-old-app",
    projectId: "proj-waiting-fetch-old-app",
    cwd: REPO_CWD,
    kind: "local_checkout",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    workspace,
  ];
  session.listAgentPayloads = async () => [
    makeAgent({
      id: "lead",
      cwd: REPO_CWD,
      workspaceId: workspace.workspaceId,
      status: "idle",
      updatedAt: "2026-03-01T12:00:00.000Z",
      waitingOn: 2,
    }),
  ];
  // No workspaceWaitingStatus capability: an app from before the waiting state.
  session.updateClientCapabilities({});
  await session.handleMessage({
    type: "fetch_workspace_request",
    requestId: "fetch-waiting-old-app",
    workspaceId: workspace.workspaceId,
  });

  const statuses = filterByType(emitted, "fetch_workspace_response").map(
    (message) => message.payload.workspace?.status,
  );
  expect(statuses).toEqual(["running"]);
});

test("external workspace updates emit one deduplicated batch", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests();
  const project = createPersistedProjectRecord({
    projectId: "proj-observer-batch",
    rootPath: "/tmp/observer-batch",
    kind: "non_git",
    displayName: "observer-batch",
    createdAt: "2026-07-15T00:00:00.000Z",
    updatedAt: "2026-07-15T00:00:00.000Z",
  });
  const main = createPersistedWorkspaceRecord({
    workspaceId: "ws-observer-main",
    projectId: project.projectId,
    cwd: "/tmp/observer-batch/main",
    kind: "directory",
    displayName: "main",
    createdAt: "2026-07-15T00:00:00.000Z",
    updatedAt: "2026-07-15T00:00:00.000Z",
  });
  const feature = createPersistedWorkspaceRecord({
    workspaceId: "ws-observer-feature",
    projectId: project.projectId,
    cwd: "/tmp/observer-batch/feature",
    kind: "directory",
    displayName: "feature",
    createdAt: "2026-07-15T00:00:00.000Z",
    updatedAt: "2026-07-15T00:00:00.000Z",
  });
  const snapshotReads = { projects: 0, workspaces: 0, projectIds: [] as string[] };
  session.projectRegistry.list = async () => {
    snapshotReads.projects += 1;
    return [project];
  };
  session.projectRegistry.get = async (id) => {
    snapshotReads.projectIds.push(id);
    return id === project.projectId ? project : null;
  };
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => {
    snapshotReads.workspaces += 1;
    return [main, feature];
  };
  session.listAgentPayloads = async () => [];
  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "sub-observer-batch",
    filter: undefined,
    subscribe: { subscriptionId: "sub-observer-batch" },
  });
  main.displayName = "Updated main";
  feature.displayName = "Updated feature";
  snapshotReads.projects = 0;
  snapshotReads.workspaces = 0;
  snapshotReads.projectIds.length = 0;
  session.onMessage = (message) => {
    if (isSessionOutboundMessage(message)) emitted.push(message);
  };

  await session.emitWorkspaceUpdatesForExternalWorkspaceIds([
    main.workspaceId,
    feature.workspaceId,
    main.workspaceId,
  ]);

  expect(filterByType(emitted, "workspace_update")).toEqual([
    {
      type: "workspace_update",
      payload: {
        kind: "upsert",
        workspace: expect.objectContaining({
          id: main.workspaceId,
          projectId: project.projectId,
          workspaceDirectory: main.cwd,
          name: main.displayName,
        }),
      },
    },
    {
      type: "workspace_update",
      payload: {
        kind: "upsert",
        workspace: expect.objectContaining({
          id: feature.workspaceId,
          projectId: project.projectId,
          workspaceDirectory: feature.cwd,
          name: feature.displayName,
        }),
      },
    },
  ]);
  // Scoped projection reads each of the two requested workspace IDs once.
  expect(snapshotReads).toEqual({ projects: 0, workspaces: 2, projectIds: [project.projectId] });
});

test("fetch_workspaces_response reads runtime fields from passive workspace git service snapshots", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const runtimeSnapshot = createWorkspaceRuntimeSnapshot(REPO_CWD, {
    git: {
      currentBranch: "runtime-branch",
      isDirty: true,
      aheadBehind: { ahead: 3, behind: 1 },
      aheadOfOrigin: 3,
      behindOfOrigin: 1,
    },
    forge: {
      pullRequest: {
        url: "https://github.com/acme/repo/pull/456",
        title: "Ship runtime payloads",
        state: "open",
        baseRefName: "main",
        headRefName: "runtime-branch",
        isMerged: false,
      },
    },
  });
  const getRuntimeSnapshotForFetch = vi.fn(() => runtimeSnapshot);
  const workspaceGitService = createNoopWorkspaceGitService();
  const workspaceRuntimeStore = createWorkspaceRuntimeStore();
  workspaceRuntimeStore.get = getRuntimeSnapshotForFetch;
  workspaceGitService.registerWorkspace = vi.fn(() => ({
    unsubscribe: () => {},
  }));

  const session = asTestSession(
    createSessionForWorkspaceTests({
      workspaceGitService,
      workspaceRuntimeStore,
    }),
  );
  const project = createPersistedProjectRecord({
    projectId: "proj-runtime-fetch",
    rootPath: REPO_CWD,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-runtime-fetch",
    projectId: project.projectId,
    cwd: REPO_CWD,
    kind: "local_checkout",
    displayName: "main",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });

  session.emit = (message) => {
    if (isSessionOutboundMessage(message)) emitted.push(message);
  };
  session.listAgentPayloads = async () => [];
  session.projectRegistry.list = async () => [project];
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    workspace,
  ];
  session.buildProjectPlacement = async (cwd: string) => ({
    projectKey: cwd,
    projectName: "repo",
    checkout: {
      cwd,
      isGit: true,
      currentBranch: runtimeSnapshot.git.currentBranch,
      remoteUrl: runtimeSnapshot.git.remoteUrl,
      worktreeRoot: cwd,
      isPaseoOwnedWorktree: false,
      mainRepoRoot: null,
    },
  });

  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "req-fetch-workspaces-runtime",
  });

  const response = emitted.find((message) => message.type === "fetch_workspaces_response") as
    | { type: "fetch_workspaces_response"; payload: Record<string, unknown> }
    | undefined;

  expect(getRuntimeSnapshotForFetch).toHaveBeenCalledWith(REPO_CWD);
  expect(response?.payload.entries).toEqual([
    expect.objectContaining({
      id: "ws-runtime-fetch",
      gitRuntime: {
        currentBranch: "runtime-branch",
        remoteUrl: "https://github.com/acme/repo.git",
        isPaseoOwnedWorktree: false,
        isDirty: true,
        aheadBehind: { ahead: 3, behind: 1 },
        aheadOfOrigin: 3,
        behindOfOrigin: 1,
      },
      githubRuntime: {
        featuresEnabled: true,
        pullRequest: {
          url: "https://github.com/acme/repo/pull/456",
          title: "Ship runtime payloads",
          state: "open",
          baseRefName: "main",
          headRefName: "runtime-branch",
          isMerged: false,
        },
        error: null,
      },
    }),
  ]);
});

test("fetch_workspaces_response emits before cold registration-triggered git work starts", async () => {
  const events: string[] = [];
  const emitted: SessionOutboundMessage[] = [];
  const workspaceGitService = createNoopWorkspaceGitService();
  const getSnapshot = vi.fn(async (cwd: string) => {
    events.push(`git:${cwd}`);
    return createWorkspaceRuntimeSnapshot(cwd);
  });
  workspaceGitService.getSnapshot = getSnapshot;
  workspaceGitService.registerWorkspace = vi.fn((params: { cwd: string }) => {
    queueMicrotask(() => {
      void getSnapshot(params.cwd);
    });
    return {
      unsubscribe: () => {},
    };
  });
  const session = asTestSession(
    createSessionForWorkspaceTests({
      workspaceGitService,
      onMessage: (message) => {
        if (message.type === "fetch_workspaces_response") events.push("response");
        emitted.push(message);
      },
    }),
  );
  const project = createPersistedProjectRecord({
    projectId: "proj-fetch-boundary",
    rootPath: REPO_CWD,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-fetch-boundary",
    projectId: project.projectId,
    cwd: REPO_CWD,
    kind: "local_checkout",
    displayName: "main",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });

  session.listAgentPayloads = async () => [];
  session.projectRegistry.list = async () => [project];
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    workspace,
  ];

  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "req-fetch-workspaces-boundary",
    subscribe: {},
  });

  expect(emitted.find((message) => message.type === "fetch_workspaces_response")).toBeDefined();
  expect(events[0]).toBe("response");
});

test("workspace_update includes updated runtime fields", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const runtimeSnapshot = createWorkspaceRuntimeSnapshot(REPO_CWD, {
    git: {
      currentBranch: "feature/runtime-payloads",
      isDirty: true,
    },
    forge: {
      pullRequest: {
        url: "https://github.com/acme/repo/pull/789",
        title: "Updated runtime payloads",
        state: "merged",
        baseRefName: "main",
        headRefName: "feature/runtime-payloads",
        isMerged: true,
      },
    },
  });
  const getRuntimeSnapshotForUpdate = vi.fn(() => runtimeSnapshot);
  const workspaceGitService = createNoopWorkspaceGitService();
  const workspaceRuntimeStore = createWorkspaceRuntimeStore();
  workspaceRuntimeStore.get = getRuntimeSnapshotForUpdate;

  const session = asTestSession(
    createSessionForWorkspaceTests({
      workspaceGitService,
      workspaceRuntimeStore,
      onMessage: (message) => emitted.push(message),
    }),
  );
  const project = createPersistedProjectRecord({
    projectId: "proj-runtime-update",
    rootPath: REPO_CWD,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-runtime-update",
    projectId: project.projectId,
    cwd: REPO_CWD,
    kind: "local_checkout",
    displayName: "main",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });

  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "sub-runtime",
    filter: undefined,
    subscribe: { subscriptionId: "sub-runtime" },
  });
  session.listAgentPayloads = async () => [];
  session.projectRegistry.list = async () => [project];
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    workspace,
  ];
  session.buildProjectPlacement = async (cwd: string) => ({
    projectKey: cwd,
    projectName: "repo",
    checkout: {
      cwd,
      isGit: true,
      currentBranch: runtimeSnapshot.git.currentBranch,
      remoteUrl: runtimeSnapshot.git.remoteUrl,
      worktreeRoot: cwd,
      isPaseoOwnedWorktree: false,
      mainRepoRoot: null,
    },
  });

  await session.workspaceUpdates.emitForCwd(REPO_CWD);

  expect(getRuntimeSnapshotForUpdate).toHaveBeenCalledWith(REPO_CWD);
  expect(emitted).toContainEqual({
    type: "workspace_update",
    payload: {
      kind: "upsert",
      workspace: expect.objectContaining({
        id: "ws-runtime-update",
        gitRuntime: expect.objectContaining({
          currentBranch: "feature/runtime-payloads",
          isDirty: true,
        }),
        githubRuntime: expect.objectContaining({
          featuresEnabled: true,
          pullRequest: expect.objectContaining({
            title: "Updated runtime payloads",
            isMerged: true,
          }),
        }),
      }),
    },
  });
});

test("subscribed fetch_workspaces includes git enrichment in the initial snapshot", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests();
  const gitProject = createPersistedProjectRecord({
    projectId: "proj-git-subscribe",
    rootPath: REPO_CWD,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const directoryProject = createPersistedProjectRecord({
    projectId: "proj-docs-subscribe",
    rootPath: "/tmp/docs",
    kind: "non_git",
    displayName: "docs",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const gitWorkspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-git-subscribe",
    projectId: gitProject.projectId,
    cwd: REPO_CWD,
    kind: "local_checkout",
    displayName: "main",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const directoryWorkspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-docs-subscribe",
    projectId: directoryProject.projectId,
    cwd: "/tmp/docs",
    kind: "directory",
    displayName: "docs",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const baselineGitDescriptor = {
    id: gitWorkspace.workspaceId,
    projectId: gitProject.projectId,
    projectDisplayName: gitProject.displayName,
    projectRootPath: gitProject.rootPath,
    workspaceDirectory: gitWorkspace.cwd,
    projectKind: gitProject.kind,
    workspaceKind: gitWorkspace.kind,
    name: "main",
    status: "done",
    activityAt: null,
    diffStat: null,
  } as const;
  const enrichedGitDescriptor = {
    ...baselineGitDescriptor,
    diffStat: { additions: 3, deletions: 1 },
  } as const;
  const directoryDescriptor = {
    id: directoryWorkspace.workspaceId,
    projectId: directoryProject.projectId,
    projectDisplayName: directoryProject.displayName,
    projectRootPath: directoryProject.rootPath,
    workspaceDirectory: directoryWorkspace.cwd,
    projectKind: directoryProject.kind,
    workspaceKind: directoryWorkspace.kind,
    name: "docs",
    status: "done",
    activityAt: null,
    diffStat: null,
  } as const;

  session.emit = (message) => {
    if (isSessionOutboundMessage(message)) emitted.push(message);
  };
  session.listAgentPayloads = async () => [];
  session.projectRegistry.list = async () => [gitProject, directoryProject];
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    gitWorkspace,
    directoryWorkspace,
  ];
  const describeWorkspaceRecordSubscribed = vi.fn(
    async (workspace: typeof gitWorkspace, project: unknown) => {
      if (workspace.workspaceId === gitWorkspace.workspaceId) {
        expect(project).toEqual(gitProject);
        return baselineGitDescriptor;
      }
      expect(project).toEqual(directoryProject);
      return directoryDescriptor;
    },
  );
  const describeWorkspaceRecordWithGitDataSubscribed = vi.fn(async () => enrichedGitDescriptor);
  session.describeWorkspaceRecord = describeWorkspaceRecordSubscribed;
  session.describeWorkspaceRecordWithGitData = describeWorkspaceRecordWithGitDataSubscribed;

  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "req-fetch-workspaces",
    subscribe: {},
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  const response = findByType(emitted, "fetch_workspaces_response");
  expect(response?.payload.entries.map((entry) => [entry.id, entry.diffStat])).toEqual([
    [directoryDescriptor.id, directoryDescriptor.diffStat],
    [enrichedGitDescriptor.id, enrichedGitDescriptor.diffStat],
  ]);

  const workspaceUpdates = filterByType(emitted, "workspace_update");
  expect(workspaceUpdates).toEqual([]);
  expect(describeWorkspaceRecordWithGitDataSubscribed).toHaveBeenCalledWith(
    gitWorkspace,
    gitProject,
  );
});

test("workspace mutation handling does not let a delayed upsert recreate an archived observer", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-03-01T12:00:00.000Z"));
  let mutationListener: ((mutation: WorkspaceMutation) => void | Promise<void>) | null = null;
  const registerCalls: string[] = [];
  const unsubscribeCalls: string[] = [];
  const project = createPersistedProjectRecord({
    projectId: "proj-race",
    rootPath: REPO_CWD,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-race",
    projectId: project.projectId,
    cwd: REPO_CWD,
    kind: "local_checkout",
    displayName: "main",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  let listedWorkspaces: PersistedWorkspaceRecord[] = [workspace];
  const workspaceRegistry: SessionOptions["workspaceRegistry"] = {
    initialize: async () => {},
    hasPersistedState: async () => true,
    listActive: async function () {
      return (await this.listAll()).filter((record) => !record.archivedAt);
    },
    ...workspaceReadsFromListAll,
    listAll: async () => listedWorkspaces,
    get: async (workspaceId: string) =>
      listedWorkspaces.find((record) => record.workspaceId === workspaceId) ?? null,
    update: async () => null,
    upsert: async () => {},
    archive: async () => {},
    remove: async () => {},
    subscribeToMutations: (listener) => {
      mutationListener = listener;
      return () => {
        mutationListener = null;
      };
    },
  };
  const session = createSessionForWorkspaceTests({
    projectRegistry: {
      initialize: async () => {},
      existsOnDisk: async () => true,
      list: async () => [project],
      get: async (projectId: string) => (projectId === project.projectId ? project : null),
      getOrCreateActiveByRoot: async () => project,
      upsert: async () => {},
      archive: async () => {},
      remove: async () => {},
    },
    workspaceRegistry,
    workspaceGitService: createNoopWorkspaceGitService({
      registerWorkspace: ({ cwd }) => {
        registerCalls.push(path.resolve(cwd));
        return {
          unsubscribe: () => {
            unsubscribeCalls.push(path.resolve(cwd));
          },
        };
      },
    }),
  });
  try {
    session.workspaceObservation.touchWorkspace(workspace.workspaceId);
    await session.handleMessage({
      type: "fetch_workspaces_request",
      requestId: "req-fetch-workspaces-subscribe",
      subscribe: {},
    });
    expect(registerCalls).toEqual([REPO_CWD]);

    const getWorkspace = workspaceRegistry.get.bind(workspaceRegistry);
    let resumeDescribe!: () => void;
    const describeStarted = new Promise<void>((resolveStarted) => {
      workspaceRegistry.get = async (workspaceId) => {
        workspaceRegistry.get = getWorkspace;
        resolveStarted();
        await new Promise<void>((resolveResume) => {
          resumeDescribe = resolveResume;
        });
        return listedWorkspaces.find((record) => record.workspaceId === workspaceId) ?? null;
      };
    });

    const upsertMutation = mutationListener?.({
      kind: "upsert",
      workspaceId: workspace.workspaceId,
      workspace,
    });
    expect(upsertMutation).toBeDefined();
    const upsertPromise = Promise.resolve(upsertMutation);
    await describeStarted;

    const archivedWorkspace = { ...workspace, archivedAt: "2026-03-01T12:00:01.000Z" };
    listedWorkspaces = [archivedWorkspace];
    const archivePromise = Promise.resolve(
      mutationListener?.({
        kind: "archive",
        workspaceId: workspace.workspaceId,
        workspace: archivedWorkspace,
      }),
    );

    await Promise.resolve();
    expect(unsubscribeCalls).toEqual([]);

    resumeDescribe();
    await upsertPromise;
    await archivePromise;

    expect(registerCalls).toEqual([REPO_CWD]);
    expect(unsubscribeCalls).toEqual([REPO_CWD]);
  } finally {
    await session.cleanup();
    vi.useRealTimers();
  }
});

test("workspace mutations outside a filtered subscription neither watch nor emit", async () => {
  const emitted: SessionOutboundMessage[] = [];
  let mutationListener: ((mutation: WorkspaceMutation) => void | Promise<void>) | null = null;
  const registerCalls: string[] = [];
  const project = createPersistedProjectRecord({
    projectId: "proj-filtered-mutation",
    rootPath: REPO_CWD,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-filtered-mutation",
    projectId: project.projectId,
    cwd: REPO_CWD,
    kind: "local_checkout",
    displayName: "main",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const descriptor = {
    id: workspace.workspaceId,
    projectId: project.projectId,
    projectDisplayName: project.displayName,
    projectRootPath: project.rootPath,
    workspaceDirectory: workspace.cwd,
    projectKind: project.kind,
    workspaceKind: workspace.kind,
    name: workspace.displayName,
    status: "done",
    activityAt: null,
    diffStat: null,
  } as WorkspaceDescriptorPayload;
  const workspaceRegistry: SessionOptions["workspaceRegistry"] = {
    initialize: async () => {},
    hasPersistedState: async () => true,
    listActive: async function () {
      return (await this.listAll()).filter((record) => !record.archivedAt);
    },
    ...workspaceReadsFromListAll,
    listAll: async () => [workspace],
    get: async (workspaceId: string) => (workspaceId === workspace.workspaceId ? workspace : null),
    update: async () => null,
    upsert: async () => {},
    archive: async () => {},
    remove: async () => {},
    subscribeToMutations: (listener) => {
      mutationListener = listener;
      return () => {
        mutationListener = null;
      };
    },
  };
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => emitted.push(message),
    projectRegistry: {
      initialize: async () => {},
      existsOnDisk: async () => true,
      list: async () => [project],
      get: async (projectId: string) => (projectId === project.projectId ? project : null),
      getOrCreateActiveByRoot: async () => project,
      upsert: async () => {},
      archive: async () => {},
      remove: async () => {},
    },
    workspaceRegistry,
    workspaceGitService: createNoopWorkspaceGitService({
      registerWorkspace: ({ cwd }) => {
        registerCalls.push(path.resolve(cwd));
        return { unsubscribe: () => {} };
      },
    }),
  });
  session.listFetchWorkspacesEntries = async () => ({
    entries: [],
    emptyProjects: [],
    pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
  });
  session.buildWorkspaceDescriptorMap = async () => new Map([[descriptor.id, descriptor]]);

  const source = {};
  session.updateClientCapabilities({ [CLIENT_CAPS.ownedSubscriptions]: true }, source);
  await session.handleMessage(
    {
      type: "fetch_workspaces_request",
      requestId: "req-filtered-mutation",
      filter: { projectId: "some-other-project" },
      subscribe: {},
    },
    source,
  );
  emitted.length = 0;

  await mutationListener?.({
    kind: "upsert",
    workspaceId: workspace.workspaceId,
    workspace,
  });
  session.buildWorkspaceDescriptorMap = async () => new Map();
  await mutationListener?.({
    kind: "archive",
    workspaceId: workspace.workspaceId,
    workspace: { ...workspace, archivedAt: "2026-03-02T12:00:00.000Z" },
  });

  expect(registerCalls).toEqual([]);
  expect(filterByType(emitted, "workspace_update")).toEqual([]);
});

test("project removal mutation broadcasts the final delta to another subscribed session", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const project = createPersistedProjectRecord({
    projectId: "proj-global-remove",
    rootPath: REPO_CWD,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-global-remove",
    projectId: project.projectId,
    cwd: REPO_CWD,
    kind: "local_checkout",
    displayName: "main",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-02T12:00:00.000Z",
    archivedAt: "2026-03-02T12:00:00.000Z",
  });
  let projectMutationListener:
    | Parameters<NonNullable<SessionOptions["projectRegistry"]["subscribeToMutations"]>>[0]
    | null = null;
  const projectRegistry: SessionOptions["projectRegistry"] = {
    initialize: async () => {},
    existsOnDisk: async () => true,
    list: async () => [],
    get: async () => null,
    getOrCreateActiveByRoot: async () => project,
    upsert: async () => {},
    archive: async () => {},
    remove: async (projectId) => {
      await projectMutationListener?.({ kind: "remove", projectId, project: null });
    },
    subscribeToMutations: (listener) => {
      projectMutationListener = listener;
      return () => {
        projectMutationListener = null;
      };
    },
  };
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => emitted.push(message),
    projectRegistry,
    workspaceRegistry: {
      initialize: async () => {},
      hasPersistedState: async () => true,
      listActive: async function () {
        return (await this.listAll()).filter((record) => !record.archivedAt);
      },
      ...workspaceReadsFromListAll,
      listAll: async () => [workspace],
      get: async (workspaceId) => (workspaceId === workspace.workspaceId ? workspace : null),
      update: async () => null,
      upsert: async () => {},
      archive: async () => {},
      remove: async () => {},
    },
  });
  workspace.archivedAt = null;
  projectRegistry.list = async () => [project];
  projectRegistry.get = async () => project;
  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "sub-global-remove",
    subscribe: { subscriptionId: "sub-global-remove" },
  });
  workspace.archivedAt = "2026-03-02T12:00:00.000Z";
  await session.workspaceUpdates.emitForWorkspaceIds([workspace.workspaceId]);
  emitted.length = 0;
  projectRegistry.list = async () => [];
  projectRegistry.get = async () => null;

  await projectRegistry.remove(project.projectId);

  expect(filterByType(emitted, "workspace_update")).toEqual([
    {
      type: "workspace_update",
      payload: {
        kind: "remove",
        id: workspace.workspaceId,
        removedProjectId: project.projectId,
      },
    },
  ]);
});

test("workspace mutation handling drops queued observer sync after session cleanup", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-03-01T12:00:00.000Z"));
  let mutationListener: ((mutation: WorkspaceMutation) => void | Promise<void>) | null = null;
  const registerCalls: string[] = [];
  const unsubscribeCalls: string[] = [];
  const project = createPersistedProjectRecord({
    projectId: "proj-cleanup-race",
    rootPath: REPO_CWD,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const firstWorkspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-cleanup-first",
    projectId: project.projectId,
    cwd: REPO_CWD,
    kind: "local_checkout",
    displayName: "main",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const queuedWorkspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-cleanup-queued",
    projectId: project.projectId,
    cwd: "/tmp/repo/queued",
    kind: "local_checkout",
    displayName: "queued",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspaces = new Map([
    [firstWorkspace.workspaceId, firstWorkspace],
    [queuedWorkspace.workspaceId, queuedWorkspace],
  ]);
  let listedWorkspaces: PersistedWorkspaceRecord[] = [firstWorkspace];
  const workspaceRegistry: SessionOptions["workspaceRegistry"] = {
    initialize: async () => {},
    hasPersistedState: async () => true,
    listActive: async function () {
      return (await this.listAll()).filter((record) => !record.archivedAt);
    },
    ...workspaceReadsFromListAll,
    listAll: async () => listedWorkspaces,
    get: async (workspaceId: string) => workspaces.get(workspaceId) ?? null,
    update: async () => null,
    upsert: async () => {},
    archive: async () => {},
    remove: async () => {},
    subscribeToMutations: (listener) => {
      mutationListener = listener;
      return () => {
        mutationListener = null;
      };
    },
  };
  const session = createSessionForWorkspaceTests({
    projectRegistry: {
      initialize: async () => {},
      existsOnDisk: async () => true,
      list: async () => [project],
      get: async (projectId: string) => (projectId === project.projectId ? project : null),
      getOrCreateActiveByRoot: async () => project,
      upsert: async () => {},
      archive: async () => {},
      remove: async () => {},
    },
    workspaceRegistry,
    workspaceGitService: createNoopWorkspaceGitService({
      registerWorkspace: ({ cwd }) => {
        registerCalls.push(path.resolve(cwd));
        return {
          unsubscribe: () => {
            unsubscribeCalls.push(path.resolve(cwd));
          },
        };
      },
    }),
  });

  try {
    session.workspaceObservation.touchWorkspace(firstWorkspace.workspaceId);
    await session.handleMessage({
      type: "fetch_workspaces_request",
      requestId: "req-fetch-workspaces-cleanup-subscribe",
      subscribe: {},
    });
    expect(registerCalls).toEqual([REPO_CWD]);
    listedWorkspaces = Array.from(workspaces.values());

    let resumeFirstEmit!: () => void;
    const firstEmitStarted = new Promise<void>((resolveStarted) => {
      session.workspaceUpdates.emitForWorkspaceIds = async () => {
        resolveStarted();
        await new Promise<void>((resolveResume) => {
          resumeFirstEmit = resolveResume;
        });
      };
    });

    const firstMutationPromise = Promise.resolve(
      mutationListener?.({
        kind: "upsert",
        workspaceId: firstWorkspace.workspaceId,
        workspace: firstWorkspace,
      }),
    );
    expect(firstMutationPromise).toBeDefined();
    await firstEmitStarted;

    const queuedMutationPromise = Promise.resolve(
      mutationListener?.({
        kind: "upsert",
        workspaceId: queuedWorkspace.workspaceId,
        workspace: queuedWorkspace,
      }),
    );

    await session.cleanup();
    resumeFirstEmit();
    await firstMutationPromise;
    await queuedMutationPromise;

    expect(registerCalls).toEqual([REPO_CWD]);
    expect(unsubscribeCalls).toEqual([REPO_CWD]);
  } finally {
    await session.cleanup();
    vi.useRealTimers();
  }
});

test("a workspace leaving a filtered subscription after bootstrap emits a removal", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = asTestSession(
    createSessionForWorkspaceTests({ onMessage: (message) => emitted.push(message) }),
  );
  const descriptor = {
    id: "ws-buffered",
    projectId: "proj-buffered",
    projectDisplayName: "repo",
    projectRootPath: REPO_CWD,
    workspaceDirectory: REPO_CWD,
    projectKind: "git" as const,
    workspaceKind: "local_checkout" as const,
    name: "alpha work",
    status: "done" as const,
    activityAt: null,
    diffStat: null,
  };
  let currentDescriptor: typeof descriptor | null = descriptor;
  let finishListing: (result: ListFetchResult) => void = () => {};
  const listing = new Promise<ListFetchResult>((resolve) => {
    finishListing = resolve;
  });
  session.listFetchWorkspacesEntries = async () => listing;
  session.buildWorkspaceDescriptorMap = async () =>
    new Map(currentDescriptor ? [[currentDescriptor.id, currentDescriptor]] : []);
  const bootstrap = session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "req-buffered-filter",
    filter: { query: "alpha" },
    subscribe: { subscriptionId: "sub-buffered-filter" },
  });
  await session.workspaceUpdates.emitForWorkspaceIds([descriptor.id]);
  finishListing({
    entries: [],
    emptyProjects: [],
    pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
  });
  await bootstrap;

  expect(filterByType(emitted, "workspace_update")).toEqual([
    { type: "workspace_update", payload: { kind: "upsert", workspace: descriptor } },
  ]);

  emitted.length = 0;
  currentDescriptor = { ...descriptor, name: "other work" };
  await session.workspaceUpdates.emitForWorkspaceIds([descriptor.id]);

  expect(filterByType(emitted, "workspace_update")).toEqual([
    {
      type: "workspace_update",
      payload: { kind: "remove", id: descriptor.id },
    },
  ]);
});

test("queued workspace updates are dropped when a new workspace subscription replaces the old one", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = asTestSession(
    createSessionForWorkspaceTests({ onMessage: (message) => emitted.push(message) }),
  );
  const descriptor = {
    id: "ws-replaced-subscription",
    projectId: "proj-replaced-subscription",
    projectDisplayName: "repo",
    projectRootPath: REPO_CWD,
    workspaceDirectory: REPO_CWD,
    projectKind: "git" as const,
    workspaceKind: "local_checkout" as const,
    name: "alpha work",
    status: "done" as const,
    activityAt: null,
    diffStat: null,
  };
  let currentDescriptor = descriptor;
  let listCallCount = 0;
  session.listFetchWorkspacesEntries = async () => {
    listCallCount += 1;
    return {
      entries: listCallCount === 1 ? [descriptor] : [],
      emptyProjects: [],
      pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
    };
  };

  const firstBuildStarted = deferred<void>();
  const releaseFirstBuild = deferred<void>();
  let buildCount = 0;
  session.buildWorkspaceDescriptorMap = async () => {
    buildCount += 1;
    if (buildCount === 1) {
      firstBuildStarted.resolve();
      await releaseFirstBuild.promise;
    }
    return new Map([[currentDescriptor.id, currentDescriptor]]);
  };

  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "req-old-workspaces",
    filter: { query: "alpha" },
    subscribe: { subscriptionId: "sub-old-workspaces" },
  });

  emitted.length = 0;
  const queuedUpdate = session.workspaceUpdates.emitForWorkspaceIds([descriptor.id]);
  await firstBuildStarted.promise;

  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "req-new-workspaces",
    filter: { query: "other" },
    subscribe: { subscriptionId: "sub-new-workspaces" },
  });

  emitted.length = 0;
  releaseFirstBuild.resolve();
  await queuedUpdate;
  await waitForImmediate();

  expect(filterByType(emitted, "workspace_update")).toEqual([]);

  currentDescriptor = { ...descriptor, name: "other work" };
  await session.workspaceUpdates.emitForWorkspaceIds([descriptor.id]);

  expect(filterByType(emitted, "workspace_update")).toEqual([
    {
      type: "workspace_update",
      payload: { kind: "upsert", workspace: currentDescriptor },
    },
  ]);
});

const ICON_PNG_1X1 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00,
]);

test("project.icon.set.request publishes a custom icon that project.icon.get serves back", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const tempDir = realpathSync(mkdtempSync(path.join(tmpdir(), "session-project-icon-test-")));
  const session = asTestSession(
    createSessionForWorkspaceTests({
      paseoHome: path.join(tempDir, "paseo-home"),
      onMessage: (message) => emitted.push(message),
    }),
  );
  session.updateClientCapabilities({ [CLIENT_CAPS.projectUpdates]: true });

  const projectRoot = path.join(tempDir, "project-without-icons");
  mkdirSync(projectRoot, { recursive: true });

  const project = createPersistedProjectRecord({
    projectId: "prj_icon",
    rootPath: projectRoot,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-07-22T12:00:00.000Z",
    updatedAt: "2026-07-22T12:00:00.000Z",
  });
  const projects = new Map([[project.projectId, project]]);
  session.projectRegistry.get = async (id: string) => projects.get(id) ?? null;
  session.projectRegistry.update = async (id, updater) => {
    const current = projects.get(id);
    if (!current) return null;
    const updated = updater(current);
    projects.set(id, updated);
    return updated;
  };
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [];

  await session.handleMessage({
    type: "project.icon.set.request",
    projectId: project.projectId,
    source: { type: "upload", data: ICON_PNG_1X1.toString("base64") },
    requestId: "req-icon-set",
  });

  expect(findByType(emitted, "project.icon.set.response")?.payload).toEqual({
    requestId: "req-icon-set",
    projectId: project.projectId,
    accepted: true,
    error: null,
  });
  const revision = projects.get(project.projectId)?.customIconRevision;
  expect(revision).toEqual(expect.any(String));
  expect(findByType(emitted, "project.update")?.payload).toMatchObject({
    kind: "upsert",
    project: { projectCustomIconRevision: revision },
  });

  emitted.length = 0;
  await session.handleMessage({
    type: "project.icon.get.request",
    projectId: project.projectId,
    requestId: "req-icon-custom",
  });
  expect(findByType(emitted, "project.icon.get.response")?.payload).toEqual({
    projectId: project.projectId,
    icon: { data: ICON_PNG_1X1.toString("base64"), mimeType: "image/png" },
    error: null,
    requestId: "req-icon-custom",
  });

  emitted.length = 0;
  await session.handleMessage({
    type: "project.icon.set.request",
    projectId: project.projectId,
    source: { type: "automatic" },
    requestId: "req-icon-automatic",
  });
  expect(projects.get(project.projectId)?.customIconRevision).toBeNull();
  expect(findByType(emitted, "project.icon.get.response")).toBeUndefined();

  await session.handleMessage({
    type: "project.icon.get.request",
    projectId: project.projectId,
    requestId: "req-icon-scan",
  });
  expect(findByType(emitted, "project.icon.get.response")?.payload).toMatchObject({
    icon: null,
    error: null,
  });

  rmSync(tempDir, { recursive: true, force: true });
});

test("project.icon.get.request drops cached daemon-state icons after setPermissions revokes access", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const tempDir = realpathSync(mkdtempSync(path.join(tmpdir(), "session-project-icon-perm-")));
  const paseoHome = path.join(tempDir, "paseo-home");
  const daemonAssetDir = path.join(paseoHome, "non-secret-dir");
  mkdirSync(daemonAssetDir, { recursive: true });
  writeFileSync(path.join(daemonAssetDir, "favicon.png"), ICON_PNG_1X1);

  const projectRoot = path.join(tempDir, "project");
  mkdirSync(projectRoot, { recursive: true });
  symlinkSync(path.join(daemonAssetDir, "favicon.png"), path.join(projectRoot, "favicon.png"));

  const session = asTestSession(
    createSessionForWorkspaceTests({
      paseoHome,
      onMessage: (message) => emitted.push(message),
    }),
  );

  const project = createPersistedProjectRecord({
    projectId: "prj_icon_perm",
    rootPath: projectRoot,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-07-22T12:00:00.000Z",
    updatedAt: "2026-07-22T12:00:00.000Z",
  });
  session.projectRegistry.get = async (id: string) => (id === project.projectId ? project : null);

  await session.handleMessage({
    type: "project.icon.get.request",
    projectId: project.projectId,
    requestId: "req-owner",
  });
  expect(findByType(emitted, "project.icon.get.response")?.payload).toMatchObject({
    icon: { data: ICON_PNG_1X1.toString("base64"), mimeType: "image/png" },
    error: null,
  });

  emitted.length = 0;
  session.setPermissions(["workspace.read"]);

  await session.handleMessage({
    type: "project.icon.get.request",
    projectId: project.projectId,
    requestId: "req-revoked",
  });
  expect(findByType(emitted, "project.icon.get.response")?.payload).toMatchObject({
    icon: null,
    error: null,
  });

  rmSync(tempDir, { recursive: true, force: true });
});

test("project.list.request shares daemon ProjectIconStore across sessions with 0 repeat disk scans on warm reads", async () => {
  const tempDir = realpathSync(mkdtempSync(path.join(tmpdir(), "session-project-icon-store-")));
  try {
    const paseoHome = path.join(tempDir, "paseo-home");
    const autoIconRoot = path.join(tempDir, "project-with-icon");
    const noIconRoot = path.join(tempDir, "project-without-icon");
    mkdirSync(path.join(autoIconRoot, "public"), { recursive: true });
    mkdirSync(noIconRoot, { recursive: true });
    writeFileSync(path.join(autoIconRoot, "public", "favicon.png"), ICON_PNG_1X1);

    let automaticScans = 0;
    let customReads = 0;
    let nowMs = 1_000;
    const projectIconStore = new ProjectIconStore({
      paseoHome,
      automaticIconTtlMs: 60_000,
      now: () => nowMs,
      loadAutomaticIcon: async (rootPath, options) => {
        automaticScans += 1;
        return getProjectIcon(rootPath, options);
      },
      readCustomIconFile: async (filePath) => {
        customReads += 1;
        return readFile(filePath);
      },
    });

    const projectWithIcon = createPersistedProjectRecord({
      projectId: "prj_auto_icon",
      rootPath: autoIconRoot,
      kind: "git",
      displayName: "with-icon",
      createdAt: "2026-07-22T12:00:00.000Z",
      updatedAt: "2026-07-22T12:00:00.000Z",
    });
    const projectWithoutIcon = createPersistedProjectRecord({
      projectId: "prj_no_icon",
      rootPath: noIconRoot,
      kind: "git",
      displayName: "without-icon",
      createdAt: "2026-07-22T12:00:00.000Z",
      updatedAt: "2026-07-22T12:00:00.000Z",
    });
    const projects = new Map([
      [projectWithIcon.projectId, projectWithIcon],
      [projectWithoutIcon.projectId, projectWithoutIcon],
    ]);

    const sharedRegistry: Partial<SessionOptions["projectRegistry"]> = {
      list: async () => [...projects.values()],
      get: async (id: string) => projects.get(id) ?? null,
      update: async (id, updater) => {
        const current = projects.get(id);
        if (!current) return null;
        const updated = updater(current);
        projects.set(id, updated);
        return updated;
      },
    };

    const emittedA: SessionOutboundMessage[] = [];
    const emittedB: SessionOutboundMessage[] = [];
    const sessionA = asTestSession(
      createSessionForWorkspaceTests({
        paseoHome,
        projectIconStore,
        onMessage: (message) => emittedA.push(message),
      }),
    );
    const sessionB = asTestSession(
      createSessionForWorkspaceTests({
        paseoHome,
        projectIconStore,
        onMessage: (message) => emittedB.push(message),
      }),
    );
    Object.assign(sessionA.projectRegistry, sharedRegistry);
    Object.assign(sessionB.projectRegistry, sharedRegistry);
    sessionA.workspaceRegistry.listAll = sessionA.workspaceRegistry.listActive = async () => [];
    sessionB.workspaceRegistry.listAll = sessionB.workspaceRegistry.listActive = async () => [];

    // First project.list on sessionA warms both automatic-icon and automatic-none entries.
    await sessionA.handleMessage({ type: "project.list.request", requestId: "list-a-1" });
    expect(automaticScans).toBe(2);

    // Warm project.list on sessionA and sessionB perform 0 additional directory walks.
    await sessionA.handleMessage({ type: "project.list.request", requestId: "list-a-2" });
    await sessionB.handleMessage({ type: "project.list.request", requestId: "list-b-1" });
    expect(automaticScans).toBe(2);

    // Uploading a custom icon in sessionA immediately updates the shared store for sessionB with 0 extra reads.
    emittedB.length = 0;
    await sessionA.handleMessage({
      type: "project.icon.set.request",
      projectId: projectWithoutIcon.projectId,
      source: { type: "upload", data: ICON_PNG_1X1.toString("base64") },
      requestId: "set-custom-a",
    });

    await sessionB.handleMessage({ type: "project.list.request", requestId: "list-b-2" });
    await sessionB.handleMessage({
      type: "project.icon.get.request",
      projectId: projectWithoutIcon.projectId,
      requestId: "get-custom-b",
    });
    expect(customReads).toBe(0);
    expect(automaticScans).toBe(2);
    expect(findByType(emittedB, "project.icon.get.response")?.payload).toEqual({
      projectId: projectWithoutIcon.projectId,
      icon: { data: ICON_PNG_1X1.toString("base64"), mimeType: "image/png" },
      error: null,
      requestId: "get-custom-b",
    });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("project.rename.request stores customName and emits an updated workspace descriptor", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = asTestSession(
    createSessionForWorkspaceTests({ onMessage: (message) => emitted.push(message) }),
  );

  const project = createPersistedProjectRecord({
    projectId: "prj_rename",
    projectKey: "remote:github.com/acme/repo",
    rootPath: REPO_CWD,
    kind: "git",
    displayName: "acme/repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-1",
    projectId: project.projectId,
    cwd: REPO_CWD,
    kind: "local_checkout",
    displayName: "main",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });

  const projects = new Map([[project.projectId, project]]);
  session.projectRegistry.get = async (id: string) => projects.get(id) ?? null;
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.projectRegistry.upsert = async (record: unknown) => {
    const parsed = record as typeof project;
    projects.set(parsed.projectId, parsed);
  };
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    workspace,
  ];
  session.workspaceRegistry.get = async (id: string) =>
    id === workspace.workspaceId ? workspace : null;

  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "sub-workspaces",
    subscribe: { subscriptionId: "sub-workspaces" },
  });

  await session.handleMessage({
    type: "project.rename.request",
    projectId: project.projectId,
    customName: "  My Fork  ",
    requestId: "req-rename-1",
  });

  const response = findByType(emitted, "project.rename.response");
  expect(response?.payload).toEqual({
    requestId: "req-rename-1",
    projectId: project.projectId,
    accepted: true,
    customName: "My Fork",
    error: null,
  });

  expect(projects.get(project.projectId)?.customName).toBe("My Fork");

  const update = findByType(emitted, "workspace_update");
  expect(update?.payload).toMatchObject({
    kind: "upsert",
    workspace: {
      id: "ws-1",
      projectDisplayName: "My Fork",
      projectCustomName: "My Fork",
    },
  });
});

test("project.rename.request updates a project with no workspaces", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = asTestSession(
    createSessionForWorkspaceTests({ onMessage: (message) => emitted.push(message) }),
  );
  session.updateClientCapabilities({ [CLIENT_CAPS.projectUpdates]: true });

  const project = createPersistedProjectRecord({
    projectId: "prj_empty",
    rootPath: REPO_CWD,
    kind: "non_git",
    displayName: "repo",
    createdAt: "2026-07-20T12:00:00.000Z",
    updatedAt: "2026-07-20T12:00:00.000Z",
  });
  session.projectRegistry.get = async () => project;
  session.projectRegistry.upsert = async () => project;
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [];

  await session.handleMessage({
    type: "project.rename.request",
    projectId: project.projectId,
    customName: "Renamed empty project",
    requestId: "req-rename-empty",
  });

  expect(findByType(emitted, "project.update")?.payload).toMatchObject({
    kind: "upsert",
    project: {
      projectId: project.projectId,
      projectDisplayName: "Renamed empty project",
      projectCustomName: "Renamed empty project",
    },
  });
});

test("project.rename.request with whitespace-only customName clears the override", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = asTestSession(
    createSessionForWorkspaceTests({ onMessage: (message) => emitted.push(message) }),
  );

  const project = createPersistedProjectRecord({
    projectId: "remote:github.com/acme/repo",
    rootPath: REPO_CWD,
    kind: "git",
    displayName: "acme/repo",
    customName: "My Fork",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });

  const projects = new Map([[project.projectId, project]]);
  session.projectRegistry.get = async (id: string) => projects.get(id) ?? null;
  session.projectRegistry.list = async () => Array.from(projects.values());
  session.projectRegistry.upsert = async (record: unknown) => {
    const parsed = record as typeof project;
    projects.set(parsed.projectId, parsed);
  };
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [];

  await session.handleMessage({
    type: "project.rename.request",
    projectId: project.projectId,
    customName: "   ",
    requestId: "req-rename-clear",
  });

  const response = findByType(emitted, "project.rename.response");
  expect(response?.payload).toEqual({
    requestId: "req-rename-clear",
    projectId: project.projectId,
    accepted: true,
    customName: null,
    error: null,
  });
  expect(projects.get(project.projectId)?.customName).toBeNull();
});

test("project.rename.request returns accepted=false when project is not found", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = asTestSession(
    createSessionForWorkspaceTests({ onMessage: (message) => emitted.push(message) }),
  );
  session.projectRegistry.get = async () => null;
  await session.handleMessage({
    type: "project.rename.request",
    projectId: "does-not-exist",
    customName: "X",
    requestId: "req-rename-missing",
  });

  const response = findByType(emitted, "project.rename.response");
  expect(response?.payload).toMatchObject({
    requestId: "req-rename-missing",
    projectId: "does-not-exist",
    accepted: false,
    customName: null,
  });
  expect(response?.payload.error).toBeTruthy();
});

/**
 * Sessions on one real registry. A client gets a workspace watched by focusing a stored agent in
 * it, and every observation pass reads that agent. Holding the read stalls the pass without
 * stalling anything workspace updates need.
 */
async function createObservationStallHarness() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "session-observation-stall-")));
  const workspaceRegistry = createTestWorkspaceRegistry({ paseoHome: root });
  const project = createPersistedProjectRecord({
    projectId: "prj-stall",
    rootPath: root,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
  });
  function workspaceRecord(workspaceId: string) {
    return createPersistedWorkspaceRecord({
      workspaceId,
      projectId: project.projectId,
      cwd: path.join(root, workspaceId),
      kind: "local_checkout",
      displayName: workspaceId,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
    });
  }
  const workspace = workspaceRecord("ws-stall");
  const sessions: TestSession[] = [];
  const stalledReadReleases: Array<() => void> = [];
  onTestFinished(async () => {
    for (const release of stalledReadReleases) release();
    await Promise.all(sessions.map((session) => session.cleanup()));
    rmSync(root, { recursive: true, force: true });
  });
  await workspaceRegistry.upsert(workspace);

  async function connect(options: { focus?: string; firstWatchError?: Error } = {}) {
    const emitted: SessionOutboundMessage[] = [];
    const released: string[] = [];
    const warnings: unknown[] = [];
    let readStarted = deferred<void>();
    let readReleased = deferred<void>();
    readReleased.resolve();
    let focusCount = 0;
    let watchError = options.firstWatchError;
    const session = createSessionForWorkspaceTests({
      workspaceRegistry,
      onMessage: (message) => emitted.push(message),
      onWarn: (fields) => warnings.push(fields),
      projectRegistry: {
        initialize: async () => {},
        existsOnDisk: async () => true,
        list: async () => [project],
        get: async (projectId) => (projectId === project.projectId ? project : null),
        getOrCreateActiveByRoot: async () => project,
        upsert: async () => {},
        archive: async () => {},
        remove: async () => {},
      },
      agentStorage: {
        get: async (agentId: string) => {
          readStarted.resolve();
          await readReleased.promise;
          const [workspaceId] = agentId.split("/");
          return { workspaceId, cwd: workspaceRecord(workspaceId).cwd, archivedAt: null };
        },
      },
      workspaceGitService: createNoopWorkspaceGitService({
        registerWorkspace: ({ cwd }) => {
          const error = watchError;
          watchError = undefined;
          if (error) throw error;
          return { unsubscribe: () => void released.push(cwd) };
        },
      }),
    });
    sessions.push(session);

    function focusAgentIn(workspaceId: string) {
      // A new agent each time, because a heartbeat starts a pass only when the focus changes.
      focusCount += 1;
      return session.handleMessage({
        type: "client_heartbeat",
        deviceType: "web",
        focusedAgentId: `${workspaceId}/${focusCount}`,
        lastActivityAt: "2026-03-01T00:00:00.000Z",
        appVisible: true,
      });
    }

    async function stallObservation(workspaceId: string) {
      readStarted = deferred<void>();
      readReleased = deferred<void>();
      stalledReadReleases.push(readReleased.resolve);
      await focusAgentIn(workspaceId);
      await readStarted.promise;
    }

    // Subscribing waits for the pass the focus started, so the watch is settled on return.
    if (options.focus) await focusAgentIn(options.focus);
    await session.handleMessage({
      type: "fetch_workspaces_request",
      requestId: "subscribe",
      subscribe: {},
    });
    emitted.length = 0;

    return {
      session,
      emitted,
      released,
      warnings,
      stallObservation,
      updates: () =>
        filterByType(emitted, "workspace_update").flatMap(({ payload }) =>
          payload.kind === "upsert"
            ? [`upsert ${payload.workspace.id} ${payload.workspace.name}`]
            : [`remove ${payload.id}`],
        ),
    };
  }

  return { workspaceRegistry, workspace, workspaceRecord, connect };
}

function renamed(title: string) {
  return (record: PersistedWorkspaceRecord) => ({ ...record, title });
}

test("a registry write does not wait for any session's workspace observation", async () => {
  const harness = await createObservationStallHarness();
  const { workspaceRegistry, workspace } = harness;
  const other = harness.workspaceRecord("ws-created");
  const mutator = await harness.connect();
  const stalled = await harness.connect({ focus: workspace.workspaceId });
  await stalled.stallObservation(workspace.workspaceId);

  await workspaceRegistry.update(workspace.workspaceId, renamed("updated"));
  expect(stalled.updates()).toEqual(["upsert ws-stall updated"]);
  expect(mutator.updates()).toEqual(["upsert ws-stall updated"]);

  await workspaceRegistry.upsert(other);
  expect(stalled.updates().at(-1)).toBe("upsert ws-created ws-created");

  const deferToken = Symbol("creation");
  const published = { ...harness.workspaceRecord("ws-published"), title: "published" };
  await workspaceRegistry.upsert(published, { publish: false, deferToken });
  const settled = workspaceRegistry.waitForDeferredPublication(published.workspaceId);
  await workspaceRegistry.publishUpsert(published, { deferToken });
  await settled;
  expect(stalled.updates().at(-1)).toBe("upsert ws-published published");

  await workspaceRegistry.archive(workspace.workspaceId, "2026-03-02T00:00:00.000Z");
  expect(stalled.released).toEqual([workspace.cwd]);
  expect(stalled.updates().at(-1)).toBe("remove ws-stall");
});

test("a failed observation pass after a registry write is logged", async () => {
  const harness = await createObservationStallHarness();
  const created = harness.workspaceRecord("ws-unwatchable");
  const watchError = new Error("watch limit reached");
  const session = await harness.connect({
    focus: created.workspaceId,
    firstWatchError: watchError,
  });
  await harness.workspaceRegistry.upsert(created);

  await vi.waitFor(() =>
    expect(session.warnings).toContainEqual(expect.objectContaining({ err: watchError })),
  );
  expect(session.updates()).toEqual(["upsert ws-unwatchable ws-unwatchable"]);
});

test("workspace.title.set.request stores the title and emits an updated descriptor", async () => {
  const harness = await createObservationStallHarness();
  const client = await harness.connect();
  await client.session.handleMessage({
    type: "workspace.title.set.request",
    workspaceId: harness.workspace.workspaceId,
    title: "  Payments work  ",
    requestId: "req-title-1",
  });

  expect((await harness.workspaceRegistry.get(harness.workspace.workspaceId))?.title).toBe(
    "Payments work",
  );
  expect(client.emitted).toMatchObject([
    {
      type: "workspace_update",
      payload: {
        kind: "upsert",
        workspace: { id: "ws-stall", name: "Payments work", title: "Payments work" },
      },
    },
    {
      type: "workspace.title.set.response",
      payload: {
        requestId: "req-title-1",
        workspaceId: "ws-stall",
        accepted: true,
        title: "Payments work",
        error: null,
      },
    },
  ]);
});

test("workspace.pin.set.request stores the pin timestamp and emits an updated descriptor", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = asTestSession(
    createSessionForWorkspaceTests({ onMessage: (message) => emitted.push(message) }),
  );
  const project = createPersistedProjectRecord({
    projectId: "proj-1",
    rootPath: REPO_CWD,
    kind: "git",
    displayName: "acme/repo",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-1",
    projectId: project.projectId,
    cwd: REPO_CWD,
    kind: "local_checkout",
    displayName: "main",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspaces = new Map([[workspace.workspaceId, workspace]]);
  session.projectRegistry.get = async (id: string) => (id === project.projectId ? project : null);
  session.projectRegistry.list = async () => [project];
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());
  session.workspaceRegistry.update = async (id, updater) => {
    const existing = workspaces.get(id);
    if (!existing) return null;
    const updated = updater(existing);
    workspaces.set(id, updated);
    return updated;
  };
  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "sub-workspaces",
    subscribe: { subscriptionId: "sub-workspaces" },
  });

  await session.handleMessage({
    type: "workspace.pin.set.request",
    workspaceId: workspace.workspaceId,
    pinned: true,
    requestId: "req-pin-1",
  });

  const response = findByType(emitted, "workspace.pin.set.response");
  expect(response?.payload).toMatchObject({
    requestId: "req-pin-1",
    workspaceId: "ws-1",
    accepted: true,
    error: null,
  });
  expect(response?.payload.pinnedAt).toEqual(expect.any(String));
  expect(workspaces.get("ws-1")?.pinnedAt).toBe(response?.payload.pinnedAt);
  expect(findByType(emitted, "workspace_update")?.payload).toMatchObject({
    kind: "upsert",
    workspace: {
      id: "ws-1",
      pinnedAt: response?.payload.pinnedAt,
    },
  });
});

test("workspace.title.set.request with whitespace-only title clears the title", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = asTestSession(
    createSessionForWorkspaceTests({ onMessage: (message) => emitted.push(message) }),
  );

  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-1",
    projectId: "proj-1",
    cwd: REPO_CWD,
    kind: "local_checkout",
    displayName: "main",
    title: "Old title",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });

  const workspaces = new Map([[workspace.workspaceId, workspace]]);
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());
  session.workspaceRegistry.get = async (id: string) => workspaces.get(id) ?? null;
  session.workspaceRegistry.update = async (id, updater) => {
    const existing = workspaces.get(id);
    if (!existing) return null;
    const updated = updater(existing);
    workspaces.set(id, updated);
    return updated;
  };

  await session.handleMessage({
    type: "workspace.title.set.request",
    workspaceId: workspace.workspaceId,
    title: "   ",
    requestId: "req-title-clear",
  });

  const response = findByType(emitted, "workspace.title.set.response");
  expect(response?.payload).toEqual({
    requestId: "req-title-clear",
    workspaceId: workspace.workspaceId,
    accepted: true,
    title: null,
    error: null,
  });
  expect(workspaces.get(workspace.workspaceId)?.title).toBeNull();
});

test("workspace.title.set.request returns accepted=false when workspace is not found", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = asTestSession(
    createSessionForWorkspaceTests({ onMessage: (message) => emitted.push(message) }),
  );
  session.workspaceRegistry.update = async () => null;

  await session.handleMessage({
    type: "workspace.title.set.request",
    workspaceId: "does-not-exist",
    title: "X",
    requestId: "req-title-missing",
  });

  const response = findByType(emitted, "workspace.title.set.response");
  expect(response?.payload).toMatchObject({
    requestId: "req-title-missing",
    workspaceId: "does-not-exist",
    accepted: false,
    title: null,
  });
  expect(response?.payload.error).toBeTruthy();
});

async function createSessionWithTerminalManager(options: {
  workspaces: PersistedWorkspaceRecord[];
  projects: PersistedProjectRecord[];
  onMessage?: (message: SessionOutboundMessage) => void;
}): Promise<{ session: TestSession; terminalManager: TerminalManager }> {
  const terminalManager = createTerminalManager();
  terminalManagers.push(terminalManager);

  const projectRegistry: SessionOptions["projectRegistry"] = {
    initialize: async () => {},
    existsOnDisk: async () => true,
    list: async () => options.projects,
    get: async (projectId: string) =>
      options.projects.find((project) => project.projectId === projectId) ?? null,
    upsert: async () => {},
    archive: async () => {},
    remove: async () => {},
  };

  const workspaceRegistry: SessionOptions["workspaceRegistry"] = {
    initialize: async () => {},
    hasPersistedState: async () => true,
    listActive: async function () {
      return (await this.listAll()).filter((record) => !record.archivedAt);
    },
    ...workspaceReadsFromListAll,
    listAll: async () => options.workspaces,
    get: async (workspaceId: string) =>
      options.workspaces.find((workspace) => workspace.workspaceId === workspaceId) ?? null,
    upsert: async () => {},
    archive: async () => {},
    remove: async () => {},
  };

  const session = createSessionForWorkspaceTests({
    onMessage: options.onMessage,
    terminalManager,
    projectRegistry,
    workspaceRegistry,
  });

  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "sub-workspaces",
    subscribe: { subscriptionId: "sub-workspaces" },
  });

  return { session, terminalManager };
}

async function flushTerminalContributionWork(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitForWorkspaceUpdate(
  emitted: SessionOutboundMessage[],
  predicate: (message: Extract<SessionOutboundMessage, { type: "workspace_update" }>) => boolean,
  description: string,
): Promise<Extract<SessionOutboundMessage, { type: "workspace_update" }>> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 1000) {
    const match = filterByType(emitted, "workspace_update").find(predicate);
    if (match) {
      return match;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for workspace_update: ${description}`);
}

test("overlapping workspace rebuilds publish the newest provider subagent status", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const parent = makeManagedAgent({
    id: "provider-parent",
    cwd: REPO_CWD,
    workspaceId: "ws-repo-running",
    lifecycle: "idle",
    updatedAt: "2026-08-01T10:00:00.000Z",
  }) as unknown as ManagedAgent;
  const providerSubagents: ProviderSubagentDescriptor[] = [];
  let listener: ((event: AgentManagerEvent) => void) | null = null;
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => emitted.push(message),
    agentManager: {
      subscribe: (nextListener: (event: AgentManagerEvent) => void) => {
        listener = nextListener;
        return () => {};
      },
      listAgents: () => [parent],
      listProviderSubagentActivity: () => providerSubagents,
      getAgent: (agentId: string) => (agentId === parent.id ? parent : null),
    },
  });

  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "provider-subagent-workspace-status",
    subscribe: { subscriptionId: "provider-subagent-workspace-status" },
  });
  const initialWorkspace = findByType(emitted, "fetch_workspaces_response")?.payload.entries[0];
  if (!initialWorkspace) {
    throw new Error("Expected initial workspace descriptor");
  }
  const firstBuildStarted = deferred<void>();
  const releaseFirstBuild = deferred<void>();
  let buildCount = 0;
  session.buildWorkspaceDescriptorMap = async () => {
    buildCount += 1;
    const status = providerSubagents.some((subagent) => subagent.status === "running")
      ? "running"
      : "done";
    if (buildCount === 1) {
      firstBuildStarted.resolve();
      await releaseFirstBuild.promise;
    }
    return new Map([[initialWorkspace.id, { ...initialWorkspace, status }]]);
  };
  emitted.length = 0;

  const runningSubagent: ProviderSubagentDescriptor = {
    id: "native-child",
    parentAgentId: parent.id,
    provider: "codex",
    title: "Native child",
    description: null,
    status: "running",
    createdAt: "2026-08-01T10:01:00.000Z",
    updatedAt: "2026-08-01T10:01:00.000Z",
    toolCallId: null,
    cwd: REPO_CWD,
    subtitle: null,
  };
  providerSubagents.push(runningSubagent);
  listener?.({ type: "provider_subagent", event: { type: "upsert", subagent: runningSubagent } });
  await firstBuildStarted.promise;

  const completedSubagent = {
    ...runningSubagent,
    status: "completed" as const,
    updatedAt: "2026-08-01T10:02:00.000Z",
  };
  providerSubagents[0] = completedSubagent;
  listener?.({ type: "provider_subagent", event: { type: "upsert", subagent: completedSubagent } });
  await waitForImmediate();
  releaseFirstBuild.resolve();
  await vi.waitFor(() => expect(buildCount).toBe(2));
  await waitForImmediate();

  const statuses = filterByType(emitted, "workspace_update").flatMap((message) =>
    message.payload.kind === "upsert" ? [message.payload.workspace.status] : [],
  );
  expect(statuses).toEqual(["running", "done"]);
});

test("title-only terminal change does not build workspace descriptors or emit workspace_update", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const cwd = mkdtempSync(path.join(tmpdir(), "paseo-session-title-"));
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-title",
    projectId: "proj-title",
    cwd,
    kind: "directory",
    displayName: "title-workspace",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const project = createPersistedProjectRecord({
    projectId: "proj-title",
    rootPath: cwd,
    kind: "non_git",
    displayName: "title-project",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const { session, terminalManager } = await createSessionWithTerminalManager({
    workspaces: [workspace],
    projects: [project],
    onMessage: (message) => emitted.push(message),
  });
  const buildDescriptorMapSpy = vi.fn(
    async () => new Map([[workspace.workspaceId, expect.any(Object)]]),
  );
  session.buildWorkspaceDescriptorMap = buildDescriptorMapSpy;
  const listAgentPayloadsSpy = vi.fn(async () => []);
  session.listAgentPayloads = listAgentPayloadsSpy;

  const terminal = await terminalManager.createTerminal({
    cwd,
    workspaceId: workspace.workspaceId,
  });
  await terminalManager.setTerminalTitle(terminal.id, "New title");
  await flushTerminalContributionWork();

  expect(buildDescriptorMapSpy).not.toHaveBeenCalled();
  expect(listAgentPayloadsSpy).not.toHaveBeenCalled();
  expect(filterByType(emitted, "workspace_update")).toHaveLength(0);
});

test("terminal activity contribution change updates the correct workspace", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const cwd = mkdtempSync(path.join(tmpdir(), "paseo-session-activity-"));
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-activity",
    projectId: "proj-activity",
    cwd,
    kind: "directory",
    displayName: "activity-workspace",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const project = createPersistedProjectRecord({
    projectId: "proj-activity",
    rootPath: cwd,
    kind: "non_git",
    displayName: "activity-project",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const { terminalManager } = await createSessionWithTerminalManager({
    workspaces: [workspace],
    projects: [project],
    onMessage: (message) => emitted.push(message),
  });

  const terminal = await terminalManager.createTerminal({
    cwd,
    workspaceId: workspace.workspaceId,
  });
  await terminalManager.setTerminalActivity(terminal.id, "working");

  const update = await waitForWorkspaceUpdate(
    emitted,
    (message) =>
      message.payload.kind === "upsert" &&
      message.payload.workspace.id === workspace.workspaceId &&
      message.payload.workspace.status === "running",
    "terminal activity marks the owning workspace running",
  );
  expect(update.payload).toMatchObject({
    kind: "upsert",
    workspace: {
      id: workspace.workspaceId,
      status: "running",
    },
  });
});

async function createWorkspaceWithTerminals(name: string) {
  const emitted: SessionOutboundMessage[] = [];
  const cwd = mkdtempSync(path.join(tmpdir(), `paseo-session-${name}-`));
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: `ws-${name}`,
    projectId: `proj-${name}`,
    cwd,
    kind: "directory",
    displayName: name,
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const project = createPersistedProjectRecord({
    projectId: `proj-${name}`,
    rootPath: cwd,
    kind: "non_git",
    displayName: name,
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const { session, terminalManager } = await createSessionWithTerminalManager({
    workspaces: [workspace],
    projects: [project],
    onMessage: (message) => emitted.push(message),
  });
  const createTerminal = () =>
    terminalManager.createTerminal({ cwd, workspaceId: workspace.workspaceId });
  return { emitted, workspace, session, terminalManager, createTerminal };
}

test("workspace clear attention clears a finished terminal in the workspace", async () => {
  const { emitted, workspace, session, terminalManager, createTerminal } =
    await createWorkspaceWithTerminals("clear-terminal");
  const terminal = await createTerminal();
  await terminalManager.setTerminalActivity(terminal.id, "working");
  await terminalManager.setTerminalActivity(terminal.id, "idle");
  await waitForWorkspaceUpdate(
    emitted,
    (message) =>
      message.payload.kind === "upsert" &&
      message.payload.workspace.id === workspace.workspaceId &&
      message.payload.workspace.status === "attention",
    "a finished terminal marks the workspace for attention",
  );

  await session.handleMessage({
    type: "workspace.clear_attention.request",
    workspaceId: workspace.workspaceId,
    requestId: "req-clear-terminal",
  });

  expect(findByType(emitted, "workspace.clear_attention.response").payload).toMatchObject({
    requestId: "req-clear-terminal",
    success: true,
  });
  expect(terminalManager.getTerminal(terminal.id)?.getActivity()?.attentionReason ?? null).toBe(
    null,
  );
  const lastUpdate = filterByType(emitted, "workspace_update").findLast(
    (message) =>
      message.payload.kind === "upsert" && message.payload.workspace.id === workspace.workspaceId,
  );
  expect(lastUpdate?.payload).toMatchObject({ workspace: { status: "done" } });
});

test("workspace clear attention keeps a terminal that needs input", async () => {
  const { session, workspace, terminalManager, createTerminal } =
    await createWorkspaceWithTerminals("keep-needs-input");
  const terminal = await createTerminal();
  await terminalManager.setTerminalActivity(terminal.id, "attention");

  await session.handleMessage({
    type: "workspace.clear_attention.request",
    workspaceId: workspace.workspaceId,
    requestId: "req-keep-needs-input",
  });

  expect(terminalManager.getTerminal(terminal.id)?.getActivity()?.attentionReason).toBe(
    "needs_input",
  );
});

test("same-cwd terminal activity updates only the workspace that owns the terminal", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const cwd = mkdtempSync(path.join(tmpdir(), "paseo-session-same-cwd-"));
  const workspaceA = createPersistedWorkspaceRecord({
    workspaceId: "ws-same-a",
    projectId: "proj-same",
    cwd,
    kind: "directory",
    displayName: "workspace-a",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspaceB = createPersistedWorkspaceRecord({
    workspaceId: "ws-same-b",
    projectId: "proj-same",
    cwd,
    kind: "directory",
    displayName: "workspace-b",
    createdAt: "2026-03-01T12:00:01.000Z",
    updatedAt: "2026-03-01T12:00:01.000Z",
  });
  const project = createPersistedProjectRecord({
    projectId: "proj-same",
    rootPath: cwd,
    kind: "non_git",
    displayName: "same-project",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const { terminalManager } = await createSessionWithTerminalManager({
    workspaces: [workspaceA, workspaceB],
    projects: [project],
    onMessage: (message) => emitted.push(message),
  });

  const terminal = await terminalManager.createTerminal({
    cwd,
    workspaceId: workspaceB.workspaceId,
  });
  await terminalManager.setTerminalActivity(terminal.id, "working");
  await waitForWorkspaceUpdate(
    emitted,
    (message) =>
      message.payload.kind === "upsert" &&
      message.payload.workspace.id === workspaceB.workspaceId &&
      message.payload.workspace.status === "running",
    "same-cwd terminal activity updates the workspace that owns the terminal",
  );

  // The sibling A does not own the terminal, so its status is never driven to
  // running by it. Status is per workspaceId, not per cwd.
  const updates = filterByType(emitted, "workspace_update");
  const siblingRunning = updates.some(
    (update) =>
      update.payload.kind === "upsert" &&
      update.payload.workspace.id === workspaceA.workspaceId &&
      update.payload.workspace.status === "running",
  );
  expect(siblingRunning).toBe(false);
});

test("a worktree terminal updates only the workspace that owns it", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const rootCwd = mkdtempSync(path.join(tmpdir(), "paseo-session-nested-"));
  const worktreeCwd = path.join(rootCwd, "worktree");
  const terminalCwd = path.join(worktreeCwd, "subdir");
  mkdirSync(terminalCwd, { recursive: true });
  const workspaceRoot = createPersistedWorkspaceRecord({
    workspaceId: "ws-root",
    projectId: "proj-nested",
    cwd: rootCwd,
    kind: "local_checkout",
    displayName: "root",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const workspaceWorktree = createPersistedWorkspaceRecord({
    workspaceId: "ws-worktree",
    projectId: "proj-nested",
    cwd: worktreeCwd,
    kind: "worktree",
    displayName: "worktree",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const project = createPersistedProjectRecord({
    projectId: "proj-nested",
    rootPath: rootCwd,
    kind: "git",
    displayName: "nested-project",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const { terminalManager } = await createSessionWithTerminalManager({
    workspaces: [workspaceRoot, workspaceWorktree],
    projects: [project],
    onMessage: (message) => emitted.push(message),
  });

  // The terminal is stamped with the worktree workspace at creation. Its cwd is
  // a subdirectory, but ownership is the workspaceId, so only the worktree
  // workspace (never the enclosing root) reflects the activity.
  const terminal = await terminalManager.createTerminal({
    cwd: terminalCwd,
    workspaceId: workspaceWorktree.workspaceId,
  });
  await terminalManager.setTerminalActivity(terminal.id, "working");
  await waitForWorkspaceUpdate(
    emitted,
    (message) =>
      message.payload.kind === "upsert" &&
      message.payload.workspace.id === workspaceWorktree.workspaceId &&
      message.payload.workspace.status === "running",
    "worktree terminal activity targets its owning workspace",
  );

  const updates = filterByType(emitted, "workspace_update");
  const rootRunning = updates.some(
    (update) =>
      update.payload.kind === "upsert" &&
      update.payload.workspace.id === workspaceRoot.workspaceId &&
      update.payload.workspace.status === "running",
  );
  expect(rootRunning).toBe(false);
});

test("removing an idle terminal does not update workspace status", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const cwd = mkdtempSync(path.join(tmpdir(), "paseo-session-remove-idle-"));
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-remove-idle",
    projectId: "proj-remove-idle",
    cwd,
    kind: "directory",
    displayName: "remove-idle-workspace",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const project = createPersistedProjectRecord({
    projectId: "proj-remove-idle",
    rootPath: cwd,
    kind: "non_git",
    displayName: "remove-idle-project",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const { session, terminalManager } = await createSessionWithTerminalManager({
    workspaces: [workspace],
    projects: [project],
    onMessage: (message) => emitted.push(message),
  });
  const buildDescriptorMapSpy = vi.fn(async () => new Map());
  session.buildWorkspaceDescriptorMap = buildDescriptorMapSpy;

  const terminal = await terminalManager.createTerminal({
    cwd,
    workspaceId: workspace.workspaceId,
  });
  terminalManager.killTerminal(terminal.id);
  await flushTerminalContributionWork();

  expect(buildDescriptorMapSpy).not.toHaveBeenCalled();
  expect(filterByType(emitted, "workspace_update")).toHaveLength(0);
});

test("removing a contributing terminal clears workspace status", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const cwd = mkdtempSync(path.join(tmpdir(), "paseo-session-remove-contrib-"));
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-remove-contrib",
    projectId: "proj-remove-contrib",
    cwd,
    kind: "directory",
    displayName: "remove-contrib-workspace",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const project = createPersistedProjectRecord({
    projectId: "proj-remove-contrib",
    rootPath: cwd,
    kind: "non_git",
    displayName: "remove-contrib-project",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const { terminalManager } = await createSessionWithTerminalManager({
    workspaces: [workspace],
    projects: [project],
    onMessage: (message) => emitted.push(message),
  });

  const terminal = await terminalManager.createTerminal({
    cwd,
    workspaceId: workspace.workspaceId,
  });
  await terminalManager.setTerminalActivity(terminal.id, "working");
  await waitForWorkspaceUpdate(
    emitted,
    (message) =>
      message.payload.kind === "upsert" &&
      message.payload.workspace.id === workspace.workspaceId &&
      message.payload.workspace.status === "running",
    "contributing terminal enters running state",
  );
  emitted.length = 0;

  terminalManager.killTerminal(terminal.id);

  const update = await waitForWorkspaceUpdate(
    emitted,
    (message) =>
      message.payload.kind === "upsert" &&
      message.payload.workspace.id === workspace.workspaceId &&
      message.payload.workspace.status === "done",
    "removing a contributing terminal clears workspace status",
  );
  expect(update.payload).toMatchObject({
    kind: "upsert",
    workspace: {
      id: workspace.workspaceId,
      status: "done",
    },
  });
});

interface WorkspaceCreatePrRepoFixture {
  tempDir: string;
  repoDir: string;
  paseoHome: string;
  headRef: string;
  prFileName: string;
  prNumber: number;
}

function createWorkspaceCreatePrRepo(): WorkspaceCreatePrRepoFixture {
  const tempDir = realpathSync(mkdtempSync(path.join(tmpdir(), "workspace-create-pr-")));
  const repoDir = path.join(tempDir, "repo");
  const remoteDir = path.join(tempDir, "origin.git");
  const paseoHome = path.join(tempDir, ".paseo");
  const prNumber = 123;
  const headRef = "feature/review-pr";
  const prFileName = "pr-123.txt";

  execFileSync("git", ["init", "-b", "main", repoDir], { stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@getpaseo.local"], {
    cwd: repoDir,
    stdio: "pipe",
  });
  execFileSync("git", ["config", "user.name", "Paseo Test"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: repoDir, stdio: "pipe" });
  writeFileSync(path.join(repoDir, "README.md"), "main\n");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir, stdio: "pipe" });

  execFileSync("git", ["checkout", "-b", headRef], { cwd: repoDir, stdio: "pipe" });
  writeFileSync(path.join(repoDir, prFileName), "review branch\n");
  execFileSync("git", ["add", prFileName], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "review branch"], { cwd: repoDir, stdio: "pipe" });
  const prHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, stdio: "pipe" })
    .toString()
    .trim();

  execFileSync("git", ["clone", "--bare", repoDir, remoteDir], { stdio: "pipe" });
  execFileSync(
    "git",
    [`--git-dir=${remoteDir}`, "update-ref", `refs/pull/${prNumber}/head`, prHead],
    {
      stdio: "pipe",
    },
  );
  execFileSync("git", [`--git-dir=${remoteDir}`, "update-ref", "-d", `refs/heads/${headRef}`], {
    stdio: "pipe",
  });
  execFileSync("git", ["checkout", "main"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["branch", "-D", headRef], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["remote", "add", "origin", remoteDir], { cwd: repoDir, stdio: "pipe" });

  return { tempDir, repoDir, paseoHome, headRef, prFileName, prNumber };
}

function createPrCheckoutGitHubService(params: { headRef: string }): ForgeService {
  return {
    listPullRequests: async () => [],
    listIssues: async () => [],
    getPullRequest: async ({ number }) => ({
      number,
      title: `PR ${number}`,
      url: `https://github.com/acme/repo/pull/${number}`,
      state: "OPEN",
      body: null,
      baseRefName: "main",
      headRefName: params.headRef,
      labels: [],
      updatedAt: "2026-03-01T12:00:00Z",
    }),
    getPullRequestHeadRef: async () => params.headRef,
    getPullRequestCheckoutTarget: async ({ number }) => ({
      number,
      baseRefName: "main",
      headRefName: params.headRef,
      headOwnerLogin: null,
      headRepositorySshUrl: null,
      headRepositoryUrl: null,
      isCrossRepository: false,
      headTrust: { trusted: true },
    }),
    defaultCheckoutRefs: ({ changeRequestNumber }) => [
      { remoteName: "origin", remoteRef: `refs/pull/${changeRequestNumber}/head` },
    ],
    buildPrLocalBranchName: ({ headRef }) => headRef,
    getCurrentPullRequestStatus: async () => null,
    getPullRequestTimeline: async ({ prNumber }) => ({
      prNumber,
      repoOwner: "acme",
      repoName: "repo",
      items: [],
      truncated: false,
      error: null,
    }),
    getCheckDetails: async ({ checkRunId, workflowRunId }) => ({
      checkRunId,
      workflowRunId: workflowRunId ?? null,
      name: "test",
      status: null,
      conclusion: null,
      url: null,
      detailsUrl: null,
      output: null,
      annotations: [],
      failedJobs: [],
      truncated: false,
    }),
    searchIssuesAndPrs: async () => ({
      items: [],
      featuresEnabled: true,
      githubFeaturesEnabled: true,
    }),
    createPullRequest: async () => ({ number: 1, url: "https://github.com/acme/repo/pull/1" }),
    mergePullRequest: async () => ({ success: true }),
    enablePullRequestAutoMerge: async () => ({ success: true }),
    disablePullRequestAutoMerge: async () => ({ success: true }),
    isAuthenticated: async () => true,
    invalidate: () => {},
  };
}

function readCurrentBranch(cwd: string): string {
  return execFileSync("git", ["branch", "--show-current"], { cwd, stdio: "pipe" })
    .toString()
    .trim();
}

test("workspace.create worktree source checks out a GitHub PR from githubPrNumber", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const fixture = createWorkspaceCreatePrRepo();
  const projects = new Map<string, PersistedProjectRecord>();
  const workspaces = new Map<string, PersistedWorkspaceRecord>();
  const projectRegistry: SessionOptions["projectRegistry"] = {
    initialize: async () => {},
    existsOnDisk: async () => true,
    list: async () => Array.from(projects.values()),
    get: async (projectId: string) => projects.get(projectId) ?? null,
    getOrCreateActiveByRoot: async (allocation) => {
      const project = createPersistedProjectRecord({
        projectId: "prj_worktreefixture",
        rootPath: allocation.rootPath,
        kind: allocation.kind,
        displayName: allocation.displayName,
        createdAt: allocation.timestamp,
        updatedAt: allocation.timestamp,
      });
      projects.set(project.projectId, project);
      return project;
    },
    upsert: async (record) => {
      projects.set(record.projectId, record);
    },
    archive: async () => {},
    remove: async () => {},
  };
  const workspaceRegistry: SessionOptions["workspaceRegistry"] = {
    initialize: async () => {},
    hasPersistedState: async () => true,
    listActive: async function () {
      return (await this.listAll()).filter((record) => !record.archivedAt);
    },
    ...workspaceReadsFromListAll,
    listAll: async () => Array.from(workspaces.values()),
    get: async (workspaceId: string) => workspaces.get(workspaceId) ?? null,
    upsert: async (record) => {
      workspaces.set(record.workspaceId, record);
    },
    archive: async () => {},
    remove: async () => {},
  };
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => emitted.push(message),
    github: createPrCheckoutGitHubService({
      headRef: fixture.headRef,
    }),
    paseoHome: fixture.paseoHome,
    projectRegistry,
    workspaceRegistry,
    workspaceGitService: createNoopWorkspaceGitService({
      resolveRepoRoot: async () => fixture.repoDir,
    }),
  });

  try {
    await session.handleMessage({
      type: "workspace.create.request",
      requestId: "req-workspace-create-pr",
      source: {
        kind: "worktree",
        cwd: fixture.repoDir,
        action: "checkout",
        githubPrNumber: fixture.prNumber,
        worktreeSlug: "review-pr-workspace",
      },
    });

    const response = findByType(emitted, "workspace.create.response");
    expect(response?.payload.error).toBeNull();
    expect(response?.payload.workspace).toMatchObject({
      workspaceDirectory: expect.any(String),
      gitRuntime: { currentBranch: fixture.headRef },
    });
    const workspaceDirectory = response?.payload.workspace?.workspaceDirectory as string;
    expect(readCurrentBranch(workspaceDirectory)).toBe(fixture.headRef);
    expect(existsSync(path.join(workspaceDirectory, fixture.prFileName))).toBe(true);
  } finally {
    await flushTerminalContributionWork();
    rmSync(fixture.tempDir, { recursive: true, force: true });
  }
});

// Worktree-source forwarding for action/refName/worktreeSlug is also covered
// end-to-end against a daemon in workspace-create-worktree-source.e2e.test.ts.

test("failed local create_agent_request does not schedule workspace title generation", async () => {
  vi.useFakeTimers();
  const emitted: SessionOutboundMessage[] = [];
  let generateCalls = 0;
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => emitted.push(message),
    generateWorkspaceName: async () => {
      generateCalls += 1;
      return { title: "Should Not Be Written", branch: null };
    },
  });

  try {
    await session.handleMessage({
      type: "create_agent_request",
      requestId: "req-failed-local-title",
      workspaceId: "ws-repo-running",
      config: { provider: "codex", cwd: REPO_CWD },
      initialPrompt: "This create will fail before an agent exists",
      attachments: [],
    });
    await vi.runAllTimersAsync();

    expect(findByType(emitted, "status")?.payload).toMatchObject({
      status: "agent_create_failed",
      requestId: "req-failed-local-title",
    });
    expect(generateCalls).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

function createAutoNameSession(input: {
  workdir: string;
  logger: pino.Logger;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  generateWorkspaceName: () => Promise<GeneratedWorkspaceName | null>;
  onAutoNameEmitted?: () => void;
}) {
  const projectRegistry = new FileBackedProjectRegistry(
    path.join(input.workdir, "projects.json"),
    asSessionLogger(input.logger),
  );
  const workspaceRegistry = createTestWorkspaceRegistry({
    paseoHome: input.workdir,
    logger: asSessionLogger(input.logger),
  });
  const workspaceGitService = createNoopWorkspaceGitService();
  const providerSnapshotManager = createProviderSnapshotManagerStub().manager;
  const workspaceAutoName = new WorkspaceAutoName({
    agentManager: input.agentManager,
    agentStorage: input.agentStorage,
    workspaceRegistry,
    workspaceGitService,
    projectConfigStore: createTestProjectConfigStore(),
    providerSnapshotManager,
    readDaemonConfig: () => ({ metadataGeneration: { providers: [] } }),
    gitMutation: { notifyGitMutation: async () => {} },
    emitWorkspaceUpdateForCwd: async () => {},
    emitWorkspaceUpdateForWorkspaceId: async () => {
      input.onAutoNameEmitted?.();
    },
    logger: asSessionLogger(input.logger),
    generateWorkspaceName: input.generateWorkspaceName,
  });
  const session = asTestSession(
    new Session({
      workspaceRuntimeStore: createWorkspaceRuntimeStore(),
      messageReceipts: createMessageReceiptsStub(),
      agentMessages: createAgentMessageDeliveryStub(),
      creationService: createTestCreationService(),
      ...createTestProjectConfigResources(),
      clientId: "test-client",
      permissions: OWNER_PERMISSIONS,
      appVersion: null,
      onMessage: vi.fn(),
      logger: asSessionLogger(input.logger),
      downloadTokenStore: asDownloadTokenStore(),
      pushNotifications: asPushNotifications(),
      paseoHome: path.join(input.workdir, "paseo-home"),
      projectIconStore: new ProjectIconStore({ paseoHome: path.join(input.workdir, "paseo-home") }),
      agentManager: input.agentManager,
      agentStorage: input.agentStorage,
      projectRegistry,
      workspaceRegistry,
      scheduleService: asScheduleService(),
      checkoutDiffManager: asCheckoutDiffManager({
        subscribe: async () => ({
          initial: { cwd: input.workdir, files: [], error: null },
          unsubscribe: () => {},
        }),
        scheduleRefreshForCwd: () => {},
        onWorkspaceStateMayHaveChanged: () => {},
        invalidateForge: () => {},
        getMetrics: () => ({
          checkoutDiffTargetCount: 0,
          checkoutDiffSubscriptionCount: 0,
          checkoutDiffWatcherCount: 0,
          checkoutDiffFallbackRefreshTargetCount: 0,
        }),
        dispose: () => {},
      }),
      workspaceGitService,
      workspaceAutoName,
      daemonConfigStore: asDaemonConfigStore({
        get: () => ({ mcp: { injectIntoAgents: false }, providers: {} }),
        onChange: () => () => {},
      }),
      mcpBaseUrl: null,
      stt: null,
      tts: null,
      providerSnapshotManager,
      terminalManager: null,
    }),
  );
  return { session, projectRegistry, workspaceRegistry };
}

test("create_agent_request preserves an explicit first-agent title equal to the prompt title when auto-name lands late", async () => {
  const workdir = mkdtempSync(path.join(tmpdir(), "paseo-explicit-title-late-auto-name-"));
  const errors: string[] = [];
  const logger = pino({ level: "error" }, { write: (entry) => errors.push(entry) });
  const agentStorage = new AgentStorage(path.join(workdir, "agents"), asSessionLogger(logger));
  const agentManager = new AgentManager({
    clients: { codex: new CreateAgentTestClient() },
    registry: agentStorage,
    logger: asSessionLogger(logger),
    idFactory: () => "00000000-0000-4000-8000-000000000557",
  });
  try {
    const cwd = path.join(workdir, "repo");
    mkdirSync(cwd, { recursive: true });
    const settled = deferred<void>();
    const { session, workspaceRegistry } = createAutoNameSession({
      workdir,
      logger,
      agentManager,
      agentStorage,
      generateWorkspaceName: async () => ({ title: "Generated login fix", branch: null }),
      onAutoNameEmitted: () => settled.resolve(),
    });

    await session.handleMessage({
      type: "create_agent_request",
      requestId: "req-explicit-title-late-auto-name",
      config: { provider: "codex", cwd, title: "Fix login bug" },
      initialPrompt: "Fix login bug",
      attachments: [],
    });
    await settled.promise;

    const [createdAgent] = agentManager.listAgents();
    expect(createdAgent).toBeDefined();
    await expect(workspaceRegistry.get(createdAgent!.workspaceId!)).resolves.toMatchObject({
      title: "Generated login fix",
    });
    expect((await agentStorage.get(createdAgent!.id))?.title).toBe("Fix login bug");
  } finally {
    await agentManager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
  await agentManager.flush();
  expect(errors).toEqual([]);
});
test("late auto-naming only propagates the generated title to the first agent", async () => {
  vi.useFakeTimers();
  const workdir = mkdtempSync(path.join(tmpdir(), "paseo-late-auto-name-first-agent-"));
  const errors: string[] = [];
  const logger = pino({ level: "error" }, { write: (entry) => errors.push(entry) });
  const agentStorage = new AgentStorage(path.join(workdir, "agents"), asSessionLogger(logger));
  let nextAgentId = 558;
  const agentManager = new AgentManager({
    clients: { codex: new CreateAgentTestClient() },
    registry: agentStorage,
    logger: asSessionLogger(logger),
    idFactory: () => `00000000-0000-4000-8000-000000000${nextAgentId++}`,
  });
  try {
    const cwd = path.join(workdir, "repo");
    mkdirSync(cwd, { recursive: true });
    const settled = deferred<void>();
    const { session } = createAutoNameSession({
      workdir,
      logger,
      agentManager,
      agentStorage,
      generateWorkspaceName: async () => ({ title: "Generated login fix", branch: null }),
      onAutoNameEmitted: () => settled.resolve(),
    });

    await session.handleMessage({
      type: "create_agent_request",
      requestId: "req-first-agent",
      config: { provider: "codex", cwd },
      initialPrompt: "Fix login bug",
      attachments: [],
    });
    const [firstAgent] = agentManager.listAgents();
    expect(firstAgent?.workspaceId).toBeTruthy();
    await session.handleMessage({
      type: "create_agent_request",
      requestId: "req-second-agent",
      workspaceId: firstAgent!.workspaceId!,
      config: { provider: "codex", cwd },
      initialPrompt: "Fix login bug",
      attachments: [],
    });
    await vi.runAllTimersAsync();
    await settled.promise;

    const agents = agentManager.listAgents();
    expect(agents).toHaveLength(2);
    const secondAgent = agents.find((agent) => agent.id !== firstAgent!.id);
    expect(secondAgent).toBeDefined();
    expect((await agentStorage.get(firstAgent!.id))?.title).toBe("Generated login fix");
    expect((await agentStorage.get(secondAgent!.id))?.title).toBe("Fix login bug");
  } finally {
    await agentManager.flush();
    vi.useRealTimers();
    rmSync(workdir, { recursive: true, force: true });
  }
  await agentManager.flush();
  expect(errors).toEqual([]);
});

test("workspace auto-name keeps a manual title written before the scheduled title lands", async () => {
  vi.useFakeTimers();
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-manual-title",
    projectId: "proj-manual-title",
    cwd: REPO_CWD,
    kind: "directory",
    displayName: "repo",
    title: "Fix login bug",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const stored = new Map([[workspace.workspaceId, workspace]]);
  const emittedWorkspaceIds: string[] = [];
  const workspaceAutoName = new WorkspaceAutoName({
    agentManager: asAgentManager({}),
    workspaceRegistry: {
      update: async (workspaceId, updater) => {
        const current = stored.get(workspaceId);
        if (!current) return null;
        const updated = updater(current);
        stored.set(workspaceId, updated);
        return updated;
      },
    },
    workspaceGitService: createNoopWorkspaceGitService(),
    providerSnapshotManager: createProviderSnapshotManagerStub().manager,
    projectConfigStore: createTestProjectConfigStore(),
    readDaemonConfig: () => ({ metadataGeneration: { providers: [] } }),
    gitMutation: { notifyGitMutation: async () => {} },
    emitWorkspaceUpdateForCwd: async () => {},
    emitWorkspaceUpdateForWorkspaceId: async (workspaceId) => {
      emittedWorkspaceIds.push(workspaceId);
    },
    logger: asSessionLogger(createTestLogger()),
    generateWorkspaceName: async () => ({ title: "Generated login fix", branch: null }),
  });

  try {
    workspaceAutoName.scheduleForDirectory({
      workspaceId: workspace.workspaceId,
      cwd: workspace.cwd,
      firstAgentContext: { prompt: "Fix login bug" },
    });
    stored.set(workspace.workspaceId, {
      ...workspace,
      title: "User rename",
      updatedAt: "2026-03-01T12:01:00.000Z",
    });
    await vi.runAllTimersAsync();

    expect(stored.get(workspace.workspaceId)?.title).toBe("User rename");
    expect(emittedWorkspaceIds).toEqual([workspace.workspaceId]);
  } finally {
    vi.useRealTimers();
  }
});

test("workspace auto-name replaces the unchanged prompt title", async () => {
  vi.useFakeTimers();
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-prompt-title",
    projectId: "proj-prompt-title",
    cwd: REPO_CWD,
    kind: "directory",
    displayName: "repo",
    title: "Fix login bug",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const stored = new Map([[workspace.workspaceId, workspace]]);
  const workspaceAutoName = new WorkspaceAutoName({
    agentManager: asAgentManager({}),
    workspaceRegistry: {
      update: async (workspaceId, updater) => {
        const current = stored.get(workspaceId);
        if (!current) return null;
        const updated = updater(current);
        stored.set(workspaceId, updated);
        return updated;
      },
    },
    workspaceGitService: createNoopWorkspaceGitService(),
    providerSnapshotManager: createProviderSnapshotManagerStub().manager,
    projectConfigStore: createTestProjectConfigStore(),
    readDaemonConfig: () => ({ metadataGeneration: { providers: [] } }),
    gitMutation: { notifyGitMutation: async () => {} },
    emitWorkspaceUpdateForCwd: async () => {},
    emitWorkspaceUpdateForWorkspaceId: async () => {},
    logger: asSessionLogger(createTestLogger()),
    generateWorkspaceName: async () => ({ title: "Generated login fix", branch: null }),
  });

  try {
    workspaceAutoName.scheduleForDirectory({
      workspaceId: workspace.workspaceId,
      cwd: workspace.cwd,
      firstAgentContext: { prompt: "Fix login bug" },
    });
    await vi.runAllTimersAsync();

    expect(stored.get(workspace.workspaceId)?.title).toBe("Generated login fix");
  } finally {
    vi.useRealTimers();
  }
});

test("workspace auto-name uses the backing root for a nested worktree", async () => {
  vi.useFakeTimers();
  const tempDir = realpathSync(mkdtempSync(path.join(tmpdir(), "workspace-auto-name-rejected-")));
  const repoDir = path.join(tempDir, "repo");
  mkdirSync(repoDir);
  execFileSync("git", ["init", repoDir], { stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@getpaseo.local"], {
    cwd: repoDir,
    stdio: "pipe",
  });
  execFileSync("git", ["config", "user.name", "Paseo Test"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: repoDir, stdio: "pipe" });
  writeFileSync(path.join(repoDir, "README.md"), "hello\n");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["branch", "-M", "placeholder-branch"], { cwd: repoDir, stdio: "pipe" });
  await writePaseoWorktreeMetadata(repoDir, { baseRefName: "main" });
  await writePaseoWorktreeFirstAgentBranchAutoNameMetadata(repoDir, {
    placeholderBranchName: "placeholder-branch",
  });
  const workspaceCwd = path.join(repoDir, "packages", "app");
  mkdirSync(workspaceCwd, { recursive: true });

  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-rejected-branch-title",
    projectId: "proj-rejected-branch-title",
    cwd: workspaceCwd,
    kind: "worktree",
    displayName: "Fix checkout title",
    title: "Fix checkout title",
    branch: "placeholder-branch",
    worktreeRoot: repoDir,
    isPaseoOwnedWorktree: true,
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const stored = new Map([[workspace.workspaceId, workspace]]);
  let generateCalls = 0;
  const gitMutations: string[] = [];
  const emittedCwds: string[] = [];
  const workspaceAutoName = new WorkspaceAutoName({
    agentManager: asAgentManager({}),
    workspaceRegistry: {
      update: async (workspaceId, updater) => {
        const current = stored.get(workspaceId);
        if (!current) return null;
        const updated = updater(current);
        stored.set(workspaceId, updated);
        return updated;
      },
    },
    workspaceGitService: createNoopWorkspaceGitService(),
    providerSnapshotManager: createProviderSnapshotManagerStub().manager,
    projectConfigStore: createTestProjectConfigStore(),
    readDaemonConfig: () => ({ metadataGeneration: { providers: [] } }),
    gitMutation: {
      notifyGitMutation: async (_cwd, reason) => {
        gitMutations.push(reason);
      },
    },
    emitWorkspaceUpdateForCwd: async (cwd) => {
      emittedCwds.push(cwd);
    },
    emitWorkspaceUpdateForWorkspaceId: async () => {},
    logger: asSessionLogger(createTestLogger()),
    generateWorkspaceName: async () => {
      generateCalls += 1;
      return { title: "Generated Invalid Branch Title", branch: "Invalid Branch Name" };
    },
  });

  try {
    workspaceAutoName.scheduleForWorktree({
      workspace,
      firstAgentContext: { prompt: "Fix checkout title" },
    });
    await vi.runAllTimersAsync();
    await vi.waitFor(() => expect(emittedCwds).toEqual([workspaceCwd]));

    expect(generateCalls).toBe(1);
    expect(stored.get(workspace.workspaceId)).toMatchObject({
      title: "Generated Invalid Branch Title",
      branch: "placeholder-branch",
    });
    expect(
      execFileSync("git", ["branch", "--show-current"], { cwd: repoDir, stdio: "pipe" })
        .toString()
        .trim(),
    ).toBe("placeholder-branch");
    expect(await readPaseoWorktreeMetadata(repoDir)).toMatchObject({
      version: 2,
      firstAgentBranchAutoName: {
        status: "attempted",
        placeholderBranchName: "placeholder-branch",
      },
    });
    expect(gitMutations).toEqual([]);
    expect(emittedCwds).toEqual([workspaceCwd]);
  } finally {
    vi.useRealTimers();
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// Phase 7: branch is a git fact derived per-descriptor from each workspace's own
// live git snapshot, and reconciliation re-persists `branch` per workspace from
// its own cwd. handleCheckoutRenameBranchRequest renames the git branch and
// re-emits, but performs NO denormalized cwd → ids branch write of its own — it
// never resolves which workspaces share the cwd to rewrite a cached branch.
test("checkout.rename_branch.request renames the branch without a denormalized branch write", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const renameCalls: Array<{ cwd: string; newName: string }> = [];
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => emitted.push(message),
    renameCurrentBranch: async (cwd: string, newName: string) => {
      renameCalls.push({ cwd, newName });
      return { previousBranch: "feature/old-name", currentBranch: newName };
    },
  });

  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-worktree-rename",
    projectId: "proj-rename",
    cwd: REPO_CWD,
    kind: "worktree",
    displayName: "Refactor auth flow",
    branch: "feature/old-name",
    title: "Refactor auth flow",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });

  const workspaces = new Map([[workspace.workspaceId, workspace]]);
  const upsertedRecords: Array<typeof workspace> = [];
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());
  session.workspaceRegistry.get = async (id: string) => workspaces.get(id) ?? null;
  session.workspaceRegistry.upsert = async (record: unknown) => {
    const parsed = record as typeof workspace;
    upsertedRecords.push(parsed);
    workspaces.set(parsed.workspaceId, parsed);
  };

  await session.handleMessage({
    type: "checkout.rename_branch.request",
    cwd: REPO_CWD,
    branch: "feature/new-name",
    requestId: "req-rename-k3",
  });

  expect(renameCalls).toEqual([{ cwd: REPO_CWD, newName: "feature/new-name" }]);

  const response = findByType(emitted, "checkout.rename_branch.response");
  expect(response?.payload).toMatchObject({
    success: true,
    currentBranch: "feature/new-name",
    requestId: "req-rename-k3",
  });

  // Phase 7: the handler performs no denormalized branch write of its own; the
  // record is left for per-descriptor derivation and reconciliation to update.
  expect(upsertedRecords).toEqual([]);
  const persisted = workspaces.get(workspace.workspaceId);
  expect(persisted?.displayName).toBe("Refactor auth flow");
  expect(persisted?.title).toBe("Refactor auth flow");
});

test("workspace creation includes inline image count in the naming context", async () => {
  const generateWorkspaceName = vi.fn(async () => null);
  const session = createSessionForWorkspaceTests({ generateWorkspaceName });
  await session.handleMessage({
    type: "workspace.create.request",
    requestId: "create-with-screenshot",
    source: { kind: "directory", path: REPO_CWD },
    agent: {
      config: { cwd: REPO_CWD, provider: "codex" },
      initialPrompt: "",
      images: [{ mimeType: "image/png", data: "c2NyZWVuc2hvdA==" }],
    },
  });
  await expect
    .poll(() => generateWorkspaceName.mock.calls)
    .toContainEqual([
      expect.objectContaining({ firstAgentContext: expect.objectContaining({ imageCount: 1 }) }),
    ]);
});

test("workspace.create.response persists the first prompt as the initial title", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const workspaces = new Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>();
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => emitted.push(message),
    workspaceRegistry: {
      initialize: async () => {},
      hasPersistedState: async () => true,
      listActive: async function () {
        return (await this.listAll()).filter((record) => !record.archivedAt);
      },
      ...workspaceReadsFromListAll,
      listAll: async () => Array.from(workspaces.values()),
      get: async (workspaceId: string) => workspaces.get(workspaceId) ?? null,
      upsert: async (workspace) => {
        workspaces.set(workspace.workspaceId, workspace);
      },
      archive: async () => {},
      remove: async () => {},
    },
  });
  session.listAgentPayloads = async () => [];

  await session.handleMessage({
    type: "workspace.create.request",
    requestId: "req-create-first-prompt",
    source: { kind: "directory", path: REPO_CWD },
    firstAgentContext: {
      prompt: "Add retries to the payments flow\nwith exponential backoff",
    },
  });

  const response = findByType(emitted, "workspace.create.response");
  expect(response?.payload.error).toBeNull();
  expect(response?.payload.workspace?.title).toBe("Add retries to the payments flow");
  expect(response?.payload.workspace?.name).toBe("Add retries to the payments flow");

  const workspaceId = response?.payload.workspace?.id;
  expect(workspaceId).toBeDefined();
  const persisted = await session.workspaceRegistry.get(workspaceId as string);
  expect(persisted?.title).toBe("Add retries to the payments flow");
  expect(filterByType(emitted, "workspace_update")).toHaveLength(1);
});

test("workspace create emits through a matching workspace subscription", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const workspaces = new Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>();
  let mutationListener: ((mutation: WorkspaceMutation) => void | Promise<void>) | null = null;
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => emitted.push(message),
    workspaceRegistry: {
      initialize: async () => {},
      hasPersistedState: async () => true,
      listActive: async function () {
        return (await this.listAll()).filter((record) => !record.archivedAt);
      },
      ...workspaceReadsFromListAll,
      listAll: async () => Array.from(workspaces.values()),
      get: async (workspaceId) => workspaces.get(workspaceId) ?? null,
      peekSync: (workspaceId) => workspaces.get(workspaceId) ?? null,
      upsert: async (workspace, context) => {
        workspaces.set(workspace.workspaceId, workspace);
        await mutationListener?.({
          kind: "upsert",
          workspaceId: workspace.workspaceId,
          workspace,
          expectsInitialAgent: context?.expectsInitialAgent,
        });
      },
      archive: async () => {},
      remove: async () => {},
      subscribeToMutations: (listener) => {
        mutationListener = listener;
        return () => {
          mutationListener = null;
        };
      },
    },
  });
  session.listAgentPayloads = async () => [];

  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "req-subscribe-create-match",
    filter: { query: "Implement" },
    subscribe: { subscriptionId: "sub-create-match" },
  });
  emitted.length = 0;
  await session.handleMessage({
    type: "workspace.create.request",
    requestId: "req-create-match",
    source: { kind: "directory", path: REPO_CWD },
    firstAgentContext: { prompt: "Implement the requested change" },
  });

  const statuses = filterByType(emitted, "workspace_update").flatMap((message) =>
    message.payload.kind === "upsert" ? [message.payload.workspace.status] : [],
  );
  expect(statuses).toContain("running");
  expect(statuses).not.toContain("done");
});

test("workspace create stays out of a non-matching workspace subscription", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const workspaces = new Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>();
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => emitted.push(message),
    workspaceRegistry: {
      initialize: async () => {},
      hasPersistedState: async () => true,
      listActive: async function () {
        return (await this.listAll()).filter((record) => !record.archivedAt);
      },
      ...workspaceReadsFromListAll,
      listAll: async () => Array.from(workspaces.values()),
      get: async (workspaceId) => workspaces.get(workspaceId) ?? null,
      peekSync: (workspaceId) => workspaces.get(workspaceId) ?? null,
      upsert: async (workspace) => {
        workspaces.set(workspace.workspaceId, workspace);
      },
      archive: async () => {},
      remove: async () => {},
    },
  });
  session.listAgentPayloads = async () => [];

  await session.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "req-subscribe-create-filtered",
    filter: { query: "definitely-not-this-workspace" },
    subscribe: { subscriptionId: "sub-create-filtered" },
  });
  emitted.length = 0;
  await session.handleMessage({
    type: "workspace.create.request",
    requestId: "req-create-filtered",
    source: { kind: "directory", path: REPO_CWD },
  });

  expect(filterByType(emitted, "workspace_update")).toEqual([]);
});

test("workspace.create.request attaches a directory workspace to its explicit active project", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const projects = new Map([
    [
      "prj_explicit",
      createPersistedProjectRecord({
        projectId: "prj_explicit",
        rootPath: path.join(REPO_CWD, "unrelated"),
        kind: "non_git",
        displayName: "unrelated",
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-01T00:00:00.000Z",
      }),
    ],
  ]);
  const workspaces = new Map<string, PersistedWorkspaceRecord>();
  const session = createSessionForWorkspaceTests({ onMessage: (message) => emitted.push(message) });
  session.projectRegistry.get = async (projectId: string) => projects.get(projectId) ?? null;
  session.workspaceRegistry.upsert = async (record: unknown) => {
    const workspace = record as PersistedWorkspaceRecord;
    workspaces.set(workspace.workspaceId, workspace);
  };
  session.workspaceRegistry.get = async (workspaceId: string) =>
    workspaces.get(workspaceId) ?? null;

  await session.handleMessage({
    type: "workspace.create.request",
    requestId: "req-explicit-project",
    source: { kind: "directory", path: REPO_CWD, projectId: "prj_explicit" },
  });

  const response = findByType(emitted, "workspace.create.response");
  expect(response?.payload).toMatchObject({
    requestId: "req-explicit-project",
    error: null,
    workspace: { projectId: "prj_explicit" },
  });
  const workspaceId = response?.payload.workspace?.id;
  expect(workspaceId).toEqual(expect.any(String));
  expect(workspaces.get(workspaceId as string)).toMatchObject({
    cwd: REPO_CWD,
    projectId: "prj_explicit",
  });
});

test("workspace.create.request with background persists a hidden workspace that only opted-in listings show", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const workspaces = new Map<string, PersistedWorkspaceRecord>();
  const session = createSessionForWorkspaceTests({ onMessage: (message) => emitted.push(message) });
  session.workspaceRegistry.upsert = async (record: unknown) => {
    const workspace = record as PersistedWorkspaceRecord;
    workspaces.set(workspace.workspaceId, workspace);
  };
  session.workspaceRegistry.get = async (workspaceId: string) =>
    workspaces.get(workspaceId) ?? null;
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () =>
    Array.from(workspaces.values());

  await session.handleMessage({
    type: "workspace.create.request",
    requestId: "req-background-workspace",
    background: true,
    source: { kind: "directory", path: REPO_CWD },
  });

  const response = findByType(emitted, "workspace.create.response");
  expect(response?.payload).toMatchObject({
    requestId: "req-background-workspace",
    error: null,
    workspace: { background: true },
  });
  const workspaceId = response?.payload.workspace?.id as string;
  expect(workspaces.get(workspaceId)?.background).toBe(true);
  // No subscription exists, and the legacy causal update stays quiet for a hidden workspace.
  expect(filterByType(emitted, "workspace_update")).toEqual([]);

  const hidden = await session.listFetchWorkspacesEntries({
    type: "fetch_workspaces_request",
    requestId: "req-list-hidden",
  });
  expect(hidden.entries).toEqual([]);

  const shown = await session.listFetchWorkspacesEntries({
    type: "fetch_workspaces_request",
    requestId: "req-list-shown",
    filter: { includeBackground: true },
  });
  expect(shown.entries.map((entry) => [entry.id, entry.background])).toEqual([[workspaceId, true]]);
});

test("workspace.create.request reports an unknown explicit project", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests({ onMessage: (message) => emitted.push(message) });

  await session.handleMessage({
    type: "workspace.create.request",
    requestId: "req-unknown-project",
    source: { kind: "directory", path: REPO_CWD, projectId: "prj_missing" },
  });

  expect(findByType(emitted, "workspace.create.response")?.payload).toMatchObject({
    requestId: "req-unknown-project",
    workspace: null,
    errorCode: "unknown_project",
  });
});

test("workspace.create.request reports an archived explicit project", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const archivedProject = createPersistedProjectRecord({
    projectId: "prj_archived",
    rootPath: path.join(REPO_CWD, "unrelated"),
    kind: "non_git",
    displayName: "unrelated",
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    archivedAt: "2026-03-02T00:00:00.000Z",
  });
  const session = createSessionForWorkspaceTests({ onMessage: (message) => emitted.push(message) });
  session.projectRegistry.get = async (projectId: string) =>
    projectId === archivedProject.projectId ? archivedProject : null;

  await session.handleMessage({
    type: "workspace.create.request",
    requestId: "req-archived-project",
    source: { kind: "directory", path: REPO_CWD, projectId: "prj_archived" },
  });

  expect(findByType(emitted, "workspace.create.response")?.payload).toMatchObject({
    requestId: "req-archived-project",
    workspace: null,
    errorCode: "archived_project",
  });
});

test.each(["failed", "blocked"] as const)(
  "workspace setup %s catches up from an existing directory cursor after releasing observation",
  async (status) => {
    const emitted: SessionOutboundMessage[] = [];
    const session = createSessionForWorkspaceTests({
      onMessage: (message) => emitted.push(message),
    });
    const source = {};
    const capabilities = {
      [CLIENT_CAPS.ownedSubscriptions]: true,
      [CLIENT_CAPS.workspaceSetupObservation]: true,
    };
    session.updateClientCapabilities(capabilities, source);
    await session.handleMessage(
      { type: "fetch_workspaces_request", requestId: "before-setup", subscribe: {}, sync: {} },
      source,
    );
    const initial = findByType(emitted, "fetch_workspaces_response")!.payload;
    expect(initial.entries).toEqual([
      expect.objectContaining({ id: "ws-repo-running", setupStatus: null }),
    ]);
    expect(initial.sync?.mode).toBe("snapshot");
    await session.handleMessage(
      {
        type: "subscription.release.request",
        requestId: "release-directory",
        subscriptionId: initial.subscriptionId,
      },
      source,
    );
    emitted.length = 0;
    session.publish({
      type: "workspace_setup_progress",
      payload: {
        workspaceId: "ws-repo-running",
        status,
        error: status === "failed" ? "setup failed" : null,
        detail: {
          type: "worktree_setup",
          worktreePath: REPO_CWD,
          branchName: "main",
          log: "output never requested",
          commands: [],
        },
      },
    });
    await flushWorkspaceUpdateBackgroundWork();
    expect(emitted).toEqual([]);
    const reconnectSource = {};
    session.updateClientCapabilities(capabilities, reconnectSource);
    await session.handleMessage(
      {
        type: "fetch_workspaces_request",
        requestId: "catch-up-setup",
        subscribe: {},
        sync: { generation: initial.sync!.generation, afterSeq: initial.sync!.headSeq },
      },
      reconnectSource,
    );
    const caughtUp = findByType(emitted, "fetch_workspaces_response")!.payload;
    expect(caughtUp.sync?.mode).toBe("changes");
    expect(caughtUp.entries).toEqual([
      expect.objectContaining({ id: "ws-repo-running", setupStatus: status }),
    ]);
    expect(caughtUp.entries[0].syncSeq).toBeGreaterThan(initial.sync!.headSeq);
    expect(filterByType(emitted, "workspace_setup_progress")).toEqual([]);
    emitted.length = 0;
    await session.handleMessage(
      {
        type: "fetch_workspaces_request",
        requestId: "after-catch-up",
        sync: { generation: caughtUp.sync!.generation, afterSeq: caughtUp.sync!.headSeq },
      },
      reconnectSource,
    );
    expect(findByType(emitted, "fetch_workspaces_response")!.payload.entries).toEqual([]);
  },
);

// Diagnostic reproduction: PR status on workspace descriptors must survive a
// session teardown (client reconnect after the 90s grace, or any routed-session
// disconnect) when the daemon already observed it.
test("workspace PR status survives session cleanup and reconnect", async () => {
  const cwd = path.resolve("/tmp/repro-pr-repo");
  const nowIso = new Date().toISOString();
  const project = createPersistedProjectRecord({
    projectId: "proj-repro",
    rootPath: cwd,
    kind: "git",
    displayName: "repro",
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-repro",
    projectId: project.projectId,
    cwd,
    kind: "worktree",
    isPaseoOwnedWorktree: false,
    mainRepoRoot: null,
    displayName: "repro",
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  const projectRegistry: SessionOptions["projectRegistry"] = {
    initialize: async () => {},
    existsOnDisk: async () => true,
    list: async () => [project],
    get: async (id) => (id === project.projectId ? project : null),
    getOrCreateActiveByRoot: async () => project,
    upsert: async () => {},
    archive: async () => {},
    remove: async () => {},
  };
  const workspaceRegistry: SessionOptions["workspaceRegistry"] = {
    initialize: async () => {},
    hasPersistedState: async () => true,
    listActive: async function () {
      return (await this.listAll()).filter((record) => !record.archivedAt);
    },
    ...workspaceReadsFromListAll,
    listAll: async () => [workspace],
    get: async (id) => (id === workspace.workspaceId ? workspace : null),
    update: async (id, updater) => (id === workspace.workspaceId ? updater(workspace) : null),
    upsert: async () => {},
    archive: async () => {},
    remove: async () => {},
  };

  const checkoutStatus: CheckoutStatusGit = {
    isGit: true,
    repoRoot: cwd,
    mainRepoRoot: null,
    currentBranch: "feature",
    isDirty: false,
    baseRef: "main",
    aheadBehind: { ahead: 0, behind: 0 },
    aheadOfOrigin: 0,
    behindOfOrigin: 0,
    hasRemote: true,
    remoteUrl: "https://github.com/acme/repo.git",
    isPaseoOwnedWorktree: false,
  };
  const facts: CheckoutSnapshotFacts = {
    isGit: true,
    worktreeRoot: cwd,
    currentBranch: "feature",
    remoteUrl: "https://github.com/acme/repo.git",
    absoluteGitDir: path.join(cwd, ".git"),
    gitCommonDir: path.join(cwd, ".git"),
    paseoWorktree: { isPaseoOwnedWorktree: false },
    storedBaseRef: null,
    resolvedBaseRef: "main",
    mainRepoRoot: null,
    comparisonBaseRef: null,
    branchRemoteName: "origin",
    branchMergeRef: "refs/heads/feature",
    fetchRemotes: ["origin"],
    upstreamStatus: { state: "none" },
    pushTarget: null,
    pullRequestLookupTarget: { headRef: "feature" },
  };
  const pullRequestStatus = {
    url: "https://github.com/acme/repo/pull/123",
    title: "Merged feature",
    state: "merged" as const,
    baseRefName: "main",
    headRefName: "feature",
    isMerged: true,
    checksStatus: "success" as const,
  };
  const githubStub = {
    listPullRequests: async () => [],
    listIssues: async () => [],
    searchIssuesAndPrs: async () => ({
      items: [],
      featuresEnabled: true,
      githubFeaturesEnabled: true,
    }),
    getPullRequest: async () => {
      throw new Error("unused");
    },
    getPullRequestHeadRef: async () => "feature",
    getPullRequestCheckoutTarget: async () => {
      throw new Error("unused");
    },
    getCurrentPullRequestStatus: async () => pullRequestStatus,
    createPullRequest: async () => ({ url: "https://github.com/acme/repo/pull/1", number: 1 }),
    mergePullRequest: async () => ({ success: true }),
    isAuthenticated: async () => true,
    authProbeCanThrow: true,
    invalidate: () => {},
  } as unknown as ForgeService;
  const gitService = new WorkspaceGitServiceImpl({
    logger: createTestLogger() as unknown as pino.Logger,
    paseoHome: "/tmp/paseo-test",
    deps: {
      subscribe: async () => ({ updateIgnore: async () => {}, unsubscribe: async () => {} }),
      getCheckoutSnapshotFacts: async () => facts,
      getCheckoutRefDerivedState: async (_cwd, f, current) => ({
        ...current,
        upstreamStatus: f.upstreamStatus,
      }),
      getCheckoutStatus: async () => checkoutStatus,
      getCheckoutShortstat: async () => ({ additions: 1, deletions: 0 }),
      getCheckoutWorktreeState: async () => ({
        isDirty: false,
        diffStat: { additions: 1, deletions: 0 },
      }),
      getPullRequestStatus: async () => ({
        status: pullRequestStatus,
        authState: "authenticated",
        featuresEnabled: true,
        githubFeaturesEnabled: true,
      }),
      forgeOverrides: { github: githubStub },
      resolveAbsoluteGitDir: async () => path.join(cwd, ".git"),
      hasOriginRemote: async () => false,
      runGitFetch: async () => ({ changes: [], failures: [] }),
      runGitCommand: async () => ({
        stdout: `${cwd}\n`,
        stderr: "",
        truncated: false,
        exitCode: 0,
        signal: null,
      }),
      getWorkspaceGitSelfHealPhaseMs: () => 30_000,
      createWatcherLivenessCanary: () => ({
        path: "",
        filterEvents: (events) => events,
        verify: async () => {},
      }),
      now: () => new Date(),
    } as never,
  });

  const workspaceRuntimeStore = createWorkspaceRuntimeStore();
  gitService.onSnapshotUpdated((snapshot) => workspaceRuntimeStore.set(snapshot));

  const emitted1: SessionOutboundMessage[] = [];
  const session1 = createSessionForWorkspaceTests({
    onMessage: (m) => emitted1.push(m),
    workspaceGitService: gitService,
    workspaceRuntimeStore,
    projectRegistry,
    workspaceRegistry,
  });
  await session1.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "sub-1",
    subscribe: { subscriptionId: "sub-1" },
  });
  expect(filterByType(emitted1, "rpc_error")).toEqual([]);
  const prUrlFrom = (m: SessionOutboundMessage) =>
    m.type === "workspace_update" && m.payload.kind === "upsert"
      ? (m.payload.workspace.githubRuntime?.pullRequest?.url ?? null)
      : null;
  await vi.waitFor(
    () => {
      expect(emitted1.map(prUrlFrom)).toContain("https://github.com/acme/repo/pull/123");
    },
    { timeout: 5_000 },
  );
  expect(workspaceRuntimeStore.get(cwd)?.forge.pullRequest?.url).toBe(
    "https://github.com/acme/repo/pull/123",
  );

  // Client disconnect past the reconnect grace (or any routed-session drop).
  await session1.cleanup();

  const emitted2: SessionOutboundMessage[] = [];
  const session2 = createSessionForWorkspaceTests({
    onMessage: (m) => emitted2.push(m),
    workspaceGitService: gitService,
    workspaceRuntimeStore,
    projectRegistry,
    workspaceRegistry,
  });
  await session2.handleMessage({
    type: "fetch_workspaces_request",
    requestId: "sub-2",
    subscribe: { subscriptionId: "sub-2" },
  });
  const response = filterByType(emitted2, "fetch_workspaces_response")[0];
  const entry = response?.payload.entries.find((e) => e.id === workspace.workspaceId);
  const reconnectEntryPrUrl = entry?.githubRuntime?.pullRequest?.url;
  try {
    // Expected: the daemon already knew this PR; the reconnecting client should get it back
    // in the directory listing instead of a descriptor with no githubRuntime at all.
    expect(entry?.githubRuntime).toBeDefined();
    expect(reconnectEntryPrUrl).toBe("https://github.com/acme/repo/pull/123");
  } finally {
    await session2.cleanup();
    await gitService.dispose();
  }
});

test("path archive of an archived exact child leaves its active parent untouched", async () => {
  const now = "2026-03-30T15:00:00.000Z";
  const root = mkdtempSync(path.join(tmpdir(), "archive-exact-child-"));
  const childPath = path.join(root, "sub");
  mkdirSync(childPath);
  const parent = createPersistedWorkspaceRecord({
    workspaceId: "parent",
    projectId: "project",
    cwd: root,
    kind: "directory",
    displayName: "parent",
    createdAt: now,
    updatedAt: now,
  });
  const child = createPersistedWorkspaceRecord({
    workspaceId: "child",
    projectId: "project",
    cwd: childPath,
    kind: "directory",
    displayName: "child",
    createdAt: now,
    updatedAt: now,
    archivedAt: now,
  });
  const records = [parent, child];
  const archivedAgents: string[] = [];
  const archivedWorkspaces: string[] = [];
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests({
    onMessage: (message) => emitted.push(message),
    agentManager: {
      listAgents: () => [
        makeManagedAgent({
          id: "parent-agent",
          cwd: root,
          workspaceId: parent.workspaceId,
          lifecycle: "idle",
          updatedAt: now,
        }),
      ],
      archiveAgent: async (id: string) => {
        archivedAgents.push(id);
        return { archivedAt: now };
      },
    },
    workspaceRegistry: {
      initialize: async () => {},
      hasPersistedState: async () => true,
      ...workspaceReadsFromListAll,
      listAll: async () => records,
      listActive: async () => records.filter((record) => !record.archivedAt),
      get: async (id) => records.find((record) => record.workspaceId === id) ?? null,
      upsert: async () => {},
      update: async () => null,
      remove: async () => {},
      archive: async (id) => {
        archivedWorkspaces.push(id);
      },
    },
  });
  try {
    await session.handleMessage({
      type: "paseo_worktree_archive_request",
      requestId: "archive-exact",
      worktreePath: childPath,
    });
    expect(archivedAgents).toEqual([]);
    expect(archivedWorkspaces).toEqual([]);
    expect(parent.archivedAt).toBeNull();
    expect(existsSync(root)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each([
  { name: "snapshot mode", useCursor: false, includeBackground: false },
  { name: "changes mode", useCursor: true, includeBackground: false },
  { name: "changes mode with background workspaces", useCursor: true, includeBackground: true },
])(
  "sequenced workspace subscriptions do not re-send unchanged workspaces after $name",
  async ({ useCursor, includeBackground }) => {
    const emitted: SessionOutboundMessage[] = [];
    const cwd = path.join(tmpdir(), "paseo-sequenced-workspace-baseline");
    const nowIso = new Date().toISOString();
    const foreground = createPersistedWorkspaceRecord({
      workspaceId: "ws-sequenced-fg",
      projectId: "proj-sequenced",
      cwd,
      kind: "local_checkout",
      displayName: "main",
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    const background = createPersistedWorkspaceRecord({
      workspaceId: "ws-sequenced-bg",
      projectId: "proj-sequenced",
      cwd,
      kind: "local_checkout",
      displayName: "bg-worker",
      background: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    const records = [foreground, background];
    const gitListeners: Array<(snapshot: WorkspaceGitRuntimeSnapshot) => void> = [];
    const workspaceGitService = createNoopWorkspaceGitService();
    workspaceGitService.registerWorkspace = (_params, listener) => {
      gitListeners.push(listener);
      return { unsubscribe: () => {} };
    };
    const workspaceRuntimeStore = createWorkspaceRuntimeStore();
    const initialSnapshot = createWorkspaceRuntimeSnapshot(cwd, { git: { currentBranch: "main" } });
    workspaceRuntimeStore.set(initialSnapshot);

    const session = createSessionForWorkspaceTests({
      onMessage: (message) => emitted.push(message),
      workspaceGitService,
      workspaceRuntimeStore,
      workspaceRegistry: {
        initialize: async () => {},
        hasPersistedState: async () => true,
        ...workspaceReadsFromListAll,
        listAll: async () => records,
        listActive: async () => records.filter((record) => !record.archivedAt),
        get: async (id) => records.find((record) => record.workspaceId === id) ?? null,
        upsert: async () => {},
        update: async () => null,
        remove: async () => {},
        archive: async () => {},
      },
    });

    try {
      session.workspaceObservation.touchWorkspace(foreground.workspaceId);
      await session.handleMessage({
        type: "fetch_workspaces_request",
        requestId: "initial",
        includeBackground,
        sync: {},
      });
      const initial = findByType(emitted, "fetch_workspaces_response")?.payload;
      const expectedIds = includeBackground
        ? ["ws-sequenced-fg", "ws-sequenced-bg"]
        : ["ws-sequenced-fg"];
      expect(initial?.entries.map((entry) => entry.id)).toEqual(expectedIds);

      await session.handleMessage({
        type: "fetch_workspaces_request",
        requestId: "subscribed",
        includeBackground,
        sync: useCursor
          ? { generation: initial?.sync?.generation, afterSeq: initial?.sync?.headSeq }
          : {},
        subscribe: { subscriptionId: "sub-sequenced" },
      });
      const subscribed = filterByType(emitted, "fetch_workspaces_response").at(-1)?.payload;
      expect(subscribed?.entries).toHaveLength(useCursor ? 0 : expectedIds.length);
      expect(subscribed?.sync?.mode).toBe(useCursor ? "changes" : "snapshot");
      // Even in changes mode, git observers must be registered for the client's visible workspaces.
      expect(gitListeners).toHaveLength(1);

      // An unchanged git snapshot arriving on the observed checkout must emit zero workspace_updates.
      gitListeners[0]?.(initialSnapshot);
      await flushWorkspaceUpdateBackgroundWork();
      expect(filterByType(emitted, "workspace_update")).toEqual([]);

      // When the background workspace is archived, a foreground-only subscription must not
      // receive a spurious remove; an includeBackground subscription must receive it.
      records[1] = { ...background, archivedAt: "2026-03-02T12:00:00.000Z" };
      await session.emitWorkspaceUpdatesForExternalWorkspaceIds([background.workspaceId]);
      const bgUpdates = filterByType(emitted, "workspace_update");
      if (includeBackground) {
        expect(bgUpdates).toHaveLength(1);
        expect(bgUpdates[0]?.payload).toMatchObject({ kind: "remove", id: background.workspaceId });
      } else {
        expect(bgUpdates).toEqual([]);
      }

      // A genuine git branch change must still emit an update for the visible workspace.
      const changedSnapshot = createWorkspaceRuntimeSnapshot(cwd, {
        git: { currentBranch: "feature/real-change" },
      });
      workspaceRuntimeStore.set(changedSnapshot);
      gitListeners[0]?.(changedSnapshot);
      await vi.waitFor(() => {
        const upserts = filterByType(emitted, "workspace_update").filter(
          (msg) => msg.payload.kind === "upsert",
        );
        expect(upserts).toHaveLength(1);
      });
      expect(
        filterByType(emitted, "workspace_update").find((msg) => msg.payload.kind === "upsert")
          ?.payload,
      ).toMatchObject({
        kind: "upsert",
        workspace: {
          id: foreground.workspaceId,
          gitRuntime: { currentBranch: "feature/real-change" },
        },
      });
    } finally {
      await session.cleanup();
    }
  },
);

test("interactive RPC reply is not head-of-line blocked by a 200-workspace update burst", async () => {
  const { ChunkedTransport } = await import("@getpaseo/protocol/chunked-transport");
  const cwd = path.join(tmpdir(), "paseo-200-ws-burst");
  const records = Array.from({ length: 200 }, (_, index) =>
    createPersistedWorkspaceRecord({
      workspaceId: `ws-burst-${index}`,
      projectId: "proj-burst",
      cwd,
      kind: "local_checkout",
      displayName: `ws-${index}`,
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
  );
  const workspaceRuntimeStore = createWorkspaceRuntimeStore();
  workspaceRuntimeStore.set(
    createWorkspaceRuntimeSnapshot(cwd, { git: { currentBranch: "main" } }),
  );

  const deliveredTypes: string[] = [];
  let holdFirstBurstFrame = false;
  let releaseFirstBurstFrame: (() => void) | null = null;
  let notifyFirstBurstFrameStarted: (() => void) | null = null;
  const firstBurstFrameStarted = new Promise<void>((resolve) => {
    notifyFirstBurstFrameStarted = resolve;
  });
  const transport = new ChunkedTransport({
    frameBytes: 1024 * 1024,
    send: async (frame) => {
      const parsed = JSON.parse(String(frame)) as SessionOutboundMessage;
      if (holdFirstBurstFrame && parsed.type === "workspace_update") {
        holdFirstBurstFrame = false;
        notifyFirstBurstFrameStarted?.();
        await new Promise<void>((resolve) => {
          releaseFirstBurstFrame = resolve;
        });
      }
      deliveredTypes.push(parsed.type);
    },
    deliver: () => {},
  });
  const socket = {};
  const session = createSessionForWorkspaceTests({
    onMessage: () => {},
    onMessageToSource: async (_source, message) => {
      await transport.send(JSON.stringify(message), { waitForDrain: true });
    },
    workspaceRuntimeStore,
    workspaceRegistry: {
      initialize: async () => {},
      hasPersistedState: async () => true,
      ...workspaceReadsFromListAll,
      listAll: async () => records,
      listActive: async () => records,
      get: async (id) => records.find((record) => record.workspaceId === id) ?? null,
      upsert: async () => {},
      update: async () => null,
      remove: async () => {},
      archive: async () => {},
    },
  });

  try {
    session.delivery.attach(socket, true);
    await session.handleMessage(
      {
        type: "fetch_workspaces_request",
        requestId: "sub-burst",
        sync: {},
        subscribe: {},
      },
      socket,
    );
    deliveredTypes.length = 0;

    // Trigger a genuine 200-workspace update burst (e.g. branch change on a shared checkout).
    workspaceRuntimeStore.set(
      createWorkspaceRuntimeSnapshot(cwd, { git: { currentBranch: "feature/burst" } }),
    );
    holdFirstBurstFrame = true;
    const burstDone = session.emitWorkspaceUpdatesForExternalWorkspaceIds(
      records.map((record) => record.workspaceId),
    );

    // While the first burst frame is draining on the transport, send an interactive RPC
    // on the same socket. Then release the transport drain and let everything finish.
    await firstBurstFrameStarted;
    const interactiveRpc = session.handleMessage(
      {
        type: "fetch_agents_request",
        requestId: "interactive-rpc",
        scope: "active",
      },
      socket,
    );
    await interactiveRpc;
    releaseFirstBurstFrame?.();
    await burstDone;
    await vi.waitFor(() => {
      expect(deliveredTypes.length).toBe(201);
    });

    const replyIndex = deliveredTypes.indexOf("fetch_agents_response");
    const updateCount = deliveredTypes.filter((type) => type === "workspace_update").length;
    expect(updateCount).toBe(200);
    expect(replyIndex).toBeGreaterThanOrEqual(0);
    // The interactive RPC reply must interleave near the front of the burst rather than
    // waiting behind all 200 workspace_update frames.
    expect(replyIndex).toBeLessThan(20);
  } finally {
    releaseFirstBurstFrame?.();
    await session.cleanup();
  }
});

test("overlapping rapid workspace updates coalesce instead of rebuilding descriptors for every trigger", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const cwd = path.join(tmpdir(), "paseo-coalesced-burst");
  const records = Array.from({ length: 20 }, (_, index) =>
    createPersistedWorkspaceRecord({
      workspaceId: `ws-coal-${index}`,
      projectId: "proj-coal",
      cwd,
      kind: "local_checkout",
      displayName: `ws-${index}`,
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
  );
  const workspaceRuntimeStore = createWorkspaceRuntimeStore();
  workspaceRuntimeStore.set(createWorkspaceRuntimeSnapshot(cwd, { git: { currentBranch: "v0" } }));

  let projectLookupCalls = 0;
  let releaseFirstBuild: (() => void) | null = null;
  let holdFirstBuild = false;
  let firstBuildStartedResolve: (() => void) | null = null;
  const firstBuildStarted = new Promise<void>((resolve) => {
    firstBuildStartedResolve = resolve;
  });

  const session = createSessionForWorkspaceTests({
    onMessage: (message) => emitted.push(message),
    workspaceRuntimeStore,
    projectRegistry: {
      initialize: async () => {},
      list: async () => [],
      get: async () => {
        projectLookupCalls += 1;
        if (holdFirstBuild) {
          holdFirstBuild = false;
          firstBuildStartedResolve?.();
          await new Promise<void>((resolve) => {
            releaseFirstBuild = resolve;
          });
        }
        return null;
      },
      upsert: async () => {},
      update: async () => null,
      remove: async () => {},
      archive: async () => {},
    },
    workspaceRegistry: {
      initialize: async () => {},
      hasPersistedState: async () => true,
      ...workspaceReadsFromListAll,
      listAll: async () => records,
      listActive: async () => records,
      get: async (id) => records.find((record) => record.workspaceId === id) ?? null,
      upsert: async () => {},
      update: async () => null,
      remove: async () => {},
      archive: async () => {},
    },
  });

  try {
    await session.handleMessage({
      type: "fetch_workspaces_request",
      requestId: "sub-coal",
      sync: {},
      subscribe: { subscriptionId: "sub-coal" },
    });
    emitted.length = 0;
    projectLookupCalls = 0;
    const ids = records.map((record) => record.workspaceId);

    // Hold the first in-flight build while 5 overlapping update bursts arrive.
    holdFirstBuild = true;
    workspaceRuntimeStore.set(
      createWorkspaceRuntimeSnapshot(cwd, { git: { currentBranch: "v1" } }),
    );
    const trigger1 = session.emitWorkspaceUpdatesForExternalWorkspaceIds(ids);
    await firstBuildStarted;

    workspaceRuntimeStore.set(
      createWorkspaceRuntimeSnapshot(cwd, { git: { currentBranch: "v2" } }),
    );
    const trigger2 = session.emitWorkspaceUpdatesForExternalWorkspaceIds(ids);
    workspaceRuntimeStore.set(
      createWorkspaceRuntimeSnapshot(cwd, { git: { currentBranch: "v3" } }),
    );
    const trigger3 = session.emitWorkspaceUpdatesForExternalWorkspaceIds(ids);
    workspaceRuntimeStore.set(
      createWorkspaceRuntimeSnapshot(cwd, { git: { currentBranch: "v4" } }),
    );
    const trigger4 = session.emitWorkspaceUpdatesForExternalWorkspaceIds(ids);
    workspaceRuntimeStore.set(
      createWorkspaceRuntimeSnapshot(cwd, { git: { currentBranch: "v5" } }),
    );
    const trigger5 = session.emitWorkspaceUpdatesForExternalWorkspaceIds(ids);

    releaseFirstBuild?.();
    await Promise.all([trigger1, trigger2, trigger3, trigger4, trigger5]);

    // 1 in-flight build + 1 coalesced follow-up build = 2 (not 5).
    expect(projectLookupCalls).toBe(2);
    await vi.waitFor(() => {
      const updates = filterByType(emitted, "workspace_update");
      const lastForWs0 = updates.findLast(
        (msg) => msg.payload.kind === "upsert" && msg.payload.workspace.id === "ws-coal-0",
      );
      expect(lastForWs0?.payload).toMatchObject({
        kind: "upsert",
        workspace: { id: "ws-coal-0", gitRuntime: { currentBranch: "v5" } },
      });
    });
  } finally {
    releaseFirstBuild?.();
    await session.cleanup();
  }
});

test("single-workspace emit and open_project_request do not wait behind a held 200-workspace burst", async () => {
  const { ChunkedTransport } = await import("@getpaseo/protocol/chunked-transport");
  const burstCwd = path.join(tmpdir(), "paseo-200-ws-burst-p2");
  const otherCwd = path.join(tmpdir(), "paseo-other-ws-p2");
  const burstRecords = Array.from({ length: 200 }, (_, index) =>
    createPersistedWorkspaceRecord({
      workspaceId: `ws-burst-p2-${index}`,
      projectId: "proj-burst-p2",
      cwd: burstCwd,
      kind: "local_checkout",
      displayName: `ws-${index}`,
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
  );
  const otherRecord = createPersistedWorkspaceRecord({
    workspaceId: "ws-other-p2",
    projectId: "proj-other-p2",
    cwd: otherCwd,
    kind: "local_checkout",
    displayName: "other",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const records = [...burstRecords, otherRecord];
  const workspaceRuntimeStore = createWorkspaceRuntimeStore();
  workspaceRuntimeStore.set(
    createWorkspaceRuntimeSnapshot(burstCwd, { git: { currentBranch: "main" } }),
  );
  workspaceRuntimeStore.set(
    createWorkspaceRuntimeSnapshot(otherCwd, { git: { currentBranch: "main" } }),
  );

  const delivered: SessionOutboundMessage[] = [];
  let holdFirstBurstFrame = false;
  let releaseFirstBurstFrame: (() => void) | null = null;
  let notifyFirstBurstFrameStarted: (() => void) | null = null;
  const firstBurstFrameStarted = new Promise<void>((resolve) => {
    notifyFirstBurstFrameStarted = resolve;
  });
  const transport = new ChunkedTransport({
    frameBytes: 1024 * 1024,
    send: async (frame) => {
      const parsed = JSON.parse(String(frame)) as SessionOutboundMessage;
      if (holdFirstBurstFrame && parsed.type === "workspace_update") {
        holdFirstBurstFrame = false;
        notifyFirstBurstFrameStarted?.();
        await new Promise<void>((resolve) => {
          releaseFirstBurstFrame = resolve;
        });
      }
      delivered.push(parsed);
    },
    deliver: () => {},
  });
  const socket = {};
  const session = createSessionForWorkspaceTests({
    onMessage: () => {},
    onMessageToSource: async (_source, message) => {
      await transport.send(JSON.stringify(message), { waitForDrain: true });
    },
    workspaceRuntimeStore,
    workspaceRegistry: {
      initialize: async () => {},
      hasPersistedState: async () => true,
      ...workspaceReadsFromListAll,
      listAll: async () => records,
      listActive: async () => records,
      get: async (id) => records.find((record) => record.workspaceId === id) ?? null,
      upsert: async () => {},
      update: async () => null,
      remove: async () => {},
      archive: async () => {},
    },
  });

  try {
    session.delivery.attach(socket, true);
    await session.handleMessage(
      {
        type: "fetch_workspaces_request",
        requestId: "sub-burst-p2",
        sync: {},
        subscribe: {},
      },
      socket,
    );
    delivered.length = 0;

    // Trigger a 200-workspace burst and hold frame 0 on the transport.
    workspaceRuntimeStore.set(
      createWorkspaceRuntimeSnapshot(burstCwd, { git: { currentBranch: "feature/burst-p2" } }),
    );
    holdFirstBurstFrame = true;
    void session.emitWorkspaceUpdatesForExternalWorkspaceIds(
      burstRecords.map((record) => record.workspaceId),
    );
    await firstBurstFrameStarted;

    // While frame 0 of the 200-workspace burst is STILL held on the transport,
    // an unrelated single-workspace update (as awaited by create_workspace / open_project /
    // agent.detach) must resolve immediately without waiting for the burst to drain.
    workspaceRuntimeStore.set(
      createWorkspaceRuntimeSnapshot(otherCwd, { git: { currentBranch: "feature/other" } }),
    );
    const otherEmitResult = await Promise.race([
      session.emitWorkspaceUpdateForWorkspaceId(otherRecord.workspaceId).then(() => "resolved"),
      new Promise<string>((resolve) => setTimeout(() => resolve("blocked"), 150)),
    ]);
    expect(otherEmitResult).toBe("resolved");

    // Release the held transport frame and verify ws-other's update arrives ahead of
    // the remaining 199 burst frames.
    releaseFirstBurstFrame?.();
    await vi.waitFor(() => {
      expect(delivered.length).toBe(201);
    });

    const otherIndex = delivered.findIndex(
      (msg) =>
        msg.type === "workspace_update" &&
        msg.payload.kind === "upsert" &&
        msg.payload.workspace.id === otherRecord.workspaceId,
    );
    expect(otherIndex).toBeGreaterThanOrEqual(0);
    expect(otherIndex).toBeLessThan(5);
  } finally {
    releaseFirstBurstFrame?.();
    await session.cleanup();
  }
});

test("newer workspace update supersedes an older pending update during multi-workspace bootstrap flush", async () => {
  const { ChunkedTransport } = await import("@getpaseo/protocol/chunked-transport");
  const cwdA = path.join(tmpdir(), "paseo-bootstrap-p3-a");
  const cwdB = path.join(tmpdir(), "paseo-bootstrap-p3-b");
  const recordA = createPersistedWorkspaceRecord({
    workspaceId: "ws-boot-a",
    projectId: "proj-boot-p3",
    cwd: cwdA,
    kind: "local_checkout",
    displayName: "boot-a",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const recordB = createPersistedWorkspaceRecord({
    workspaceId: "ws-boot-b",
    projectId: "proj-boot-p3",
    cwd: cwdB,
    kind: "local_checkout",
    displayName: "boot-b",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const records = [recordA, recordB];
  const workspaceRuntimeStore = createWorkspaceRuntimeStore();
  workspaceRuntimeStore.set(createWorkspaceRuntimeSnapshot(cwdA, { git: { currentBranch: "v0" } }));
  workspaceRuntimeStore.set(createWorkspaceRuntimeSnapshot(cwdB, { git: { currentBranch: "v0" } }));

  const delivered: SessionOutboundMessage[] = [];
  let holdFirstBootstrapUpdate = false;
  let releaseFirstBootstrapUpdate: (() => void) | null = null;
  let notifyFirstBootstrapUpdateStarted: (() => void) | null = null;
  const firstBootstrapUpdateStarted = new Promise<void>((resolve) => {
    notifyFirstBootstrapUpdateStarted = resolve;
  });
  let holdBootstrapRead = true;
  let releaseBootstrapRead: (() => void) | null = null;
  let notifyBootstrapReadStarted: (() => void) | null = null;
  const bootstrapReadStarted = new Promise<void>((resolve) => {
    notifyBootstrapReadStarted = resolve;
  });

  const transport = new ChunkedTransport({
    frameBytes: 1024 * 1024,
    send: async (frame) => {
      const parsed = JSON.parse(String(frame)) as SessionOutboundMessage;
      if (holdFirstBootstrapUpdate && parsed.type === "workspace_update") {
        holdFirstBootstrapUpdate = false;
        notifyFirstBootstrapUpdateStarted?.();
        await new Promise<void>((resolve) => {
          releaseFirstBootstrapUpdate = resolve;
        });
      }
      delivered.push(parsed);
    },
    deliver: () => {},
  });
  const socket = {};
  let listAgentsCalls = 0;
  const session = createSessionForWorkspaceTests({
    onMessage: () => {},
    onMessageToSource: async (_source, message) => {
      await transport.send(JSON.stringify(message), { waitForDrain: true });
    },
    workspaceRuntimeStore,
    agentManager: {
      listAgents: () => {
        listAgentsCalls += 1;
        const lifecycle = listAgentsCalls === 1 ? "idle" : "running";
        const updatedAt =
          listAgentsCalls === 1 ? "2026-03-01T12:00:00.000Z" : "2026-03-01T12:05:00.000Z";
        return [
          makeManagedAgent({
            id: "agent-boot-a",
            cwd: cwdA,
            workspaceId: recordA.workspaceId,
            lifecycle,
            updatedAt,
          }),
          makeManagedAgent({
            id: "agent-boot-b",
            cwd: cwdB,
            workspaceId: recordB.workspaceId,
            lifecycle,
            updatedAt,
          }),
        ];
      },
    },
    projectRegistry: {
      initialize: async () => {},
      list: async () => {
        if (holdBootstrapRead) {
          holdBootstrapRead = false;
          notifyBootstrapReadStarted?.();
          await new Promise<void>((resolve) => {
            releaseBootstrapRead = resolve;
          });
        }
        return [];
      },
      get: async () => null,
      upsert: async () => {},
      update: async () => null,
      remove: async () => {},
      archive: async () => {},
    },
    workspaceRegistry: {
      initialize: async () => {},
      hasPersistedState: async () => true,
      ...workspaceReadsFromListAll,
      listAll: async () => records,
      listActive: async () => records,
      get: async (id) => records.find((record) => record.workspaceId === id) ?? null,
      upsert: async () => {},
      update: async () => null,
      remove: async () => {},
      archive: async () => {},
    },
  });

  try {
    session.delivery.attach(socket, true);
    const bootstrapPromise = session.handleMessage(
      {
        type: "fetch_workspaces_request",
        requestId: "sub-boot-p3",
        sync: {},
        subscribe: {},
      },
      socket,
    );
    await bootstrapReadStarted;

    // While fetch_workspaces_request is bootstrapping, both A and B receive newer state
    // (newer activityAt ensures shouldEmitPendingBootstrapUpdate keeps both pending).
    workspaceRuntimeStore.set(
      createWorkspaceRuntimeSnapshot(cwdA, { git: { currentBranch: "v1-a" } }),
    );
    workspaceRuntimeStore.set(
      createWorkspaceRuntimeSnapshot(cwdB, { git: { currentBranch: "v1-b" } }),
    );
    records[0] = { ...recordA, updatedAt: "2026-03-01T12:05:00.000Z" };
    records[1] = { ...recordB, updatedAt: "2026-03-01T12:05:00.000Z" };
    await session.emitWorkspaceUpdatesForExternalWorkspaceIds([
      recordA.workspaceId,
      recordB.workspaceId,
    ]);

    // Release bootstrap while holding the first flushed workspace_update frame on the transport.
    holdFirstBootstrapUpdate = true;
    releaseBootstrapRead?.();
    await firstBootstrapUpdateStarted;

    // While the first bootstrap update (A) is draining, B changes again to v2-b.
    workspaceRuntimeStore.set(
      createWorkspaceRuntimeSnapshot(cwdB, { git: { currentBranch: "v2-b" } }),
    );
    records[1] = { ...recordB, updatedAt: "2026-03-01T12:10:00.000Z" };
    await session.emitWorkspaceUpdateForWorkspaceId(recordB.workspaceId);

    // Release the held frame and let everything drain.
    releaseFirstBootstrapUpdate?.();
    await bootstrapPromise;
    await vi.waitFor(() => {
      const updates = filterByType(delivered, "workspace_update");
      expect(
        updates.some(
          (msg) =>
            msg.payload.kind === "upsert" &&
            msg.payload.workspace.id === recordB.workspaceId &&
            msg.payload.workspace.gitRuntime?.currentBranch === "v2-b",
        ),
      ).toBe(true);
      expect(
        updates.some(
          (msg) =>
            msg.payload.kind === "upsert" && msg.payload.workspace.id === recordA.workspaceId,
        ),
      ).toBe(true);
    });

    const bBranches = filterByType(delivered, "workspace_update")
      .filter(
        (msg) => msg.payload.kind === "upsert" && msg.payload.workspace.id === recordB.workspaceId,
      )
      .map((msg) =>
        msg.payload.kind === "upsert" ? msg.payload.workspace.gitRuntime?.currentBranch : null,
      );

    // The stale v1-b bootstrap payload must NEVER arrive after v2-b.
    expect(bBranches.at(-1)).toBe("v2-b");
    expect(bBranches).not.toContain("v1-b");
  } finally {
    releaseBootstrapRead?.();
    releaseFirstBootstrapUpdate?.();
    await session.cleanup();
  }
});

test("fetch_workspaces_request pre-filters without building unrelated descriptors and still matches live git branch names", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "paseo-prefilter-"));
  const targetDir = path.join(root, "target");
  const unrelatedDir = path.join(root, "unrelated");
  mkdirSync(targetDir, { recursive: true });
  mkdirSync(unrelatedDir, { recursive: true });
  writeFileSync(
    path.join(targetDir, "paseo.json"),
    JSON.stringify({ scripts: { dev: { command: "echo ok" } } }),
  );
  // Make unrelated workspace's paseo.json invalid JSON so any read would log a parse failure.
  writeFileSync(path.join(unrelatedDir, "paseo.json"), "{ invalid json");

  const workspaceRuntimeStore = createWorkspaceRuntimeStore();
  workspaceRuntimeStore.set(
    createWorkspaceRuntimeSnapshot(targetDir, {
      git: { currentBranch: "feature/live-branch-only" },
    }),
  );
  const warnings: Array<Record<string, unknown>> = [];
  const emitted: SessionOutboundMessage[] = [];
  const project = createPersistedProjectRecord({
    projectId: "prj_prefilter",
    rootPath: root,
    kind: "git",
    displayName: "prefilter",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const targetWorkspace = createPersistedWorkspaceRecord({
    workspaceId: "wks_target_only",
    projectId: project.projectId,
    cwd: targetDir,
    kind: "local_checkout",
    displayName: "persisted-main",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const unrelatedWorkspace = createPersistedWorkspaceRecord({
    workspaceId: "wks_unrelated_other",
    projectId: project.projectId,
    cwd: unrelatedDir,
    kind: "local_checkout",
    displayName: "other",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });

  const session = asTestSession(
    createSessionForWorkspaceTests({
      workspaceRuntimeStore,
      onMessage: (message) => emitted.push(message),
    }),
  );
  const origWarn = session.sessionLogger.warn.bind(session.sessionLogger);
  session.sessionLogger.warn = ((...args: unknown[]) => {
    warnings.push({ args });
    return (origWarn as (...a: unknown[]) => unknown)(...args);
  }) as typeof session.sessionLogger.warn;
  session.listAgentPayloads = async () => [];
  session.projectRegistry.list = async () => [project];
  session.projectRegistry.get = async (id: string) => (id === project.projectId ? project : null);
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    targetWorkspace,
    unrelatedWorkspace,
  ];
  session.workspaceRegistry.get = async (id: string) =>
    [targetWorkspace, unrelatedWorkspace].find((w) => w.workspaceId === id) ?? null;

  const builtWorkspaceIds: string[] = [];
  const origBuildDescriptor = session.buildWorkspaceDescriptor.bind(session);
  session.buildWorkspaceDescriptor = async (input: {
    workspace: PersistedWorkspaceRecord;
    projectRecord?: PersistedProjectRecord | null;
    includeGitData: boolean;
  }) => {
    builtWorkspaceIds.push(input.workspace.workspaceId);
    return origBuildDescriptor(input);
  };

  try {
    // 1. Single-ID lookup must build ONLY wks_target_only and never touch unrelatedDir.
    await session.handleMessage({
      type: "fetch_workspaces_request",
      requestId: "req-single-id",
      filter: { query: targetWorkspace.workspaceId, includeBackground: true },
    });
    const byIdResponse = findByType(emitted, "fetch_workspaces_response");
    expect(byIdResponse?.payload.entries.map((entry) => entry.id)).toEqual([
      targetWorkspace.workspaceId,
    ]);
    expect(builtWorkspaceIds).toEqual([targetWorkspace.workspaceId]);
    expect(warnings).toEqual([]);

    // 2. Query matching the live git branch name (not persisted displayName) must still find it
    // without building the unrelated workspace.
    emitted.length = 0;
    builtWorkspaceIds.length = 0;
    await session.handleMessage({
      type: "fetch_workspaces_request",
      requestId: "req-live-branch",
      filter: { query: "live-branch-only" },
    });
    const byBranchResponse = findByType(emitted, "fetch_workspaces_response");
    expect(byBranchResponse?.payload.entries.map((entry) => [entry.id, entry.name])).toEqual([
      [targetWorkspace.workspaceId, "feature/live-branch-only"],
    ]);
    expect(builtWorkspaceIds).toEqual([targetWorkspace.workspaceId]);
    expect(warnings).toEqual([]);
  } finally {
    await session.cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});

test("reconcileWorkspaceGitObservers live-watches only active workspaces and one-shot hydrates remaining foreground workspaces in priority order", async () => {
  const nowMs = Date.now();
  const isoAgo = (ms: number) => new Date(nowMs - ms).toISOString();
  const hourMs = 60 * 60_000;
  const dayMs = 24 * hourMs;

  const project: PersistedProjectRecord = {
    projectId: "proj_order",
    rootPath: "/repo/main",
    kind: "git",
    displayName: "main",
    customName: null,
    createdAt: isoAgo(120 * dayMs),
    updatedAt: isoAgo(120 * dayMs),
    archivedAt: null,
  };
  const makeWorkspace = (
    id: string,
    overrides: Partial<PersistedWorkspaceRecord> = {},
  ): PersistedWorkspaceRecord => ({
    workspaceId: id,
    projectId: project.projectId,
    cwd: path.resolve(`/repo/worktrees/${id}`),
    kind: "worktree",
    title: null,
    branch: id,
    worktreeRoot: path.resolve(`/repo/worktrees/${id}`),
    baseBranch: "main",
    isPaseoOwnedWorktree: true,
    mainRepoRoot: project.rootPath,
    createdAt: isoAgo(120 * dayMs),
    updatedAt: isoAgo(120 * dayMs),
    archivedAt: null,
    autoArchivedChangeRequestUrl: null,
    pinnedAt: null,
    metadata: {},
    background: false,
    ...overrides,
  });

  // Persisted in oldest-first creation order, matching FileBackedRegistry.
  const workspaces = [
    makeWorkspace("oldest-done", {
      createdAt: isoAgo(120 * dayMs),
      updatedAt: isoAgo(120 * dayMs),
    }),
    makeWorkspace("bg-running-newest", {
      background: true,
      pinnedAt: isoAgo(hourMs),
      createdAt: isoAgo(hourMs),
      updatedAt: isoAgo(hourMs),
    }),
    makeWorkspace("done-recent-msg", {
      createdAt: isoAgo(90 * dayMs),
      updatedAt: isoAgo(90 * dayMs),
    }),
    makeWorkspace("running-mid", {
      createdAt: isoAgo(60 * dayMs),
      updatedAt: isoAgo(60 * dayMs),
    }),
    makeWorkspace("needs-input-old", {
      createdAt: isoAgo(105 * dayMs),
      updatedAt: isoAgo(105 * dayMs),
    }),
    makeWorkspace("pinned-done", {
      pinnedAt: isoAgo(80 * dayMs),
      createdAt: isoAgo(80 * dayMs),
      updatedAt: isoAgo(80 * dayMs),
    }),
    makeWorkspace("newest-done", {
      createdAt: isoAgo(12 * hourMs),
      updatedAt: isoAgo(12 * hourMs),
    }),
  ];

  const registerOrder: string[] = [];
  const oneShotOrder: string[] = [];
  const workspaceRuntimeStore = createWorkspaceRuntimeStore();
  const session = createSessionForWorkspaceTests({
    workspaceRuntimeStore,
    projectRegistry: {
      initialize: async () => {},
      existsOnDisk: async () => true,
      list: async () => [project],
      get: async (projectId: string) => (projectId === project.projectId ? project : null),
      getOrCreateActiveByRoot: async () => project,
      upsert: async () => {},
      archive: async () => {},
      remove: async () => {},
    },
    workspaceRegistry: {
      initialize: async () => {},
      ...workspaceReadsFromListAll,
      listAll: async () => workspaces,
      listActive: async () => workspaces,
      get: async (workspaceId: string) =>
        workspaces.find((record) => record.workspaceId === workspaceId) ?? null,
      findByCwd: async (cwd: string) =>
        workspaces.find((record) => record.cwd === path.resolve(cwd)) ?? null,
      upsert: async () => {},
      archive: async () => {},
      remove: async () => {},
      onMutation: () => () => {},
    },
    workspaceGitService: createNoopWorkspaceGitService({
      registerWorkspace: ({ cwd }) => {
        registerOrder.push(path.basename(cwd));
        return { unsubscribe: () => {} };
      },
      getSnapshot: async (cwd) => {
        oneShotOrder.push(path.basename(cwd));
        const snapshot = createWorkspaceRuntimeSnapshot(cwd);
        workspaceRuntimeStore.set(snapshot);
        return snapshot;
      },
    }),
  });

  const createTestAgent = (
    id: string,
    workspaceId: string,
    overrides: Partial<AgentSnapshotPayload> = {},
  ): AgentSnapshotPayload =>
    ({
      id,
      provider: "claude",
      cwd: path.resolve(`/repo/worktrees/${workspaceId}`),
      workspaceId,
      status: "idle",
      pendingPermissionCount: 0,
      requiresAttention: false,
      attentionReason: null,
      createdAt: isoAgo(120 * dayMs),
      updatedAt: isoAgo(120 * dayMs),
      lastUserMessageAt: null,
      archivedAt: null,
      background: false,
      labels: {},
      ...overrides,
    }) as AgentSnapshotPayload;

  session.listAgentPayloads = async () => [
    createTestAgent("a-needs-input", "needs-input-old", {
      pendingPermissionCount: 1,
      attentionReason: "permission",
      updatedAt: isoAgo(30 * dayMs),
    }),
    createTestAgent("a-running", "running-mid", {
      status: "running",
      updatedAt: isoAgo(15 * dayMs),
    }),
    createTestAgent("a-bg-running", "bg-running-newest", {
      status: "running",
      updatedAt: isoAgo(hourMs),
    }),
  ];
  session.agentDirectory.workspaceLastUserMessageTimes = async () =>
    new Map([["done-recent-msg", isoAgo(2 * hourMs)]]);

  try {
    await session.handleMessage({
      type: "fetch_workspaces_request",
      requestId: "req-ordered-subscribe",
      includeBackground: true,
      subscribe: {},
    });

    // Mode 1 (live watch): only foreground running workspace; background and idle stay unwatched.
    expect(registerOrder).toEqual(["running-mid"]);

    // Mode 2 (one-shot refresh): all remaining foreground workspaces hydrate in exact priority order.
    await vi.waitFor(() =>
      expect(oneShotOrder).toEqual([
        "needs-input-old",
        "pinned-done",
        "done-recent-msg",
        "newest-done",
        "oldest-done",
      ]),
    );
  } finally {
    await session.cleanup();
  }
});

test("fetch_workspaces_request ranks, counts totalCount, and slices before hydrating descriptors", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "paseo-slice-hydr-"));
  const dirA = path.join(root, "alpha", "one");
  const dirB = path.join(root, "alpha", "two");
  const dirC = path.join(root, "alpha", "three");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  mkdirSync(dirC, { recursive: true });
  // Make dirB and dirC fail if their paseo.json were ever read during page-1 hydration.
  writeFileSync(path.join(dirB, "paseo.json"), "{ invalid json");
  writeFileSync(path.join(dirC, "paseo.json"), "{ invalid json");

  const project = createPersistedProjectRecord({
    projectId: "prj_slice",
    rootPath: path.join(root, "alpha"),
    kind: "git",
    displayName: "Alpha",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const wsA = createPersistedWorkspaceRecord({
    workspaceId: "wks_word_match",
    projectId: project.projectId,
    cwd: dirA,
    kind: "worktree",
    displayName: "relay",
    branch: "feat/relay",
    baseBranch: "origin/main",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const wsB = createPersistedWorkspaceRecord({
    workspaceId: "wks_inside_match",
    projectId: project.projectId,
    cwd: dirB,
    kind: "worktree",
    displayName: "unrelayed",
    branch: "feat/unrelayed",
    createdAt: "2026-03-05T12:00:00.000Z",
    updatedAt: "2026-03-05T12:00:00.000Z",
  });
  const wsC = createPersistedWorkspaceRecord({
    workspaceId: "wks_other_word",
    projectId: project.projectId,
    cwd: dirC,
    kind: "worktree",
    displayName: "relay-old",
    branch: "feat/relay-old",
    createdAt: "2026-02-01T12:00:00.000Z",
    updatedAt: "2026-02-01T12:00:00.000Z",
  });

  const emitted: SessionOutboundMessage[] = [];
  const warnings: Array<Record<string, unknown>> = [];
  const session = asTestSession(
    createSessionForWorkspaceTests({
      onMessage: (message) => emitted.push(message),
    }),
  );
  const origWarn = session.sessionLogger.warn.bind(session.sessionLogger);
  session.sessionLogger.warn = ((...args: unknown[]) => {
    warnings.push({ args });
    return (origWarn as (...a: unknown[]) => unknown)(...args);
  }) as typeof session.sessionLogger.warn;
  session.listAgentPayloads = async () => [];
  session.projectRegistry.list = async () => [project];
  session.projectRegistry.get = async (id: string) => (id === project.projectId ? project : null);
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    wsB,
    wsC,
    wsA,
  ];
  session.workspaceRegistry.get = async (id: string) =>
    [wsA, wsB, wsC].find((w) => w.workspaceId === id) ?? null;

  const builtIds: string[] = [];
  const origBuild = session.buildWorkspaceDescriptor.bind(session);
  session.buildWorkspaceDescriptor = async (input: {
    workspace: PersistedWorkspaceRecord;
    projectRecord?: PersistedProjectRecord | null;
    includeGitData: boolean;
  }) => {
    builtIds.push(input.workspace.workspaceId);
    return origBuild(input);
  };

  try {
    await session.handleMessage({
      type: "fetch_workspaces_request",
      requestId: "req-slice",
      filter: { query: "relay", cwd: path.join(root, "alpha") },
      page: { limit: 1 },
    });
    const res = findByType(emitted, "fetch_workspaces_response");
    expect(res?.payload.entries.map((e) => e.id)).toEqual(["wks_word_match"]);
    expect(res?.payload.entries[0]?.branch).toBe("feat/relay");
    expect(res?.payload.entries[0]?.baseBranch).toBe("origin/main");
    expect(res?.payload.entries[0]?.updatedAt).toBe("2026-03-01T12:00:00.000Z");
    expect(res?.payload.pageInfo).toMatchObject({
      hasMore: true,
      totalCount: 3,
    });
    expect(builtIds).toEqual(["wks_word_match"]);
    expect(warnings).toEqual([]);
  } finally {
    await session.cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});

test("fetch_workspace_request returns a single workspace with metadata or null when missing", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const session = asTestSession(
    createSessionForWorkspaceTests({
      onMessage: (message) => emitted.push(message),
    }),
  );
  const project = createPersistedProjectRecord({
    projectId: "prj_single",
    rootPath: "/tmp/single-ws",
    kind: "git",
    displayName: "Single",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const ws = createPersistedWorkspaceRecord({
    workspaceId: "wks_single",
    projectId: project.projectId,
    cwd: "/tmp/single-ws",
    kind: "worktree",
    displayName: "main",
    branch: "feat/single",
    baseBranch: "origin/main",
    background: true,
    metadata: { issues: ["#55"] },
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-02T12:00:00.000Z",
  });
  session.listAgentPayloads = async () => [];
  session.projectRegistry.list = async () => [project];
  session.projectRegistry.get = async (id: string) => (id === project.projectId ? project : null);
  session.workspaceRegistry.get = async (id: string) => (id === ws.workspaceId ? ws : null);

  try {
    await session.handleMessage({
      type: "fetch_workspace_request",
      requestId: "req-single-found",
      workspaceId: ws.workspaceId,
    });
    const found = findByType(emitted, "fetch_workspace_response");
    expect(found?.payload.workspace).toMatchObject({
      id: "wks_single",
      branch: "feat/single",
      baseBranch: "origin/main",
      updatedAt: "2026-03-02T12:00:00.000Z",
      metadata: { issues: ["#55"] },
      background: true,
    });
    expect(found?.payload.error).toBeNull();

    emitted.length = 0;
    await session.handleMessage({
      type: "fetch_workspace_request",
      requestId: "req-single-missing",
      workspaceId: "wks_does_not_exist",
    });
    expect(findByType(emitted, "fetch_workspace_response")).toEqual({
      type: "fetch_workspace_response",
      payload: {
        requestId: "req-single-missing",
        workspace: null,
        error: null,
      },
    });

    emitted.length = 0;
    await session.handleMessage({
      type: "fetch_workspace_request",
      requestId: "req-single-empty",
      workspaceId: "   ",
    });
    expect(findByType(emitted, "fetch_workspace_response")).toEqual({
      type: "fetch_workspace_response",
      payload: {
        requestId: "req-single-empty",
        workspace: null,
        error: "workspaceId is required",
      },
    });
  } finally {
    await session.cleanup();
  }
});

test("fetch_agents_request supports query, workspaceId, cwd, and accurate totalCount", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const { session, storedAgents } = storedAgentSession(["codex"], {
    onMessage: (message) => emitted.push(message),
  });
  const project = createPersistedProjectRecord({
    projectId: "prj_agents_q",
    rootPath: "/tmp/agents-q",
    kind: "git",
    displayName: "Agents Project",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const wsOne = createPersistedWorkspaceRecord({
    workspaceId: "wks_one",
    projectId: project.projectId,
    cwd: "/tmp/agents-q/one",
    kind: "worktree",
    displayName: "one",
    branch: "feat/one",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const wsTwo = createPersistedWorkspaceRecord({
    workspaceId: "wks_two",
    projectId: project.projectId,
    cwd: "/tmp/agents-q/two",
    kind: "worktree",
    displayName: "two",
    branch: "feat/two",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  session.projectRegistry.get = async (id: string) => (id === project.projectId ? project : null);
  session.workspaceRegistry.listAll = session.workspaceRegistry.listActive = async () => [
    wsOne,
    wsTwo,
  ];
  session.workspaceRegistry.get = async (id: string) =>
    [wsOne, wsTwo].find((w) => w.workspaceId === id) ?? null;
  storedAgents.push(
    {
      ...makeStoredAgent({
        id: "ag-1",
        cwd: "/tmp/agents-q/one/sub",
        workspaceId: "wks_one",
        status: "idle",
        updatedAt: "2026-03-01T12:00:00.000Z",
      }),
      title: "Relay Lead",
    },
    {
      ...makeStoredAgent({
        id: "ag-2",
        cwd: "/tmp/agents-q/one",
        workspaceId: "wks_one",
        status: "running",
        updatedAt: "2026-03-02T12:00:00.000Z",
      }),
      title: "unrelayed helper",
    },
    {
      ...makeStoredAgent({
        id: "ag-3",
        cwd: "/tmp/agents-q/two",
        workspaceId: "wks_two",
        status: "idle",
        updatedAt: "2026-03-03T12:00:00.000Z",
      }),
      title: "Relay Two",
    },
  );

  try {
    await session.handleMessage({
      type: "fetch_agents_request",
      requestId: "req-q-limit",
      filter: { query: "relay", workspaceId: "wks_one", cwd: "/tmp/agents-q/one" },
      page: { limit: 1 },
    });
    const res = findByType(emitted, "fetch_agents_response");
    expect(res?.payload.entries.map((e) => e.agent.id)).toEqual(["ag-1"]);
    expect(res?.payload.pageInfo).toMatchObject({
      hasMore: true,
      totalCount: 2,
    });

    emitted.length = 0;
    await session.handleMessage({
      type: "fetch_agents_request",
      requestId: "req-q-limit-page-2",
      filter: { query: "relay", workspaceId: "wks_one", cwd: "/tmp/agents-q/one" },
      page: { limit: 1, cursor: res!.payload.pageInfo.nextCursor! },
    });
    const resPage2 = findByType(emitted, "fetch_agents_response");
    expect(resPage2?.payload.entries.map((e) => e.agent.id)).toEqual(["ag-2"]);
    expect(resPage2?.payload.pageInfo).toMatchObject({
      hasMore: false,
      totalCount: 2,
    });

    // Unsorted / no-query pagination keeps consistent updated_at desc order across mixed statuses.
    emitted.length = 0;
    await session.handleMessage({
      type: "fetch_agents_request",
      requestId: "req-no-query-p1",
      filter: { workspaceId: "wks_one" },
      page: { limit: 1 },
    });
    const noQueryP1 = findByType(emitted, "fetch_agents_response");
    expect(noQueryP1?.payload.entries.map((e) => e.agent.id)).toEqual(["ag-2"]);
    expect(noQueryP1?.payload.pageInfo).toMatchObject({
      hasMore: true,
      totalCount: 2,
    });

    emitted.length = 0;
    await session.handleMessage({
      type: "fetch_agents_request",
      requestId: "req-no-query-p2",
      filter: { workspaceId: "wks_one" },
      page: { limit: 1, cursor: noQueryP1!.payload.pageInfo.nextCursor! },
    });
    const noQueryP2 = findByType(emitted, "fetch_agents_response");
    expect(noQueryP2?.payload.entries.map((e) => e.agent.id)).toEqual(["ag-1"]);
    expect(noQueryP2?.payload.pageInfo).toMatchObject({
      hasMore: false,
      totalCount: 2,
    });

    emitted.length = 0;
    await session.handleMessage({
      type: "fetch_agents_request",
      requestId: "req-ws-two",
      filter: { workspaceId: "wks_two" },
      sort: [{ key: "updated_at", direction: "desc" }],
      page: { limit: 10 },
    });
    const wsTwoRes = findByType(emitted, "fetch_agents_response");
    expect(wsTwoRes?.payload.entries.map((e) => e.agent.id)).toEqual(["ag-3"]);
    expect(wsTwoRes?.payload.pageInfo.totalCount).toBe(1);
  } finally {
    await session.cleanup();
  }
});

function setupProjectlessSessionHarness() {
  const tempHome = realpathSync(mkdtempSync(path.join(tmpdir(), "session-managed-dir-")));
  const ownedRepo = path.join(tempHome, "owned-repo");
  mkdirSync(ownedRepo, { recursive: true });
  const projects = new Map([
    [
      "prj_owned",
      createPersistedProjectRecord({
        projectId: "prj_owned",
        rootPath: ownedRepo,
        kind: "non_git",
        displayName: "owned-repo",
        createdAt: "2026-07-01T00:00:00.000Z",
        updatedAt: "2026-07-01T00:00:00.000Z",
      }),
    ],
  ]);
  const ownedWorkspace = createPersistedWorkspaceRecord({
    workspaceId: "wks_owned0000000001",
    projectId: "prj_owned",
    cwd: ownedRepo,
    kind: "directory",
    displayName: "owned-repo",
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
  });
  const workspaces = new Map<string, PersistedWorkspaceRecord>([
    [ownedWorkspace.workspaceId, ownedWorkspace],
  ]);
  const agentStorage = new AgentStorage(path.join(tempHome, "agents"), createTestLogger());
  const emittedBySource = new Map<object, SessionOutboundMessage[]>();
  const generateWorkspaceName = vi.fn(async () => ({
    title: "Generated standalone title",
    branch: null,
  }));

  const session = createSessionForWorkspaceTests({
    paseoHome: tempHome,
    registeredProviders: ["codex"],
    databaseAgentStorage: agentStorage,
    generateWorkspaceName,
    onMessageToSource: (source, message) => {
      const list = emittedBySource.get(source) ?? [];
      list.push(message);
      emittedBySource.set(source, list);
    },
    projectRegistry: {
      initialize: async () => {},
      existsOnDisk: async () => true,
      list: async () => Array.from(projects.values()),
      get: async (projectId) => projects.get(projectId) ?? null,
      getOrCreateActiveByRoot: async () => projects.get("prj_owned")!,
      upsert: async (project) => {
        projects.set(project.projectId, project);
      },
      archive: async () => {},
      remove: async () => {},
    },
    workspaceRegistry: {
      initialize: async () => {},
      hasPersistedState: async () => true,
      listActive: async () => Array.from(workspaces.values()).filter((w) => !w.archivedAt),
      ...workspaceReadsFromListAll,
      listAll: async () => Array.from(workspaces.values()),
      get: async (workspaceId) => workspaces.get(workspaceId) ?? null,
      peekSync: (workspaceId) => workspaces.get(workspaceId) ?? null,
      update: async (workspaceId, updater) => {
        const current = workspaces.get(workspaceId);
        if (!current) return null;
        const updated = updater(current);
        workspaces.set(workspaceId, updated);
        return updated;
      },
      upsert: async (workspace) => {
        workspaces.set(workspace.workspaceId, workspace);
      },
      archive: async (workspaceId, archivedAt) => {
        const current = workspaces.get(workspaceId);
        if (current) workspaces.set(workspaceId, { ...current, archivedAt });
      },
      remove: async () => {},
    },
    agentManager: {
      createAgent: async (config, agentId, meta) => {
        const id = agentId ?? "ag-managed-1";
        await agentStorage.upsert(
          makeStoredAgent({
            id,
            cwd: config.cwd,
            workspaceId: meta?.workspaceId,
            status: "idle",
            updatedAt: "2026-07-01T00:01:00.000Z",
          }),
        );
        return makeManagedAgent({
          id,
          cwd: config.cwd,
          workspaceId: meta?.workspaceId,
          lifecycle: "idle",
          updatedAt: "2026-07-01T00:01:00.000Z",
        });
      },
    },
  });

  const capableSource = { name: "capable" };
  const legacySource = { name: "legacy" };
  session.updateClientCapabilities(
    { [CLIENT_CAPS.ownedSubscriptions]: true, [CLIENT_CAPS.projectlessWorkspaces]: true },
    capableSource,
  );
  session.updateClientCapabilities({ [CLIENT_CAPS.ownedSubscriptions]: true }, legacySource);

  return {
    tempHome,
    ownedRepo,
    projects,
    ownedWorkspace,
    workspaces,
    agentStorage,
    emittedBySource,
    generateWorkspaceName,
    session,
    capableSource,
    legacySource,
  };
}

test("managed_directory creation allocates $PASEO_HOME/workspaces/<id>, launches initial agent with empty cwd, and filters legacy clients", async () => {
  const {
    tempHome,
    projects,
    ownedWorkspace,
    agentStorage,
    emittedBySource,
    generateWorkspaceName,
    session,
    capableSource,
    legacySource,
  } = setupProjectlessSessionHarness();

  try {
    await session.handleMessage(
      {
        type: "workspace.create.request",
        requestId: "req-create-managed",
        source: { kind: "managed_directory" },
        agent: { config: { cwd: "", provider: "codex" }, initialPrompt: "Explore an API bug" },
      },
      capableSource,
    );

    const createResponse = findByType(
      emittedBySource.get(capableSource) ?? [],
      "workspace.create.response",
    );
    expect(createResponse?.payload.error).toBeNull();
    const createdWorkspace = createResponse!.payload.workspace!;
    const expectedDir = path.join(tempHome, "workspaces", createdWorkspace.id);
    expect(createdWorkspace).toMatchObject({
      projectId: null,
      projectDisplayName: null,
      projectRootPath: null,
      projectKind: null,
      workspaceKind: "directory",
      workspaceDirectory: expectedDir,
    });
    expect(statSync(expectedDir).isDirectory()).toBe(true);
    const createdAgents = await readAllTestAgentRecords(agentStorage);
    expect(createdAgents).toHaveLength(1);
    expect(createdAgents[0]).toMatchObject({
      cwd: expectedDir,
      workspaceId: createdWorkspace.id,
    });
    await expect.poll(() => generateWorkspaceName.mock.calls.length).toBe(1);
    expect(projects.size).toBe(1);

    // Query workspaces & agents from both capable and legacy sources.
    emittedBySource.set(capableSource, []);
    emittedBySource.set(legacySource, []);

    await session.handleMessage(
      { type: "fetch_workspaces_request", requestId: "req-ws-cap" },
      capableSource,
    );
    await session.handleMessage(
      { type: "fetch_workspaces_request", requestId: "req-ws-leg" },
      legacySource,
    );
    await session.handleMessage(
      {
        type: "fetch_workspace_request",
        requestId: "req-one-leg",
        workspaceId: createdWorkspace.id,
      },
      legacySource,
    );
    await session.handleMessage(
      { type: "fetch_agents_request", requestId: "req-ag-cap", scope: "active" },
      capableSource,
    );
    await session.handleMessage(
      { type: "fetch_agents_request", requestId: "req-ag-leg", scope: "active" },
      legacySource,
    );

    expect(
      findByType(
        emittedBySource.get(capableSource) ?? [],
        "fetch_workspaces_response",
      )?.payload.entries.map((entry) => entry.id),
    ).toContain(createdWorkspace.id);
    expect(
      findByType(
        emittedBySource.get(legacySource) ?? [],
        "fetch_workspaces_response",
      )?.payload.entries.map((entry) => entry.id),
    ).toEqual([ownedWorkspace.workspaceId]);
    expect(
      findByType(emittedBySource.get(legacySource) ?? [], "fetch_workspace_response")?.payload
        .workspace,
    ).toBeNull();

    const capableAgents = findByType(
      emittedBySource.get(capableSource) ?? [],
      "fetch_agents_response",
    )!.payload.entries;
    expect(capableAgents).toEqual([
      expect.objectContaining({
        agent: expect.objectContaining({
          cwd: expectedDir,
          workspaceId: createdWorkspace.id,
        }),
        project: null,
      }),
    ]);
    expect(
      findByType(emittedBySource.get(legacySource) ?? [], "fetch_agents_response")?.payload.entries,
    ).toEqual([]);
  } finally {
    await session.cleanup();
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test("legacy clients do not receive open_project descriptors, subscribed agent events, or fetch_agent details for projectless workspaces", async () => {
  const {
    tempHome,
    ownedRepo,
    projects,
    ownedWorkspace,
    emittedBySource,
    session,
    capableSource,
    legacySource,
  } = setupProjectlessSessionHarness();

  try {
    await session.handleMessage(
      {
        type: "workspace.create.request",
        requestId: "req-create-managed",
        source: { kind: "managed_directory" },
      },
      capableSource,
    );
    const createdWorkspace = findByType(
      emittedBySource.get(capableSource) ?? [],
      "workspace.create.response",
    )!.payload.workspace!;
    const expectedDir = path.join(tempHome, "workspaces", createdWorkspace.id);

    emittedBySource.set(legacySource, []);
    await session.handleMessage(
      {
        type: "open_project_request",
        requestId: "req-open-managed-legacy",
        cwd: expectedDir,
      },
      legacySource,
    );
    const legacyOpenProject = findByType(
      emittedBySource.get(legacySource) ?? [],
      "open_project_response",
    );
    expect(legacyOpenProject?.payload.workspace).toBeNull();
    expect(legacyOpenProject?.payload.error).toContain("newer client");
    expect(projects.size).toBe(1);

    const ownedAgent = makeManagedAgent({
      id: "ag-owned-1",
      cwd: ownedRepo,
      workspaceId: ownedWorkspace.workspaceId,
      lifecycle: "idle",
      updatedAt: "2026-07-01T00:01:00.000Z",
    });
    const managedAgent = makeManagedAgent({
      id: "ag-managed-1",
      cwd: expectedDir,
      workspaceId: createdWorkspace.id,
      lifecycle: "idle",
      updatedAt: "2026-07-01T00:01:00.000Z",
    });
    const agentsById = new Map([
      [ownedAgent.id, ownedAgent],
      [managedAgent.id, managedAgent],
    ]);
    session.agentManager.getAgent = (agentId: string) => agentsById.get(agentId) ?? null;

    const subscribedEvents = [
      "agent_attention_required",
      "agent_permission_request",
      "agent_permission_resolved",
      "agent.background_work.update",
    ] as const;
    await session.handleMessage(
      {
        type: "session.events.set_subscription.request",
        requestId: "req-events-cap",
        events: [...subscribedEvents],
        notifications: true,
      },
      capableSource,
    );
    await session.handleMessage(
      {
        type: "session.events.set_subscription.request",
        requestId: "req-events-leg",
        events: [...subscribedEvents],
        notifications: true,
      },
      legacySource,
    );

    emittedBySource.set(capableSource, []);
    emittedBySource.set(legacySource, []);

    for (const targetAgentId of [managedAgent.id, ownedAgent.id]) {
      session.emitServerMessage({
        type: "agent_attention_required",
        payload: {
          agentId: targetAgentId,
          reason: "finished",
          timestamp: "2026-07-01T00:02:00.000Z",
          shouldNotify: true,
        },
      });
      session.emitServerMessage({
        type: "agent_permission_request",
        payload: {
          agentId: targetAgentId,
          request: {
            requestId: `perm-${targetAgentId}`,
            provider: "codex",
            kind: "shell",
            title: "Run command",
            options: [],
          },
        },
      });
      session.emitServerMessage({
        type: "agent_permission_resolved",
        payload: {
          agentId: targetAgentId,
          requestId: `perm-${targetAgentId}`,
          resolution: { outcome: "approved", optionId: "allow" },
        },
      });
      session.emitServerMessage({
        type: "agent.background_work.update",
        payload: {
          agentId: targetAgentId,
          items: [],
        },
      });
    }

    const collectAgentEventKeys = (messages: readonly SessionOutboundMessage[]) => {
      const eventTypes = new Set([
        "agent_attention_required",
        "agent_permission_request",
        "agent_permission_resolved",
        "agent.background_work.update",
      ]);
      return messages.flatMap((m) =>
        eventTypes.has(m.type) && "agentId" in m.payload ? [`${m.type}:${m.payload.agentId}`] : [],
      );
    };
    expect(collectAgentEventKeys(emittedBySource.get(capableSource) ?? [])).toEqual([
      "agent_attention_required:ag-managed-1",
      "agent_permission_request:ag-managed-1",
      "agent_permission_resolved:ag-managed-1",
      "agent.background_work.update:ag-managed-1",
      "agent_attention_required:ag-owned-1",
      "agent_permission_request:ag-owned-1",
      "agent_permission_resolved:ag-owned-1",
      "agent.background_work.update:ag-owned-1",
    ]);
    expect(collectAgentEventKeys(emittedBySource.get(legacySource) ?? [])).toEqual([
      "agent_attention_required:ag-owned-1",
      "agent_permission_request:ag-owned-1",
      "agent_permission_resolved:ag-owned-1",
      "agent.background_work.update:ag-owned-1",
    ]);

    emittedBySource.set(capableSource, []);
    emittedBySource.set(legacySource, []);
    await session.handleMessage(
      { type: "fetch_agent_request", requestId: "req-single-cap", agentId: managedAgent.id },
      capableSource,
    );
    await session.handleMessage(
      { type: "fetch_agent_request", requestId: "req-single-leg", agentId: managedAgent.id },
      legacySource,
    );
    expect(
      findByType(emittedBySource.get(capableSource) ?? [], "fetch_agent_response")?.payload,
    ).toMatchObject({
      agent: { id: managedAgent.id, workspaceId: createdWorkspace.id },
      project: null,
      error: null,
    });
    expect(
      findByType(emittedBySource.get(legacySource) ?? [], "fetch_agent_response")?.payload,
    ).toEqual({
      requestId: "req-single-leg",
      agent: null,
      project: null,
      error: null,
    });
  } finally {
    await session.cleanup();
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test("legacy clients still receive fetch_agent_response when an agent's project was removed", async () => {
  const { tempHome, ownedRepo, projects, workspaces, emittedBySource, session, legacySource } =
    setupProjectlessSessionHarness();

  try {
    const danglingWorkspace = createPersistedWorkspaceRecord({
      workspaceId: "wks_removedproj0001",
      projectId: "prj_deleted",
      cwd: ownedRepo,
      kind: "directory",
      displayName: "Removed project workspace",
      createdAt: "2026-07-01T00:00:00.000Z",
      updatedAt: "2026-07-01T00:00:00.000Z",
      archivedAt: "2026-07-01T01:00:00.000Z",
    });
    workspaces.set(danglingWorkspace.workspaceId, danglingWorkspace);
    projects.delete("prj_deleted");
    const danglingAgent = makeManagedAgent({
      id: "ag-dangling-1",
      cwd: ownedRepo,
      workspaceId: danglingWorkspace.workspaceId,
      lifecycle: "idle",
      updatedAt: "2026-07-01T00:01:00.000Z",
    });
    session.agentManager.getAgent = (agentId: string) =>
      agentId === danglingAgent.id ? danglingAgent : null;

    await session.handleMessage(
      { type: "fetch_agent_request", requestId: "req-dangling", agentId: danglingAgent.id },
      legacySource,
    );

    expect(
      findByType(emittedBySource.get(legacySource) ?? [], "fetch_agent_response")?.payload,
    ).toMatchObject({
      requestId: "req-dangling",
      agent: { id: danglingAgent.id, workspaceId: danglingWorkspace.workspaceId },
      project: null,
      error: null,
    });
  } finally {
    await session.cleanup();
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test("legacy clients exclude projectless rows before pagination limits and counts across workspace, agent, and history requests", async () => {
  const {
    tempHome,
    ownedWorkspace,
    workspaces,
    agentStorage,
    emittedBySource,
    session,
    capableSource,
    legacySource,
  } = setupProjectlessSessionHarness();

  try {
    await session.handleMessage(
      {
        type: "workspace.create.request",
        requestId: "req-create-managed",
        source: { kind: "managed_directory" },
      },
      capableSource,
    );
    const createdWorkspace = findByType(
      emittedBySource.get(capableSource) ?? [],
      "workspace.create.response",
    )!.payload.workspace!;

    const projectlessPersisted = workspaces.get(createdWorkspace.id)!;
    workspaces.set(createdWorkspace.id, {
      ...projectlessPersisted,
      updatedAt: "2026-07-02T00:00:00.000Z",
    });

    const ownedAgent = makeStoredAgent({
      id: "ag-owned-1",
      cwd: ownedWorkspace.cwd,
      workspaceId: ownedWorkspace.workspaceId,
      status: "idle",
      updatedAt: "2026-07-01T00:00:00.000Z",
    });
    const projectlessAgent = makeStoredAgent({
      id: "ag-projectless-1",
      cwd: projectlessPersisted.cwd,
      workspaceId: projectlessPersisted.workspaceId,
      status: "idle",
      updatedAt: "2026-07-02T00:00:00.000Z",
    });
    await agentStorage.upsert(projectlessAgent);
    await agentStorage.upsert(ownedAgent);

    emittedBySource.set(legacySource, []);

    await session.handleMessage(
      { type: "fetch_workspaces_request", requestId: "req-ws-page", page: { limit: 1 } },
      legacySource,
    );
    await session.handleMessage(
      {
        type: "fetch_agents_request",
        requestId: "req-ag-page",
        scope: "active",
        page: { limit: 1 },
      },
      legacySource,
    );
    await session.handleMessage(
      {
        type: "fetch_agent_history_request",
        requestId: "req-hist-page",
        page: { limit: 1 },
      },
      legacySource,
    );

    const wsResponse = findByType(
      emittedBySource.get(legacySource) ?? [],
      "fetch_workspaces_response",
    );
    expect(wsResponse?.payload.entries.map((entry) => entry.id)).toEqual([
      ownedWorkspace.workspaceId,
    ]);
    expect(wsResponse?.payload.pageInfo).toEqual({
      nextCursor: null,
      prevCursor: null,
      hasMore: false,
      totalCount: 1,
    });

    const agentsResponse = findByType(
      emittedBySource.get(legacySource) ?? [],
      "fetch_agents_response",
    );
    expect(agentsResponse?.payload.entries.map((entry) => entry.agent.id)).toEqual([ownedAgent.id]);
    expect(agentsResponse?.payload.pageInfo).toEqual({
      nextCursor: null,
      prevCursor: null,
      hasMore: false,
      totalCount: 1,
    });

    const historyResponse = findByType(
      emittedBySource.get(legacySource) ?? [],
      "fetch_agent_history_response",
    );
    expect(historyResponse?.payload.entries.map((entry) => entry.agent.id)).toEqual([
      ownedAgent.id,
    ]);
    expect(historyResponse?.payload.pageInfo).toEqual({
      nextCursor: null,
      prevCursor: null,
      hasMore: false,
    });
  } finally {
    await session.cleanup();
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test("searching agent history finds an agent by the name of its workspace without a project", async () => {
  const { tempHome, workspaces, agentStorage, emittedBySource, session, capableSource } =
    setupProjectlessSessionHarness();

  try {
    await session.handleMessage(
      {
        type: "workspace.create.request",
        requestId: "req-create-managed",
        source: { kind: "managed_directory" },
      },
      capableSource,
    );
    const createdWorkspace = findByType(
      emittedBySource.get(capableSource) ?? [],
      "workspace.create.response",
    )!.payload.workspace!;
    const persisted = workspaces.get(createdWorkspace.id)!;
    workspaces.set(createdWorkspace.id, { ...persisted, title: "Sort invoices" });
    await agentStorage.upsert(
      makeStoredAgent({
        id: "ag-projectless-search",
        cwd: persisted.cwd,
        workspaceId: persisted.workspaceId,
        status: "idle",
        updatedAt: "2026-07-02T00:00:00.000Z",
      }),
    );

    emittedBySource.set(capableSource, []);
    await session.handleMessage(
      {
        type: "fetch_agent_history_request",
        requestId: "req-hist-search",
        search: "invoices",
        sort: [{ key: "updated_at", direction: "desc" }],
        page: { limit: 10 },
      },
      capableSource,
    );

    const response = findByType(
      emittedBySource.get(capableSource) ?? [],
      "fetch_agent_history_response",
    );
    expect(response?.payload.entries.map((entry) => entry.agent.id)).toEqual([
      "ag-projectless-search",
    ]);
  } finally {
    await session.cleanup();
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test("the archived-workspace head lists a projectless workspace only for clients that can show it", async () => {
  const {
    tempHome,
    ownedWorkspace,
    workspaces,
    emittedBySource,
    session,
    capableSource,
    legacySource,
  } = setupProjectlessSessionHarness();

  try {
    await session.handleMessage(
      {
        type: "workspace.create.request",
        requestId: "req-create-managed",
        source: { kind: "managed_directory" },
      },
      capableSource,
    );
    const created = findByType(
      emittedBySource.get(capableSource) ?? [],
      "workspace.create.response",
    )!.payload.workspace!;
    workspaces.set(created.id, {
      ...workspaces.get(created.id)!,
      archivedAt: "2026-07-03T00:00:00.000Z",
    });
    workspaces.set(ownedWorkspace.workspaceId, {
      ...ownedWorkspace,
      archivedAt: "2026-07-02T00:00:00.000Z",
    });

    const headFor = async (source: object, requestId: string) => {
      emittedBySource.set(source, []);
      await session.handleMessage(
        { type: "workspace.archive.sync.request", requestId, args: {} },
        source,
      );
      const response = findByType(
        emittedBySource.get(source) ?? [],
        "workspace.archive.sync.response",
      );
      return response?.payload.snapshot?.items.map((item) => item.value.workspaceId);
    };

    expect(await headFor(capableSource, "req-head-capable")).toEqual([
      created.id,
      ownedWorkspace.workspaceId,
    ]);
    expect(await headFor(legacySource, "req-head-legacy")).toEqual([ownedWorkspace.workspaceId]);
  } finally {
    await session.cleanup();
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test("resume_agent_request keeps the stored Claude prompt snapshot receipt the wire left out", async () => {
  const receipt = { sessionId: "claude-session", detached: true };
  const stored: StoredAgentRecord = {
    ...makeStoredAgent({
      id: "agent-claude",
      cwd: REPO_CWD,
      updatedAt: "2026-12-01T00:00:00.000Z",
    }),
    provider: "claude",
    config: { provider: "claude", cwd: REPO_CWD },
    persistence: {
      provider: "claude",
      sessionId: "claude-session",
      metadata: { cwd: REPO_CWD, claudePromptSnapshot: receipt },
    },
  };
  const resumedHandles: AgentPersistenceHandle[] = [];
  const session = createSessionForWorkspaceTests({
    agentStorage: {
      listByProviderSession: async (provider: string, sessionId: string) =>
        provider === "claude" && sessionId === "claude-session" ? [stored] : [],
    },
    agentManager: {
      resumeAgentFromPersistence: async (handle: AgentPersistenceHandle) => {
        resumedHandles.push(handle);
        throw new Error("stop after capturing the handle");
      },
    },
  });

  try {
    // The client only has the wire projection, which never carries the receipt.
    await session.handleMessage({
      type: "resume_agent_request",
      requestId: "resume-claude",
      handle: { provider: "claude", sessionId: "claude-session", metadata: { cwd: REPO_CWD } },
    });

    expect(resumedHandles).toEqual([
      {
        provider: "claude",
        sessionId: "claude-session",
        metadata: { cwd: REPO_CWD, claudePromptSnapshot: receipt },
      },
    ]);
  } finally {
    await session.cleanup();
  }
});

test("a scoped session is authorized from active and archived workspaces without reading every record", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "session-scope-registry-")));
  const database = openTestWorkspaceDatabase();
  const queries: RecordedQuery[] = [];
  const workspaceRegistry = createTestWorkspaceRegistry({
    paseoHome: root,
    database: interceptDatabase(database, { onQuery: (query) => void queries.push(query) }),
  });
  const granted = path.join(root, "granted");
  for (const [workspaceId, cwd, archivedAt] of [
    ["ws-active", path.join(granted, "active"), null],
    ["ws-archived", path.join(granted, "archived"), "2026-03-02T00:00:00.000Z"],
    ["ws-outside", path.join(root, "outside"), "2026-03-02T00:00:00.000Z"],
  ] as const) {
    await workspaceRegistry.upsert(scopedWorkspace({ workspaceId, cwd, archivedAt }));
  }
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests({
    workspaceRegistry,
    scope: { pathPrefixes: [granted] },
    onMessage: (message) => emitted.push(message),
  });
  workspaceRegistry.peekNearDirectories([root]);
  queries.length = 0;

  for (const workspaceId of ["ws-active", "ws-archived", "ws-outside"]) {
    await session.handleMessage({
      type: "workspace.title.set.request",
      workspaceId,
      title: "renamed",
      requestId: workspaceId,
    });
  }

  const tableScans = queries.flatMap((query) => explainQuery(database, query).tableScans);
  expect(tableScans).toEqual([]);
  expect((await workspaceRegistry.get("ws-active"))?.title).toBe("renamed");
  expect((await workspaceRegistry.get("ws-archived"))?.title).toBe("renamed");
  expect((await workspaceRegistry.get("ws-outside"))?.title).toBeNull();
  expect(findByType(emitted, "rpc_error")?.payload).toMatchObject({
    requestId: "ws-outside",
    code: "access_denied",
  });
  rmSync(root, { recursive: true, force: true });
});

function scopedWorkspace(input: { workspaceId: string; cwd: string; archivedAt: string | null }) {
  return createPersistedWorkspaceRecord({
    ...input,
    projectId: "prj-scope",
    kind: "directory",
    displayName: input.workspaceId,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
  });
}

test("a path inside an archived workspace the session was not granted stays denied", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "session-scope-nested-")));
  const repo = path.join(root, "repo");
  mkdirSync(path.join(repo, "private", "deep"), { recursive: true });
  mkdirSync(path.join(repo, "src"), { recursive: true });
  mkdirSync(path.join(repo, "linked"), { recursive: true });
  const link = path.join(root, "link");
  symlinkSync(repo, link, process.platform === "win32" ? "junction" : "dir");
  const workspaceRegistry = createTestWorkspaceRegistry({ paseoHome: root });
  await workspaceRegistry.upsert(
    scopedWorkspace({ workspaceId: "ws-granted", cwd: repo, archivedAt: null }),
  );
  await workspaceRegistry.upsert(
    scopedWorkspace({
      workspaceId: "ws-private",
      cwd: path.join(repo, "private"),
      archivedAt: "2026-03-02T00:00:00.000Z",
    }),
  );
  await workspaceRegistry.upsert(
    scopedWorkspace({
      workspaceId: "ws-private-linked",
      cwd: path.join(link, "linked"),
      archivedAt: "2026-03-02T00:00:00.000Z",
    }),
  );
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests({
    workspaceRegistry,
    scope: { workspaceIds: ["ws-granted"] },
    onMessage: (message) => emitted.push(message),
  });

  const requests = {
    "inside-grant": path.join(repo, "src"),
    "nested-archive": path.join(repo, "private", "deep"),
    "nested-archive-by-link": path.join(link, "private", "deep"),
    "archive-saved-by-link": path.join(repo, "linked"),
  };
  for (const [requestId, cwd] of Object.entries(requests)) {
    await session.handleMessage({ type: "checkout_status_request", cwd, requestId });
  }

  const answers = emitted.flatMap((message) => {
    if (message.type === "checkout_status_response") {
      return [[message.payload.requestId, "answered"]];
    }
    return message.type === "rpc_error" ? [[message.payload.requestId, message.payload.code]] : [];
  });
  expect(answers).toEqual([
    ["inside-grant", "answered"],
    ["nested-archive", "access_denied"],
    ["nested-archive-by-link", "access_denied"],
    ["archive-saved-by-link", "access_denied"],
  ]);
  rmSync(root, { recursive: true, force: true });
});

test("a scoped request is denied while saved workspaces cannot be looked up", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "session-scope-unavailable-")));
  const workspaceRegistry = createTestWorkspaceRegistry({ paseoHome: root });
  await workspaceRegistry.upsert(
    scopedWorkspace({ workspaceId: "ws-granted", cwd: root, archivedAt: null }),
  );
  workspaceRegistry.peekNearDirectories = () => undefined;
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests({
    workspaceRegistry,
    scope: { workspaceIds: ["ws-granted"] },
    onMessage: (message) => emitted.push(message),
  });

  await session.handleMessage({ type: "checkout_status_request", cwd: root, requestId: "status" });

  expect(emitted).toContainEqual({
    type: "rpc_error",
    payload: expect.objectContaining({ requestId: "status", code: "access_denied" }),
  });
  rmSync(root, { recursive: true, force: true });
});

test("a project grant covers an archived workspace saved through a link", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "session-scope-project-")));
  const repo = path.join(root, "repo");
  mkdirSync(path.join(repo, "src"), { recursive: true });
  const link = path.join(root, "link");
  symlinkSync(repo, link, process.platform === "win32" ? "junction" : "dir");
  const workspaceRegistry = createTestWorkspaceRegistry({ paseoHome: root });
  await workspaceRegistry.upsert(
    scopedWorkspace({
      workspaceId: "ws-archived",
      cwd: link,
      archivedAt: "2026-03-02T00:00:00.000Z",
    }),
  );
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests({
    workspaceRegistry,
    scope: { projectIds: ["prj-scope"] },
    onMessage: (message) => emitted.push(message),
  });

  await session.handleMessage({
    type: "checkout_status_request",
    cwd: path.join(repo, "src"),
    requestId: "status",
  });

  expect(findByType(emitted, "rpc_error")).toBeUndefined();
  expect(findByType(emitted, "checkout_status_response")?.payload.requestId).toBe("status");
  rmSync(root, { recursive: true, force: true });
});

test("a grant for an archived workspace covers its own directory", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "session-scope-archived-")));
  const repo = path.join(root, "repo");
  mkdirSync(repo, { recursive: true });
  const link = path.join(root, "link");
  symlinkSync(repo, link, process.platform === "win32" ? "junction" : "dir");
  const workspaceRegistry = createTestWorkspaceRegistry({ paseoHome: root });
  await workspaceRegistry.upsert(
    scopedWorkspace({
      workspaceId: "ws-archived",
      cwd: link,
      archivedAt: "2026-03-02T00:00:00.000Z",
    }),
  );
  const emitted: SessionOutboundMessage[] = [];
  const session = createSessionForWorkspaceTests({
    workspaceRegistry,
    scope: { workspaceIds: ["ws-archived"] },
    onMessage: (message) => emitted.push(message),
  });

  await session.handleMessage({ type: "checkout_status_request", cwd: repo, requestId: "status" });

  expect(findByType(emitted, "rpc_error")).toBeUndefined();
  expect(findByType(emitted, "checkout_status_response")?.payload.requestId).toBe("status");
  rmSync(root, { recursive: true, force: true });
});
