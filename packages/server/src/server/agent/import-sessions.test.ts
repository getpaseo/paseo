import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  AgentManager,
  type ManagedAgent,
  type ManagedImportableProviderSession,
} from "./agent-manager.js";
import { AgentStorage, type AgentTitleChange, type StoredAgentRecord } from "./agent-storage.js";
import { createStoredAgentTimeline } from "./timeline/index.js";
import { openTestTimelineDatabase } from "./timeline/testing.js";
import type { FetchRecentProviderSessionsRequestMessage } from "@getpaseo/protocol/messages";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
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
import { createPersistedWorkspaceRecord } from "../workspace-registry.js";
import type { WorkspaceProvisioningService } from "../session/workspace-provisioning/workspace-provisioning-service.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { ensureAgentLoaded } from "./agent-loading.js";
import type { ImportAttemptToken } from "./import-rollback.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import {
  type ImportSessionAgentManager,
  ImportSessionsRequestError,
  importProviderSession,
  listImportableProviderSessions,
  normalizeImportAgentRequest,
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

test("a failed archived import preserves a concurrent user title and reverts only import labels", async () => {
  const harness = await ProviderImportHarness.create({ sessionId: "thread-rename-during-import" });
  const { id, cwd } = harness.snapshot;
  const archived = {
    ...makeStoredProviderSession({
      id,
      cwd,
      sessionId: "thread-rename-during-import",
      labels: { source: "original", [PARENT_AGENT_ID_LABEL]: "archived-parent" },
    }),
    title: "Old title",
  };
  await harness.seed(archived);

  const providerError = new Error("provider restoration failed");
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  vi.spyOn(harness.manager, "resumeAgentFromPersistence").mockImplementationOnce(async () => {
    harness.activeAgent = harness.snapshot;
    started.resolve();
    await release.promise;
    throw providerError;
  });
  const titleChanges: AgentTitleChange[] = [];
  const unsubscribe = harness.storage.subscribeToTitleChanges((change) =>
    titleChanges.push(change),
  );
  const importing = harness.import({
    providerHandleId: "thread-rename-during-import",
    cwd,
    labels: { source: "imported", importedOnly: "value", overlapping: "imported" },
  });
  void importing.catch(started.reject);
  try {
    await started.promise;
    expect(await harness.storage.get(id)).toMatchObject({
      archivedAt: null,
      workspaceId: "ws-restored",
      labels: { source: "imported", importedOnly: "value", overlapping: "imported" },
    });
    await harness.storage.setTitle(id, "User locked", { source: "user" });
    const concurrent = await harness.storage.update(id, (current) => ({
      ...current,
      updatedAt: "2026-05-01T00:00:00.000Z",
      labels: { ...current.labels, overlapping: "edited", added: "user" },
      metadata: { edited: true },
    }));

    release.resolve();
    await expect(importing).rejects.toBe(providerError);
    expect(harness.activeAgent).toBeNull();
    expect(harness.closedAgentIds).toEqual([id]);
    expect(await harness.storage.get(id)).toMatchObject({
      archivedAt: archived.archivedAt,
      workspaceId: archived.workspaceId,
      updatedAt: concurrent.updatedAt,
      title: "User locked",
      titleSource: "user",
      nameHistory: concurrent.nameHistory,
      metadata: { edited: true },
    });
    expect((await harness.storage.get(id))?.labels).toEqual({
      ...archived.labels,
      overlapping: "edited",
      added: "user",
    });
    expect(titleChanges).toEqual([
      { agentId: id, previousTitle: "Old title", title: "User locked", source: "user" },
    ]);
  } finally {
    release.resolve();
    await importing.catch(() => undefined);
    unsubscribe();
  }
});

