import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { resolve } from "node:path";
import pino from "pino";
import { WorkspaceGitServiceImpl } from "../workspace-git-service.js";
import { expect, test } from "vitest";
import { createNoGitWorkspaceRuntimeSnapshot } from "../test-utils/workspace-git-service-stub.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import {
  FileBackedWorkspaceRegistry,
  createPersistedWorkspaceRecord,
} from "../workspace-registry.js";
import { createWorkspaceRuntimeStore, retainSnapshotsForActiveWorkspaces } from "./index.js";

test("retains, replaces, and removes snapshots by resolved workspace directory", () => {
  const store = createWorkspaceRuntimeStore();
  const cwd = "./workspace";
  const snapshot = createNoGitWorkspaceRuntimeSnapshot(cwd);
  expect(store.get(cwd)).toBeNull();
  store.set(snapshot);
  expect(store.get(resolve(cwd))).toBe(snapshot);
  const replacement = createNoGitWorkspaceRuntimeSnapshot(cwd);
  store.set(replacement);
  expect(store.get(cwd)).toBe(replacement);
  store.remove(resolve(cwd));
  expect(store.get(cwd)).toBeNull();
});

test("keeps a directory's snapshot until no active workspace uses the directory", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-runtime-store-")));
  const workspaceRegistry = new FileBackedWorkspaceRegistry(
    path.join(root, "workspaces.json"),
    createTestLogger(),
  );
  const store = createWorkspaceRuntimeStore();
  const shared = path.join(root, "shared");
  const solo = path.join(root, "solo");
  const workspace = (workspaceId: string, cwd: string) =>
    createPersistedWorkspaceRecord({
      workspaceId,
      projectId: "project",
      cwd,
      kind: "directory",
      displayName: workspaceId,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
    });
  try {
    await workspaceRegistry.initialize();
    await workspaceRegistry.upsert(workspace("shared-a", shared));
    await workspaceRegistry.upsert(workspace("shared-b", shared));
    await workspaceRegistry.upsert(workspace("solo", solo));
    const stopRetaining = retainSnapshotsForActiveWorkspaces({ store, workspaceRegistry });
    store.set(createNoGitWorkspaceRuntimeSnapshot(shared));
    store.set(createNoGitWorkspaceRuntimeSnapshot(solo));

    await workspaceRegistry.archive("shared-a", "2026-03-02T00:00:00.000Z");
    expect(store.get(shared)).not.toBeNull();
    await workspaceRegistry.archive("shared-b", "2026-03-02T00:00:00.000Z");
    expect(store.get(shared)).toBeNull();
    await workspaceRegistry.remove("solo");
    expect(store.get(solo)).toBeNull();
    stopRetaining();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("retains refreshed Git changes without a workspace subscription", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-runtime-store-")));
  const repo = path.join(root, "repo");
  let now = Date.now();
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(root, "home"),
    deps: { now: () => new Date(now) },
  });
  const store = createWorkspaceRuntimeStore();
  service.onSnapshotUpdated((snapshot) => store.set(snapshot));
  try {
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
    writeFileSync(path.join(repo, "README.md"), "# Temp\n");
    git("add", "README.md");
    git(
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@localhost",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "init",
    );
    execFileSync("git", ["init", "-q", "--bare", path.join(root, "remote.git")]);
    git("remote", "add", "origin", path.join(root, "remote.git"));
    git("push", "-q", "-u", "origin", "main");

    writeFileSync(path.join(repo, "README.md"), "# Temp\none\ntwo\n");
    await service.refresh(repo);
    expect(service.getMetrics().workspaceListenerCount).toBe(0);
    expect((await service.getGitSnapshot(repo)).git.diffStat).toEqual({
      additions: 2,
      deletions: 0,
    });
    expect(store.get(repo)?.git.diffStat).toEqual({ additions: 2, deletions: 0 });

    now += 3_000;
    writeFileSync(path.join(repo, "README.md"), "# Temp\none\ntwo\nthree\n");
    await service.refresh(repo);
    expect(store.get(repo)?.git.diffStat).toEqual({ additions: 3, deletions: 0 });
  } finally {
    await service.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
