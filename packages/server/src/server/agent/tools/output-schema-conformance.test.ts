import {
  Client as McpClientV2,
  InMemoryTransport as InMemoryTransportV2,
} from "@modelcontextprotocol/client";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { Client as McpClientV1 } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport as InMemoryTransportV1 } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  BROWSER_AUTOMATION_COMMAND_NAMES,
  type BrowserAutomationCommandName,
  type BrowserAutomationDialogEvent,
  type BrowserAutomationErrorCode,
  type BrowserAutomationResult,
} from "@getpaseo/protocol/browser-automation/rpc-schemas";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import type { StoredSchedule } from "@getpaseo/protocol/schedule/types";
import { afterAll, describe, expect, test } from "vitest";

import { createTempDirSync, removeTempDirSync } from "../../../test-utils/temp-dir.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { createTestProjectConfigStore } from "../../../test-utils/project-config-store.js";
import { workspaceReadsFromListAll } from "../../test-utils/workspace-reads.js";
import { BrowserToolsBroker, type BrowserHostClient } from "../../browser-tools/broker.js";
import {
  createPersistedWorkspaceRecord,
  type PersistedProjectRecord,
  type PersistedWorkspaceRecord,
  type ProjectRegistry,
  type WorkspaceRegistry,
} from "../../workspace-registry.js";
import type { WorkspaceArchive } from "../../workspace-archive/index.js";
import type { WorkspaceScriptsService } from "../../session/workspace-scripts/workspace-scripts-service.js";
import type { TerminalManager } from "../../../terminal/terminal-manager.js";
import type { TerminalSession } from "../../../terminal/terminal.js";
import type { ScheduleService } from "../../schedule/service.js";
import type { AgentManager, ManagedAgent } from "../agent-manager.js";
import { createTestEnsureAgentInitialized } from "../test-utils/agent-loading.js";
import type { AgentStorage } from "../agent-storage.js";
import type { AgentMessageDelivery } from "../agent-messages/index.js";
import type { AgentSubscriptions } from "../agent-subscriptions/index.js";
import type { ChangeRequestWatches } from "../change-request-watches/index.js";
import type { ToolHosts } from "../host-operations/index.js";
import { createAgentMcpServer } from "../mcp-server.js";
import type { ProviderSnapshotManager } from "../provider-snapshot-manager.js";
import { createPaseoToolCatalog, type PaseoToolHostDependencies } from "./paseo-tools.js";
import {
  serializePaseoToolOutputSchema,
  toPaseoToolOutputZodSchema,
} from "./paseo-tool-serialization.js";
import type { AgentSession } from "../agent-sdk-types.js";
import { BUILTIN_TOOL_METADATA, isToolAllowedInScope } from "./tool-metadata.js";
import type { PaseoToolDefinition } from "./types.js";

const SERVER_ID = "server-local";
const CALLER_AGENT_ID = "11111111-1111-4111-8111-111111111111";
const TARGET_AGENT_ID = "22222222-2222-4222-8222-222222222222";
const WORKSPACE_ID = "wks-local-1";
const PROJECT_ID = "prj-local-1";
const REPO_CWD = createTempDirSync("paseo-conformance-repo-", { cleanup: "manual" });
const NOW_ISO = "2026-12-20T00:00:00.000Z";
const BROWSER_ID = "33333333-3333-4333-8333-333333333333";

afterAll(() => {
  removeTempDirSync(REPO_CWD);
});

type IdleManagedAgent = Extract<ManagedAgent, { lifecycle: "idle" }>;

function createAgent(id: string, overrides: Partial<IdleManagedAgent> = {}): IdleManagedAgent {
  const session = {} as AgentSession;
  return {
    id,
    provider: "codex",
    cwd: REPO_CWD,
    workspaceId: WORKSPACE_ID,
    lifecycle: "idle",
    activeForegroundTurnId: null,
    activeTurnId: null,
    activeTurnStartedAt: null,
    turnCallers: new Map(),
    permissionCallers: new Map(),
    pendingTurnClaim: null,
    currentModeId: "default",
    availableModes: [{ id: "default", label: "Default" }],
    labels: id === TARGET_AGENT_ID ? { "paseo.parent-agent-id": CALLER_AGENT_ID } : {},
    pendingPermissions: new Map(),
    pendingPermissionTurnIds: new Map(),
    bufferedPermissionResolutions: new Map(),
    inFlightPermissionResponses: new Set(),
    policyAnsweredPermissions: new Set(),
    foregroundTurnWaiters: new Set(),
    finalizedForegroundTurnIds: new Set(),
    unsubscribeSession: null,
    config: {
      provider: "codex",
      cwd: REPO_CWD,
      modeId: "default",
      model: "gpt-5.4",
      title: id === CALLER_AGENT_ID ? "Caller Agent" : "Target Agent",
    },
    createdAt: new Date(NOW_ISO),
    updatedAt: new Date(NOW_ISO),
    lastUserMessageAt: null,
    attention: { requiresAttention: false },
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: false,
      supportsToolInvocations: true,
      supportsRewindConversation: false,
      supportsRewindFiles: false,
      supportsRewindBoth: false,
    },
    session,
    metadata: {},
    persistence: null,
    ...overrides,
  };
}

function createWorkspaceRecord(
  overrides: Partial<Parameters<typeof createPersistedWorkspaceRecord>[0]> = {},
): PersistedWorkspaceRecord {
  return createPersistedWorkspaceRecord({
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    cwd: REPO_CWD,
    kind: "directory",
    displayName: "Conformance Workspace",
    title: "Conformance Workspace",
    isPaseoOwnedDirectory: false,
    background: false,
    metadata: {},
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    archivedAt: null,
    ...overrides,
  });
}

