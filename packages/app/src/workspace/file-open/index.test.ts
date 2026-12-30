import { describe, expect, it } from "vitest";
import {
  createWorkspaceFileTabTarget,
  normalizeWorkspaceFileLocation,
  resolveWorkspaceFilePaths,
  resolveWorktreeDiffFilePaths,
  resolveWorktreeRepoRelativeFilePath,
  resolveWorktreeScope,
  workspaceFileLocationsEqual,
} from ".";

describe("normalizeWorkspaceFileLocation", () => {
  it("normalizes paths and valid line ranges", () => {
    expect(
      normalizeWorkspaceFileLocation({
        path: "src\\app.ts",
        lineStart: 12.8,
        lineEnd: 20.2,
      }),
    ).toEqual({
      path: "src/app.ts",
      lineStart: 12,
      lineEnd: 20,
    });
  });

  it("drops invalid or backwards line ranges", () => {
    expect(normalizeWorkspaceFileLocation({ path: "src/app.ts", lineStart: -1 })).toEqual({
      path: "src/app.ts",
    });
    expect(
      normalizeWorkspaceFileLocation({ path: "src/app.ts", lineStart: 20, lineEnd: 12 }),
    ).toEqual({
      path: "src/app.ts",
      lineStart: 20,
    });
  });

  it("rejects empty paths", () => {
    expect(normalizeWorkspaceFileLocation({ path: " " })).toBeNull();
  });
});

describe("workspace file tab targets", () => {
  it("keeps file tab identity separate from line selection", () => {
    expect(createWorkspaceFileTabTarget({ path: "src/app.ts", lineStart: 12 })).toEqual({
      kind: "file",
      path: "src/app.ts",
      lineStart: 12,
    });
  });

  it("compares full location equality", () => {
    expect(
      workspaceFileLocationsEqual(
        { path: "src/app.ts", lineStart: 12 },
        { path: "src/app.ts", lineStart: 12 },
      ),
    ).toBe(true);
    expect(
      workspaceFileLocationsEqual(
        { path: "src/app.ts", lineStart: 12 },
        { path: "src/app.ts", lineStart: 13 },
      ),
    ).toBe(false);
  });
});

