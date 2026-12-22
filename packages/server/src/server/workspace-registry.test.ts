import os from "node:os";
import path from "node:path";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";

import { beforeEach, afterEach, describe, expect, test, vi } from "vitest";
import { ZodError } from "zod";

import { createTestLogger } from "../test-utils/test-logger.js";
import { writeJsonFileAtomic } from "./atomic-file.js";
import { WorkspaceRegistryStorageError } from "./workspace-registry-storage.js";
import {
  createPersistedProjectRecord,
  createPersistedWorkspaceRecord,
  FileBackedProjectRegistry,
  FileBackedWorkspaceRegistry,
  parsePersistedProjectRecord,
  parsePersistedWorkspaceRecord,
  resolveWorkspaceDisplayName,
  resolveWorkspaceName,
  type WorkspaceMutation,
} from "./workspace-registry.js";

describe("resolveWorkspaceName", () => {
  test("prefers the user-set title over the derived display name", () => {
    expect(
      resolveWorkspaceName({ title: "Payments work", derivedDisplayName: "feature/payments" }),
    ).toBe("Payments work");
  });

  test("falls back to the derived display name when there is no title", () => {
    expect(resolveWorkspaceName({ title: null, derivedDisplayName: "feature/payments" })).toBe(
      "feature/payments",
    );
  });

  test("createPersistedWorkspaceRecord defaults background to false and preserves explicit intent", () => {
    const base = {
      workspaceId: "ws-1",
      projectId: "proj-1",
      cwd: "/tmp/repo",
      kind: "local_checkout" as const,
      displayName: "main",
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
    };
    expect(createPersistedWorkspaceRecord(base).background).toBe(false);
    expect(createPersistedWorkspaceRecord({ ...base, background: false }).background).toBe(false);
    expect(createPersistedWorkspaceRecord({ ...base, background: true }).background).toBe(true);
  });

  test("resolveWorkspaceDisplayName applies the same rule over the persisted record", () => {
    const record = createPersistedWorkspaceRecord({
      workspaceId: "ws-1",
      projectId: "proj-1",
      cwd: "/tmp/repo",
      kind: "local_checkout",
      displayName: "main",
      title: "Renamed",
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
    });
    expect(resolveWorkspaceDisplayName(record)).toBe("Renamed");
    expect(resolveWorkspaceDisplayName({ ...record, title: null })).toBe("main");
  });
});

