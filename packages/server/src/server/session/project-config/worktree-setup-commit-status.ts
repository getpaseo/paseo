import { resolve } from "node:path";
import {
  PaseoConfigRawSchema,
  normalizeLifecycleCommands,
  type PaseoConfigRaw,
} from "@getpaseo/protocol/paseo-config-schema";
import {
  readValidatedHeadState,
  resolveGitDirsFromAncestors,
} from "../../../git-metadata/index.js";
import { READ_ONLY_GIT_ENV } from "../../checkout-git-utils.js";
import { parseConfigText } from "../../daemon-config-layout.js";
import { runGitCommand } from "../../../utils/run-git-command.js";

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

async function readCommittedSetupFromGit(
  repoRoot: string,
  revision: string,
): Promise<readonly string[]> {
  try {
    const { stdout } = await runGitCommand(["show", `${revision}:./paseo.json`], {
      cwd: repoRoot,
      envOverlay: GIT_SHOW_ENV,
    });
    const parsed = PaseoConfigRawSchema.parse(parseConfigText(stdout));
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

  const headState = await readValidatedHeadState(gitDirs);
  const headOid =
    headState.kind === "branch" || headState.kind === "detached" ? headState.headOid : null;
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
