import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { areEquivalentPaths } from "../../utils/path.js";
import type { ParsedGitConfigWithOrigin } from "./config-snapshot.js";
import { stampFile } from "./file-stamp.js";
import type { ValidatedGitDirs } from "./git-dir-layout.js";
import {
  type GlobalConfigSigner,
  isPathWithinConfigDirectory,
  normalizeConfigContainmentKey,
  normalizeConfigPathKey,
} from "./global-config-signature.js";
import { readValidatedHeadState } from "./head-reader.js";

export type ConfigSignatureScope = "shared" | "worktree";

export interface ConfigSignatureResult {
  readonly stamp: string;
  readonly scope: ConfigSignatureScope;
  readonly home: string;
  readonly stampedAtMs: number;
  readonly hasRacyHash: boolean;
  readonly worktreeConfigPresent: boolean;
  readonly hasConditionalInclude: boolean;
  readonly hasOnBranchInclude: boolean;
  readonly visitedKeys: ReadonlySet<string>;
  readonly candidateKeys: ReadonlySet<string>;
}

export interface ConfigSignerOptions {
  readonly globalConfigSigner: GlobalConfigSigner;
  readonly getEnv: () => NodeJS.ProcessEnv;
  readonly now: () => number;
}

export interface ComputeConfigSignatureOptions {
  readonly requireWorktreeScope?: boolean;
  readonly forceOnBranchHead?: boolean;
  readonly extraPaths?: readonly string[];
  readonly racyAnchorMs?: number;
  readonly now?: () => number;
}

export interface ConfigSigner {
  computeSignature(
    dirs: ValidatedGitDirs,
    options?: ComputeConfigSignatureOptions,
  ): Promise<ConfigSignatureResult | null>;
  isWorktreeConfigMissing(
    gitDir: string,
    options?: { readonly now?: () => number },
  ): Promise<"missing" | "present" | "unsignable">;
  recordDiscoveredSystemConfigFiles(input: {
    readonly parsed: ParsedGitConfigWithOrigin;
    readonly candidateKeys: ReadonlySet<string>;
    readonly dirs: ValidatedGitDirs;
  }): void;
}

async function readOnBranchHeadStamp(
  dirs: ValidatedGitDirs,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  const headState = await readValidatedHeadState(dirs, { env });
  if (headState.kind === "fallback") {
    // Fails closed on reftable `.invalid`, symlinks, transient locks, or relocating env.
    return null;
  }
  if (headState.kind === "branch") {
    return `branch:${headState.branch}`;
  }
  if (headState.kind === "unborn") {
    return `unborn:${headState.branch}`;
  }
  return `detached:${headState.rebaseBranch ?? ""}`;
}

async function resolveOptionalHeadPart(input: {
  readonly scope: ConfigSignatureScope;
  readonly hasOnBranchInclude: boolean;
  readonly forceOnBranchHead: boolean | undefined;
  readonly dirs: ValidatedGitDirs;
  readonly env: NodeJS.ProcessEnv;
}): Promise<string | null> {
  if (input.scope !== "worktree") {
    return "";
  }
  if (!input.hasOnBranchInclude && !input.forceOnBranchHead) {
    return "";
  }
  return readOnBranchHeadStamp(input.dirs, input.env);
}

export async function areAllConfigPathsStamped(
  paths: readonly string[],
  visitedKeys: ReadonlySet<string>,
): Promise<boolean> {
  if (paths.length === 0) {
    return true;
  }
  const visitedContainment = new Set<string>();
  for (const key of visitedKeys) {
    visitedContainment.add(normalizeConfigContainmentKey(key));
  }

  let visitedRealContainment: Set<string> | null = null;
  const ensureVisitedReal = async (): Promise<Set<string>> => {
    if (visitedRealContainment !== null) {
      return visitedRealContainment;
    }
    const resolvedSet = new Set<string>();
    for (const key of visitedKeys) {
      const real = await realpath(key).catch(() => null);
      if (real !== null) {
        resolvedSet.add(normalizeConfigContainmentKey(real));
      }
    }
    visitedRealContainment = resolvedSet;
    return resolvedSet;
  };

  for (const candidate of paths) {
    const logicalKey = normalizeConfigContainmentKey(candidate);
    if (visitedContainment.has(logicalKey)) {
      continue;
    }
    const realCandidate = await realpath(candidate).catch(() => null);
    if (realCandidate !== null) {
      const realKey = normalizeConfigContainmentKey(realCandidate);
      if (visitedContainment.has(realKey)) {
        continue;
      }
      const realVisited = await ensureVisitedReal();
      if (realVisited.has(realKey)) {
        continue;
      }
    } else {
      const realVisited = await ensureVisitedReal();
      if (realVisited.has(logicalKey)) {
        continue;
      }
    }
    return false;
  }
  return true;
}

