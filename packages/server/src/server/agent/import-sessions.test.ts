import { archiveWorkspaceContents } from "../workspace-archive-service.js";
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  AgentManager,
  type ManagedAgent,
  type ManagedImportableProviderSession,
} from "./agent-manager.js";
import { ensureAgentLoaded } from "./agent-loading.js";
import { type StoredAgentRecord } from "./agent-storage.js";
import { TestAgentStorage as AgentStorage } from "../test-utils/agent-storage.js";
import { createTestEnsureAgentInitialized } from "./test-utils/agent-loading.js";
import { ProviderSnapshotManager } from "./provider-snapshot-manager.js";
import { createStoredAgentTimeline } from "./timeline/index.js";
import {
  openTestTimelineDatabase,
  readAllAgentTimelineItems,
  readAllAgentTimelineRows,
} from "./timeline/testing.js";
import type { FetchRecentProviderSessionsRequestMessage } from "@getpaseo/protocol/messages";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { AgentSessionInvalidatedError } from "./agent-sdk-types.js";
import type {
  AgentClient,
  AgentPersistenceHandle,
  AgentPromptInput,
  AgentRunOptions,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
  AgentTimelineItem,
} from "./agent-sdk-types.js";
import {
  createPersistedWorkspaceRecord,
  FileBackedProjectRegistry,
  resolveWorkspaceDisplayName,
} from "../workspace-registry.js";
import {
  createWorkspaceProvisioningService,
  type WorkspaceProvisioningService,
} from "../session/workspace-provisioning/workspace-provisioning-service.js";
import { createNoopWorkspaceGitService } from "../test-utils/workspace-git-service-stub.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import {
  type ImportSessionAgentManager,
  type ListImportableProviderSessionsInput,
  ImportSessionsRequestError,
  importProviderSession,
  listImportableProviderSessions,
  normalizeImportAgentRequest,
} from "./import-sessions.js";
import { createTestWorkspaceRegistry } from "../test-utils/workspace-registry.js";

const directorySymlinkType = process.platform === "win32" ? "junction" : "dir";
const importTestDirectories: string[] = [];

const TEST_CAPABILITIES = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: true,
};

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  for (const directory of importTestDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function makeImportableSession(args: {
  provider?: string;
  sessionId: string;
  nativeHandle?: string;
  cwd?: string;
  title?: string | null;
  lastActivityAt: string;
  firstPrompt?: string;
  lastPrompt?: string;
}): ManagedImportableProviderSession {
  const provider = args.provider ?? "codex";
  const cwd = args.cwd ?? "/tmp/project";
  return {
    provider,
    providerHandleId: args.nativeHandle ?? args.sessionId,
    cwd,
    title: args.title ?? null,
    lastActivityAt: new Date(args.lastActivityAt),
    firstPromptPreview: args.firstPrompt ?? null,
    lastPromptPreview: args.lastPrompt ?? args.firstPrompt ?? null,
  };
}

function makeImportableSessionsResult(sessions: ManagedImportableProviderSession[]) {
  return { sessions, providerErrors: [] };
}

function makeManagedAgent(args: {
  id?: string;
  provider?: string;
  cwd: string;
  sessionId: string;
  nativeHandle?: string;
  title?: string | null;
}): ManagedAgent {
  const provider = args.provider ?? "codex";
  return {
    id: args.id ?? "00000000-0000-4000-8000-000000000632",
    provider,
    cwd: args.cwd,
    capabilities: TEST_CAPABILITIES,
    config: { provider, cwd: args.cwd, title: args.title },
    createdAt: new Date("2026-04-30T00:00:00.000Z"),
    updatedAt: new Date("2026-04-30T00:00:00.000Z"),
    availableModes: [],
    currentModeId: null,
    pendingPermissions: new Map(),
    bufferedPermissionResolutions: new Map(),
    inFlightPermissionResponses: new Set(),
    pendingTurnClaim: null,
    persistence: {
      provider,
      sessionId: args.sessionId,
      ...(args.nativeHandle ? { nativeHandle: args.nativeHandle } : {}),
      metadata: { provider, cwd: args.cwd },
    },
    lastUserMessageAt: null,
    attention: { requiresAttention: false },
    foregroundTurnWaiters: new Set(),
    finalizedForegroundTurnIds: new Set(),
    unsubscribeSession: null,
    internal: false,
    labels: {},
    lifecycle: "closed",
    session: null,
    activeForegroundTurnId: null,
  } satisfies ManagedAgent;
}

function createImportWorkspace(
  workspaceId: string,
): Pick<WorkspaceProvisioningService, "runInImportWorkspace"> {
  return {
    async runInImportWorkspace(input, operation) {
      const workspace = createPersistedWorkspaceRecord({
        workspaceId,
        projectId: `project-${workspaceId}`,
        cwd: input.cwd,
        kind: "directory",
        displayName: "imported",
        createdAt: "2026-04-30T00:00:00.000Z",
        updatedAt: "2026-04-30T00:00:00.000Z",
      });
      return {
        value: await operation(workspace, async () => {}),
        createdWorkspace: null,
      };
    },
  };
}

function makeRequest(
  overrides: Partial<FetchRecentProviderSessionsRequestMessage> = {},
): FetchRecentProviderSessionsRequestMessage {
  return {
    type: "fetch_recent_provider_sessions_request",
    requestId: "recent-provider-sessions",
    ...overrides,
  };
}

type SeededAgent = Partial<StoredAgentRecord> & Pick<StoredAgentRecord, "provider">;

/** An agent database holding these agents, with everything the picker ignores filled in. */
async function storageHolding(...agents: SeededAgent[]): Promise<AgentStorage> {
  const storage = new AgentStorage(
    path.join(tmpdir(), `import-picker-${randomUUID()}`),
    createTestLogger(),
  );
  for (const agent of agents) {
    await storage.upsert({
      id: randomUUID(),
      cwd: "/tmp/project",
      createdAt: "2026-04-30T11:00:00.000Z",
      updatedAt: "2026-04-30T11:00:00.000Z",
      labels: {},
      lastStatus: "closed",
      ...agent,
    });
  }
  return storage;
}

test("listImportableProviderSessions filters, sorts, limits, and projects importable sessions", async () => {
  const cwd = "/tmp/project";
  const sessions = [
    makeImportableSession({
      sessionId: "outside-cwd",
      nativeHandle: "outside-cwd-handle",
      cwd: "/tmp/elsewhere",
      title: "Outside cwd",
      lastActivityAt: "2026-04-30T12:05:00.000Z",
    }),
    makeImportableSession({
      sessionId: "stored-session",
      nativeHandle: "stored-handle",
      cwd,
      title: "Already stored",
      lastActivityAt: "2026-04-30T12:04:00.000Z",
      firstPrompt: "stored prompt",
    }),
    makeImportableSession({
      sessionId: "older-session",
      nativeHandle: "older-handle",
      cwd,
      title: "Older than since",
      lastActivityAt: "2026-04-29T23:59:59.000Z",
    }),
    makeImportableSession({
      sessionId: "newer-session",
      nativeHandle: "newer-handle",
      cwd,
      title: "Newer import",
      lastActivityAt: "2026-04-30T12:02:00.000Z",
      firstPrompt: "newer first prompt",
      lastPrompt: "newer last prompt",
    }),
    makeImportableSession({
      sessionId: "second-session",
      nativeHandle: "second-handle",
      cwd,
      title: "Second import",
      lastActivityAt: "2026-04-30T12:00:00.000Z",
      firstPrompt: "second prompt",
    }),
    makeImportableSession({
      sessionId: "third-session",
      nativeHandle: "third-handle",
      cwd,
      title: "Third import",
      lastActivityAt: "2026-04-30T11:59:00.000Z",
      firstPrompt: "third prompt",
    }),
    makeImportableSession({
      sessionId: "live-session",
      nativeHandle: "live-handle",
      cwd,
      title: "Already live",
      lastActivityAt: "2026-04-30T12:01:00.000Z",
      firstPrompt: "live prompt",
    }),
  ];
  const listImportableSessions = vi.fn(async () => makeImportableSessionsResult(sessions));
  const agentManager = {
    listAgents: () =>
      [
        {
          provider: "codex",
          persistence: {
            provider: "codex",
            sessionId: "live-session",
            nativeHandle: "live-handle",
          },
        },
      ] as ManagedAgent[],
    listImportableSessions,
  } satisfies Pick<AgentManager, "listAgents" | "listImportableSessions">;
  const agentStorage = await storageHolding({
    provider: "codex",
    persistence: {
      provider: "codex",
      sessionId: "stored-session",
      nativeHandle: "stored-handle",
    },
  });

  const result = await listImportableProviderSessions({
    request: makeRequest({
      cwd,
      providers: ["codex"],
      since: "2026-04-30T00:00:00.000Z",
      limit: 2,
    }),
    agentManager,
    agentStorage,
    providerSnapshotManager: { getProviderLabel: () => "Codex" },
  });

  expect(listImportableSessions).toHaveBeenCalledWith({
    limit: 4,
    providerFilter: new Set(["codex"]),
    cwd,
  });
  expect(result).toEqual({
    filteredAlreadyImportedCount: 2,
    providerErrors: [],
    entries: [
      {
        providerId: "codex",
        providerLabel: "Codex",
        providerHandleId: "newer-handle",
        cwd,
        title: "Newer import",
        firstPromptPreview: "newer first prompt",
        lastPromptPreview: "newer last prompt",
        lastActivityAt: "2026-04-30T12:02:00.000Z",
      },
      {
        providerId: "codex",
        providerLabel: "Codex",
        providerHandleId: "second-handle",
        cwd,
        title: "Second import",
        firstPromptPreview: "second prompt",
        lastPromptPreview: "second prompt",
        lastActivityAt: "2026-04-30T12:00:00.000Z",
      },
    ],
  });
});

test("listImportableProviderSessions applies allowsCwd before sorting and pagination when cwd is omitted", async () => {
  const dirA = await createTempDir("paseo-import-scope-a-");
  const dirB = await createTempDir("paseo-import-scope-b-");
  const agentManager: ListImportableProviderSessionsInput["agentManager"] = {
    listAgents: () => [],
    listImportableSessions: async () => ({
      sessions: [
        makeImportableSession({
          provider: "codex",
          sessionId: "out-of-scope-newer",
          cwd: dirB,
          title: "Secret B",
          lastActivityAt: "2026-05-01T12:05:00.000Z",
        }),
        makeImportableSession({
          provider: "codex",
          sessionId: "in-scope-a",
          cwd: dirA,
          title: "Allowed A",
          lastActivityAt: "2026-05-01T12:00:00.000Z",
        }),
      ],
      errors: [],
    }),
  };
  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd: undefined, providers: ["codex"], limit: 1 }),
    agentManager,
    agentStorage: await storageHolding(),
    providerSnapshotManager: { getProviderLabel: () => "Codex" },
    allowsCwd: (candidate) => candidate === dirA,
  });

  expect(result.entries.map((entry) => entry.providerHandleId)).toEqual(["in-scope-a"]);
});

test("listImportableProviderSessions excludes sessions recorded in active previousSessions", async () => {
  const cwd = "/tmp/project";
  const previousClaude = makeImportableSession({
    provider: "claude",
    sessionId: "claude-before-switch",
    cwd,
    lastActivityAt: "2026-04-30T12:02:00.000Z",
  });
  const freshClaude = makeImportableSession({
    provider: "claude",
    sessionId: "claude-unimported",
    cwd,
    lastActivityAt: "2026-04-30T12:01:00.000Z",
  });
  const listImportableSessions = vi.fn(async (options?: { limit?: number }) =>
    makeImportableSessionsResult([previousClaude, freshClaude].slice(0, options?.limit)),
  );

  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["claude"], limit: 5 }),
    agentManager: {
      listAgents: () => [],
      listImportableSessions,
    },
    agentStorage: await storageHolding({
      id: "agent-switched",
      provider: "codex",
      persistence: { provider: "codex", sessionId: "codex-after-switch" },
      previousSessions: [{ provider: "claude", sessionId: "claude-before-switch" }],
    }),
    providerSnapshotManager: { getProviderLabel: () => "Claude" },
  });

  expect(result.filteredAlreadyImportedCount).toBe(1);
  expect(result.entries.map((entry) => entry.providerHandleId)).toEqual(["claude-unimported"]);
});

test("listImportableProviderSessions looks past already-imported rows to fill the requested limit", async () => {
  const cwd = "/tmp/project";
  const imported = makeImportableSession({
    provider: "claude",
    sessionId: "already-imported",
    cwd,
    lastActivityAt: "2026-04-30T12:02:00.000Z",
  });
  const available = makeImportableSession({
    provider: "claude",
    sessionId: "available",
    cwd,
    lastActivityAt: "2026-04-30T12:01:00.000Z",
  });
  const listImportableSessions = vi.fn(async (options?: { limit?: number }) =>
    makeImportableSessionsResult([imported, available].slice(0, options?.limit)),
  );

  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["claude"], limit: 1 }),
    agentManager: {
      listAgents: () => [],
      listImportableSessions,
    },
    agentStorage: await storageHolding({
      provider: "claude",
      persistence: { provider: "claude", sessionId: "already-imported" },
    }),
    providerSnapshotManager: { getProviderLabel: () => "Claude Code" },
  });

  expect(listImportableSessions).toHaveBeenCalledWith({
    limit: 2,
    providerFilter: new Set(["claude"]),
    cwd,
  });
  expect(result.entries.map((entry) => entry.providerHandleId)).toEqual(["available"]);
  expect(result.filteredAlreadyImportedCount).toBe(1);
});

