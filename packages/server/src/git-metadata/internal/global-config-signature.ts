import os from "node:os";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { looksLikeDefiniteWindowsPath, normalizePathForComparison } from "../../utils/path.js";
import { type ParsedConfigIncludes, parseIncludedConfigMetadata } from "./config-include-parser.js";
import { stampFile } from "./file-stamp.js";
import { hasRelocatingGitRefEnv } from "./head-reader.js";
import { readSafeUtf8File } from "./safe-file-read.js";
import { createSystemConfigDiscovery } from "./system-config-discovery.js";

const MAX_INCLUDE_CACHE_ENTRIES = 64;
const MAX_INCLUDE_DEPTH = 16;
const MAX_CONFIG_FILE_BYTES = 4 * 1024 * 1024; // 4 MiB cap for static include discovery

interface CachedParsedIncludes extends ParsedConfigIncludes {
  readonly fileStamp: string;
}

export interface StampedConfigTreeResult {
  readonly entries: string[];
  readonly hasConditionalInclude: boolean;
  readonly hasOnBranch: boolean;
  readonly hasRacyHash: boolean;
}

export interface GlobalAndSystemStampResult {
  readonly envKey: string;
  readonly home: string;
  readonly entries: string[];
  readonly visitedKeys: Set<string>;
  readonly candidateKeys: ReadonlySet<string>;
  readonly hasConditionalInclude: boolean;
  readonly hasOnBranch: boolean;
  readonly hasRacyHash: boolean;
}

export interface StampConfigTreesOptions {
  readonly configPaths: readonly string[];
  readonly home: string;
  readonly visited: Set<string>;
  readonly racyAnchorMs?: number;
  readonly now?: () => number;
}

export interface ReadGlobalAndSystemStampOptions {
  readonly racyAnchorMs?: number;
  readonly now?: () => number;
}

export interface GlobalConfigSigner {
  readGlobalAndSystemStamp(
    options?: ReadGlobalAndSystemStampOptions,
  ): Promise<GlobalAndSystemStampResult | null>;
  stampConfigTrees(input: StampConfigTreesOptions): Promise<StampedConfigTreeResult | null>;
  recordDiscoveredSystemConfigFiles(input: {
    readonly originFiles: readonly string[];
    readonly conditionalIncludeTargets: readonly string[];
    readonly candidateKeys: ReadonlySet<string>;
    readonly commonDir: string;
    readonly gitDir: string;
  }): void;
  clear(): void;
}

export interface GlobalConfigSignerOptions {
  readonly getEnv: () => NodeJS.ProcessEnv;
  readonly now: () => number;
}

export function normalizeConfigPathKey(configPath: string): string {
  return process.platform === "win32" ? normalize(configPath) : configPath;
}

export function normalizeConfigContainmentKey(filePath: string): string {
  const resolved = resolve(filePath);
  return normalizePathForComparison(resolved, looksLikeDefiniteWindowsPath(resolved));
}

