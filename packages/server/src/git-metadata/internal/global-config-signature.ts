import { access, realpath } from "node:fs/promises";
import os from "node:os";
import { delimiter, dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { looksLikeDefiniteWindowsPath, normalizePathForComparison } from "../../utils/path.js";
import { stampFile } from "./file-stamp.js";
import { hasRelocatingGitRefEnv } from "./head-reader.js";
import { ownRetainedString } from "./own-retained-string.js";
import { trimGitSpace } from "./ref-name.js";
import { readSafeUtf8File } from "./safe-file-read.js";

const MAX_INCLUDE_CACHE_ENTRIES = 64;
const MAX_DISCOVERED_SYSTEM_CONFIGS = 16;
const MAX_INCLUDE_DEPTH = 16;
const MAX_CONFIG_FILE_BYTES = 4 * 1024 * 1024; // 4 MiB cap for static include discovery
const GIT_PATH_LOOKUP_TTL_MS = 30_000;

export interface ParsedConfigIncludes {
  readonly paths: readonly string[];
  readonly hasConditionalInclude: boolean;
  readonly hasOnBranch: boolean;
}

interface CachedParsedIncludes extends ParsedConfigIncludes {
  readonly fileStamp: string;
}

interface CachedGitBinaryLookup {
  readonly pathEnv: string;
  readonly expiresAt: number;
  readonly candidate: string | null;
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
}

export interface GlobalConfigSigner {
  readGlobalAndSystemSignature(racyAnchorMs?: number): Promise<string | null>;
  readGlobalAndSystemStamp(racyAnchorMs?: number): Promise<GlobalAndSystemStampResult | null>;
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

function resolveIncludeConfigPath(
  includePath: string,
  baseDir: string,
  home: string,
): string | null {
  if (includePath === "~") {
    return home;
  }
  if (includePath.startsWith("~/")) {
    return join(home, includePath.slice(2));
  }
  if (includePath.startsWith("~")) {
    // Named-user expansion (~user/path) depends on OS user DB; decline signing cleanly.
    return null;
  }
  if (isAbsolute(includePath)) {
    return includePath;
  }
  return resolve(baseDir, includePath);
}

function joinGitConfigContinuedLines(configText: string): string {
  if (!configText.includes("\\\n") && !configText.includes("\\\r\n")) {
    return configText;
  }
  let out = "";
  let inQuotes = false;
  let inComment = false;
  for (let index = 0; index < configText.length; index += 1) {
    const char = configText[index];
    if (char === "\n") {
      inComment = false;
      inQuotes = false;
      out += char;
      continue;
    }
    if (inComment) {
      out += char;
      continue;
    }
    if (char === "\\") {
      const next = configText[index + 1];
      if (next === "\n") {
        index += 1;
        continue;
      }
      if (next === "\r" && configText[index + 2] === "\n") {
        index += 2;
        continue;
      }
      if (next !== undefined) {
        out += char + next;
        index += 1;
        continue;
      }
    }
    if (char === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes && (char === "#" || char === ";")) {
      inComment = true;
    }
    out += char;
  }
  return out;
}

function parseConfigSection(line: string): { readonly name: string; readonly rest: string } | null {
  if (!line.startsWith("[")) {
    return null;
  }
  let quote: string | null = null;
  for (let index = 1; index < line.length; index += 1) {
    const char = line[index];
    if (quote) {
      if (char === "\\") {
        index += 1;
        continue;
      }
      if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char !== "]") {
      continue;
    }
    return {
      name: line.slice(1, index).replace(/\\(.)/g, "$1").trim().toLowerCase(),
      rest: line.slice(index + 1).trim(),
    };
  }
  return null;
}

function decodeGitConfigEscape(escaped: string): string {
  if (escaped === "n") {
    return "\n";
  }
  if (escaped === "t") {
    return "\t";
  }
  if (escaped === "b") {
    return "\b";
  }
  return escaped;
}

function parseQuotedConfigValue(rawValue: string): string | null {
  if (rawValue[0] !== '"') {
    return null;
  }
  let out = "";
  for (let index = 1; index < rawValue.length; index += 1) {
    const char = rawValue[index];
    if (char === "\\" && index + 1 < rawValue.length) {
      index += 1;
      out += decodeGitConfigEscape(rawValue[index]);
      continue;
    }
    if (char === '"') {
      const trailing = trimGitSpace(rawValue.slice(index + 1));
      if (trailing && !trailing.startsWith("#") && !trailing.startsWith(";")) {
        return null;
      }
      return out;
    }
    out += char;
  }
  return null;
}

function stripInlineConfigComment(value: string): string {
  let out = "";
  let inQuotes = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char === "\\" && index + 1 < value.length) {
      index += 1;
      out += decodeGitConfigEscape(value[index]);
      continue;
    }
    if (char === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && (char === "#" || char === ";")) {
      break;
    }
    out += char;
  }
  return trimGitSpace(out);
}

function parseIncludedPathFromLine(line: string): string | null {
  const match = line.match(/^path[ \t]*=[ \t]*(.+)$/i);
  if (!match) {
    return null;
  }
  const rawValue = trimGitSpace(match[1]);
  if (!rawValue) {
    return null;
  }
  const quoted = parseQuotedConfigValue(rawValue);
  if (quoted !== null) {
    return quoted;
  }
  const unquoted = stripInlineConfigComment(rawValue);
  return unquoted || null;
}

/**
 * Extracts `[include]` and `[includeIf ...]` `path = ...` targets and conditional-include flags
 * from a Git config file. Returns `null` if an unsupported `~user/` expansion is encountered
 * (caller declines signing).
 */
