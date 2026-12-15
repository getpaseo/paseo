import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  PaseoConfigRawSchema,
  normalizeLifecycleCommands,
  type PaseoConfigRaw,
} from "@getpaseo/protocol/paseo-config-schema";
import { READ_ONLY_GIT_ENV } from "../../checkout-git-utils.js";
import { runGitCommand } from "../../../utils/run-git-command.js";

const HEX_OID_PATTERN = /^[0-9a-f]{40,64}$/i;
const MISSING_IN_REV_PATTERN =
  /does not exist in ['"]?(?:HEAD|[0-9a-f]{40,64})['"]?|exists on disk, but not in ['"]?(?:HEAD|[0-9a-f]{40,64})['"]?/i;
const COMMITTED_SETUP_CACHE_MAX = 256;
const GIT_SHOW_ENV = { ...READ_ONLY_GIT_ENV, LC_ALL: "C" };

interface CommittedSetupCacheEntry {
  headOid: string;
  committedSetup: readonly string[];
}

const committedSetupCache = new Map<string, CommittedSetupCacheEntry>();
const committedSetupInFlight = new Map<string, Promise<readonly string[]>>();

function stringArraysEqual(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function getCachedCommittedSetup(cacheKey: string, headOid: string): readonly string[] | null {
  const entry = committedSetupCache.get(cacheKey);
  if (!entry || entry.headOid !== headOid) {
    return null;
  }
  committedSetupCache.delete(cacheKey);
  committedSetupCache.set(cacheKey, entry);
  return entry.committedSetup;
}

function setCachedCommittedSetup(
  cacheKey: string,
  headOid: string,
  committedSetup: readonly string[],
): void {
  if (committedSetupCache.has(cacheKey)) {
    committedSetupCache.delete(cacheKey);
  } else if (committedSetupCache.size >= COMMITTED_SETUP_CACHE_MAX) {
    const oldestKey = committedSetupCache.keys().next().value;
    if (oldestKey !== undefined) {
      committedSetupCache.delete(oldestKey);
    }
  }
  committedSetupCache.set(cacheKey, { headOid, committedSetup });
}

async function resolveGitDirsFromAncestors(
  startDir: string,
): Promise<{ gitDir: string; commonDir: string } | null> {
  let current: string;
  try {
    current = await realpath(startDir);
  } catch {
    current = resolve(startDir);
  }
  while (true) {
    const dotGitPath = join(current, ".git");
    try {
      const stats = await stat(dotGitPath);
      if (stats.isDirectory()) {
        return { gitDir: dotGitPath, commonDir: await resolveCommonDir(dotGitPath) };
      }
      if (stats.isFile()) {
        const text = await readFile(dotGitPath, "utf8");
        const match = /^gitdir:\s*(.+)\r?$/m.exec(text);
        const rawGitDir = match?.[1]?.trim();
        if (!rawGitDir) {
          return null;
        }
        const gitDir = resolve(current, rawGitDir);
        return { gitDir, commonDir: await resolveCommonDir(gitDir) };
      }
    } catch {
      // Not present or unreadable at this directory; walk up to the ancestor.
    }
    const parent = dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

async function resolveCommonDir(gitDir: string): Promise<string> {
  try {
    const commonDirRel = (await readFile(join(gitDir, "commondir"), "utf8")).trim();
    return commonDirRel ? resolve(gitDir, commonDirRel) : gitDir;
  } catch {
    return gitDir;
  }
}

async function readHeadOidFromGitDir(gitDir: string, commonDir: string): Promise<string | null> {
  let headContent: string;
  try {
    headContent = (await readFile(join(gitDir, "HEAD"), "utf8")).trim();
  } catch {
    return null;
  }
  if (HEX_OID_PATTERN.test(headContent)) {
    return headContent.toLowerCase();
  }
  if (!headContent.startsWith("ref:")) {
    return null;
  }
  const refName = headContent.slice("ref:".length).trim();
  if (!refName || refName.includes("..")) {
    return null;
  }
  const refSegments = refName.split("/").filter((segment) => segment.length > 0);
  for (const baseDir of [gitDir, commonDir]) {
    try {
      const refValue = (await readFile(join(baseDir, ...refSegments), "utf8")).trim();
      if (HEX_OID_PATTERN.test(refValue)) {
        return refValue.toLowerCase();
      }
    } catch {
      // Fall through to commonDir / packed-refs.
    }
  }
  try {
    const packedRefs = await readFile(join(commonDir, "packed-refs"), "utf8");
    for (const rawLine of packedRefs.split("\n")) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || line.startsWith("^")) {
        continue;
      }
      const spaceIndex = line.indexOf(" ");
      if (spaceIndex <= 0) {
        continue;
      }
      const oid = line.slice(0, spaceIndex);
      const name = line.slice(spaceIndex + 1);
      if (name === refName && HEX_OID_PATTERN.test(oid)) {
        return oid.toLowerCase();
      }
    }
  } catch {
    // No packed-refs file.
  }
  return null;
}

async function readCommittedSetupFromGit(
  repoRoot: string,
  revision: string,
): Promise<readonly string[]> {
  try {
    const { stdout } = await runGitCommand(["show", `${revision}:./paseo.json`], {
      cwd: repoRoot,
      envOverlay: GIT_SHOW_ENV,
    });
    const parsed = PaseoConfigRawSchema.parse(JSON.parse(stdout));
    return normalizeLifecycleCommands(parsed.worktree?.setup);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (MISSING_IN_REV_PATTERN.test(message)) {
      return [];
    }
    throw error;
  }
}

async function resolveCommittedWorktreeSetup(repoRoot: string): Promise<readonly string[]> {
  const normalizedRoot = resolve(repoRoot);
  const gitDirs = await resolveGitDirsFromAncestors(normalizedRoot);
  if (!gitDirs) {
    throw new Error(`Not a git repository: ${repoRoot}`);
  }

  const headOid = await readHeadOidFromGitDir(gitDirs.gitDir, gitDirs.commonDir);
  if (headOid !== null) {
    const cached = getCachedCommittedSetup(normalizedRoot, headOid);
    if (cached !== null) {
      return cached;
    }
  }

  const inFlightKey = `${normalizedRoot}\0${headOid ?? "uncached"}`;
  const existing = committedSetupInFlight.get(inFlightKey);
  if (existing) {
    return existing;
  }

  const pending = readCommittedSetupFromGit(normalizedRoot, headOid ?? "HEAD")
    .then((committedSetup) => {
      if (headOid !== null) {
        setCachedCommittedSetup(normalizedRoot, headOid, committedSetup);
      }
      return committedSetup;
    })
    .finally(() => {
      committedSetupInFlight.delete(inFlightKey);
    });

  committedSetupInFlight.set(inFlightKey, pending);
  return pending;
}

/**
 * Compares the normalized `worktree.setup` commands in `currentConfig` against `HEAD:./paseo.json`.
 */
export async function hasUncommittedWorktreeSetupChanges(input: {
  repoRoot: string;
  currentConfig: PaseoConfigRaw | null;
}): Promise<boolean> {
  const currentSetup = normalizeLifecycleCommands(input.currentConfig?.worktree?.setup);
  const committedSetup = await resolveCommittedWorktreeSetup(input.repoRoot);
  return !stringArraysEqual(currentSetup, committedSetup);
}
