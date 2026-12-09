import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  AgentManager,
  ManagedAgent,
  ManagedImportableProviderSession,
} from "./agent-manager.js";
import { AgentStorage, type StoredAgentRecord } from "./agent-storage.js";
import type { FetchRecentProviderSessionsRequestMessage } from "@getpaseo/protocol/messages";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import type { AgentTimelineItem } from "./agent-sdk-types.js";
import { createPersistedWorkspaceRecord } from "../workspace-registry.js";
import type { WorkspaceProvisioningService } from "../session/workspace-provisioning/workspace-provisioning-service.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import {
  type ImportSessionAgentManager,
  ImportSessionsRequestError,
  importProviderSession,
  isMetadataGenerationSession,
  listImportableProviderSessions,
  normalizeImportAgentRequest,
  selectTopImportableSessions,
} from "./import-sessions.js";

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
        value: await operation(workspace),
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
  const agentStorage = {
    listAll: async () => [
      {
        provider: "codex",
        persistence: {
          provider: "codex",
          sessionId: "stored-session",
          nativeHandle: "stored-handle",
        },
      } as StoredAgentRecord,
    ],
  } satisfies Pick<AgentStorage, "listAll">;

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
    agentStorage: {
      listAll: async () => [
        {
          id: "agent-switched",
          provider: "codex",
          persistence: { provider: "codex", sessionId: "codex-after-switch" },
          previousSessions: [{ provider: "claude", sessionId: "claude-before-switch" }],
        } as StoredAgentRecord,
      ],
    },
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
    agentStorage: {
      listAll: async () => [
        {
          provider: "claude",
          persistence: { provider: "claude", sessionId: "already-imported" },
        } as StoredAgentRecord,
      ],
    },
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
    agentStorage: { listAll: async () => [] },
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
    agentStorage: {
      listAll: async () => [
        {
          provider: "claude",
          archivedAt: "2026-04-30T12:01:00.000Z",
          persistence: {
            provider: "claude",
            sessionId: "archived-session",
          },
        } as StoredAgentRecord,
      ],
    },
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
    agentStorage: {
      listAll: async () => [
        {
          id: agentId,
          provider: "claude",
          archivedAt: "2026-04-30T12:01:00.000Z",
          persistence: {
            provider: "claude",
            sessionId: "archived-live-session",
          },
        } as StoredAgentRecord,
      ],
    },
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
    agentStorage: {
      listAll: async () => [
        {
          id: "00000000-0000-4000-8000-000000000634",
          provider: "claude",
          background: true,
          archivedAt: "2026-04-30T12:03:00.000Z",
          persistence: {
            provider: "claude",
            sessionId: "archived-background-session",
          },
        } as StoredAgentRecord,
        {
          id: "00000000-0000-4000-8000-000000000635",
          provider: "claude",
          internal: true,
          archivedAt: "2026-04-30T12:03:00.000Z",
          persistence: {
            provider: "claude",
            sessionId: "archived-internal-session",
          },
        } as StoredAgentRecord,
        {
          id: "00000000-0000-4000-8000-000000000636",
          provider: "claude",
          archivedAt: "2026-04-30T12:03:00.000Z",
          persistence: {
            provider: "claude",
            sessionId: "archived-foreground-session",
          },
        } as StoredAgentRecord,
      ],
    },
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
    agentStorage: {
      listAll: async () => [
        {
          id: agentId,
          provider: "claude",
          background: true,
          archivedAt: "2026-04-30T12:01:00.000Z",
          persistence: {
            provider: "claude",
            sessionId: "archived-live-background-session",
          },
        } as StoredAgentRecord,
      ],
    },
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
    agentStorage: {
      listAll: async () => [],
    } satisfies Pick<AgentStorage, "listAll">,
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
    agentStorage: {
      listAll: async () => [],
    } satisfies Pick<AgentStorage, "listAll">,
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
      agentStorage: {
        listAll: async () => [],
      } satisfies Pick<AgentStorage, "listAll">,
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
    config: { provider: "codex", cwd: input.cwd },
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
  resumeAttempts = 0;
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
      getRegisteredProviderIds: () => ["codex"],
      createAgentFromRecord: async () => {
        throw new Error("Stored provider imports must resume their persisted session");
      },
      resumeAgentFromPersistence: async (
        _handle: unknown,
        _overrides: unknown,
        _agentId?: string,
        _options?: unknown,
      ) => {
        this.resumeAttempts += 1;
        if (this.resumeError) {
          this.activeAgent = this.snapshot;
          throw this.resumeError;
        }
        this.activeAgent = this.snapshot;
        return this.snapshot;
      },
      getTimeline: async () => this.timeline,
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

