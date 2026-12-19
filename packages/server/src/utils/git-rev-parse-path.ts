import { resolve } from "node:path";

export function parseGitRevParsePath(stdout: string): string | null {
  // Remove Git's record delimiter, not whitespace belonging to the path.
  const path = stdout.replace(/\r?\n$/, "");
  if (!path || /[\r\n]/.test(path) || path.startsWith("--")) {
    return null;
  }

  return path;
}

export function resolveGitRevParsePath(cwd: string, stdout: string): string | null {
  const parsed = parseGitRevParsePath(stdout);
  return parsed ? resolve(cwd, parsed) : null;
}

export interface GitCheckoutTopologyPaths {
  worktreeRoot: string;
  absoluteGitDir: string;
  gitCommonDir: string;
}

/**
 * Parses the 3-line output of:
 *   `git rev-parse --show-toplevel --absolute-git-dir --git-common-dir`
 * Rejects any unexpected line count or echoed `--` flags (matching `parseGitRevParsePath`).
 */
export function parseGitTopologyRevParse(
  cwd: string,
  stdout: string,
): GitCheckoutTopologyPaths | null {
  const withoutTrailingNewline = stdout.replace(/\r?\n$/, "");
  const lines = withoutTrailingNewline.split(/\r?\n/);
  if (lines.length !== 3) {
    return null;
  }
  const worktreeRoot = parseGitRevParsePath(lines[0]);
  const absoluteGitDir = parseGitRevParsePath(lines[1]);
  const gitCommonDir = resolveGitRevParsePath(cwd, lines[2]);
  if (!worktreeRoot || !absoluteGitDir || !gitCommonDir) {
    return null;
  }
  return { worktreeRoot, absoluteGitDir, gitCommonDir };
}
