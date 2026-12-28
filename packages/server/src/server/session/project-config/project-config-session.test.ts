import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, test, vi } from "vitest";
import pino from "pino";
import { ProjectConfigSession, type ProjectConfigSessionHost } from "./project-config-session.js";
import { statPaseoConfigPath } from "../../../utils/paseo-config-file.js";
import { createTestProjectConfigStore } from "../../../test-utils/project-config-store.js";
import type { PersistedProjectRecord } from "../../workspace-registry.js";
import type { SessionOutboundMessage } from "../../messages.js";
import { startGitCommandMetrics, stopGitCommandMetrics } from "../../../utils/run-git-command.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "project-config-session-test-")));
  tempDirs.push(root);
  return root;
}

function projectRecord(rootPath: string, archivedAt: string | null = null): PersistedProjectRecord {
  return {
    projectId: `project:${rootPath}`,
    rootPath,
    kind: "git",
    displayName: "Project",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt,
  };
}

function makeSubsystem(
  records: PersistedProjectRecord[],
  options: { onProjectConfigWritten?: (projectId: string) => Promise<void> } = {},
) {
  const emitted: SessionOutboundMessage[] = [];
  const host: ProjectConfigSessionHost = { emit: (msg) => emitted.push(msg) };
  const subsystem = new ProjectConfigSession({
    host,
    projectRegistry: { list: async () => records },
    projectConfigStore: createTestProjectConfigStore(),
    onProjectConfigWritten: options.onProjectConfigWritten,
    logger: pino({ level: "silent" }),
  });
  return { subsystem, emitted };
}

