import pino from "pino";
import { describe, expect, test, vi } from "vitest";

import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { OWNER_PERMISSIONS } from "./authorization/index.js";
import type { AgentManagerEvent } from "./agent/agent-manager.js";
import type { SessionOutboundMessage } from "./messages.js";
import { Session, selectTopKEntries, type SessionOptions } from "./session.js";
import {
  asAgentManager,
  asAgentStorage,
  asCheckoutDiffManager,
  asDaemonConfigStore,
  asDownloadTokenStore,
  asGitHubService,
  asPushNotifications,
  asScheduleService,
  asWorkspaceGitService,
  createAgentMessageDeliveryStub,
  createMessageReceiptsStub,
  createProviderSnapshotManagerStub,
  createTestCreationService,
  findByType,
} from "./test-utils/session-stubs.js";
import { createTestProjectConfigStore } from "../test-utils/project-config-store.js";
import {
  createPersistedProjectRecord,
  createPersistedWorkspaceRecord,
} from "./workspace-registry.js";

function createMinimalSession(options?: {
  messages?: SessionOutboundMessage[];
  targetedMessages?: Array<{ source: object; message: SessionOutboundMessage }>;
  agentManager?: Record<string, unknown>;
  agentStorage?: Record<string, unknown>;
  projectRegistry?: Record<string, unknown>;
  workspaceRegistry?: Record<string, unknown>;
  workspaceGitObserver?: Record<string, unknown>;
}) {
  const messages = options?.messages ?? [];
  const targetedMessages = options?.targetedMessages ?? [];
  const session = new Session({
    logger: pino({ level: "silent" }),
    paseoHome: "/tmp/paseo-hotpaths-test",
    permissions: OWNER_PERMISSIONS,
    downloadTokenStore: asDownloadTokenStore(),
    pushNotifications: asPushNotifications(),
    scheduleService: asScheduleService(),
    checkoutDiffManager: asCheckoutDiffManager({}),
    github: asGitHubService({}),
    workspaceGitService: asWorkspaceGitService({}),
    daemonConfigStore: asDaemonConfigStore({
      readServicePorts: async () => undefined,
      get: () => ({ mcp: { injectIntoAgents: false }, providers: {} }),
      onChange: () => () => {},
    }),
    agentManager: asAgentManager({
      subscribe: () => () => {},
      getAgent: () => undefined,
      listAgents: () => [],
      listProviderAvailability: async () => [],
      invalidateProviderAvailability: () => {},
      listProviderSubagentActivity: () => [],
      getAgentBackgroundWorkSummary: () => undefined,
      getAgentWaitingOn: () => 0,
      ...options?.agentManager,
    }),
    projectConfigStore: createTestProjectConfigStore(),
    agentStorage: asAgentStorage({
      get: async () => undefined,
      list: async () => [],
      ...options?.agentStorage,
    }),
    agentMessages: createAgentMessageDeliveryStub(),
    messageReceipts: createMessageReceiptsStub(),
    creationService: createTestCreationService(),
    providerSnapshotManager: createProviderSnapshotManagerStub().manager,
    projectRegistry: {
      list: async () => [],
      get: async () => undefined,
      ...options?.projectRegistry,
    } as unknown as SessionOptions["projectRegistry"],
    workspaceRegistry: {
      get: async () => undefined,
      list: async () => [],
      ...options?.workspaceRegistry,
    } as unknown as SessionOptions["workspaceRegistry"],
    workspaceGitObserver: options?.workspaceGitObserver as SessionOptions["workspaceGitObserver"],
    onMessage: (message) => {
      messages.push(message);
    },
    onMessageToSource: options?.targetedMessages
      ? (source, message) => {
          targetedMessages.push({ source, message });
        }
      : (_source, message) => {
          messages.push(message);
        },
  });
  return { session, messages, targetedMessages };
}

