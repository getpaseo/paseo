import { describe, expect, it } from "vitest";
import { planWorkspaceOpenTargets } from "./planner";

const desktopTargets = [
  {
    id: "vscode",
    label: "VS Code",
    kind: "editor" as const,
    icon: { kind: "symbol" as const, name: "terminal" as const },
  },
  {
    id: "finder",
    label: "Finder",
    kind: "file-manager" as const,
    icon: { kind: "symbol" as const, name: "folder" as const },
  },
];

const checkoutStatus = {
  isGit: true,
  remoteUrl: "git@github.com:getpaseo/paseo.git",
  currentBranch: "main",
};

describe("planWorkspaceOpenTargets", () => {
  it("plans editor targets with active-file absolute path and cwd", () => {
    const targets = planWorkspaceOpenTargets({
      workspaceDirectory: "/repo",
      activeFile: { path: "src/app.ts", lineStart: 3, lineEnd: 5 },
      desktopTargets,
      canUseDesktopBridge: true,
      isLocalExecution: true,
    });

    expect(targets[0]).toMatchObject({
      source: "desktop",
      id: "vscode",
      openInput: {
        editorId: "vscode",
        workspacePath: "/repo",
        filePath: "/repo/src/app.ts",
        line: 3,
      },
    });
  });

  it("plans file-manager targets with active-file absolute path and reveal mode", () => {
    const targets = planWorkspaceOpenTargets({
      workspaceDirectory: "/repo",
      activeFile: { path: "src/app.ts" },
      desktopTargets,
      canUseDesktopBridge: true,
      isLocalExecution: true,
    });

    expect(targets[1]).toMatchObject({
      source: "desktop",
      id: "finder",
      openInput: {
        editorId: "finder",
        workspacePath: "/repo",
        filePath: "/repo/src/app.ts",
      },
    });
  });

  it("plans no active file as opening the workspace folder", () => {
    const targets = planWorkspaceOpenTargets({
      workspaceDirectory: "/repo",
      desktopTargets,
      canUseDesktopBridge: true,
      isLocalExecution: true,
    });

    expect(targets[0]).toMatchObject({
      source: "desktop",
      id: "vscode",
      openInput: { editorId: "vscode", workspacePath: "/repo" },
    });
    expect(targets[1]).toMatchObject({
      source: "desktop",
      id: "finder",
      openInput: { editorId: "finder", workspacePath: "/repo" },
    });
  });

  it("plans a nested directory as the editor workspace", () => {
    const targets = planWorkspaceOpenTargets({
      workspaceDirectory: "/specs",
      directoryPath: "repos/sample-android-app",
      desktopTargets: [
        {
          id: "android-studio",
          label: "Android Studio",
          kind: "editor",
          icon: { kind: "symbol", name: "terminal" },
        },
      ],
      canUseDesktopBridge: true,
      isLocalExecution: true,
    });

    expect(targets).toEqual([
      {
        source: "desktop",
        id: "android-studio",
        label: "Android Studio",
        editorId: "android-studio",
        icon: { kind: "symbol", name: "terminal" },
        openInput: {
          editorId: "android-studio",
          workspacePath: "/specs/repos/sample-android-app",
        },
      },
    ]);
  });

  it("passes custom target ids through as strings", () => {
    const targets = planWorkspaceOpenTargets({
      workspaceDirectory: "/repo",
      activeFile: { path: "src/app.ts" },
      desktopTargets: [
        {
          id: "script:open-in-nvim",
          label: "Open in Neovim",
          kind: "editor",
          icon: { kind: "symbol", name: "terminal" },
        },
      ],
      canUseDesktopBridge: true,
      isLocalExecution: true,
    });

    expect(targets).toEqual([
      {
        source: "desktop",
        id: "script:open-in-nvim",
        label: "Open in Neovim",
        editorId: "script:open-in-nvim",
        icon: { kind: "symbol", name: "terminal" },
        openInput: {
          editorId: "script:open-in-nvim",
          workspacePath: "/repo",
          filePath: "/repo/src/app.ts",
        },
      },
    ]);
  });

  it("keeps GitHub target independent and uses blob and tree URLs", () => {
    const blobTargets = planWorkspaceOpenTargets({
      workspaceDirectory: "/repo",
      activeFile: { path: "src/app.ts", lineStart: 3, lineEnd: 5 },
      desktopTargets: [],
      canUseDesktopBridge: false,
      isLocalExecution: false,
      checkoutStatus,
    });
    const treeTargets = planWorkspaceOpenTargets({
      workspaceDirectory: "/repo",
      desktopTargets: [],
      canUseDesktopBridge: false,
      isLocalExecution: false,
      checkoutStatus,
    });

    expect(blobTargets).toEqual([
      {
        source: "forge",
        forge: "github",
        id: "github",
        label: "GitHub",
        url: "https://github.com/getpaseo/paseo/blob/main/src/app.ts#L3-L5",
      },
    ]);
    expect(treeTargets).toEqual([
      {
        source: "forge",
        forge: "github",
        id: "github",
        label: "GitHub",
        url: "https://github.com/getpaseo/paseo/tree/main",
      },
    ]);
  });

  it("opens the branch and the active file on the web host the daemon resolved for an SSH alias", () => {
    const aliasStatus = {
      isGit: true,
      remoteUrl: "git@github.com-work:acme/repo.git",
      currentBranch: "feature/x",
      forgeWeb: { host: "github.com" },
    };
    const open = (activeFile?: { path: string }) =>
      planWorkspaceOpenTargets({
        workspaceDirectory: "/repo",
        activeFile,
        desktopTargets: [],
        canUseDesktopBridge: false,
        isLocalExecution: false,
        checkoutStatus: aliasStatus,
        forge: "github",
      }).map((target) => (target.source === "forge" ? target.url : null));

    expect(open()).toEqual(["https://github.com/acme/repo/tree/feature/x"]);
    expect(open({ path: "src/app.ts" })).toEqual([
      "https://github.com/acme/repo/blob/feature/x/src/app.ts",
    ]);
  });

  it("keeps the branch and file on the origin repository of a fork", () => {
    const forkStatus = {
      isGit: true,
      remoteUrl: "git@github.com:fork-owner/repo.git",
      currentBranch: "feature/only-on-fork",
      forgeWeb: { host: "github.com", referenceRepository: "main-owner/repo" },
    };
    const forgeUrls = (activeFile: { path: string } | undefined) =>
      planWorkspaceOpenTargets({
        workspaceDirectory: "/repo",
        activeFile,
        desktopTargets: [],
        canUseDesktopBridge: false,
        isLocalExecution: false,
        checkoutStatus: forkStatus,
        forge: "github",
      }).flatMap((target) => (target.source === "forge" ? [target.url] : []));
    const urls = [...forgeUrls(undefined), ...forgeUrls({ path: "src/app.ts" })];

    expect(urls).toEqual([
      "https://github.com/fork-owner/repo/tree/feature/only-on-fork",
      "https://github.com/fork-owner/repo/blob/feature/only-on-fork/src/app.ts",
    ]);
  });

  it("infers the forge from the remote URL when the forge input is null", () => {
    const targets = planWorkspaceOpenTargets({
      workspaceDirectory: "/repo",
      activeFile: { path: "src/app.ts", lineStart: 3, lineEnd: 5 },
      desktopTargets: [],
      canUseDesktopBridge: false,
      isLocalExecution: false,
      checkoutStatus: {
        isGit: true,
        remoteUrl: "git@gitlab.com:group/project.git",
        currentBranch: "main",
      },
      forge: null,
    });

    expect(targets).toEqual([
      {
        source: "forge",
        forge: "gitlab",
        id: "gitlab",
        label: "GitLab",
        url: "https://gitlab.com/group/project/-/blob/main/src/app.ts#L3-5",
      },
    ]);
  });

  it("suppresses desktop targets when Electron bridge is unavailable", () => {
    const targets = planWorkspaceOpenTargets({
      workspaceDirectory: "/repo",
      desktopTargets,
      canUseDesktopBridge: false,
      isLocalExecution: true,
      checkoutStatus,
    });

    expect(targets.map((target) => target.id)).toEqual(["github"]);
  });

  it("suppresses desktop targets for remote execution paths", () => {
    const targets = planWorkspaceOpenTargets({
      workspaceDirectory: "/repo",
      desktopTargets,
      canUseDesktopBridge: true,
      isLocalExecution: false,
      checkoutStatus,
    });

    expect(targets.map((target) => target.id)).toEqual(["github"]);
  });

  it("builds Forge blob URLs with subdirectory prefixes, symlinked roots, and outside-project repo files", () => {
    const subdirBlob = planWorkspaceOpenTargets({
      workspaceDirectory: "/symlink-repo/packages/app",
      activeFile: { path: "src/app.ts", lineStart: 12 },
      desktopTargets: [],
      canUseDesktopBridge: false,
      isLocalExecution: false,
      checkoutStatus: {
        ...checkoutStatus,
        repoRoot: "/real-repo",
        worktreeRelativeCwd: "packages/app",
      },
    });
    const outsideProjectBlob = planWorkspaceOpenTargets({
      workspaceDirectory: "/symlink-repo/packages/app",
      activeFile: { path: "/real-repo/README.md" },
      desktopTargets: [],
      canUseDesktopBridge: false,
      isLocalExecution: false,
      checkoutStatus: {
        ...checkoutStatus,
        repoRoot: "/real-repo",
        worktreeRelativeCwd: "packages/app",
      },
    });
    const symlinkRootBlob = planWorkspaceOpenTargets({
      workspaceDirectory: "/symlink-repo",
      activeFile: { path: "note.txt" },
      desktopTargets: [],
      canUseDesktopBridge: false,
      isLocalExecution: false,
      checkoutStatus: {
        ...checkoutStatus,
        repoRoot: "/real-repo",
        worktreeRelativeCwd: "",
      },
    });
    const legacySymlinkRootBlob = planWorkspaceOpenTargets({
      workspaceDirectory: "/symlink-repo",
      activeFile: { path: "note.txt" },
      desktopTargets: [],
      canUseDesktopBridge: false,
      isLocalExecution: false,
      checkoutStatus: {
        ...checkoutStatus,
        repoRoot: "/real-repo",
        worktreeRelativeCwd: undefined,
      },
    });
    const outsideRepoTree = planWorkspaceOpenTargets({
      workspaceDirectory: "/symlink-repo/packages/app",
      activeFile: { path: "/tmp/unrelated.txt" },
      desktopTargets: [],
      canUseDesktopBridge: false,
      isLocalExecution: false,
      checkoutStatus: {
        ...checkoutStatus,
        repoRoot: "/real-repo",
        worktreeRelativeCwd: "packages/app",
      },
    });

    expect(subdirBlob).toMatchObject([
      {
        source: "forge",
        url: "https://github.com/getpaseo/paseo/blob/main/packages/app/src/app.ts#L12",
      },
    ]);
    expect(outsideProjectBlob).toMatchObject([
      { source: "forge", url: "https://github.com/getpaseo/paseo/blob/main/README.md" },
    ]);
    expect(symlinkRootBlob).toMatchObject([
      { source: "forge", url: "https://github.com/getpaseo/paseo/blob/main/note.txt" },
    ]);
    expect(legacySymlinkRootBlob).toMatchObject([
      { source: "forge", url: "https://github.com/getpaseo/paseo/blob/main/note.txt" },
    ]);
    expect(outsideRepoTree).toMatchObject([
      { source: "forge", url: "https://github.com/getpaseo/paseo/tree/main" },
    ]);
  });
});
