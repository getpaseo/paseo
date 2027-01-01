import { lstat, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { Logger } from "pino";
import { readRepositoryRootGitDir } from "../../utils/git-repository-discovery.js";
import { parseGitTopologyRevParse } from "../../utils/git-rev-parse-path.js";
import {
  resolveManagedWorkspaceScopeAsync,
  withManagedGitDiscoveryCeiling,
} from "../../utils/managed-workspace.js";
import { areEquivalentPaths, isRealpathInsideRootAsync } from "../../utils/path.js";
import type { RunGitCommand } from "../../utils/run-git-command.js";
import {
  getRacyAnchorMs,
  matchOrUpgradeAnchoredStamp,
  stampFile,
  withBracketedStamp,
  type FileStampResult,
} from "./file-stamp.js";
import { resolveGitDirsFromAncestors, type ValidatedGitDirs } from "./git-dir-layout.js";
import type { GlobalConfigSigner } from "./global-config-signature.js";
import { hasRelocatingGitRefEnv } from "./head-reader.js";
import { ownRetainedString } from "./own-retained-string.js";
import { READ_ONLY_GIT_ENV } from "./read-only-git-env.js";
import { isMissingEntryError } from "./safe-file-read.js";

const DEFAULT_MAX_TOPOLOGY_ENTRIES = 1024;
const MAX_INTERVENING_DEPTH = 64;

function isUsableFileStamp(
  result: FileStampResult,
): result is Extract<FileStampResult, { kind: "file" | "missing" }> {
  return result.kind === "file" || result.kind === "missing";
}

interface TopologyStamp {
  readonly stamp: string;
  readonly stampedAtMs: number;
  readonly hasRacyHash: boolean;
}

interface CachedTopologyEntry {
  readonly cwd: string;
  readonly dirs: ValidatedGitDirs;
  readonly stamp: string;
  readonly stampedAtMs: number;
  readonly hasRacyHash: boolean;
}

export interface TopologyCacheOptions {
  readonly paseoHome?: string;
  readonly logger?: Pick<Logger, "trace" | "warn"> & Partial<Pick<Logger, "debug">>;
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
  invalidateWorktree(cwdOrGitDir: string): readonly string[];
  invalidateRepo(commonDir: string): void;
  clear(): void;
}

function formatOwnerStamp(stats: { uid?: number; gid?: number }): string {
  const uid = typeof stats.uid === "number" && Number.isFinite(stats.uid) ? String(stats.uid) : "-";
  const gid = typeof stats.gid === "number" && Number.isFinite(stats.gid) ? String(stats.gid) : "-";
  return `${uid}:${gid}`;
}

async function readDotGitTopologyStamp(input: {
  readonly worktreeRoot: string;
  readonly dotGitPath: string;
  readonly stampedAtMs: number;
  readonly racyAnchorMs?: number;
}): Promise<{ readonly stamp: string; readonly racyHashed: boolean } | null> {
  const { worktreeRoot, dotGitPath, stampedAtMs, racyAnchorMs } = input;
  const [linkSig, targetStat, rootStat] = await Promise.all([
    readDotGitLinkSignature(dotGitPath),
    stat(dotGitPath).catch(() => null),
    stat(worktreeRoot).catch(() => null),
  ]);
  if (linkSig === null || !targetStat || !rootStat) {
    return null;
  }
  const ownerStamp = `${formatOwnerStamp(rootStat)}:${formatOwnerStamp(targetStat)}`;
  if (targetStat.isDirectory()) {
    // A `.git/` directory's mtime/ctime mutates on every `HEAD.lock`, `index.lock`, or
    // `FETCH_HEAD` write without changing repository topology. Track directory identity
    // (kind + link target + owner + dev/ino, plus birthtimeMs when inode is unavailable) instead;
    // `<gitDir>/commondir`, `<gitDir>/HEAD`, and config files are stamped separately.
    const dev = Number.isFinite(targetStat.dev) ? String(targetStat.dev) : "-";
    const ino =
      typeof targetStat.ino === "number" && Number.isFinite(targetStat.ino) && targetStat.ino !== 0
        ? String(targetStat.ino)
        : "-";
    const identity =
      ino === "-" && Number.isFinite(targetStat.birthtimeMs)
        ? `dir:${dev}:${ino}:${targetStat.birthtimeMs}`
        : `dir:${dev}:${ino}`;
    return { stamp: `${linkSig}\0${ownerStamp}\0${identity}`, racyHashed: false };
  }
  const fileStamp = await stampFile(dotGitPath, { now: () => stampedAtMs, racyAnchorMs });
  if (fileStamp.kind !== "file") {
    return null;
  }
  return {
    stamp: `${linkSig}\0${ownerStamp}\0${fileStamp.stamp}`,
    racyHashed: fileStamp.racyHashed,
  };
}

/** Validates that the resolved gitDir still exists with a HEAD entry and captures its owner. */
async function readGitDirPresenceStamp(gitDir: string): Promise<string | null> {
  const [dirStat, headEntry] = await Promise.all([
    stat(gitDir).catch(() => null),
    lstat(join(gitDir, "HEAD")).catch(() => null),
  ]);
  if (!dirStat?.isDirectory() || !headEntry) {
    return null;
  }
  if (!headEntry.isFile() && !headEntry.isSymbolicLink()) {
    return null;
  }
  const dev = Number.isFinite(dirStat.dev) ? String(dirStat.dev) : "-";
  const ino =
    typeof dirStat.ino === "number" && Number.isFinite(dirStat.ino) && dirStat.ino !== 0
      ? String(dirStat.ino)
      : "-";
  return `${formatOwnerStamp(dirStat)}:${dev}:${ino}`;
}

async function looksLikeBareRepository(dir: string): Promise<boolean> {
  const head = await lstat(join(dir, "HEAD")).catch(() => null);
  if (!head || (!head.isFile() && !head.isSymbolicLink())) {
    return false;
  }
  const [objects, refs, reftable] = await Promise.all([
    stat(join(dir, "objects")).catch(() => null),
    stat(join(dir, "refs")).catch(() => null),
    stat(join(dir, "reftable")).catch(() => null),
  ]);
  return Boolean(objects?.isDirectory() && (refs?.isDirectory() || reftable?.isDirectory()));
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

function stripTrailingNewline(stdout: string): string {
  if (stdout.endsWith("\r\n")) {
    return stdout.slice(0, -2);
  }
  if (stdout.endsWith("\n")) {
    return stdout.slice(0, -1);
  }
  return stdout;
}

function scanRevParseLines(raw: string): { lineCount: number; hasDoubleDash: boolean } {
  let lineCount = 0;
  let hasDoubleDash = false;
  let pos = 0;
  while (true) {
    lineCount += 1;
    if (
      !hasDoubleDash &&
      pos + 1 < raw.length &&
      raw.charCodeAt(pos) === 45 &&
      raw.charCodeAt(pos + 1) === 45
    ) {
      hasDoubleDash = true;
    }
    const nl = raw.indexOf("\n", pos);
    if (nl === -1) {
      break;
    }
    pos = nl + 1;
  }
  return { lineCount, hasDoubleDash };
}

async function isInterveningDirClean(dir: string): Promise<boolean> {
  try {
    await lstat(join(dir, ".git"));
    // A nested `.git` now exists between `cwd` and `worktreeRoot`!
    return false;
  } catch (error) {
    if (!isMissingEntryError(error)) {
      return false;
    }
  }
  return !(await looksLikeBareRepository(dir));
}

async function hasNoDotGitEntry(dir: string): Promise<boolean> {
  try {
    await lstat(join(dir, ".git"));
    return false;
  } catch (error) {
    return isMissingEntryError(error);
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
  const needsLogicalCwdCheck =
    !areEquivalentPaths(normalizedCwd, worktreeRoot) && !areEquivalentPaths(normalizedCwd, cwdReal);

  if (areEquivalentPaths(cwdReal, rootReal)) {
    if (needsLogicalCwdCheck && !(await hasNoDotGitEntry(normalizedCwd))) {
      return null;
    }
    return `same:${cwdReal}`;
  }

  const interveningDirs: string[] = [];
  let current = cwdReal;
  let reachedRoot = false;
  for (let depth = 0; depth < MAX_INTERVENING_DEPTH; depth += 1) {
    if (areEquivalentPaths(current, rootReal)) {
      reachedRoot = true;
      break;
    }
    interveningDirs.push(current);
    const parent = dirname(current);
    if (parent === current) {
      // `worktreeRoot` is no longer an ancestor of `cwdReal` (directory moved/retargeted).
      return null;
    }
    current = parent;
  }
  if (!reachedRoot) {
    return null;
  }

  const probes: Promise<boolean>[] = interveningDirs.map(isInterveningDirClean);
  if (needsLogicalCwdCheck) {
    probes.push(hasNoDotGitEntry(normalizedCwd));
  }
  const results = await Promise.all(probes);
  for (let i = 0; i < results.length; i += 1) {
    if (!results[i]) {
      return null;
    }
  }
  return `nested:${cwdReal}:${interveningDirs.length}`;
}

async function parseRevParseDirectoryWithEmbeddedNewline(
  cwd: string,
  stdout: string,
  resolveRelative: boolean,
): Promise<string | null> {
  const raw = stripTrailingNewline(stdout);
  if (!raw || scanRevParseLines(raw).hasDoubleDash) {
    return null;
  }
  const candidate = resolveRelative ? resolve(cwd, raw) : raw;
  const info = await stat(candidate).catch(() => null);
  return info?.isDirectory() ? candidate : null;
}

async function runColdRevParseTopology(
  cwd: string,
  runGit: RunGitCommand,
  logger: (Pick<Logger, "trace" | "warn"> & Partial<Pick<Logger, "debug">>) | undefined,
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

    const { lineCount, hasDoubleDash } = scanRevParseLines(stripTrailingNewline(stdout));
    // Embedded newline in one of the three paths produces >3 lines with no echoed `--` flag.
    if (lineCount <= 3 || hasDoubleDash) {
      return null;
    }

    const [topRes, gitDirRes, commonDirRes] = await Promise.all([
      runGit(["rev-parse", "--show-toplevel"], { cwd, envOverlay: READ_ONLY_GIT_ENV, logger }),
      runGit(["rev-parse", "--absolute-git-dir"], { cwd, envOverlay: READ_ONLY_GIT_ENV, logger }),
      runGit(["rev-parse", "--git-common-dir"], { cwd, envOverlay: READ_ONLY_GIT_ENV, logger }),
    ]);
    const [worktreeRoot, gitDir, commonDir] = await Promise.all([
      parseRevParseDirectoryWithEmbeddedNewline(cwd, topRes.stdout, false),
      parseRevParseDirectoryWithEmbeddedNewline(cwd, gitDirRes.stdout, false),
      parseRevParseDirectoryWithEmbeddedNewline(cwd, commonDirRes.stdout, true),
    ]);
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
  let invalidationGeneration = 0;

  const touchEntry = (key: string, entry: CachedTopologyEntry): void => {
    if (maxEntries <= 0) {
      return;
    }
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

  const computeTopologyStamp = async (input: {
    readonly normalizedCwd: string;
    readonly dirs: ValidatedGitDirs;
    readonly racyAnchorMs?: number;
  }): Promise<TopologyStamp | null> => {
    const { normalizedCwd, dirs, racyAnchorMs } = input;
    const stampedAtMs = options.now();
    const frozenNow = () => stampedAtMs;
    const globalResult = await options.globalConfigSigner.readGlobalAndSystemStamp({
      stampedAtMs,
      racyAnchorMs,
    });
    if (globalResult === null) {
      return null;
    }
    const globalConfigSig = `${globalResult.envKey}\0${[...globalResult.entries].sort().join("\0")}`;
    const dotGitPath = join(dirs.worktreeRoot, ".git");
    const [
      dotGitStamp,
      gitDirStamp,
      commonDirStamp,
      repoConfigStamp,
      worktreeConfigStamp,
      interveningStamp,
    ] = await Promise.all([
      readDotGitTopologyStamp({
        worktreeRoot: dirs.worktreeRoot,
        dotGitPath,
        stampedAtMs,
        racyAnchorMs,
      }),
      readGitDirPresenceStamp(dirs.gitDir),
      stampFile(join(dirs.gitDir, "commondir"), { now: frozenNow, racyAnchorMs }),
      stampFile(join(dirs.commonDir, "config"), { now: frozenNow, racyAnchorMs }),
      dirs.gitDir !== dirs.commonDir
        ? stampFile(join(dirs.gitDir, "config.worktree"), { now: frozenNow, racyAnchorMs })
        : Promise.resolve({ kind: "missing" as const, stamp: "missing" as const }),
      readInterveningDirsStamp(normalizedCwd, dirs.worktreeRoot),
    ]);
    if (
      dotGitStamp === null ||
      gitDirStamp === null ||
      !isUsableFileStamp(commonDirStamp) ||
      !isUsableFileStamp(repoConfigStamp) ||
      !isUsableFileStamp(worktreeConfigStamp) ||
      interveningStamp === null
    ) {
      return null;
    }
    const hasRacyHash =
      globalResult.hasRacyHash ||
      dotGitStamp.racyHashed ||
      (commonDirStamp.kind === "file" && commonDirStamp.racyHashed) ||
      (repoConfigStamp.kind === "file" && repoConfigStamp.racyHashed) ||
      (worktreeConfigStamp.kind === "file" && worktreeConfigStamp.racyHashed);
    return {
      stamp: [
        dotGitStamp.stamp,
        gitDirStamp,
        commonDirStamp.stamp,
        repoConfigStamp.stamp,
        worktreeConfigStamp.stamp,
        interveningStamp,
        globalConfigSig,
      ].join("\0"),
      stampedAtMs,
      hasRacyHash,
    };
  };

  const discoverCold = async (
    normalizedCwd: string,
    readOptions: TopologyReadOptions,
    canCache: boolean,
  ): Promise<ValidatedGitDirs | null> => {
    const effectiveCanCache = canCache && maxEntries > 0;
    const generationBefore = invalidationGeneration;
    const preDirs = effectiveCanCache ? await resolveGitDirsFromAncestors(normalizedCwd) : null;

    const effectiveRunGit = options.paseoHome
      ? withManagedGitDiscoveryCeiling(readOptions.runGit, options.paseoHome)
      : readOptions.runGit;

    let beforeStampResult: TopologyStamp | null = null;
    const readBracketStamp = async (): Promise<string | null> => {
      if (!effectiveCanCache || !preDirs) {
        return null;
      }
      const result = await computeTopologyStamp({
        normalizedCwd,
        dirs: preDirs,
        racyAnchorMs: getRacyAnchorMs(beforeStampResult),
      });
      if (beforeStampResult === null) {
        beforeStampResult = result;
      }
      return result ? result.stamp : null;
    };

    const { value: dirs, stableStamp } = await withBracketedStamp(readBracketStamp, () =>
      runColdRevParseTopology(normalizedCwd, effectiveRunGit, options.logger),
    );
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

    if (effectiveCanCache && stableStamp !== null && invalidationGeneration === generationBefore) {
      const sameDirs =
        preDirs !== null &&
        areEquivalentPaths(preDirs.worktreeRoot, dirs.worktreeRoot) &&
        areEquivalentPaths(preDirs.gitDir, dirs.gitDir);
      let finalStamp: TopologyStamp | null = sameDirs ? beforeStampResult : null;
      if (!sameDirs) {
        finalStamp = await computeTopologyStamp({ normalizedCwd, dirs });
      }
      if (finalStamp !== null && invalidationGeneration === generationBefore) {
        touchEntry(normalizedCwd, {
          cwd: normalizedCwd,
          dirs,
          stamp: finalStamp.stamp,
          stampedAtMs: finalStamp.stampedAtMs,
          hasRacyHash: finalStamp.hasRacyHash,
        });
      }
    }

    return dirs;
  };

  const tryMatchCachedTopology = async (
    normalizedCwd: string,
    cached: CachedTopologyEntry,
  ): Promise<ValidatedGitDirs | null> => {
    const current = await computeTopologyStamp({ normalizedCwd, dirs: cached.dirs });
    if (current !== null) {
      const match = await matchOrUpgradeAnchoredStamp({
        cached,
        current,
        restampAtAnchor: (racyAnchorMs) =>
          computeTopologyStamp({ normalizedCwd, dirs: cached.dirs, racyAnchorMs }),
      });
      if (match.matched) {
        touchEntry(normalizedCwd, { ...cached, ...match.stamp });
        return cached.dirs;
      }
    }
    entries.delete(normalizedCwd);
    return null;
  };

  return {
    async readTopology(
      cwd: string,
      readOptions: TopologyReadOptions,
    ): Promise<ValidatedGitDirs | null> {
      const normalizedCwd = resolve(cwd);
      const env = options.getEnv();
      const bypassCache =
        maxEntries <= 0 ||
        hasExternalRelocatingTopologyEnv(env) ||
        readRepositoryRootGitDir(normalizedCwd) !== null;

      if (bypassCache) {
        return discoverCold(normalizedCwd, readOptions, false);
      }

      if (!readOptions.force) {
        const cached = entries.get(normalizedCwd);
        if (cached) {
          const hit = await tryMatchCachedTopology(normalizedCwd, cached);
          if (hit !== null) {
            return hit;
          }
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

    invalidateWorktree(cwdOrGitDir: string): readonly string[] {
      invalidationGeneration += 1;
      const normalized = resolve(cwdOrGitDir);
      const affectedCommonDirs: string[] = [];
      for (const [key, entry] of entries) {
        if (
          areEquivalentPaths(key, normalized) ||
          areEquivalentPaths(entry.dirs.worktreeRoot, normalized) ||
          areEquivalentPaths(entry.dirs.gitDir, normalized)
        ) {
          affectedCommonDirs.push(entry.dirs.commonDir);
          entries.delete(key);
        }
      }
      for (const key of inFlight.keys()) {
        if (areEquivalentPaths(key, normalized)) {
          inFlight.delete(key);
        }
      }
      return affectedCommonDirs;
    },

    invalidateRepo(commonDir: string): void {
      invalidationGeneration += 1;
      const normalized = resolve(commonDir);
      for (const [key, entry] of entries) {
        if (areEquivalentPaths(entry.dirs.commonDir, normalized)) {
          entries.delete(key);
        }
      }
      inFlight.clear();
    },

    clear(): void {
      invalidationGeneration += 1;
      entries.clear();
      inFlight.clear();
    },
  };
}
