import { buildAbsoluteExplorerPath } from "@/utils/explorer-paths";
import { isAbsolutePath } from "@/utils/path";

export type OpenFileDisposition = "main" | "preferred" | "side";

export interface WorkspaceFileLocation {
  path: string;
  lineStart?: number;
  lineEnd?: number;
}

export type WorkspaceFileTabTarget = { kind: "file" } & WorkspaceFileLocation;

export interface WorkspaceFileOpenRequest {
  location: WorkspaceFileLocation;
  disposition: OpenFileDisposition;
}

export function normalizeWorkspaceFileLocation(
  location: WorkspaceFileLocation | null | undefined,
): WorkspaceFileLocation | null {
  if (!location) {
    return null;
  }

  const path = location.path.trim().replace(/\\/g, "/");
  if (!path) {
    return null;
  }

  const lineStart = normalizeLineNumber(location.lineStart);
  const lineEnd = normalizeLineNumber(location.lineEnd);
  return {
    path,
    ...(lineStart ? { lineStart } : {}),
    ...(lineStart && lineEnd && lineEnd >= lineStart ? { lineEnd } : {}),
  };
}

export function workspaceFileLocationsEqual(
  left: WorkspaceFileLocation,
  right: WorkspaceFileLocation,
): boolean {
  return (
    left.path === right.path && left.lineStart === right.lineStart && left.lineEnd === right.lineEnd
  );
}

export function createWorkspaceFileTabTarget(
  location: WorkspaceFileLocation,
): WorkspaceFileTabTarget {
  return {
    kind: "file",
    ...location,
  };
}

