import { describe, expect, it } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { runArchiveCommandWithDeps } from "./archive.js";

const daemonTarget = { kind: "endpoint" as const, host: "example.test:12345" };

function createFakeClient(
  overrides: Partial<Pick<DaemonClient, "archiveWorkspace" | "close">> = {},
): DaemonClient {
  return {
    archiveWorkspace: async () => ({
      requestId: "req-1",
      workspaceId: "wks_1",
      archivedAt: "2026-12-15T00:00:00.000Z",
      error: null,
      removedDirectory: true,
    }),
    close: async () => {},
    ...overrides,
  } as unknown as DaemonClient;
}

describe("workspace archive command", () => {
  it("throws WORKSPACE_ARCHIVE_BLOCKED with structured warnings when blocked without --force", async () => {
    const warnings = [
      {
        code: "worktree.uncommitted_changes",
        params: { files: 3, additions: 12, deletions: 3 },
        message: "3 files have uncommitted changes that will be deleted.",
      },
      {
        code: "agents.running",
        params: { count: 1 },
        message: "1 agent is still running and will be stopped.",
      },
      {
        message: "Preview is live.",
        plugin: { id: "preview-guard", name: "Preview Guard" },
      },
    ];
    const client = createFakeClient({
      archiveWorkspace: async () => ({
        requestId: "req-blocked",
        workspaceId: "wks_dirty",
        archivedAt: null,
        error: "3 files have uncommitted changes that will be deleted. (+1 more warning)",
        warnings,
      }),
    });

    await expect(
      runArchiveCommandWithDeps(
        "wks_dirty",
        { daemonTarget },
        { connectToDaemon: async () => client },
      ),
    ).rejects.toEqual({
      code: "WORKSPACE_ARCHIVE_BLOCKED",
      message: [
        "Archive blocked:",
        "  - 3 files have uncommitted changes that will be deleted.",
        "  - 1 agent is still running and will be stopped.",
        "  - Preview Guard: Preview is live.",
        "Nothing was changed. Re-run with --force to archive anyway.",
      ].join("\n"),
      details: {
        workspaceId: "wks_dirty",
        warnings,
      },
    });
  });

  it("passes --force through and returns archived result", async () => {
    const calls: Array<{ workspaceId: string; force?: boolean }> = [];
    const client = createFakeClient({
      archiveWorkspace: async (workspaceId, _reqId, options) => {
        calls.push({ workspaceId, force: options?.force });
        return {
          requestId: "req-forced",
          workspaceId,
          archivedAt: "2026-12-15T00:00:00.000Z",
          error: null,
          removedDirectory: true,
        };
      },
    });

    const result = await runArchiveCommandWithDeps(
      "wks_dirty",
      { daemonTarget, force: true },
      { connectToDaemon: async () => client },
    );

    expect(calls).toEqual([{ workspaceId: "wks_dirty", force: true }]);
    expect(result.data).toEqual({
      workspaceId: "wks_dirty",
      status: "archived",
      archivedAt: "2026-12-15T00:00:00.000Z",
      removedDirectory: true,
      directoryLeftBehind: undefined,
    });
  });
});
