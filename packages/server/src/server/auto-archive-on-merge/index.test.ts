import { resolve } from "node:path";
import pino, { type Logger } from "pino";
import { expect, test, vi } from "vitest";

import {
  setupAutoArchiveOnMerge,
  type AutoArchiveOnMergeDependencies,
  type AutoArchiveOnMergeOptions,
  type AutoArchiveOnMergeUnavailableOptions,
} from "./index.js";
import {
  WORKSPACE_GIT_AVAILABLE,
  WORKSPACE_GIT_UNAVAILABLE,
  type WorkspaceGitRuntimeSnapshot,
  type WorkspaceGitService,
} from "../workspace-git-service.js";
import type { ActiveWorkspaceRef } from "../workspace-archive-service.js";

type AutoArchiveObservationService = Pick<
  WorkspaceGitService,
  "availability" | "getSnapshot" | "onSnapshotUpdated"
>;

function createActiveWorkspace(
  workspaceId: string,
  cwd: string,
): ActiveWorkspaceRef {
  return {
    workspaceId,
    cwd,
    kind: "directory",
    worktreeRoot: null,
    isPaseoOwnedWorktree: false,
    mainRepoRoot: null,
  };
}

function createOptions(input: {
  workspaceGitService: AutoArchiveObservationService;
  listActiveWorkspaces: AutoArchiveOnMergeOptions["listActiveWorkspaces"];
  autoArchiveAfterMerge?: boolean;
  logger?: Logger;
}): AutoArchiveOnMergeOptions {
  return {
    logger: input.logger ?? pino({ level: "silent" }),
    paseoHome: "/paseo-home",
    daemonConfigStore: {
      get: () => ({ autoArchiveAfterMerge: input.autoArchiveAfterMerge ?? true }),
    },
    workspaceGitService: {
      ...input.workspaceGitService,
      invalidateWorktrees() {},
    },
    github: {
      invalidate() {},
    },
    agentManager: {
      listAgents: () => [],
      getAgent: () => null,
      archiveAgent: async () => ({ archivedAt: "2026-11-29T00:00:00.000Z" }),
      archiveSnapshot: async () => {
        throw new Error("archiveSnapshot is not expected in this fixture");
      },
    },
    agentStorage: {
      listByWorkspace: async () => [],
    },
    terminalManager: null,
    findWorkspaceIdForCwd: async () => null,
    listActiveWorkspaces: input.listActiveWorkspaces,
    getAutoArchivedChangeRequestUrl: async () => null,
    archiveWorkspaceRecord: async () => {},
    markWorkspaceArchiving() {},
    clearWorkspaceArchiving() {},
    emitWorkspaceUpdatesForWorkspaceIds: async () => {},
    assertWorkspaceAutomationAllowed: async () => {},
    isCheckoutUntrusted: async () => false,
    lifecycle: null,
  };
}

function createSnapshot(
  cwd: string,
  state: "open" | "merged" = "merged",
): WorkspaceGitRuntimeSnapshot {
  return {
    cwd,
    git: {
      isGit: true,
      repoRoot: cwd,
      mainRepoRoot: "/repo",
      currentBranch: "feature",
      remoteUrl: "https://github.com/acme/repo.git",
      isPaseoOwnedWorktree: true,
      isDirty: false,
      baseRef: "main",
      aheadBehind: { ahead: 0, behind: 0 },
      aheadOfOrigin: 0,
      behindOfOrigin: 0,
      hasRemote: true,
      diffStat: { additions: 0, deletions: 0 },
    },
    forge: {
      featuresEnabled: true,
      authState: "authenticated",
      pullRequest: {
        url: "https://github.com/acme/repo/pull/12",
        title: "Feature",
        state,
        baseRefName: "main",
        headRefName: "feature",
        isMerged: state === "merged",
      },
      error: null,
    },
  };
}