test("listImportableProviderSessions requests a bounded deep scan for search results", async () => {
  const matchingSessions = [
    makeImportableSession({
      provider: "claude",
      sessionId: "title-match",
      cwd: "/tmp/archive",
      title: "Invoice cleanup",
      lastActivityAt: "2026-04-01T04:00:00.000Z",
    }),
    makeImportableSession({
      provider: "codex",
      sessionId: "first-prompt-match",
      cwd: "/tmp/archive",
      title: "Unrelated",
      firstPrompt: "Investigate invoice totals",
      lastActivityAt: "2026-04-01T03:00:00.000Z",
    }),
    makeImportableSession({
      provider: "pi",
      sessionId: "last-prompt-match",
      cwd: "/tmp/archive",
      title: "Unrelated",
      lastPrompt: "Finish invoice export",
      lastActivityAt: "2026-04-01T02:00:00.000Z",
    }),
    makeImportableSession({
      provider: "omp",
      sessionId: "cwd-match",
      cwd: "/tmp/invoice-service",
      title: "Unrelated",
      lastActivityAt: "2026-04-01T01:00:00.000Z",
    }),
  ];
  const listImportableSessions = vi.fn(async () => makeImportableSessionsResult(matchingSessions));

  const result = await listImportableProviderSessions({
    request: makeRequest({ query: "INVOICE", limit: 10 }),
    agentManager: { listAgents: () => [], listImportableSessions },
    agentStorage: await storageHolding(),
    providerSnapshotManager: { getProviderLabel: (provider) => provider },
  });

  expect(listImportableSessions).toHaveBeenCalledWith({
    limit: 500,
    query: "invoice",
    scanLimit: 500,
    providerFilter: undefined,
    cwd: undefined,
  });
  expect(result.entries.map((entry) => entry.providerHandleId)).toEqual([
    "title-match",
    "first-prompt-match",
    "last-prompt-match",
    "cwd-match",
  ]);
});

test("listImportableProviderSessions includes a provider session after its Paseo agent is archived", async () => {
  const cwd = "/tmp/project";
  const archivedSession = makeImportableSession({
    provider: "claude",
    sessionId: "archived-session",
    cwd,
    title: "Archived import",
    lastActivityAt: "2026-04-30T12:00:00.000Z",
    firstPrompt: "import me again",
  });

  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["claude"] }),
    agentManager: {
      listAgents: () => [],
      listImportableSessions: async () => makeImportableSessionsResult([archivedSession]),
    },
    agentStorage: await storageHolding({
      provider: "claude",
      archivedAt: "2026-04-30T12:01:00.000Z",
      persistence: {
        provider: "claude",
        sessionId: "archived-session",
      },
    }),
    providerSnapshotManager: { getProviderLabel: () => "Claude" },
  });

  expect(result.entries.map((entry) => entry.providerHandleId)).toEqual(["archived-session"]);
  expect(result.filteredAlreadyImportedCount).toBe(0);
});

test("listImportableProviderSessions includes an archived provider session still loaded in memory", async () => {
  const cwd = "/tmp/project";
  const agentId = "00000000-0000-4000-8000-000000000633";
  const archivedSession = makeImportableSession({
    provider: "claude",
    sessionId: "archived-live-session",
    cwd,
    title: "Archived live import",
    lastActivityAt: "2026-04-30T12:00:00.000Z",
    firstPrompt: "import the loaded session again",
  });

  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["claude"] }),
    agentManager: {
      listAgents: () => [
        makeManagedAgent({
          id: agentId,
          provider: "claude",
          cwd,
          sessionId: "archived-live-session",
        }),
      ],
      listImportableSessions: async () => makeImportableSessionsResult([archivedSession]),
    },
    agentStorage: await storageHolding({
      id: agentId,
      provider: "claude",
      archivedAt: "2026-04-30T12:01:00.000Z",
      persistence: {
        provider: "claude",
        sessionId: "archived-live-session",
      },
    }),
    providerSnapshotManager: { getProviderLabel: () => "Claude" },
  });

  expect(result.entries.map((entry) => entry.providerHandleId)).toEqual(["archived-live-session"]);
  expect(result.filteredAlreadyImportedCount).toBe(0);
});

test("listImportableProviderSessions excludes archived background and internal agent sessions", async () => {
  const cwd = "/tmp/project";
  const archivedBackgroundSession = makeImportableSession({
    provider: "claude",
    sessionId: "archived-background-session",
    cwd,
    title: "Background plugin session",
    lastActivityAt: "2026-04-30T12:02:00.000Z",
  });
  const archivedInternalSession = makeImportableSession({
    provider: "claude",
    sessionId: "archived-internal-session",
    cwd,
    title: "Internal helper session",
    lastActivityAt: "2026-04-30T12:01:00.000Z",
  });
  const archivedForegroundSession = makeImportableSession({
    provider: "claude",
    sessionId: "archived-foreground-session",
    cwd,
    title: "Archived foreground session",
    lastActivityAt: "2026-04-30T12:00:00.000Z",
  });

  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["claude"] }),
    agentManager: {
      listAgents: () => [],
      listImportableSessions: async () =>
        makeImportableSessionsResult([
          archivedBackgroundSession,
          archivedInternalSession,
          archivedForegroundSession,
        ]),
    },
    agentStorage: await storageHolding(
      {
        id: "00000000-0000-4000-8000-000000000634",
        provider: "claude",
        background: true,
        archivedAt: "2026-04-30T12:03:00.000Z",
        persistence: {
          provider: "claude",
          sessionId: "archived-background-session",
        },
      },
      {
        id: "00000000-0000-4000-8000-000000000635",
        provider: "claude",
        internal: true,
        archivedAt: "2026-04-30T12:03:00.000Z",
        persistence: {
          provider: "claude",
          sessionId: "archived-internal-session",
        },
      },
      {
        id: "00000000-0000-4000-8000-000000000636",
        provider: "claude",
        archivedAt: "2026-04-30T12:03:00.000Z",
        persistence: {
          provider: "claude",
          sessionId: "archived-foreground-session",
        },
      },
    ),
    providerSnapshotManager: { getProviderLabel: () => "Claude" },
  });

  expect(result.entries.map((entry) => entry.providerHandleId)).toEqual([
    "archived-foreground-session",
  ]);
  expect(result.filteredAlreadyImportedCount).toBe(2);
});

test("listImportableProviderSessions excludes an archived background agent still loaded in memory", async () => {
  const cwd = "/tmp/project";
  const agentId = "00000000-0000-4000-8000-000000000637";
  const archivedBackgroundSession = makeImportableSession({
    provider: "claude",
    sessionId: "archived-live-background-session",
    cwd,
    title: "Background live session",
    lastActivityAt: "2026-04-30T12:00:00.000Z",
  });

  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["claude"] }),
    agentManager: {
      listAgents: () => [
        {
          ...makeManagedAgent({
            id: agentId,
            provider: "claude",
            cwd,
            sessionId: "archived-live-background-session",
          }),
          background: true,
        },
      ],
      listImportableSessions: async () => makeImportableSessionsResult([archivedBackgroundSession]),
    },
    agentStorage: await storageHolding({
      id: agentId,
      provider: "claude",
      background: true,
      archivedAt: "2026-04-30T12:01:00.000Z",
      persistence: {
        provider: "claude",
        sessionId: "archived-live-background-session",
      },
    }),
    providerSnapshotManager: { getProviderLabel: () => "Claude" },
  });

  expect(result.entries).toEqual([]);
  expect(result.filteredAlreadyImportedCount).toBe(1);
});

test("listImportableProviderSessions filters out metadata generation sessions", async () => {
  const cwd = "/tmp/project";
  const sessions = [
    makeImportableSession({
      sessionId: "metadata-session",
      nativeHandle: "metadata-handle",
      cwd,
      title: "Generate metadata for a coding agent based on the user prom...",
      lastActivityAt: "2026-04-30T12:05:00.000Z",
      firstPrompt:
        "Generate metadata for a coding agent based on the user prompt.\nTitle: short descriptive label (<= 40 chars).",
    }),
    makeImportableSession({
      sessionId: "real-session",
      nativeHandle: "real-handle",
      cwd,
      title: "Real session",
      lastActivityAt: "2026-04-30T12:00:00.000Z",
      firstPrompt: "hey hey",
    }),
  ];

  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["codex"] }),
    agentManager: {
      listAgents: () => [],
      listImportableSessions: async () => makeImportableSessionsResult(sessions),
    } satisfies Pick<AgentManager, "listAgents" | "listImportableSessions">,
    agentStorage: await storageHolding(),
    providerSnapshotManager: { getProviderLabel: () => "Codex" },
  });

  expect(result.entries).toHaveLength(1);
  expect(result.entries[0].providerHandleId).toBe("real-handle");
  expect(result.filteredAlreadyImportedCount).toBe(0);
});

test("listImportableProviderSessions keeps realpath-equivalent cwd matches", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "paseo-import-cwd-"));
  const realCwd = path.join(root, "real-project");
  const linkedCwd = path.join(root, "linked-project");
  mkdirSync(realCwd, { recursive: true });
  symlinkSync(realCwd, linkedCwd, directorySymlinkType);
  const persistedCwd = realpathSync(linkedCwd);

  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd: linkedCwd, providers: ["pi"] }),
    agentManager: {
      listAgents: () => [],
      listImportableSessions: async () =>
        makeImportableSessionsResult([
          makeImportableSession({
            provider: "pi",
            sessionId: "pi-session",
            nativeHandle: "pi-handle",
            cwd: persistedCwd,
            title: "Pi session",
            lastActivityAt: "2026-04-30T12:00:00.000Z",
            firstPrompt: "remember this",
          }),
        ]),
    } satisfies Pick<AgentManager, "listAgents" | "listImportableSessions">,
    agentStorage: await storageHolding(),
    providerSnapshotManager: { getProviderLabel: () => "Pi" },
  });

  expect(result.entries.map((entry) => entry.providerHandleId)).toEqual(["pi-handle"]);
});

test("listImportableProviderSessions rejects invalid since values", async () => {
  await expect(
    listImportableProviderSessions({
      request: makeRequest({ since: "not-a-date" }),
      agentManager: {
        listAgents: () => [],
        listImportableSessions: async () => makeImportableSessionsResult([]),
      } satisfies Pick<AgentManager, "listAgents" | "listImportableSessions">,
      agentStorage: await storageHolding(),
      providerSnapshotManager: { getProviderLabel: () => "" },
    }),
  ).rejects.toMatchObject(
    new ImportSessionsRequestError("invalid_since", "Invalid recent provider sessions since"),
  );
});

test("normalizeImportAgentRequest accepts new and legacy import handle shapes", () => {
  expect(
    normalizeImportAgentRequest({
      type: "import_agent_request",
      requestId: "new-shape",
      providerId: "custom-codex",
      providerHandleId: "thread-1",
    }),
  ).toEqual({
    requestId: "new-shape",
    provider: "custom-codex",
    providerHandleId: "thread-1",
  });

  expect(
    normalizeImportAgentRequest({
      type: "import_agent_request",
      requestId: "legacy-shape",
      provider: "codex",
      sessionId: "thread-2",
    }),
  ).toEqual({
    requestId: "legacy-shape",
    provider: "codex",
    providerHandleId: "thread-2",
  });
});

test("normalizeImportAgentRequest carries a request for a new workspace", () => {
  expect(
    normalizeImportAgentRequest({
      type: "import_agent_request",
      requestId: "new-workspace",
      providerId: "codex",
      providerHandleId: "thread-1",
      cwd: "/tmp/repo",
      newWorkspace: true,
    }),
  ).toEqual({
    requestId: "new-workspace",
    provider: "codex",
    providerHandleId: "thread-1",
    cwd: "/tmp/repo",
    newWorkspace: true,
  });
});

test("normalizeImportAgentRequest rejects a request for both an existing and a new workspace", () => {
  expect(
    normalizeImportAgentRequest({
      type: "import_agent_request",
      requestId: "conflicting-placement",
      providerId: "codex",
      providerHandleId: "thread-1",
      cwd: "/tmp/repo",
      workspaceId: "wks_0000000000000001",
      newWorkspace: true,
    }),
  ).toEqual({ error: "Import targets either workspaceId or a new workspace, not both" });
});

function makeStoredProviderSession(input: {
  id: string;
  cwd: string;
  sessionId: string;
  nativeHandle?: string;
  workspaceId?: string;
  labels?: Record<string, string>;
  archivedAt?: string | null;
}): StoredAgentRecord {
  return {
    id: input.id,
    provider: "codex",
    cwd: input.cwd,
    workspaceId: input.workspaceId ?? "ws-archived",
    createdAt: "2026-04-30T10:00:00.000Z",
    updatedAt: "2026-04-30T11:00:00.000Z",
    lastActivityAt: "2026-04-30T10:30:00.000Z",
    lastUserMessageAt: null,
    labels: input.labels ?? {},
    // What reading a stored record back fills in.
    metadata: {},
    lastStatus: "closed",
    config: {},
    persistence: {
      provider: "codex",
      sessionId: input.sessionId,
      nativeHandle: input.nativeHandle ?? input.sessionId,
      metadata: { provider: "codex", cwd: input.cwd },
    },
    archivedAt: input.archivedAt === undefined ? "2026-04-30T12:00:00.000Z" : input.archivedAt,
  };
}

