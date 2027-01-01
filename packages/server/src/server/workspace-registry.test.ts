import os from "node:os";
import path from "node:path";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";

import { beforeEach, afterEach, describe, expect, test, vi } from "vitest";
import { ZodError } from "zod";

import { seedPaseoHome } from "../../../../scripts/seed-dev-home.mjs";
import { createTestLogger } from "../test-utils/test-logger.js";
import { writeJsonFileAtomic } from "./atomic-file.js";
import type { DaemonDatabase } from "./database/index.js";
import type { SqliteWorkspaceRegistry } from "./sqlite-workspace-registry.js";
import { interceptDatabase, type RecordedQuery } from "./test-utils/database.js";
import {
  createTestWorkspaceRegistry,
  explainQuery,
  openTestWorkspaceDatabase,
} from "./test-utils/workspace-registry.js";
import { findCheckoutWorkspace } from "./session/workspace-checkout/index.js";
import {
  loadWorkspaceRecords,
  workspaceRegistryFiles,
  WorkspaceRegistryStorageError,
} from "./workspace-registry-storage.js";
import {
  compareWorkspaceAge,
  createPersistedProjectRecord,
  createPersistedWorkspaceRecord,
  FileBackedProjectRegistry,
  parsePersistedProjectRecord,
  parsePersistedWorkspaceRecord,
  PersistedWorkspaceRecordSchema,
  resolveWorkspaceDisplayName,
  resolveWorkspaceName,
  type PersistedWorkspaceRecord,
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
  let workspaceRegistry: SqliteWorkspaceRegistry;
  let database: DaemonDatabase;
  const logger = createTestLogger();

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "workspace-registry-"));
    projectFilePath = path.join(tmpDir, "projects", "projects.json");
    projectRegistry = new FileBackedProjectRegistry(projectFilePath, logger);
    database = openTestWorkspaceDatabase();
    workspaceRegistry = createTestWorkspaceRegistry({ paseoHome: tmpDir, database });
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

  test("an update that changes nothing writes nothing and notifies no one", async () => {
    let writes = 0;
    let queries = 0;
    const counted = interceptDatabase(openTestWorkspaceDatabase(), {
      beforeWrite: () => void (writes += 1),
      onQuery: () => void (queries += 1),
    });
    const registry = createTestWorkspaceRegistry({ paseoHome: tmpDir, database: counted });
    await registry.initialize();
    await registry.upsert(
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
    registry.subscribeToMutations((event) => {
      events.push(event);
    });

    writes = 0;
    queries = 0;

    const unchanged = await registry.update("workspace-one", (current) => current);

    expect(unchanged?.workspaceId).toBe("workspace-one");
    expect(writes).toBe(0);
    // An active record is compared with the copy in memory.
    expect(queries).toBe(0);
    expect(events).toEqual([]);

    await registry.update("workspace-one", (current) => ({ ...current, title: "New" }));
    expect(writes).toBe(1);

    await registry.update("workspace-one", (current) =>
      Object.assign(current, { title: "Edited in place" }),
    );
    expect(writes).toBe(2);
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
    const reloaded = createTestWorkspaceRegistry({ paseoHome: tmpDir, database });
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

    const reloaded = createTestWorkspaceRegistry({ paseoHome: tmpDir, database });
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

    const reloadedRegistry = createTestWorkspaceRegistry({ paseoHome: tmpDir, database });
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

function workspace(
  workspaceId: string,
  overrides?: Partial<PersistedWorkspaceRecord>,
): PersistedWorkspaceRecord {
  return createPersistedWorkspaceRecord({
    workspaceId,
    projectId: "prj_1",
    cwd: `/repo/${workspaceId}`,
    kind: "worktree",
    displayName: workspaceId,
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
    ...overrides,
  });
}

function ids(records: readonly { workspaceId: string }[]): string[] {
  return records.map((record) => record.workspaceId);
}

const NULL_OPTIONAL_WORKSPACE_FIELDS = {
  parentWorkspaceId: null,
  head: null,
  worktreeManagerPluginId: null,
  labels: null,
  untrustedSource: null,
  isPaseoOwnedWorktree: null,
  isPaseoOwnedDirectory: null,
  metadata: null,
  background: null,
} as const;

describe("workspace registry in paseo.db", () => {
  let home: string;
  let database: DaemonDatabase;

  beforeEach(() => {
    home = mkdtempSync(path.join(os.tmpdir(), "workspace-registry-db-"));
    database = openTestWorkspaceDatabase();
  });

  afterEach(() => {
    database.close();
    rmSync(home, { recursive: true, force: true });
  });

  function open(over: DaemonDatabase = database): SqliteWorkspaceRegistry {
    return createTestWorkspaceRegistry({ paseoHome: home, database: over });
  }

  test("keeps registry order across updates, archive and unarchive", async () => {
    const registry = open();
    for (const id of ["wks_a", "wks_b", "wks_c"]) await registry.upsert(workspace(id));

    await registry.update("wks_a", (record) => ({ ...record, title: "First" }));
    await registry.archive("wks_b", "2026-07-02T00:00:00.000Z");
    expect(ids(await registry.listActive())).toEqual(["wks_a", "wks_c"]);
    await registry.update("wks_b", (record) => ({ ...record, archivedAt: null }));

    expect(ids(await registry.listActive())).toEqual(["wks_a", "wks_b", "wks_c"]);
    expect(ids(await open().listAll())).toEqual(["wks_a", "wks_b", "wks_c"]);
    expect(await registry.countAll()).toBe(3);
  });

  test("every read shows a label change at the same time, once it has committed", async () => {
    const registry = open();
    await registry.upsert(workspace("wks_live", { labels: ["Old"] }));
    await registry.upsert(
      workspace("wks_done", { labels: ["Old"], archivedAt: "2026-07-02T00:00:00.000Z" }),
    );
    const directories = ["/repo/wks_live", "/repo/wks_done"];

    function labelsById(records: readonly (PersistedWorkspaceRecord | null | undefined)[]) {
      return Object.fromEntries(
        records.flatMap((record) => (record ? [[record.workspaceId, record.labels]] : [])),
      );
    }
    async function labelsByReader() {
      return {
        get: labelsById([await registry.get("wks_live"), await registry.get("wks_done")]),
        peekSync: labelsById([registry.peekSync("wks_live"), registry.peekSync("wks_done")]),
        peekNearDirectories: labelsById(registry.peekNearDirectories(directories) ?? []),
        listByDirectories: labelsById(await registry.listByDirectories(directories)),
        listActive: labelsById(await registry.listActive()),
        listAll: labelsById(await registry.listAll()),
      };
    }
    function everyReaderShowing({ live, done }: { live: string; done: string }) {
      const both = { wks_live: [live], wks_done: [done] };
      return {
        get: both,
        peekSync: both,
        peekNearDirectories: both,
        listByDirectories: both,
        listActive: { wks_live: [live] },
        listAll: both,
      };
    }
    function relabel(label: string, afterWorkspaceWrite: () => Promise<void>): Promise<void> {
      return registry.commitWorkspaceLabelMutation({
        stage: (records) => ({
          updates: records.labeled().map(({ workspaceId, updatedAt }) => ({
            workspaceId,
            labels: [label],
            updatedAt,
          })),
          result: undefined,
          forcePersist: true,
        }),
        beforeWorkspaceWrite: async () => {},
        afterWorkspaceWrite,
        afterCommit: () => {},
      });
    }

    let seenBeforeCommit: unknown;
    await relabel("New", async () => {
      seenBeforeCommit = await labelsByReader();
    });
    expect(seenBeforeCommit).toEqual(everyReaderShowing({ live: "Old", done: "Old" }));
    expect(await labelsByReader()).toEqual(everyReaderShowing({ live: "New", done: "New" }));

    const failed = relabel("Lost", async () => {
      throw new Error("commit marker not written");
    });
    await expect(failed).rejects.toThrow("commit marker not written");
    expect(await labelsByReader()).toEqual(everyReaderShowing({ live: "New", done: "New" }));

    await registry.update("wks_live", (record) => ({ ...record, labels: ["Later"] }));
    expect(await labelsByReader()).toEqual(everyReaderShowing({ live: "Later", done: "New" }));
  });

  test("a label change alters only a record's labels and update time", async () => {
    const registry = open();
    await registry.upsert(workspace("wks_live", { title: "Kept", labels: ["Old"] }));

    await registry.commitWorkspaceLabelMutation({
      stage: (records) => {
        // A whole record is assignable to a label update, whatever else it carries.
        const wholeRecord = {
          ...records.get("wks_live")!,
          title: "Smuggled",
          archivedAt: "2026-07-02T00:00:00.000Z",
          labels: ["New"],
          updatedAt: "2026-07-03T00:00:00.000Z",
        };
        return { updates: [wholeRecord], result: undefined, forcePersist: true };
      },
      beforeWorkspaceWrite: async () => {},
      afterWorkspaceWrite: async () => {},
      afterCommit: () => {},
    });

    expect(await registry.listActive()).toEqual([
      workspace("wks_live", {
        title: "Kept",
        labels: ["New"],
        updatedAt: "2026-07-03T00:00:00.000Z",
      }),
    ]);
  });

  test("reads an archived workspace synchronously only once loaded", async () => {
    const seeded = open();
    await seeded.upsert(workspace("wks_old", { archivedAt: "2026-07-02T00:00:00.000Z" }));
    const registry = open();

    expect(registry.peekSync("wks_old")).toBeUndefined();
    await registry.initialize();

    expect(registry.peekSync("wks_old")?.archivedAt).toBe("2026-07-02T00:00:00.000Z");
    expect(registry.peekSync("wks_missing")).toBeNull();
    expect(await registry.listActive()).toEqual([]);
  });

  test("keeps NUL characters and lone surrogates in names and metadata", async () => {
    const text = "a\u0000b \ud800 \udfff z";
    await open().upsert(
      workspace("wks_text", { title: text, metadata: { [text]: text }, labels: [text] }),
    );

    const stored = await open().get("wks_text");

    expect(stored?.title).toBe(text);
    expect(stored?.metadata).toEqual({ [text]: text });
    expect(stored?.labels).toEqual([text]);
  });

  test("a failed write changes nothing and notifies no one", async () => {
    let failing = false;
    const registry = open(
      interceptDatabase(database, {
        beforeWrite: () => {
          if (failing) throw new Error("disk full");
        },
      }),
    );
    await registry.upsert(workspace("wks_a"));
    const events: WorkspaceMutation[] = [];
    registry.subscribeToMutations((mutation) => {
      events.push(mutation);
    });
    failing = true;

    await expect(registry.archive("wks_a", "2026-07-02T00:00:00.000Z")).rejects.toThrow(
      "disk full",
    );

    expect((await registry.get("wks_a"))?.archivedAt).toBeNull();
    expect(events).toEqual([]);
  });

  test("lists archived workspaces latest first, by kind, a page at a time", async () => {
    const registry = open();
    await registry.upsert(workspace("wks_active"));
    await registry.upsert(workspace("wks_1", { archivedAt: "2026-07-01T00:00:00.000Z" }));
    await registry.upsert(workspace("wks_3", { archivedAt: "2026-07-03T00:00:00.000Z" }));
    await registry.upsert(workspace("wks_2", { archivedAt: "2026-07-03T00:00:00.000Z" }));
    await registry.upsert(
      workspace("wks_bg", { archivedAt: "2026-07-02T00:00:00.000Z", background: true }),
    );

    expect(ids(await registry.listArchived({ limit: 10 }))).toEqual([
      "wks_2",
      "wks_3",
      "wks_bg",
      "wks_1",
    ]);
    expect(ids(await registry.listArchived({ background: false, limit: 2 }))).toEqual([
      "wks_2",
      "wks_3",
    ]);
    expect(
      ids(
        await registry.listArchived({
          background: false,
          before: { archivedAt: "2026-07-03T00:00:00.000Z", workspaceId: "wks_2" },
          limit: 10,
        }),
      ),
    ).toEqual(["wks_3", "wks_1"]);
    expect(ids(await registry.listArchived({ background: true, limit: 10 }))).toEqual(["wks_bg"]);
    expect(ids(await registry.listArchived({ workspaceId: "wks_1", limit: 10 }))).toEqual([
      "wks_1",
    ]);
    expect(
      ids(await registry.listArchived({ workspaceId: "wks_bg", background: false, limit: 10 })),
    ).toEqual([]);
    expect(ids(await registry.listArchived({ workspaceId: "wks_active", limit: 10 }))).toEqual([]);
  });

  test("finds workspaces by the spelling of their directory or checkout root", async () => {
    const registry = open();
    await registry.upsert(workspace("wks_cwd", { cwd: "/Code/App" }));
    await registry.upsert(
      workspace("wks_root", { cwd: "/code/mono/pkg", worktreeRoot: "/Code/App" }),
    );
    await registry.upsert(
      workspace("wks_archived", { cwd: "/Code/App", archivedAt: "2026-07-02T00:00:00.000Z" }),
    );
    await registry.upsert(workspace("wks_case", { cwd: "/code/app" }));
    await registry.upsert(workspace("wks_child", { cwd: "/Code/App/child" }));
    await registry.upsert(workspace("wks_windows", { cwd: "C:\\Code\\Ärger" }));
    await registry.upsert(workspace("wks_drive", { cwd: "D:\\Work\\app" }));

    expect(ids(await registry.listByDirectories(["/Code/App/"]))).toEqual([
      "wks_cwd",
      "wks_root",
      "wks_archived",
    ]);
    expect(ids(await registry.listByDirectories(["d:/work/APP"]))).toEqual(["wks_drive"]);
    expect(ids(await registry.listByDirectories(["c:/code/ärger"]))).toEqual(["wks_windows"]);
  });

  test("finds workspaces saved through a link, before and after the first lookup", async () => {
    const real = path.join(realpathSync(home), "real");
    const link = path.join(home, "link");
    mkdirSync(path.join(real, "app"), { recursive: true });
    symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
    const registry = open();
    const archivedAt = "2026-07-02T00:00:00.000Z";
    await registry.upsert(workspace("wks_early", { cwd: path.join(link, "app"), archivedAt }));
    const saved = async (directory: string) => ids(await registry.listNearDirectories([directory]));

    expect(await saved(path.join(real, "app"))).toEqual(["wks_early"]);
    // Saved since, and under a directory that no longer exists.
    await registry.upsert(workspace("wks_late", { cwd: path.join(link, "gone"), archivedAt }));
    expect(await saved(path.join(real, "gone"))).toEqual(["wks_late"]);
    expect(ids(await open().listNearDirectories([path.join(real, "gone")]))).toEqual(["wks_late"]);

    const match = await findCheckoutWorkspace(registry, path.join(real, "app"));
    expect(match?.workspaceId).toBe("wks_early");
    // Links are followed only where the caller compares paths itself.
    expect(await registry.listByDirectories([path.join(real, "app")])).toEqual([]);
  });

  test("answers an ownership lookup with the oldest workspace saved at each place", async () => {
    const registry = open();
    const archivedAt = "2026-07-02T00:00:00.000Z";
    await registry.upsert(workspace("wks_newer", { cwd: "/repo", archivedAt }));
    await registry.upsert(
      workspace("wks_oldest", { cwd: "/repo", createdAt: "2026-06-01T00:00:00.000Z" }),
    );
    await registry.upsert(
      workspace("wks_checkout", { cwd: "/repo", worktreeRoot: "/repo", archivedAt }),
    );

    expect(ids(registry.peekNearDirectories(["/repo"]) ?? [])).toEqual([
      "wks_oldest",
      "wks_checkout",
    ]);
    expect(ids(await registry.listNearDirectories(["/repo"]))).toHaveLength(3);
  });

  test("narrowing a place keeps the workspace that wins over every one saved there", async () => {
    const registry = open();
    const archivedAt = "2026-07-02T00:00:00.000Z";
    const saved = [
      // 10:00+02:00 is 08:00Z: older than 09:00Z, though it sorts after it as text.
      { workspaceId: "wks_utc", cwd: "/offset", createdAt: "2026-07-01T09:00:00Z" },
      { workspaceId: "wks_offset", cwd: "/offset", createdAt: "2026-07-01T10:00:00+02:00" },
      // One instant written two ways, so the id decides: by locale, not by character code.
      { workspaceId: "wks_B", cwd: "/tie", createdAt: "2026-07-01T09:00:00Z" },
      { workspaceId: "wks_a", cwd: "/tie", createdAt: "2026-07-01T11:00:00+02:00" },
    ];
    for (const { workspaceId, ...overrides } of saved) {
      await registry.upsert(workspace(workspaceId, { ...overrides, archivedAt }));
    }

    for (const [directory, oldest] of [
      ["/offset", "wks_offset"],
      ["/tie", "wks_a"],
    ]) {
      const every = await registry.listNearDirectories([directory]);
      expect(ids(every.toSorted(compareWorkspaceAge))[0]).toBe(oldest);
      expect(ids(registry.peekNearDirectories([directory]) ?? [])).toEqual([oldest]);
    }
  });

  test("orders a workspace with no readable creation time after every dated one", () => {
    const records = [
      { workspaceId: "wks_b_undated", createdAt: "" },
      { workspaceId: "wks_c_later", createdAt: "2026-07-02T00:00:00.000Z" },
      { workspaceId: "wks_a_undated", createdAt: "not a date" },
      { workspaceId: "wks_d_earlier", createdAt: "2026-07-01T00:00:00.000Z" },
    ];

    expect(ids(records.toSorted(compareWorkspaceAge))).toEqual([
      "wks_d_earlier",
      "wks_c_later",
      "wks_a_undated",
      "wks_b_undated",
    ]);
  });

  test("a failed in-place update leaves the record as it was, so a retry writes it", async () => {
    let failing = false;
    const registry = open(
      interceptDatabase(database, {
        beforeWrite: () => {
          if (failing) throw new Error("disk full");
        },
      }),
    );
    await registry.upsert(workspace("wks_live", { title: "Before" }));
    const rename = () =>
      registry.update("wks_live", (current) => Object.assign(current, { title: "After" }));

    failing = true;
    await expect(rename()).rejects.toThrow("disk full");
    expect((await registry.get("wks_live"))?.title).toBe("Before");

    failing = false;
    await rename();
    expect((await open().get("wks_live"))?.title).toBe("After");
  });

  test("lists only workspaces whose automation is blocked", async () => {
    const registry = open();
    await registry.upsert(workspace("wks_trusted"));
    await registry.upsert(
      workspace("wks_untrusted", {
        untrustedSource: {
          kind: "change_request",
          forge: "github",
          number: 7,
          headRepository: "a/b",
        },
      }),
    );

    expect(ids(await registry.listUntrusted())).toEqual(["wks_untrusted"]);
  });

  test("narrow queries are answered by their indexes", async () => {
    const queries: RecordedQuery[] = [];
    const registry = open(
      interceptDatabase(database, { onQuery: (query) => void queries.push(query) }),
    );
    await registry.initialize();
    // The first directory lookup reads the saved paths, once.
    await registry.listByDirectories(["/"]);

    /** The plan of everything `run` reads, none of which may walk the whole table. */
    async function planOf(run: () => Promise<unknown>): Promise<string> {
      queries.length = 0;
      await run();
      const plans = queries.map((query) => explainQuery(database, query));
      expect(plans.flatMap((plan) => plan.tableScans)).toEqual([]);
      const details = plans.flatMap((plan) => plan.steps);
      return details.join("\n");
    }

    const byDirectory = await planOf(() => registry.listByDirectories(["/repo"]));
    expect(byDirectory).toContain("idx_workspaces_legacy_cwd_lower");
    expect(byDirectory).toContain("idx_workspaces_legacy_worktree_root_lower");

    for (const directory of ["/repo", "C:\\Code\\Ärger"]) {
      const owners = await planOf(async () => registry.peekNearDirectories([directory]));
      expect(owners).toContain("idx_workspaces_legacy_cwd_lower");
    }

    const before = { archivedAt: "2026-07-01T00:00:00.000Z", workspaceId: "wks_1" };
    const firstPage = await planOf(() => registry.listArchived({ limit: 5 }));
    expect(firstPage).toContain("idx_workspaces_archived_all");
    expect(firstPage).not.toContain("archived_at<?");
    // A later page seeks to the cursor.
    expect(await planOf(() => registry.listArchived({ before, limit: 5 }))).toMatch(
      /idx_workspaces_archived_all \(.*archived_at<\?/,
    );
    expect(
      await planOf(() => registry.listArchived({ background: false, before, limit: 5 })),
    ).toContain("idx_workspaces_archived_visibility");
    expect(await planOf(() => registry.listUntrusted())).toContain("idx_workspaces_untrusted");
    const labeled = await planOf(() =>
      registry.commitWorkspaceLabelMutation({
        stage: (records) => ({ updates: [], result: records.labeled(), forcePersist: false }),
        beforeWorkspaceWrite: async () => {},
        afterWorkspaceWrite: async () => {},
        afterCommit: () => {},
      }),
    );
    expect(labeled).toContain("idx_workspaces_labeled");
  });

  test("answers no synchronous lookup once the database is closed", async () => {
    const closing = openTestWorkspaceDatabase();
    const registry = open(closing);
    await registry.upsert(workspace("wks_a", { archivedAt: "2026-07-02T00:00:00.000Z" }));

    closing.close();

    expect(registry.peekSync("wks_a")).toBeUndefined();
    expect(registry.peekNearDirectories(["/repo/wks_a"])).toBeUndefined();
  });

  test("reads a stored SQLite row whose record_json has null optional fields", async () => {
    const base = workspace("wks_null_row");
    const seeded = open();
    await seeded.upsert(base);
    database.write((sql) => {
      sql.run(
        "UPDATE workspaces SET record_json = ? WHERE workspace_id = ?",
        JSON.stringify({ ...base, ...NULL_OPTIONAL_WORKSPACE_FIELDS }),
        base.workspaceId,
      );
    });

    const restarted = open();
    await restarted.initialize();

    expect(await restarted.listAll()).toEqual([base]);
  });
});

describe("workspace registry import from JSON", () => {
  const schema = PersistedWorkspaceRecordSchema;
  let home: string;
  let v1Path: string;
  let v2Path: string;
  let markerPath: string;
  let database: DaemonDatabase;

  beforeEach(() => {
    home = mkdtempSync(path.join(os.tmpdir(), "workspace-registry-import-"));
    ({ filePath: v2Path, legacyFilePath: v1Path } = workspaceRegistryFiles(home));
    markerPath = `${v2Path}.sqlite-migrated`;
    database = openTestWorkspaceDatabase();
  });

  afterEach(() => {
    database.close();
    rmSync(home, { recursive: true, force: true });
  });

  function open(over: DaemonDatabase = database): SqliteWorkspaceRegistry {
    return createTestWorkspaceRegistry({ paseoHome: home, database: over });
  }

  function writeLegacy(filePath: string, content: unknown): string {
    mkdirSync(path.dirname(filePath), { recursive: true });
    const raw = typeof content === "string" ? content : JSON.stringify(content, null, 2);
    writeFileSync(filePath, raw);
    return raw;
  }

  function read(filePath: string): string {
    return readFileSync(filePath, "utf8");
  }

  function expectTombstone(backupFile: string | null): void {
    expect(existsSync(v2Path)).toBe(false);
    expect(JSON.parse(read(markerPath))).toMatchObject({
      migratedToSqlite: true,
      database: "paseo.db",
      backupFile,
    });
  }

  const active = workspace("wks_active", {
    title: "Payments",
    labels: ["Billing"],
    pinnedAt: "2026-07-02T00:00:00.000Z",
    metadata: { plugin: { seen: true } },
  });
  const archived = workspace("wks_archived", { archivedAt: "2026-07-03T00:00:00.000Z" });

  test("a fresh home starts empty and leaves only the tombstone", async () => {
    const registry = open();
    expect(await registry.hasPersistedState()).toBe(false);

    await registry.initialize();

    expect(await registry.listAll()).toEqual([]);
    expectTombstone(null);
    expect(readdirSync(path.dirname(v2Path))).toEqual(["workspaces.v2.json.sqlite-migrated"]);
    await expect(
      loadWorkspaceRecords({ filePath: v2Path, legacyFilePath: v1Path, schema }),
    ).resolves.toEqual({ found: false });
  });

  test("a home that once started stays known after its workspaces are gone", async () => {
    await open().initialize();
    // The database alone has to know: without the tombstone no file says so.
    rmSync(markerPath);
    expect([v2Path, v1Path].filter((filePath) => existsSync(filePath))).toEqual([]);

    expect(await open().hasPersistedState()).toBe(true);
  });

  test("imports null optional and defaulted fields as absent or default and keeps valid values", async () => {
    const minimal = workspace("wks_null_optionals");
    // Set the populated optional fields on a plain object after construction so the test input
    // and expectation do not pass those fields through the schema under test.
    const populated = {
      ...workspace("wks_populated"),
      parentWorkspaceId: minimal.workspaceId,
      head: "abc123",
      worktreeManagerPluginId: "plugin.worktree",
      labels: ["Billing"],
      untrustedSource: {
        kind: "change_request" as const,
        forge: "github",
        number: 42,
        headRepository: "fork/repo",
      },
      isPaseoOwnedWorktree: true,
      isPaseoOwnedDirectory: false,
      metadata: { note: "keep" },
      background: true,
    };
    writeLegacy(v2Path, [{ ...minimal, ...NULL_OPTIONAL_WORKSPACE_FIELDS }, populated]);

    await open().initialize();

    expect(await open().listAll()).toEqual([minimal, populated]);
    const stored = JSON.parse(
      database.read(
        (sql) =>
          sql.get<{ record_json: string }>(
            "SELECT record_json FROM workspaces WHERE workspace_id = ?",
            minimal.workspaceId,
          )?.record_json ?? "null",
      ),
    ) as Record<string, unknown>;
    expect(stored).toMatchObject({
      workspaceId: minimal.workspaceId,
      isPaseoOwnedWorktree: false,
      isPaseoOwnedDirectory: false,
      metadata: {},
      background: false,
    });
    expect(stored).not.toHaveProperty("parentWorkspaceId");
    expect(stored).not.toHaveProperty("head");
    expect(stored).not.toHaveProperty("worktreeManagerPluginId");
    expect(stored).not.toHaveProperty("labels");
    expect(stored).not.toHaveProperty("untrustedSource");
  });

  test("imports the v1 file when optional fields are null", async () => {
    const minimal = workspace("wks_v1_null_parent");
    writeLegacy(v1Path, [{ ...minimal, parentWorkspaceId: null }]);

    await open().initialize();

    expect(await open().listAll()).toEqual([minimal]);
  });

  test("imports the v2 file once, backs up both files and leaves a tombstone", async () => {
    const v2 = writeLegacy(v2Path, [active, archived]);
    const v1 = writeLegacy(v1Path, [workspace("wks_stale")]);
    const registry = open();
    expect(await registry.hasPersistedState()).toBe(true);

    await registry.initialize();

    expect(await registry.listAll()).toEqual([active, archived]);
    expect(ids(await registry.listActive())).toEqual(["wks_active"]);
    expect(read(`${v2Path}.migrated`)).toBe(v2);
    expect(read(`${v1Path}.migrated`)).toBe(v1);
    expect(existsSync(v1Path)).toBe(false);
    expectTombstone("workspaces.v2.json.migrated");
  });

  test("never reads the files again", async () => {
    writeLegacy(v2Path, [active]);
    await open().upsert(workspace("wks_new"));
    writeLegacy(v2Path, "{not json");

    const restarted = open();

    expect(ids(await restarted.listAll())).toEqual(["wks_active", "wks_new"]);
    expect(read(v2Path)).toBe("{not json");
  });

  test("imports the v1 file when a home has no v2 file", async () => {
    const v1 = writeLegacy(v1Path, [active, archived]);

    const registry = open();
    await registry.initialize();

    expect(await registry.listAll()).toEqual([active, archived]);
    expect(read(`${v1Path}.migrated`)).toBe(v1);
    expectTombstone("workspaces.json.migrated");
  });

  test("an empty v2 file is authoritative and does not fall back to v1", async () => {
    writeLegacy(v2Path, "[]");
    writeLegacy(v1Path, [active]);

    const registry = open();
    await registry.initialize();

    expect(await registry.listAll()).toEqual([]);
    expect(await registry.hasPersistedState()).toBe(true);
    expectTombstone("workspaces.v2.json.migrated");
  });

  test.each([
    ["is not JSON", "{not json"],
    ["is not a list", JSON.stringify({ workspaceId: "wks_1" })],
    ["has a record that fails validation", JSON.stringify([{ workspaceId: "wks_1" }])],
    ["has a non-string parentWorkspaceId", JSON.stringify([{ ...active, parentWorkspaceId: 123 }])],
    [
      "has an empty worktreeManagerPluginId",
      JSON.stringify([{ ...active, worktreeManagerPluginId: "" }]),
    ],
    [
      "has a malformed untrustedSource",
      JSON.stringify([{ ...active, untrustedSource: { kind: "other" } }]),
    ],
    ["has a non-object metadata", JSON.stringify([{ ...active, metadata: "bad" }])],
  ])("an invalid v2 file that %s fails loudly and is left alone", async (_name, content) => {
    writeLegacy(v2Path, content);
    const v1 = writeLegacy(v1Path, [active]);
    const registry = open();

    await expect(registry.initialize()).rejects.toMatchObject({
      name: "WorkspaceRegistryStorageError",
      problem: "unreadable",
    });
    await expect(registry.upsert(workspace("wks_new"))).rejects.toBeInstanceOf(
      WorkspaceRegistryStorageError,
    );

    expect(read(v2Path)).toBe(content);
    expect(read(v1Path)).toBe(v1);
  });

  test("an invalid v1 file with no v2 file fails the import and changes nothing", async () => {
    writeLegacy(v1Path, "{not json");

    await expect(open().initialize()).rejects.toMatchObject({
      name: "WorkspaceRegistryStorageError",
      problem: "migration_failed",
    });

    expect(existsSync(v2Path)).toBe(false);
    expect(read(v1Path)).toBe("{not json");
  });

  test("a failed import leaves the files alone and the next load retries it", async () => {
    const v2 = writeLegacy(v2Path, [active]);
    let failing = true;
    const registry = open(
      interceptDatabase(database, {
        beforeWrite: () => {
          if (failing) throw new Error("disk full");
        },
      }),
    );

    const failure = await registry.initialize().catch((error: Error) => error);

    expect(failure).toMatchObject({ problem: "write_failed" });
    // The files hold the only copy, so the message must not offer to remove them.
    expect((failure as Error).message).toContain("Keep them");
    expect((failure as Error).message).not.toMatch(/remove/i);
    expect(read(v2Path)).toBe(v2);
    failing = false;
    await registry.initialize();

    expect(ids(await registry.listAll())).toEqual(["wks_active"]);
    expectTombstone("workspaces.v2.json.migrated");
  });

  /** A daemon that stops right after the import commits, before it touches the files. */
  async function crashAfterImport(): Promise<void> {
    const crashing = open(
      interceptDatabase(database, {
        afterWrite: () => {
          throw new Error("killed");
        },
      }),
    );
    await expect(crashing.initialize()).rejects.toThrow();
  }

  test("finishes the renames a crash interrupted, without importing again", async () => {
    const v2 = writeLegacy(v2Path, [active]);
    const v1 = writeLegacy(v1Path, [archived]);
    await crashAfterImport();
    expect(read(v2Path)).toBe(v2);

    const restarted = open();

    expect(ids(await restarted.listAll())).toEqual(["wks_active"]);
    expect(read(`${v2Path}.migrated`)).toBe(v2);
    expect(read(`${v1Path}.migrated`)).toBe(v1);
    expectTombstone("workspaces.v2.json.migrated");
  });

  test("writes the tombstone a crash interrupted after the rename", async () => {
    const v2 = writeLegacy(v2Path, [active]);
    await crashAfterImport();
    renameSync(v2Path, `${v2Path}.migrated`);

    await open().initialize();

    expect(read(`${v2Path}.migrated`)).toBe(v2);
    expectTombstone("workspaces.v2.json.migrated");
  });

  test("keeps the backup when a crash came after the tombstone", async () => {
    const v2 = writeLegacy(v2Path, [active]);
    await crashAfterImport();
    let marked = false;
    await open(
      interceptDatabase(database, {
        beforeWrite: () => {
          marked = true;
          throw new Error("killed");
        },
      }),
    ).initialize();
    expect(marked).toBe(true);
    const tombstone = read(markerPath);

    await open().initialize();

    expect(read(`${v2Path}.migrated`)).toBe(v2);
    expect(read(markerPath)).toBe(tombstone);
  });

  test("a daemon from before the move finds neither registry after import", async () => {
    writeLegacy(v2Path, [active]);
    await open().initialize();

    await expect(
      loadWorkspaceRecords({ filePath: v2Path, legacyFilePath: v1Path, schema }),
    ).resolves.toEqual({ found: false });
  });

  test.each([
    { migratedToSqlite: true },
    {
      migratedToSqlite: true,
      database: "paseo.db",
      backupFile: "workspaces.v2.json.migrated",
      migratedAt: "2026-12-22T16:31:50.503Z",
      message: "An older version starts only after the backup is copied over this file.",
    },
  ])("moves a Nightly tombstone after retirement: %j", async (marker) => {
    await open().upsert(active);
    rmSync(markerPath);
    writeLegacy(v2Path, marker);

    expect(await open().listAll()).toEqual([active]);
    expect(existsSync(v2Path)).toBe(false);
    expect(JSON.parse(read(markerPath))).toEqual({ ...marker, message: undefined });
  });

  test.each([
    [[active]],
    ["{bad"],
    [{ migratedToSqlite: true, backupFile: null, records: [active] }],
  ])("leaves other v2 contents alone after retirement: %j", async (content) => {
    await open().initialize();
    rmSync(markerPath);
    const raw = writeLegacy(v2Path, content);
    await open().initialize();
    expect(read(v2Path)).toBe(raw);
  });

  test("an unhealed Nightly tombstone also guards a missing database", async () => {
    const raw = writeLegacy(v2Path, { migratedToSqlite: true });
    await expect(open().initialize()).rejects.toMatchObject({ problem: "already_migrated" });
    expect(read(v2Path)).toBe(raw);
  });

  test("a moved home without its paseo.db fails closed and points at the backup", async () => {
    writeLegacy(v2Path, [active]);
    await open().initialize();
    const tombstone = read(markerPath);
    const emptyDatabase = openTestWorkspaceDatabase();

    await expect(open(emptyDatabase).initialize()).rejects.toMatchObject({
      problem: "already_migrated",
      message: expect.stringContaining("workspaces.v2.json.migrated"),
    });

    expect(read(markerPath)).toBe(tombstone);
    emptyDatabase.close();
  });

  async function startWithoutDatabase(): Promise<{ database: DaemonDatabase; message: string }> {
    const replacement = openTestWorkspaceDatabase();
    const failure = await open(replacement)
      .initialize()
      .then(() => null)
      .catch((error: Error) => error);
    expect(failure).toMatchObject({ problem: "already_migrated" });
    return { database: replacement, message: failure!.message };
  }

  test("following the recovery message imports the backup and guards the home again", async () => {
    const v2 = writeLegacy(v2Path, [active]);
    await open().initialize();
    const lost = await startWithoutDatabase();

    expect(lost.message).toContain(markerPath);
    copyFileSync(`${v2Path}.migrated`, v2Path);
    rmSync(markerPath);
    const recovered = open(lost.database);

    expect(await recovered.listAll()).toEqual([active]);
    expectTombstone("workspaces.v2.json.migrated-2");
    expect(read(`${v2Path}.migrated`)).toBe(v2);
    expect(read(`${v2Path}.migrated-2`)).toBe(v2);
    lost.database.close();
  });

  test("the recovery message names the backup a v1 home actually has", async () => {
    writeLegacy(v1Path, [active]);
    await open().initialize();

    const lost = await startWithoutDatabase();

    expect(lost.message).toContain(`copy ${v1Path}.migrated over ${v2Path}`);
    lost.database.close();
  });

  test("the recovery message of a fresh home offers no backup", async () => {
    await open().initialize();

    const lost = await startWithoutDatabase();

    expect(lost.message).not.toContain(".migrated");
    lost.database.close();
  });

  test("a dev home seeded from a moved home loads its workspaces", async () => {
    const source = openTestWorkspaceDatabase(path.join(home, "paseo.db"));
    writeLegacy(v2Path, [active, archived]);
    await open(source).initialize();
    await open(source).upsert(workspace("wks_new"));
    const target = path.join(home, "seeded");

    seedPaseoHome(home, target);

    const seeded = createTestWorkspaceRegistry({ paseoHome: target, database });
    expect(ids(await seeded.listAll())).toEqual(["wks_active", "wks_archived", "wks_new"]);
    source.close();
  });

  test("listMetadataByIds and listWorkspaceIdsByFilter read only SQLite columns without touching record_json", async () => {
    const queries: RecordedQuery[] = [];
    const observedDb = interceptDatabase(database, { onQuery: (query) => queries.push(query) });
    const registry = createTestWorkspaceRegistry({ paseoHome: home, database: observedDb });
    await registry.initialize();

    const base = {
      cwd: path.join(home, "repo"),
      kind: "local_checkout" as const,
      displayName: "main",
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
    };

    await registry.upsert(
      createPersistedWorkspaceRecord({
        ...base,
        workspaceId: "wks_p1_active",
        projectId: "proj-1",
        background: false,
      }),
    );
    await registry.upsert(
      createPersistedWorkspaceRecord({
        ...base,
        workspaceId: "wks_p1_bg_archived",
        projectId: "proj-1",
        background: true,
        archivedAt: "2026-03-02T00:00:00.000Z",
      }),
    );
    await registry.upsert(
      createPersistedWorkspaceRecord({
        ...base,
        workspaceId: "wks_p2_archived",
        projectId: "proj-2",
        background: false,
        archivedAt: "2026-03-03T00:00:00.000Z",
      }),
    );
    await registry.upsert(
      createPersistedWorkspaceRecord({
        ...base,
        workspaceId: "wks_projectless_bg",
        projectId: null,
        background: true,
      }),
    );

    // listMetadataByIds: empty input issues zero SQL
    queries.length = 0;
    expect(await registry.listMetadataByIds([])).toEqual(new Map());
    expect(queries).toHaveLength(0);

    // listMetadataByIds: active + archived + missing + duplicate IDs, zero record_json reads
    queries.length = 0;
    const metadata = await registry.listMetadataByIds([
      "wks_p1_active",
      "wks_p1_bg_archived",
      "wks_p2_archived",
      "wks_p1_bg_archived",
      "wks_missing",
    ]);
    expect(metadata).toEqual(
      new Map([
        [
          "wks_p1_active",
          {
            workspaceId: "wks_p1_active",
            projectId: "proj-1",
            background: false,
            archivedAt: null,
          },
        ],
        [
          "wks_p1_bg_archived",
          {
            workspaceId: "wks_p1_bg_archived",
            projectId: "proj-1",
            background: true,
            archivedAt: "2026-03-02T00:00:00.000Z",
          },
        ],
        [
          "wks_p2_archived",
          {
            workspaceId: "wks_p2_archived",
            projectId: "proj-2",
            background: false,
            archivedAt: "2026-03-03T00:00:00.000Z",
          },
        ],
      ]),
    );
    expect(queries).toHaveLength(1);
    expect(queries.map((q) => q.sql).join("\n")).not.toContain("record_json");

    // listWorkspaceIdsByFilter: projectIds, backgroundOnly, projectlessOnly, combinations, zero record_json reads
    queries.length = 0;
    expect((await registry.listWorkspaceIdsByFilter({ projectIds: ["proj-1"] })).sort()).toEqual([
      "wks_p1_active",
      "wks_p1_bg_archived",
    ]);
    expect(
      (
        await registry.listWorkspaceIdsByFilter({ projectIds: ["proj-1"], backgroundOnly: true })
      ).sort(),
    ).toEqual(["wks_p1_bg_archived"]);
    expect((await registry.listWorkspaceIdsByFilter({ backgroundOnly: true })).sort()).toEqual([
      "wks_p1_bg_archived",
      "wks_projectless_bg",
    ]);
    expect((await registry.listWorkspaceIdsByFilter({ projectlessOnly: true })).sort()).toEqual([
      "wks_projectless_bg",
    ]);
    expect(await registry.listWorkspaceIdsByFilter({ projectIds: [] })).toEqual([]);
    expect(
      await registry.listWorkspaceIdsByFilter({ projectIds: ["proj-1"], projectlessOnly: true }),
    ).toEqual([]);
    expect((await registry.listWorkspaceIdsByFilter({})).sort()).toEqual([
      "wks_p1_active",
      "wks_p1_bg_archived",
      "wks_p2_archived",
      "wks_projectless_bg",
    ]);
    expect(queries.length).toBeGreaterThan(0);
    expect(queries.map((q) => q.sql).join("\n")).not.toContain("record_json");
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

    const parsedWorkspace = parsePersistedWorkspaceRecord({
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
    expect(parsedWorkspace).toEqual({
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
    expect("unknownWorkspaceField" in parsedWorkspace).toBe(false);
    expect("extraSourceField" in (parsedWorkspace.untrustedSource ?? {})).toBe(false);
    expect("parentWorkspaceId" in parsedWorkspace).toBe(false);
    expect("labels" in parsedWorkspace).toBe(false);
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
