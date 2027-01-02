import assert from "node:assert/strict";
import { mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { measureMainThreadWork } from "../../test-utils/main-thread-work.js";
import { createTestLogger, createTestRegistries } from "./reconciliation-registries.js";
import {
  createPersistedProjectRecord,
  createPersistedWorkspaceRecord,
} from "../workspace-registry.js";
import {
  WorkspaceReconciliationService,
  type ProjectRootWatch,
} from "../workspace-reconciliation-service.js";
import { watchDirectory } from "../../utils/watch-directory.js";
import { deriveProjectKey } from "../project-key.js";

const rootPath = process.argv[2];
if (!rootPath) throw new Error("Root directory is required");

const TOTAL_ROOTS = 4825;
const REACHABLE_ROOTS = 998;
const timestamp = "2026-01-01T00:00:00.000Z";
const { projects, workspaces, projectRegistry, workspaceRegistry } = createTestRegistries();
const tailProjectId = `p${REACHABLE_ROOTS - 1}`;
const tailProjectDir = path.join(rootPath, `project-${REACHABLE_ROOTS - 1}`);

for (let i = 0; i < TOTAL_ROOTS; i++) {
  const dir = path.join(rootPath, `project-${i}`);
  if (i < REACHABLE_ROOTS) {
    await mkdir(dir);
  }
  const projectId = `p${i}`;
  projects.set(
    projectId,
    createPersistedProjectRecord({
      projectId,
      rootPath: dir,
      projectKey:
        i < REACHABLE_ROOTS
          ? deriveProjectKey({
              rootPath: dir,
              remoteUrl: null,
              worktreeRoot: null,
              mainRepoRoot: null,
            })
          : null,
      kind: "non_git",
      displayName: `project-${i}`,
      createdAt: timestamp,
      updatedAt: timestamp,
    }),
  );
  if (i < REACHABLE_ROOTS) {
    workspaces.set(
      `w${i}`,
      createPersistedWorkspaceRecord({
        workspaceId: `w${i}`,
        projectId,
        cwd: dir,
        kind: "directory",
        displayName: `workspace-${i}`,
        createdAt: timestamp,
        updatedAt: timestamp,
      }),
    );
  }
}

let activeWatchers = 0;
const watchProjectRoot: ProjectRootWatch = (targetRoot, options, onChange, onError) => {
  const watcher = watchDirectory(targetRoot, options, onChange);
  watcher.on("error", onError);
  activeWatchers++;
  return {
    close: () => {
      activeWatchers--;
      watcher.close();
    },
  };
};

const service = new WorkspaceReconciliationService({
  projectRegistry,
  workspaceRegistry,
  logger: createTestLogger(),
  watchProjectRoot,
  clock: {
    setTimeout: (cb, ms) => setTimeout(() => void cb(), ms),
    clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
    setInterval: () => ({}),
    clearInterval: () => {},
  },
});

await stat(process.argv[1]);
try {
  await service.start();
  // Complete boot reconciliation so steady-state watchers are active before
  // measuring the periodic pass.
  await service.reconcileNow();

  // Reset the tail project's key and add one deleted workspace under it so the
  // measured periodic pass proves end-to-end coverage across the full registry.
  const expectedTailKey = deriveProjectKey({
    rootPath: tailProjectDir,
    remoteUrl: null,
    worktreeRoot: null,
    mainRepoRoot: null,
  });
  const tailProject = projects.get(tailProjectId);
  assert.ok(tailProject, "Tail project record must exist before pass");
  projects.set(tailProjectId, { ...tailProject, projectKey: null });
  workspaces.set(
    "w-missing",
    createPersistedWorkspaceRecord({
      workspaceId: "w-missing",
      projectId: tailProjectId,
      cwd: path.join(tailProjectDir, "deleted-worktree"),
      kind: "directory",
      displayName: "missing-workspace",
      createdAt: timestamp,
      updatedAt: timestamp,
    }),
  );

  assert.ok(global.gc, "Launch the probe with --expose-gc");
  global.gc();
  await nextTurn();

  const measured = await measureMainThreadWork("large-registry periodic reconciliation", () =>
    service.reconcileNow(),
  );
  const updatedTailProject = projects.get(tailProjectId);
  const missingWorkspace = workspaces.get("w-missing");
  assert.ok(updatedTailProject, "Tail project record must still exist after pass");
  assert.ok(missingWorkspace, "Missing workspace record must still exist after pass");
  process.stdout.write(
    JSON.stringify({
      blockingMs: measured.blockingMs,
      filesystemRequests: measured.filesystemRequests,
      yields: measured.yields,
      activeWatchers,
      backfilledTailProjectKey: updatedTailProject.projectKey === expectedTailKey,
      archivedMissingWorkspace: typeof missingWorkspace.archivedAt === "string",
    }),
  );
} finally {
  await service.dispose();
}
