import path from "node:path";
import { isPathInsideRoot, normalizePathForIdentity } from "../utils/path.js";
import { resolvePaseoWorktreesBaseRoot } from "../utils/worktree.js";
import { expandUserPath, resolvePathFromBase } from "./path-utils.js";

export const DAEMON_STATE_ACCESS_MESSAGE = "Access to Paseo daemon state is not allowed";

/**
 * Directories under `$PASEO_HOME` that hold user content clients read back:
 * pasted uploads, provider image outputs, desktop composer attachments, and
 * agent-written plans that users open from chat links.
 * The managed worktrees root is added separately because it is configurable.
 */
const USER_CONTENT_DIRECTORIES = ["uploads", "paseo-attachments", "desktop-attachments", "plans"];

export interface DaemonStateGuardOptions {
  paseoHome: string;
  /** The configured worktrees root, absolute or relative to `paseoHome`. */
  worktreesRoot?: string;
}

/**
 * Keeps client file access out of the daemon's own state: credentials, keys,
 * config, host links, and agent records under `$PASEO_HOME`. Everything there
 * is refused except the managed worktrees root and the user content
 * directories. Paths are compared after `..` and symlinks resolve, so a link
 * from a workspace into `$PASEO_HOME` is refused too.
 */
export class DaemonStateGuard {
  private readonly paseoHome: string;
  private readonly readableRoots: string[];

  constructor(options: DaemonStateGuardOptions) {
    this.paseoHome = path.resolve(options.paseoHome);
    this.readableRoots = [
      resolvePaseoWorktreesBaseRoot({
        paseoHome: this.paseoHome,
        worktreesRoot: options.worktreesRoot,
      }),
      ...USER_CONTENT_DIRECTORIES.map((name) => path.join(this.paseoHome, name)),
    ];
  }

  /** Whether `relativePath` under the client's `cwd` resolves into daemon state. */
  reachesDaemonState(input: { cwd: string; relativePath?: string }): boolean {
    return this.isDaemonState(
      resolvePathFromBase(expandUserPath(input.cwd), input.relativePath ?? "."),
    );
  }

  private isDaemonState(requested: string): boolean {
    // Directories can be created after the daemon starts, so resolve them per check.
    const home = normalizePathForIdentity(this.paseoHome);
    const target = normalizePathForIdentity(requested);
    if (!isPathInsideRoot(home, target)) return false;
    return !this.readableRoots.some((readableRoot) => {
      const root = normalizePathForIdentity(readableRoot);
      // A worktrees root set to the home itself, or above it, opens nothing.
      return !isPathInsideRoot(root, home) && isPathInsideRoot(root, target);
    });
  }
}