class ProviderImportHarness {
  readonly storage: AgentStorage;
  readonly manager: ImportSessionAgentManager;
  readonly snapshot: ManagedAgent;
  readonly freshImports: unknown[] = [];
  readonly closedAgentIds: string[] = [];
  timeline: AgentTimelineItem[] = [];
  activeAgent: ManagedAgent | null = null;
  resumeError: Error | null = null;
  reconcileError: Error | null = null;
  resumeAttempts = 0;
  reconcileAttempts = 0;
  storedHistory = false;
  private unarchiveWait: Promise<void> | null = null;
  private releaseUnarchive: (() => void) | null = null;

  private constructor(input: { storage: AgentStorage; snapshot: ManagedAgent }) {
    this.storage = input.storage;
    this.snapshot = input.snapshot;
    this.manager = {
      importProviderSession: async (request: unknown) => {
        this.freshImports.push(request);
        this.activeAgent = this.snapshot;
        return this.snapshot;
      },
      unarchiveSnapshot: async (
        agentId: string,
        updates?: { workspaceId?: string; labels?: Record<string, string | null> },
      ) => {
        if (this.unarchiveWait) {
          await this.unarchiveWait;
        }
        const record = await this.storage.get(agentId);
        if (!record?.archivedAt) {
          return false;
        }
        const labels = { ...record.labels };
        for (const [key, value] of Object.entries(updates?.labels ?? {})) {
          if (value === null) {
            delete labels[key];
          } else {
            labels[key] = value;
          }
        }
        await this.storage.upsert({
          ...record,
          workspaceId: updates?.workspaceId ?? record.workspaceId,
          labels,
          archivedAt: null,
        });
        return true;
      },
      notifyAgentState: () => {},
      getAgent: () => this.activeAgent,
      ensureAgentInitialized: createTestEnsureAgentInitialized(() => this.activeAgent),
      getRegisteredProviderIds: () => ["codex"],
      loadAgentFromRecord: async () => {
        this.resumeAttempts += 1;
        if (this.resumeError) {
          this.activeAgent = this.snapshot;
          throw this.resumeError;
        }
        this.activeAgent = this.snapshot;
        return this.snapshot;
      },
      describeTimeline: async () => ({
        epoch: "epoch",
        seq: this.timeline.length,
        size: this.timeline.length,
        retirementCount: 0,
        activeSegmentStartSeq: 0,
        rewind: null,
        providerSwitch: null,
      }),
      hasStoredHistory: async () => this.storedHistory,
      reconcileProviderHistory: async () => {
        this.reconcileAttempts += 1;
        if (this.reconcileError) {
          throw this.reconcileError;
        }
        return { kind: "unchanged" };
      },
      closeAgent: async (agentId: string) => {
        this.closedAgentIds.push(agentId);
        this.activeAgent = null;
      },
      archiveSnapshot: async (agentId: string, archivedAt: string) => {
        const record = await this.storage.get(agentId);
        if (!record) {
          throw new Error("Agent not found: " + agentId);
        }
        const archived = { ...record, archivedAt };
        await this.storage.upsert(archived);
        return archived;
      },
    } satisfies ImportSessionAgentManager;
  }

  static async create(
    input: {
      id?: string;
      cwd?: string;
      sessionId?: string;
      nativeHandle?: string;
    } = {},
  ): Promise<ProviderImportHarness> {
    const directory = mkdtempSync(path.join(tmpdir(), "provider-import-"));
    importTestDirectories.push(directory);
    const storage = new AgentStorage(path.join(directory, "agents"), createTestLogger());
    await storage.initialize();
    const cwd = input.cwd ?? "/tmp/imported-agent";
    const sessionId = input.sessionId ?? "thread-imported";
    const snapshot = makeManagedAgent({
      id: input.id,
      provider: "codex",
      cwd,
      sessionId,
      nativeHandle: input.nativeHandle,
    });
    return new ProviderImportHarness({ storage, snapshot });
  }

  async seed(record: StoredAgentRecord): Promise<void> {
    await this.storage.upsert(record);
  }

  blockUnarchive(): () => void {
    this.unarchiveWait = new Promise<void>((resolve) => {
      this.releaseUnarchive = resolve;
    });
    return () => {
      this.releaseUnarchive?.();
      this.unarchiveWait = null;
      this.releaseUnarchive = null;
    };
  }

  import(input: { providerHandleId: string; cwd?: string; labels?: Record<string, string> }) {
    return importProviderSession({
      request: {
        requestId: "import-thread",
        provider: "codex",
        providerHandleId: input.providerHandleId,
        cwd: input.cwd,
        labels: input.labels,
      },
      workspaceProvisioning: createImportWorkspace("ws-restored"),
      agentManager: this.manager,
      agentStorage: this.storage,
      logger: createTestLogger(),
    });
  }
}

test("importProviderSession uses the provider import path with the requested labels", async () => {
  const harness = await ProviderImportHarness.create();
  harness.timeline = [
    { type: "user_message", text: "Trace recent provider sessions" },
    { type: "assistant_message", text: "I will inspect the provider listing." },
  ];

  const result = await harness.import({
    providerHandleId: "thread-imported",
    cwd: "/tmp/imported-agent",
    labels: { source: "import" },
  });

  expect(harness.freshImports).toEqual([
    {
      provider: "codex",
      providerHandleId: "thread-imported",
      cwd: "/tmp/imported-agent",
      workspaceId: "ws-restored",
      assertWorkspaceActive: expect.any(Function),
      labels: { source: "import" },
    },
  ]);
  expect(result).toEqual({
    snapshot: harness.snapshot,
    timelineSize: 2,
    createdWorkspace: null,
  });
});

test("importProviderSession rejects a provider session with an active stored owner", async () => {
  const harness = await ProviderImportHarness.create({ sessionId: "thread-active" });
  await harness.seed(
    makeStoredProviderSession({
      id: harness.snapshot.id,
      cwd: harness.snapshot.cwd,
      sessionId: "thread-active",
      archivedAt: null,
    }),
  );

  await expect(
    harness.import({ providerHandleId: "thread-active", cwd: harness.snapshot.cwd }),
  ).rejects.toThrow("Provider session is already imported: thread-active");
  expect(harness.freshImports).toEqual([]);
});

test("importProviderSession restores an archived session as the same standalone agent", async () => {
  const harness = await ProviderImportHarness.create({ sessionId: "thread-archived" });
  harness.timeline = [{ type: "user_message", text: "restored" }];
  const archived = makeStoredProviderSession({
    id: harness.snapshot.id,
    cwd: harness.snapshot.cwd,
    sessionId: "thread-archived",
    labels: { existing: "label", [PARENT_AGENT_ID_LABEL]: "archived-parent" },
  });
  await harness.seed(archived);

  const result = await harness.import({
    providerHandleId: "thread-archived",
    cwd: harness.snapshot.cwd,
    labels: { source: "reimport" },
  });

  expect(result).toEqual({
    snapshot: harness.snapshot,
    timelineSize: 1,
    createdWorkspace: null,
  });
  expect(await harness.storage.get(harness.snapshot.id)).toMatchObject({
    id: harness.snapshot.id,
    workspaceId: "ws-restored",
    labels: { existing: "label", source: "reimport" },
    archivedAt: null,
  });
  expect((await harness.storage.get(harness.snapshot.id))?.labels).not.toHaveProperty(
    PARENT_AGENT_ID_LABEL,
  );
  expect(harness.resumeAttempts).toBe(1);
  expect(harness.freshImports).toEqual([]);
});

test("importProviderSession rejects an archived session from a different cwd before restoring", async () => {
  const harness = await ProviderImportHarness.create({ sessionId: "thread-other-cwd" });
  const archived = makeStoredProviderSession({
    id: harness.snapshot.id,
    cwd: "/tmp/other-agent",
    sessionId: "thread-other-cwd",
  });
  await harness.seed(archived);

  await expect(
    harness.import({ providerHandleId: "thread-other-cwd", cwd: "/tmp/target-agent" }),
  ).rejects.toThrow("Provider session cwd does not match import cwd: thread-other-cwd");
  expect(await harness.storage.get(harness.snapshot.id)).toEqual(archived);
  expect(harness.resumeAttempts).toBe(0);
});

test("importProviderSession restores storage and closes a partial runtime when loading fails", async () => {
  const harness = await ProviderImportHarness.create({ sessionId: "thread-stale" });
  const archived = makeStoredProviderSession({
    id: harness.snapshot.id,
    cwd: harness.snapshot.cwd,
    sessionId: "thread-stale",
  });
  await harness.seed(archived);
  harness.resumeError = new Error("provider session is unavailable");

  await expect(
    harness.import({ providerHandleId: "thread-stale", cwd: harness.snapshot.cwd }),
  ).rejects.toThrow("provider session is unavailable");

  expect(await harness.storage.get(harness.snapshot.id)).toEqual(archived);
  expect(harness.activeAgent).toBeNull();
  expect(harness.closedAgentIds).toEqual([harness.snapshot.id]);
});

test("importProviderSession restores storage and closes the runtime when history reconciliation fails", async () => {
  const harness = await ProviderImportHarness.create({ sessionId: "thread-reconcile-fails" });
  const archived = makeStoredProviderSession({
    id: harness.snapshot.id,
    cwd: harness.snapshot.cwd,
    sessionId: "thread-reconcile-fails",
  });
  await harness.seed(archived);
  harness.storedHistory = true;
  harness.reconcileError = new Error("provider history read failed");

  await expect(
    harness.import({ providerHandleId: "thread-reconcile-fails", cwd: harness.snapshot.cwd }),
  ).rejects.toThrow("provider history read failed");

  expect(await harness.storage.get(harness.snapshot.id)).toEqual(archived);
  expect(harness.activeAgent).toBeNull();
  expect(harness.closedAgentIds).toEqual([harness.snapshot.id]);
});

test("importProviderSession serializes legacy and native aliases for one archived session", async () => {
  const harness = await ProviderImportHarness.create({
    sessionId: "legacy-thread",
    nativeHandle: "native-thread",
  });
  await harness.seed(
    makeStoredProviderSession({
      id: harness.snapshot.id,
      cwd: harness.snapshot.cwd,
      sessionId: "legacy-thread",
      nativeHandle: "native-thread",
    }),
  );
  const releaseUnarchive = harness.blockUnarchive();

  const winningRestore = harness.import({
    providerHandleId: "native-thread",
    cwd: harness.snapshot.cwd,
  });
  const duplicateRestore = harness.import({
    providerHandleId: "legacy-thread",
    cwd: harness.snapshot.cwd,
  });
  releaseUnarchive();

  await expect(winningRestore).resolves.toMatchObject({
    snapshot: { id: harness.snapshot.id },
    timelineSize: 0,
  });
  await expect(duplicateRestore).rejects.toThrow(
    "Provider session is already imported: legacy-thread",
  );
  expect(harness.resumeAttempts).toBe(1);
  expect(harness.closedAgentIds).toEqual([]);
});

test("importProviderSession requires cwd from the selected provider row", async () => {
  const harness = await ProviderImportHarness.create();

  await expect(harness.import({ providerHandleId: "thread-imported" })).rejects.toThrow(
    "Import requires cwd from the selected provider session",
  );
});

interface ReimportTranscriptEntry {
  item: AgentTimelineItem;
  timestamp?: string;
}

class ReimportableDiskSession implements AgentSession {
  readonly capabilities = { ...TEST_CAPABILITIES, supportsRewindConversation: true };
  private readonly subscribers = new Set<(event: AgentStreamEvent) => void>();
  private turnCounter = 0;
  private streamedOnce = false;

  constructor(
    private readonly config: AgentSessionConfig,
    private readonly sessionId: string,
    private readonly diskTranscript: ReimportTranscriptEntry[],
    private readonly options: {
      supportsHistoryReplay?: boolean;
      oneShotReplay?: boolean;
      onStreamHistory?: () => void;
    } = {},
  ) {}

  async run() {
    return { sessionId: this.sessionId, finalText: "", timeline: [] };
  }

  async startTurn(
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): Promise<{ turnId: string }> {
    const turnIndex = ++this.turnCounter;
    const turnId = `turn-${turnIndex}`;
    const text = typeof prompt === "string" ? prompt : prompt.text;
    const providerMessageId = `provider-user-${turnIndex}`;
    const assistantMessageId = `provider-assistant-${turnIndex}`;
    const replyText = `Reply to: ${text}`;

    this.diskTranscript.push(
      {
        item: { type: "user_message", text, messageId: providerMessageId },
        timestamp: "2026-04-30T10:00:00.000Z",
      },
      {
        item: { type: "assistant_message", text: replyText, messageId: assistantMessageId },
        timestamp: "2026-04-30T10:00:01.000Z",
      },
    );

    setTimeout(() => {
      this.push({ type: "turn_started", provider: this.config.provider, turnId });
      this.push({
        type: "timeline",
        provider: this.config.provider,
        turnId,
        item: {
          type: "user_message",
          text,
          messageId: providerMessageId,
          ...(options?.clientMessageId ? { clientMessageId: options.clientMessageId } : {}),
        },
      });
      this.push({
        type: "timeline",
        provider: this.config.provider,
        turnId,
        item: { type: "assistant_message", text: replyText, messageId: assistantMessageId },
      });
      this.push({ type: "turn_completed", provider: this.config.provider, turnId });
    }, 0);

    return { turnId };
  }