test("a failed archived import leaves a superseding rearchive intact", async () => {
  const harness = await ProviderImportHarness.create({ sessionId: "thread-rearchived" });
  const { id, cwd } = harness.snapshot;
  await harness.seed(makeStoredProviderSession({ id, cwd, sessionId: "thread-rearchived" }));
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const providerError = new Error("provider restoration failed");
  vi.spyOn(harness.manager, "resumeAgentFromPersistence").mockImplementationOnce(async () => {
    harness.activeAgent = harness.snapshot;
    started.resolve();
    await release.promise;
    throw providerError;
  });
  const rearchive = vi.spyOn(harness.manager, "archiveSnapshot");
  const importing = harness.import({
    providerHandleId: "thread-rearchived",
    cwd,
    labels: { source: "reimport" },
  });
  void importing.catch(started.reject);
  try {
    await started.promise;
    const superseding = await harness.storage.update(id, (record) => ({
      ...record,
      archivedAt: "2026-05-02T00:00:00.000Z",
      updatedAt: "2026-05-02T00:00:00.000Z",
      workspaceId: "ws-moved",
      labels: { source: "later", concurrent: "retained" },
    }));

    release.resolve();
    await expect(importing).rejects.toBe(providerError);
    expect(harness.closedAgentIds).toEqual([]);
    expect(rearchive).not.toHaveBeenCalled();
    expect(await harness.storage.get(id)).toEqual(superseding);
  } finally {
    release.resolve();
    await importing.catch(() => undefined);
  }
});

test("importProviderSession leaves a competing unarchive alone", async () => {
  const harness = await ProviderImportHarness.create({ sessionId: "thread-concurrent-unarchive" });
  const { id, cwd } = harness.snapshot;
  const archived = makeStoredProviderSession({ id, cwd, sessionId: "thread-concurrent-unarchive" });
  await harness.seed(archived);
  const superseding = { ...archived, workspaceId: "ws-other", archivedAt: null };
  vi.spyOn(harness.manager, "unarchiveSnapshot").mockImplementationOnce(async () => {
    await harness.storage.upsert(superseding);
    return false;
  });

  await expect(
    harness.import({ providerHandleId: "thread-concurrent-unarchive", cwd }),
  ).rejects.toThrow("Provider session is already imported: thread-concurrent-unarchive");
  expect(harness.resumeAttempts).toBe(0);
  expect(harness.closedAgentIds).toEqual([]);
  expect(await harness.storage.get(id)).toEqual(superseding);
});

async function createRealArchivedImport(sessionId: string) {
  const cwd = mkdtempSync(path.join(tmpdir(), "real-archived-import-"));
  importTestDirectories.push(cwd);
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(cwd, "agents"), logger);
  const id = randomUUID();
  const archived = {
    ...makeStoredProviderSession({ id, cwd, sessionId, labels: { source: "original" } }),
    title: "Old title",
  };
  await storage.upsert(archived);
  const client = createTestAgentClient("codex");
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const rollback = vi.spyOn(manager, "rollbackImportedArchive");
  return { archived, client, cwd, id, logger, manager, rollback, sessionId, storage };
}

function importRealArchivedSession(fixture: Awaited<ReturnType<typeof createRealArchivedImport>>) {
  const { cwd, logger, manager, sessionId, storage } = fixture;
  return importProviderSession({
    request: {
      requestId: "real-archived-import",
      provider: "codex",
      providerHandleId: sessionId,
      cwd,
      labels: { source: "imported", importedOnly: "value" },
    },
    workspaceProvisioning: createImportWorkspace("ws-restored"),
    agentManager: manager,
    agentStorage: storage,
    logger,
  });
}

function blockRealImportResume(
  client: Awaited<ReturnType<typeof createRealArchivedImport>>["client"],
) {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const error = new Error("provider resume failed");
  vi.spyOn(client, "resumeSession").mockImplementationOnce(async () => {
    started.resolve();
    await release.promise;
    throw error;
  });
  return { started, release, error };
}

test.each([
  { state: "live", closeAfterResume: false },
  { state: "closed", closeAfterResume: true },
])("failed real import preserves a superseding $state resume", async ({ closeAfterResume }) => {
  const fixture = await createRealArchivedImport("thread-superseding-resume");
  const { archived, client, cwd, id, manager, rollback, storage } = fixture;
  const { started, release, error } = blockRealImportResume(client);
  const importing = importRealArchivedSession(fixture);
  void importing.catch(started.reject);
  let resumed: Promise<ManagedAgent> | undefined;
  let closed: Promise<void> | undefined;
  try {
    await started.promise;
    const importEpoch = manager.getLifecycleEpoch(id);
    expect((await storage.get(id))?.archivedAt).toBeNull();

    // These operations enter the real manager lane while the failing resume owns it.
    resumed = manager.resumeAgentFromPersistence(archived.persistence!, { cwd }, id);
    if (closeAfterResume) closed = manager.closeAgent(id);
    release.resolve();

    const newer = await resumed;
    await closed;
    await expect(importing).rejects.toBe(error);
    expect(rollback).toHaveBeenCalledTimes(1);
    await expect(rollback.mock.results[0]?.value).resolves.toBe(false);
    expect(manager.getLifecycleEpoch(id)).toBeGreaterThan(importEpoch);
    expect(manager.getAgent(id)?.session ?? null).toBe(closeAfterResume ? null : newer.session);
    expect((await storage.get(id))?.archivedAt).toBeNull();
  } finally {
    release.resolve();
    await Promise.allSettled([importing, resumed, closed]);
    await manager.closeAgent(id);
    await manager.flush();
    await storage.flush();
  }
});

