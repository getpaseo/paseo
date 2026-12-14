import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createTestLogger } from "../test-utils/test-logger.js";
import { pruneDeadProjects, type PruneDeadProjectsInput } from "./project-pruning.js";
import {
  createPersistedProjectRecord,
  createPersistedWorkspaceRecord,
  FileBackedProjectRegistry,
  FileBackedWorkspaceRegistry,
} from "./workspace-registry.js";

const logger = createTestLogger();
const TIMESTAMP = "2026-01-01T00:00:00.000Z";

let tmpDir: string;
let projectRegistry: FileBackedProjectRegistry;
let workspaceRegistry: FileBackedWorkspaceRegistry;

beforeEach(async () => {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), "project-pruning-"));
  projectRegistry = new FileBackedProjectRegistry(path.join(tmpDir, "projects.json"), logger);
  workspaceRegistry = new FileBackedWorkspaceRegistry(path.join(tmpDir, "workspaces.json"), logger);
  // A daemon that has never saved a workspace has no file; pruning waits for one.
  writeFileSync(path.join(tmpDir, "workspaces.json"), "[]");
  await projectRegistry.initialize();
  await workspaceRegistry.initialize();
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

async function addProject(projectId: string, rootPath: string, archivedAt: string | null = null) {
  await projectRegistry.upsert(
    createPersistedProjectRecord({
      projectId,
      rootPath,
      kind: "non_git",
      displayName: projectId,
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
      archivedAt,
    }),
  );
}

async function addWorkspace(projectId: string, archivedAt: string | null = null) {
  await workspaceRegistry.upsert(
    createPersistedWorkspaceRecord({
      workspaceId: `workspace-${projectId}`,
      projectId,
      cwd: path.join(tmpDir, "elsewhere"),
      kind: "directory",
      displayName: projectId,
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
      archivedAt,
    }),
  );
}

function prune(overrides: Partial<PruneDeadProjectsInput> = {}) {
  return pruneDeadProjects({
    dryRun: false,
    projectRegistry,
    workspaceRegistry,
    paseoHome: tmpDir,
    logger,
    ...overrides,
  });
}

async function projectIds(): Promise<string[]> {
  return (await projectRegistry.list()).map((project) => project.projectId).sort();
}

function failingStat(failingPath: string, code: string) {
  return async (targetPath: string) => {
    if (targetPath === failingPath) throw Object.assign(new Error(code), { code });
    return stat(targetPath);
  };
}