export async function hasWorktreeScopedConfigInput(
  parsed: ParsedGitConfigWithOrigin,
  dirs: ValidatedGitDirs,
): Promise<boolean> {
  const worktreeConfigPath = join(dirs.gitDir, "config.worktree");
  const worktreeConfigLogicalKey = normalizeConfigContainmentKey(worktreeConfigPath);
  const worktreeConfigReal = await realpath(worktreeConfigPath).catch(() => null);
  const worktreeConfigRealKey = worktreeConfigReal
    ? normalizeConfigContainmentKey(worktreeConfigReal)
    : null;

  for (const originFile of parsed.originFiles) {
    const originLogicalKey = normalizeConfigContainmentKey(originFile);
    if (originLogicalKey === worktreeConfigLogicalKey) {
      return true;
    }
    if (worktreeConfigRealKey !== null) {
      const originReal = await realpath(originFile).catch(() => null);
      if (originReal && normalizeConfigContainmentKey(originReal) === worktreeConfigRealKey) {
        return true;
      }
    }
  }

  if (areEquivalentPaths(dirs.gitDir, dirs.commonDir)) {
    return false;
  }

  const realGitDir = await realpath(dirs.gitDir).catch(() => dirs.gitDir);
  const allFiles = [
    ...parsed.originFiles,
    ...parsed.includeTargets,
    ...parsed.conditionalIncludeTargets,
  ];
  for (const filePath of allFiles) {
    if (
      isPathWithinConfigDirectory(filePath, dirs.gitDir) ||
      isPathWithinConfigDirectory(filePath, realGitDir)
    ) {
      return true;
    }
    const realFile = await realpath(filePath).catch(() => null);
    if (
      realFile &&
      (isPathWithinConfigDirectory(realFile, dirs.gitDir) ||
        isPathWithinConfigDirectory(realFile, realGitDir))
    ) {
      return true;
    }
  }
  return false;
}

interface ConfigTreeFlags {
  readonly hasConditionalInclude: boolean;
  readonly hasOnBranch: boolean;
  readonly hasRacyHash: boolean;
}

interface MutableConfigFlags {
  hasConditionalInclude: boolean;
  hasOnBranchInclude: boolean;
  hasRacyHash: boolean;
}

function mergeConfigTreeFlags(target: MutableConfigFlags, addition: ConfigTreeFlags): void {
  target.hasConditionalInclude ||= addition.hasConditionalInclude;
  target.hasOnBranchInclude ||= addition.hasOnBranch;
  target.hasRacyHash ||= addition.hasRacyHash;
}