test("failed real import rearchives after a queued user rename and preserves its title history", async () => {
  const fixture = await createRealArchivedImport("thread-real-rename");
  const { archived, client, id, manager, rollback, storage } = fixture;
  const { started, release, error } = blockRealImportResume(client);
  const titleChanges: AgentTitleChange[] = [];
  const unsubscribe = storage.subscribeToTitleChanges((change) => titleChanges.push(change));
  const importing = importRealArchivedSession(fixture);
  void importing.catch(started.reject);
  let renamed: Promise<void> | undefined;
  try {
    await started.promise;
    const importEpoch = manager.getLifecycleEpoch(id);
    const rollbackImplementation = AgentManager.prototype.rollbackImportedArchive.bind(manager);
    rollback.mockImplementationOnce((agentId, options) => {
      expect(manager.getLifecycleEpoch(id)).toBe(importEpoch);
      return rollbackImplementation(agentId, options);
    });
    renamed = manager.updateAgentMetadata(id, { title: "User locked", titleSource: "user" });
    release.resolve();
    await renamed;
    await expect(importing).rejects.toBe(error);
    await expect(rollback.mock.results[0]?.value).resolves.toBe(true);
    expect(manager.getAgent(id)).toBeNull();
    expect(await storage.get(id)).toMatchObject({
      archivedAt: archived.archivedAt,
      workspaceId: archived.workspaceId,
      title: "User locked",
      titleSource: "user",
      nameHistory: expect.arrayContaining([
        expect.objectContaining({ name: "User locked", source: "user" }),
      ]),
    });
    expect((await storage.get(id))?.labels).toEqual(archived.labels);
    expect(titleChanges).toEqual([
      { agentId: id, previousTitle: "Old title", title: "User locked", source: "user" },
    ]);
  } finally {
    release.resolve();
    await Promise.allSettled([importing, renamed]);
    unsubscribe();
    await manager.closeAgent(id);
    await manager.flush();
    await storage.flush();
  }
});

test("failed timeline load can roll back the real runtime registered by the import", async () => {
  const fixture = await createRealArchivedImport("thread-owned-runtime");
  const { archived, id, manager, rollback, storage } = fixture;
  const error = new Error("timeline loading failed");
  vi.spyOn(manager, "getTimeline").mockRejectedValueOnce(error);

  try {
    await expect(importRealArchivedSession(fixture)).rejects.toBe(error);
    expect(rollback.mock.calls[0]?.[1].importToken).toEqual(expect.any(Object));
    await expect(rollback.mock.results[0]?.value).resolves.toBe(true);
    expect(manager.getAgent(id)).toBeNull();
    expect(await storage.get(id)).toMatchObject({
      archivedAt: archived.archivedAt,
      workspaceId: archived.workspaceId,
      labels: archived.labels,
    });
  } finally {
    await manager.closeAgent(id);
    await manager.flush();
    await storage.flush();
  }
});

