import { lstat, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { Logger } from "pino";
import { READ_ONLY_GIT_ENV } from "../../server/checkout-git-utils.js";
import { readRepositoryRootGitDir } from "../../utils/git-repository-discovery.js";
import {
  parseGitRevParsePath,
  parseGitTopologyRevParse,
  resolveGitRevParsePath,
} from "../../utils/git-rev-parse-path.js";
import {
  resolveManagedWorkspaceScopeAsync,
  withManagedGitDiscoveryCeiling,
} from "../../utils/managed-workspace.js";
import { areEquivalentPaths, isRealpathInsideRootAsync } from "../../utils/path.js";
import type { RunGitCommand } from "../../utils/run-git-command.js";
import { stampFile } from "./file-stamp.js";
import type { ValidatedGitDirs } from "./git-dir-layout.js";
import type { GlobalConfigSigner } from "./global-config-signature.js";
import { hasRelocatingGitRefEnv } from "./head-reader.js";
import { ownRetainedString } from "./own-retained-string.js";
import { isMissingEntryError } from "./safe-file-read.js";

const DEFAULT_MAX_TOPOLOGY_ENTRIES = 1024;
const MAX_INTERVENING_DEPTH = 64;

interface CachedTopologyEntry {
  readonly cwd: string;
  readonly dirs: ValidatedGitDirs;
  readonly stamp: string;
}

export interface TopologyCacheOptions {
  readonly paseoHome?: string;
  readonly logger?: Pick<Logger, "trace" | "debug" | "warn">;
  readonly now: () => number;
  readonly getEnv: () => NodeJS.ProcessEnv;
  readonly globalConfigSigner: GlobalConfigSigner;
  readonly maxEntries?: number;
}

export interface TopologyReadOptions {
  readonly runGit: RunGitCommand;
  readonly force?: boolean;
}

export interface TopologyCache {
  readTopology(cwd: string, options: TopologyReadOptions): Promise<ValidatedGitDirs | null>;
  invalidateWorktree(cwdOrGitDir: string): void;
  invalidateRepo(commonDir: string): void;
  clear(): void;
}

async function readDotGitTopologyStamp(
  dotGitPath: string,
  now: () => number,
): Promise<string | null> {
  const linkSig = await readDotGitLinkSignature(dotGitPath);
  if (linkSig === null) {
    return null;
  }
  const targetStat = await stat(dotGitPath).catch(() => null);
  if (!targetStat) {
    return null;
  }
  if (targetStat.isDirectory()) {
    // A `.git/` directory's mtime/ctime mutates on every `HEAD.lock`, `index.lock`, or
    // `FETCH_HEAD` write without changing repository topology. Track directory identity
    // (kind + link target + dev/ino, plus birthtimeMs when inode is unavailable) instead;
    // `<gitDir>/commondir` is stamped separately.
    const dev = Number.isFinite(targetStat.dev) ? String(targetStat.dev) : "-";
    const ino =
      typeof targetStat.ino === "number" && Number.isFinite(targetStat.ino) && targetStat.ino !== 0
        ? String(targetStat.ino)
        : "-";
    const identity =
      ino === "-" && Number.isFinite(targetStat.birthtimeMs)
        ? `dir:${dev}:${ino}:${targetStat.birthtimeMs}`
        : `dir:${dev}:${ino}`;
    return `${linkSig}\0${identity}`;
  }
  const fileStamp = await stampFile(dotGitPath, { now });
  if (fileStamp.kind !== "file") {
    return null;
  }
  return `${linkSig}\0${fileStamp.stamp}`;
}
function isNotGitRepositoryError(error: unknown): boolean {
  return error instanceof Error && /not a git repository/i.test(error.message);
}

/**
 * Checks whether any external relocating env var (including external `GIT_CEILING_DIRECTORIES`)
 * makes cached topology discovery unsafe.
 */
function hasExternalRelocatingTopologyEnv(env: NodeJS.ProcessEnv): boolean {
  return hasRelocatingGitRefEnv(env) || Boolean(env.GIT_CEILING_DIRECTORIES);
}

async function readDotGitLinkSignature(dotGitPath: string): Promise<string | null> {
  try {
    const entry = await lstat(dotGitPath);
    if (entry.isSymbolicLink()) {
      const target = await realpath(dotGitPath).catch(() => null);
      if (!target) {
        return null;
      }
      return `link:${target}`;
    }
    if (entry.isDirectory()) {
      return "dir";
    }
    if (entry.isFile()) {
      return "file";
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Ensures no `.git` entry was created in any intervening directory between `cwd` and
 * `worktreeRoot`, and returns the canonical realpath of `cwd` so symlink retargeting
 * invalidates immediately.
 */
async function readInterveningDirsStamp(
  normalizedCwd: string,
  worktreeRoot: string,
): Promise<string | null> {
  const [cwdReal, rootReal] = await Promise.all([
    realpath(normalizedCwd).catch(() => null),
    realpath(worktreeRoot).catch(() => null),
  ]);
  if (!cwdReal || !rootReal) {
    return null;
  }

  // If logical cwd is itself a different path (e.g. symlink) and not equal to worktreeRoot,
  // verify no `.git` appeared directly under it either.
  if (
    !areEquivalentPaths(normalizedCwd, worktreeRoot) &&
    !areEquivalentPaths(normalizedCwd, cwdReal)
  ) {
    try {
      await lstat(join(normalizedCwd, ".git"));
      // A `.git` appeared at the symlinked cwd itself.
      return null;
    } catch (error) {
      if (!isMissingEntryError(error)) {
        return null;
      }
    }
  }

  if (areEquivalentPaths(cwdReal, rootReal)) {
    return `same:${cwdReal}`;
  }

  let current = cwdReal;
  let checked = 0;
  for (let depth = 0; depth < MAX_INTERVENING_DEPTH; depth += 1) {
    if (areEquivalentPaths(current, rootReal)) {
      return `nested:${cwdReal}:${checked}`;
    }
    try {
      await lstat(join(current, ".git"));
      // A nested `.git` now exists between `cwd` and `worktreeRoot`!
      return null;
    } catch (error) {
      if (!isMissingEntryError(error)) {
        return null;
      }
    }
    checked += 1;
    const parent = dirname(current);
    if (parent === current) {
      // `worktreeRoot` is no longer an ancestor of `cwdReal` (directory moved/retargeted).
      return null;
    }
    current = parent;
  }

  return null;
}

async function runColdRevParseTopology(
  cwd: string,
  runGit: RunGitCommand,
  logger: Pick<Logger, "trace" | "debug" | "warn"> | undefined,
): Promise<ValidatedGitDirs | null> {
  try {
    const { stdout } = await runGit(
      ["rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"],
      {
        cwd,
        envOverlay: READ_ONLY_GIT_ENV,
        logger,
      },
    );
    const parsed = parseGitTopologyRevParse(cwd, stdout);
    if (parsed) {
      return {
        worktreeRoot: ownRetainedString(parsed.worktreeRoot),
        gitDir: ownRetainedString(parsed.absoluteGitDir),
        commonDir: ownRetainedString(parsed.gitCommonDir),
      };
    }

    const rawLines = stdout.replace(/\r?\n$/, "").split(/\r?\n/);
    // Embedded newline in one of the three paths produces >3 lines with no echoed `--` flag.
    if (rawLines.length <= 3 || rawLines.some((line) => line.startsWith("--"))) {
      return null;
    }

    const [topRes, gitDirRes, commonDirRes] = await Promise.all([
      runGit(["rev-parse", "--show-toplevel"], { cwd, envOverlay: READ_ONLY_GIT_ENV, logger }),
      runGit(["rev-parse", "--absolute-git-dir"], { cwd, envOverlay: READ_ONLY_GIT_ENV, logger }),
      runGit(["rev-parse", "--git-common-dir"], { cwd, envOverlay: READ_ONLY_GIT_ENV, logger }),
    ]);
    const worktreeRoot = parseGitRevParsePath(topRes.stdout);
    const gitDir = parseGitRevParsePath(gitDirRes.stdout);
    const commonDir = resolveGitRevParsePath(cwd, commonDirRes.stdout);
    if (!worktreeRoot || !gitDir || !commonDir) {
      return null;
    }
    return {
      worktreeRoot: ownRetainedString(worktreeRoot),
      gitDir: ownRetainedString(gitDir),
      commonDir: ownRetainedString(commonDir),
    };
  } catch (error) {
    if (!isNotGitRepositoryError(error)) {
      logger?.warn(
        { err: error, cwd },
        "Git worktree discovery failed; treating directory as non-Git",
      );
    }
    return null;
  }
}

export function createTopologyCache(options: TopologyCacheOptions): TopologyCache {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_TOPOLOGY_ENTRIES;
  const entries = new Map<string, CachedTopologyEntry>();
  const inFlight = new Map<string, Promise<ValidatedGitDirs | null>>();

  const touchEntry = (key: string, entry: CachedTopologyEntry): void => {
    if (entries.has(key)) {
      entries.delete(key);
    } else if (entries.size >= maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey !== undefined) {
        entries.delete(oldestKey);
      }
    }
    entries.set(key, entry);
  };

  const computeTopologyStamp = async (
    normalizedCwd: string,
    dirs: ValidatedGitDirs,
    globalConfigSig: string,
  ): Promise<string | null> => {
    const dotGitPath = join(dirs.worktreeRoot, ".git");
    const [dotGitStamp, commonDirStamp, interveningStamp] = await Promise.all([
      readDotGitTopologyStamp(dotGitPath, options.now),
      stampFile(join(dirs.gitDir, "commondir"), { now: options.now }),
      readInterveningDirsStamp(normalizedCwd, dirs.worktreeRoot),
    ]);
    if (
      dotGitStamp === null ||
      commonDirStamp.kind === "unsignable" ||
      commonDirStamp.kind === "directory" ||
      interveningStamp === null
    ) {
      return null;
    }
    return [dotGitStamp, commonDirStamp.stamp, interveningStamp, globalConfigSig].join("\0");
  };

  const discoverCold = async (
    normalizedCwd: string,
    readOptions: TopologyReadOptions,
    canCache: boolean,
  ): Promise<ValidatedGitDirs | null> => {
    const globalSigBefore = canCache
      ? await options.globalConfigSigner.readGlobalAndSystemSignature()
      : null;

    const effectiveRunGit = options.paseoHome
      ? withManagedGitDiscoveryCeiling(readOptions.runGit, options.paseoHome)
      : readOptions.runGit;

    const dirs = await runColdRevParseTopology(normalizedCwd, effectiveRunGit, options.logger);
    if (!dirs) {
      entries.delete(normalizedCwd);
      return null;
    }

    if (options.paseoHome) {
      const managedScope = await resolveManagedWorkspaceScopeAsync(
        normalizedCwd,
        options.paseoHome,
      );
      if (
        managedScope &&
        !(await isRealpathInsideRootAsync(managedScope.managedRoot, dirs.worktreeRoot))
      ) {
        entries.delete(normalizedCwd);
        return null;
      }
    }

    if (canCache && globalSigBefore !== null) {
      const globalSigAfter = await options.globalConfigSigner.readGlobalAndSystemSignature();
      if (globalSigAfter !== null && globalSigAfter === globalSigBefore) {
        const fullStamp = await computeTopologyStamp(normalizedCwd, dirs, globalSigAfter);
        if (fullStamp !== null) {
          touchEntry(normalizedCwd, { cwd: normalizedCwd, dirs, stamp: fullStamp });
        }
      }
    }

    return dirs;
  };

  return {
    async readTopology(
      cwd: string,
      readOptions: TopologyReadOptions,
    ): Promise<ValidatedGitDirs | null> {
      const normalizedCwd = resolve(cwd);
      const env = options.getEnv();
      const bypassCache =
        hasExternalRelocatingTopologyEnv(env) || readRepositoryRootGitDir(normalizedCwd) !== null;

      if (bypassCache) {
        return discoverCold(normalizedCwd, readOptions, false);
      }

      if (!readOptions.force) {
        const cached = entries.get(normalizedCwd);
        if (cached) {
          const globalSig = await options.globalConfigSigner.readGlobalAndSystemSignature();
          if (globalSig !== null) {
            const currentStamp = await computeTopologyStamp(normalizedCwd, cached.dirs, globalSig);
            if (currentStamp !== null && currentStamp === cached.stamp) {
              touchEntry(normalizedCwd, cached);
              return cached.dirs;
            }
          }
          entries.delete(normalizedCwd);
        }

        const existingInFlight = inFlight.get(normalizedCwd);
        if (existingInFlight) {
          return existingInFlight;
        }
      } else {
        entries.delete(normalizedCwd);
      }

      const promise = discoverCold(normalizedCwd, readOptions, true).finally(() => {
        if (inFlight.get(normalizedCwd) === promise) {
          inFlight.delete(normalizedCwd);
        }
      });
      if (!readOptions.force) {
        inFlight.set(normalizedCwd, promise);
      }
      return promise;
    },

    invalidateWorktree(cwdOrGitDir: string): void {
      const normalized = resolve(cwdOrGitDir);
      for (const [key, entry] of entries) {
        if (
          areEquivalentPaths(key, normalized) ||
          areEquivalentPaths(entry.dirs.worktreeRoot, normalized) ||
          areEquivalentPaths(entry.dirs.gitDir, normalized)
        ) {
          entries.delete(key);
        }
      }
    },

    invalidateRepo(commonDir: string): void {
      const normalized = resolve(commonDir);
      for (const [key, entry] of entries) {
        if (areEquivalentPaths(entry.dirs.commonDir, normalized)) {
          entries.delete(key);
        }
      }
    },

    clear(): void {
      entries.clear();
      inFlight.clear();
    },
  };
}