function createStoredSchedule(overrides: Partial<StoredSchedule> = {}): StoredSchedule {
  return {
    id: "sch-1",
    name: "Daily check",
    prompt: "Run status check",
    cadence: { type: "cron", expression: "0 9 * * *" },
    target: {
      type: "new-agent",
      config: { provider: "codex", cwd: REPO_CWD, isolation: "local" },
    },
    status: "active",
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    nextRunAt: NOW_ISO,
    lastRunAt: null,
    pausedAt: null,
    expiresAt: null,
    maxRuns: null,
    runs: [
      {
        id: "run-1",
        scheduledFor: NOW_ISO,
        startedAt: NOW_ISO,
        endedAt: NOW_ISO,
        status: "succeeded",
        agentId: TARGET_AGENT_ID,
        output: "ok",
        error: null,
      },
    ],
    ...overrides,
  };
}

const BROWSER_COMMAND_RESULTS = {
  list_tabs: {
    command: "list_tabs",
    tabs: [
      {
        browserId: BROWSER_ID,
        workspaceId: WORKSPACE_ID,
        url: "https://example.com",
        title: "Example",
        isActive: true,
        isLoading: false,
      },
    ],
  },
  new_tab: {
    command: "new_tab",
    browserId: BROWSER_ID,
    workspaceId: WORKSPACE_ID,
    url: "https://example.com",
  },
  snapshot: {
    command: "snapshot",
    browserId: BROWSER_ID,
    workspaceId: WORKSPACE_ID,
    url: "https://example.com",
    title: "Example",
    format: "aria-yaml",
    snapshot: '- document "Example"',
    truncated: false,
    stats: { nodeCount: 1, refCount: 0, textLength: 7 },
  },
  click: { command: "click", browserId: BROWSER_ID, ref: "@e1" },
  fill: { command: "fill", browserId: BROWSER_ID, ref: "@e1" },
  wait: { command: "wait", browserId: BROWSER_ID, matched: "text" },
  type: { command: "type", browserId: BROWSER_ID, ref: "@e1" },
  keypress: { command: "keypress", browserId: BROWSER_ID, key: "Enter" },
  navigate: { command: "navigate", browserId: BROWSER_ID, url: "https://example.com" },
  back: { command: "back", browserId: BROWSER_ID },
  forward: { command: "forward", browserId: BROWSER_ID },
  reload: { command: "reload", browserId: BROWSER_ID },
  screenshot: {
    command: "screenshot",
    browserId: BROWSER_ID,
    mimeType: "image/png",
    dataBase64: "iVBORw0KGgo=",
    width: 640,
    height: 480,
  },
  upload: { command: "upload", browserId: BROWSER_ID, ref: "@e1", filePaths: ["/tmp/a.txt"] },
  select: { command: "select", browserId: BROWSER_ID, ref: "@e1", value: "us" },
  hover: { command: "hover", browserId: BROWSER_ID, ref: "@e1" },
  drag: { command: "drag", browserId: BROWSER_ID, sourceRef: "@e1", targetRef: "@e2" },
  logs: {
    command: "logs",
    browserId: BROWSER_ID,
    console: [{ level: "info", message: "ready", timestamp: 10 }],
    network: [{ url: "https://example.com", type: "document", startTime: 1, duration: 2 }],
  },
  evaluate: {
    command: "evaluate",
    browserId: BROWSER_ID,
    resultJson: '"ok"',
    truncated: false,
  },
  scroll: { command: "scroll", browserId: BROWSER_ID, ref: "@e1", deltaX: 0, deltaY: 120 },
  resize: { command: "resize", browserId: BROWSER_ID, width: 1024, height: 768 },
  close_tab: { command: "close_tab", browserId: BROWSER_ID },
} satisfies {
  [C in BrowserAutomationCommandName]: Extract<BrowserAutomationResult, { command: C }>;
};

const SAMPLE_DIALOGS: BrowserAutomationDialogEvent[] = [
  { type: "alert", message: "Heads up", action: "accepted", timestamp: 123 },
];

interface BrowserBrokerFixtureOptions {
  hostError?: {
    code: BrowserAutomationErrorCode;
    message: string;
    retryable: boolean;
  };
  dialogs?: BrowserAutomationDialogEvent[];
  registerSecondHost?: boolean;
}

function createBrowserToolsBrokerFixture(
  options: BrowserBrokerFixtureOptions = {},
): BrowserToolsBroker {
  const broker = new BrowserToolsBroker({
    createRequestId: () => "req-browser-conformance",
  });
  const createHostClient = (id: string, label: string): BrowserHostClient => ({
    id,
    hostKind: "desktop",
    label,
    supportedCommands: BROWSER_AUTOMATION_COMMAND_NAMES,
    sendBrowserAutomationRequest: (request) => {
      if (options.hostError) {
        broker.receiveResponse(
          {
            type: "browser.automation.execute.response",
            payload: {
              requestId: request.requestId,
              ok: false,
              error: options.hostError,
              ...(options.dialogs ? { dialogs: options.dialogs } : {}),
            },
          },
          [id],
        );
        return;
      }
      broker.receiveResponse(
        {
          type: "browser.automation.execute.response",
          payload: {
            requestId: request.requestId,
            ok: true,
            result: BROWSER_COMMAND_RESULTS[request.command.command],
            ...(options.dialogs ? { dialogs: options.dialogs } : {}),
          },
        },
        [id],
      );
    },
  });
  broker.registerClient(createHostClient("host-1", "MacBook Pro"));
  if (options.registerSecondHost) {
    broker.registerClient(createHostClient("host-2", "Linux Desktop"));
  }
  return broker;
}