describe("pruneDeadProjects", () => {
  test("removes only a missing-root project that no workspace refers to", async () => {
    const present = path.join(tmpDir, "present");
    const dead = path.join(tmpDir, "dead");
    mkdirSync(present);
    await addProject("present", present);
    await addProject("dead", dead);
    await addProject("active", path.join(tmpDir, "active"));
    await addWorkspace("active");
    await addProject("archived", path.join(tmpDir, "archived"));
    await addWorkspace("archived", TIMESTAMP);

    const result = await prune();

    expect(result.removed).toEqual([{ projectId: "dead", rootPath: dead }]);
    expect(result.wouldRemove).toEqual([]);
    expect(result.skipped.map(({ projectId, reason }) => [projectId, reason]).sort()).toEqual([
      ["active", "has_workspaces"],
      ["archived", "has_workspaces"],
    ]);
    expect(await projectIds()).toEqual(["active", "archived", "present"]);
    expect(await workspaceRegistry.listAll()).toHaveLength(2);
  });

  test("removes an archived project record with a missing root", async () => {
    await addProject("old", path.join(tmpDir, "old"), TIMESTAMP);

    await prune();

    expect(await projectIds()).toEqual([]);
  });

  test("a dry run reports candidates and removes nothing", async () => {
    const dead = path.join(tmpDir, "dead");
    await addProject("dead", dead);

    const result = await prune({ dryRun: true });

    expect(result.wouldRemove).toEqual([{ projectId: "dead", rootPath: dead }]);
    expect(result.removed).toEqual([]);
    expect(await projectIds()).toEqual(["dead"]);
  });

  test.each(["EACCES", "EIO", "ENOTDIR"])(
    "keeps a project when stat fails with %s",
    async (code) => {
      const root = path.join(tmpDir, "unreadable");
      await addProject("unreadable", root);

      const result = await prune({ statPath: failingStat(root, code) });

      expect(result.skipped).toEqual([
        { projectId: "unreadable", rootPath: root, reason: "inaccessible" },
      ]);
      expect(await projectIds()).toEqual(["unreadable"]);
    },
  );

  test("keeps a project whose root is a file", async () => {
    const file = path.join(tmpDir, "file");
    writeFileSync(file, "");
    await addProject("file", file);

    expect((await prune()).removed).toEqual([]);
    expect(await projectIds()).toEqual(["file"]);
  });

  test("keeps the home directory, relative roots, and mounted volume paths", async () => {
    const home = path.join(tmpDir, "home");
    await addProject("home", home);
    await addProject("tilde", "~");
    await addProject("relative", "some/relative/path");
    const volume =
      process.platform === "win32"
        ? "\\\\paseo-test-offline\\share\\repo"
        : "/Volumes/paseo-test-unmounted/repo";
    await addProject("volume", volume);

    const result = await prune({ homeDirectory: home, statPath: failingStat(volume, "ENOENT") });

    expect(result.removed).toEqual([]);
    expect(result.skipped.map(({ projectId, reason }) => [projectId, reason]).sort()).toEqual([
      ["home", "home_directory"],
      ["relative", "inaccessible"],
      ["tilde", "home_directory"],
      ["volume", "removable_volume"],
    ]);
  });

  test("keeps projects when the filesystem does not answer in time", async () => {
    await addProject("hung", path.join(tmpDir, "hung"));

    const result = await prune({
      statPath: () => new Promise(() => undefined),
      inspectionTimeoutMs: 5,
    });

    expect(result.skipped.map((entry) => entry.reason)).toEqual(["inaccessible"]);
    expect(await projectIds()).toEqual(["hung"]);
  });

  test("keeps a project whose root returns before removal", async () => {
    const root = path.join(tmpDir, "returning");
    await addProject("returning", root);
    let rootReads = 0;

    const result = await prune({
      statPath: async (targetPath) => {
        if (targetPath === root && ++rootReads === 2) mkdirSync(root);
        return stat(targetPath);
      },
    });

    expect(result.skipped).toEqual([{ projectId: "returning", rootPath: root, reason: "changed" }]);
    expect(await projectIds()).toEqual(["returning"]);
  });

  test("keeps a project whose root is behind a dangling symlink", async () => {
    const link = path.join(tmpDir, "drive-link");
    symlinkSync(path.join(tmpDir, "unplugged-drive"), link);
    await addProject("below-link", path.join(link, "repo"));
    await addProject("is-link", link);

    const result = await prune();

    expect(result.skipped.map((entry) => entry.reason)).toEqual(["inaccessible", "inaccessible"]);
    expect(await projectIds()).toEqual(["below-link", "is-link"]);
  });

  test("keeps a project whose parent resolves onto a mounted volume", async () => {
    await addProject("linked", path.join(tmpDir, "linked-repo"));

    const result = await prune({ realPath: async () => "/Volumes/paseo-test/code" });

    expect(result.skipped.map((entry) => entry.reason)).toEqual(["removable_volume"]);
    expect(await projectIds()).toEqual(["linked"]);
  });

  test.each(["missing", "empty", "Finder-only"])(
    "keeps a project whose parent is %s",
    async (kind) => {
      const parent = path.join(tmpDir, "mount-point");
      if (kind !== "missing") mkdirSync(parent);
      if (kind === "Finder-only") writeFileSync(path.join(parent, ".DS_Store"), "");
      await addProject("nested", path.join(parent, "repo"));

      const result = await prune();

      expect(result.skipped.map((entry) => entry.reason)).toEqual(["inaccessible"]);
      expect(await projectIds()).toEqual(["nested"]);
    },
  );

  test("restores a project that gains a workspace while it is removed", async () => {
    await addProject("raced", path.join(tmpDir, "raced"));
    const unsubscribe = projectRegistry.subscribeToMutations(async (mutation) => {
      if (mutation.kind === "remove") await addWorkspace("raced");
    });

    const result = await prune();
    unsubscribe();

    expect(result.removed).toEqual([]);
    expect(result.skipped.map((entry) => entry.reason)).toEqual(["has_workspaces"]);
    expect(await projectIds()).toEqual(["raced"]);
  });

  test("does not hand out a project while it is being removed", async () => {
    const root = path.join(tmpDir, "reopened");
    await addProject("reopened", root);
    let rootReads = 0;
    let allocation: Promise<{ projectId: string }> | undefined;

    await prune({
      statPath: async (targetPath) => {
        if (targetPath === root && ++rootReads === 2) {
          allocation = projectRegistry.getOrCreateActiveByRoot({
            rootPath: root,
            kind: "non_git",
            displayName: "reopened",
            timestamp: TIMESTAMP,
          });
        }
        return stat(targetPath);
      },
    });

    const allocated = await allocation;
    expect(allocated?.projectId).not.toBe("reopened");
    expect(await projectIds()).toEqual([allocated?.projectId]);
  });

  test("removes nothing when the workspace registry file is missing", async () => {
    await addProject("dead", path.join(tmpDir, "dead"));
    const absent = new FileBackedWorkspaceRegistry(path.join(tmpDir, "absent.json"), logger);

    await expect(prune({ workspaceRegistry: absent })).rejects.toThrow("file is missing");
    expect(await projectIds()).toEqual(["dead"]);
  });

  test("removes nothing when the workspace registry failed to load", async () => {
    await addProject("dead", path.join(tmpDir, "dead"));
    const corruptPath = path.join(tmpDir, "corrupt.json");
    writeFileSync(corruptPath, "{ not json");
    const corrupt = new FileBackedWorkspaceRegistry(corruptPath, logger);

    await expect(prune({ workspaceRegistry: corrupt })).rejects.toThrow("failed to load");
    expect(await projectIds()).toEqual(["dead"]);
  });
});