export function createConfigSigner(options: ConfigSignerOptions): ConfigSigner {
  const { globalConfigSigner, getEnv, now } = options;

  const isWorktreeConfigMissing = async (
    gitDir: string,
    stampOptions?: { readonly now?: () => number },
  ): Promise<"missing" | "present" | "unsignable"> => {
    const stamped = await stampFile(join(gitDir, "config.worktree"), {
      now: stampOptions?.now ?? now,
    });
    if (stamped.kind === "missing") {
      return "missing";
    }
    if (stamped.kind === "file") {
      return "present";
    }
    return "unsignable";
  };

  const appendWorktreeConfigEntries = async (input: {
    readonly worktreeConfigPath: string;
    readonly worktreeConfigPresent: boolean;
    readonly home: string;
    readonly visited: Set<string>;
    readonly entries: string[];
    readonly now: () => number;
    readonly racyAnchorMs?: number;
  }): Promise<ConfigTreeFlags | null> => {
    if (!input.worktreeConfigPresent) {
      const wtKey = normalizeConfigPathKey(input.worktreeConfigPath);
      input.visited.add(wtKey);
      input.entries.push(`${wtKey}\0missing`);
      return { hasConditionalInclude: false, hasOnBranch: false, hasRacyHash: false };
    }
    const wtTree = await globalConfigSigner.stampConfigTrees({
      configPaths: [input.worktreeConfigPath],
      home: input.home,
      visited: input.visited,
      now: input.now,
      racyAnchorMs: input.racyAnchorMs,
    });
    if (wtTree === null) {
      return null;
    }
    input.entries.push(...wtTree.entries);
    return {
      hasConditionalInclude: wtTree.hasConditionalInclude,
      hasOnBranch: wtTree.hasOnBranch,
      hasRacyHash: wtTree.hasRacyHash,
    };
  };

  const appendConfigPaths = async (input: {
    readonly paths: readonly string[] | undefined;
    readonly home: string;
    readonly visited: Set<string>;
    readonly entries: string[];
    readonly now: () => number;
    readonly racyAnchorMs?: number;
  }): Promise<ConfigTreeFlags | null> => {
    if (!input.paths || input.paths.length === 0) {
      return { hasConditionalInclude: false, hasOnBranch: false, hasRacyHash: false };
    }
    const tree = await globalConfigSigner.stampConfigTrees({
      configPaths: input.paths,
      home: input.home,
      visited: input.visited,
      now: input.now,
      racyAnchorMs: input.racyAnchorMs,
    });
    if (tree === null) {
      return null;
    }
    input.entries.push(...tree.entries);
    return {
      hasConditionalInclude: tree.hasConditionalInclude,
      hasOnBranch: tree.hasOnBranch,
      hasRacyHash: tree.hasRacyHash,
    };
  };

  return {
    isWorktreeConfigMissing,

    async computeSignature(
      dirs: ValidatedGitDirs,
      computeOptions: ComputeConfigSignatureOptions = {},
    ): Promise<ConfigSignatureResult | null> {
      const stampedAtMs = (computeOptions.now ?? now)();
      // Freeze the clock for every nested stamp so all files share `stampedAtMs` as their cutoff.
      const frozenNow = () => stampedAtMs;
      const racyAnchorMs = computeOptions.racyAnchorMs;
      const globalResult = await globalConfigSigner.readGlobalAndSystemStamp({
        racyAnchorMs,
        now: frozenNow,
      });
      if (globalResult === null) {
        return null;
      }

      const worktreeConfigPath = join(dirs.gitDir, "config.worktree");
      const worktreeConfigStatus = await isWorktreeConfigMissing(dirs.gitDir, { now: frozenNow });
      if (worktreeConfigStatus === "unsignable") {
        return null;
      }
      const worktreeConfigPresent = worktreeConfigStatus === "present";

      const visited = new Set<string>(globalResult.visitedKeys);
      const entries = [...globalResult.entries];
      const repoResult = await appendConfigPaths({
        paths: [join(dirs.commonDir, "config")],
        home: globalResult.home,
        visited,
        entries,
        now: frozenNow,
        racyAnchorMs,
      });
      if (repoResult === null) {
        return null;
      }

      const flags: MutableConfigFlags = {
        hasConditionalInclude: globalResult.hasConditionalInclude,
        hasOnBranchInclude: globalResult.hasOnBranch,
        hasRacyHash: globalResult.hasRacyHash,
      };
      mergeConfigTreeFlags(flags, repoResult);

      const scope: ConfigSignatureScope =
        computeOptions.requireWorktreeScope || worktreeConfigPresent || flags.hasConditionalInclude
          ? "worktree"
          : "shared";

      if (scope === "worktree") {
        const wtResult = await appendWorktreeConfigEntries({
          worktreeConfigPath,
          worktreeConfigPresent,
          home: globalResult.home,
          visited,
          entries,
          now: frozenNow,
          racyAnchorMs,
        });
        if (wtResult === null) {
          return null;
        }
        mergeConfigTreeFlags(flags, wtResult);
      }

      const extraResult = await appendConfigPaths({
        paths: computeOptions.extraPaths,
        home: globalResult.home,
        visited,
        entries,
        now: frozenNow,
        racyAnchorMs,
      });
      if (extraResult === null) {
        return null;
      }
      mergeConfigTreeFlags(flags, extraResult);

      const headPart = await resolveOptionalHeadPart({
        scope,
        hasOnBranchInclude: flags.hasOnBranchInclude,
        forceOnBranchHead: computeOptions.forceOnBranchHead,
        dirs,
        env: getEnv(),
      });
      if (headPart === null) {
        return null;
      }

      entries.sort();
      const stamp = `${globalResult.envKey}\0${scope}\0${headPart}\0${entries.join("\0")}`;
      return {
        stamp,
        scope,
        home: globalResult.home,
        stampedAtMs,
        hasRacyHash: flags.hasRacyHash,
        worktreeConfigPresent,
        hasConditionalInclude: flags.hasConditionalInclude,
        hasOnBranchInclude: flags.hasOnBranchInclude,
        visitedKeys: visited,
        candidateKeys: globalResult.candidateKeys,
      };
    },

    recordDiscoveredSystemConfigFiles(input): void {
      globalConfigSigner.recordDiscoveredSystemConfigFiles({
        originFiles: input.parsed.originFiles,
        conditionalIncludeTargets: input.parsed.conditionalIncludeTargets,
        candidateKeys: input.candidateKeys,
        commonDir: input.dirs.commonDir,
        gitDir: input.dirs.gitDir,
      });
    },
  };
}
