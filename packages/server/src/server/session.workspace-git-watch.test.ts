import { createWorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";
import { createAgentMessageDeliveryStub } from "./test-utils/session-stubs.js";
import {
  createMessageReceiptsStub,
  createTestCreationService,
  createTestProjectConfigResources,
} from "./test-utils/session-stubs.js";
import { describe, expect, test, vi } from "vitest";
import path from "node:path";
import type pino from "pino";
import { buildServiceTunnelExposureId } from "./tunnels/index.js";
import { Session, type SessionOptions } from "./session.js";
import { ProjectIconStore } from "../utils/project-custom-icon.js";
import { TunnelManager } from "./tunnels/index.js";
import { OWNER_PERMISSIONS } from "./authorization/index.js";
import { asInternals, createStub } from "./test-utils/class-mocks.js";
import { createProviderSnapshotManagerStub } from "./test-utils/session-stubs.js";
import { WorkspaceScriptRuntimeStore } from "./workspace-script-runtime-store.js";
import type {
  WorkspaceGitListener,
  WorkspaceGitRuntimeSnapshot,
  WorkspaceGitService,
} from "./workspace-git-service.js";
import type { SessionOutboundMessage, WorkspaceDescriptorPayload } from "./messages.js";
import {
  createPersistedProjectRecord,
  createPersistedWorkspaceRecord,
} from "./workspace-registry.js";
import { createNoopWorkspaceGitService } from "./test-utils/workspace-git-service-stub.js";
import { ACTIVE_WORKSPACE_POLICY_DEFAULTS } from "./session/workspace-git-observer/active-workspace-policy.js";
import type { WorkspaceGitObserverService } from "./session/workspace-git-observer/workspace-git-observer-service.js";

interface SessionInternals {
  buildWorkspaceDescriptorMap: () => Promise<Map<string, unknown>>;
  workspaceGitObserver: WorkspaceGitObserverService;
  listAgentPayloads: () => Promise<unknown[]>;
}

// The observer's single public registration entry is syncObservers(descriptors); these
// integration tests drive it with a minimal git descriptor for one workspace, then push
// snapshots through the captured WorkspaceGitService listener.
function syncGitObserver(session: Session, cwd: string, workspaceId: string): void {
  asInternals<SessionInternals>(session).workspaceGitObserver.syncObservers([
    {
      id: workspaceId,
      workspaceDirectory: cwd,
      projectKind: "git",
    } as unknown as WorkspaceDescriptorPayload,
  ]);
}

type CheckoutStatusUpdatePayload = Extract<
  SessionOutboundMessage,
  { type: "checkout_status_update" }
>["payload"];
type WorkspaceUpdatePayload = Extract<
  SessionOutboundMessage,
  { type: "workspace_update" }
>["payload"];

function getWorkspaceUpdates(
  emitted: Array<{ type: string; payload: unknown }>,
): Array<{ type: "workspace_update"; payload: WorkspaceUpdatePayload }> {
  return emitted.filter((message) => message.type === "workspace_update") as Array<{
    type: "workspace_update";
    payload: WorkspaceUpdatePayload;
  }>;
}

const REPO_CWD = path.resolve("/tmp/repo");
const REPO_SUBSCRIPTION_REQUEST_ID = `subscription:${REPO_CWD}`;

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
      forge: "github",
      featuresEnabled: true,
      pullRequest: null,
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

function createSessionForWorkspaceGitWatchTests(options?: {
  onBranchChanged?: (
    workspaceId: string,
    oldBranch: string | null,
    newBranch: string | null,
  ) => void;
  tunnelManager?: TunnelManager;
  scriptRuntimeStore?: WorkspaceScriptRuntimeStore;
  liveAgents?: Map<
    string,
    {
      id: string;
      cwd: string;
      workspaceId?: string;
      lifecycle: string;
      pendingPermissions?: Map<string, unknown>;
      attention?: { requiresAttention: boolean; reason: string | null };
      updatedAt?: Date;
      lastUserMessageAt?: Date | null;
      internal?: boolean;
      background?: boolean;
    }
  >;
  storedAgents?: Map<
    string,
    {
      id: string;
      cwd: string;
      workspaceId?: string;
      archivedAt?: string | null;
    }
  >;
}): {
  session: Session;
  emitted: Array<{ type: string; payload: unknown }>;
  projects: Map<string, ReturnType<typeof createPersistedProjectRecord>>;
  workspaces: Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>;
  workspaceGitService: WorkspaceGitService & {
    registerWorkspace: ReturnType<typeof vi.fn>;

    getSnapshot: ReturnType<typeof vi.fn>;
    refresh: ReturnType<typeof vi.fn>;
    requestWorkingTreeWatch: ReturnType<typeof vi.fn>;
    scheduleRefreshForCwd: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
  };
  subscriptions: Array<{
    params: { cwd: string };
    listener: WorkspaceGitListener;
    unsubscribe: ReturnType<typeof vi.fn>;
  }>;
} {
  const emitted: Array<{ type: string; payload: unknown }> = [];
  const projects = new Map<string, ReturnType<typeof createPersistedProjectRecord>>();
  const workspaces = new Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>();
  const subscriptions: Array<{
    params: { cwd: string };
    listener: WorkspaceGitListener;
    unsubscribe: ReturnType<typeof vi.fn>;
  }> = [];
  const logger = {
    child: () => logger,
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  const workspaceGitService = {
    ...createNoopWorkspaceGitService(),
    registerWorkspace: vi.fn((params: { cwd: string }, listener: WorkspaceGitListener) => {
      const unsubscribe = vi.fn();
      subscriptions.push({
        params,
        listener,
        unsubscribe,
      });
      return {
        unsubscribe,
      };
    }),

    getGitSnapshot: vi.fn(async (cwd: string) => createWorkspaceRuntimeSnapshot(cwd)),
    getSnapshot: vi.fn(async (cwd: string) => createWorkspaceRuntimeSnapshot(cwd)),
    refresh: vi.fn(async () => {}),
    requestWorkingTreeWatch: vi.fn(async (cwd: string) => ({
      repoRoot: cwd,
      unsubscribe: vi.fn(),
    })),
    scheduleRefreshForCwd: vi.fn(),
    dispose: vi.fn(),
  };

  const session = new Session({
    workspaceRuntimeStore: createWorkspaceRuntimeStore(),
    messageReceipts: createMessageReceiptsStub(),
    agentMessages: createAgentMessageDeliveryStub(),
    creationService: createTestCreationService(),
    ...createTestProjectConfigResources(),
    clientId: "test-client",
    permissions: OWNER_PERMISSIONS,
    onMessage: (message) => emitted.push(message as { type: string; payload: unknown }),
    logger: createStub<pino.Logger>(logger),
    downloadTokenStore: createStub<SessionOptions["downloadTokenStore"]>({}),
    pushNotifications: createStub<SessionOptions["pushNotifications"]>({}),
    paseoHome: "/tmp/paseo-test",
    projectIconStore: new ProjectIconStore({ paseoHome: "/tmp/paseo-test" }),
    agentManager: createStub<SessionOptions["agentManager"]>({
      subscribe: () => () => {},
      listAgents: () => Array.from(options?.liveAgents?.values() ?? []),
      listProviderSubagentActivity: () => [],
      getAgent: (agentId: string) => options?.liveAgents?.get(agentId) ?? null,
    }),
    agentStorage: createStub<SessionOptions["agentStorage"]>({
      onRecordChange: () => () => {},
      listAll: async () => [],
      listActive: async () => [],
      listByWorkspaces: async () => [],
      lastUserMessageAtByWorkspace: async () => new Map<string, string>(),
      get: async (agentId: string) => options?.storedAgents?.get(agentId) ?? null,
    }),
    projectRegistry: createStub<SessionOptions["projectRegistry"]>({
      subscribeToMutations: () => () => {},
      initialize: async () => {},
      existsOnDisk: async () => true,
      list: async () => Array.from(projects.values()),
      get: async (projectId: string) => projects.get(projectId) ?? null,
      upsert: async (record: ReturnType<typeof createPersistedProjectRecord>) => {
        projects.set(record.projectId, record);
      },
      archive: async (projectId: string, archivedAt: string) => {
        const existing = projects.get(projectId);
        if (!existing) return;
        projects.set(projectId, { ...existing, archivedAt, updatedAt: archivedAt });
      },
      remove: async (projectId: string) => {
        projects.delete(projectId);
      },
    }),
    workspaceRegistry: createStub<SessionOptions["workspaceRegistry"]>({
      subscribeToMutations: () => () => {},
      subscribeBeforePublish: () => () => {},
      isPublicationDeferred: () => false,
      isBroadcastDeferred: () => false,
      waitForDeferredPublication: async () => false,
      initialize: async () => {},
      existsOnDisk: async () => true,
      listAll: async () => Array.from(workspaces.values()),
      listActive: async () =>
        Array.from(workspaces.values()).filter((record) => !record.archivedAt),
      get: async (workspaceId: string) => workspaces.get(workspaceId) ?? null,
      upsert: async (record: ReturnType<typeof createPersistedWorkspaceRecord>) => {
        workspaces.set(record.workspaceId, record);
      },
      archive: async (workspaceId: string, archivedAt: string) => {
        const existing = workspaces.get(workspaceId);
        if (!existing) return;
        workspaces.set(workspaceId, { ...existing, archivedAt, updatedAt: archivedAt });
      },
      remove: async (workspaceId: string) => {
        workspaces.delete(workspaceId);
      },
    }),
    checkoutDiffManager: createStub<SessionOptions["checkoutDiffManager"]>({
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
    workspaceGitService,
    mcpBaseUrl: null,
    stt: null,
    tts: null,
    providerSnapshotManager: createProviderSnapshotManagerStub().manager,
    terminalManager: null,
    tunnelManager: options?.tunnelManager,
    scriptRuntimeStore: options?.scriptRuntimeStore,
    onBranchChanged: options?.onBranchChanged,
    getDaemonTcpPort: () => 6767,
  });

  asInternals<SessionInternals>(session).listAgentPayloads = async () => [];

  return {
    session,
    emitted,
    projects,
    workspaces,
    workspaceGitService,
    subscriptions,
  };
}

function seedGitWorkspace(input: {
  projects: Map<string, ReturnType<typeof createPersistedProjectRecord>>;
  workspaces: Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>;
  projectId: string;
  workspaceId: string;
  cwd: string;
  name: string;
}) {
  input.projects.set(
    input.projectId,
    createPersistedProjectRecord({
      projectId: input.projectId,
      rootPath: input.cwd,
      displayName: "repo",
      kind: "git",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
  );
  input.workspaces.set(
    input.workspaceId,
    createPersistedWorkspaceRecord({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      cwd: input.cwd,
      displayName: input.name,
      kind: "local_checkout",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
  );
}

describe("workspace git watch targets", () => {
  test("emits one workspace_update when the workspace git service emits a changed snapshot", async () => {
    const { session, emitted, projects, workspaces, workspaceGitService, subscriptions } =
      createSessionForWorkspaceGitWatchTests();
    const sessionAny = asInternals<SessionInternals>(session);
    seedGitWorkspace({
      projects,
      workspaces,
      projectId: "proj-1",
      workspaceId: "ws-10",
      cwd: REPO_CWD,
      name: "main",
    });
    await session.handleMessage({
      type: "fetch_workspaces_request",
      requestId: "workspace-demand",
      subscribe: {},
    });

    let descriptor = {
      id: "ws-10",
      projectId: "proj-1",
      projectDisplayName: "repo",
      projectRootPath: REPO_CWD,
      projectKind: "git",
      workspaceKind: "local_checkout",
      name: "main",
      status: "done",
      activityAt: null,
      diffStat: { additions: 1, deletions: 0 },
      workspaceDirectory: REPO_CWD,
    };

    sessionAny.buildWorkspaceDescriptorMap = async () => new Map([[descriptor.id, descriptor]]);

    syncGitObserver(session, REPO_CWD, "ws-10");

    expect(workspaceGitService.registerWorkspace).toHaveBeenCalledWith(
      { cwd: REPO_CWD },
      expect.any(Function),
    );

    descriptor = {
      ...descriptor,
      name: "renamed-branch",
    };

    subscriptions[0]?.listener(
      createWorkspaceRuntimeSnapshot(REPO_CWD, {
        git: {
          currentBranch: "renamed-branch",
        },
      }),
    );

    await vi.waitFor(() => expect(getWorkspaceUpdates(emitted)).toHaveLength(1));

    const workspaceUpdates = getWorkspaceUpdates(emitted);
    expect(workspaceUpdates).toHaveLength(1);
    expect(workspaceUpdates[0]?.payload).toMatchObject({
      kind: "upsert",
      workspace: {
        id: "ws-10",
        name: "renamed-branch",
        diffStat: { additions: 1, deletions: 0 },
      },
    });

    await session.cleanup();
  });

  test("emits checkout_status_update to a client subscribed to the workspace git target", async () => {
    const { session, emitted, projects, workspaces, workspaceGitService, subscriptions } =
      createSessionForWorkspaceGitWatchTests();
    seedGitWorkspace({
      projects,
      workspaces,
      projectId: "proj-1",
      workspaceId: "ws-10",
      cwd: REPO_CWD,
      name: "main",
    });
    await session.handleMessage({
      type: "fetch_workspaces_request",
      requestId: "workspace-demand",
      subscribe: {},
    });

    syncGitObserver(session, REPO_CWD, "ws-10");
    emitted.length = 0;

    subscriptions[0]?.listener(
      createWorkspaceRuntimeSnapshot(REPO_CWD, {
        git: {
          currentBranch: "feature/server-push",
          isDirty: true,
          aheadBehind: { ahead: 3, behind: 1 },
          aheadOfOrigin: 3,
          behindOfOrigin: 1,
        },
      }),
    );

    const statusUpdates = emitted.filter(
      (message) => message.type === "checkout_status_update",
    ) as Array<{ type: "checkout_status_update"; payload: CheckoutStatusUpdatePayload }>;
    expect(statusUpdates).toHaveLength(1);
    expect(statusUpdates[0]?.payload).toMatchObject({
      cwd: REPO_CWD,
      isGit: true,
      repoRoot: REPO_CWD,
      currentBranch: "feature/server-push",
      isDirty: true,
      baseRef: "main",
      aheadBehind: { ahead: 3, behind: 1 },
      aheadOfOrigin: 3,
      behindOfOrigin: 1,
      hasRemote: true,
      remoteUrl: "https://github.com/acme/repo.git",
      isPaseoOwnedWorktree: false,
      error: null,
      requestId: REPO_SUBSCRIPTION_REQUEST_ID,
    });
    expect(workspaceGitService.registerWorkspace).toHaveBeenCalledWith(
      { cwd: REPO_CWD },
      expect.any(Function),
    );

    await session.cleanup();
  });

  test("archiving a workspace closes its active service tunnels", async () => {
    const runtimeStore = new WorkspaceScriptRuntimeStore();
    runtimeStore.set({
      workspaceId: "ws-10",
      scriptName: "app",
      type: "service",
      lifecycle: "running",
      terminalId: "term-app",
      exitCode: null,
      port: 4321,
    });
    const tunnelManager = new TunnelManager();
    const closedExposures: string[] = [];
    tunnelManager.registerProvider({
      id: "cloudflared",
      pluginId: "cloudflared-tunnel",
      label: "Cloudflare Tunnel",
      status: async () => ({ status: "available" }),
      open(exposureId, _target, callbacks) {
        callbacks.onEvent({
          type: "ready",
          url: "https://app.trycloudflare.com",
          stability: "ephemeral",
        });
        return {
          async close() {
            closedExposures.push(exposureId);
            callbacks.onClosed();
          },
        };
      },
    });
    const wsExposureId = buildServiceTunnelExposureId("ws-10", "app");
    const otherExposureId = buildServiceTunnelExposureId("ws-other", "app");
    await tunnelManager.expose({
      id: wsExposureId,
      providerId: "cloudflared",
      host: "127.0.0.1",
      port: 4321,
    });
    await tunnelManager.expose({
      id: otherExposureId,
      providerId: "cloudflared",
      host: "127.0.0.1",
      port: 4322,
    });

    const { session, projects, workspaces } = createSessionForWorkspaceGitWatchTests({
      tunnelManager,
      scriptRuntimeStore: runtimeStore,
    });
    seedGitWorkspace({
      projects,
      workspaces,
      projectId: "proj-1",
      workspaceId: "ws-10",
      cwd: "/tmp/repo",
      name: "feature-1",
    });

    await asInternals<{ archiveWorkspaceRecord(workspaceId: string): Promise<void> }>(
      session,
    ).archiveWorkspaceRecord("ws-10");

    expect(closedExposures).toEqual([wsExposureId]);
    expect(tunnelManager.getExposure(wsExposureId)).toBeNull();
    expect(tunnelManager.getExposure(otherExposureId)).not.toBeNull();
    expect(runtimeStore.listForWorkspace("ws-10")).toEqual([]);
    await tunnelManager.closeAll();
    await session.cleanup();
  });

  test("archiving a workspace clears its script runtime entries by opaque workspace id", async () => {
    const runtimeStore = new WorkspaceScriptRuntimeStore();
    runtimeStore.set({
      workspaceId: "ws-10",
      scriptName: "app",
      type: "service",
      lifecycle: "running",
      terminalId: "term-app",
      exitCode: null,
    });

    const { session, projects, workspaces } = createSessionForWorkspaceGitWatchTests({
      scriptRuntimeStore: runtimeStore,
    });
    seedGitWorkspace({
      projects,
      workspaces,
      projectId: "proj-1",
      workspaceId: "ws-10",
      cwd: "/tmp/repo",
      name: "main",
    });

    await asInternals<{ archiveWorkspaceRecord: (workspaceId: string) => Promise<void> }>(
      session,
    ).archiveWorkspaceRecord("ws-10");

    expect(runtimeStore.listForWorkspace("ws-10")).toEqual([]);

    await session.cleanup();
  });

  test("archiving a workspace releases its git watch subscription for the directory", async () => {
    const { session, projects, workspaces, subscriptions } =
      createSessionForWorkspaceGitWatchTests();
    const sessionAny = asInternals<
      SessionInternals & { archiveWorkspaceRecord: (workspaceId: string) => Promise<void> }
    >(session);
    seedGitWorkspace({
      projects,
      workspaces,
      projectId: "proj-1",
      workspaceId: "ws-10",
      cwd: REPO_CWD,
      name: "main",
    });

    syncGitObserver(session, REPO_CWD, "ws-10");
    expect(subscriptions).toHaveLength(1);

    await sessionAny.archiveWorkspaceRecord("ws-10");

    // Re-observing the directory establishes a fresh subscription only if archive
    // tore down the prior one, which is keyed by cwd — not the opaque workspace id.
    syncGitObserver(session, REPO_CWD, "ws-10");
    expect(subscriptions).toHaveLength(2);

    await session.cleanup();
  });

  test("embeds PR status in checkout_status_update for GitHub-inclusive snapshot pushes", async () => {
    const { session, emitted, projects, workspaces, subscriptions } =
      createSessionForWorkspaceGitWatchTests();
    seedGitWorkspace({
      projects,
      workspaces,
      projectId: "proj-1",
      workspaceId: "ws-10",
      cwd: REPO_CWD,
      name: "main",
    });
    await session.handleMessage({
      type: "fetch_workspaces_request",
      requestId: "workspace-demand",
      subscribe: {},
    });

    syncGitObserver(session, REPO_CWD, "ws-10");
    emitted.length = 0;

    subscriptions[0]?.listener(
      createWorkspaceRuntimeSnapshot(REPO_CWD, {
        forge: {
          featuresEnabled: true,
          pullRequest: {
            number: 456,
            url: "https://github.com/acme/repo/pull/456",
            title: "Runtime centralization",
            state: "open",
            baseRefName: "main",
            headRefName: "workspace-git-service",
            isMerged: false,
            checks: [
              {
                name: "test",
                status: "success",
                url: "https://github.com/acme/repo/actions/runs/1",
              },
            ],
            checksStatus: "success",
            reviewDecision: "approved",
            forgeSpecific: {
              forge: "github",
              mergeStateStatus: "CLEAN",
              autoMergeRequest: null,
              viewerCanEnableAutoMerge: true,
              viewerCanDisableAutoMerge: false,
              viewerCanMergeAsAdmin: false,
              viewerCanUpdateBranch: true,
              repository: {
                autoMergeAllowed: true,
                mergeCommitAllowed: true,
                squashMergeAllowed: true,
                rebaseMergeAllowed: false,
                viewerDefaultMergeMethod: "SQUASH",
              },
              isMergeQueueEnabled: false,
              isInMergeQueue: false,
            },
          },
          error: null,
        },
      }),
    );

    const statusUpdate = emitted.find((message) => message.type === "checkout_status_update") as
      | { payload: CheckoutStatusUpdatePayload }
      | undefined;
    expect(statusUpdate?.payload.prStatus).toEqual({
      cwd: REPO_CWD,
      status: {
        forge: "github",
        number: 456,
        url: "https://github.com/acme/repo/pull/456",
        title: "Runtime centralization",
        state: "open",
        repoOwner: undefined,
        repoName: undefined,
        baseRefName: "main",
        headRefName: "workspace-git-service",
        isMerged: false,
        mergeable: "UNKNOWN",
        isDraft: false,
        checks: [
          {
            name: "test",
            status: "success",
            url: "https://github.com/acme/repo/actions/runs/1",
          },
        ],
        checksStatus: "success",
        reviewDecision: "approved",
        forgeSpecific: {
          forge: "github",
          mergeStateStatus: "CLEAN",
          autoMergeRequest: null,
          viewerCanEnableAutoMerge: true,
          viewerCanDisableAutoMerge: false,
          viewerCanMergeAsAdmin: false,
          viewerCanUpdateBranch: true,
          repository: {
            autoMergeAllowed: true,
            mergeCommitAllowed: true,
            squashMergeAllowed: true,
            rebaseMergeAllowed: false,
            viewerDefaultMergeMethod: "SQUASH",
          },
          isMergeQueueEnabled: false,
          isInMergeQueue: false,
        },
        github: {
          mergeStateStatus: "CLEAN",
          autoMergeRequest: null,
          viewerCanEnableAutoMerge: true,
          viewerCanDisableAutoMerge: false,
          viewerCanMergeAsAdmin: false,
          viewerCanUpdateBranch: true,
          repository: {
            autoMergeAllowed: true,
            mergeCommitAllowed: true,
            squashMergeAllowed: true,
            rebaseMergeAllowed: false,
            viewerDefaultMergeMethod: "SQUASH",
          },
          isMergeQueueEnabled: false,
          isInMergeQueue: false,
        },
      },
      forge: "github",
      authState: undefined,
      githubFeaturesEnabled: true,
      error: null,
      requestId: REPO_SUBSCRIPTION_REQUEST_ID,
    });

    await session.cleanup();
  });

  test("checkout_pr_status_request reads pull request status from the workspace git service snapshot", async () => {
    const { session, emitted, workspaceGitService } = createSessionForWorkspaceGitWatchTests();

    workspaceGitService.getSnapshot.mockResolvedValue(
      createWorkspaceRuntimeSnapshot(REPO_CWD, {
        forge: {
          featuresEnabled: true,
          pullRequest: {
            url: "https://github.com/acme/repo/pull/456",
            title: "Runtime centralization",
            state: "merged",
            baseRefName: "main",
            headRefName: "workspace-git-service",
            isMerged: true,
          },
        },
      }),
    );

    await session.handleMessage({
      type: "checkout_pr_status_request",
      cwd: REPO_CWD,
      requestId: "req-pr-status",
    });

    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith(REPO_CWD, { includeForge: true });
    expect(
      emitted.find((message) => message.type === "checkout_pr_status_response")?.payload,
    ).toEqual({
      cwd: REPO_CWD,
      status: {
        forge: "github",
        number: undefined,
        url: "https://github.com/acme/repo/pull/456",
        title: "Runtime centralization",
        state: "merged",
        repoOwner: undefined,
        repoName: undefined,
        baseRefName: "main",
        headRefName: "workspace-git-service",
        isMerged: true,
        mergeable: "UNKNOWN",
        isDraft: false,
        checks: [],
        checksStatus: undefined,
        reviewDecision: undefined,
      },
      forge: "github",
      authState: undefined,
      githubFeaturesEnabled: true,
      error: null,
      requestId: "req-pr-status",
    });
  });

  test("checkout_pr_status_request reads cached snapshot without forcing a refresh", async () => {
    const { session, emitted, workspaceGitService } = createSessionForWorkspaceGitWatchTests();

    await session.handleMessage({
      type: "checkout_pr_status_request",
      cwd: REPO_CWD,
      requestId: "req-pr-cached",
    });

    expect(workspaceGitService.refresh).not.toHaveBeenCalled();
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith(REPO_CWD, { includeForge: true });
    expect(emitted.find((message) => message.type === "checkout_pr_status_response")).toBeDefined();
  });
});

describe("active workspace observation rule", () => {
  test("connect with 100 idle workspaces and 1 active workspace observes only the 1 active workspace", async () => {
    const { session, projects, workspaces, workspaceGitService } =
      createSessionForWorkspaceGitWatchTests();
    const nowMs = Date.now();
    const dayMs = 24 * 60 * 60_000;
    const oldIso = new Date(nowMs - 14 * dayMs).toISOString();
    const recentIso = new Date(nowMs - 5 * 60_000).toISOString();

    projects.set(
      "proj-scale",
      createPersistedProjectRecord({
        projectId: "proj-scale",
        rootPath: path.resolve("/tmp/scale-repo"),
        displayName: "scale-repo",
        kind: "git",
        createdAt: oldIso,
        updatedAt: oldIso,
      }),
    );

    for (let index = 0; index < 100; index += 1) {
      const workspaceId = `ws-idle-${index}`;
      workspaces.set(
        workspaceId,
        createPersistedWorkspaceRecord({
          workspaceId,
          projectId: "proj-scale",
          cwd: path.resolve(`/tmp/scale-repo/idle-${index}`),
          displayName: `idle-${index}`,
          kind: "worktree",
          createdAt: oldIso,
          updatedAt: oldIso,
        }),
      );
    }

    const activeCwd = path.resolve("/tmp/scale-repo/active-one");
    workspaces.set(
      "ws-active",
      createPersistedWorkspaceRecord({
        workspaceId: "ws-active",
        projectId: "proj-scale",
        cwd: activeCwd,
        displayName: "active-one",
        kind: "worktree",
        createdAt: oldIso,
        updatedAt: recentIso,
      }),
    );

    try {
      await session.handleMessage({
        type: "fetch_workspaces_request",
        requestId: "req-scale",
        subscribe: {},
      });

      expect(workspaceGitService.registerWorkspace).toHaveBeenCalledTimes(1);
      expect(workspaceGitService.registerWorkspace).toHaveBeenCalledWith(
        { cwd: activeCwd },
        expect.any(Function),
      );
    } finally {
      await session.cleanup();
    }
  });

  test("reopening an idle workspace via checkout_status_request promotes it to Tier 1, catches up external edits, and expires after the lease", async () => {
    vi.useFakeTimers();
    const startMs = Date.parse("2026-12-07T12:00:00.000Z");
    vi.setSystemTime(startMs);

    const { session, emitted, projects, workspaces, workspaceGitService, subscriptions } =
      createSessionForWorkspaceGitWatchTests();
    const oldIso = new Date(startMs - 10 * 24 * 60 * 60_000).toISOString();
    const idleCwd = path.resolve("/tmp/reopen-idle-repo");

    projects.set(
      "proj-reopen",
      createPersistedProjectRecord({
        projectId: "proj-reopen",
        rootPath: idleCwd,
        displayName: "reopen-repo",
        kind: "git",
        createdAt: oldIso,
        updatedAt: oldIso,
      }),
    );
    workspaces.set(
      "ws-idle",
      createPersistedWorkspaceRecord({
        workspaceId: "ws-idle",
        projectId: "proj-reopen",
        cwd: idleCwd,
        displayName: "idle-branch",
        kind: "local_checkout",
        createdAt: oldIso,
        updatedAt: oldIso,
      }),
    );

    try {
      await session.handleMessage({
        type: "fetch_workspaces_request",
        requestId: "req-sub-reopen",
        subscribe: {},
      });

      // Idle (> 24h, unpinned, done) workspace starts unwatched.
      expect(workspaceGitService.registerWorkspace).not.toHaveBeenCalled();

      // External edit happens while idle; reopening sends checkout_status_request.
      workspaceGitService.getGitSnapshot.mockResolvedValueOnce(
        createWorkspaceRuntimeSnapshot(idleCwd, {
          git: { currentBranch: "edited-on-disk", isDirty: true },
        }),
      );

      await session.handleMessage({
        type: "checkout_status_request",
        cwd: idleCwd,
        requestId: "req-reopen-status",
      });

      // Immediately promoted to Tier 1 and forced fresh catch-up read.
      expect(workspaceGitService.registerWorkspace).toHaveBeenCalledTimes(1);
      expect(workspaceGitService.registerWorkspace).toHaveBeenCalledWith(
        { cwd: idleCwd },
        expect.any(Function),
      );
      expect(workspaceGitService.getGitSnapshot).toHaveBeenCalledWith(idleCwd, {
        force: true,
        reason: "checkout-status-catchup",
      });
      expect(
        emitted.find(
          (message) =>
            message.type === "checkout_status_response" &&
            (message.payload as { requestId?: string }).requestId === "req-reopen-status",
        )?.payload,
      ).toMatchObject({
        cwd: idleCwd,
        currentBranch: "edited-on-disk",
        isDirty: true,
      });

      // Subsequent status read while already live-observed uses cached snapshot without forcing refresh.
      workspaceGitService.getGitSnapshot.mockClear();
      await session.handleMessage({
        type: "checkout_status_request",
        cwd: idleCwd,
        requestId: "req-warm-status",
      });
      expect(workspaceGitService.getGitSnapshot).toHaveBeenCalledWith(idleCwd);

      // Once the 5-minute demand lease expires (plus reconcile debounce), the idle workspace unsubscribes.
      expect(subscriptions[0]?.unsubscribe).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(ACTIVE_WORKSPACE_POLICY_DEFAULTS.demandLeaseMs + 200);
      expect(subscriptions[0]?.unsubscribe).toHaveBeenCalledTimes(1);
    } finally {
      await session.cleanup();
      vi.useRealTimers();
    }
  });

  test("focusing an idle workspace via client_heartbeat promotes it (even for a persisted closed agent) and releases it when focus leaves", async () => {
    const storedAgents = new Map([
      [
        "agent-closed-idle",
        {
          id: "agent-closed-idle",
          cwd: path.resolve("/tmp/focus-idle-repo"),
          workspaceId: "ws-focus-idle",
          archivedAt: null,
        },
      ],
    ]);
    const { session, projects, workspaces, workspaceGitService, subscriptions } =
      createSessionForWorkspaceGitWatchTests({ storedAgents });
    const oldIso = new Date(Date.now() - 10 * 24 * 60 * 60_000).toISOString();
    const idleCwd = path.resolve("/tmp/focus-idle-repo");

    projects.set(
      "proj-focus",
      createPersistedProjectRecord({
        projectId: "proj-focus",
        rootPath: idleCwd,
        displayName: "focus-repo",
        kind: "git",
        createdAt: oldIso,
        updatedAt: oldIso,
      }),
    );
    workspaces.set(
      "ws-focus-idle",
      createPersistedWorkspaceRecord({
        workspaceId: "ws-focus-idle",
        projectId: "proj-focus",
        cwd: idleCwd,
        displayName: "focus-idle",
        kind: "local_checkout",
        createdAt: oldIso,
        updatedAt: oldIso,
      }),
    );

    const source = {};
    session.delivery.attach(source, true);

    try {
      await session.handleMessage(
        {
          type: "fetch_workspaces_request",
          requestId: "req-sub-focus",
          subscribe: {},
        },
        source,
      );
      expect(workspaceGitService.registerWorkspace).not.toHaveBeenCalled();

      await session.handleMessage(
        {
          type: "client_heartbeat",
          deviceType: "web",
          focusedAgentId: "agent-closed-idle",
          lastActivityAt: new Date().toISOString(),
          appVisible: true,
        },
        source,
      );

      await vi.waitFor(() =>
        expect(workspaceGitService.registerWorkspace).toHaveBeenCalledWith(
          { cwd: idleCwd },
          expect.any(Function),
        ),
      );

      // Switching focus away drops Tier 1 demand and releases the idle observer cleanly.
      await session.handleMessage(
        {
          type: "client_heartbeat",
          deviceType: "web",
          focusedAgentId: null,
          lastActivityAt: new Date().toISOString(),
          appVisible: true,
        },
        source,
      );

      await vi.waitFor(() => expect(subscriptions[0]?.unsubscribe).toHaveBeenCalledTimes(1));
    } finally {
      await session.cleanup();
    }
  });
});