describe("workspace registries", () => {
  let tmpDir: string;
  let projectFilePath: string;
  let projectRegistry: FileBackedProjectRegistry;
  let workspaceRegistry: FileBackedWorkspaceRegistry;
  const logger = createTestLogger();

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "workspace-registry-"));
    projectFilePath = path.join(tmpDir, "projects", "projects.json");
    projectRegistry = new FileBackedProjectRegistry(projectFilePath, logger);
    workspaceRegistry = new FileBackedWorkspaceRegistry(
      path.join(tmpDir, "projects", "workspaces.v2.json"),
      logger,
    );
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("creates, updates, archives, deletes, and lists project records", async () => {
    await projectRegistry.initialize();
    await projectRegistry.upsert(
      createPersistedProjectRecord({
        projectId: "remote:github.com/acme/repo",
        rootPath: "/tmp/repo",
        kind: "git",
        displayName: "acme/repo",
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-01T00:00:00.000Z",
      }),
    );

    await projectRegistry.upsert(
      createPersistedProjectRecord({
        projectId: "remote:github.com/acme/repo",
        rootPath: "/tmp/repo",
        kind: "git",
        displayName: "acme/repo",
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-02T00:00:00.000Z",
      }),
    );
    await projectRegistry.archive("remote:github.com/acme/repo", "2026-03-03T00:00:00.000Z");

    const archived = await projectRegistry.get("remote:github.com/acme/repo");
    expect(archived?.archivedAt).toBe("2026-03-03T00:00:00.000Z");
    expect(await projectRegistry.list()).toHaveLength(1);

    await projectRegistry.remove("remote:github.com/acme/repo");
    expect(await projectRegistry.get("remote:github.com/acme/repo")).toBeNull();
    expect(await projectRegistry.list()).toEqual([]);
  });

  test.each([
    ["is not JSON", "{not json"],
    ["fails validation", JSON.stringify([{ projectId: "proj-1" }])],
  ])(
    "a corrupt projects file that %s fails loudly and is never overwritten",
    async (_name, content) => {
      const filePath = projectFilePath;
      mkdirSync(path.dirname(filePath), { recursive: true });
      writeFileSync(filePath, content);
      // projectRegistry was constructed in beforeEach for this path but has
      // not loaded yet: its first read happens on initialize(), so the bad
      // file written above is what it will see.
      const registry = projectRegistry;

      await expect(registry.initialize()).rejects.toMatchObject({
        name: "WorkspaceRegistryStorageError",
        problem: "unreadable",
      });
      await expect(
        registry.upsert(
          createPersistedProjectRecord({
            projectId: "proj-new",
            rootPath: "/tmp/new",
            kind: "non_git",
            displayName: "new",
            createdAt: "2026-03-01T00:00:00.000Z",
            updatedAt: "2026-03-01T00:00:00.000Z",
          }),
        ),
      ).rejects.toBeInstanceOf(WorkspaceRegistryStorageError);

      expect(readFileSync(filePath, "utf8")).toBe(content);
    },
  );

  test("a missing projects file still loads empty and persists the first mutation", async () => {
    const filePath = projectFilePath;
    expect(existsSync(filePath)).toBe(false);

    await projectRegistry.initialize();
    expect(await projectRegistry.list()).toEqual([]);

    await projectRegistry.upsert(
      createPersistedProjectRecord({
        projectId: "proj-first",
        rootPath: "/tmp/first",
        kind: "non_git",
        displayName: "first",
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-01T00:00:00.000Z",
      }),
    );

    const persisted = JSON.parse(readFileSync(filePath, "utf8")) as Array<Record<string, unknown>>;
    expect(persisted.map((record) => record.projectId)).toEqual(["proj-first"]);
  });

  test("writes once per mutation and skips missing-record mutations", async () => {
    let writes = 0;
    const registry = new FileBackedProjectRegistry(
      path.join(tmpDir, "projects", "write-count.json"),
      logger,
      {
        writeRecords: async (filePath, records) => {
          writes++;
          await writeJsonFileAtomic(filePath, records);
        },
      },
    );
    const project = createPersistedProjectRecord({
      projectId: "counted",
      rootPath: tmpDir,
      kind: "git",
      displayName: "Counted",
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
    });
    await registry.upsert(project);
    expect(writes).toBe(1);
    await registry.update("missing", (current) => current);
    await registry.remove("missing");
    expect(writes).toBe(1);
    await registry.update(project.projectId, (current) => ({ ...current, customName: "Changed" }));
    expect(writes).toBe(2);
  });

  test("preserves a concurrent project update when archiving", async () => {
    let pauseNextWrite = false;
    let releaseWrite!: () => void;
    let writeStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      writeStarted = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const concurrentRegistry = new FileBackedProjectRegistry(
      path.join(tmpDir, "projects", "concurrent-projects.json"),
      logger,
      {
        writeRecords: async (filePath, records) => {
          if (pauseNextWrite) {
            pauseNextWrite = false;
            writeStarted();
            await release;
          }
          await writeJsonFileAtomic(filePath, records);
        },
      },
    );
    const project = createPersistedProjectRecord({
      projectId: "project-concurrent",
      rootPath: "/tmp/project-concurrent",
      kind: "git",
      displayName: "project-concurrent",
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
    });
    await concurrentRegistry.upsert(project);
    pauseNextWrite = true;

    const update = concurrentRegistry.update(project.projectId, (current) => ({
      ...current,
      customName: "Kept name",
      updatedAt: "2026-03-02T00:00:00.000Z",
    }));
    await started;
    const archive = concurrentRegistry.archive(project.projectId, "2026-03-03T00:00:00.000Z");
    releaseWrite();
    await Promise.all([update, archive]);

    expect(await concurrentRegistry.get(project.projectId)).toMatchObject({
      customName: "Kept name",
      archivedAt: "2026-03-03T00:00:00.000Z",
    });
  });

  test("publishes only project mutations that change the persisted lifecycle", async () => {
    await projectRegistry.initialize();
    const mutations: Array<{
      kind: "upsert" | "archive" | "remove";
      projectId: string;
      project: ReturnType<typeof createPersistedProjectRecord> | null;
    }> = [];
    const unsubscribe = projectRegistry.subscribeToMutations((mutation) => {
      mutations.push(mutation);
    });
    const active = createPersistedProjectRecord({
      projectId: "project-one",
      rootPath: "/tmp/project-one",
      kind: "non_git",
      displayName: "project-one",
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
    });
    const archived = {
      ...active,
      updatedAt: "2026-03-02T00:00:00.000Z",
      archivedAt: "2026-03-02T00:00:00.000Z",
    };

    await projectRegistry.upsert(active);
    await projectRegistry.archive(active.projectId, archived.archivedAt);
    await projectRegistry.archive(active.projectId, "2026-03-03T00:00:00.000Z");
    await projectRegistry.archive("project-unknown", "2026-03-03T00:00:00.000Z");
    await projectRegistry.remove(active.projectId);
    await projectRegistry.remove(active.projectId);
    await projectRegistry.remove("project-unknown");

    expect(mutations).toEqual([
      { kind: "upsert", projectId: active.projectId, project: active },
      { kind: "archive", projectId: active.projectId, project: archived },
      { kind: "remove", projectId: active.projectId, project: null },
    ]);
    unsubscribe();
  });

  test("atomically allocates one opaque project for concurrent exact-root adds", async () => {
    await projectRegistry.initialize();
    const rootPath = path.join(tmpDir, "same-root");
    const projects = await Promise.all(
      Array.from({ length: 20 }, () =>
        projectRegistry.getOrCreateActiveByRoot({
          rootPath,
          kind: "non_git",
          displayName: "same-root",
          timestamp: "2026-03-01T00:00:00.000Z",
        }),
      ),
    );

    expect(new Set(projects.map((project) => project.projectId))).toEqual(
      new Set([projects[0]!.projectId]),
    );
    expect(projects[0]!.projectId).toMatch(/^prj_[0-9a-f]{16}$/);
    expect(await projectRegistry.list()).toHaveLength(1);
  });

  test("keeps readable legacy IDs alongside newly allocated opaque IDs", async () => {
    await projectRegistry.initialize();
    await projectRegistry.upsert(
      createPersistedProjectRecord({
        projectId: "remote:github.com/acme/repo",
        rootPath: "/tmp/legacy",
        kind: "git",
        displayName: "repo",
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-01T00:00:00.000Z",
      }),
    );
    const opaque = await projectRegistry.getOrCreateActiveByRoot({
      rootPath: "/tmp/new",
      kind: "non_git",
      displayName: "new",
      timestamp: "2026-03-01T00:00:00.000Z",
    });
    expect((await projectRegistry.get("remote:github.com/acme/repo"))?.rootPath).toBe(
      "/tmp/legacy",
    );
    expect(opaque.projectId).toMatch(/^prj_[0-9a-f]{16}$/);
  });

  test("allocates a fresh opaque ID when only an archived exact root exists", async () => {
    await projectRegistry.initialize();
    const rootPath = path.join(tmpDir, "archived-root");
    const archived = createPersistedProjectRecord({
      projectId: "prj_archived",
      rootPath,
      kind: "non_git",
      displayName: "archived-root",
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      archivedAt: "2026-03-02T00:00:00.000Z",
    });
    await projectRegistry.upsert(archived);

    const created = await projectRegistry.getOrCreateActiveByRoot({
      rootPath,
      kind: "non_git",
      displayName: "archived-root",
      timestamp: "2026-03-03T00:00:00.000Z",
    });

    expect(created).toMatchObject({ rootPath, archivedAt: null });
    expect(created.projectId).not.toBe(archived.projectId);
    expect(await projectRegistry.get(archived.projectId)).toEqual(archived);
  });

  test("refreshes the oldest active legacy duplicate kind without rewriting its identity", async () => {
    await projectRegistry.initialize();
    const rootPath = path.join(tmpDir, "legacy-root");
    const oldest = createPersistedProjectRecord({
      projectId: "remote:oldest",
      rootPath,
      kind: "git",
      displayName: "oldest",
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
    });
    const duplicate = createPersistedProjectRecord({
      projectId: "remote:duplicate",
      rootPath,
      kind: "git",
      displayName: "duplicate",
      createdAt: "2026-03-02T00:00:00.000Z",
      updatedAt: "2026-03-02T00:00:00.000Z",
    });
    await projectRegistry.upsert(oldest);
    await projectRegistry.upsert(duplicate);

    await expect(
      projectRegistry.getOrCreateActiveByRoot({
        rootPath,
        kind: "non_git",
        displayName: "new-name",
        timestamp: "2026-03-03T00:00:00.000Z",
      }),
    ).resolves.toEqual({
      ...oldest,
      kind: "non_git",
      updatedAt: "2026-03-03T00:00:00.000Z",
    });
    expect(await projectRegistry.list()).toEqual([
      { ...oldest, kind: "non_git", updatedAt: "2026-03-03T00:00:00.000Z" },
      duplicate,
    ]);
  });

  test("reuses an active project for Windows lexical-equivalent root spellings", async () => {
    await projectRegistry.initialize();
    const first = await projectRegistry.getOrCreateActiveByRoot({
      rootPath: "C:\\Users\\Paseo\\Repo",
      kind: "git",
      displayName: "Repo",
      timestamp: "2026-03-01T00:00:00.000Z",
    });
    const second = await projectRegistry.getOrCreateActiveByRoot({
      rootPath: "c:/users/paseo/repo/.",
      kind: "git",
      displayName: "Repo",
      timestamp: "2026-03-02T00:00:00.000Z",
    });

    expect(second).toEqual(first);
    expect(await projectRegistry.list()).toEqual([first]);
  });

  test("keeps lexical and symlink root spellings distinct without realpath", async () => {
    await projectRegistry.initialize();
    const target = path.join(tmpDir, "target");
    const link = path.join(tmpDir, "link");
    mkdirSync(target);
    symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");

    const targetProject = await projectRegistry.getOrCreateActiveByRoot({
      rootPath: target,
      kind: "non_git",
      displayName: "target",
      timestamp: "2026-03-01T00:00:00.000Z",
    });
    const linkProject = await projectRegistry.getOrCreateActiveByRoot({
      rootPath: link,
      kind: "non_git",
      displayName: "link",
      timestamp: "2026-03-02T00:00:00.000Z",
    });

    expect(linkProject.projectId).not.toBe(targetProject.projectId);
    expect(await projectRegistry.list()).toEqual([targetProject, linkProject]);
  });

  test("retries a generated project ID collision", async () => {
    const generatedIds = ["prj_collision", "prj_fresh"];
    projectRegistry = new FileBackedProjectRegistry(
      path.join(tmpDir, "projects", "projects.json"),
      logger,
      { projectIdFactory: () => generatedIds.shift() ?? "prj_unexpected" },
    );
    await projectRegistry.initialize();
    await projectRegistry.upsert(
      createPersistedProjectRecord({
        projectId: "prj_collision",
        rootPath: path.join(tmpDir, "existing"),
        kind: "non_git",
        displayName: "existing",
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-01T00:00:00.000Z",
      }),
    );

    const created = await projectRegistry.getOrCreateActiveByRoot({
      rootPath: path.join(tmpDir, "new"),
      kind: "non_git",
      displayName: "new",
      timestamp: "2026-03-02T00:00:00.000Z",
    });

    expect(created.projectId).toBe("prj_fresh");
    expect(await projectRegistry.list()).toHaveLength(2);
  });

  test("project record schema accepts records without customName (legacy on-disk records)", async () => {
    await projectRegistry.initialize();

    await projectRegistry.upsert(
      createPersistedProjectRecord({
        projectId: "remote:github.com/acme/repo",
        rootPath: "/tmp/repo",
        kind: "git",
        displayName: "acme/repo",
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-01T00:00:00.000Z",
      }),
    );

    const record = await projectRegistry.get("remote:github.com/acme/repo");
    expect(record?.customName).toBeNull();
  });

  test("project record persists a customName override", async () => {
    await projectRegistry.initialize();

    await projectRegistry.upsert(
      createPersistedProjectRecord({
        projectId: "remote:github.com/acme/repo",
        rootPath: "/home/me/work/repo",
        kind: "git",
        displayName: "acme/repo",
        customName: "Acme (work)",
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-01T00:00:00.000Z",
      }),
    );

    const record = await projectRegistry.get("remote:github.com/acme/repo");
    expect(record?.customName).toBe("Acme (work)");
    expect(record?.displayName).toBe("acme/repo");
  });

  test("creates, updates, archives, deletes, and lists workspace records", async () => {
    await workspaceRegistry.initialize();
    const mutations: WorkspaceMutation[] = [];
    workspaceRegistry.subscribeToMutations((mutation) => {
      mutations.push(mutation);
    });
    await workspaceRegistry.upsert(
      createPersistedWorkspaceRecord({
        workspaceId: "/tmp/repo",
        projectId: "remote:github.com/acme/repo",
        cwd: "/tmp/repo",
        kind: "local_checkout",
        displayName: "main",
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-01T00:00:00.000Z",
      }),
    );

    await workspaceRegistry.upsert(
      createPersistedWorkspaceRecord({
        workspaceId: "/tmp/repo",
        projectId: "remote:github.com/acme/repo",
        cwd: "/tmp/repo",
        kind: "local_checkout",
        displayName: "feature/workspace",
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-02T00:00:00.000Z",
      }),
    );
    await workspaceRegistry.archive("/tmp/repo", "2026-03-03T00:00:00.000Z");

    const archived = await workspaceRegistry.get("/tmp/repo");
    expect(archived?.displayName).toBe("feature/workspace");
    expect(archived?.archivedAt).toBe("2026-03-03T00:00:00.000Z");

    await workspaceRegistry.remove("/tmp/repo");
    expect(mutations.at(-1)).toEqual({
      kind: "remove",
      workspaceId: "/tmp/repo",
      workspace: archived,
    });
    expect(await workspaceRegistry.get("/tmp/repo")).toBeNull();
    expect(await workspaceRegistry.listAll()).toEqual([]);
  });

  test("preserves the first workspace archive and reports whether a queued archive applied", async () => {
    await workspaceRegistry.initialize();
    await workspaceRegistry.upsert(
      createPersistedWorkspaceRecord({
        workspaceId: "workspace-one",
        projectId: "project-one",
        cwd: "/tmp/repo",
        kind: "local_checkout",
        displayName: "main",
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-01T00:00:00.000Z",
      }),
    );

    const events: WorkspaceMutation[] = [];
    workspaceRegistry.subscribeToMutations((event) => {
      events.push(event);
    });
    expect(
      await Promise.all([
        workspaceRegistry.archive("workspace-one", "2026-03-02T00:00:00.000Z"),
        workspaceRegistry.archive("workspace-one", "2026-03-03T00:00:00.000Z"),
      ]),
    ).toEqual([true, false]);
    expect(events.map((event) => event.kind)).toEqual(["archive"]);
    const reloaded = new FileBackedWorkspaceRegistry(
      path.join(tmpDir, "projects", "workspaces.v2.json"),
      logger,
    );
    expect(await reloaded.get("workspace-one")).toMatchObject({
      archivedAt: "2026-03-02T00:00:00.000Z",
      updatedAt: "2026-03-02T00:00:00.000Z",
    });
  });

  test("persists the consumed change request with the workspace archive", async () => {
    await workspaceRegistry.initialize();
    await workspaceRegistry.upsert(
      createPersistedWorkspaceRecord({
        workspaceId: "workspace-auto-archive",
        projectId: "project-one",
        cwd: "/tmp/repo",
        kind: "worktree",
        displayName: "feature",
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-01T00:00:00.000Z",
      }),
    );

    await workspaceRegistry.archive("workspace-auto-archive", "2026-03-02T00:00:00.000Z", {
      autoArchivedChangeRequestUrl: "https://github.com/acme/repo/pull/123",
    });

    const reloaded = new FileBackedWorkspaceRegistry(
      path.join(tmpDir, "projects", "workspaces.v2.json"),
      logger,
    );
    await reloaded.initialize();
    expect(await reloaded.get("workspace-auto-archive")).toMatchObject({
      archivedAt: "2026-03-02T00:00:00.000Z",
      autoArchivedChangeRequestUrl: "https://github.com/acme/repo/pull/123",
    });
  });

  test("composes concurrent workspace field updates without losing either change", async () => {
    await workspaceRegistry.initialize();
    await workspaceRegistry.upsert(
      createPersistedWorkspaceRecord({
        workspaceId: "ws-1",
        projectId: "proj-1",
        cwd: "/tmp/repo",
        kind: "local_checkout",
        displayName: "main",
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-01T00:00:00.000Z",
      }),
    );

    await Promise.all([
      workspaceRegistry.update("ws-1", (record) => ({
        ...record,
        title: "Payments work",
        updatedAt: "2026-03-02T00:00:00.000Z",
      })),
      workspaceRegistry.update("ws-1", (record) => ({
        ...record,
        pinnedAt: "2026-03-03T00:00:00.000Z",
        updatedAt: "2026-03-03T00:00:00.000Z",
      })),
    ]);

    const reloadedRegistry = new FileBackedWorkspaceRegistry(
      path.join(tmpDir, "projects", "workspaces.v2.json"),
      logger,
    );
    await reloadedRegistry.initialize();
    expect(await reloadedRegistry.get("ws-1")).toMatchObject({
      title: "Payments work",
      pinnedAt: "2026-03-03T00:00:00.000Z",
    });
  });

  test("publishUpsert publishes the latest record after a concurrent update and suppresses deferred label broadcasts", async () => {
    await workspaceRegistry.initialize();
    const record = createPersistedWorkspaceRecord({
      workspaceId: "ws-deferred-update",
      projectId: "proj-1",
      cwd: "/tmp/repo",
      kind: "local_checkout",
      displayName: "main",
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
    });
    const mutations: WorkspaceMutation[] = [];
    workspaceRegistry.subscribeToMutations((mutation) => {
      mutations.push(mutation);
    });

    await workspaceRegistry.upsert(record, { publish: false });
    expect(mutations).toHaveLength(0);

    await workspaceRegistry.update(record.workspaceId, (existing) => ({
      ...existing,
      title: "Renamed mid-unarchive",
      updatedAt: "2026-03-02T00:00:00.000Z",
    }));
    await workspaceRegistry.upsert({
      ...(await workspaceRegistry.get(record.workspaceId))!,
      displayName: "refreshed-branch",
      updatedAt: "2026-03-02T00:01:00.000Z",
    });
    await workspaceRegistry.commitWorkspaceLabelMutation({
      stage: (records) => {
        const current = records.get(record.workspaceId)!;
        return {
          updates: [{ ...current, labels: ["lbl_1"] }],
          result: undefined,
          forcePersist: true,
        };
      },
      beforeWorkspaceWrite: async () => {},
      afterWorkspaceWrite: async () => {},
      afterCommit: () => {},
    });
    expect(mutations).toHaveLength(0);

    await workspaceRegistry.publishUpsert(record);
    expect(mutations).toHaveLength(1);
    expect(mutations[0]).toMatchObject({
      kind: "upsert",
      workspaceId: record.workspaceId,
      workspace: {
        title: "Renamed mid-unarchive",
        displayName: "refreshed-branch",
        labels: ["lbl_1"],
      },
    });
  });

  test("publishUpsert does not resurrect a workspace archived or removed while deferred", async () => {
    await workspaceRegistry.initialize();
    const archivedTarget = createPersistedWorkspaceRecord({
      workspaceId: "ws-deferred-archive",
      projectId: "proj-1",
      cwd: "/tmp/repo-a",
      kind: "local_checkout",
      displayName: "main",
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
    });
    const removedTarget = createPersistedWorkspaceRecord({
      workspaceId: "ws-deferred-remove",
      projectId: "proj-1",
      cwd: "/tmp/repo-b",
      kind: "local_checkout",
      displayName: "main",
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
    });
    const mutations: WorkspaceMutation[] = [];
    workspaceRegistry.subscribeToMutations((mutation) => {
      mutations.push(mutation);
    });

    await workspaceRegistry.upsert(archivedTarget, { publish: false });
    await workspaceRegistry.archive(archivedTarget.workspaceId, "2026-03-02T00:00:00.000Z");
    await workspaceRegistry.publishUpsert(archivedTarget);

    await workspaceRegistry.upsert(removedTarget, { publish: false });
    await workspaceRegistry.remove(removedTarget.workspaceId);
    await workspaceRegistry.publishUpsert(removedTarget);

    expect(mutations.map((m) => `${m.kind}:${m.workspaceId}`)).toEqual([
      `archive:${archivedTarget.workspaceId}`,
      `remove:${removedTarget.workspaceId}`,
    ]);
  });

  test("stale publishUpsert resuming after archive and re-unarchive does not release the newer hold", async () => {
    await workspaceRegistry.initialize();
    const record = createPersistedWorkspaceRecord({
      workspaceId: "ws-token-race",
      projectId: "proj-1",
      cwd: "/tmp/repo-token",
      kind: "local_checkout",
      displayName: "main",
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
    });
    const mutations: WorkspaceMutation[] = [];
    workspaceRegistry.subscribeToMutations((mutation) => {
      mutations.push(mutation);
    });

    let releaseFirstHook!: () => void;
    let enteredFirstHook = false;
    const unsubBefore = workspaceRegistry.subscribeBeforePublish(async () => {
      if (!enteredFirstHook) {
        enteredFirstHook = true;
        await new Promise<void>((resolve) => {
          releaseFirstHook = resolve;
        });
      }
    });

    const tokenA = Symbol("unarchive-a");
    const tokenB = Symbol("unarchive-b");
    await workspaceRegistry.upsert(record, { publish: false, deferToken: tokenA });
    const publishA = workspaceRegistry.publishUpsert(record, { deferToken: tokenA });
    await Promise.resolve();

    await workspaceRegistry.archive(record.workspaceId, "2026-03-02T00:00:00.000Z");
    await workspaceRegistry.upsert(record, { publish: false, deferToken: tokenB });

    // Caller A resumes after archive + Caller B acquired a fresh hold.
    releaseFirstHook();
    await publishA;

    expect(workspaceRegistry.isPublicationDeferred(record.workspaceId)).toBe(true);
    expect(mutations.map((m) => m.kind)).toEqual(["archive"]);

    await workspaceRegistry.publishUpsert(record, { deferToken: tokenB });
    expect(workspaceRegistry.isPublicationDeferred(record.workspaceId)).toBe(false);
    expect(mutations.map((m) => m.kind)).toEqual(["archive", "upsert"]);
    unsubBefore();
  });

  test("waitForDeferredPublication waits until publishUpsert finishes notifying listeners or deferral clears", async () => {
    await workspaceRegistry.initialize();
    const record = createPersistedWorkspaceRecord({
      workspaceId: "ws-wait-deferred",
      projectId: "proj-1",
      cwd: "/tmp/repo-wait",
      kind: "local_checkout",
      displayName: "main",
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
    });

    const events: string[] = [];
    let releaseMutation!: () => void;
    workspaceRegistry.subscribeToMutations(async (mutation) => {
      events.push(`mutation-start:${mutation.kind}`);
      await new Promise<void>((resolve) => {
        releaseMutation = resolve;
      });
      events.push(`mutation-end:${mutation.kind}`);
    });

    const token = Symbol("wait-deferred");
    await workspaceRegistry.upsert(record, { publish: false, deferToken: token });

    let waiterResolved = false;
    let waiterWaited = false;
    const waitPromise = (async () => {
      waiterWaited = await workspaceRegistry.waitForDeferredPublication(record.workspaceId);
      waiterResolved = true;
      events.push("waiter-resolved");
    })();

    await Promise.resolve();
    expect(waiterResolved).toBe(false);

    const publishPromise = workspaceRegistry.publishUpsert(record, { deferToken: token });
    await vi.waitFor(() => {
      expect(events).toContain("mutation-start:upsert");
    });
    // Waiter must stay pending until mutation broadcast completes so clients receive workspace_update first.
    expect(waiterResolved).toBe(false);
    expect(workspaceRegistry.isPublicationDeferred(record.workspaceId)).toBe(false);

    // A waiter joining during the settling window (after deferral released but before notifyMutation
    // completes) must still wait and report waited=true.
    let settlingWaiterResolved = false;
    let settlingWaiterWaited = false;
    const settlingWaitPromise = (async () => {
      settlingWaiterWaited = await workspaceRegistry.waitForDeferredPublication(record.workspaceId);
      settlingWaiterResolved = true;
    })();
    await Promise.resolve();
    expect(settlingWaiterResolved).toBe(false);

    releaseMutation();
    await Promise.all([publishPromise, waitPromise, settlingWaitPromise]);
    expect(waiterWaited).toBe(true);
    expect(settlingWaiterWaited).toBe(true);
    expect(await workspaceRegistry.waitForDeferredPublication(record.workspaceId)).toBe(false);
    expect(events).toEqual(["mutation-start:upsert", "mutation-end:upsert", "waiter-resolved"]);
  });
});