function normalizeLineNumber(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function trimTrailingSlashes(value: string): string {
  if (value === "/" || /^\/+$/.test(value)) {
    return "/";
  }
  if (/^[A-Za-z]:\/+$/.test(value)) {
    return `${value.slice(0, 2)}/`;
  }
  return value.replace(/\/+$/, "");
}

function normalizePathSegments(value: string, rejectEscape: boolean): string | null {
  const segments: string[] = [];
  for (const segment of value.split("/")) {
    if (!segment || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (segments.length === 0) {
        if (rejectEscape) {
          return null;
        }
        continue;
      }
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join("/");
}

function normalizeAbsolutePath(value: string): string | null {
  const normalizedInput = trimTrailingSlashes(value);
  if (!isAbsolutePath(normalizedInput)) {
    return null;
  }

  const drivePath = /^([A-Za-z]:)\/(.*)$/.exec(normalizedInput);
  if (drivePath) {
    const normalizedBody = normalizePathSegments(drivePath[2], false);
    return trimTrailingSlashes(`${drivePath[1]}/${normalizedBody}`);
  }

  const prefix = normalizedInput.startsWith("//") ? "//" : "/";
  const normalizedBody = normalizePathSegments(normalizedInput.replace(/^\/+/, ""), false);
  return trimTrailingSlashes(`${prefix}${normalizedBody}`);
}

function normalizeRelativePath(value: string): string | null {
  const normalized = normalizePathSegments(value.replace(/^\/+/, ""), true);
  return normalized || null;
}

function isWindowsPath(value: string): boolean {
  return /^[A-Za-z]:\//.test(value);
}

function pathsEqual(left: string, right: string): boolean {
  return isWindowsPath(left) || isWindowsPath(right)
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function startsWithPath(value: string, prefix: string): boolean {
  return isWindowsPath(value) || isWindowsPath(prefix)
    ? value.toLowerCase().startsWith(prefix.toLowerCase())
    : value.startsWith(prefix);
}

function pathWithinRoot(root: string, relativePath: string): string {
  return root.endsWith("/") ? `${root}${relativePath}` : `${root}/${relativePath}`;
}

/** Whether an absolute path names the workspace directory itself. */
export function isWorkspaceRootPath(input: { path: string; workspaceRoot: string }): boolean {
  const path = normalizeAbsolutePath(input.path.trim().replace(/\\/g, "/"));
  const root = normalizeAbsolutePath(input.workspaceRoot.trim().replace(/\\/g, "/"));
  return path !== null && root !== null && pathsEqual(path, root);
}

export interface ResolvedWorkspaceFilePaths {
  /** Absolute path on the host, suitable for opening in an editor / file manager. */
  absolutePath: string;
  /** Path relative to the workspace root, or null when the file lives outside it. */
  relativePath: string | null;
}

/**
 * Resolves a file tab's path (which may be workspace-relative) against the workspace
 * root. Returns null when an absolute host path cannot be derived — e.g. a `~`-relative
 * path or a relative path with no workspace root to anchor it.
 */
export function resolveWorkspaceFilePaths(input: {
  path: string;
  workspaceRoot: string;
}): ResolvedWorkspaceFilePaths | null {
  const filePath = input.path.trim().replace(/\\/g, "/");
  const workspaceRoot = normalizeAbsolutePath(input.workspaceRoot.trim().replace(/\\/g, "/"));
  if (!filePath || !workspaceRoot) {
    return null;
  }

  if (isAbsolutePath(filePath)) {
    const normalizedFile = normalizeAbsolutePath(filePath);
    if (!normalizedFile) {
      return null;
    }
    if (pathsEqual(normalizedFile, workspaceRoot)) {
      return null;
    }
    const prefix = pathWithinRoot(workspaceRoot, "");
    const relativePath = startsWithPath(normalizedFile, prefix)
      ? normalizedFile.slice(prefix.length)
      : null;
    return { absolutePath: normalizedFile, relativePath };
  }

  if (filePath === "~" || filePath.startsWith("~/")) {
    return null;
  }

  const relativePath = normalizeRelativePath(filePath);
  if (!relativePath) {
    return null;
  }
  return { absolutePath: pathWithinRoot(workspaceRoot, relativePath), relativePath };
}

export interface WorktreeCheckoutStatus {
  isGit: boolean;
  repoRoot?: string | null;
  worktreeRelativeCwd?: string | null;
}

export interface WorktreeFileScope {
  cwd: string;
  repoRoot?: string | null;
  fileRoot?: string;
  worktreeRelativeCwd?: string | null;
}

export interface ResolvedWorktreeScope {
  cwd: string;
  repoRoot: string | null;
  /** Root directory on the host for worktree-relative git/diff operations (`repoRoot ?? cwd`). */
  fileRoot: string;
  worktreeRelativeCwd: string | null | undefined;
}

/**
 * Normalizes a workspace's checkout status (including non-git / unloaded status) into the
 * single path scope shared by Changes actions and Forge URL planning.
 */
export function resolveWorktreeScope(input: {
  cwd: string;
  checkoutStatus?: WorktreeCheckoutStatus | null;
}): ResolvedWorktreeScope {
  const cwd = input.cwd.trim();
  const isGit = input.checkoutStatus?.isGit === true;
  const repoRoot = isGit ? input.checkoutStatus?.repoRoot?.trim() || null : null;
  return {
    cwd,
    repoRoot,
    fileRoot: repoRoot ?? cwd,
    worktreeRelativeCwd: isGit ? input.checkoutStatus?.worktreeRelativeCwd : undefined,
  };
}

export interface ResolvedWorktreeDiffFilePaths {
  /** Worktree-relative POSIX path (matching Git, e.g. `"packages/app/src/index.ts"`). */
  repoRelativePath: string;
  /**
   * Relative path to copy in Changes: project-relative (`"src/index.ts"`) inside the workspace,
   * falling back to `repoRelativePath` (`"README.md"`) for outside-project files.
   */
  copyRelativePath: string;
  /**
   * Canonical file-tab / chat-attachment target: project-relative path inside the workspace
   * (reusing the same tab identity as Files even across symlinks), otherwise the real absolute
   * host path.
   */
  workspaceTarget: string;
}

function normalizePosixSubpath(value: string): string | null {
  return normalizePathSegments(value.trim().replace(/\\/g, "/").replace(/^\/+/, ""), true);
}

function resolveEffectiveWorktreeRelativeCwd(input: WorktreeFileScope): string | null {
  if (input.worktreeRelativeCwd !== undefined) {
    if (input.worktreeRelativeCwd === null) {
      return null;
    }
    return normalizePosixSubpath(input.worktreeRelativeCwd);
  }
  // COMPAT(worktreeRelativeCwd): added after v0.21.1, remove after 2027-06-12 once daemon floor
  // reports worktreeRelativeCwd. Older daemons omit it, so fall back to lexical comparison and
  // assume root (`""`) when a symlink prevents lexical classification.
  const repoRoot = input.repoRoot?.trim();
  if (!repoRoot || isWorkspaceRootPath({ path: input.cwd, workspaceRoot: repoRoot })) {
    return "";
  }
  return (
    resolveWorkspaceFilePaths({ path: input.cwd, workspaceRoot: repoRoot })?.relativePath ?? ""
  );
}

/**
 * Translates a worktree-relative diff path into its canonical workspace file-tab/chat target,
 * Changes copy-relative path, and repo-relative path using `worktreeRelativeCwd`.
 */
export function resolveWorktreeDiffFilePaths(
  input: WorktreeFileScope & { diffPath: string },
): ResolvedWorktreeDiffFilePaths {
  const fileRoot = input.fileRoot ?? (input.repoRoot?.trim() || input.cwd.trim());
  const repoRelativePath =
    normalizePosixSubpath(input.diffPath) ?? input.diffPath.trim().replace(/\\/g, "/");
  const relativeCwd = resolveEffectiveWorktreeRelativeCwd(input);

  let workspaceRelativePath: string | null = null;
  if (relativeCwd === "") {
    workspaceRelativePath = repoRelativePath || null;
  } else if (relativeCwd !== null) {
    const prefix = `${relativeCwd}/`;
    const compareCaseInsensitive =
      isWindowsPath(fileRoot.replace(/\\/g, "/")) ||
      isWindowsPath(input.cwd.trim().replace(/\\/g, "/"));
    const matchesSubpath = compareCaseInsensitive
      ? repoRelativePath.toLowerCase().startsWith(prefix.toLowerCase())
      : repoRelativePath.startsWith(prefix);
    if (matchesSubpath) {
      workspaceRelativePath = repoRelativePath.slice(prefix.length) || null;
    }
  }

  return {
    repoRelativePath,
    copyRelativePath: workspaceRelativePath ?? repoRelativePath,
    workspaceTarget:
      workspaceRelativePath ??
      buildAbsoluteExplorerPath({
        workspaceRoot: fileRoot,
        entryPath: repoRelativePath,
      }),
  };
}

/**
 * Translates an active workspace file path (workspace-relative inside `cwd` or absolute outside it)
 * into a worktree-relative path for Forge blob URLs.
 */
export function resolveWorktreeRepoRelativeFilePath(
  input: WorktreeFileScope & {
    path: string;
    resolvedFile?: ResolvedWorkspaceFilePaths | null;
  },
): string | null {
  const resolvedFile =
    input.resolvedFile !== undefined
      ? input.resolvedFile
      : resolveWorkspaceFilePaths({ path: input.path, workspaceRoot: input.cwd });
  const relativeCwd = resolveEffectiveWorktreeRelativeCwd(input);

  if (resolvedFile?.relativePath && relativeCwd !== null) {
    return relativeCwd ? `${relativeCwd}/${resolvedFile.relativePath}` : resolvedFile.relativePath;
  }

  const repoRoot = input.repoRoot?.trim();
  if (!repoRoot) {
    return null;
  }
  const candidatePath = resolvedFile?.absolutePath ?? input.path;
  return (
    resolveWorkspaceFilePaths({ path: candidatePath, workspaceRoot: repoRoot })?.relativePath ??
    null
  );
}