function makeAgentSnapshot(
  overrides: Partial<AgentSnapshotPayload> & { id: string },
): AgentSnapshotPayload {
  return {
    provider: "claude",
    cwd: "/tmp/ws",
    status: "idle",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    lastActivityAt: "2026-01-01T00:00:00.000Z",
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    runtimeInfo: { provider: "claude", sessionId: null, model: null, modeId: null },
    title: overrides.id,
    labels: {},
    workspaceId: "ws-1",
    requiresAttention: false,
    ...overrides,
  };
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

describe("selectTopKEntries", () => {
  test("matches full sort + slice across edge cases and random permutations", () => {
    const compare = (a: { score: number; id: string }, b: { score: number; id: string }) =>
      a.score - b.score || compareStrings(a.id, b.id);

    const items = Array.from({ length: 200 }, (_, i) => ({
      score: ((i * 73 + 19) % 41) - 20,
      id: `item-${String(i).padStart(3, "0")}`,
    }));

    for (const limit of [0, 1, 2, 5, 17, 50, 199, 200, 250, Number.POSITIVE_INFINITY]) {
      const expected = [...items].sort(compare).slice(0, limit);
      const actual = selectTopKEntries(items, limit, compare);
      expect(actual).toEqual(expected);
    }

    expect(selectTopKEntries([], 10, compare)).toEqual([]);
    expect(selectTopKEntries(items, -3, compare)).toEqual([]);
  });
});

describe("Session hot-path optimizations", () => {
  test("forwardAgentStream secondary index delivers exact messages and cleans up on replace, disconnect, and cleanup", async () => {
    const listeners: Array<(event: AgentManagerEvent) => void> = [];
    const targetedMessages: Array<{ source: object; message: SessionOutboundMessage }> = [];
    const { session } = createMinimalSession({
      targetedMessages,
      agentManager: {
        getAgent: (id: string) => ({ id, internal: false }),
        subscribe: (listener: (event: AgentManagerEvent) => void) => {
          listeners.push(listener);
          return () => {};
        },
      },
    });

    const modernSocket = { name: "modern" };
    const selectiveSocket = { name: "selective" };
    const legacySubscribedSocket = { name: "legacy-sub" };
    const legacyImplicitSocket = { name: "legacy-implicit" };

    session.updateClientCapabilities(
      {
        [CLIENT_CAPS.ownedSubscriptions]: true,
        [CLIENT_CAPS.selectiveAgentTimeline]: true,
      },
      modernSocket,
    );
    session.updateClientCapabilities(
      {
        [CLIENT_CAPS.selectiveAgentTimeline]: true,
      },
      selectiveSocket,
    );
    session.updateClientCapabilities({}, legacySubscribedSocket);
    session.updateClientCapabilities({}, legacyImplicitSocket);

    await session.handleMessage(
      {
        type: "agent.timeline.set_subscription.request",
        agentIds: ["agent-1", "agent-2"],
        requestId: "req-modern-1",
      },
      modernSocket,
    );
    await session.handleMessage(
      {
        type: "agent.timeline.set_subscription.request",
        agentIds: ["agent-1"],
        requestId: "req-selective-1",
      },
      selectiveSocket,
    );
    await session.handleMessage(
      {
        type: "agent.timeline.set_subscription.request",
        agentIds: ["agent-1"],
        requestId: "req-legacy-1",
      },
      legacySubscribedSocket,
    );

    const internals = session as unknown as {
      timelineSubscriptions: Map<string, unknown>;
      timelineSubscriptionsByAgentId: Map<string, Set<unknown>>;
    };
    expect(internals.timelineSubscriptionsByAgentId.get("agent-1")?.size).toBe(3);
    expect(internals.timelineSubscriptionsByAgentId.get("agent-2")?.size).toBe(1);

    targetedMessages.length = 0;

    const emitStream = (agentId: string, text: string) => {
      for (const listener of listeners) {
        listener({
          type: "agent_stream",
          agentId,
          event: {
            type: "timeline",
            provider: "claude",
            item: { type: "assistant_message", messageId: `msg-${text}`, text },
          },
        });
      }
    };

    emitStream("agent-1", "hello-1");
    const agent1Receivers = targetedMessages
      .filter((entry) => entry.message.type === "agent_stream")
      .map((entry) => (entry.source as { name: string }).name);
    // All 4 sockets receive agent-1 exactly once (legacySubscribedSocket must NOT get a duplicate).
    expect(agent1Receivers).toEqual(["modern", "selective", "legacy-sub", "legacy-implicit"]);

    targetedMessages.length = 0;
    emitStream("agent-2", "hello-2");
    const agent2Receivers = targetedMessages
      .filter((entry) => entry.message.type === "agent_stream")
      .map((entry) => (entry.source as { name: string }).name);
    // modern is subscribed to agent-2; both legacy sockets get implicit delivery; selective is not subscribed.
    expect(agent2Receivers).toEqual(["modern", "legacy-sub", "legacy-implicit"]);

    // Replace selectiveSocket subscription: drops agent-1, adds agent-3.
    await session.handleMessage(
      {
        type: "agent.timeline.set_subscription.request",
        agentIds: ["agent-3"],
        requestId: "req-selective-2",
      },
      selectiveSocket,
    );
    expect(internals.timelineSubscriptionsByAgentId.get("agent-1")?.size).toBe(2);
    expect(internals.timelineSubscriptionsByAgentId.get("agent-3")?.size).toBe(1);

    // Disconnect modernSocket and verify index cleanup (removes agent-1 and empties agent-2 bucket).
    session.clearAgentTimelineSubscription(modernSocket);
    await Promise.resolve();
    expect(internals.timelineSubscriptionsByAgentId.get("agent-1")?.size).toBe(1);
    expect(internals.timelineSubscriptionsByAgentId.has("agent-2")).toBe(false);

    await session.cleanup();
    expect(internals.timelineSubscriptions.size).toBe(0);
    expect(internals.timelineSubscriptionsByAgentId.size).toBe(0);
  });

  test("listSortedFetchAgentsEntries paginates identically to full sort with bounded top-K heap", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const project = createPersistedProjectRecord({
      projectId: "proj-1",
      projectKey: "repo:proj-1",
      rootPath: "/tmp/proj-1",
      kind: "git",
      displayName: "Proj 1",
      createdAt: now,
      updatedAt: now,
    });
    const workspace = createPersistedWorkspaceRecord({
      workspaceId: "ws-1",
      projectId: project.projectId,
      projectKey: project.projectKey,
      kind: "local_checkout",
      cwd: "/tmp/ws-1",
      displayName: "ws-1",
      createdAt: now,
      updatedAt: now,
    });
    const snapshots: AgentSnapshotPayload[] = Array.from({ length: 60 }, (_, i) => {
      const minute = String((i * 17) % 60).padStart(2, "0");
      const second = String((i * 31) % 60).padStart(2, "0");
      const ts = `2026-03-01T10:${minute}:${second}.000Z`;
      return makeAgentSnapshot({
        id: `agent-${String(i).padStart(3, "0")}`,
        title: `Task ${String((i * 23) % 60).padStart(2, "0")}`,
        createdAt: ts,
        updatedAt: ts,
        lastActivityAt: ts,
        workspaceId: workspace.workspaceId,
      });
    });

    const { session, messages } = createMinimalSession({
      projectRegistry: { get: async () => project, list: async () => [project] },
      workspaceRegistry: {
        get: async (id: string) => (id === workspace.workspaceId ? workspace : undefined),
        listActive: async () => [workspace],
      },
    });
    const placement = {
      projectKey: project.projectId,
      projectName: project.displayName,
      workspaceId: workspace.workspaceId,
      workspaceName: workspace.displayName,
      cwd: workspace.cwd,
      checkout: {
        isGit: true,
        repoRoot: project.rootPath,
        currentBranch: "main",
        isWorktree: false,
      },
    };
    const internals = session as unknown as {
      buildProjectPlacementForWorkspace: () => Promise<typeof placement>;
      agentDirectory: { listCandidates: () => Promise<unknown[]> };
    };
    internals.buildProjectPlacementForWorkspace = async () => placement;
    internals.agentDirectory.listCandidates = async () =>
      snapshots.map((agent) => ({ ...agent, snapshot: () => agent, load: async () => agent }));

    // Collect all pages with limit=7 sorted by updated_at desc
    const collectedIds: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      messages.length = 0;
      await session.handleMessage({
        type: "fetch_agents_request",
        requestId: `page-${page}`,
        page: { limit: 7, ...(cursor ? { cursor } : {}) },
        sort: [{ key: "updated_at", direction: "desc" }],
      });
      const res = findByType(messages, "fetch_agents_response");
      expect(res.payload.pageInfo.totalCount).toBe(snapshots.length);
      for (const entry of res.payload.entries) {
        collectedIds.push(entry.agent.id);
      }
      if (!res.payload.pageInfo.hasMore) {
        expect(res.payload.pageInfo.nextCursor).toBeNull();
        break;
      }
      expect(res.payload.pageInfo.nextCursor).toBeTruthy();
      cursor = res.payload.pageInfo.nextCursor ?? undefined;
    }

    const expectedOrder = [...snapshots]
      .sort(
        (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || compareStrings(a.id, b.id),
      )
      .map((a) => a.id);

    expect(collectedIds).toEqual(expectedOrder);
    await session.cleanup();
  });

  test("handleProjectMutationForSubscription deduplicates active and archived workspaces with Set", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const project = createPersistedProjectRecord({
      projectId: "proj-1",
      projectKey: "repo:proj-1",
      rootPath: "/tmp/proj-1",
      kind: "git",
      displayName: "Proj 1",
      createdAt: now,
      updatedAt: now,
    });
    const wsActive1 = createPersistedWorkspaceRecord({
      workspaceId: "ws-1",
      projectId: project.projectId,
      projectKey: project.projectKey,
      kind: "local_checkout",
      cwd: "/tmp/ws-1",
      displayName: "ws-1",
      createdAt: now,
      updatedAt: now,
    });
    const wsActive2 = createPersistedWorkspaceRecord({
      workspaceId: "ws-2",
      projectId: project.projectId,
      projectKey: project.projectKey,
      kind: "local_checkout",
      cwd: "/tmp/ws-2",
      displayName: "ws-2",
      createdAt: now,
      updatedAt: now,
    });
    const wsDeferred = createPersistedWorkspaceRecord({
      workspaceId: "ws-deferred",
      projectId: project.projectId,
      projectKey: project.projectKey,
      kind: "local_checkout",
      cwd: "/tmp/ws-deferred",
      displayName: "ws-deferred",
      createdAt: now,
      updatedAt: now,
    });

    const removedFromGitObserver: string[] = [];
    const { session } = createMinimalSession({
      workspaceRegistry: {
        listActive: async () => [wsActive1, wsActive2, wsDeferred],
        isBroadcastDeferred: (id: string) => id === "ws-deferred",
      },
    });

    const enqueuedCalls: Array<{ ids: string[]; removedProjectId?: string }> = [];
    const internals = session as unknown as {
      workspaceObservation: {
        forgetWorkspace: (id: string) => void;
      };
      enqueueWorkspaceUpdates: (
        workspaceIds: Set<string>,
        subscription: unknown,
        options?: { removedProjectId?: string },
      ) => Promise<void>;
      handleProjectMutationForSubscription: (
        mutation: { kind: "remove" | "archive"; projectId: string },
        subscription: {
          lastEmittedByWorkspaceId: Map<
            string,
            | { kind: "upsert"; workspace: { projectId: string } }
            | { kind: "remove"; emptyProject?: { projectId: string } }
          >;
          visibleEmptyProjectIds?: Set<string>;
        },
      ) => Promise<void>;
    };
    internals.workspaceObservation.forgetWorkspace = (id: string) => {
      removedFromGitObserver.push(id);
    };
    internals.enqueueWorkspaceUpdates = async (workspaceIds, _subscription, options) => {
      enqueuedCalls.push({
        ids: [...workspaceIds],
        removedProjectId: options?.removedProjectId,
      });
    };

    const subscription = {
      lastEmittedByWorkspaceId: new Map<
        string,
        | { kind: "upsert"; workspace: { projectId: string } }
        | { kind: "remove"; emptyProject?: { projectId: string } }
      >([
        ["ws-1", { kind: "upsert", workspace: { projectId: "proj-1" } }],
        ["ws-archived", { kind: "remove", emptyProject: { projectId: "proj-1" } }],
        ["ws-other", { kind: "upsert", workspace: { projectId: "proj-other" } }],
      ]),
    };

    await internals.handleProjectMutationForSubscription(
      { kind: "remove", projectId: "proj-1" },
      subscription,
    );

    expect(removedFromGitObserver).toEqual(["ws-1", "ws-2", "ws-archived"]);
    expect(enqueuedCalls).toEqual([
      {
        ids: ["ws-1", "ws-archived"],
        removedProjectId: "proj-1",
      },
    ]);

    await session.cleanup();
  });

  test("workspace.mark_unread selects identical best root read agent as chained filter + localeCompare sort", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const workspace = createPersistedWorkspaceRecord({
      workspaceId: "ws-1",
      projectId: "proj-1",
      projectKey: "repo:proj-1",
      kind: "local_checkout",
      cwd: "/tmp/ws-1",
      displayName: "ws-1",
      createdAt: now,
      updatedAt: now,
    });

    const markAgentUnread = vi.fn(async () => {});
    const agents: AgentSnapshotPayload[] = [
      // Excluded: archived
      makeAgentSnapshot({
        id: "agent-archived",
        updatedAt: "2026-05-01T10:00:00.000Z",
        archivedAt: "2026-05-01T10:00:00.000Z",
      }),
      // Excluded: background
      makeAgentSnapshot({
        id: "agent-bg",
        updatedAt: "2026-05-01T10:00:00.000Z",
        background: true,
      }),
      // Excluded: running
      makeAgentSnapshot({
        id: "agent-running",
        status: "running",
        updatedAt: "2026-05-01T10:00:00.000Z",
      }),
      // Excluded: requiresAttention
      makeAgentSnapshot({
        id: "agent-attn",
        requiresAttention: true,
        updatedAt: "2026-05-01T10:00:00.000Z",
      }),
      // Excluded: pending permissions
      makeAgentSnapshot({
        id: "agent-perm",
        pendingPermissions: [{ id: "p1", name: "Bash", kind: "tool" }],
        updatedAt: "2026-05-01T10:00:00.000Z",
      }),
      // Excluded: subagent whose parent is in same workspace
      makeAgentSnapshot({
        id: "agent-child",
        labels: { [PARENT_AGENT_ID_LABEL]: "agent-winner-a" },
        updatedAt: "2026-05-01T10:00:00.000Z",
      }),
      // Eligible tie-breaker loser (same updatedAt, higher id)
      makeAgentSnapshot({
        id: "agent-winner-b",
        status: "closed",
        updatedAt: "2026-04-01T12:00:00.000Z",
      }),
      // Eligible winner (same updatedAt as winner-b, lower id)
      makeAgentSnapshot({
        id: "agent-winner-a",
        status: "error",
        updatedAt: "2026-04-01T12:00:00.000Z",
      }),
      // Eligible older agent
      makeAgentSnapshot({
        id: "agent-older",
        status: "idle",
        updatedAt: "2026-03-01T12:00:00.000Z",
      }),
    ];

    const { session, messages } = createMinimalSession({
      workspaceRegistry: {
        get: async (id: string) => (id === "ws-1" ? workspace : null),
      },
      agentManager: {
        markAgentUnread,
      },
    });
    (
      session as unknown as {
        listAgentPayloads: () => Promise<AgentSnapshotPayload[]>;
      }
    ).listAgentPayloads = async () => agents;

    await session.handleMessage({
      type: "workspace.mark_unread.request",
      requestId: "req-mark-unread-1",
      workspaceId: "ws-1",
    });

    const response = findByType(messages, "workspace.mark_unread.response");
    expect(response.payload).toEqual({
      requestId: "req-mark-unread-1",
      workspaceId: "ws-1",
      markedAgentId: "agent-winner-a",
      success: true,
      error: null,
    });
    expect(markAgentUnread).toHaveBeenCalledWith("agent-winner-a");
    await session.cleanup();
  });
});