describe("ProjectConfigSession", () => {
  test("read reports when the saved worktree setup differs from HEAD", async () => {
    const repoRoot = makeRoot();
    execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot });
    execFileSync("git", ["config", "user.email", "test@test.com"], { cwd: repoRoot });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoRoot });
    writeFileSync(join(repoRoot, "paseo.json"), JSON.stringify({ worktree: { setup: "npm ci" } }));
    execFileSync("git", ["add", "paseo.json"], { cwd: repoRoot });
    execFileSync("git", ["commit", "-m", "add config"], { cwd: repoRoot });
    writeFileSync(
      join(repoRoot, "paseo.json"),
      JSON.stringify({ worktree: { setup: "npm install" } }),
    );
    const { subsystem, emitted } = makeSubsystem([projectRecord(repoRoot)]);

    await subsystem.handleReadProjectConfigRequest({
      type: "read_project_config_request",
      requestId: "read-uncommitted-setup",
      repoRoot,
    });

    expect(emitted).toEqual([
      {
        type: "read_project_config_response",
        payload: expect.objectContaining({
          requestId: "read-uncommitted-setup",
          ok: true,
          hasUncommittedWorktreeSetupChanges: true,
        }),
      },
    ]);
  });

  test("read resolves a known root despite a trailing slash and returns the raw config + revision", async () => {
    const repoRoot = makeRoot();
    writeFileSync(join(repoRoot, "paseo.json"), JSON.stringify({ worktree: { setup: "npm ci" } }));
    const { subsystem, emitted } = makeSubsystem([projectRecord(repoRoot)]);

    await subsystem.handleReadProjectConfigRequest({
      type: "read_project_config_request",
      requestId: "read-1",
      repoRoot: `${repoRoot}/`,
    });

    expect(emitted).toEqual([
      {
        type: "read_project_config_response",
        payload: {
          requestId: "read-1",
          repoRoot,
          ok: true,
          config: { worktree: { setup: "npm ci" } },
          revision: expect.objectContaining({
            mtimeMs: expect.any(Number),
            size: expect.any(Number),
          }),
        },
      },
    ]);
  });

  test("read moves the block size outside the strict service-port object for older clients", async () => {
    const repoRoot = makeRoot();
    writeFileSync(
      join(repoRoot, "paseo.json"),
      JSON.stringify({ worktree: { servicePorts: { range: "20000-50000", blockSize: 100 } } }),
    );
    const { subsystem, emitted } = makeSubsystem([projectRecord(repoRoot)]);

    await subsystem.handleReadProjectConfigRequest({
      type: "read_project_config_request",
      requestId: "read-port-block-size",
      repoRoot,
    });

    expect(emitted).toEqual([
      {
        type: "read_project_config_response",
        payload: expect.objectContaining({
          requestId: "read-port-block-size",
          ok: true,
          config: {
            worktree: { portBlockSize: 100, servicePorts: { range: "20000-50000" } },
          },
        }),
      },
    ]);
  });

  // POSIX-only: creates a directory symlink without Windows privileges.
  test.skipIf(process.platform === "win32")(
    "read resolves a symlink to an active root via realpath",
    async () => {
      const repoRoot = makeRoot();
      writeFileSync(
        join(repoRoot, "paseo.json"),
        JSON.stringify({ worktree: { setup: "npm ci" } }),
      );
      const linkRoot = join(makeRoot(), "link");
      symlinkSync(repoRoot, linkRoot, "dir");
      const { subsystem, emitted } = makeSubsystem([projectRecord(repoRoot)]);

      await subsystem.handleReadProjectConfigRequest({
        type: "read_project_config_request",
        requestId: "read-symlink-1",
        repoRoot: linkRoot,
      });

      expect(emitted).toEqual([
        {
          type: "read_project_config_response",
          payload: {
            requestId: "read-symlink-1",
            repoRoot,
            ok: true,
            config: { worktree: { setup: "npm ci" } },
            revision: expect.objectContaining({
              mtimeMs: expect.any(Number),
              size: expect.any(Number),
            }),
          },
        },
      ]);
    },
  );

  test("read rejects archived and unknown roots with project_not_found", async () => {
    const archivedRoot = makeRoot();
    const unknownRoot = makeRoot();
    const { subsystem, emitted } = makeSubsystem([
      projectRecord(archivedRoot, "2026-01-02T00:00:00.000Z"),
    ]);

    await subsystem.handleReadProjectConfigRequest({
      type: "read_project_config_request",
      requestId: "archived-1",
      repoRoot: archivedRoot,
    });
    await subsystem.handleReadProjectConfigRequest({
      type: "read_project_config_request",
      requestId: "unknown-1",
      repoRoot: unknownRoot,
    });

    expect(emitted).toEqual([
      {
        type: "read_project_config_response",
        payload: {
          requestId: "archived-1",
          repoRoot: archivedRoot,
          ok: false,
          error: { code: "project_not_found" },
        },
      },
      {
        type: "read_project_config_response",
        payload: {
          requestId: "unknown-1",
          repoRoot: unknownRoot,
          ok: false,
          error: { code: "project_not_found" },
        },
      },
    ]);
  });

  test("write round-trips a config to a known root and echoes the new revision", async () => {
    const repoRoot = makeRoot();
    const { subsystem, emitted } = makeSubsystem([projectRecord(repoRoot)]);

    await subsystem.handleWriteProjectConfigRequest({
      type: "write_project_config_request",
      requestId: "write-1",
      repoRoot,
      config: { worktree: { setup: "npm ci" } },
      expectedRevision: null,
    });

    expect(emitted).toEqual([
      {
        type: "write_project_config_response",
        payload: {
          requestId: "write-1",
          repoRoot,
          ok: true,
          config: { worktree: { setup: "npm ci" } },
          revision: expect.objectContaining({
            mtimeMs: expect.any(Number),
            size: expect.any(Number),
          }),
        },
      },
    ]);
  });

  test("refreshes the affected project after a successful write", async () => {
    const repoRoot = makeRoot();
    const project = projectRecord(repoRoot);
    const onProjectConfigWritten = vi.fn(async () => undefined);
    const { subsystem } = makeSubsystem([project], { onProjectConfigWritten });

    await subsystem.handleWriteProjectConfigRequest({
      type: "write_project_config_request",
      requestId: "write-refresh-project",
      repoRoot,
      config: { launches: { dev: { command: "npm run dev" } } },
      expectedRevision: null,
    });

    expect(onProjectConfigWritten).toHaveBeenCalledExactlyOnceWith(project.projectId);
  });

  test.skipIf(process.platform === "win32")(
    "write rejects a symlink when its project becomes archived during resolution",
    async () => {
      const repoRoot = makeRoot();
      const linkRoot = join(makeRoot(), "link");
      symlinkSync(repoRoot, linkRoot, "dir");
      const project = projectRecord(repoRoot);
      const archivedProject: PersistedProjectRecord = {
        ...project,
        archivedAt: "2026-01-02T00:00:00.000Z",
      };
      const emitted: SessionOutboundMessage[] = [];
      const subsystem = new ProjectConfigSession({
        host: { emit: (msg) => emitted.push(msg) },
        projectRegistry: {
          list: vi.fn(async () => [archivedProject]).mockResolvedValueOnce([project]),
        },
        projectConfigStore: createTestProjectConfigStore(),
        logger: pino({ level: "silent" }),
      });

      await subsystem.handleWriteProjectConfigRequest({
        type: "write_project_config_request",
        requestId: "write-archived-alias",
        repoRoot: linkRoot,
        config: { worktree: { setup: "npm ci" } },
        expectedRevision: null,
      });

      expect(emitted).toEqual([
        {
          type: "write_project_config_response",
          payload: {
            requestId: "write-archived-alias",
            repoRoot: linkRoot,
            ok: false,
            error: { code: "project_not_found" },
          },
        },
      ]);
      expect(await statPaseoConfigPath(repoRoot)).toBeNull();
    },
  );

  test("write recomputes the worktree setup commit status", async () => {
    const repoRoot = makeRoot();
    execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot });
    execFileSync("git", ["config", "user.email", "test@test.com"], { cwd: repoRoot });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoRoot });
    writeFileSync(join(repoRoot, "paseo.json"), JSON.stringify({ worktree: { setup: "npm ci" } }));
    execFileSync("git", ["add", "paseo.json"], { cwd: repoRoot });
    execFileSync("git", ["commit", "-m", "add config"], { cwd: repoRoot });
    const { subsystem, emitted } = makeSubsystem([projectRecord(repoRoot)]);

    await subsystem.handleWriteProjectConfigRequest({
      type: "write_project_config_request",
      requestId: "write-uncommitted-setup",
      repoRoot,
      config: { worktree: { setup: "npm install" } },
      expectedRevision: await statPaseoConfigPath(repoRoot),
    });

    expect(emitted).toEqual([
      {
        type: "write_project_config_response",
        payload: expect.objectContaining({
          requestId: "write-uncommitted-setup",
          ok: true,
          hasUncommittedWorktreeSetupChanges: true,
        }),
      },
    ]);
  });

  test("write rejects a stale revision and an unknown root with their inline domain failures", async () => {
    const staleRoot = makeRoot();
    writeFileSync(join(staleRoot, "paseo.json"), JSON.stringify({ worktree: { setup: "old" } }));
    const unknownRoot = makeRoot();
    const { subsystem, emitted } = makeSubsystem([projectRecord(staleRoot)]);

    await subsystem.handleWriteProjectConfigRequest({
      type: "write_project_config_request",
      requestId: "stale-1",
      repoRoot: staleRoot,
      config: { worktree: { setup: "new" } },
      expectedRevision: { mtimeMs: 1, size: 1 },
    });
    await subsystem.handleWriteProjectConfigRequest({
      type: "write_project_config_request",
      requestId: "unknown-write-1",
      repoRoot: unknownRoot,
      config: { worktree: { setup: "new" } },
      expectedRevision: null,
    });

    expect(emitted).toEqual([
      {
        type: "write_project_config_response",
        payload: {
          requestId: "stale-1",
          repoRoot: staleRoot,
          ok: false,
          error: {
            code: "stale_project_config",
            currentRevision: expect.objectContaining({
              mtimeMs: expect.any(Number),
              size: expect.any(Number),
            }),
          },
        },
      },
      {
        type: "write_project_config_response",
        payload: {
          requestId: "unknown-write-1",
          repoRoot: unknownRoot,
          ok: false,
          error: { code: "project_not_found" },
        },
      },
    ]);
  });

  test("read and write avoid redundant projectRegistry.list calls and repeated git spawns", async () => {
    const repoRoot = makeRoot();
    execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot });
    execFileSync("git", ["config", "user.email", "test@test.com"], { cwd: repoRoot });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoRoot });
    writeFileSync(join(repoRoot, "paseo.json"), JSON.stringify({ worktree: { setup: "npm ci" } }));
    execFileSync("git", ["add", "paseo.json"], { cwd: repoRoot });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoRoot });

    let listCount = 0;
    const emitted: SessionOutboundMessage[] = [];
    const subsystem = new ProjectConfigSession({
      host: { emit: (msg) => emitted.push(msg) },
      projectRegistry: {
        list: async () => {
          listCount += 1;
          return [projectRecord(repoRoot)];
        },
      },
      projectConfigStore: createTestProjectConfigStore(),
      logger: pino({ level: "silent" }),
    });

    startGitCommandMetrics();
    await subsystem.handleReadProjectConfigRequest({
      type: "read_project_config_request",
      requestId: "r-first",
      repoRoot,
    });
    const firstGitMetrics = stopGitCommandMetrics();
    expect(listCount).toBe(1);
    expect(firstGitMetrics.commands.length).toBeLessThanOrEqual(1);

    startGitCommandMetrics();
    await subsystem.handleReadProjectConfigRequest({
      type: "read_project_config_request",
      requestId: "r-second",
      repoRoot,
    });
    const secondGitMetrics = stopGitCommandMetrics();
    expect(listCount).toBe(2);
    expect(secondGitMetrics.commands).toHaveLength(0);
    expect(emitted).toHaveLength(2);
  });
});