function createConformanceDeps(options?: {
  archiveBlocked?: boolean;
  browser?: BrowserBrokerFixtureOptions;
  scheduleRuns?: StoredSchedule["runs"];
}): PaseoToolHostDependencies {
  const callerAgent = createAgent(CALLER_AGENT_ID);
  const targetAgent = createAgent(TARGET_AGENT_ID, {
    pendingPermissions: new Map([
      [
        "perm-1",
        {
          id: "perm-1",
          provider: "codex",
          name: "Bash",
          kind: "tool",
          title: "Run command",
          input: {},
          suggestions: [],
          actions: [],
          metadata: {},
        },
      ],
    ]),
  });
  const agents = new Map<string, ManagedAgent>([
    [CALLER_AGENT_ID, callerAgent],
    [TARGET_AGENT_ID, targetAgent],
  ]);
  const workspace = createWorkspaceRecord();
  const workspaces = new Map<string, PersistedWorkspaceRecord>([[WORKSPACE_ID, workspace]]);
  const schedule = createStoredSchedule(
    options?.scheduleRuns ? { runs: options.scheduleRuns } : {},
  );
  const heartbeat = createStoredSchedule({
    id: "hb-1",
    name: "Check-in",
    target: { type: "agent", agentId: CALLER_AGENT_ID },
  });
  const scriptPayload = {
    scriptName: "dev",
    type: "service" as const,
    hostname: "localhost",
    port: null,
    proxyUrl: null,
    tunnel: null,
    lifecycle: "stopped" as const,
    health: null,
    exitCode: null,
    terminalId: null,
  };
  const terminalRecord = {
    id: "term-1",
    name: "Shell",
    cwd: REPO_CWD,
    workspaceId: WORKSPACE_ID,
    getActivity: () => ({ state: "idle", changedAt: 0 }),
    kill: () => {},
    send: () => {},
    getReplayPreamble: () => "",
  } satisfies Pick<
    TerminalSession,
    "id" | "name" | "cwd" | "workspaceId" | "getActivity" | "kill" | "send" | "getReplayPreamble"
  >;
  const profile: AgentProfile = {
    id: "prof-1",
    name: "Default Codex",
    provider: "codex",
    model: "gpt-5.4",
    notes: "Conformance profile",
  };
  const agentManager = {
    getAgent: (id) => agents.get(id) ?? null,
    listAgents: () => [...agents.values()],
    describeTimeline: async () => ({
      epoch: "epoch-conformance",
      seq: 0,
      size: 0,
      retirementCount: 0,
      activeSegmentStartSeq: 0,
      rewind: null,
      providerSwitch: null,
    }),
    walkTimelineBack: async function* () {},
    getPluginTools: () => [],
    canSteer: () => true,
    hasInFlightRun: () => false,
    hasPendingWakeup: () => false,
    hasPendingPermissions: () => false,
    tryRunOutOfBand: async () => false,
    streamAgent: (_id, _prompt, _opts, promptStart) => {
      promptStart?.bind?.({
        start: { status: "started", turnId: "turn-1" },
        turnStartedPromise: Promise.resolve(),
        settledPromise: new Promise(() => {}),
      } as Parameters<NonNullable<typeof promptStart>["bind"]>[0]);
      return (async function* () {})();
    },
    reloadStalePluginSession: async () => undefined,
    getAgentWaitingOn: () => 0,
    getAgentLocalWaitingOn: () => 0,
    getAgentBackgroundWorkSummary: () => undefined,
    ensureAgentInitialized: createTestEnsureAgentInitialized((agentId) => agents.get(agentId)),
    effectiveOptionsFor: (_provider, own) => own ?? {},
    resolveCapabilitiesFor: () => null,
    createAgent: async () => targetAgent,
    applyAgentConfig: async () => null,
    updateAgentMetadata: async () => {},
    getActiveCaller: () => null,
    archiveAgentForClient: async () => ({ archivedAt: NOW_ISO }),
    cancelAgentRun: async () => ({ status: "settled" }),
    closeAgent: async () => {},
    stopPendingResume: async () => {},
    supersedePendingResume: () => false,
    hasPendingActivity: () => false,
    respondToPermission: async () => {},
    listDraftControls: async () => ({ controls: [], options: {} }),
    listProviderSubagentActivity: async () => [],
    listBusyAgentIds: () => [],
  } satisfies Pick<
    AgentManager,
    | "getAgent"
    | "listAgents"
    | "describeTimeline"
    | "walkTimelineBack"
    | "getPluginTools"
    | "canSteer"
    | "hasInFlightRun"
    | "hasPendingWakeup"
    | "hasPendingPermissions"
    | "tryRunOutOfBand"
    | "streamAgent"
    | "reloadStalePluginSession"
    | "getAgentWaitingOn"
    | "getAgentLocalWaitingOn"
    | "getAgentBackgroundWorkSummary"
    | "ensureAgentInitialized"
    | "effectiveOptionsFor"
    | "resolveCapabilitiesFor"
    | "createAgent"
    | "applyAgentConfig"
    | "updateAgentMetadata"
    | "getActiveCaller"
    | "archiveAgentForClient"
    | "cancelAgentRun"
    | "closeAgent"
    | "stopPendingResume"
    | "supersedePendingResume"
    | "hasPendingActivity"
    | "respondToPermission"
    | "listDraftControls"
    | "listProviderSubagentActivity"
    | "listBusyAgentIds"
  > as unknown as AgentManager;

  const agentStorage = {
    get: async () => null,
    getMany: async () => new Map(),
    queryRows: async () => ({ rows: [], endPosition: null }),
    countByWorkspace: async () => new Map(),
    listActive: async () => [],
    listByWorkspaces: async () => [],
    archivedAgentUpdates: async () => [],
    lastUserMessageAtByWorkspace: async () => new Map(),
  } satisfies Pick<
    AgentStorage,
    | "get"
    | "getMany"
    | "queryRows"
    | "countByWorkspace"
    | "listActive"
    | "listByWorkspaces"
    | "archivedAgentUpdates"
    | "lastUserMessageAtByWorkspace"
  > as unknown as AgentStorage;

  const providerEntries = [
    {
      provider: "codex",
      label: "Codex",
      description: "Codex provider",
      enabled: true,
      modes: [{ id: "default", label: "Default" }],
      status: "ready" as const,
    },
    {
      provider: "claude",
      label: "Claude",
      description: "Claude provider",
      enabled: true,
      modes: [],
      status: "unavailable" as const,
      error: "Missing API key",
    },
  ];
  const providerSnapshotManager = {
    listRegisteredProviderIds: () => providerEntries.map((entry) => entry.provider),
    listProviders: async () => providerEntries,
    getProvider: async ({ provider }) =>
      providerEntries.find((entry) => entry.provider === provider) ?? providerEntries[0],
    listModels: async () => [{ provider: "codex", id: "gpt-5.4", label: "GPT-5.4" }],
    resolveCreateConfig: async ({ requestedMode, providerOptions }) => ({
      modeId: requestedMode ?? "default",
      providerOptions,
    }),
  } satisfies Pick<
    ProviderSnapshotManager,
    | "listRegisteredProviderIds"
    | "listProviders"
    | "getProvider"
    | "listModels"
    | "resolveCreateConfig"
  > as unknown as ProviderSnapshotManager;

  const workspaceReads = {
    ...workspaceReadsFromListAll,
    listAll: async () => [...workspaces.values()],
  };
  const workspaceRegistry = {
    get: async (id) => workspaces.get(id) ?? null,
    listActive: async () => [...workspaces.values()],
    listMetadataByIds: (ids) => workspaceReads.listMetadataByIds(ids),
    listWorkspaceIdsByFilter: (filter) => workspaceReads.listWorkspaceIdsByFilter(filter),
    upsert: async (record) => {
      workspaces.set(record.workspaceId, record);
    },
    update: async (id, updater) => {
      const current = workspaces.get(id);
      if (!current) {
        return null;
      }
      const next = updater(current);
      workspaces.set(id, next);
      return next;
    },
  } satisfies Pick<
    WorkspaceRegistry,
    "get" | "listActive" | "listMetadataByIds" | "listWorkspaceIdsByFilter" | "upsert" | "update"
  >;

  const projectRecord = {
    projectId: PROJECT_ID,
    kind: "non_git",
    rootPath: REPO_CWD,
    displayName: "Conformance Project",
    customName: null,
    projectKey: null,
    customIconRevision: null,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    archivedAt: null,
  } satisfies PersistedProjectRecord;
  const projectRegistry = {
    get: async () => projectRecord,
    list: async () => [projectRecord],
  } satisfies Pick<ProjectRegistry, "get" | "list">;

  const workspaceScripts = {
    list: async () => [scriptPayload],
    launch: async () => ({ ...scriptPayload, lifecycle: "running" as const, terminalId: "term-1" }),
    stop: async () => scriptPayload,
  } satisfies Pick<WorkspaceScriptsService, "list" | "launch" | "stop">;

  const terminalManager = {
    listDirectories: () => [REPO_CWD],
    getTerminals: async () => [terminalRecord as unknown as TerminalSession],
    getTerminal: (id) =>
      id === "term-1" ? (terminalRecord as unknown as TerminalSession) : undefined,
    createTerminal: async () => terminalRecord as unknown as TerminalSession,
    captureTerminal: async () => ({ lines: ["hello"], totalLines: 1 }),
  } satisfies Pick<
    TerminalManager,
    "listDirectories" | "getTerminals" | "getTerminal" | "createTerminal" | "captureTerminal"
  > as unknown as TerminalManager;

  const scheduleService = {
    createOrReplace: async (input) => (input.target.type === "agent" ? heartbeat : schedule),
    list: async () => [schedule, heartbeat],
    inspect: async (id) => (id === "hb-1" ? heartbeat : schedule),
    pause: async () => schedule,
    resume: async () => schedule,
    delete: async () => {},
    update: async () => schedule,
    logs: async () => schedule.runs,
    runOnce: async () => schedule,
  } satisfies Pick<
    ScheduleService,
    | "createOrReplace"
    | "list"
    | "inspect"
    | "pause"
    | "resume"
    | "delete"
    | "update"
    | "logs"
    | "runOnce"
  > as unknown as ScheduleService;

  const subscriptionRecord = {
    id: "sub-1",
    subscriberAgentId: CALLER_AGENT_ID,
    targetAgentId: TARGET_AGENT_ID,
    targetServerId: null,
    boundToParent: false,
    lastNotifiedTurnId: null,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  };
  const listedSubscription = {
    agentId: TARGET_AGENT_ID,
    boundToParent: false,
    createdAt: NOW_ISO,
  };
  const agentSubscriptions = {
    subscribe: async () => subscriptionRecord,
    unsubscribe: async () => true,
    listBySubscriber: async () => [listedSubscription],
    isSubscribed: () => false,
  } satisfies Pick<
    AgentSubscriptions,
    "subscribe" | "unsubscribe" | "listBySubscriber" | "isSubscribed"
  > as unknown as AgentSubscriptions;

  const changeRequestWatches = {
    subscribe: async () => ({
      url: "https://github.com/getpaseo/paseo/pull/1",
      state: "open",
      headSha: "deadbeef",
      checksState: "passed",
      checks: [],
      reviewDecision: null,
      subscribed: true,
      stale: false,
    }),
    unsubscribe: async () => ({
      url: "https://github.com/getpaseo/paseo/pull/1",
      removed: true,
    }),
  } satisfies Pick<
    ChangeRequestWatches,
    "subscribe" | "unsubscribe"
  > as unknown as ChangeRequestWatches;

  const hosts = {
    directory: async () => ({
      self: { serverId: SERVER_ID, label: "Local" },
      hosts: [],
    }),
  } satisfies Pick<ToolHosts, "directory"> as unknown as ToolHosts;

  const browserToolsBroker = createBrowserToolsBrokerFixture(options?.browser);

  const workspaceArchive = {
    archive: async () =>
      options?.archiveBlocked
        ? {
            status: "blocked" as const,
            warnings: [{ code: "active_agents" as const, message: "Agent is still running" }],
          }
        : {
            status: "archived" as const,
            archivedAt: NOW_ISO,
            archivedAgentIds: [TARGET_AGENT_ID],
            archivedWorkspaceIds: [WORKSPACE_ID],
            removedDirectory: false,
          },
  } satisfies Pick<WorkspaceArchive, "archive"> as unknown as WorkspaceArchive;

  const agentMessages = {
    hasPending: () => false,
    sendDirect: async (direct, send) =>
      send({
        prompt: direct.prompt,
        uploadedImages: direct.uploadedImages ?? [],
        authorsByMessageId: new Map(),
        messageId: direct.messageId,
        sessionMode: direct.sessionMode,
        unarchive: direct.unarchive ?? false,
      }),
    enqueue: async () => ({
      status: "queued" as const,
      messageId: "msg-1",
      activeTurnBehavior: "queue" as const,
      guidance: "Queued.",
      dispatched: Promise.resolve("turn_started" as const),
    }),
  } satisfies Pick<
    AgentMessageDelivery,
    "hasPending" | "sendDirect" | "enqueue"
  > as unknown as AgentMessageDelivery;

  return {
    serverId: SERVER_ID,
    hosts: () => hosts,
    agentManager,
    agentStorage,
    agentMessages: () => agentMessages,
    agentSubscriptions: () => agentSubscriptions,
    changeRequestWatches,
    providerSnapshotManager,
    daemonConfigStore: {
      get: () => ({ agentProfiles: [profile] }),
    } as PaseoToolHostDependencies["daemonConfigStore"],
    workspaceRegistry,
    projectRegistry,
    workspaceScripts,
    terminalManager,
    scheduleService,
    projectConfigStore: createTestProjectConfigStore(),
    listActiveWorkspaces: async () => [workspace],
    createWorkspaceArchive: () => workspaceArchive,
    createDirectoryWorkspace: async (_cwd, title) =>
      createWorkspaceRecord({ title: title ?? "Created Workspace" }),
    emitWorkspaceUpdatesForWorkspaceIds: async () => {},
    resolveSpeakHandler: () => async () => {},
    enableVoiceTools: true,
    browserToolsEnabled: true,
    browserToolsBroker,
    callerAgentId: CALLER_AGENT_ID,
    logger: createTestLogger(),
  };
}