describe("resolveWorkspaceFilePaths", () => {
  it("joins workspace-relative paths against the workspace root", () => {
    expect(
      resolveWorkspaceFilePaths({ path: "src/app.ts", workspaceRoot: "/Users/me/repo" }),
    ).toEqual({
      absolutePath: "/Users/me/repo/src/app.ts",
      relativePath: "src/app.ts",
    });
  });

  it("derives the relative path for an absolute file inside the workspace", () => {
    expect(
      resolveWorkspaceFilePaths({
        path: "/Users/me/repo/src/app.ts",
        workspaceRoot: "/Users/me/repo",
      }),
    ).toEqual({
      absolutePath: "/Users/me/repo/src/app.ts",
      relativePath: "src/app.ts",
    });
  });

  it("keeps the absolute path but drops the relative path when outside the workspace", () => {
    expect(
      resolveWorkspaceFilePaths({
        path: "/etc/hosts",
        workspaceRoot: "/Users/me/repo",
      }),
    ).toEqual({
      absolutePath: "/etc/hosts",
      relativePath: null,
    });
  });

  it("normalizes Windows separators in the file path", () => {
    expect(
      resolveWorkspaceFilePaths({ path: "src\\app.ts", workspaceRoot: "/Users/me/repo" }),
    ).toEqual({
      absolutePath: "/Users/me/repo/src/app.ts",
      relativePath: "src/app.ts",
    });
  });

  it("normalizes dot segments in workspace-relative paths", () => {
    expect(
      resolveWorkspaceFilePaths({ path: "./src/../app.ts", workspaceRoot: "/Users/me/repo" }),
    ).toEqual({
      absolutePath: "/Users/me/repo/app.ts",
      relativePath: "app.ts",
    });
  });

  it("rejects workspace-relative paths that escape the workspace", () => {
    expect(
      resolveWorkspaceFilePaths({ path: "../outside.ts", workspaceRoot: "/Users/me/repo" }),
    ).toBeNull();
    expect(
      resolveWorkspaceFilePaths({ path: "src/../../outside.ts", workspaceRoot: "/Users/me/repo" }),
    ).toBeNull();
  });

  it("derives the relative path for a Windows absolute file inside the workspace", () => {
    expect(
      resolveWorkspaceFilePaths({
        path: "C:\\Users\\me\\repo\\src\\app.ts",
        workspaceRoot: "C:\\Users\\me\\repo",
      }),
    ).toEqual({
      absolutePath: "C:/Users/me/repo/src/app.ts",
      relativePath: "src/app.ts",
    });
  });

  it("resolves files under a drive-root workspace without doubling the separator", () => {
    expect(resolveWorkspaceFilePaths({ path: "C:/src/app.ts", workspaceRoot: "C:\\" })).toEqual({
      absolutePath: "C:/src/app.ts",
      relativePath: "src/app.ts",
    });
    expect(resolveWorkspaceFilePaths({ path: "src/app.ts", workspaceRoot: "C:\\" })).toEqual({
      absolutePath: "C:/src/app.ts",
      relativePath: "src/app.ts",
    });
  });

  it("resolves files under the POSIX root workspace", () => {
    expect(resolveWorkspaceFilePaths({ path: "/src/app.ts", workspaceRoot: "/" })).toEqual({
      absolutePath: "/src/app.ts",
      relativePath: "src/app.ts",
    });
  });

  it("returns null for home-relative paths that cannot be anchored", () => {
    expect(
      resolveWorkspaceFilePaths({ path: "~/notes.md", workspaceRoot: "/Users/me/repo" }),
    ).toBeNull();
    expect(resolveWorkspaceFilePaths({ path: "~", workspaceRoot: "/Users/me/repo" })).toBeNull();
  });

  it("treats filenames that merely start with ~ as workspace-relative", () => {
    expect(resolveWorkspaceFilePaths({ path: "~env.ts", workspaceRoot: "/Users/me/repo" })).toEqual(
      {
        absolutePath: "/Users/me/repo/~env.ts",
        relativePath: "~env.ts",
      },
    );
  });

  it("matches Windows workspace paths case-insensitively", () => {
    expect(
      resolveWorkspaceFilePaths({
        path: "C:\\Users\\Me\\Repo\\src\\app.ts",
        workspaceRoot: "c:\\users\\me\\repo",
      }),
    ).toEqual({
      absolutePath: "C:/Users/Me/Repo/src/app.ts",
      relativePath: "src/app.ts",
    });
  });

  it("treats a case-only difference from the Windows root as the root itself", () => {
    expect(
      resolveWorkspaceFilePaths({
        path: "C:\\Users\\Me\\Repo",
        workspaceRoot: "c:\\users\\me\\repo",
      }),
    ).toBeNull();
  });

  it("returns null when the workspace root is not absolute", () => {
    expect(resolveWorkspaceFilePaths({ path: "src/app.ts", workspaceRoot: "repo" })).toBeNull();
  });

  it("returns null when the resolved file equals the workspace root", () => {
    expect(
      resolveWorkspaceFilePaths({ path: "/Users/me/repo", workspaceRoot: "/Users/me/repo" }),
    ).toBeNull();
  });
});

describe("resolveWorktreeScope", () => {
  it("normalizes non-git checkout status consistently and computes fileRoot once", () => {
    expect(
      resolveWorktreeScope({
        cwd: " /repo/packages/app ",
        checkoutStatus: {
          isGit: false,
          repoRoot: "/repo",
          worktreeRelativeCwd: "packages/app",
        },
      }),
    ).toEqual({
      cwd: "/repo/packages/app",
      repoRoot: null,
      fileRoot: "/repo/packages/app",
      worktreeRelativeCwd: undefined,
    });

    expect(
      resolveWorktreeScope({
        cwd: "/symlink/packages/app",
        checkoutStatus: {
          isGit: true,
          repoRoot: " /real-repo ",
          worktreeRelativeCwd: "packages/app",
        },
      }),
    ).toEqual({
      cwd: "/symlink/packages/app",
      repoRoot: "/real-repo",
      fileRoot: "/real-repo",
      worktreeRelativeCwd: "packages/app",
    });
  });
});