function baselineSelectTopImportableSessions(
  sessions: readonly ManagedImportableProviderSession[],
  options: {
    limit: number;
    sinceTimestamp?: number | null;
    matchesRequestCwd?: ((candidatePath: string) => boolean) | null;
    importedHandles?: ReadonlySet<string>;
  },
) {
  const sinceTimestamp = options.sinceTimestamp ?? null;
  const matchesRequestCwd = options.matchesRequestCwd ?? null;
  const importedHandles = options.importedHandles ?? new Set<string>();
  let filteredAlreadyImportedCount = 0;
  const candidates: ManagedImportableProviderSession[] = [];
  for (const session of sessions) {
    if (matchesRequestCwd && !matchesRequestCwd(session.cwd)) {
      continue;
    }
    if (sinceTimestamp !== null && session.lastActivityAt.getTime() < sinceTimestamp) {
      continue;
    }
    if (isMetadataGenerationSession(session)) {
      continue;
    }
    if (importedHandles.has(`${session.provider}\0${session.providerHandleId}`)) {
      filteredAlreadyImportedCount += 1;
      continue;
    }
    candidates.push(session);
  }
  let maxItems = candidates.length;
  if (Number.isNaN(options.limit) || options.limit <= 0) {
    maxItems = 0;
  } else if (Number.isFinite(options.limit)) {
    maxItems = Math.trunc(options.limit);
  }
  return {
    sessions: candidates
      .sort((a, b) => b.lastActivityAt.getTime() - a.lastActivityAt.getTime())
      .slice(0, maxItems),
    filteredAlreadyImportedCount,
  };
}

test("selectTopImportableSessions handles limit = 0, negative, NaN, 1, 20, >N, and Infinity", () => {
  const baseMs = Date.parse("2026-04-30T12:00:00.000Z");
  const sessions = Array.from({ length: 30 }, (_, index) =>
    makeImportableSession({
      sessionId: `session-${String(index).padStart(2, "0")}`,
      lastActivityAt: new Date(baseMs + ((index * 17) % 30) * 1000).toISOString(),
    }),
  );
  const importedHandles = new Set(["codex\0session-05", "codex\0session-12"]);

  for (const limit of [0, -1, Number.NaN, 0.5, 1, 2, 20, 30, 50, Number.POSITIVE_INFINITY]) {
    const actual = selectTopImportableSessions(sessions, { limit, importedHandles });
    const expected = baselineSelectTopImportableSessions(sessions, { limit, importedHandles });
    expect(actual.filteredAlreadyImportedCount).toBe(expected.filteredAlreadyImportedCount);
    expect(actual.sessions.map((s) => s.providerHandleId)).toEqual(
      expected.sessions.map((s) => s.providerHandleId),
    );
  }

  expect(selectTopImportableSessions([], { limit: 20 })).toEqual({
    sessions: [],
    filteredAlreadyImportedCount: 0,
  });
  expect(selectTopImportableSessions(sessions, { limit: 0 })).toEqual({
    sessions: [],
    filteredAlreadyImportedCount: 0,
  });
});

