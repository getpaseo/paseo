import { access, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { windowsPathEntries } from "@getpaseo/plugin/internal/windows-command";
import { ownRetainedString } from "./own-retained-string.js";

const MAX_DISCOVERED_SYSTEM_CONFIGS = 16;
const GIT_PATH_LOOKUP_TTL_MS = 30_000;

interface CachedGitBinaryLookup {
  readonly pathEnv: string;
  readonly expiresAt: number;
  readonly candidate: string | null;
}

export interface SystemConfigDiscovery {
  resolveSystemConfigPaths(env: NodeJS.ProcessEnv): Promise<string[] | null>;
  recordDiscoveredFiles(input: {
    readonly env: NodeJS.ProcessEnv;
    readonly originFiles: readonly string[];
    readonly conditionalIncludeTargets: readonly string[];
    readonly candidateKeys: ReadonlySet<string>;
    readonly commonDir: string;
    readonly gitDir: string;
    readonly normalizeContainmentKey: (filePath: string) => string;
    readonly isPathWithinDirectory: (filePath: string, directory: string) => boolean;
  }): void;
  clear(): void;
}

/** Matches Git's `git_env_bool("GIT_CONFIG_NOSYSTEM", 0)` semantics. */
function isGitConfigNoSystemEnabled(raw: string | undefined): boolean {
  if (raw === undefined) {
    return false;
  }
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === "" ||
    normalized === "0" ||
    normalized === "false" ||
    normalized === "no" ||
    normalized === "off"
  ) {
    return false;
  }
  if (normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on") {
    return true;
  }
  if (/^-?\d+$/.test(normalized)) {
    return Number(normalized) !== 0;
  }
  return false;
}

async function scanPathForGitBinary(
  pathEnv: string,
  platform: NodeJS.Platform,
): Promise<string | null> {
  const names = platform === "win32" ? ["git.exe", "git.cmd"] : ["git"];
  const pathEntries = platform === "win32" ? windowsPathEntries(pathEnv) : pathEnv.split(":");
  for (const rawDir of pathEntries) {
    const dir = rawDir.trim();
    if (!dir) {
      continue;
    }
    for (const name of names) {
      const candidate = join(dir, name);
      try {
        await access(candidate);
        return candidate;
      } catch {
        // Continue scanning PATH.
      }
    }
  }
  return null;
}

export function createSystemConfigDiscovery(options: {
  readonly now: () => number;
  readonly platform?: NodeJS.Platform;
}): SystemConfigDiscovery {
  const platform = options.platform ?? process.platform;
  const discoveredSystemConfigs = new Map<string, string>();
  let gitBinaryLookup: CachedGitBinaryLookup | null = null;

  const findGitBinaryOnPath = async (env: NodeJS.ProcessEnv): Promise<string | null> => {
    const pathEnv = env.PATH ?? env.Path ?? "";
    const nowMs = options.now();
    if (
      gitBinaryLookup &&
      gitBinaryLookup.pathEnv === pathEnv &&
      nowMs < gitBinaryLookup.expiresAt
    ) {
      if (gitBinaryLookup.candidate === null) {
        return null;
      }
      try {
        await access(gitBinaryLookup.candidate);
        return gitBinaryLookup.candidate;
      } catch {
        // Binary moved or disappeared; rescan below.
      }
    }
    const candidate = await scanPathForGitBinary(pathEnv, platform);
    gitBinaryLookup = {
      pathEnv,
      expiresAt: nowMs + GIT_PATH_LOOKUP_TTL_MS,
      candidate,
    };
    return candidate;
  };

  const setDiscoveredSystemConfig = (key: string, filePath: string): void => {
    if (discoveredSystemConfigs.has(key)) {
      discoveredSystemConfigs.delete(key);
    } else if (discoveredSystemConfigs.size >= MAX_DISCOVERED_SYSTEM_CONFIGS) {
      const oldest = discoveredSystemConfigs.keys().next().value;
      if (oldest !== undefined) {
        discoveredSystemConfigs.delete(oldest);
      }
    }
    discoveredSystemConfigs.set(key, ownRetainedString(filePath));
  };

  return {
    async resolveSystemConfigPaths(env: NodeJS.ProcessEnv): Promise<string[] | null> {
      if (isGitConfigNoSystemEnabled(env.GIT_CONFIG_NOSYSTEM)) {
        return [];
      }
      const paths = new Set<string>();
      if (platform === "win32" && env.PROGRAMDATA) {
        paths.add(join(env.PROGRAMDATA, "Git", "config"));
      }
      if (env.GIT_CONFIG_SYSTEM !== undefined) {
        if (env.GIT_CONFIG_SYSTEM) {
          paths.add(env.GIT_CONFIG_SYSTEM);
        }
        return [...paths];
      }
      if (platform === "win32") {
        const gitExe = await findGitBinaryOnPath(env);
        if (!gitExe || !isAbsolute(gitExe)) {
          return null;
        }
        const binDir = dirname(gitExe);
        const parentDir = dirname(binDir);
        const grandParentDir = dirname(parentDir);
        paths.add(join(parentDir, "etc", "gitconfig"));
        paths.add(join(parentDir, "mingw64", "etc", "gitconfig"));
        paths.add(join(grandParentDir, "etc", "gitconfig"));
        for (const discovered of discoveredSystemConfigs.values()) {
          paths.add(discovered);
        }
        return [...paths];
      }

      paths.add("/etc/gitconfig");
      paths.add("/usr/local/etc/gitconfig");
      paths.add("/opt/homebrew/etc/gitconfig");
      for (const discovered of discoveredSystemConfigs.values()) {
        paths.add(discovered);
      }
      if (platform === "darwin") {
        paths.add("/Library/Developer/CommandLineTools/usr/share/git-core/gitconfig");
        paths.add("/Applications/Xcode.app/Contents/Developer/usr/share/git-core/gitconfig");
      }
      const gitBin = await findGitBinaryOnPath(env);
      if (gitBin) {
        const resolvedBin = await realpath(gitBin).catch(() => gitBin);
        const prefix = dirname(dirname(resolvedBin));
        paths.add(join(prefix, "etc", "gitconfig"));
        paths.add(join(prefix, "share", "git-core", "gitconfig"));
      }
      return [...paths];
    },

    recordDiscoveredFiles(input): void {
      if (
        isGitConfigNoSystemEnabled(input.env.GIT_CONFIG_NOSYSTEM) ||
        input.env.GIT_CONFIG_SYSTEM
      ) {
        return;
      }
      const conditionalKeys = new Set(
        input.conditionalIncludeTargets.map((target) => input.normalizeContainmentKey(target)),
      );
      // Origins arrive in Git's read order (system, global, then repository), so once we reach
      // an origin inside the repository's commonDir or gitDir, everything afterward is repo-scoped.
      for (const originFile of input.originFiles) {
        if (
          input.isPathWithinDirectory(originFile, input.commonDir) ||
          input.isPathWithinDirectory(originFile, input.gitDir)
        ) {
          return;
        }
        const originKey = input.normalizeContainmentKey(originFile);
        if (!input.candidateKeys.has(originKey) && !conditionalKeys.has(originKey)) {
          setDiscoveredSystemConfig(originKey, originFile);
        }
      }
    },

    clear(): void {
      discoveredSystemConfigs.clear();
      gitBinaryLookup = null;
    },
  };
}