describe("resolveWorktreeDiffFilePaths", () => {
  it("resolves files at the worktree root including through a directory symlink", () => {
    expect(
      resolveWorktreeDiffFilePaths({
        diffPath: "note.txt",
        cwd: "/tmp/symlink-repo",
        repoRoot: "/tmp/real-repo",
        worktreeRelativeCwd: "",
      }),
    ).toEqual({
      repoRelativePath: "note.txt",
      copyRelativePath: "note.txt",
      workspaceTarget: "note.txt",
    });
  });

  it("strips the project prefix for inside-project targets and copies project-relative inside, repo-relative outside", () => {
    const scope = {
      cwd: "/tmp/symlink-repo/packages/app",
      repoRoot: "/tmp/real-repo",
      worktreeRelativeCwd: "packages/app",
    };

    expect(
      resolveWorktreeDiffFilePaths({
        diffPath: "packages/app/src/index.ts",
        ...scope,
      }),
    ).toEqual({
      repoRelativePath: "packages/app/src/index.ts",
      copyRelativePath: "src/index.ts",
      workspaceTarget: "src/index.ts",
    });

    expect(
      resolveWorktreeDiffFilePaths({
        diffPath: "packages/app-legacy/index.ts",
        ...scope,
      }),
    ).toEqual({
      repoRelativePath: "packages/app-legacy/index.ts",
      copyRelativePath: "packages/app-legacy/index.ts",
      workspaceTarget: "/tmp/real-repo/packages/app-legacy/index.ts",
    });

    expect(
      resolveWorktreeDiffFilePaths({
        diffPath: "README.md",
        ...scope,
      }),
    ).toEqual({
      repoRelativePath: "README.md",
      copyRelativePath: "README.md",
      workspaceTarget: "/tmp/real-repo/README.md",
    });
  });

  it("handles outside-worktree cwd (null) and Windows case variations", () => {
    expect(
      resolveWorktreeDiffFilePaths({
        diffPath: "src/index.ts",
        cwd: "/other/dir",
        repoRoot: "/real/repo",
        worktreeRelativeCwd: null,
      }),
    ).toEqual({
      repoRelativePath: "src/index.ts",
      copyRelativePath: "src/index.ts",
      workspaceTarget: "/real/repo/src/index.ts",
    });

    expect(
      resolveWorktreeDiffFilePaths({
        diffPath: "Packages/App/src/index.ts",
        cwd: "c:\\repo\\packages\\app",
        repoRoot: "C:\\Repo",
        worktreeRelativeCwd: "packages/app",
      }),
    ).toEqual({
      repoRelativePath: "Packages/App/src/index.ts",
      copyRelativePath: "src/index.ts",
      workspaceTarget: "src/index.ts",
    });
  });

  it("falls back gracefully when worktreeRelativeCwd is undefined on older daemons, including symlinked roots", () => {
    expect(
      resolveWorktreeDiffFilePaths({
        diffPath: "packages/app/src/index.ts",
        cwd: "/repo/packages/app",
        repoRoot: "/repo",
        worktreeRelativeCwd: undefined,
      }),
    ).toEqual({
      repoRelativePath: "packages/app/src/index.ts",
      copyRelativePath: "src/index.ts",
      workspaceTarget: "src/index.ts",
    });

    expect(
      resolveWorktreeDiffFilePaths({
        diffPath: "note.txt",
        cwd: "/symlink/repo",
        repoRoot: "/real/repo",
        worktreeRelativeCwd: undefined,
      }),
    ).toEqual({
      repoRelativePath: "note.txt",
      copyRelativePath: "note.txt",
      workspaceTarget: "note.txt",
    });

    expect(
      resolveWorktreeDiffFilePaths({
        diffPath: "src/index.ts",
        cwd: "/repo",
        repoRoot: null,
        worktreeRelativeCwd: undefined,
      }),
    ).toEqual({
      repoRelativePath: "src/index.ts",
      copyRelativePath: "src/index.ts",
      workspaceTarget: "src/index.ts",
    });
  });
});

describe("resolveWorktreeRepoRelativeFilePath", () => {
  it("prepends worktreeRelativeCwd for workspace-relative files and resolves outside files inside repoRoot", () => {
    const scope = {
      cwd: "/tmp/symlink-repo/packages/app",
      repoRoot: "/tmp/real-repo",
      worktreeRelativeCwd: "packages/app",
    };

    expect(
      resolveWorktreeRepoRelativeFilePath({
        path: "src/index.ts",
        ...scope,
      }),
    ).toBe("packages/app/src/index.ts");

    expect(
      resolveWorktreeRepoRelativeFilePath({
        path: "/tmp/real-repo/README.md",
        ...scope,
      }),
    ).toBe("README.md");

    expect(
      resolveWorktreeRepoRelativeFilePath({
        path: "/tmp/outside.txt",
        ...scope,
      }),
    ).toBeNull();
  });

  it("keeps repo-root paths unchanged through a directory symlink with current and legacy daemons", () => {
    expect(
      resolveWorktreeRepoRelativeFilePath({
        path: "note.txt",
        cwd: "/tmp/symlink-repo",
        repoRoot: "/tmp/real-repo",
        worktreeRelativeCwd: "",
      }),
    ).toBe("note.txt");

    expect(
      resolveWorktreeRepoRelativeFilePath({
        path: "note.txt",
        cwd: "/symlink/repo",
        repoRoot: "/real/repo",
        worktreeRelativeCwd: undefined,
      }),
    ).toBe("note.txt");
  });
});
