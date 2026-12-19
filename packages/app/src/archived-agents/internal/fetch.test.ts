import { describe, expect, it } from "vitest";
import type {
  FetchAgentHistoryEntry,
  FetchAgentHistoryOptions,
} from "@getpaseo/client/internal/daemon-client";
import { fetchArchivedAgentsPage, type ArchivedAgentsClient } from "./fetch";

function entry(id: string, archivedAt: string, title: string | null): FetchAgentHistoryEntry {
  return {
    agent: {
      id,
      provider: "claude",
      status: "closed",
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: archivedAt,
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
      cwd: "/repo",
      workspaceId: "ws-1",
      model: null,
      archivedAt,
      labels: {},
    },
    project: {
      projectKey: "/repo",
      projectName: "repo",
      checkout: {
        cwd: "/repo",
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

function hostWithPages(
  pages: { entries: FetchAgentHistoryEntry[]; nextCursor: string | null }[],
): ArchivedAgentsClient & { calls: FetchAgentHistoryOptions[] } {
  const calls: FetchAgentHistoryOptions[] = [];
  return {
    calls,
    fetchAgentHistory: async (options) => {
      calls.push(options ?? {});
      const page = pages[calls.length - 1];
      if (!page) throw new Error("No page configured");
      return {
        requestId: "req",
        entries: page.entries,
        pageInfo: {
          nextCursor: page.nextCursor,
          prevCursor: null,
          hasMore: page.nextCursor !== null,
        },
      };
    },
  };
}

describe("fetchArchivedAgentsPage", () => {
  it("asks the host for one workspace's archived agents, latest archive first, and pages on", async () => {
    const host = hostWithPages([
      { entries: [entry("newer", "2026-12-03T10:00:00.000Z", "Fix login")], nextCursor: "c1" },
      { entries: [entry("older", "2026-12-02T10:00:00.000Z", null)], nextCursor: null },
    ]);

    const first = await fetchArchivedAgentsPage({
      client: host,
      serverId: "srv",
      workspaceId: "ws-1",
      inBackgroundWorkspace: false,
      search: "login",
      limit: 1,
      cursor: null,
    });
    const second = await fetchArchivedAgentsPage({
      client: host,
      serverId: "srv",
      workspaceId: "ws-1",
      inBackgroundWorkspace: false,
      search: "login",
      limit: 1,
      cursor: first.nextCursor,
    });

    expect(host.calls).toEqual([
      {
        filter: { workspaceId: "ws-1", archivedOnly: true, excludeSubagents: true },
        search: "login",
        sort: [{ key: "archived_at", direction: "desc" }],
        page: { limit: 1 },
      },
      {
        filter: { workspaceId: "ws-1", archivedOnly: true, excludeSubagents: true },
        search: "login",
        sort: [{ key: "archived_at", direction: "desc" }],
        page: { limit: 1, cursor: "c1" },
      },
    ]);
    expect(first).toEqual({
      agents: [
        {
          kind: "archived-agent",
          serverId: "srv",
          workspaceId: "ws-1",
          id: "newer",
          title: "Fix login",
          provider: "claude",
          archivedAt: new Date("2026-12-03T10:00:00.000Z"),
        },
      ],
      nextCursor: "c1",
    });
    expect(second.agents.map((agent) => agent.id)).toEqual(["older"]);
    expect(second.nextCursor).toBeNull();
  });
});