  private push(event: AgentStreamEvent): void {
    for (const subscriber of this.subscribers) {
      subscriber(event);
    }
  }

  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
    this.options.onStreamHistory?.();
    if (this.options.supportsHistoryReplay === false) {
      return;
    }
    if (this.options.oneShotReplay && this.streamedOnce) {
      return;
    }
    this.streamedOnce = true;
    for (const entry of this.diskTranscript) {
      yield {
        type: "timeline",
        provider: this.config.provider,
        item: entry.item,
        ...(entry.timestamp ? { timestamp: entry.timestamp } : {}),
      };
    }
  }

  async getRuntimeInfo() {
    return {
      provider: this.config.provider,
      sessionId: this.sessionId,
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
    return {
      provider: this.config.provider,
      sessionId: this.sessionId,
      nativeHandle: this.sessionId,
      metadata: { provider: this.config.provider, cwd: this.config.cwd },
    };
  }

  async interrupt(): Promise<void> {}

  async revertConversation(input: { messageId: string }): Promise<{ kind: "at_target" }> {
    const cutIndex = this.diskTranscript.findIndex(
      (entry) => entry.item.type === "user_message" && entry.item.messageId === input.messageId,
    );
    if (cutIndex >= 0) {
      this.diskTranscript.length = cutIndex;
    }
    return { kind: "at_target" };
  }

  async close(): Promise<void> {}
}

class ReimportableDiskClient implements AgentClient {
  readonly provider = "codex" as const;
  readonly capabilities = { ...TEST_CAPABILITIES, supportsRewindConversation: true };
  streamHistoryCalls = 0;

  constructor(
    private readonly sessionId: string,
    private readonly diskTranscript: ReimportTranscriptEntry[],
    private readonly options: {
      supportsHistoryReplay?: boolean;
      oneShotReplay?: boolean;
    } = {},
  ) {}

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    return new ReimportableDiskSession(config, this.sessionId, this.diskTranscript, {
      ...this.options,
      onStreamHistory: () => {
        this.streamHistoryCalls += 1;
      },
    });
  }

  async resumeSession(
    handle: AgentPersistenceHandle,
    overrides?: Partial<AgentSessionConfig>,
  ): Promise<AgentSession> {
    const metadata = (handle.metadata ?? {}) as Partial<AgentSessionConfig>;
    const config: AgentSessionConfig = {
      ...metadata,
      ...overrides,
      provider: this.provider,
      cwd: overrides?.cwd ?? metadata.cwd ?? process.cwd(),
    };
    return new ReimportableDiskSession(config, handle.sessionId, this.diskTranscript, {
      ...this.options,
      onStreamHistory: () => {
        this.streamHistoryCalls += 1;
      },
    });
  }
}

async function createRealReimportEnvironment(
  options: {
    supportsHistoryReplay?: boolean;
    oneShotReplay?: boolean;
  } = {},
) {
  const workdir = mkdtempSync(path.join(tmpdir(), "paseo-reimport-real-"));
  onTestFinished(() => rmSync(workdir, { recursive: true, force: true }));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(workdir, "agents"), logger);
  await storage.initialize();
  const timeline = createStoredAgentTimeline(openTestTimelineDatabase());
  const sessionId = "provider-session-1";
  const diskTranscript: ReimportTranscriptEntry[] = [];
  const client = new ReimportableDiskClient(sessionId, diskTranscript, options);
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    timeline,
    logger,
  });
  onTestFinished(async () => {
    for (const agent of manager.listAgents()) {
      await manager.closeAgent(agent.id).catch(() => undefined);
    }
    await manager.flush();
  });
  return { workdir, logger, storage, timeline, sessionId, diskTranscript, client, manager };
}

test("importProviderSession reconciles newer external CLI turns when re-importing an archived agent", async () => {
  const env = await createRealReimportEnvironment({ oneShotReplay: true });
  const agent = await env.manager.createAgent(
    { provider: "codex", cwd: env.workdir, title: "Paseo Custom Title" },
    undefined,
    {
      workspaceId: "ws-1",
      labels: { team: "core" },
      metadata: { source: "paseo", custom: { kept: true } },
    },
  );

  for await (const _event of env.manager.streamAgent(agent.id, "Turn 1 from Paseo", {
    clientMessageId: "paseo-client-1",
  })) {
  }
  expect(await readAllAgentTimelineItems(env.manager, agent.id)).toMatchObject([
    { type: "user_message", text: "Turn 1 from Paseo" },
    { type: "assistant_message", text: "Reply to: Turn 1 from Paseo" },
  ]);

  await env.manager.archiveAgent(agent.id);
  expect((await env.storage.get(agent.id))?.archivedAt).not.toBeNull();

  // Simulate continuing the same provider session externally in the CLI while archived.
  env.diskTranscript.push(
    {
      item: {
        type: "user_message",
        text: "Turn 2 from external CLI",
        messageId: "cli-user-2",
      },
      timestamp: "2026-04-30T11:00:00.000Z",
    },
    {
      item: {
        type: "assistant_message",
        text: "External CLI reply 2",
        messageId: "cli-assistant-2",
      },
      timestamp: "2026-04-30T11:00:02.000Z",
    },
  );

  const result = await importProviderSession({
    request: {
      requestId: "reimport-continued",
      provider: "codex",
      providerHandleId: env.sessionId,
      cwd: env.workdir,
      labels: { reimported: "yes" },
    },
    workspaceProvisioning: createImportWorkspace("ws-1"),
    agentManager: env.manager,
    agentStorage: env.storage,
    logger: env.logger,
  });

  expect(result.snapshot.id).toBe(agent.id);
  expect(result.timelineSize).toBe(4);
  expect(await readAllAgentTimelineItems(env.manager, agent.id)).toMatchObject([
    { type: "user_message", text: "Turn 1 from Paseo" },
    { type: "assistant_message", text: "Reply to: Turn 1 from Paseo" },
    { type: "user_message", text: "Turn 2 from external CLI", messageId: "cli-user-2" },
    { type: "assistant_message", text: "External CLI reply 2", messageId: "cli-assistant-2" },
  ]);
  expect(env.client.streamHistoryCalls).toBe(1);

  await env.manager.flush();
  const stored = await env.storage.get(agent.id);
  expect(stored).toMatchObject({
    id: agent.id,
    archivedAt: null,
    title: "Paseo Custom Title",
    labels: { team: "core", reimported: "yes" },
    metadata: { source: "paseo", custom: { kept: true } },
  });
});

test("importProviderSession keeps the archived timeline when the provider cannot replay history", async () => {
  const env = await createRealReimportEnvironment({ supportsHistoryReplay: false });
  const agent = await env.manager.createAgent(
    { provider: "codex", cwd: env.workdir, title: "Saved Title" },
    undefined,
    {
      workspaceId: "ws-1",
      labels: { keep: "label" },
      metadata: { custom: 42 },
    },
  );

  for await (const _event of env.manager.streamAgent(agent.id, "Turn 1 from Paseo", {
    clientMessageId: "paseo-client-1",
  })) {
  }
  await env.manager.archiveAgent(agent.id);

  const result = await importProviderSession({
    request: {
      requestId: "reimport-no-replay",
      provider: "codex",
      providerHandleId: env.sessionId,
      cwd: env.workdir,
    },
    workspaceProvisioning: createImportWorkspace("ws-1"),
    agentManager: env.manager,
    agentStorage: env.storage,
    logger: env.logger,
  });

  expect(result.snapshot.id).toBe(agent.id);
  expect(result.timelineSize).toBe(2);
  expect(await readAllAgentTimelineItems(env.manager, agent.id)).toMatchObject([
    { type: "user_message", text: "Turn 1 from Paseo" },
    { type: "assistant_message", text: "Reply to: Turn 1 from Paseo" },
  ]);
  expect(await env.storage.get(agent.id)).toMatchObject({
    archivedAt: null,
    title: "Saved Title",
    labels: { keep: "label" },
    metadata: { custom: 42 },
  });
});

test("importProviderSession preserves a rewound timeline when re-importing an archived agent", async () => {
  const env = await createRealReimportEnvironment({ oneShotReplay: true });
  const agent = await env.manager.createAgent({ provider: "codex", cwd: env.workdir }, undefined, {
    workspaceId: "ws-1",
  });

  for await (const _event of env.manager.streamAgent(agent.id, "Turn 1", {
    clientMessageId: "paseo-client-1",
  })) {
  }
  for await (const _event of env.manager.streamAgent(agent.id, "Turn 2", {
    clientMessageId: "paseo-client-2",
  })) {
  }
  await env.manager.rewind(agent.id, "paseo-client-2", "conversation");
  expect(await readAllAgentTimelineItems(env.manager, agent.id)).toMatchObject([
    { type: "user_message", text: "Turn 1" },
    { type: "assistant_message", text: "Reply to: Turn 1" },
  ]);

  await env.manager.archiveAgent(agent.id);

  const result = await importProviderSession({
    request: {
      requestId: "reimport-rewound",
      provider: "codex",
      providerHandleId: env.sessionId,
      cwd: env.workdir,
    },
    workspaceProvisioning: createImportWorkspace("ws-1"),
    agentManager: env.manager,
    agentStorage: env.storage,
    logger: env.logger,
  });

  expect(result.timelineSize).toBe(2);
  expect(await readAllAgentTimelineItems(env.manager, agent.id)).toMatchObject([
    { type: "user_message", text: "Turn 1" },
    { type: "assistant_message", text: "Reply to: Turn 1" },
  ]);
});

test("importProviderSession imports history once for an archived agent without stored timeline history", async () => {
  const env = await createRealReimportEnvironment({ oneShotReplay: true });
  const agentId = "00000000-0000-4000-8000-000000000777";
  env.diskTranscript.push(
    {
      item: { type: "user_message", text: "Pre-existing turn", messageId: "disk-user-1" },
      timestamp: "2026-04-30T09:00:00.000Z",
    },
    {
      item: {
        type: "assistant_message",
        text: "Pre-existing reply",
        messageId: "disk-assistant-1",
      },
      timestamp: "2026-04-30T09:00:01.000Z",
    },
  );
  await env.storage.upsert(
    makeStoredProviderSession({
      id: agentId,
      cwd: env.workdir,
      sessionId: env.sessionId,
      workspaceId: "ws-1",
    }),
  );

  const result = await importProviderSession({
    request: {
      requestId: "reimport-no-stored-timeline",
      provider: "codex",
      providerHandleId: env.sessionId,
      cwd: env.workdir,
    },
    workspaceProvisioning: createImportWorkspace("ws-1"),
    agentManager: env.manager,
    agentStorage: env.storage,
    logger: env.logger,
  });

  expect(env.client.streamHistoryCalls).toBe(1);
  expect(result.timelineSize).toBe(2);
  expect(await readAllAgentTimelineItems(env.manager, agentId)).toMatchObject([
    { type: "user_message", text: "Pre-existing turn", messageId: "disk-user-1" },
    { type: "assistant_message", text: "Pre-existing reply", messageId: "disk-assistant-1" },
  ]);
});

async function codexProfiles() {
  const logger = createTestLogger();
  const { storage } = await ProviderImportHarness.create();
  const cwd = mkdtempSync(path.join(tmpdir(), "codex-profiles-"));
  importTestDirectories.push(cwd);
  const providers = new ProviderSnapshotManager({
    logger,
    providerOverrides: {
      codex: { env: { CODEX_HOME: cwd } },
      work: { label: "Work", extends: "codex", env: { CODEX_HOME: cwd } },
      other: { label: "Other", extends: "codex", env: { CODEX_HOME: path.join(cwd, "other") } },
    },
  });
  onTestFinished(() => providers.destroy());
  const state = providers.getAgentManagerProviderState();
  const manager = new AgentManager({
    ...state,
    logger,
    registry: storage,
    paseoToolsEnabled: false,
  });
  const owner = makeStoredProviderSession({
    id: "owner",
    sessionId: "thread",
    cwd,
    archivedAt: null,
  });
  await storage.upsert(owner);
  return { manager, providers, storage, clients: state.clients, owner, cwd, logger };
}

test("Codex profiles filter imports only within the same home", async () => {
  const { manager, providers, storage, cwd } = await codexProfiles();
  const list = async (provider: string) => {
    vi.spyOn(manager, "listImportableSessions").mockResolvedValue(
      makeImportableSessionsResult([
        makeImportableSession({
          provider,
          sessionId: "thread",
          cwd,
          lastActivityAt: "2026-04-30T10:00:00Z",
        }),
      ]),
    );
    return listImportableProviderSessions({
      request: makeRequest({ providers: [provider] }),
      agentManager: manager,
      agentStorage: storage,
      providerSnapshotManager: providers,
    });
  };
  expect((await list("other")).entries).toHaveLength(1);
  expect((await list("work")).filteredAlreadyImportedCount).toBe(1);
});

test("Codex profiles reject a stale import selection from the same home", async () => {
  const { manager, storage, cwd, logger } = await codexProfiles();
  vi.spyOn(manager, "importProviderSession").mockRejectedValue(new Error("unexpected import"));
  await expect(
    importProviderSession({
      request: { requestId: "request", provider: "work", providerHandleId: "thread", cwd },
      agentManager: manager,
      agentStorage: storage,
      logger,
      workspaceProvisioning: createImportWorkspace("ws"),
    }),
  ).rejects.toThrow("Provider session is already imported");
});

test("Codex profiles archive the native thread only for the last owner in its home", async () => {
  const { manager, storage, clients, owner } = await codexProfiles();
  const archive = vi.fn(async () => {});
  for (const provider of ["work", "other", "codex"]) {
    vi.spyOn(clients[provider]!, "archiveNativeSession").mockImplementation(archive);
    if (provider === "codex") continue;
    await storage.upsert({
      ...owner,
      id: provider,
      provider,
      config: { provider, cwd: owner.cwd },
      persistence: { provider, sessionId: "thread" },
    });
  }
  const now = new Date().toISOString();
  await manager.archiveSnapshot("work", now);
  expect(archive).not.toHaveBeenCalled();
  await manager.archiveSnapshot("other", now);
  expect(archive).toHaveBeenCalledOnce();
  await manager.archiveSnapshot(owner.id, now);
  expect(archive).toHaveBeenCalledTimes(2);
});