export function parseIncludedConfigMetadata(
  configText: string,
  baseDir: string,
  home: string,
): ParsedConfigIncludes | null {
  const logicalText = joinGitConfigContinuedLines(configText);
  const includedPaths: string[] = [];
  let inIncludeSection = false;
  let hasConditionalInclude = false;
  let hasOnBranch = false;
  let cursor = 0;
  while (cursor <= logicalText.length) {
    const newlineIndex = logicalText.indexOf("\n", cursor);
    const end = newlineIndex === -1 ? logicalText.length : newlineIndex;
    const lineEnd = end > cursor && logicalText.charCodeAt(end - 1) === 13 ? end - 1 : end;
    let line = logicalText.slice(cursor, lineEnd).trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) {
      if (newlineIndex === -1) {
        break;
      }
      cursor = newlineIndex + 1;
      continue;
    }
    if (line.charCodeAt(0) === 91) {
      const section = parseConfigSection(line);
      if (section) {
        const isConditional = /^includeif[\s.]/.test(section.name);
        inIncludeSection = section.name === "include" || isConditional;
        hasConditionalInclude ||= isConditional;
        hasOnBranch ||= isConditional && /^includeif[\s.]+["']?onbranch:/.test(section.name);
        line = section.rest;
      }
    }
    if (inIncludeSection) {
      const rawInclude = parseIncludedPathFromLine(line);
      if (rawInclude) {
        const resolved = resolveIncludeConfigPath(rawInclude, baseDir, home);
        if (resolved === null) {
          return null;
        }
        includedPaths.push(ownRetainedString(resolved));
      }
    }
    if (newlineIndex === -1) {
      break;
    }
    cursor = newlineIndex + 1;
  }
  return {
    paths: includedPaths,
    hasConditionalInclude,
    hasOnBranch,
  };
}

async function scanPathForGitBinary(pathEnv: string): Promise<string | null> {
  const names = process.platform === "win32" ? ["git.exe", "git.cmd"] : ["git"];
  for (const rawDir of pathEnv.split(delimiter)) {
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

/**
 * Creates an instance-scoped signer for global/XDG/system Git configuration files
 * (including `[include]` / `[includeIf]` chains) so `safe.directory` changes invalidate
 * cached topology immediately without holding any module-level mutable state.
 */
export function createGlobalConfigSigner(options: GlobalConfigSignerOptions): GlobalConfigSigner {
  const parsedIncludesCache = new Map<string, CachedParsedIncludes>();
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
    const candidate = await scanPathForGitBinary(pathEnv);
    gitBinaryLookup = {
      pathEnv,
      expiresAt: nowMs + GIT_PATH_LOOKUP_TTL_MS,
      candidate,
    };
    return candidate;
  };

  const resolveSystemConfigPaths = async (env: NodeJS.ProcessEnv): Promise<string[] | null> => {
    if (isGitConfigNoSystemEnabled(env.GIT_CONFIG_NOSYSTEM)) {
      return [];
    }
    const paths = new Set<string>();
    if (process.platform === "win32" && env.PROGRAMDATA) {
      paths.add(join(env.PROGRAMDATA, "Git", "config"));
    }
    if (env.GIT_CONFIG_SYSTEM !== undefined) {
      if (env.GIT_CONFIG_SYSTEM) {
        paths.add(env.GIT_CONFIG_SYSTEM);
      }
      return [...paths];
    }
    if (process.platform === "win32") {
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
    if (process.platform === "darwin") {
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
  };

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
    const parsed = parseIncludedConfigMetadata(configText, dirname(input.configPath), input.home);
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
    readonly racyAnchorMs?: number;
  }): Promise<StampedConfigTreeResult | null> => {
    const { configPath, home, visited, depth, racyAnchorMs } = input;
    if (depth > MAX_INCLUDE_DEPTH) {
      return null;
    }
    const visitKey = normalizeConfigPathKey(configPath);
    if (visited.has(visitKey)) {
      return { entries: [], hasConditionalInclude: false, hasOnBranch: false, hasRacyHash: false };
    }
    visited.add(visitKey);

    const stamped = await stampFile(configPath, {
      now: options.now,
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
    racyAnchorMs?: number,
  ): Promise<GlobalAndSystemStampResult | null> => {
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

    const systemPaths = await resolveSystemConfigPaths(env);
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
    async readGlobalAndSystemSignature(racyAnchorMs?: number): Promise<string | null> {
      const result = await readGlobalAndSystemStamp(racyAnchorMs);
      if (result === null) {
        return null;
      }
      const sorted = [...result.entries].sort();
      return `${result.envKey}\0${sorted.join("\0")}`;
    },

    readGlobalAndSystemStamp,
    stampConfigTrees,

    recordDiscoveredSystemConfigFiles(input): void {
      const env = options.getEnv();
      if (isGitConfigNoSystemEnabled(env.GIT_CONFIG_NOSYSTEM) || env.GIT_CONFIG_SYSTEM) {
        return;
      }
      const conditionalKeys = new Set(
        input.conditionalIncludeTargets.map((target) => normalizeConfigContainmentKey(target)),
      );
      // Origins arrive in Git's read order (system, global, then repository), so once we reach
      // an origin inside the repository's commonDir or gitDir, everything afterward is repo-scoped.
      for (const originFile of input.originFiles) {
        if (
          isPathWithinConfigDirectory(originFile, input.commonDir) ||
          isPathWithinConfigDirectory(originFile, input.gitDir)
        ) {
          return;
        }
        const originKey = normalizeConfigContainmentKey(originFile);
        if (!input.candidateKeys.has(originKey) && !conditionalKeys.has(originKey)) {
          setDiscoveredSystemConfig(originKey, originFile);
        }
      }
    },

    clear(): void {
      parsedIncludesCache.clear();
      discoveredSystemConfigs.clear();
      gitBinaryLookup = null;
    },
  };
}