const TOOL_INPUTS: Record<string, Record<string, unknown>> = {
  speak: { text: "Hello world" },
  browser_list_hosts: {},
  browser_list_tabs: {},
  browser_new_tab: { url: "https://example.com" },
  browser_snapshot: { browserId: BROWSER_ID },
  browser_click: { browserId: BROWSER_ID, ref: "@e1" },
  browser_fill: { browserId: BROWSER_ID, ref: "@e1", value: "Ada" },
  browser_wait: { browserId: BROWSER_ID, text: "Ready" },
  browser_type: { browserId: BROWSER_ID, ref: "@e1", text: "Ada" },
  browser_keypress: { browserId: BROWSER_ID, key: "Enter" },
  browser_navigate: { browserId: BROWSER_ID, url: "https://example.com" },
  browser_back: { browserId: BROWSER_ID },
  browser_forward: { browserId: BROWSER_ID },
  browser_reload: { browserId: BROWSER_ID },
  browser_screenshot: { browserId: BROWSER_ID },
  browser_upload: { browserId: BROWSER_ID, ref: "@e1", filePaths: ["/tmp/a.txt"] },
  browser_hover: { browserId: BROWSER_ID, ref: "@e1" },
  browser_select: { browserId: BROWSER_ID, ref: "@e1", value: "us" },
  browser_drag: { browserId: BROWSER_ID, sourceRef: "@e1", targetRef: "@e2" },
  browser_logs: { browserId: BROWSER_ID },
  browser_evaluate: { browserId: BROWSER_ID, function: "() => 'ok'" },
  browser_scroll: { browserId: BROWSER_ID, ref: "@e1", deltaX: 0, deltaY: 120 },
  browser_resize: { browserId: BROWSER_ID, width: 1024, height: 768 },
  browser_close_tab: { browserId: BROWSER_ID },
  list_hosts: {},
  create_workspace: { isolation: "local", path: REPO_CWD, title: "New WS" },
  list_workspaces: {},
  inspect_workspace: { workspaceId: WORKSPACE_ID },
  archive_workspace: { workspaceId: WORKSPACE_ID },
  rename_workspace: { workspaceId: WORKSPACE_ID, title: "Renamed WS" },
  update_workspace: { workspaceId: WORKSPACE_ID, title: "Updated WS" },
  create_agent: {
    title: "Child Agent",
    provider: "codex/gpt-5.4",
    initialPrompt: "Say hi",
    workspaceId: WORKSPACE_ID,
  },
  send_agent_prompt: { agentId: TARGET_AGENT_ID, prompt: "Ping" },
  subscribe_agent: { agentId: TARGET_AGENT_ID },
  unsubscribe_agent: { agentId: TARGET_AGENT_ID },
  list_agent_subscriptions: {},
  get_agent_status: { agentId: TARGET_AGENT_ID },
  get_agent_activity: { agentId: TARGET_AGENT_ID },
  list_agents: {},
  cancel_agent: { agentId: TARGET_AGENT_ID },
  archive_agent: { agentId: TARGET_AGENT_ID },
  kill_agent: { agentId: TARGET_AGENT_ID },
  update_agent: { agentId: TARGET_AGENT_ID, name: "Renamed Agent" },
  set_agent_mode: { agentId: TARGET_AGENT_ID, modeId: "default" },
  list_pending_permissions: {},
  respond_to_permission: {
    agentId: TARGET_AGENT_ID,
    requestId: "perm-1",
    response: { behavior: "allow" },
  },
  list_providers: {},
  list_models: { provider: "codex" },
  list_profiles: {},
  inspect_provider: { provider: "codex/gpt-5.4", cwd: REPO_CWD },
  list_workspace_scripts: { workspaceId: WORKSPACE_ID },
  start_workspace_script: { workspaceId: WORKSPACE_ID, scriptName: "dev" },
  stop_workspace_script: { workspaceId: WORKSPACE_ID, scriptName: "dev" },
  list_terminals: { cwd: REPO_CWD },
  create_terminal: { cwd: REPO_CWD, name: "Shell" },
  kill_terminal: { terminalId: "term-1" },
  capture_terminal: { terminalId: "term-1" },
  send_terminal_keys: { terminalId: "term-1", keys: "Enter" },
  create_schedule: {
    prompt: "Run check",
    cron: "0 9 * * *",
    provider: "codex/gpt-5.4",
    cwd: REPO_CWD,
  },
  create_heartbeat: { prompt: "Ping me", cron: "*/15 * * * *" },
  delete_heartbeat: { id: "hb-1" },
  list_schedules: {},
  inspect_schedule: { id: "sch-1" },
  pause_schedule: { id: "sch-1" },
  resume_schedule: { id: "sch-1" },
  delete_schedule: { id: "sch-1" },
  update_schedule: { id: "sch-1", name: "Updated check" },
  schedule_logs: { id: "sch-1" },
  run_schedule_once: { id: "sch-1" },
  subscribe_change_request: { url: "https://github.com/getpaseo/paseo/pull/1" },
  unsubscribe_change_request: { url: "https://github.com/getpaseo/paseo/pull/1" },
};