describe("workspace registry v2 file", () => {
  const logger = createTestLogger();
  let projectsDir: string;
  let v1Path: string;
  let v2Path: string;

  beforeEach(() => {
    projectsDir = path.join(
      mkdtempSync(path.join(os.tmpdir(), "workspace-registry-v2-")),
      "projects",
    );
    mkdirSync(projectsDir, { recursive: true });
    v1Path = path.join(projectsDir, "workspaces.json");
    v2Path = path.join(projectsDir, "workspaces.v2.json");
  });

  afterEach(() => {
    rmSync(path.dirname(projectsDir), { recursive: true, force: true });
  });

  function openRegistry(options?: {
    writeRecords?: (filePath: string, records: readonly unknown[]) => Promise<void>;
  }) {
    return new FileBackedWorkspaceRegistry(v2Path, logger, {
      legacyFilePath: v1Path,
      writeRecords: options?.writeRecords,
    });
  }

  function owned(workspaceId: string, extra?: { archivedAt?: string; title?: string }) {
    return createPersistedWorkspaceRecord({
      workspaceId,
      projectId: "prj_1",
      cwd: `/repo/${workspaceId}`,
      kind: "worktree",
      displayName: workspaceId,
      title: extra?.title ?? null,
      branch: workspaceId,
      worktreeRoot: `/repo/${workspaceId}`,
      isPaseoOwnedWorktree: true,
      mainRepoRoot: "/repo",
      createdAt: "2026-07-01T00:00:00.000Z",
      updatedAt: "2026-07-01T00:00:00.000Z",
      archivedAt: extra?.archivedAt ?? null,
    });
  }

  function projectless(workspaceId: string) {
    return createPersistedWorkspaceRecord({
      workspaceId,
      projectId: null,
      cwd: `/paseo/workspaces/${workspaceId}`,
      kind: "directory",
      isPaseoOwnedDirectory: true,
      displayName: "New workspace",
      createdAt: "2026-07-02T00:00:00.000Z",
      updatedAt: "2026-07-02T00:00:00.000Z",
    });
  }

  function readJson(filePath: string): Array<Record<string, unknown>> {
    return JSON.parse(readFileSync(filePath, "utf8"));
  }

  test("a fresh home starts empty and writes only the v2 file", async () => {
    const registry = openRegistry();
    expect(await registry.existsOnDisk()).toBe(false);
    await registry.initialize();
    expect(await registry.listAll()).toEqual([]);
    expect(existsSync(v2Path)).toBe(false);

    await registry.upsert(projectless("wks_new"));

    expect(readJson(v2Path).map((record) => record.workspaceId)).toEqual(["wks_new"]);
    expect(existsSync(v1Path)).toBe(false);
  });

  test("the first start after an upgrade copies every record, active and archived, and leaves v1 untouched", async () => {
    const active = {
      ...owned("wks_active", { title: "Payments" }),
      labels: ["Billing"],
      pinnedAt: "2026-07-02T00:00:00.000Z",
      metadata: { plugin: { seen: true } },
    };
    const archived = owned("wks_archived", { archivedAt: "2026-07-03T00:00:00.000Z" });
    writeFileSync(v1Path, JSON.stringify([active, archived], null, 2));
    const v1Before = readFileSync(v1Path, "utf8");

    const registry = openRegistry();
    expect(await registry.existsOnDisk()).toBe(true);
    await registry.initialize();

    const expected = [
      { ...active, isPaseoOwnedDirectory: false },
      { ...archived, isPaseoOwnedDirectory: false },
    ];
    expect(await registry.listAll()).toEqual(expected);
    expect((await registry.listActive()).map((record) => record.workspaceId)).toEqual([
      "wks_active",
    ]);
    expect(readJson(v2Path)).toEqual(expected);
    expect(readFileSync(v1Path, "utf8")).toBe(v1Before);
  });

  test("after the upgrade, owned and projectless workspaces survive a restart and only v2 changes", async () => {
    writeFileSync(v1Path, JSON.stringify([owned("wks_active")], null, 2));
    const v1Before = readFileSync(v1Path, "utf8");
    const first = openRegistry();
    await first.initialize();
    await first.upsert(projectless("wks_loose"));
    await first.archive("wks_loose", "2026-07-04T00:00:00.000Z");

    const second = openRegistry();
    await second.initialize();

    expect(
      (await second.listAll()).map((record) => [record.workspaceId, record.projectId]),
    ).toEqual([
      ["wks_active", "prj_1"],
      ["wks_loose", null],
    ]);
    expect((await second.get("wks_loose"))?.archivedAt).toBe("2026-07-04T00:00:00.000Z");
    expect((await second.get("wks_loose"))?.isPaseoOwnedDirectory).toBe(true);
    expect(readFileSync(v1Path, "utf8")).toBe(v1Before);
  });

  test("v2 stays authoritative when a downgraded daemon changes v1", async () => {
    writeFileSync(v1Path, JSON.stringify([owned("wks_active")], null, 2));
    const upgraded = openRegistry();
    await upgraded.initialize();
    await upgraded.upsert(projectless("wks_loose"));

    // An older daemon only knows v1: it adds a workspace and archives another there.
    writeFileSync(
      v1Path,
      JSON.stringify(
        [
          owned("wks_active", { archivedAt: "2026-07-05T00:00:00.000Z" }),
          owned("wks_from_old_daemon"),
        ],
        null,
        2,
      ),
    );
    const v1AfterDowngrade = readFileSync(v1Path, "utf8");
    const v2AfterUpgrade = readFileSync(v2Path, "utf8");

    const reupgraded = openRegistry();
    await reupgraded.initialize();

    expect((await reupgraded.listAll()).map((record) => record.workspaceId)).toEqual([
      "wks_active",
      "wks_loose",
    ]);
    expect((await reupgraded.get("wks_active"))?.archivedAt).toBeNull();
    expect(readFileSync(v2Path, "utf8")).toBe(v2AfterUpgrade);
    expect(readFileSync(v1Path, "utf8")).toBe(v1AfterDowngrade);
  });

  test("an empty v2 file is authoritative and does not fall back to v1", async () => {
    writeFileSync(v1Path, JSON.stringify([owned("wks_active")], null, 2));
    writeFileSync(v2Path, "[]");

    const registry = openRegistry();
    await registry.initialize();

    expect(await registry.listAll()).toEqual([]);
    expect(readFileSync(v2Path, "utf8")).toBe("[]");
  });

  test.each([
    ["is not JSON", "{not json"],
    ["is not a list", JSON.stringify({ workspaceId: "wks_1" })],
    ["has a record that fails validation", JSON.stringify([{ workspaceId: "wks_1" }])],
  ])("an invalid v2 file that %s fails loudly and is never overwritten", async (_name, content) => {
    writeFileSync(v1Path, JSON.stringify([owned("wks_active")], null, 2));
    writeFileSync(v2Path, content);

    const registry = openRegistry();
    await expect(registry.initialize()).rejects.toBeInstanceOf(WorkspaceRegistryStorageError);
    await expect(registry.upsert(projectless("wks_new"))).rejects.toBeInstanceOf(
      WorkspaceRegistryStorageError,
    );

    expect(readFileSync(v2Path, "utf8")).toBe(content);
  });

  test("an invalid v1 file with no v2 file fails the upgrade and creates nothing", async () => {
    writeFileSync(v1Path, "{not json");

    const registry = openRegistry();
    await expect(registry.initialize()).rejects.toBeInstanceOf(WorkspaceRegistryStorageError);

    expect(existsSync(v2Path)).toBe(false);
    expect(readFileSync(v1Path, "utf8")).toBe("{not json");
  });

  test("a failed upgrade write leaves v1 alone and the next load retries it", async () => {
    writeFileSync(v1Path, JSON.stringify([owned("wks_active")], null, 2));
    const v1Before = readFileSync(v1Path, "utf8");
    let failWrites = true;
    const registry = openRegistry({
      writeRecords: async (filePath, records) => {
        if (failWrites) throw new Error("disk full");
        await writeJsonFileAtomic(filePath, records);
      },
    });

    await expect(registry.initialize()).rejects.toMatchObject({
      name: "WorkspaceRegistryStorageError",
      problem: "migration_failed",
    });
    expect(existsSync(v2Path)).toBe(false);
    expect(readFileSync(v1Path, "utf8")).toBe(v1Before);

    failWrites = false;
    await registry.initialize();

    expect((await registry.listAll()).map((record) => record.workspaceId)).toEqual(["wks_active"]);
    expect(readJson(v2Path).map((record) => record.workspaceId)).toEqual(["wks_active"]);
    expect(readFileSync(v1Path, "utf8")).toBe(v1Before);
  });
});