test.each(["disabled", "symlink"] as const)(
  "Codex store ownership survives a %s profile",
  async (scenario) => {
    const { manager, providers, storage, owner, cwd, logger } = await codexProfiles();
    const linked = path.join(cwd, "alias");
    if (scenario === "symlink") symlinkSync(cwd, linked, directorySymlinkType);
    const next = providers.prepareMutableProviderConfig(
      {
        codex: { enabled: scenario !== "disabled", env: { CODEX_HOME: cwd } },
        work: {
          label: "Work",
          extends: "codex",
          env: { CODEX_HOME: scenario === "symlink" ? linked : cwd },
        },
        other: { label: "Other", extends: "codex", env: { CODEX_HOME: path.join(cwd, "other") } },
      },
      { replace: true },
    );
    next.commit();
    manager.updateProviderRegistry(next.agentManagerState);
    if (scenario === "disabled") expect(next.agentManagerState.clients.codex).toBeUndefined();
    expect(manager.getSessionStoreProviders("other")).toEqual(["other"]);
    vi.spyOn(manager, "listImportableSessions").mockResolvedValue(
      makeImportableSessionsResult([
        makeImportableSession({
          provider: "work",
          sessionId: "thread",
          cwd,
          lastActivityAt: "2026-04-30T10:00:00Z",
        }),
      ]),
    );
    const result = await listImportableProviderSessions({
      request: makeRequest({ providers: ["work"] }),
      agentManager: manager,
      agentStorage: storage,
      providerSnapshotManager: providers,
    });
    expect(result.filteredAlreadyImportedCount).toBe(1);
    vi.spyOn(manager, "importProviderSession").mockRejectedValue(new Error("unexpected import"));
    await expect(
      importProviderSession({
        request: { requestId: "request", provider: "work", providerHandleId: "thread", cwd },
        agentManager: manager,
        agentStorage: storage,
        logger,
        workspaceProvisioning: createImportWorkspace("ws"),
      }),
    ).rejects.toThrow("Provider session is already imported");
    const archive = vi
      .spyOn(next.agentManagerState.clients.work!, "archiveNativeSession")
      .mockResolvedValue(undefined);
    await storage.upsert({
      ...owner,
      id: "duplicate",
      provider: "work",
      config: { provider: "work", cwd },
      persistence: { provider: "work", sessionId: "thread" },
    });
    await manager.archiveSnapshot("duplicate", new Date().toISOString());
    expect(archive).not.toHaveBeenCalled();
  },
);

