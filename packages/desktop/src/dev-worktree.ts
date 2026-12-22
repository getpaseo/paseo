import { execFileSync } from "node:child_process";
import path from "node:path";

type RunGit = (args: string[], cwd?: string) => string;

// Startup reads whatever directory the app was launched from, so that repository's
// config must not launch helpers and a bare-looking directory must not be adopted.
const SAFE_GIT_CONFIG = ["-c", "core.fsmonitor=false", "-c", "safe.bareRepository=explicit"];

const runGitSync: RunGit = (args, cwd) =>
  execFileSync("git", args, { cwd, encoding: "utf-8", timeout: 3000, windowsHide: true });

/**
 * Name of the linked git worktree the process runs in. Null in the main checkout
 * (e.g. "paseo"), which keeps the default userData, and outside a repository.
 */
export function detectDevWorktreeName(runGit: RunGit = runGitSync): string | null {
  const revParse = (flag: string, cwd?: string) =>
    runGit([...SAFE_GIT_CONFIG, "rev-parse", flag], cwd).trim();
  try {
    const topLevel = revParse("--show-toplevel");
    const commonDir = path.resolve(topLevel, revParse("--git-common-dir", topLevel));
    return path.resolve(topLevel, ".git") === commonDir ? null : path.basename(topLevel);
  } catch {
    return null;
  }
}
