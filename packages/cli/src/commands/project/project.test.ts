import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveProjectPath, runCreateCommand } from "./create.js";
import { runDeleteCommand } from "./delete.js";
import { createProjectCommand } from "./index.js";
import { runLsCommand } from "./ls.js";
import { runPruneCommand } from "./prune.js";
import { resolveProjectName, runRenameCommand } from "./rename.js";

const project = {
  projectId: "project-1",
  projectDisplayName: "Paseo",
  projectCustomName: null,
  projectRootPath: "/tmp/paseo",
  projectKind: "git" as const,
};
const addProject = vi.fn(async () => ({ project, error: null }));
const listProjects = vi.fn(async () => ({ projects: [project] }));
const renameProject = vi.fn(async (_projectId: string, name: string | null) => ({
  customName: name,
}));
const removeProject = vi.fn(async () => ({ removedWorkspaceIds: ["workspace-1"] }));
const close = vi.fn(async () => undefined);
const pruned = { projectId: "project-2", rootPath: "/tmp/gone" };
const kept = { projectId: "project-3", rootPath: "/tmp/locked", reason: "inaccessible" };
const pruneProjects = vi.fn(async ({ dryRun }: { dryRun?: boolean }) => ({
  removed: dryRun ? [] : [pruned],
  wouldRemove: dryRun ? [pruned] : [],
  skipped: [kept],
}));
const features = { projectPrune: true };
const getLastServerInfoMessage = vi.fn(() => ({ features }));

vi.mock("../../utils/client.js", () => ({
  buildDaemonConnectionCommandError: vi.fn(({ error }: { error: unknown }) => error),
  connectToDaemon: vi.fn(async () => ({
    addProject,
    listProjects,
    renameProject,
    removeProject,
    pruneProjects,
    getLastServerInfoMessage,
    close,
  })),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("project commands", () => {
  it("exposes the complete project lifecycle", () => {
    expect(createProjectCommand().commands.map((command) => command.name())).toEqual([
      "create",
      "ls",
      "rename",
      "delete",
      "prune",
    ]);
  });

  it("creates a project from an absolute directory path", async () => {
    const result = await runCreateCommand(
      "relative/project",
      { daemonTarget: { kind: "instance", home: "/tmp/project-test" } },
      {} as never,
    );

    expect(addProject).toHaveBeenCalledWith(path.resolve("relative/project"));
    expect(result.data).toEqual({
      projectId: "project-1",
      name: "Paseo",
      kind: "git",
      path: "/tmp/paseo",
    });
    expect(close).toHaveBeenCalled();
  });

  it("resolves paths locally and leaves daemon-owned paths unchanged", () => {
    expect(resolveProjectPath({ cwd: "/home/user", pathArg: "repo" })).toBe(
      path.resolve("/home/user/repo"),
    );
    expect(resolveProjectPath({ cwd: "/home/user" })).toBe(path.resolve("/home/user"));
    expect(
      resolveProjectPath({ cwd: "/home/user", pathArg: "/srv/repo", daemonTarget: "host:6767" }),
    ).toBe("/srv/repo");
    expect(
      resolveProjectPath({ cwd: "/home/user", pathArg: "~/repo", daemonTarget: "host:6767" }),
    ).toBe("~/repo");
  });

  it("requires a daemon-owned path for an explicit target", () => {
    expect(() => resolveProjectPath({ cwd: "/home/user", daemonTarget: "host:6767" })).toThrow();
  });

  it("lists projects", async () => {
    const result = await runLsCommand(
      { daemonTarget: { kind: "instance", home: "/tmp/project-test" } },
      {} as never,
    );

    expect(listProjects).toHaveBeenCalled();
    expect(result.data).toHaveLength(1);
    expect(result.data[0]?.projectId).toBe("project-1");
  });

  it("renames and resets a project", async () => {
    expect(resolveProjectName({ name: "  New name  " })).toBe("New name");
    expect(resolveProjectName({ reset: true })).toBeNull();

    const result = await runRenameCommand(
      "project-1",
      "  New name  ",
      { daemonTarget: { kind: "instance", home: "/tmp/project-test" } },
      {} as never,
    );
    expect(renameProject).toHaveBeenCalledWith("project-1", "New name");
    expect(result.data).toEqual({ projectId: "project-1", name: "New name" });
  });

  it("rejects an empty project name", () => {
    expect(() => resolveProjectName({ name: "  " })).toThrow();
  });

  it("reports removed projects, or those a dry run would remove", async () => {
    const options = { daemonTarget: { kind: "instance" as const, home: "/tmp/project-test" } };

    const applied = await runPruneCommand(options, {} as never);
    const previewed = await runPruneCommand({ ...options, dryRun: true }, {} as never);

    expect(pruneProjects).toHaveBeenNthCalledWith(1, { dryRun: false });
    expect(applied.data).toEqual({ removed: [pruned], skipped: [kept] });
    expect(previewed.data).toEqual({ wouldRemove: [pruned], skipped: [kept] });
  });

  it("asks for a host update before pruning on an older daemon", async () => {
    getLastServerInfoMessage.mockReturnValueOnce({ features: { projectPrune: false } });

    await expect(
      runPruneCommand(
        { daemonTarget: { kind: "instance", home: "/tmp/project-test" } },
        {} as never,
      ),
    ).rejects.toMatchObject({ code: "DAEMON_UPDATE_REQUIRED" });
    expect(pruneProjects).not.toHaveBeenCalled();
  });

  it("deletes a project", async () => {
    const result = await runDeleteCommand(
      "project-1",
      { daemonTarget: { kind: "instance", home: "/tmp/project-test" } },
      {} as never,
    );

    expect(removeProject).toHaveBeenCalledWith("project-1");
    expect(result.data).toEqual({
      projectId: "project-1",
      removedWorkspaceIds: ["workspace-1"],
    });
  });
});