const EXPECTED_TOOL_NAMES = Object.entries(BUILTIN_TOOL_METADATA)
  .filter(([, meta]) => isToolAllowedInScope(meta.scope, "agent"))
  .map(([name]) => name)
  .sort();

const WORKSPACE_BROWSER_TOOL_NAMES = Object.entries(BUILTIN_TOOL_METADATA)
  .filter(
    ([name, meta]) =>
      meta.group === "browser" &&
      name !== "browser_list_hosts" &&
      isToolAllowedInScope(meta.scope, "agent"),
  )
  .map(([name]) => name)
  .sort();

function assertOutputSchemaConforms(
  name: string,
  tool: Pick<PaseoToolDefinition, "outputSchema">,
  payload: unknown,
): void {
  expect(tool.outputSchema, `${name} missing outputSchema`).toBeDefined();
  const zodSchema = toPaseoToolOutputZodSchema(tool.outputSchema!);
  const zodCheck = zodSchema.safeParse(payload);
  expect(
    zodCheck.success,
    zodCheck.success ? undefined : `${name}: Zod failed: ${zodCheck.error.message}`,
  ).toBe(true);

  const serialized = serializePaseoToolOutputSchema(tool);
  expect(serialized, `${name}: serialized outputSchema was undefined`).toBeDefined();
  const validate = conformanceAjv.getValidator(
    serialized as Parameters<AjvJsonSchemaValidator["getValidator"]>[0],
  );
  const ajvCheck = validate(payload);
  expect(ajvCheck.valid, `${name}: AJV failed: ${ajvCheck.errorMessage}`).toBe(true);
}