describe("workspace and project record structural validator parity", () => {
  const minimalProject = {
    projectId: "proj-1",
    rootPath: "/tmp/repo",
    kind: "git",
    displayName: "repo",
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    archivedAt: null,
  };

  const minimalWorkspace = {
    workspaceId: "ws-1",
    projectId: "proj-1",
    cwd: "/tmp/repo",
    kind: "local_checkout",
    displayName: "main",
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    archivedAt: null,
  };

  test("normalizes legacy missing nullable fields and defaults, and strips unknown keys", () => {
    const project = parsePersistedProjectRecord({
      ...minimalProject,
      unknownProjectField: "strip-me",
    });
    expect(project).toEqual({
      ...minimalProject,
      projectKey: null,
      customName: null,
      customIconRevision: null,
    });
    expect("unknownProjectField" in project).toBe(false);

    const workspace = parsePersistedWorkspaceRecord({
      ...minimalWorkspace,
      unknownWorkspaceField: "strip-me",
      untrustedSource: {
        kind: "change_request",
        forge: "github",
        number: 42,
        headRepository: "fork/repo",
        extraSourceField: "strip-me",
      },
    });
    expect(workspace).toEqual({
      ...minimalWorkspace,
      isPaseoOwnedDirectory: false,
      title: null,
      branch: null,
      worktreeRoot: null,
      baseBranch: null,
      isPaseoOwnedWorktree: false,
      mainRepoRoot: null,
      autoArchivedChangeRequestUrl: null,
      pinnedAt: null,
      metadata: {},
      background: false,
      untrustedSource: {
        kind: "change_request",
        forge: "github",
        number: 42,
        headRepository: "fork/repo",
      },
    });
    expect("unknownWorkspaceField" in workspace).toBe(false);
    expect("extraSourceField" in (workspace.untrustedSource ?? {})).toBe(false);
    expect("parentWorkspaceId" in workspace).toBe(false);
    expect("labels" in workspace).toBe(false);
  });

  test("falls back to ZodError on malformed project and workspace records", () => {
    const malformedProjects: unknown[] = [
      null,
      [],
      { ...minimalProject, kind: "hg" },
      { ...minimalProject, projectKey: 123 },
      { ...minimalProject, archivedAt: undefined },
    ];
    for (const input of malformedProjects) {
      expect(() => parsePersistedProjectRecord(input)).toThrow(ZodError);
    }

    const malformedWorkspaces: unknown[] = [
      null,
      [],
      { ...minimalWorkspace, kind: "unknown" },
      { ...minimalWorkspace, worktreeManagerPluginId: "" },
      { ...minimalWorkspace, labels: ["ok", 123] },
      { ...minimalWorkspace, background: "yes" },
      { ...minimalWorkspace, metadata: [] },
      {
        ...minimalWorkspace,
        untrustedSource: {
          kind: "change_request",
          forge: "github",
          number: 0,
          headRepository: "fork/repo",
        },
      },
      {
        ...minimalWorkspace,
        untrustedSource: {
          kind: "change_request",
          forge: "github",
          number: 1.5,
          headRepository: "fork/repo",
        },
      },
    ];
    for (const input of malformedWorkspaces) {
      expect(() => parsePersistedWorkspaceRecord(input)).toThrow(ZodError);
    }
  });
});
