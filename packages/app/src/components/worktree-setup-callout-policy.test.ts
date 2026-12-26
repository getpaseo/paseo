import { describe, expect, it } from "vitest";
import {
  buildWorktreeSetupCalloutPolicy,
  isPaseoOwnedWorktreeWorkspace,
  selectActiveGitWorkspaceProject,
  shouldShowWorktreeSetupCallout,
} from "./worktree-setup-callout-policy";

describe("isPaseoOwnedWorktreeWorkspace", () => {
  it("recognizes Paseo-owned worktrees from live gitRuntime or persisted worktreeSlug", () => {
    expect(
      isPaseoOwnedWorktreeWorkspace({
        gitRuntime: { isPaseoOwnedWorktree: true },
      }),
    ).toBe(true);
    expect(
      isPaseoOwnedWorktreeWorkspace({
        worktreeSlug: "feat-demo",
      }),
    ).toBe(true);
  });

  it("excludes local checkouts, external git worktrees, and live non-Paseo overrides", () => {
    expect(isPaseoOwnedWorktreeWorkspace({})).toBe(false);
    expect(
      isPaseoOwnedWorktreeWorkspace({
        worktreeSlug: "   ",
      }),
    ).toBe(false);
    expect(
      isPaseoOwnedWorktreeWorkspace({
        gitRuntime: { isPaseoOwnedWorktree: false },
      }),
    ).toBe(false);
    expect(
      isPaseoOwnedWorktreeWorkspace({
        worktreeSlug: "stale-slug",
        gitRuntime: { isPaseoOwnedWorktree: false },
      }),
    ).toBe(false);
  });
});

describe("selectActiveGitWorkspaceProject", () => {
  it("selects the host-local project id for a Paseo-owned git worktree", () => {
    expect(
      selectActiveGitWorkspaceProject("server-1", {
        projectId: "prj_local",
        projectKind: "git",
        projectRootPath: "/repo/project",
        workspaceKind: "worktree",
        worktreeSlug: "feat-demo",
        gitRuntime: { isPaseoOwnedWorktree: true },
      }),
    ).toEqual({
      serverId: "server-1",
      projectId: "prj_local",
      repoRoot: "/repo/project",
    });
  });

  it("ignores local checkouts and external git worktree add workspaces", () => {
    expect(
      selectActiveGitWorkspaceProject("server-1", {
        projectId: "prj_local",
        projectKind: "git",
        projectRootPath: "/repo/project",
        workspaceKind: "local_checkout",
      }),
    ).toBeNull();
    expect(
      selectActiveGitWorkspaceProject("server-1", {
        projectId: "prj_local",
        projectKind: "git",
        projectRootPath: "/repo/project",
        workspaceKind: "worktree",
        gitRuntime: { isPaseoOwnedWorktree: false },
      }),
    ).toBeNull();
  });

  it("ignores non-git workspaces and blank coordinates", () => {
    expect(
      selectActiveGitWorkspaceProject("server-1", {
        projectId: "project",
        projectKind: "directory",
        projectRootPath: "/repo",
        worktreeSlug: "feat-demo",
      }),
    ).toBeNull();
    expect(
      selectActiveGitWorkspaceProject("server-1", {
        projectId: "   ",
        projectKind: "git",
        projectRootPath: "/repo",
        gitRuntime: { isPaseoOwnedWorktree: true },
      }),
    ).toBeNull();
  });

  it("ignores a workspace that belongs to no project", () => {
    expect(
      selectActiveGitWorkspaceProject("server-1", {
        projectId: null,
        projectKind: null,
        projectRootPath: null,
        gitRuntime: { isPaseoOwnedWorktree: true },
      }),
    ).toBeNull();
  });
});

describe("shouldShowWorktreeSetupCallout", () => {
  it("shows only after a successful config read with no setup command", () => {
    expect(shouldShowWorktreeSetupCallout({ ok: true, config: {} })).toBe(true);
    expect(
      shouldShowWorktreeSetupCallout({ ok: true, config: { worktree: { setup: "npm i" } } }),
    ).toBe(false);
    expect(shouldShowWorktreeSetupCallout({ ok: false })).toBe(false);
  });
});

describe("buildWorktreeSetupCalloutPolicy", () => {
  it("routes by server id and project id", () => {
    expect(
      buildWorktreeSetupCalloutPolicy({
        serverId: "server-1",
        projectId: "prj_local",
        repoRoot: "/repo/project",
      }),
    ).toMatchObject({
      id: "worktree-setup-missing:server-1:prj_local",
      projectSettingsRoute: "/settings/hosts/server-1/projects/prj_local",
      testID: "worktree-setup-callout-prj_local",
    });
  });
});