const conformanceAjv = new AjvJsonSchemaValidator();

describe("Paseo built-in tool output schema conformance", () => {
  test("fixture table covers every built-in agent tool", () => {
    expect(Object.keys(TOOL_INPUTS).sort()).toEqual(EXPECTED_TOOL_NAMES);
  });

  test.each(EXPECTED_TOOL_NAMES)(
    "%s returns structuredContent valid under both Zod and AJV",
    async (name) => {
      const catalog = createPaseoToolCatalog(createConformanceDeps());
      const tool = catalog.getTool(name);
      expect(tool, `${name} missing from catalog`).toBeDefined();
      expect(tool?.outputSchema, `${name} missing outputSchema`).toBeDefined();

      const result = await catalog.executeTool(name, TOOL_INPUTS[name]);
      expect(
        result.isError,
        `${name} returned unexpected isError=true (${JSON.stringify(result.structuredContent ?? result.content)})`,
      ).not.toBe(true);

      if (name === "update_workspace") {
        expect(result.structuredContent).toMatchObject({ title: "Updated WS" });
      }
      if (name === "rename_workspace") {
        expect(result.structuredContent).toMatchObject({ title: "Renamed WS" });
      }
      if (name === "browser_list_hosts") {
        expect(result.structuredContent).toMatchObject({
          browserHosts: [
            { browserHostId: expect.any(String), label: "MacBook Pro", canOpenTabs: true },
          ],
        });
      }
      if (WORKSPACE_BROWSER_TOOL_NAMES.includes(name)) {
        const expectedCommand = name.slice("browser_".length);
        expect(result.structuredContent).toMatchObject({
          ok: true,
          result: { command: expectedCommand },
        });
      }
      if (name === "browser_list_tabs") {
        expect(result.structuredContent).toMatchObject({
          ok: true,
          result: {
            command: "list_tabs",
            tabs: [
              expect.objectContaining({
                browserHost: {
                  browserHostId: expect.any(String),
                  label: "MacBook Pro",
                  canOpenTabs: true,
                },
              }),
            ],
          },
        });
      }
      if (name === "browser_new_tab") {
        expect(result.structuredContent).toMatchObject({
          ok: true,
          result: {
            command: "new_tab",
            browserHost: {
              browserHostId: expect.any(String),
              label: "MacBook Pro",
              canOpenTabs: true,
            },
          },
        });
      }
      if (name === "browser_screenshot") {
        expect(result.structuredContent).not.toHaveProperty("image");
        expect(JSON.stringify(result.structuredContent ?? {})).not.toContain("dataBase64");
      }

      assertOutputSchemaConforms(name, tool!, result.structuredContent);
    },
  );

  test.each(WORKSPACE_BROWSER_TOOL_NAMES)(
    "%s returns ok: false structured error valid under both Zod and AJV",
    async (name) => {
      const catalog = createPaseoToolCatalog(
        createConformanceDeps({
          browser: {
            hostError: {
              code: "browser_timeout",
              message: "Timed out waiting for browser host.",
              retryable: true,
            },
            dialogs: SAMPLE_DIALOGS,
          },
        }),
      );
      const tool = catalog.getTool(name);
      expect(tool, `${name} missing from catalog`).toBeDefined();
      expect(tool?.outputSchema, `${name} missing outputSchema`).toBeDefined();

      const serialized = serializePaseoToolOutputSchema(tool!) as {
        type?: unknown;
        oneOf?: unknown[];
      };
      expect(serialized.type).toBe("object");
      expect(Array.isArray(serialized.oneOf)).toBe(true);
      expect(serialized.oneOf).toHaveLength(2);

      const result = await catalog.executeTool(name, TOOL_INPUTS[name]);
      expect(result.structuredContent).toMatchObject({
        ok: false,
        error: {
          code: "browser_timeout",
          message: "Timed out waiting for browser host.",
          retryable: true,
        },
        dialogs: SAMPLE_DIALOGS,
      });

      assertOutputSchemaConforms(name, tool!, result.structuredContent);
    },
  );

  test("browser_new_tab browser_host_ambiguous error with browserHosts validates under Zod and AJV", async () => {
    const catalog = createPaseoToolCatalog(
      createConformanceDeps({
        browser: { registerSecondHost: true },
      }),
    );
    const tool = catalog.getTool("browser_new_tab");
    expect(tool).toBeDefined();
    expect(tool?.outputSchema).toBeDefined();

    const result = await catalog.executeTool("browser_new_tab", {});
    expect(result.structuredContent).toMatchObject({
      ok: false,
      error: {
        code: "browser_host_ambiguous",
        browserHosts: [
          expect.objectContaining({ label: "MacBook Pro", canOpenTabs: true }),
          expect.objectContaining({ label: "Linux Desktop", canOpenTabs: true }),
        ],
      },
    });
    assertOutputSchemaConforms("browser_new_tab", tool!, result.structuredContent);
  });

  test("browser tool schemas preserve discriminated ok branches and strip screenshot dataBase64", () => {
    const catalog = createPaseoToolCatalog(createConformanceDeps());
    const shotTool = catalog.getTool("browser_screenshot")!;
    const shotZod = toPaseoToolOutputZodSchema(shotTool.outputSchema!);
    const shotValidate = conformanceAjv.getValidator(
      serializePaseoToolOutputSchema(shotTool) as Parameters<
        AjvJsonSchemaValidator["getValidator"]
      >[0],
    );

    const leakedScreenshot = {
      ok: true,
      result: {
        command: "screenshot",
        browserId: BROWSER_ID,
        mimeType: "image/png",
        dataBase64: "iVBORw0KGgo=",
        width: 640,
        height: 480,
      },
      context: {},
    };
    expect(shotZod.safeParse(leakedScreenshot).success).toBe(false);
    expect(shotValidate(leakedScreenshot).valid).toBe(false);

    const mixedBranch = {
      ok: true,
      error: { code: "browser_timeout", message: "bad", retryable: true },
      context: {},
    };
    expect(shotZod.safeParse(mixedBranch).success).toBe(false);
    expect(shotValidate(mixedBranch).valid).toBe(false);
  });

  test("browser_screenshot inlineImageOutput conforms under Zod and AJV without leaking dataBase64", async () => {
    const okCatalog = createPaseoToolCatalog(createConformanceDeps());
    const okTool = okCatalog.getTool("browser_screenshot")!;
    expect(okTool.inlineImageOutput).toBeDefined();

    const okRaw = await okCatalog.executeTool("browser_screenshot", TOOL_INPUTS.browser_screenshot);
    const okRawSnapshot = structuredClone(okRaw);
    expect(okRaw.structuredContent).not.toHaveProperty("image");

    const okProjected = okTool.inlineImageOutput!.projectStructuredContent({
      content: okRaw.content,
      structuredContent: okRaw.structuredContent,
    });
    expect(okRaw).toEqual(okRawSnapshot);
    expect(okProjected).toMatchObject({
      ok: true,
      result: { command: "screenshot", browserId: BROWSER_ID, mimeType: "image/png" },
      image: { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
    });
    expect(JSON.stringify((okProjected as { result: unknown }).result)).not.toContain("dataBase64");

    assertOutputSchemaConforms(
      "browser_screenshot.inlineImageOutput(ok)",
      okTool.inlineImageOutput!,
      okProjected,
    );

    const inlineValidate = conformanceAjv.getValidator(
      serializePaseoToolOutputSchema(okTool.inlineImageOutput!) as Parameters<
        AjvJsonSchemaValidator["getValidator"]
      >[0],
    );
    const leakedResultBase64 = {
      ...(okProjected as Record<string, unknown>),
      result: {
        ...(okProjected as { result: Record<string, unknown> }).result,
        dataBase64: "iVBORw0KGgo=",
      },
    };
    expect(
      toPaseoToolOutputZodSchema(okTool.inlineImageOutput!.outputSchema).safeParse(
        leakedResultBase64,
      ).success,
    ).toBe(false);
    expect(inlineValidate(leakedResultBase64).valid).toBe(false);

    const noImageProjected = okTool.inlineImageOutput!.projectStructuredContent({
      content: [{ type: "text", text: "metadata only" }],
      structuredContent: okRaw.structuredContent,
    });
    expect(noImageProjected).toEqual(okRawSnapshot.structuredContent);
    expect(noImageProjected).not.toHaveProperty("image");

    const nonPngProjected = okTool.inlineImageOutput!.projectStructuredContent({
      content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/jpeg" }],
      structuredContent: okRaw.structuredContent,
    });
    expect(nonPngProjected).toEqual(okRawSnapshot.structuredContent);
    expect(nonPngProjected).not.toHaveProperty("image");

    const errorCatalog = createPaseoToolCatalog(
      createConformanceDeps({
        browser: {
          hostError: {
            code: "browser_timeout",
            message: "Timed out waiting for browser host.",
            retryable: true,
          },
          dialogs: SAMPLE_DIALOGS,
        },
      }),
    );
    const errorTool = errorCatalog.getTool("browser_screenshot")!;
    const errorRaw = await errorCatalog.executeTool(
      "browser_screenshot",
      TOOL_INPUTS.browser_screenshot,
    );
    const errorRawSnapshot = structuredClone(errorRaw);
    const errorProjected = errorTool.inlineImageOutput!.projectStructuredContent({
      content: errorRaw.content,
      structuredContent: errorRaw.structuredContent,
    });
    expect(errorRaw).toEqual(errorRawSnapshot);
    expect(errorProjected).toEqual(errorRawSnapshot.structuredContent);
    assertOutputSchemaConforms(
      "browser_screenshot.inlineImageOutput(error)",
      errorTool.inlineImageOutput!,
      errorProjected,
    );

    const errorWithImage = {
      ...(errorProjected as Record<string, unknown>),
      image: { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
    };
    expect(inlineValidate(errorWithImage).valid).toBe(false);
  });

  test("list_providers explicitly declares status and error in its serialized outputSchema", async () => {
    const catalog = createPaseoToolCatalog(createConformanceDeps());
    const tool = catalog.getTool("list_providers");
    expect(tool).toBeDefined();

    const serialized = serializePaseoToolOutputSchema(tool!) as {
      properties?: {
        providers?: {
          items?: {
            properties?: Record<string, unknown>;
          };
        };
      };
    };
    const itemProps = serialized.properties?.providers?.items?.properties ?? {};
    expect(itemProps).toHaveProperty("status");
    expect(itemProps).toHaveProperty("error");

    const result = await catalog.executeTool("list_providers", {});
    expect(result.isError).not.toBe(true);
    const providers = (result.structuredContent as { providers: Array<Record<string, unknown>> })
      .providers;
    expect(providers.find((entry) => entry.id === "codex")?.status).toBe("available");
    expect(providers.find((entry) => entry.id === "claude")).toMatchObject({
      status: "unavailable",
      error: "Missing API key",
    });
  });

  test.each([
    {
      label: "@modelcontextprotocol/client v2",
      connect: async (server: Awaited<ReturnType<typeof createAgentMcpServer>>) => {
        const client = new McpClientV2({ name: "conformance-v2", version: "1.0.0" });
        const [clientTransport, serverTransport] = InMemoryTransportV2.createLinkedPair();
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        return client;
      },
    },
    {
      label: "@modelcontextprotocol/sdk v1",
      connect: async (server: Awaited<ReturnType<typeof createAgentMcpServer>>) => {
        const client = new McpClientV1({ name: "conformance-v1", version: "1.0.0" });
        const [clientTransport, serverTransport] = InMemoryTransportV1.createLinkedPair();
        await server.connect(serverTransport as Parameters<typeof server.connect>[0]);
        await client.connect(clientTransport);
        return client;
      },
    },
  ])(
    "$label omits outputSchema on tools/list, succeeds on normal/error calls, and keeps browser_screenshot metadata-only",
    async ({ connect }) => {
      const server = await createAgentMcpServer(createConformanceDeps({ archiveBlocked: true }));
      const client = await connect(server);
      try {
        const listed = await client.listTools();
        expect(listed.tools.map((tool) => tool.name)).toEqual(
          expect.arrayContaining(["list_agents", "archive_workspace", "browser_screenshot"]),
        );
        for (const tool of listed.tools) {
          expect(tool, `${tool.name} must omit outputSchema`).not.toHaveProperty("outputSchema");
        }

        const agentsResult = await client.callTool({ name: "list_agents", arguments: {} });
        expect(agentsResult.isError).not.toBe(true);
        expect(agentsResult.structuredContent).toMatchObject({
          serverId: SERVER_ID,
          totalCount: expect.any(Number),
          hasMore: false,
        });

        const blockedResult = await client.callTool({
          name: "archive_workspace",
          arguments: { workspaceId: WORKSPACE_ID },
        });
        expect(blockedResult.isError).toBe(true);
        expect(blockedResult.structuredContent).toMatchObject({
          workspaceId: WORKSPACE_ID,
          blocked: true,
        });

        const shotResult = await client.callTool({
          name: "browser_screenshot",
          arguments: { browserId: BROWSER_ID },
        });
        expect(shotResult.isError).not.toBe(true);
        expect(shotResult.content).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: "image", mimeType: "image/png" }),
          ]),
        );
        const shotStructured = JSON.stringify(shotResult.structuredContent ?? {});
        expect(shotStructured).not.toContain("dataBase64");
        expect(shotResult.structuredContent).not.toHaveProperty("image");
      } finally {
        await client.close();
        await server.close();
      }
    },
  );
});

