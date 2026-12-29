import { expect, test } from "vitest";
import type {
  FetchAgentHistoryEntry,
  FetchAgentHistoryOptions,
} from "@getpaseo/client/internal/daemon-client";
import { inferFromHistory } from "./host-search";

/** An archived agent as a host that cannot list its archive reports it. */
function archivedAgent(id: string, title: string): FetchAgentHistoryEntry {
  const cwd = "/repos/payments";
  return {
    agent: {
      id,
      provider: "codex",
      status: "closed",
      createdAt: "2026-04-01T10:00:00.000Z",
      updatedAt: "2026-04-01T10:00:00.000Z",
      lastUserMessageAt: null,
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
      title,
      cwd,
      workspaceId: "ws-1",
      model: null,
      archivedAt: "2026-04-01T10:05:00.000Z",
      labels: {},
    },
    project: {
      projectKey: cwd,
      projectName: "payments",
      checkout: {
        cwd,
        isGit: false,
        currentBranch: null,
        remoteUrl: null,
        worktreeRoot: null,
        isPaseoOwnedWorktree: false,
        mainRepoRoot: null,
      },
    },
  };
}

test("an agent history search keeps what the host matched, whatever its title says", async () => {
  const searches: (FetchAgentHistoryOptions | undefined)[] = [];
  const host = {
    serverId: "laptop",
    client: {
      async fetchAgentHistory(options?: FetchAgentHistoryOptions) {
        searches.push(options);
        return {
          requestId: "history",
          entries: [archivedAgent("agent-1", "Audit invoices")],
          pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
        };
      },
    },
  };

  const { signal } = new AbortController();
  const workspaces = await inferFromHistory(host, "stripe", "archive-search", signal);

  expect(searches).toEqual([
    {
      search: "stripe",
      searchGroup: "archive-search",
      signal,
      sort: [{ key: "updated_at", direction: "desc" }],
      page: { limit: 200 },
    },
  ]);
  expect(workspaces).toEqual([
    expect.objectContaining({
      serverId: "laptop",
      workspaceId: "ws-1",
      archivedAt: new Date("2026-04-01T10:05:00.000Z"),
      agents: [{ id: "agent-1", title: "Audit invoices", provider: "codex" }],
    }),
  ]);
});
