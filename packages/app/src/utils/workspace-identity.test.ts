import { describe, expect, it } from "vitest";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import {
  createWorkspaceMapKeyResolver,
  normalizeWorkspacePath,
  resolveWorkspaceMapKeyByIdentity,
  resolveWorkspaceRouteId,
} from "./workspace-identity";

function createWorkspace(
  input: Partial<WorkspaceDescriptor> & Pick<WorkspaceDescriptor, "id">,
): WorkspaceDescriptor {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id: input.id,
    projectId: input.projectId ?? "project-1",
    projectDisplayName: input.projectDisplayName ?? "Project",
    projectRootPath: input.projectRootPath ?? "/repo",
    workspaceDirectory: input.workspaceDirectory ?? "/repo",
    projectKind: input.projectKind ?? "git",
    workspaceKind: input.workspaceKind ?? "checkout",
    name: input.name ?? "main",
    status: input.status ?? "running",
    archivingAt: input.archivingAt ?? null,
    statusEnteredAt: null,
    diffStat: input.diffStat ?? null,
    scripts: input.scripts ?? [],
  };
}

describe("normalizeWorkspacePath", () => {
  it("normalizes Windows separators, drive-letter casing, and trailing slashes", () => {
    expect(normalizeWorkspacePath("f:\\repo")).toBe("F:/repo");
    expect(normalizeWorkspacePath("f:/repo")).toBe("F:/repo");
    expect(normalizeWorkspacePath("F:\\repo")).toBe("F:/repo");
    expect(normalizeWorkspacePath("F:\\repo\\")).toBe("F:/repo");
    expect(normalizeWorkspacePath("f:/repo///")).toBe("F:/repo");
    expect(normalizeWorkspacePath("\\\\?\\f:\\repo\\")).toBe("F:/repo");
  });

  it("preserves Windows drive roots instead of stripping to a relative drive", () => {
    expect(normalizeWorkspacePath("C:\\")).toBe("C:/");
    expect(normalizeWorkspacePath("C:/")).toBe("C:/");
    expect(normalizeWorkspacePath("c:\\")).toBe("C:/");
    expect(normalizeWorkspacePath("c:///")).toBe("C:/");
    expect(normalizeWorkspacePath("\\\\?\\c:\\")).toBe("C:/");
  });

  it("normalizes UNC paths while preserving share identity", () => {
    expect(normalizeWorkspacePath("\\\\server\\share")).toBe("//server/share");
    expect(normalizeWorkspacePath("\\\\server\\share\\")).toBe("//server/share");
    expect(normalizeWorkspacePath("//server/share/")).toBe("//server/share");
    expect(normalizeWorkspacePath("\\\\server\\share\\repo\\")).toBe("//server/share/repo");
    expect(normalizeWorkspacePath("\\\\?\\UNC\\server\\share\\repo\\")).toBe("//server/share/repo");
  });

  it("preserves distinct worktrees and POSIX case sensitivity", () => {
    expect(normalizeWorkspacePath("F:\\repo\\.paseo\\worktrees\\feat-a\\")).toBe(
      "F:/repo/.paseo/worktrees/feat-a",
    );
    expect(normalizeWorkspacePath("f:\\repo\\.paseo\\worktrees\\feat-b")).toBe(
      "F:/repo/.paseo/worktrees/feat-b",
    );
    expect(normalizeWorkspacePath("/Repo/App/")).toBe("/Repo/App");
    expect(normalizeWorkspacePath("/repo/app/")).toBe("/repo/app");
    expect(normalizeWorkspacePath("/work/team\\repo/")).toBe("/work/team\\repo");
    expect(normalizeWorkspacePath("/work/team/repo/")).toBe("/work/team/repo");
    expect(normalizeWorkspacePath("/")).toBe("/");
    expect(normalizeWorkspacePath("/repo ")).toBe("/repo ");
  });
});

describe("resolveWorkspaceRouteId", () => {
  it("trims route workspace ids without path normalization", () => {
    expect(resolveWorkspaceRouteId({ routeWorkspaceId: "  C:\\tmp\\repo\\  " })).toBe(
      "C:\\tmp\\repo\\",
    );
  });

  it("returns null for empty values", () => {
    expect(resolveWorkspaceRouteId({ routeWorkspaceId: "   " })).toBeNull();
  });
});

describe("resolveWorkspaceMapKeyByIdentity", () => {
  it("returns the existing map key when the identity already matches a key", () => {
    const workspaces = new Map<string, WorkspaceDescriptor>([
      [
        "workspace-1",
        createWorkspace({
          id: "workspace-1",
          workspaceDirectory: "/repo/.paseo/worktrees/feature",
        }),
      ],
    ]);

    expect(
      resolveWorkspaceMapKeyByIdentity({
        workspaces,
        workspaceId: "workspace-1",
      }),
    ).toBe("workspace-1");
  });

  it("does not resolve workspace directories when an id is required", () => {
    const workspaces = new Map<string, WorkspaceDescriptor>([
      [
        "workspace-1",
        createWorkspace({
          id: "workspace-1",
          workspaceDirectory: "C:\\repo\\feature\\",
        }),
      ],
    ]);

    expect(
      resolveWorkspaceMapKeyByIdentity({
        workspaces,
        workspaceId: "C:/repo/feature",
      }),
    ).toBeNull();
  });
});

it("batch lookup matches point lookup for canonical keys and legacy aliases", () => {
  const workspaces = new Map([
    ["legacy-first", createWorkspace({ id: " alias " })],
    ["legacy-second", createWorkspace({ id: "alias" })],
    ["legacy-direct", createWorkspace({ id: "direct" })],
    ["direct", createWorkspace({ id: "direct" })],
  ]);
  const resolve = createWorkspaceMapKeyResolver(workspaces);
  for (const workspaceId of ["alias", " direct ", "missing", "", "alias"]) {
    expect(resolve(workspaceId)).toBe(
      resolveWorkspaceMapKeyByIdentity({ workspaces, workspaceId }),
    );
  }
});