test("fans one fresh observation out to every workspace attached to its exact cwd", async () => {
  let onSnapshotUpdated: ((snapshot: WorkspaceGitRuntimeSnapshot) => void) | null = null;
  const eventSnapshot = createSnapshot("/repo/worktree/.");
  const freshSnapshot = createSnapshot("/repo/worktree");
  const getSnapshot = vi.fn(async () => freshSnapshot);
  const options = createOptions({
    workspaceGitService: {
      availability: WORKSPACE_GIT_AVAILABLE,
      onSnapshotUpdated: (listener: (next: WorkspaceGitRuntimeSnapshot) => void) => {
        onSnapshotUpdated = listener;
        return { unsubscribe: vi.fn() };
      },
      getSnapshot,
    },
    listActiveWorkspaces: async () => [
      createActiveWorkspace("workspace-a", "/repo/worktree"),
      createActiveWorkspace("workspace-b", "/repo/worktree/child/.."),
      createActiveWorkspace("workspace-other", "/repo/other"),
    ],
  });
  const calls: Array<{ workspaceId: string; pullRequest: unknown }> = [];
  let resolveFinished: (() => void) | null = null;
  const finished = new Promise<void>((resolvePromise) => {
    resolveFinished = resolvePromise;
  });
  const deps: AutoArchiveOnMergeDependencies = {
    archiveIfSafe: async (input) => {
      calls.push({
        workspaceId: input.workspaceId,
        pullRequest: input.snapshot.forge.pullRequest,
      });
      if (calls.length === 2) resolveFinished?.();
    },
    resolvePath: resolve,
  };

  setupAutoArchiveOnMerge(options, deps);
  if (!onSnapshotUpdated) throw new Error("Snapshot listener was not registered");
  onSnapshotUpdated(createSnapshot("/repo/worktree/.", "open"));
  onSnapshotUpdated(eventSnapshot);
  await finished;

  expect(getSnapshot).toHaveBeenCalledTimes(1);
  expect(getSnapshot).toHaveBeenCalledWith("/repo/worktree/.", {
    force: true,
    afterInFlight: true,
    reason: "auto-archive-on-merge",
  });
  expect(calls).toEqual([
    { workspaceId: "workspace-a", pullRequest: freshSnapshot.forge.pullRequest },
    { workspaceId: "workspace-b", pullRequest: freshSnapshot.forge.pullRequest },
  ]);
});

test("serializes the complete fan-out for duplicate merge events on one cwd", async () => {
  let onSnapshotUpdated: ((snapshot: WorkspaceGitRuntimeSnapshot) => void) | null = null;
  const snapshot = createSnapshot("/repo/worktree/.");
  const options = createOptions({
    workspaceGitService: {
      availability: WORKSPACE_GIT_AVAILABLE,
      onSnapshotUpdated: (listener: (next: WorkspaceGitRuntimeSnapshot) => void) => {
        onSnapshotUpdated = listener;
        return { unsubscribe: vi.fn() };
      },
      getSnapshot: async () => snapshot,
    },
    listActiveWorkspaces: async () => [
      createActiveWorkspace("workspace-a", "/repo/worktree"),
      createActiveWorkspace("workspace-b", "/repo/worktree/child/.."),
    ],
  });
  const archivedWorkspaceIds: string[] = [];
  let releaseFirstArchive: (() => void) | null = null;
  const firstArchivePaused = new Promise<void>((resolvePromise) => {
    releaseFirstArchive = resolvePromise;
  });
  let resolveFinished: (() => void) | null = null;
  const finished = new Promise<void>((resolvePromise) => {
    resolveFinished = resolvePromise;
  });
  const deps: AutoArchiveOnMergeDependencies = {
    archiveIfSafe: async (input) => {
      archivedWorkspaceIds.push(input.workspaceId);
      if (input.workspaceId === "workspace-a") {
        await firstArchivePaused;
      }
      if (archivedWorkspaceIds.length === 2) resolveFinished?.();
    },
    resolvePath: resolve,
  };

  setupAutoArchiveOnMerge(options, deps);
  if (!onSnapshotUpdated) throw new Error("Snapshot listener was not registered");
  onSnapshotUpdated(createSnapshot("/repo/worktree/.", "open"));
  onSnapshotUpdated(snapshot);
  await vi.waitFor(() => expect(archivedWorkspaceIds).toEqual(["workspace-a"]));

  onSnapshotUpdated(createSnapshot("/repo/worktree/child/.."));
  await Promise.resolve();
  expect(archivedWorkspaceIds).toEqual(["workspace-a"]);

  releaseFirstArchive?.();
  await finished;
  expect(archivedWorkspaceIds).toEqual(["workspace-a", "workspace-b"]);
});