describe("schedule tool responses stay bounded as run history grows (#13660)", () => {
  const longRuns: StoredSchedule["runs"] = Array.from({ length: 150 }, (_, index) => ({
    id: `run-${index + 1}`,
    scheduledFor: NOW_ISO,
    startedAt: NOW_ISO,
    endedAt: NOW_ISO,
    status: "succeeded" as const,
    agentId: TARGET_AGENT_ID,
    output: "x".repeat(2000),
    error: null,
  }));

  test.each(["inspect_schedule", "update_schedule", "run_schedule_once"])(
    "%s does not return the stored run history",
    async (name) => {
      const catalog = createPaseoToolCatalog(createConformanceDeps({ scheduleRuns: longRuns }));
      const result = await catalog.executeTool(name, TOOL_INPUTS[name]);
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).not.toHaveProperty("runs");
    },
  );

  test("schedule_logs returns only the most recent runs by default and reports the total", async () => {
    const catalog = createPaseoToolCatalog(createConformanceDeps({ scheduleRuns: longRuns }));
    const result = await catalog.executeTool("schedule_logs", { id: "sch-1" });
    expect(result.isError).not.toBe(true);
    const payload = result.structuredContent as {
      runs: Array<{ id: string }>;
      totalCount: number;
      hasMore: boolean;
    };
    expect(payload.totalCount).toBe(150);
    expect(payload.hasMore).toBe(true);
    expect(payload.runs).toHaveLength(20);
    expect(payload.runs.at(-1)?.id).toBe("run-150");
  });

  test("schedule_logs honors an explicit limit", async () => {
    const catalog = createPaseoToolCatalog(createConformanceDeps({ scheduleRuns: longRuns }));
    const result = await catalog.executeTool("schedule_logs", { id: "sch-1", limit: 5 });
    expect(result.isError).not.toBe(true);
    const payload = result.structuredContent as {
      runs: Array<{ id: string }>;
      totalCount: number;
      hasMore: boolean;
    };
    expect(payload.runs.map((run) => run.id)).toEqual([
      "run-146",
      "run-147",
      "run-148",
      "run-149",
      "run-150",
    ]);
    expect(payload.totalCount).toBe(150);
    expect(payload.hasMore).toBe(true);
  });
});