test("selectTopImportableSessions preserves stable tie-breaking for equal timestamps across all paths", () => {
  const tied = "2026-04-30T12:00:00.000Z";
  const newer = "2026-04-30T13:00:00.000Z";
  const older = "2026-04-30T11:00:00.000Z";
  const sessions = [
    makeImportableSession({ sessionId: "tie-0", lastActivityAt: tied }),
    makeImportableSession({ sessionId: "old-0", lastActivityAt: older }),
    makeImportableSession({ sessionId: "tie-1", lastActivityAt: tied }),
    makeImportableSession({ sessionId: "new-0", lastActivityAt: newer }),
    makeImportableSession({ sessionId: "tie-2", lastActivityAt: tied }),
    makeImportableSession({ sessionId: "new-1", lastActivityAt: newer }),
    makeImportableSession({ sessionId: "tie-3", lastActivityAt: tied }),
    makeImportableSession({ sessionId: "old-1", lastActivityAt: older }),
  ];

  // limit = 1 fast path
  expect(
    selectTopImportableSessions(sessions, { limit: 1 }).sessions.map((s) => s.providerHandleId),
  ).toEqual(["new-0"]);

  // bounded heap path (1 < limit < N)
  expect(
    selectTopImportableSessions(sessions, { limit: 4 }).sessions.map((s) => s.providerHandleId),
  ).toEqual(["new-0", "new-1", "tie-0", "tie-1"]);

  // fallback full-sort path (limit >= N)
  expect(
    selectTopImportableSessions(sessions, { limit: 20 }).sessions.map((s) => s.providerHandleId),
  ).toEqual(["new-0", "new-1", "tie-0", "tie-1", "tie-2", "tie-3", "old-0", "old-1"]);
});

test("selectTopImportableSessions orders invalid/NaN dates deterministically after valid dates", () => {
  const sessions = [
    makeImportableSession({ sessionId: "invalid-0", lastActivityAt: "not-a-date" }),
    makeImportableSession({ sessionId: "older", lastActivityAt: "2026-04-30T10:00:00.000Z" }),
    makeImportableSession({ sessionId: "invalid-1", lastActivityAt: "invalid-date" }),
    makeImportableSession({ sessionId: "newer", lastActivityAt: "2026-04-30T12:00:00.000Z" }),
    makeImportableSession({ sessionId: "invalid-2", lastActivityAt: "NaN" }),
  ];

  // limit = 1 picks valid newer over leading NaN
  expect(
    selectTopImportableSessions(sessions, { limit: 1 }).sessions.map((s) => s.providerHandleId),
  ).toEqual(["newer"]);

  // bounded heap path: valid dates first, then NaN dates in original order
  expect(
    selectTopImportableSessions(sessions, { limit: 3 }).sessions.map((s) => s.providerHandleId),
  ).toEqual(["newer", "older", "invalid-0"]);

  // fallback path: valid dates first, then NaN dates in original order
  expect(
    selectTopImportableSessions(sessions, { limit: 10 }).sessions.map((s) => s.providerHandleId),
  ).toEqual(["newer", "older", "invalid-0", "invalid-1", "invalid-2"]);

  // all-NaN input preserves original order across limit = 1, heap, and fallback
  const allInvalid = sessions.filter((s) => Number.isNaN(s.lastActivityAt.getTime()));
  expect(
    selectTopImportableSessions(allInvalid, { limit: 1 }).sessions.map((s) => s.providerHandleId),
  ).toEqual(["invalid-0"]);
  expect(
    selectTopImportableSessions(allInvalid, { limit: 2 }).sessions.map((s) => s.providerHandleId),
  ).toEqual(["invalid-0", "invalid-1"]);
  expect(
    selectTopImportableSessions(allInvalid, { limit: 5 }).sessions.map((s) => s.providerHandleId),
  ).toEqual(["invalid-0", "invalid-1", "invalid-2"]);

  // NaN dates pass sinceTimestamp filter (NaN < sinceTimestamp is false)
  const sinceTimestamp = Date.parse("2026-04-30T11:00:00.000Z");
  expect(
    selectTopImportableSessions(sessions, { limit: 10, sinceTimestamp }).sessions.map(
      (s) => s.providerHandleId,
    ),
  ).toEqual(["newer", "invalid-0", "invalid-1", "invalid-2"]);
});