test("does not fan out a stale merged event when the fresh observation has no PR", async () => {
  let onSnapshotUpdated: ((snapshot: WorkspaceGitRuntimeSnapshot) => void) | null = null;
  const eventSnapshot = createSnapshot("/repo/worktree");
  const freshSnapshot = createSnapshot("/repo/worktree");
  freshSnapshot.forge.pullRequest = null;
  const archiveIfSafe = vi.fn();
  const getSnapshot = vi.fn(async () => freshSnapshot);
  const listActiveWorkspaces = vi.fn<AutoArchiveOnMergeOptions["listActiveWorkspaces"]>(
    async () => [createActiveWorkspace("workspace-a", "/repo/worktree")],
  );
  const options = createOptions({
    workspaceGitService: {
      availability: WORKSPACE_GIT_AVAILABLE,
      onSnapshotUpdated: (listener: (next: WorkspaceGitRuntimeSnapshot) => void) => {
        onSnapshotUpdated = listener;
        return { unsubscribe: vi.fn() };
      },
      getSnapshot,
    },
    listActiveWorkspaces,
  });

  setupAutoArchiveOnMerge(options, { archiveIfSafe, resolvePath: resolve });
  if (!onSnapshotUpdated) throw new Error("Snapshot listener was not registered");
  onSnapshotUpdated(createSnapshot("/repo/worktree", "open"));
  onSnapshotUpdated(eventSnapshot);
  await vi.waitFor(() => expect(getSnapshot).toHaveBeenCalledTimes(1));
  await Promise.resolve();
  expect(archiveIfSafe).not.toHaveBeenCalled();
  expect(options.listActiveWorkspaces).not.toHaveBeenCalled();
});

test("logs and skips when the fresh observation cannot be read", async () => {
  let onSnapshotUpdated: ((snapshot: WorkspaceGitRuntimeSnapshot) => void) | null = null;
  const logger = pino({ level: "silent" });
  const childLogger = logger.child({ module: "auto-archive-on-merge-test" });
  const warn = vi.spyOn(childLogger, "warn").mockImplementation(() => undefined);
  vi.spyOn(logger, "child").mockReturnValue(childLogger);
  const archiveIfSafe = vi.fn();
  const listActiveWorkspaces = vi.fn<AutoArchiveOnMergeOptions["listActiveWorkspaces"]>(
    async () => [],
  );
  const options = createOptions({
    logger,
    workspaceGitService: {
      availability: WORKSPACE_GIT_AVAILABLE,
      onSnapshotUpdated: (listener: (next: WorkspaceGitRuntimeSnapshot) => void) => {
        onSnapshotUpdated = listener;
        return { unsubscribe: vi.fn() };
      },
      getSnapshot: async () => {
        throw new Error("snapshot failed");
      },
    },
    listActiveWorkspaces,
  });

  setupAutoArchiveOnMerge(options, { archiveIfSafe, resolvePath: resolve });
  if (!onSnapshotUpdated) throw new Error("Snapshot listener was not registered");
  onSnapshotUpdated(createSnapshot("/repo/worktree", "open"));
  onSnapshotUpdated(createSnapshot("/repo/worktree"));
  await vi.waitFor(() =>
    expect(warn).toHaveBeenCalledWith(
      { err: expect.any(Error), cwd: "/repo/worktree" },
      "Failed to read snapshot for auto-archive; skipping",
    ),
  );
  expect(archiveIfSafe).not.toHaveBeenCalled();
  expect(options.listActiveWorkspaces).not.toHaveBeenCalled();
});

test("does not read an observation when auto-archive is disabled", async () => {
  let onSnapshotUpdated: ((snapshot: WorkspaceGitRuntimeSnapshot) => void) | null = null;
  const getSnapshot = vi.fn<WorkspaceGitService["getSnapshot"]>(async (cwd) =>
    createSnapshot(cwd),
  );
  const archiveIfSafe = vi.fn();
  const listActiveWorkspaces = vi.fn<AutoArchiveOnMergeOptions["listActiveWorkspaces"]>(
    async () => [],
  );
  const options = createOptions({
    autoArchiveAfterMerge: false,
    workspaceGitService: {
      availability: WORKSPACE_GIT_AVAILABLE,
      onSnapshotUpdated: (listener: (next: WorkspaceGitRuntimeSnapshot) => void) => {
        onSnapshotUpdated = listener;
        return { unsubscribe: vi.fn() };
      },
      getSnapshot,
    },
    listActiveWorkspaces,
  });

  setupAutoArchiveOnMerge(options, { archiveIfSafe, resolvePath: resolve });
  if (!onSnapshotUpdated) throw new Error("Snapshot listener was not registered");
  onSnapshotUpdated(createSnapshot("/repo/worktree"));
  expect(getSnapshot).not.toHaveBeenCalled();
  expect(archiveIfSafe).not.toHaveBeenCalled();
});

test("does not register a snapshot listener when Workspace Git is unavailable", () => {
  const onSnapshotUpdated = vi.fn();
  const options = {
    workspaceGitService: {
      availability: WORKSPACE_GIT_UNAVAILABLE,
      onSnapshotUpdated,
    },
  } satisfies AutoArchiveOnMergeUnavailableOptions;

  const subscription = setupAutoArchiveOnMerge(options);

  expect(onSnapshotUpdated).not.toHaveBeenCalled();
  expect(() => subscription.unsubscribe()).not.toThrow();
});