async function createRealWorkspaceImportEnv(
  sessions: Record<string, { title?: string; firstUserMessage?: string }>,
  getArchivingAt?: (workspaceId: string) => string | null,
  reloadSessionCloseMs?: number,
) {
  const root = mkdtempSync(path.join(tmpdir(), "paseo-import-workspace-title-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "shared-project");
  mkdirSync(cwd, { recursive: true });
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const workspaceRegistry = createTestWorkspaceRegistry({ paseoHome: root, logger });
  const projectRegistry = new FileBackedProjectRegistry(
    path.join(root, "projects", "projects.json"),
    logger,
  );
  await workspaceRegistry.initialize();
  await projectRegistry.initialize();
  const workspaceProvisioning = createWorkspaceProvisioningService({
    getArchivingAt,
    unarchiveWorkspaceAgents: async () => {},
    workspaceRegistry,
    projectRegistry,
    workspaceGitService: createNoopWorkspaceGitService(),
    isDirectory: async () => true,
    logger,
  });

  const closeSession = vi.fn(async () => {});
  const idFactory = vi.fn(() => randomUUID());
  const client: AgentClient = {
    provider: "codex",
    capabilities: TEST_CAPABILITIES,
    isAvailable: async () => true,
    createSession: async () => {
      throw new Error("not used");
    },
    resumeSession: async (handle, overrides) => ({
      provider: "codex",
      capabilities: TEST_CAPABILITIES,
      run: async () => ({ finalText: "" }),
      stream: async function* () {},
      streamHistory: async function* () {},
      subscribe: () => () => {},
      interrupt: async () => {},
      close: closeSession,
      getRuntimeInfo: async () => ({
        provider: "codex",
        sessionId: handle.sessionId,
        model: "gpt-5.4",
        modeId: null,
      }),
      getAvailableModes: async () => [],
      getCurrentMode: async () => null,
      setMode: async () => {},
      getPendingPermissions: () => [],
      respondToPermission: async () => {},
      describePersistence: () => ({
        provider: "codex",
        sessionId: handle.sessionId,
        nativeHandle: handle.sessionId,
        metadata: { provider: "codex", cwd: overrides?.cwd ?? cwd },
      }),
    }),
    importSession: async (input, context) => {
      const spec = sessions[input.providerHandleId] ?? {};
      const session = await client.resumeSession(
        { provider: "codex", sessionId: input.providerHandleId },
        context.config,
      );
      const timeline = spec.firstUserMessage
        ? [
            {
              item: {
                type: "user_message" as const,
                text: spec.firstUserMessage,
                messageId: "prompt-0",
              },
              timestamp: "2026-12-16T00:00:00.000Z",
            },
          ]
        : [];
      return {
        session,
        config: {
          ...context.storedConfig,
          ...(spec.title ? { title: spec.title } : {}),
        },
        persistence: {
          provider: "codex",
          sessionId: input.providerHandleId,
          nativeHandle: input.providerHandleId,
        },
        timeline,
      };
    },
  };

  const timeline = createStoredAgentTimeline(openTestTimelineDatabase());
  const manager = new AgentManager({
    timeline,
    resolvePaseoToolPolicy: () => ({ enabled: true }),
    idFactory,
    clients: { codex: client },
    registry: storage,
    logger,
    rescueTimeouts: { reloadSessionCloseMs },
  });
  onTestFinished(async () => {
    for (const agent of manager.listAgents()) {
      await manager.closeAgent(agent.id).catch(() => undefined);
    }
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
  });

  return {
    root,
    cwd,
    logger,
    manager,
    client,
    timeline,
    closeSession,
    idFactory,
    storage,
    projectRegistry,
    workspaceRegistry,
    workspaceProvisioning,
  };
}

test("failed timeline lookup keeps the workspace of an already registered import", async () => {
  const env = await createRealWorkspaceImportEnv({ thread: { title: "Registered" } });
  vi.spyOn(env.manager, "describeTimeline").mockRejectedValueOnce(
    new Error("timeline unavailable"),
  );
  await expect(
    importProviderSession({
      request: {
        requestId: "timeline-failure",
        provider: "codex",
        providerHandleId: "thread",
        cwd: env.cwd,
        newWorkspace: true,
      },
      workspaceProvisioning: env.workspaceProvisioning,
      agentManager: env.manager,
      agentStorage: env.storage,
      logger: env.logger,
    }),
  ).rejects.toThrow("timeline unavailable");
  const [agent] = env.manager.listAgents();
  expect(await env.storage.get(agent.id)).toMatchObject({ workspaceId: agent.workspaceId });
  expect(await env.workspaceRegistry.listActive()).toMatchObject([
    { workspaceId: agent.workspaceId },
  ]);
});

test.each(["read", "write"])(
  "keeps the imported workspace when the title %s fails",
  async (failure) => {
    const env = await createRealWorkspaceImportEnv({ thread: { title: "Release audit" } });
    const error = new Error("Title storage unavailable");
    // Only fail the importer's title lookup, not the manager's own storage reads.
    const storage: AgentStorage = Object.create(env.storage);
    const fault =
      failure === "read"
        ? vi.spyOn(storage, "get").mockRejectedValueOnce(error)
        : vi.spyOn(env.workspaceRegistry, "update").mockRejectedValueOnce(error);
    const run = () =>
      importProviderSession({
        request: {
          requestId: "title-failure",
          provider: "codex",
          providerHandleId: "thread",
          cwd: env.cwd,
          newWorkspace: true,
        },
        workspaceProvisioning: env.workspaceProvisioning,
        agentManager: env.manager,
        agentStorage: storage,
        logger: env.logger,
      });
    const result = await run();
    expect(fault).toHaveBeenCalled();
    fault.mockRestore();
    await env.storage.flush();
    const reopened = new AgentStorage(path.join(env.root, "agents"), env.logger);
    await reopened.initialize();
    const [agent] = await reopened.listByProviderSession("codex", "thread");
    expect(agent.workspaceId).toBe(result.createdWorkspace?.workspaceId);
    expect(await env.workspaceRegistry.get(agent.workspaceId!)).toMatchObject({ title: null });
    await expect(run()).rejects.toThrow("already imported");
  },
);

test("importProviderSession seeds titles for auto-created workspaces from the same directory", async () => {
  const env = await createRealWorkspaceImportEnv({
    "thread-a": { title: "Compare two projects", firstUserMessage: "Compare A and B" },
    "thread-b": { firstUserMessage: "Upgrade multi-agent workflow" },
  });

  const first = await importProviderSession({
    request: {
      requestId: "import-a",
      provider: "codex",
      providerHandleId: "thread-a",
      cwd: env.cwd,
      newWorkspace: true,
    },
    workspaceProvisioning: env.workspaceProvisioning,
    agentManager: env.manager,
    agentStorage: env.storage,
    logger: env.logger,
  });
  const second = await importProviderSession({
    request: {
      requestId: "import-b",
      provider: "codex",
      providerHandleId: "thread-b",
      cwd: env.cwd,
      newWorkspace: true,
    },
    workspaceProvisioning: env.workspaceProvisioning,
    agentManager: env.manager,
    agentStorage: env.storage,
    logger: env.logger,
  });

  expect(first.createdWorkspace?.title).toBe("Compare two projects");
  expect(second.createdWorkspace?.title).toBe("Upgrade multi-agent workflow");
  expect(resolveWorkspaceDisplayName(first.createdWorkspace!)).toBe("Compare two projects");
  expect(resolveWorkspaceDisplayName(second.createdWorkspace!)).toBe(
    "Upgrade multi-agent workflow",
  );

  const persistedFirst = await env.workspaceRegistry.get(first.createdWorkspace!.workspaceId);
  const persistedSecond = await env.workspaceRegistry.get(second.createdWorkspace!.workspaceId);
  expect(persistedFirst?.title).toBe("Compare two projects");
  expect(persistedSecond?.title).toBe("Upgrade multi-agent workflow");
});

test("importProviderSession preserves existing workspace titles when targeting or reusing a workspace", async () => {
  const env = await createRealWorkspaceImportEnv({
    "thread-1": { title: "Initial untargeted import" },
    "thread-2": { title: "Should not overwrite reused workspace" },
    "thread-3": { title: "Should not overwrite untitled existing workspace" },
  });

  const created = await importProviderSession({
    request: {
      requestId: "import-1",
      provider: "codex",
      providerHandleId: "thread-1",
      cwd: env.cwd,
    },
    workspaceProvisioning: env.workspaceProvisioning,
    agentManager: env.manager,
    agentStorage: env.storage,
    logger: env.logger,
  });
  expect(created.createdWorkspace?.title).toBe("Initial untargeted import");

  const workspaceId = created.createdWorkspace!.workspaceId;
  await env.workspaceRegistry.update(workspaceId, (existing) => ({
    ...existing,
    title: "User custom workspace",
    updatedAt: "2026-12-16T01:00:00.000Z",
  }));

  const reused = await importProviderSession({
    request: {
      requestId: "import-2",
      provider: "codex",
      providerHandleId: "thread-2",
      cwd: env.cwd,
      workspaceId,
    },
    workspaceProvisioning: env.workspaceProvisioning,
    agentManager: env.manager,
    agentStorage: env.storage,
    logger: env.logger,
  });
  expect(reused.createdWorkspace).toBeNull();
  expect((await env.workspaceRegistry.get(workspaceId))?.title).toBe("User custom workspace");

  await env.workspaceRegistry.update(workspaceId, (existing) => ({
    ...existing,
    title: null,
    updatedAt: "2026-12-16T01:05:00.000Z",
  }));

  const reusedUntitled = await importProviderSession({
    request: {
      requestId: "import-3",
      provider: "codex",
      providerHandleId: "thread-3",
      cwd: env.cwd,
    },
    workspaceProvisioning: env.workspaceProvisioning,
    agentManager: env.manager,
    agentStorage: env.storage,
    logger: env.logger,
  });
  expect(reusedUntitled.createdWorkspace).toBeNull();
  expect((await env.workspaceRegistry.get(workspaceId))?.title).toBeNull();
});

test("importProviderSession leaves auto-created workspace title null when imported session has no title", async () => {
  const env = await createRealWorkspaceImportEnv({
    "empty-thread": {},
  });

  const imported = await importProviderSession({
    request: {
      requestId: "import-empty",
      provider: "codex",
      providerHandleId: "empty-thread",
      cwd: env.cwd,
      newWorkspace: true,
    },
    workspaceProvisioning: env.workspaceProvisioning,
    agentManager: env.manager,
    agentStorage: env.storage,
    logger: env.logger,
  });

  expect(imported.createdWorkspace?.title).toBeNull();
  expect(resolveWorkspaceDisplayName(imported.createdWorkspace!)).toBe("shared-project");
});

test("importProviderSession seeds the new workspace title when re-importing an archived agent", async () => {
  const env = await createRealWorkspaceImportEnv({
    "archived-thread": { title: "Initial title", firstUserMessage: "Turn 1" },
  });

  const initial = await importProviderSession({
    request: {
      requestId: "import-initial",
      provider: "codex",
      providerHandleId: "archived-thread",
      cwd: env.cwd,
      newWorkspace: true,
    },
    workspaceProvisioning: env.workspaceProvisioning,
    agentManager: env.manager,
    agentStorage: env.storage,
    logger: env.logger,
  });
  await env.manager.setTitle(initial.snapshot.id, "Paseo Renamed Title");
  await env.manager.archiveAgent(initial.snapshot.id);

  const reimported = await importProviderSession({
    request: {
      requestId: "reimport-archived",
      provider: "codex",
      providerHandleId: "archived-thread",
      cwd: env.cwd,
      newWorkspace: true,
    },
    workspaceProvisioning: env.workspaceProvisioning,
    agentManager: env.manager,
    agentStorage: env.storage,
    logger: env.logger,
  });

  expect(reimported.createdWorkspace?.title).toBe("Paseo Renamed Title");
  expect((await env.workspaceRegistry.get(reimported.createdWorkspace!.workspaceId))?.title).toBe(
    "Paseo Renamed Title",
  );
});

test.each(["archive", "remove", "archiving", "project-only removal"])(
  "rejects an import and allows a retry after %s during provider import",
  async (action) => {
    const timestamp = "2026-12-16T00:01:00.000Z";
    let workspaceId = "";
    const env = await createRealWorkspaceImportEnv(
      { thread: { title: "Release audit", firstUserMessage: "Review the release" } },
      (id) => (action === "archiving" && id === workspaceId ? timestamp : null),
    );
    const rejectedAgentId = randomUUID();
    env.idFactory.mockReturnValueOnce(rejectedAgentId);
    const original = env.client.importSession!.bind(env.client);
    vi.spyOn(env.client, "importSession").mockImplementationOnce(async (input, context) => {
      const imported = await original(input, context);
      const [workspace] = await env.workspaceRegistry.listActive();
      if (!workspace?.projectId) throw new Error("Expected a project workspace");
      workspaceId = workspace.workspaceId;
      if (action === "archive" || action === "remove") {
        await env.workspaceRegistry.archive(workspaceId, timestamp);
      }
      if (action === "remove" || action === "project-only removal") {
        await env.projectRegistry.remove(workspace.projectId);
      }
      return imported;
    });
    const run = () =>
      importProviderSession({
        request: {
          requestId: randomUUID(),
          provider: "codex",
          providerHandleId: "thread",
          cwd: env.cwd,
          newWorkspace: true,
        },
        workspaceProvisioning: env.workspaceProvisioning,
        agentManager: env.manager,
        agentStorage: env.storage,
        logger: env.logger,
      });

    await expect(run()).rejects.toThrow(/workspace is no longer active/i);
    expect(env.closeSession).toHaveBeenCalledTimes(1);
    expect(await env.manager.hasStoredHistory(rejectedAgentId)).toBe(false);
    expect(env.manager.listAgents()).toHaveLength(0);
    expect(await env.storage.listActive()).toHaveLength(0);

    const previous = await env.workspaceRegistry.get(workspaceId);
    if (action === "archive" || action === "remove") {
      expect(previous).toMatchObject({ workspaceId, archivedAt: timestamp });
    } else if (action === "archiving") {
      expect(previous).toMatchObject({ workspaceId, archivedAt: null });
    }

    const retry = await run();
    expect(await env.storage.listActive()).toMatchObject([
      { id: retry.snapshot.id, workspaceId: retry.createdWorkspace?.workspaceId },
    ]);
  },
);

test.each([false, true])(
  "shutdown during destination check cleans up only new history (existing: %s)",
  async (existing) => {
    const env = await createRealWorkspaceImportEnv({
      thread: { firstUserMessage: "Review the release" },
    });
    const id = randomUUID();
    env.idFactory.mockReturnValueOnce(id);
    if (existing) {
      await env.timeline.importHistory({ agentId: id }, [
        { item: { type: "user_message", text: "Earlier conversation" } },
      ]);
    }
    await expect(
      env.manager.importProviderSession({
        provider: "codex",
        providerHandleId: "thread",
        cwd: env.cwd,
        workspaceId: randomUUID(),
        assertWorkspaceActive: async () => {
          expect(await env.manager.hasStoredHistory(id)).toBe(true);
          expect(env.manager.getPaseoToolPolicy(id)).toBeDefined();
          env.manager.prepareForShutdown();
        },
      }),
    ).rejects.toThrow(/shutting down/i);
    expect(env.closeSession).toHaveBeenCalledTimes(1);
    expect(env.manager.getPaseoToolPolicy(id)).toBeUndefined();
    expect(await env.manager.hasStoredHistory(id)).toBe(existing);
    if (existing)
      expect(await readAllAgentTimelineItems(env.manager, id)).toMatchObject([
        { text: "Earlier conversation" },
      ]);
    expect(env.manager.listAgents()).toHaveLength(0);
    expect(await env.storage.listActive()).toHaveLength(0);
  },
);

// A legacy import completed after its workspace and project were removed.
async function orphanFixture(reloadSessionCloseMs?: number) {
  const env = await createRealWorkspaceImportEnv(
    { thread: { title: "Synthetic", firstUserMessage: "kept" } },
    undefined,
    reloadSessionCloseMs,
  );
  const {
    manager,
    storage,
    workspaceRegistry,
    projectRegistry,
    cwd,
    logger,
    workspaceProvisioning,
  } = env;
  const recovery = {
    workspaces: workspaceRegistry,
    projects: projectRegistry,
    storage,
    hasHistory: (id: string) => manager.hasRecoverableImportHistory(id),
  };
  const run = () =>
    importProviderSession({
      request: {
        requestId: randomUUID(),
        provider: "codex",
        providerHandleId: "thread",
        cwd,
        newWorkspace: true,
      },
      workspaceProvisioning,
      agentManager: manager,
      agentStorage: storage,
      logger,
      recovery,
    });
  const picker = async () =>
    (
      await listImportableProviderSessions({
        request: makeRequest({ cwd, providers: ["codex"] }),
        agentManager: {
          listAgents: (options) => manager.listAgents(options),
          listImportableSessions: async () =>
            makeImportableSessionsResult(
              ["thread", "control"].map((sessionId) =>
                makeImportableSession({ sessionId, cwd, lastActivityAt: "2026-12-01T00:00:00Z" }),
              ),
            ),
        },
        agentStorage: storage,
        providerSnapshotManager: { getProviderLabel: () => "Codex" },
        recovery,
      })
    ).entries.map((x) => x.providerHandleId);
  const first = await run(),
    id = first.snapshot.id,
    old = first.createdWorkspace!;
  await manager.closeAgent(id);
  await manager.flush();
  await storage.flush();
  await workspaceRegistry.archive(old.workspaceId, new Date().toISOString());
  expect(await picker()).toEqual(["control"]);
  await projectRegistry.remove(old.projectId!);
  const original = (await storage.get(id))!;
  const rows = await readAllAgentTimelineRows(manager, id);
  env.closeSession.mockClear();
  const intact = async () => {
    expect(await storage.get(id)).toEqual(original);
    expect(manager.getAgent(id)).toBeFalsy();
    expect(await readAllAgentTimelineItems(manager, id)).toMatchObject([{ text: "kept" }]);
  };
  const resumeOther = (sessionId = "thread", nativeHandle?: string) =>
    manager.resumeAgentFromPersistence(
      { provider: "codex", sessionId, nativeHandle },
      { cwd },
      undefined,
      { workspaceId: old.workspaceId },
    );
  return { ...env, id, old, original, run, picker, intact, rows, resumeOther };
}

type OrphanFixture = Awaited<ReturnType<typeof orphanFixture>>;
function onResume(e: OrphanFixture, setup: (session: AgentSession) => void | Promise<void>) {
  const resume = e.client.resumeSession.bind(e.client);
  vi.spyOn(e.client, "resumeSession").mockImplementationOnce(async (...args) => {
    const session = await resume(...args);
    await setup(session);
    return session;
  });
}

test("orphan import: recover the original closed agent and history without native archive", async () => {
  const e = await orphanFixture();
  expect(await e.picker()).toEqual(["thread", "control"]);
  const native = vi.fn();
  e.client.archiveNativeSession = native;
  e.client.unarchiveNativeSession = native;
  const r = await e.run();
  expect(r.snapshot.id).toBe(e.id);
  expect(r.createdWorkspace!.workspaceId).not.toBe(e.old.workspaceId);
  expect((await e.storage.get(e.id))!.workspaceId).toBe(r.createdWorkspace!.workspaceId);
  expect(await readAllAgentTimelineItems(e.manager, e.id)).toMatchObject([{ text: "kept" }]);
  expect(await readAllAgentTimelineRows(e.manager, e.id)).toEqual(e.rows);
  expect(native).not.toHaveBeenCalled();
  expect(await e.picker()).toEqual(["control"]);
});
test.each(["current", "previous"])("orphan import: block another %s owner", async (kind) => {
  const e = await orphanFixture();
  await e.storage.upsert({
    ...e.original,
    id: randomUUID(),
    workspaceId: "other",
    ...(kind === "previous"
      ? {
          provider: "claude",
          persistence: { provider: "claude", sessionId: "other" },
          previousSessions: [e.original.persistence!],
        }
      : {}),
  });
  expect(await e.picker()).toEqual(["control"]);
  await expect(e.run()).rejects.toThrow(/already imported/);
  await e.intact();
});
test("orphan import: provider failure leaves the original retryable", async () => {
  const e = await orphanFixture();
  vi.spyOn(e.client, "resumeSession").mockRejectedValueOnce(new Error("busy writer"));
  await expect(e.run()).rejects.toThrow(/busy writer/);
  expect(await e.workspaceRegistry.listActive()).toHaveLength(0);
  await e.intact();
  expect((await e.run()).snapshot.id).toBe(e.id);
});
test("orphan import: failed resume cleanup retains the writer before registration", async () => {
  const e = await orphanFixture();
  const resume = e.client.resumeSession.bind(e.client);
  vi.spyOn(e.client, "resumeSession").mockImplementationOnce(async (...args) => {
    const session = await resume(...args);
    args[3]?.onResumeCleanupFailed?.(session);
    throw new Error("instruction injection failed");
  });
  e.closeSession.mockRejectedValue(new Error("writer still open"));
  await expect(e.run()).rejects.toThrow("instruction injection failed");
  expect(e.closeSession).not.toHaveBeenCalled();
  await expect(e.resumeOther("alias", "thread")).rejects.toThrow(/recovery writer/);
  await expect(e.run()).rejects.toThrow("writer still open");
  expect(e.client.resumeSession).toHaveBeenCalledTimes(1);
  await e.intact();

  e.closeSession.mockResolvedValue(undefined);
  expect((await e.run()).snapshot.id).toBe(e.id);
  expect(e.client.resumeSession).toHaveBeenCalledTimes(2);
});

test("orphan import: archive the target during resume", async () => {
  const e = await orphanFixture();
  onResume(e, async () => {
    const [target] = await e.workspaceRegistry.listActive();
    await e.workspaceRegistry.archive(target.workspaceId, new Date().toISOString());
  });
  await expect(e.run()).rejects.toThrow(/no longer active/);
  expect(e.closeSession).toHaveBeenCalledTimes(1);
  expect(await e.workspaceRegistry.listActive()).toHaveLength(0);
  await e.intact();
  expect((await e.run()).snapshot.id).toBe(e.id);
});
test("orphan import: concurrent imports recover only one owner", async () => {
  const e = await orphanFixture();
  const resume = vi.spyOn(e.client, "resumeSession");
  const results = await Promise.allSettled([e.run(), e.run()]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(results.find((r) => r.status === "rejected")).toMatchObject({
    reason: expect.objectContaining({ message: expect.stringMatching(/already imported/) }),
  });
  expect(resume).toHaveBeenCalledTimes(1);
  expect(await e.storage.listActive()).toMatchObject([{ id: e.id }]);
  expect(await e.workspaceRegistry.listActive()).toHaveLength(1);
});

test("orphan import: reject an unexpected provider thread without touching history", async () => {
  const e = await orphanFixture();
  onResume(e, (session) => {
    session.describePersistence = () => ({ provider: "codex", sessionId: "wrong" });
  });
  await expect(e.run()).rejects.toThrow(/different session/);
  await e.intact();
});
test("orphan import: block ownership acquired during provider resume", async () => {
  const e = await orphanFixture();
  onResume(e, async () => {
    await e.storage.upsert({ ...e.original, id: randomUUID(), workspaceId: "other" });
  });
  await expect(e.run()).rejects.toThrow(/ownership changed/);
  await e.intact();
});

test("orphan import: require a live owner lookup before resuming", async () => {
  const e = await orphanFixture();
  const resume = vi.spyOn(e.client, "resumeSession");
  Object.defineProperty(e.manager, "listAgents", { configurable: true, value: undefined });
  try {
    await expect(e.run()).rejects.toThrow(/already imported/);
    expect(resume).not.toHaveBeenCalled();
    await e.intact();
  } finally {
    Reflect.deleteProperty(e.manager, "listAgents");
  }
});

test("orphan import: an internal live owner blocks listing and recovery", async () => {
  const e = await orphanFixture();
  vi.spyOn(e.manager, "listAgents").mockImplementation((options) =>
    options?.includeInternal
      ? [
          {
            id: "other",
            internal: true,
            provider: "codex",
            persistence: e.original.persistence,
          } as ManagedAgent,
        ]
      : [],
  );
  expect(await e.picker()).toEqual(["control"]);
  await expect(e.run()).rejects.toThrow(/already imported/);
  await e.intact();
});

test.each(["rewind", "switch"])("orphan import: hide a pending %s", async (operation) => {
  const e = await orphanFixture();
  const scope = { agentId: e.id };
  if (operation === "rewind") {
    await e.timeline.beginRewind(scope, "prompt-0");
  } else {
    await e.timeline.beginProviderSwitch(scope, {
      messageId: "switch",
      fromProvider: "codex",
      fromPersistence: { provider: "codex", sessionId: "thread" },
      fromModel: "gpt-5",
      toProvider: "claude",
      toConfig: { model: "claude", modeId: "auto" },
      targetPersistence: null,
      context: { includedItems: 1, truncated: false, charCount: 4, budgetChars: 1000 },
    });
  }
  expect(await e.picker()).toEqual(["control"]);
  await expect(e.run()).rejects.toThrow(/already imported/);
  await e.intact();
});

test("orphan import: a new empty timeline can still import history", async () => {
  const e = await orphanFixture();
  await e.timeline.create({ agentId: e.id });
  resumeWithHistory(e, ["kept", "external"]);
  expect(await e.picker()).toEqual(["thread", "control"]);
  expect((await e.run()).timelineSize).toBe(2);
  await e.manager.reconcileProviderHistory(e.id);
  expect(await readAllAgentTimelineItems(e.manager, e.id)).toHaveLength(2);
});

test("orphan import: missing timeline stays hidden", async () => {
  const e = await orphanFixture();
  await e.timeline.delete({ agentId: e.id });
  expect(await e.picker()).toEqual(["control"]);
  await expect(e.run()).rejects.toThrow(/already imported/);
});
test("orphan import: failed snapshot does not rewrite the failed placement on close", async () => {
  const e = await orphanFixture();
  resumeWithHistory(e, ["kept", "external"]);
  const save = e.storage.applySnapshot.bind(e.storage);
  const write = vi.spyOn(e.storage, "applySnapshot").mockImplementation(async (...args) => {
    await save(...args);
    throw new Error("snapshot fault");
  });
  await expect(e.run()).rejects.toThrow(/snapshot fault/);
  expect(write).toHaveBeenCalledTimes(1);
  expect(e.closeSession).toHaveBeenCalledTimes(1);
  await e.intact();
  expect(await e.workspaceRegistry.listActive()).toHaveLength(0);
});
test("orphan import: owner appears at the last workspace check", async () => {
  const e = await orphanFixture();
  const get = e.workspaceRegistry.get.bind(e.workspaceRegistry);
  let targetReads = 0;
  vi.spyOn(e.workspaceRegistry, "get").mockImplementation(async (id) => {
    const w = await get(id);
    if (w && id !== e.old.workspaceId && e.manager.getAgent(e.id) && ++targetReads === 1) {
      await e.storage.upsert({ ...e.original, id: randomUUID(), workspaceId: "other" });
    }
    return w;
  });
  await expect(e.run()).rejects.toThrow(/ownership changed/);
  expect(targetReads).toBeGreaterThan(0);
  await e.intact();
});

function resumeWithHistory(
  e: OrphanFixture,
  texts: string[],
  fail = false,
  extra: AgentStreamEvent[] = [],
) {
  onResume(e, (session) => {
    session.streamHistory = async function* (): AsyncGenerator<AgentStreamEvent> {
      for (const [index, text] of texts.entries()) {
        yield {
          type: "timeline",
          provider: "codex",
          item: {
            type: "user_message",
            text,
            messageId: text === "missing-id" ? undefined : "prompt-" + index,
          },
        };
      }
      yield* extra;
      if (fail) throw new Error("history interrupted");
    };
  });
}

test("orphan import: recovery appends an external continuation exactly once", async () => {
  const e = await orphanFixture();
  resumeWithHistory(e, ["kept", "external"]);
  expect((await e.run()).timelineSize).toBe(2);
  await e.manager.reconcileProviderHistory(e.id);
  await expect(e.run()).rejects.toThrow(/already imported/);
  expect(await readAllAgentTimelineItems(e.manager, e.id)).toMatchObject([
    { text: "kept" },
    { text: "external" },
  ]);
});

test.each(["full", "partial"])(
  "orphan import: rejects a stale replay after a %s rewind and retries with a fresh prompt",
  async (kind) => {
    const e = await orphanFixture();
    const scope = { agentId: e.id };
    const prefix = kind === "partial" ? ["kept"] : [];
    const stale = {
      type: "timeline",
      provider: "codex",
      item: {
        type: "user_message",
        messageId: "prompt-" + prefix.length,
        text: kind === "partial" ? "removed" : "kept",
      },
    } as const;
    if (kind === "partial") await e.timeline.append(scope, [stale]);
    const intent = await e.timeline.beginRewind(scope, stale.item.messageId);
    await e.timeline.recordRewindCut(scope, intent.id, { kind: "at_target" });
    await e.timeline.completeRewind(scope, intent.id);
    const before = await readAllAgentTimelineRows(e.manager, e.id);
    expect(before).toHaveLength(prefix.length);

    const fresh = { ...stale, item: { ...stale.item, messageId: "fresh" } };
    resumeWithHistory(e, prefix, false, [fresh, stale]);
    await expect(e.run()).rejects.toThrow(/rewound prompt/i);
    expect(await readAllAgentTimelineRows(e.manager, e.id)).toEqual(before);
    expect(await e.storage.get(e.id)).toEqual(e.original);
    expect(e.manager.getAgent(e.id)).toBeFalsy();
    expect(e.closeSession).toHaveBeenCalledTimes(1);
    expect(await e.workspaceRegistry.listActive()).toHaveLength(0);
    expect(await e.picker()).toEqual(["thread", "control"]);

    resumeWithHistory(e, prefix, false, [fresh]);
    const recovered = await e.run();
    expect(recovered.snapshot.id).toBe(e.id);
    expect(recovered.timelineSize).toBe(prefix.length + 1);
    await e.manager.reconcileProviderHistory(e.id);
    expect(await readAllAgentTimelineItems(e.manager, e.id)).toMatchObject([
      ...prefix.map((text) => ({ text })),
      fresh.item,
    ]);
  },
);

function orphanReply(status: "completed" | "unknown") {
  return {
    type: "timeline",
    provider: "codex",
    item: { type: "assistant_message", messageId: "reply", text: "answer" },
    ...(status === "completed" ? { historyReply: { messageId: "reply", status } } : {}),
  } as const;
}

test.each([
  ["completed", ["prompt-0", "reply", "fresh"]],
  ["unknown", ["prompt-0"]],
] as const)("orphan import: verify %s reply before continuation", async (status, ids) => {
  const e = await orphanFixture();
  const fresh = {
    type: "timeline",
    provider: "codex",
    item: { type: "user_message", messageId: "fresh", text: "next" },
  } as const;
  resumeWithHistory(e, ["kept"], false, [orphanReply(status), fresh]);
  expect((await e.run()).timelineSize).toBe(ids.length);
  expect(await readAllAgentTimelineItems(e.manager, e.id)).toMatchObject(
    ids.map((messageId) => ({ messageId })),
  );
});

test.each(["completed", "unknown"] as const)(
  "orphan import: a %s reply cannot restore a rewound continuation",
  async (status) => {
    const e = await orphanFixture();
    const scope = { agentId: e.id };
    const stale = {
      type: "timeline",
      provider: "codex",
      item: { type: "user_message", messageId: "retired", text: "removed" },
    } as const;
    await e.timeline.append(scope, [stale]);
    const intent = await e.timeline.beginRewind(scope, stale.item.messageId);
    await e.timeline.recordRewindCut(scope, intent.id, { kind: "at_target" });
    await e.timeline.completeRewind(scope, intent.id);
    const reply = orphanReply(status);
    resumeWithHistory(e, ["kept"], false, [reply, stale]);
    await expect(e.run()).rejects.toThrow(/rewound prompt/i);
    await e.intact();
    expect(await e.workspaceRegistry.listActive()).toHaveLength(0);
    const fresh = { ...stale, item: { ...stale.item, messageId: "fresh" } };
    resumeWithHistory(e, ["kept"], false, [reply, fresh]);
    // The rewind advanced the head beyond the retained prompt. Never fill across that gap.
    expect((await e.run()).timelineSize).toBe(2);
    expect(await readAllAgentTimelineItems(e.manager, e.id)).toMatchObject([
      { messageId: "prompt-0", text: "kept" },
      fresh.item,
    ]);
  },
);

test("orphan import: recovery keeps a divergent local timeline intact", async () => {
  const e = await orphanFixture();
  resumeWithHistory(e, ["different", "external"]);
  expect((await e.run()).timelineSize).toBe(1);
  expect(await readAllAgentTimelineRows(e.manager, e.id)).toEqual(e.rows);
});

test.each(["stream", "commit"] as const)(
  "orphan import: rolls back a failed history %s and retries",
  async (fault) => {
    const e = await orphanFixture();
    resumeWithHistory(e, ["kept", "external"], fault === "stream");
    if (fault === "commit") {
      vi.spyOn(e.timeline, "reconcileProviderHistory").mockRejectedValueOnce(
        new Error("history interrupted"),
      );
    }
    await expect(e.run()).rejects.toThrow(/history interrupted/);
    expect(e.closeSession).toHaveBeenCalledTimes(1);
    expect(await e.workspaceRegistry.listActive()).toHaveLength(0);
    await e.intact();
    expect(await readAllAgentTimelineRows(e.manager, e.id)).toEqual(e.rows);
    resumeWithHistory(e, ["kept", "external"]);
    expect((await e.run()).timelineSize).toBe(2);
  },
);

test("orphan import: failed cleanup blocks both recovery and ordinary loads until release", async () => {
  const e = await orphanFixture();
  resumeWithHistory(e, ["kept", "external"], true);
  e.closeSession.mockRejectedValue(new Error("writer still open"));
  await expect(e.run()).rejects.toThrow("history interrupted");
  expect(e.closeSession).toHaveBeenCalledTimes(1);
  await Promise.all([
    expect(e.run()).rejects.toThrow("writer still open"),
    expect(e.run()).rejects.toThrow("writer still open"),
  ]);
  await expect(e.manager.loadAgentFromRecord(e.id, "interactive")).rejects.toThrow(
    "writer still open",
  );
  await expect(e.manager.closeAgent(e.id)).rejects.toThrow("writer still open");
  expect(e.closeSession).toHaveBeenCalledTimes(5);
  expect(e.client.resumeSession).toHaveBeenCalledTimes(1);
  await e.intact();
  expect(await e.picker()).toEqual(["thread", "control"]);
  expect(await e.workspaceRegistry.listActive()).toHaveLength(0);
  expect(await readAllAgentTimelineRows(e.manager, e.id)).toEqual(e.rows);

  e.closeSession.mockResolvedValue(undefined);
  await e.manager.closeAgent(e.id);
  expect(e.closeSession).toHaveBeenCalledTimes(6);
  expect((await e.manager.loadAgentFromRecord(e.id, "interactive")).id).toBe(e.id);
  expect(e.closeSession).toHaveBeenCalledTimes(6);
});

test("orphan import: another agent cannot reopen the writer during recovery or failed cleanup", async () => {
  const e = await orphanFixture();
  onResume(e, async (session) => {
    await expect(e.resumeOther()).rejects.toThrow(/recovery writer/);
    const history = session.streamHistory.bind(session);
    session.streamHistory = async function* () {
      yield* history();
      throw new Error("history interrupted");
    };
  });
  e.closeSession.mockRejectedValue(new Error("writer still open"));
  await expect(e.run()).rejects.toThrow("history interrupted");
  await Promise.all([
    expect(e.resumeOther()).rejects.toThrow(/recovery writer/),
    expect(e.resumeOther("alias", "thread")).rejects.toThrow(/recovery writer/),
    expect(
      e.manager.importProviderSession({
        provider: "codex",
        providerHandleId: "thread",
        cwd: e.cwd,
        workspaceId: e.old.workspaceId,
        assertWorkspaceActive: async () => {},
      }),
    ).rejects.toThrow(/recovery writer/),
  ]);
  expect(e.client.resumeSession).toHaveBeenCalledTimes(1);
  expect(e.closeSession).toHaveBeenCalledTimes(1);
  await e.intact();
  e.closeSession.mockResolvedValue(undefined);
  const unrelated = await e.resumeOther("other");
  await e.manager.closeAgent(unrelated.id);
  await e.manager.closeAgent(e.id);
  const restored = await e.resumeOther();
  expect(restored.id).not.toBe(e.id);
  expect(e.client.resumeSession).toHaveBeenCalledTimes(3);
});

test("orphan import: recovery respects an earlier launch under another agent ID", async () => {
  const e = await orphanFixture();
  onResume(e, async () => {
    await expect(e.run()).rejects.toThrow(/already opening/);
  });
  const other = await e.resumeOther();
  expect(e.client.resumeSession).toHaveBeenCalledTimes(1);
  await e.intact();
  await e.manager.closeAgent(other.id);
});

test("orphan import: queued retries cannot resume ahead of the previous writer's exit", async () => {
  const e = await orphanFixture();
  resumeWithHistory(e, ["kept", "external"], true);
  e.closeSession.mockRejectedValueOnce(new Error("writer still open"));
  await expect(e.run()).rejects.toThrow("history interrupted");

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  e.closeSession.mockImplementationOnce(() => gate);
  vi.mocked(e.client.resumeSession).mockRestore();
  resumeWithHistory(e, ["kept", "external"]);
  const retries = Promise.allSettled([e.run(), e.run()]);
  try {
    await vi.waitFor(() => expect(e.closeSession).toHaveBeenCalledTimes(2));
    expect(e.client.resumeSession).not.toHaveBeenCalled();
    await e.intact();
  } finally {
    release();
  }
  const results = await retries;
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(results.find((r) => r.status === "rejected")).toMatchObject({
    reason: expect.objectContaining({ message: expect.stringMatching(/already imported/) }),
  });
  expect(e.client.resumeSession).toHaveBeenCalledTimes(1);
  expect(e.closeSession).toHaveBeenCalledTimes(2);
  expect(await readAllAgentTimelineItems(e.manager, e.id)).toMatchObject([
    { text: "kept" },
    { text: "external" },
  ]);
});

test("orphan import: timed-out cleanup shares the pending close until it settles", async () => {
  const e = await orphanFixture(20);
  resumeWithHistory(e, ["kept"], true);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  e.closeSession.mockImplementationOnce(() => gate);
  try {
    await expect(e.run()).rejects.toThrow("history interrupted");
    await expect(e.manager.loadAgentFromRecord(e.id, "interactive")).rejects.toThrow(
      /Timed out closing previous session/,
    );
    await expect(e.resumeOther()).rejects.toThrow(/recovery writer/);
    expect(e.closeSession).toHaveBeenCalledTimes(1);
    expect(e.client.resumeSession).toHaveBeenCalledTimes(1);
    await e.intact();
  } finally {
    release();
  }
  await gate;
  const restored = await e.resumeOther();
  expect(restored.id).not.toBe(e.id);
  expect(e.closeSession).toHaveBeenCalledTimes(1);
  await e.manager.closeAgent(restored.id);
  expect((await e.manager.loadAgentFromRecord(e.id, "interactive")).id).toBe(e.id);
  expect(e.closeSession).toHaveBeenCalledTimes(2);
});

test("orphan import: archive and restore wait for a timed-out writer before changing state", async () => {
  const e = await orphanFixture(20);
  const native = vi.fn();
  e.client.archiveNativeSession = native;
  e.client.unarchiveNativeSession = native;
  resumeWithHistory(e, ["kept"], true);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  e.closeSession.mockImplementationOnce(() => gate);
  const archivedAt = new Date().toISOString();
  try {
    await expect(e.run()).rejects.toThrow("history interrupted");
    await expect(e.manager.archiveAgent(e.id)).rejects.toThrow(/Timed out closing/);
    await expect(e.manager.archiveSnapshot(e.id, archivedAt)).rejects.toThrow(/Timed out closing/);
    await e.intact();

    // Simulate a stored archive written outside this manager's lifecycle lane.
    await e.storage.upsert({ ...e.original, archivedAt });
    await expect(e.manager.unarchiveSnapshot(e.id)).rejects.toThrow(/Timed out closing/);
    expect((await e.storage.get(e.id))?.archivedAt).toBe(archivedAt);
    expect(native).not.toHaveBeenCalled();
    expect(e.closeSession).toHaveBeenCalledTimes(1);
  } finally {
    release();
  }
  expect(await e.manager.unarchiveSnapshot(e.id)).toBe(true);
  expect(native).toHaveBeenCalledTimes(1);
  expect(e.closeSession).toHaveBeenCalledTimes(1);
});

test("orphan import: public resume cannot opt into internal recovery cleanup", async () => {
  const e = await orphanFixture();
  const validate = vi.fn(async () => {});
  const options = {
    workspaceId: e.old.workspaceId,
    recovery: { validate, startup: { pending: [] } },
  };
  const resume = vi.spyOn(e.client, "resumeSession");
  const agent = await e.manager.resumeAgentFromPersistence(
    { provider: "codex", sessionId: "thread" },
    { cwd: e.cwd },
    e.id,
    options,
  );
  expect(agent.id).toBe(e.id);
  expect(resume.mock.calls[0]?.[3]?.preserveNativeArchive).toBeUndefined();
  expect(validate).not.toHaveBeenCalled();
});

test("orphan import: shutdown retries an unregistered mismatched session", async () => {
  const e = await orphanFixture();
  onResume(e, (session) => {
    session.describePersistence = () => ({ provider: "codex", sessionId: "wrong" });
  });
  e.closeSession.mockRejectedValueOnce(new Error("writer still open"));
  await expect(e.run()).rejects.toThrow(/different session/);
  await e.intact();
  expect(e.closeSession).toHaveBeenCalledTimes(1);
  for (const sessionId of ["thread", "wrong"]) {
    await expect(e.resumeOther(sessionId)).rejects.toThrow(/recovery writer/);
  }
  expect(e.client.resumeSession).toHaveBeenCalledTimes(1);
  e.manager.prepareForShutdown();
  await e.manager.flushForShutdown();
  await e.manager.flushForShutdown();
  expect(e.closeSession).toHaveBeenCalledTimes(2);
  await e.intact();
});

test("orphan import: keeps local history when the continuation lacks a provider id", async () => {
  const e = await orphanFixture();
  resumeWithHistory(e, ["kept", "missing-id"]);
  expect((await e.run()).timelineSize).toBe(1);
  expect(await readAllAgentTimelineRows(e.manager, e.id)).toEqual(e.rows);
});

test.each(["provider_switch_open", "rewind_open"] as const)(
  "orphan import: refuses unfinished %s",
  async (kind) => {
    const e = await orphanFixture();
    vi.spyOn(e.timeline, "reconcileProviderHistory").mockResolvedValueOnce({ kind });
    await expect(e.run()).rejects.toThrow(/unfinished timeline operation/);
    await e.intact();
    expect(await e.workspaceRegistry.listActive()).toHaveLength(0);
  },
);

test("orphan import: reports projected size and restores child history", async () => {
  const e = await orphanFixture();
  resumeWithHistory(e, ["kept", "external"], false, [
    {
      type: "timeline",
      provider: "codex",
      item: { type: "assistant_message", messageId: "reply", text: "one" },
    },
    {
      type: "timeline",
      provider: "codex",
      item: { type: "assistant_message", messageId: "reply", text: "two" },
    },
    {
      type: "provider_subagent",
      provider: "codex",
      event: { type: "upsert", id: "first", status: "completed" },
    },
    {
      type: "provider_subagent",
      provider: "codex",
      event: { type: "upsert", id: "second", status: "completed" },
    },
    {
      type: "provider_subagent",
      provider: "codex",
      event: {
        type: "timeline",
        id: "second",
        item: { type: "assistant_message", text: "child reply" },
      },
    },
  ]);
  const result = await e.run();
  expect((await e.manager.fetchProviderSubagentTimeline(e.id, "second")).rows).toMatchObject([
    { item: { text: "child reply" } },
  ]);
  expect(result.timelineSize).toBe((await readAllAgentTimelineItems(e.manager, e.id)).length);
  expect((await e.manager.listProviderSubagents(e.id)).map((child) => child.id)).toEqual([
    "first",
    "second",
  ]);
});

test("orphan import: subscribe failure precedes any history commit", async () => {
  const e = await orphanFixture();
  const commit = vi.spyOn(e.timeline, "reconcileProviderHistory");
  onResume(e, (session) => {
    session.subscribe = () => {
      throw new Error("subscribe fault");
    };
  });
  await expect(e.run()).rejects.toThrow(/subscribe fault/);
  expect(commit).not.toHaveBeenCalled();
  await e.intact();
});

test.each(["subscribe", "snapshot", "reconcile"])(
  "orphan import: a failed close after %s failure blocks reuse until the writer exits",
  async (failure) => {
    const e = await orphanFixture();
    let stale: Parameters<AgentSession["subscribe"]>[0] | undefined;
    onResume(e, (session) => {
      session.subscribe = (callback) => {
        stale = callback;
        if (failure === "reconcile") return () => {};
        throw new Error("subscribe fault");
      };
    });
    if (failure === "snapshot") {
      const save = e.storage.applySnapshot.bind(e.storage);
      vi.spyOn(e.storage, "applySnapshot").mockImplementationOnce(async (...args) => {
        await save(...args);
        throw new Error("snapshot fault");
      });
    }
    const fault = new Error("close fault");
    if (failure === "reconcile") {
      vi.spyOn(e.timeline, "reconcileProviderHistory").mockRejectedValueOnce(
        new Error("append fault"),
      );
      e.closeSession.mockRejectedValueOnce(new AgentSessionInvalidatedError(fault));
    } else {
      e.closeSession.mockRejectedValueOnce(fault);
    }
    await expect(e.run()).rejects.toThrow("close fault");
    expect(Boolean(stale)).toBe(failure !== "snapshot");
    await e.intact();
    expect(await e.workspaceRegistry.listActive()).toHaveLength(0);
    const load = () =>
      ensureAgentLoaded(e.id, {
        agentManager: e.manager,
        agentStorage: e.storage,
        purpose: "interactive",
        logger: e.logger,
      });
    e.closeSession.mockRejectedValueOnce(new Error("still open"));
    await expect(load()).rejects.toThrow("still open");
    await e.intact();

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    e.closeSession.mockImplementationOnce(() => gate);
    const loads = Promise.all([load(), load()]);
    try {
      await vi.waitFor(() => expect(e.closeSession).toHaveBeenCalledTimes(3));
      await expect(e.resumeOther()).rejects.toThrow(/recovery writer/);
      expect(e.client.resumeSession).toHaveBeenCalledTimes(1);
      await e.intact();
    } finally {
      release();
    }
    for (const loaded of await loads) {
      expect(loaded).toMatchObject({
        id: e.id,
        lifecycle: "idle",
        unsubscribeSession: expect.any(Function),
      });
    }
    expect(e.client.resumeSession).toHaveBeenCalledTimes(2);
    expect(e.closeSession).toHaveBeenCalledTimes(3);
    stale?.({
      type: "timeline",
      provider: "codex",
      item: { type: "assistant_message", text: "stale" },
    });
    await e.manager.closeAgent(e.id);
    expect(await readAllAgentTimelineRows(e.manager, e.id)).toEqual(e.rows);
  },
);

test("orphan import: failed close keeps the writer on its original workspace", async () => {
  const e = await orphanFixture();
  let send!: Parameters<AgentSession["subscribe"]>[0];
  onResume(e, (session) => {
    session.subscribe = (callback) => {
      send = callback;
      return () => {};
    };
  });
  e.closeSession.mockRejectedValueOnce(new Error("close fault"));
  vi.spyOn(e.timeline, "reconcileProviderHistory").mockRejectedValueOnce(new Error("append fault"));
  await expect(e.run()).rejects.toThrow(/close fault/);
  expect(await e.storage.get(e.id)).toEqual(e.original);
  expect(e.manager.getAgent(e.id)?.workspaceId).toBe(e.old.workspaceId);
  expect(await e.picker()).toEqual(["control"]);
  await expect(e.resumeOther()).rejects.toThrow(/recovery writer/);
  expect(e.client.resumeSession).toHaveBeenCalledTimes(1);
  send({
    type: "timeline",
    provider: "codex",
    item: { type: "assistant_message", text: "still live" },
  });
  await vi.waitFor(async () => {
    expect(await readAllAgentTimelineItems(e.manager, e.id)).toMatchObject([
      { text: "kept" },
      { text: "still live" },
    ]);
  });
  await e.manager.closeAgent(e.id);
  expect((await e.resumeOther()).id).not.toBe(e.id);
});

test("orphan import: queued workspace archive cannot archive the original after rollback", async () => {
  const e = await orphanFixture();
  const archive = vi.fn();
  e.client.archiveNativeSession = archive;
  let pending: Promise<Set<string>> | undefined;
  const queued = vi.spyOn(e.manager, "archiveAgent");
  vi.spyOn(e.timeline, "reconcileProviderHistory").mockImplementationOnce(async () => {
    const [target] = await e.workspaceRegistry.listActive();
    pending = archiveWorkspaceContents(
      {
        agentManager: e.manager,
        agentStorage: e.storage,
        killTerminalsForWorkspace: async () => {},
      },
      target.workspaceId,
    );
    await vi.waitFor(() => expect(queued).toHaveBeenCalled(), { timeout: 1000 });
    throw new Error("append fault");
  });
  await expect(e.run()).rejects.toThrow(/append fault/);
  expect((await pending)?.has(e.id)).toBe(false);
  expect(archive).not.toHaveBeenCalled();
  await e.intact();
});

test.each([true, false])(
  "orphan import: buffers synchronous startup events until recovery commits (fail=%s)",
  async (fail) => {
    const e = await orphanFixture();
    onResume(e, (session) => {
      session.subscribe = (callback) => {
        callback({
          type: "timeline",
          provider: "codex",
          item: { type: "assistant_message", messageId: "startup", text: "startup" },
        });
        return () => {};
      };
    });
    if (fail) {
      vi.spyOn(e.timeline, "reconcileProviderHistory").mockRejectedValueOnce(
        new Error("append fault"),
      );
      await expect(e.run()).rejects.toThrow(/append fault/);
      await e.intact();
      expect(await readAllAgentTimelineRows(e.manager, e.id)).toEqual(e.rows);
    } else {
      expect((await e.run()).timelineSize).toBe(2);
      expect(await readAllAgentTimelineItems(e.manager, e.id)).toMatchObject([
        { text: "kept" },
        { text: "startup" },
      ]);
    }
  },
);