export function isPathWithinConfigDirectory(filePath: string, directory: string): boolean {
  const rel = relative(
    normalizeConfigContainmentKey(directory),
    normalizeConfigContainmentKey(filePath),
  );
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function resolveGitHomeDirectories(env: NodeJS.ProcessEnv): {
  readonly home: string;
  readonly xdgConfigHome: string;
} {
  let home = env.HOME ?? "";
  if (!home && process.platform === "win32") {
    home =
      env.USERPROFILE || (env.HOMEDRIVE && env.HOMEPATH ? `${env.HOMEDRIVE}${env.HOMEPATH}` : "");
  }
  if (!home) {
    home = os.homedir();
  }
  const xdgConfigHome = env.XDG_CONFIG_HOME || join(home, ".config");
  return { home, xdgConfigHome };
}

function hasRelativeConfigEnvOverride(env: NodeJS.ProcessEnv): boolean {
  if (env.GIT_CONFIG_GLOBAL && !isAbsolute(env.GIT_CONFIG_GLOBAL)) {
    return true;
  }
  if (env.GIT_CONFIG_SYSTEM && !isAbsolute(env.GIT_CONFIG_SYSTEM)) {
    return true;
  }
  return false;
}

export function hasGitConfigFileEnvOverride(env: NodeJS.ProcessEnv): boolean {
  return env.GIT_CONFIG !== undefined;
}

export function hasUnsignableGitConfigEnv(env: NodeJS.ProcessEnv): boolean {
  if (
    hasRelocatingGitRefEnv(env) ||
    hasRelativeConfigEnvOverride(env) ||
    hasGitConfigFileEnvOverride(env)
  ) {
    return true;
  }
  const count = env.GIT_CONFIG_COUNT;
  if (count !== undefined && count !== "" && count !== "0") {
    return true;
  }
  return Boolean(env.GIT_CONFIG_PARAMETERS);
}

function buildConfigEnvSignatureKey(env: NodeJS.ProcessEnv): string {
  return JSON.stringify([
    env.GIT_TEST_ASSUME_DIFFERENT_OWNER ?? null,
    env.GIT_CONFIG_NOSYSTEM ?? null,
    env.GIT_CONFIG_SYSTEM ?? null,
    env.GIT_CONFIG_GLOBAL ?? null,
    env.HOME ?? null,
    env.XDG_CONFIG_HOME ?? null,
    env.USERPROFILE ?? null,
    env.HOMEDRIVE ?? null,
    env.HOMEPATH ?? null,
    env.PROGRAMDATA ?? null,
  ]);
}

/**
 * Creates an instance-scoped signer for global/XDG/system Git configuration files
 * (including `[include]` / `[includeIf]` chains) so `safe.directory` changes invalidate
 * cached topology immediately without holding any module-level mutable state.
 */
export function createGlobalConfigSigner(options: GlobalConfigSignerOptions): GlobalConfigSigner {
  const parsedIncludesCache = new Map<string, CachedParsedIncludes>();
  const systemDiscovery = createSystemConfigDiscovery({ now: options.now });

  const setCachedIncludes = (key: string, entry: CachedParsedIncludes): void => {
    if (parsedIncludesCache.has(key)) {
      parsedIncludesCache.delete(key);
    } else if (parsedIncludesCache.size >= MAX_INCLUDE_CACHE_ENTRIES) {
      const oldest = parsedIncludesCache.keys().next().value;
      if (oldest !== undefined) {
        parsedIncludesCache.delete(oldest);
      }
    }
    parsedIncludesCache.set(key, entry);
  };

  const readParsedIncludes = async (input: {
    readonly configPath: string;
    readonly visitKey: string;
    readonly fileStamp: string;
    readonly prefetchedText: string | undefined;
    readonly home: string;
  }): Promise<ParsedConfigIncludes | null> => {
    const cached = parsedIncludesCache.get(input.visitKey);
    if (cached && cached.fileStamp === input.fileStamp) {
      return cached;
    }
    let configText = input.prefetchedText;
    if (configText === undefined) {
      const read = await readSafeUtf8File(input.configPath, { maxBytes: MAX_CONFIG_FILE_BYTES });
      if (read.kind === "missing") {
        parsedIncludesCache.delete(input.visitKey);
        return { paths: [], hasConditionalInclude: false, hasOnBranch: false };
      }
      if (read.kind !== "ok") {
        return null;
      }
      configText = read.text;
    }
    const parsed = parseIncludedConfigMetadata({
      configText,
      baseDir: dirname(input.configPath),
      home: input.home,
    });
    if (parsed === null) {
      return null;
    }
    setCachedIncludes(input.visitKey, { fileStamp: input.fileStamp, ...parsed });
    return parsed;
  };

  const stampConfigTree = async (input: {
    readonly configPath: string;
    readonly home: string;
    readonly visited: Set<string>;
    readonly depth: number;
    readonly now: () => number;
    readonly racyAnchorMs?: number;
  }): Promise<StampedConfigTreeResult | null> => {
    const { configPath, home, visited, depth, now, racyAnchorMs } = input;
    if (depth > MAX_INCLUDE_DEPTH) {
      return null;
    }
    const visitKey = normalizeConfigPathKey(configPath);
    if (visited.has(visitKey)) {
      return { entries: [], hasConditionalInclude: false, hasOnBranch: false, hasRacyHash: false };
    }
    visited.add(visitKey);

    const stamped = await stampFile(configPath, {
      now,
      racyAnchorMs,
      includeContentText: true,
    });
    if (stamped.kind === "unsignable" || stamped.kind === "directory") {
      return null;
    }
    if (stamped.kind === "missing") {
      parsedIncludesCache.delete(visitKey);
      return {
        entries: [`${visitKey}\0missing`],
        hasConditionalInclude: false,
        hasOnBranch: false,
        hasRacyHash: false,
      };
    }

    const ownEntry = `${visitKey}\0${stamped.stamp}`;
    const included = await readParsedIncludes({
      configPath,
      visitKey,
      fileStamp: stamped.stamp,
      prefetchedText: stamped.contentText,
      home,
    });
    if (included === null) {
      return null;
    }
    const entries = [ownEntry];
    let hasConditionalInclude = included.hasConditionalInclude;
    let hasOnBranch = included.hasOnBranch;
    let hasRacyHash = stamped.racyHashed;
    for (const includedPath of included.paths) {
      const child = await stampConfigTree({
        configPath: includedPath,
        home,
        visited,
        depth: depth + 1,
        now,
        racyAnchorMs,
      });
      if (child === null) {
        return null;
      }
      entries.push(...child.entries);
      hasConditionalInclude ||= child.hasConditionalInclude;
      hasOnBranch ||= child.hasOnBranch;
      hasRacyHash ||= child.hasRacyHash;
    }
    return { entries, hasConditionalInclude, hasOnBranch, hasRacyHash };
  };

  const stampConfigTrees = async (
    input: StampConfigTreesOptions,
  ): Promise<StampedConfigTreeResult | null> => {
    const stampedAtMs = (input.now ?? options.now)();
    const frozenNow = () => stampedAtMs;
    const entries: string[] = [];
    let hasConditionalInclude = false;
    let hasOnBranch = false;
    let hasRacyHash = false;
    for (const configPath of input.configPaths) {
      const tree = await stampConfigTree({
        configPath,
        home: input.home,
        visited: input.visited,
        depth: 0,
        now: frozenNow,
        racyAnchorMs: input.racyAnchorMs,
      });
      if (tree === null) {
        return null;
      }
      entries.push(...tree.entries);
      hasConditionalInclude ||= tree.hasConditionalInclude;
      hasOnBranch ||= tree.hasOnBranch;
      hasRacyHash ||= tree.hasRacyHash;
    }
    return { entries, hasConditionalInclude, hasOnBranch, hasRacyHash };
  };

  const readGlobalAndSystemStamp = async (
    stampOptions?: ReadGlobalAndSystemStampOptions,
  ): Promise<GlobalAndSystemStampResult | null> => {
    const stampedAtMs = (stampOptions?.now ?? options.now)();
    const frozenNow = () => stampedAtMs;
    const racyAnchorMs = stampOptions?.racyAnchorMs;
    const env = options.getEnv();
    if (hasUnsignableGitConfigEnv(env)) {
      return null;
    }
    const { home, xdgConfigHome } = resolveGitHomeDirectories(env);
    let globalPaths: string[];
    if (env.GIT_CONFIG_GLOBAL === undefined) {
      globalPaths = [join(xdgConfigHome, "git", "config"), join(home, ".gitconfig")];
    } else if (env.GIT_CONFIG_GLOBAL) {
      globalPaths = [env.GIT_CONFIG_GLOBAL];
    } else {
      globalPaths = [];
    }

    const systemPaths = await systemDiscovery.resolveSystemConfigPaths(env);
    if (systemPaths === null) {
      return null;
    }

    const allPaths = [...globalPaths, ...systemPaths];
    const candidateKeys = new Set(
      allPaths.map((configPath) => normalizeConfigContainmentKey(configPath)),
    );
    const visitedKeys = new Set<string>();
    const tree = await stampConfigTrees({
      configPaths: allPaths,
      home,
      visited: visitedKeys,
      now: frozenNow,
      racyAnchorMs,
    });
    if (tree === null) {
      return null;
    }
    return {
      envKey: buildConfigEnvSignatureKey(env),
      home,
      entries: tree.entries,
      visitedKeys,
      candidateKeys,
      hasConditionalInclude: tree.hasConditionalInclude,
      hasOnBranch: tree.hasOnBranch,
      hasRacyHash: tree.hasRacyHash,
    };
  };

  return {
    readGlobalAndSystemStamp,
    stampConfigTrees,

    recordDiscoveredSystemConfigFiles(input): void {
      systemDiscovery.recordDiscoveredFiles({
        ...input,
        env: options.getEnv(),
        normalizeContainmentKey: normalizeConfigContainmentKey,
        isPathWithinDirectory: isPathWithinConfigDirectory,
      });
    },

    clear(): void {
      parsedIncludesCache.clear();
      systemDiscovery.clear();
    },
  };
}