test("an import that borrows a competing loader cannot roll back its runtime", async () => {
  const fixture = await createRealArchivedImport("thread-competing-loader");
  const { client, id, logger, manager, rollback, storage } = fixture;
  const resumeStarted = Promise.withResolvers<void>();
  const releaseResume = Promise.withResolvers<void>();
  const waitingForCompetingLoad = Promise.withResolvers<void>();
  const resume = client.resumeSession.bind(client);
  const resumeSpy = vi.spyOn(client, "resumeSession").mockImplementationOnce(async (...args) => {
    resumeStarted.resolve();
    await releaseResume.promise;
    return resume(...args);
  });
  const unarchive = manager.unarchiveForImport.bind(manager);
  let competing: Promise<ManagedAgent> | undefined;
  vi.spyOn(manager, "unarchiveForImport").mockImplementationOnce(async (...args) => {
    const result = await unarchive(...args);
    competing = ensureAgentLoaded(id, { agentManager: manager, agentStorage: storage, logger });
    void competing.catch(resumeStarted.reject);
    await resumeStarted.promise;
    const wait = manager.waitForAgentClose.bind(manager);
    vi.spyOn(manager, "waitForAgentClose").mockImplementationOnce((agentId) => {
      waitingForCompetingLoad.resolve();
      return wait(agentId);
    });
    return result;
  });
  const error = new Error("timeline loading failed");
  vi.spyOn(manager, "getTimeline").mockRejectedValueOnce(error);
  const importing = importRealArchivedSession(fixture);
  void importing.catch(waitingForCompetingLoad.reject);
  try {
    await waitingForCompetingLoad.promise;
    expect(manager.getAgent(id)).toBeNull();
    releaseResume.resolve();

    const loaded = await competing;
    await expect(importing).rejects.toBe(error);
    expect(resumeSpy).toHaveBeenCalledTimes(1);
    expect(rollback.mock.calls[0]?.[1].importToken).toEqual(expect.any(Object));
    await expect(rollback.mock.results[0]?.value).resolves.toBe(false);
    expect(manager.getAgent(id)?.session).toBe(loaded?.session);
    expect((await storage.get(id))?.archivedAt).toBeNull();
  } finally {
    releaseResume.resolve();
    await Promise.allSettled([competing, importing]);
    await manager.closeAgent(id);
    await manager.flush();
    await storage.flush();
  }
});

test("an accepted provider command prevents failed import rollback before dispatch", async () => {
  const fixture = await createRealArchivedImport("thread-import-command");
  const { id, manager, rollback, storage } = fixture;
  const timelineStarted = Promise.withResolvers<void>();
  const releaseTimeline = Promise.withResolvers<void>();
  const recordingStarted = Promise.withResolvers<void>();
  const releaseRecording = Promise.withResolvers<void>();
  const commandRan = Promise.withResolvers<void>();
  const error = new Error("timeline loading failed");
  vi.spyOn(manager, "getTimeline").mockImplementationOnce(async () => {
    timelineStarted.resolve();
    await releaseTimeline.promise;
    throw error;
  });
  const importing = importRealArchivedSession(fixture);
  void importing.catch(timelineStarted.reject);

  let command: Promise<boolean> | undefined;
  try {
    await timelineStarted.promise;
    const session = manager.getAgent(id)!.session!;
    session.tryHandleOutOfBand = () => ({
      async run() {
        commandRan.resolve();
      },
    });
    const internals = manager as unknown as {
      recordSubmittedPrompt: (...args: unknown[]) => Promise<void>;
      activeOutOfBandCounts: Map<string, number>;
    };
    const record = internals.recordSubmittedPrompt.bind(manager);
    vi.spyOn(internals, "recordSubmittedPrompt").mockImplementationOnce(async (...args) => {
      recordingStarted.resolve();
      await releaseRecording.promise;
      await record(...args);
    });

    const beforeAdmission = manager.getLifecycleEpoch(id);
    const accepted = vi.fn();
    command = manager.tryRunOutOfBand(
      id,
      "/goal pause",
      { clientMessageId: "pause-goal" },
      accepted,
    );
    void command.catch(recordingStarted.reject);
    await recordingStarted.promise;
    expect(accepted).toHaveBeenCalledTimes(1);
    expect(manager.getLifecycleEpoch(id)).toBeGreaterThan(beforeAdmission);
    expect(internals.activeOutOfBandCounts.get(id)).toBe(1);

    releaseTimeline.resolve();
    await expect(importing).rejects.toBe(error);
    await expect(rollback.mock.results[0]?.value).resolves.toBe(false);
    expect(manager.getAgent(id)?.session).toBe(session);
    expect((await storage.get(id))?.archivedAt).toBeNull();

    releaseRecording.resolve();
    await expect(command).resolves.toBe(true);
    await commandRan.promise;
    await vi.waitFor(() => expect(internals.activeOutOfBandCounts.has(id)).toBe(false));
  } finally {
    releaseTimeline.resolve();
    releaseRecording.resolve();
    await Promise.allSettled([importing, command]);
    await manager.closeAgent(id);
    await manager.flush();
    await storage.flush();
  }
});

