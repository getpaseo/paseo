import { describe, expect, test } from "vitest";
import { resolveWorkspaceIsolation } from "./workspace-isolation.js";

describe("resolveWorkspaceIsolation", () => {
  test("returns worktree for worktree workspaces", () => {
    expect(
      resolveWorkspaceIsolation({
        workspaceKind: "worktree",
        projectId: "proj-1",
      }),
    ).toBe("worktree");
  });

  test("returns managed for projectless directory and post-git-init local_checkout workspaces", () => {
    expect(
      resolveWorkspaceIsolation({
        workspaceKind: "directory",
        projectId: null,
      }),
    ).toBe("managed");
    expect(
      resolveWorkspaceIsolation({
        workspaceKind: "local_checkout",
        projectId: null,
      }),
    ).toBe("managed");
    expect(
      resolveWorkspaceIsolation({
        workspaceKind: "local_checkout",
        projectId: "proj-1",
        isPaseoOwnedDirectory: true,
      }),
    ).toBe("managed");
  });

  test("returns local for project-owned directories and checkouts", () => {
    expect(
      resolveWorkspaceIsolation({
        workspaceKind: "directory",
        projectId: "proj-1",
      }),
    ).toBe("local");
    expect(
      resolveWorkspaceIsolation({
        workspaceKind: "local_checkout",
        projectId: "proj-1",
      }),
    ).toBe("local");
    expect(
      resolveWorkspaceIsolation({
        workspaceKind: "checkout",
        projectId: "proj-1",
      }),
    ).toBe("local");
  });
});
