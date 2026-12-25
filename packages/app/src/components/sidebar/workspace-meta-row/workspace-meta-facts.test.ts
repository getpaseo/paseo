import { describe, expect, it } from "vitest";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import { selectWorkspaceMetaFacts } from "./workspace-meta-facts";

function workspace(overrides: Partial<WorkspaceDescriptor> = {}): WorkspaceDescriptor {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id: "ws-1",
    projectId: "remote:github.com/acme/app",
    projectDisplayName: "acme/app",
    projectCustomName: null,
    projectRootPath: "/work/app",
    workspaceDirectory: "/work/app",
    projectKind: "git",
    workspaceKind: "worktree",
    name: "shell-layout-phase-2",
    status: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
    ...overrides,
  };
}

describe("selectWorkspaceMetaFacts", () => {
  it("reads branch, project and change request off the descriptor", () => {
    const facts = selectWorkspaceMetaFacts(
      workspace({
        gitRuntime: { currentBranch: " shell-layout-phase-2 " },
        forge: "github",
        githubRuntime: {
          featuresEnabled: true,
          pullRequest: {
            url: "https://github.com/acme/app/pull/12514",
            title: "Phase 2",
            state: "open",
            baseRefName: "main",
            headRefName: "shell-layout-phase-2",
            isMerged: false,
            checksStatus: "success",
          },
        } as WorkspaceDescriptor["githubRuntime"],
      }),
    );
    expect(facts).toMatchObject({
      projectId: "remote:github.com/acme/app",
      projectName: "acme/app",
      workspaceName: "shell-layout-phase-2",
      currentBranch: "shell-layout-phase-2",
      prHint: { number: 12514, state: "open", forge: "github" },
    });
  });

  it("prefers the project's custom name", () => {
    expect(selectWorkspaceMetaFacts(workspace({ projectCustomName: "App" })).projectName).toBe(
      "App",
    );
  });

  it("has no branch for a detached head or a folder that is not a git repository", () => {
    expect(
      selectWorkspaceMetaFacts(
        workspace({ branch: "stale-persisted", gitRuntime: { currentBranch: "HEAD" } }),
      ).currentBranch,
    ).toBeNull();
    expect(
      selectWorkspaceMetaFacts(
        workspace({ branch: "stale-persisted", gitRuntime: { currentBranch: null } }),
      ).currentBranch,
    ).toBeNull();
    expect(selectWorkspaceMetaFacts(workspace()).currentBranch).toBeNull();
  });

  it("falls back to persisted workspace.branch when live gitRuntime is absent", () => {
    expect(
      selectWorkspaceMetaFacts(workspace({ branch: " feature/cold-start ", gitRuntime: undefined }))
        .currentBranch,
    ).toBe("feature/cold-start");
  });

  it("reports no diff when nothing changed, so callers never draw +0 -0", () => {
    expect(selectWorkspaceMetaFacts(workspace({ diffStat: null })).diffStat).toBeNull();
    expect(
      selectWorkspaceMetaFacts(workspace({ diffStat: { additions: 0, deletions: 0 } })).diffStat,
    ).toBeNull();
    expect(
      selectWorkspaceMetaFacts(workspace({ diffStat: { additions: 3, deletions: 0 } })).diffStat,
    ).toEqual({ additions: 3, deletions: 0 });
  });
});