test("permanent deletion discards the import epoch and reuse cannot revive it", async () => {
  const fixture = await createRealArchivedImport("thread-deleted-import");
  const { archived, cwd, id, manager, storage } = fixture;
  const transition = await manager.unarchiveForImport(id, { workspaceId: "ws-restored" });
  expect(transition.didUnarchive).toBe(true);
  const rollback = {
    archivedRecord: archived,
    targetWorkspaceId: "ws-restored",
    labelPatch: {},
    importEpoch: transition.importEpoch,
    importToken: transition.importToken,
    unarchivedUpdatedAt: transition.unarchivedUpdatedAt,
  };
  try {
    await storage.remove(id);
    await manager.deleteAgentState(id);
    expect(manager.getLifecycleEpoch(id)).toBe(0);
    await expect(manager.rollbackImportedArchive(id, rollback)).resolves.toBe(false);

    // Allow this fixture to reuse the ID despite the storage instance's delete tombstone.
    storage.abandonDelete(id);
    await storage.upsert({ ...archived, archivedAt: null });
    await manager.resumeAgentFromPersistence(archived.persistence!, { cwd }, id);
    await manager.closeAgent(id);
    expect(manager.getLifecycleEpoch(id)).toBeGreaterThan(transition.importEpoch);
    await expect(manager.rollbackImportedArchive(id, rollback)).resolves.toBe(false);
    expect((await storage.get(id))?.archivedAt).toBeNull();
  } finally {
    await manager.closeAgent(id);
    await manager.flush();
    await storage.flush();
  }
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
  expect(await env.manager.getTimeline(agent.id)).toMatchObject([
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
  expect(await env.manager.getTimeline(agent.id)).toMatchObject([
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
  expect(await env.manager.getTimeline(agent.id)).toMatchObject([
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
  expect(await env.manager.getTimeline(agent.id)).toMatchObject([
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
  expect(await env.manager.getTimeline(agent.id)).toMatchObject([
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
  expect(await env.manager.getTimeline(agentId)).toMatchObject([
    { type: "user_message", text: "Pre-existing turn", messageId: "disk-user-1" },
    { type: "assistant_message", text: "Pre-existing reply", messageId: "disk-assistant-1" },
  ]);
});

test("a superseded import token cannot claim a runtime opened after a newer resume and close", async () => {
  const fixture = await createRealArchivedImport("thread-stale-import");
  const { archived, client, cwd, id, manager, rollback, storage } = fixture;
  const unarchived =
    Promise.withResolvers<Awaited<ReturnType<AgentManager["unarchiveForImport"]>>>();
  const releaseLoad = Promise.withResolvers<void>();
  const unarchive = manager.unarchiveForImport.bind(manager);
  vi.spyOn(manager, "unarchiveForImport").mockImplementationOnce(async (...args) => {
    const transition = await unarchive(...args);
    unarchived.resolve(transition);
    await releaseLoad.promise;
    return transition;
  });
  const resume = vi.spyOn(client, "resumeSession");
  const error = new Error("timeline loading failed");
  vi.spyOn(manager, "getTimeline").mockRejectedValueOnce(error);

  const importing = importRealArchivedSession(fixture);
  void importing.catch(unarchived.reject);
  try {
    const transition = await unarchived.promise;
    expect(transition.importToken).toBeDefined();
    expect(Object.isFrozen(transition.importToken)).toBe(true);
    await manager.resumeAgentFromPersistence(archived.persistence!, { cwd }, id);
    await manager.closeAgent(id);
    expect(manager.getAgent(id)).toBeNull();
    expect(manager.getLifecycleEpoch(id)).toBeGreaterThan(transition.importEpoch);

    releaseLoad.resolve();
    await expect(importing).rejects.toBe(error);
    expect(resume).toHaveBeenCalledTimes(2);
    expect(rollback.mock.calls[0]?.[1].importToken).toBe(transition.importToken);
    await expect(rollback.mock.results[0]?.value).resolves.toBe(false);
    const session = manager.getAgent(id)?.session;
    expect(session).toBeDefined();
    const { sessionImportTokens } = manager as unknown as {
      sessionImportTokens: WeakMap<AgentSession, ImportAttemptToken>;
    };
    expect(sessionImportTokens.has(session!)).toBe(false);
    expect((await storage.get(id))?.archivedAt).toBeNull();
  } finally {
    releaseLoad.resolve();
    await importing.catch(() => undefined);
    await manager.closeAgent(id);
    await manager.flush();
    await storage.flush();
  }
});

test("a command rejected at admission preserves failed import rollback ownership", async () => {
  const fixture = await createRealArchivedImport("thread-rejected-import-command");
  const { archived, id, manager, rollback, storage } = fixture;
  const timelineStarted = Promise.withResolvers<void>();
  const releaseTimeline = Promise.withResolvers<void>();
  const error = new Error("timeline loading failed");
  vi.spyOn(manager, "getTimeline").mockImplementationOnce(async () => {
    timelineStarted.resolve();
    await releaseTimeline.promise;
    throw error;
  });

  const importing = importRealArchivedSession(fixture);
  void importing.catch(timelineStarted.reject);
  try {
    await timelineStarted.promise;
    const session = manager.getAgent(id)!.session!;
    const run = vi.fn(async () => {});
    session.tryHandleOutOfBand = () => ({ run });
    const { activeOutOfBandCounts } = manager as unknown as {
      activeOutOfBandCounts: Map<string, number>;
    };
    const epoch = manager.getLifecycleEpoch(id);
    const rejection = new Error("command withdrawn before admission");
    await expect(
      manager.tryRunOutOfBand(id, "/goal pause", undefined, () => {
        throw rejection;
      }),
    ).rejects.toBe(rejection);
    expect(run).not.toHaveBeenCalled();
    expect(activeOutOfBandCounts.has(id)).toBe(false);
    expect(manager.getLifecycleEpoch(id)).toBe(epoch);

    releaseTimeline.resolve();
    await expect(importing).rejects.toBe(error);
    await expect(rollback.mock.results[0]?.value).resolves.toBe(true);
    expect(manager.getAgent(id)).toBeNull();
    expect((await storage.get(id))?.archivedAt).toBe(archived.archivedAt);
  } finally {
    releaseTimeline.resolve();
    await importing.catch(() => undefined);
    await manager.closeAgent(id);
    await manager.flush();
    await storage.flush();
  }
});

test("a command completed while import registration settles still prevents rollback", async () => {
  const fixture = await createRealArchivedImport("thread-registering-import-command");
  const { id, manager, rollback, storage } = fixture;
  const settling = Promise.withResolvers<AgentSession>();
  const releaseSettlement = Promise.withResolvers<void>();
  const commandCompleted = Promise.withResolvers<void>();
  const internals = manager as unknown as {
    settleStoredRewind(agent: ManagedAgent): Promise<ManagedAgent>;
    sessionRegistrationEpochs: WeakMap<AgentSession, number>;
    activeOutOfBandCounts: Map<string, number>;
  };
  const settle = internals.settleStoredRewind.bind(manager);
  vi.spyOn(internals, "settleStoredRewind").mockImplementationOnce(async (agent) => {
    settling.resolve(agent.session!);
    await releaseSettlement.promise;
    return settle(agent);
  });
  const error = new Error("timeline loading failed");
  vi.spyOn(manager, "getTimeline").mockRejectedValueOnce(error);

  const importing = importRealArchivedSession(fixture);
  void importing.catch(settling.reject);
  try {
    const session = await settling.promise;
    const registrationEpoch = manager.getLifecycleEpoch(id);
    expect(internals.sessionRegistrationEpochs.get(session)).toBe(registrationEpoch);
    session.tryHandleOutOfBand = () => ({
      async run() {
        commandCompleted.resolve();
      },
    });
    await expect(manager.tryRunOutOfBand(id, "/goal pause")).resolves.toBe(true);
    await commandCompleted.promise;
    await vi.waitFor(() => expect(internals.activeOutOfBandCounts.has(id)).toBe(false));
    const admissionEpoch = manager.getLifecycleEpoch(id);
    expect(admissionEpoch).toBeGreaterThan(registrationEpoch);

    releaseSettlement.resolve();
    await expect(importing).rejects.toBe(error);
    await expect(rollback.mock.results[0]?.value).resolves.toBe(false);
    expect(internals.sessionRegistrationEpochs.get(session)).toBe(registrationEpoch);
    expect(manager.getLifecycleEpoch(id)).toBe(admissionEpoch);
    expect(manager.getAgent(id)?.session).toBe(session);
    expect((await storage.get(id))?.archivedAt).toBeNull();
  } finally {
    releaseSettlement.resolve();
    await importing.catch(() => undefined);
    await manager.closeAgent(id);
    await manager.flush();
    await storage.flush();
  }
});