test("selectTopImportableSessions applies cwd, since, metadata, and imported filters identically to baseline", () => {
  const sinceTimestamp = Date.parse("2026-04-30T10:00:00.000Z");
  const sessions = [
    makeImportableSession({
      sessionId: "wrong-cwd-imported",
      cwd: "/tmp/other",
      lastActivityAt: "2026-04-30T12:05:00.000Z",
    }),
    makeImportableSession({
      sessionId: "too-old-imported",
      cwd: "/tmp/project",
      lastActivityAt: "2026-04-30T09:59:59.000Z",
    }),
    makeImportableSession({
      sessionId: "metadata-imported",
      cwd: "/tmp/project",
      lastActivityAt: "2026-04-30T12:04:00.000Z",
      firstPrompt: "  Generate metadata for a coding agent based on the user prompt.\nTitle:",
    }),
    makeImportableSession({
      sessionId: "valid-imported",
      cwd: "/tmp/project",
      lastActivityAt: "2026-04-30T12:03:00.000Z",
    }),
    makeImportableSession({
      sessionId: "winner-2",
      cwd: "/tmp/project",
      lastActivityAt: "2026-04-30T12:01:00.000Z",
    }),
    makeImportableSession({
      sessionId: "winner-1",
      cwd: "/tmp/project",
      lastActivityAt: "2026-04-30T12:02:00.000Z",
    }),
    makeImportableSession({
      sessionId: "winner-3",
      cwd: "/tmp/project",
      lastActivityAt: "2026-04-30T12:00:00.000Z",
    }),
  ];
  const importedHandles = new Set([
    "codex\0wrong-cwd-imported",
    "codex\0too-old-imported",
    "codex\0metadata-imported",
    "codex\0valid-imported",
  ]);
  const matchesRequestCwd = (cwd: string) => cwd === "/tmp/project";

  for (const limit of [0, 1, 2, 5]) {
    const actual = selectTopImportableSessions(sessions, {
      limit,
      sinceTimestamp,
      matchesRequestCwd,
      importedHandles,
    });
    const expected = baselineSelectTopImportableSessions(sessions, {
      limit,
      sinceTimestamp,
      matchesRequestCwd,
      importedHandles,
    });
    expect(actual.filteredAlreadyImportedCount).toBe(1);
    expect(actual.filteredAlreadyImportedCount).toBe(expected.filteredAlreadyImportedCount);
    expect(actual.sessions.map((s) => s.providerHandleId)).toEqual(
      expected.sessions.map((s) => s.providerHandleId),
    );
  }
});

test("selectTopImportableSessions matches baseline across randomized datasets and large-limit fallback", () => {
  let seed = 0x51a7b3c9;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };

  const baseMs = Date.parse("2026-04-30T12:00:00.000Z");
  const providers = ["codex", "claude", "pi"];
  const cwds = ["/tmp/project", "/tmp/other"];
  const sessions: ManagedImportableProviderSession[] = Array.from({ length: 1500 }, (_, i) => {
    const provider = providers[i % providers.length]!;
    const bucket = i % 5 === 0 ? Math.floor(rand() * 25) : Math.floor(rand() * 10000);
    return makeImportableSession({
      provider,
      sessionId: `rand-${i}`,
      cwd: cwds[i % 4 === 0 ? 1 : 0]!,
      lastActivityAt: new Date(baseMs - bucket * 1000).toISOString(),
      firstPrompt:
        i % 19 === 0
          ? "Generate metadata for a coding agent based on the user prompt."
          : `prompt-${i}`,
    });
  });

  const importedHandles = new Set<string>();
  for (let i = 0; i < sessions.length; i += 7) {
    const s = sessions[i]!;
    importedHandles.add(`${s.provider}\0${s.providerHandleId}`);
  }
  const sinceTimestamp = baseMs - 6000 * 1000;
  const matchesRequestCwd = (cwd: string) => cwd === "/tmp/project";

  // Covers limit=0, limit=1, bounded heap (2, 20, 200), large-limit fallback (1100, 1500, 2000, Infinity)
  for (const limit of [0, 1, 2, 20, 200, 1100, 1500, 2000, Number.POSITIVE_INFINITY]) {
    const actual = selectTopImportableSessions(sessions, {
      limit,
      sinceTimestamp,
      matchesRequestCwd,
      importedHandles,
    });
    const expected = baselineSelectTopImportableSessions(sessions, {
      limit,
      sinceTimestamp,
      matchesRequestCwd,
      importedHandles,
    });
    expect(actual.filteredAlreadyImportedCount).toBe(expected.filteredAlreadyImportedCount);
    expect(actual.sessions).toEqual(expected.sessions);
  }
});
