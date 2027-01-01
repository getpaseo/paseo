import { readdir, readFile, stat } from "fs/promises";
import { extname, join, resolve } from "path";
import type { DaemonStateGuard } from "../server/daemon-state-guard.js";

/**
 * Icon file patterns to search for, in priority order.
 * Patterns starting with '*' are glob patterns (e.g., icon-*.png).
 *
 * SVG and PNG outrank ICO across all known names: every client renders them
 * and they scale better. ICO is the final fallback because native clients
 * cannot decode containers whose frames use the legacy bitmap format.
 */
export const ICON_PATTERNS = [
  "favicon.svg",
  "favicon.png",
  "favicon-*.svg",
  "favicon-*.png",
  "favico.svg",
  "favico.png",
  "icon.svg",
  "icon.png",
  "app-icon.svg",
  "app-icon.png",
  "apple-touch-icon.png",
  "apple-touch-icon-*.png",
  "icon-*.png",
  "android-chrome-*.png",
  "safari-pinned-tab.svg",
  "mstile-*.png",
  "logo.svg",
  "logo.png",
  "favicon.ico",
  "favico.ico",
];

/**
 * Directories or directory paths to search first (in priority order).
 */
export const PRIORITY_DIRS = ["public", "static", "priv/static", "assets", "images", "img"];

/**
 * Monorepo package directory patterns to scan (e.g., packages/app, apps/web).
 */
export const MONOREPO_PACKAGE_DIRS = ["packages", "apps"];

/**
 * Directories to ignore during search.
 */
export const IGNORED_DIRS = [
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".output",
  "coverage",
  ".cache",
  "vendor",
  "src",
  "lib",
  "test",
  "tests",
  "__tests__",
];

export interface ProjectIcon {
  data: string;
  mimeType: string;
}

export interface ProjectIconSearchOptions {
  daemonState?: DaemonStateGuard;
}

export interface FindProjectIconOptions extends ProjectIconSearchOptions {
  maxDepth?: number;
}

function isBlockedByDaemonState(candidatePath: string, daemonState?: DaemonStateGuard): boolean {
  if (!daemonState) return false;
  return daemonState.reachesDaemonState({ cwd: resolve(candidatePath) });
}

const MAX_ICON_SIZE = 32 * 1024; // 32KB max

export interface ImageDimensions {
  width: number;
  height: number;
}

function getPngDimensions(buffer: Buffer): ImageDimensions | null {
  // PNG header: 89 50 4E 47 0D 0A 1A 0A
  if (buffer.length < 24) return null;
  if (buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4e || buffer[3] !== 0x47) {
    return null;
  }
  // Width and height are at bytes 16-19 and 20-23 (big endian)
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  return { width, height };
}

function getJpegDimensions(buffer: Buffer): ImageDimensions | null {
  // JPEG starts with FF D8 FF
  if (buffer.length < 4) return null;
  if (buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;

  let offset = 2;
  while (offset < buffer.length - 8) {
    if (buffer[offset] !== 0xff) {
      offset++;
      continue;
    }

    const marker = buffer[offset + 1];
    // SOF0-SOF2 markers contain dimensions
    if (marker >= 0xc0 && marker <= 0xc2) {
      const height = buffer.readUInt16BE(offset + 5);
      const width = buffer.readUInt16BE(offset + 7);
      return { width, height };
    }

    // Skip to next marker
    const length = buffer.readUInt16BE(offset + 2);
    offset += 2 + length;
  }
  return null;
}

function getGifDimensions(buffer: Buffer): ImageDimensions | null {
  // GIF header: GIF87a or GIF89a
  if (buffer.length < 10) return null;
  if (buffer[0] !== 0x47 || buffer[1] !== 0x49 || buffer[2] !== 0x46) return null;
  // Width and height at bytes 6-7 and 8-9 (little endian)
  const width = buffer.readUInt16LE(6);
  const height = buffer.readUInt16LE(8);
  return { width, height };
}

function getWebpDimensions(buffer: Buffer): ImageDimensions | null {
  // WEBP: RIFF....WEBP
  if (buffer.length < 30) return null;
  if (buffer.toString("ascii", 0, 4) !== "RIFF") return null;
  if (buffer.toString("ascii", 8, 12) !== "WEBP") return null;

  const chunkType = buffer.toString("ascii", 12, 16);
  if (chunkType === "VP8 ") {
    // Lossy format - dimensions at offset 26-27 and 28-29
    const width = buffer.readUInt16LE(26) & 0x3fff;
    const height = buffer.readUInt16LE(28) & 0x3fff;
    return { width, height };
  } else if (chunkType === "VP8L") {
    // Lossless format
    const bits = buffer.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return { width, height };
  }
  return null;
}

export function getImageDimensions(buffer: Buffer, mimeType: string): ImageDimensions | null {
  switch (mimeType) {
    case "image/png":
      return getPngDimensions(buffer);
    case "image/jpeg":
      return getJpegDimensions(buffer);
    case "image/gif":
      return getGifDimensions(buffer);
    case "image/webp":
      return getWebpDimensions(buffer);
    case "image/x-icon":
      // ICO files are typically square, trust them
      return { width: 1, height: 1 };
    case "image/svg+xml":
      // SVG can be any aspect ratio but icons are typically square, trust them
      return { width: 1, height: 1 };
    default:
      return null;
  }
}

function isSquareImage(buffer: Buffer, mimeType: string): boolean {
  const dimensions = getImageDimensions(buffer, mimeType);
  if (!dimensions) return false;
  return dimensions.width === dimensions.height;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Detect the mime type from the file's magic bytes. Extensions lie: a large
 * share of real-world favicon.ico files are PNG data renamed, which browsers
 * render regardless — but native clients key off the reported mime type, so
 * mislabelling them image/x-icon needlessly drops the icon there.
 */
export function sniffMimeType(buffer: Buffer): string | null {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return "image/png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (buffer.length >= 6) {
    const gifHeader = buffer.toString("ascii", 0, 6);
    if (gifHeader === "GIF87a" || gifHeader === "GIF89a") {
      return "image/gif";
    }
  }
  if (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }
  if (
    buffer.length >= 22 &&
    buffer.readUInt16LE(0) === 0 &&
    buffer.readUInt16LE(2) === 1 &&
    buffer.readUInt16LE(4) > 0
  ) {
    return "image/x-icon";
  }
  return null;
}

/**
 * ICO is a container; modern favicons usually carry a PNG-encoded frame for the
 * larger sizes. Native <Image> can't decode ICO but decodes PNG fine, so when a
 * PNG frame exists, serve the largest one as image/png instead of the container.
 */
export function unwrapIcoPngFrame(
  buffer: Buffer,
  mimeType: string,
): { buffer: Buffer; mimeType: string } {
  if (mimeType !== "image/x-icon") return { buffer, mimeType };
  const pngFrame = extractIcoPngFrame(buffer);
  return pngFrame ? { buffer: pngFrame, mimeType: "image/png" } : { buffer, mimeType };
}

function extractIcoPngFrame(buffer: Buffer): Buffer | null {
  if (buffer.length < 6 || buffer.readUInt16LE(0) !== 0 || buffer.readUInt16LE(2) !== 1) {
    return null;
  }
  const frameCount = buffer.readUInt16LE(4);
  let best: Buffer | null = null;
  let bestWidth = -1;
  for (let index = 0; index < frameCount; index += 1) {
    const entryOffset = 6 + index * 16;
    if (entryOffset + 16 > buffer.length) {
      break;
    }
    // Directory entry: width(1) height(1) colors(1) reserved(1) planes(2)
    // bpp(2) dataSize(4 LE) dataOffset(4 LE). Width byte 0 means 256.
    const width = buffer[entryOffset] === 0 ? 256 : (buffer[entryOffset] ?? 0);
    const dataSize = buffer.readUInt32LE(entryOffset + 8);
    const dataOffset = buffer.readUInt32LE(entryOffset + 12);
    if (dataOffset + dataSize > buffer.length) {
      continue;
    }
    const frame = buffer.subarray(dataOffset, dataOffset + dataSize);
    if (frame.length >= 8 && frame.subarray(0, 8).equals(PNG_SIGNATURE) && width > bestWidth) {
      best = frame;
      bestWidth = width;
    }
  }
  return best;
}

function getMimeType(filename: string): string {
  const ext = extname(filename).toLowerCase();
  switch (ext) {
    case ".ico":
      return "image/x-icon";
    case ".png":
      return "image/png";
    case ".svg":
      return "image/svg+xml";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    default:
      return "application/octet-stream";
  }
}

type CompiledIconPattern =
  | { readonly kind: "exact"; readonly pattern: string }
  | {
      readonly kind: "single-glob";
      readonly prefix: string;
      readonly suffix: string;
      readonly minLen: number;
    }
  | { readonly kind: "regex"; readonly regex: RegExp };

const compiledPatternCache = new Map<string, CompiledIconPattern>();

function compileIconPattern(pattern: string): CompiledIconPattern {
  const cached = compiledPatternCache.get(pattern);
  if (cached) {
    return cached;
  }

  let compiled: CompiledIconPattern;
  const starIndex = pattern.indexOf("*");
  if (starIndex === -1) {
    compiled = { kind: "exact", pattern };
  } else if (pattern.indexOf("*", starIndex + 1) === -1) {
    const prefix = pattern.slice(0, starIndex);
    const suffix = pattern.slice(starIndex + 1);
    compiled = {
      kind: "single-glob",
      prefix,
      suffix,
      minLen: prefix.length + suffix.length,
    };
  } else {
    const regexPattern = pattern.replace(/\./g, "\\.").replace(/\*/g, ".*");
    compiled = { kind: "regex", regex: new RegExp(`^${regexPattern}$`) };
  }

  compiledPatternCache.set(pattern, compiled);
  return compiled;
}

const COMPILED_ICON_PATTERNS: readonly CompiledIconPattern[] =
  ICON_PATTERNS.map(compileIconPattern);

function getCompiledPatterns(patterns: readonly string[]): readonly CompiledIconPattern[] {
  if (patterns === ICON_PATTERNS) {
    return COMPILED_ICON_PATTERNS;
  }
  return patterns.map(compileIconPattern);
}

function matchesCompiledPattern(filename: string, compiled: CompiledIconPattern): boolean {
  switch (compiled.kind) {
    case "exact":
      return filename === compiled.pattern;
    case "single-glob":
      return (
        filename.length >= compiled.minLen &&
        filename.startsWith(compiled.prefix) &&
        filename.endsWith(compiled.suffix)
      );
    case "regex":
      return compiled.regex.test(filename);
  }
}

export function matchesPattern(filename: string, pattern: string): boolean {
  return matchesCompiledPattern(filename, compileIconPattern(pattern));
}

export function collectIconCandidatePaths(
  dir: string,
  entries: readonly string[],
  patterns: readonly string[] = ICON_PATTERNS,
): string[] {
  if (entries.length === 0 || patterns.length === 0) {
    return [];
  }

  const compiledPatterns = getCompiledPatterns(patterns);
  const candidatePaths: string[] = [];
  let entrySet: Set<string> | null = null;

  for (let pIdx = 0; pIdx < compiledPatterns.length; pIdx++) {
    const compiled = compiledPatterns[pIdx]!;
    if (compiled.kind === "exact") {
      entrySet ??= new Set(entries);
      if (entrySet.has(compiled.pattern)) {
        candidatePaths.push(join(dir, compiled.pattern));
      }
    } else if (compiled.kind === "single-glob") {
      const { prefix, suffix, minLen } = compiled;
      for (let eIdx = 0; eIdx < entries.length; eIdx++) {
        const entry = entries[eIdx]!;
        if (entry.length >= minLen && entry.startsWith(prefix) && entry.endsWith(suffix)) {
          candidatePaths.push(join(dir, entry));
        }
      }
    } else {
      const { regex } = compiled;
      for (let eIdx = 0; eIdx < entries.length; eIdx++) {
        const entry = entries[eIdx]!;
        if (regex.test(entry)) {
          candidatePaths.push(join(dir, entry));
        }
      }
    }
  }

  return candidatePaths;
}

async function isExistingFile(fullPath: string, daemonState?: DaemonStateGuard): Promise<boolean> {
  try {
    const stats = await stat(fullPath);
    if (!stats.isFile()) return false;
  } catch {
    return false;
  }
  return !isBlockedByDaemonState(fullPath, daemonState);
}

async function isExistingDirectory(
  fullPath: string,
  daemonState?: DaemonStateGuard,
): Promise<boolean> {
  try {
    const stats = await stat(fullPath);
    if (!stats.isDirectory()) return false;
  } catch {
    return false;
  }
  return !isBlockedByDaemonState(fullPath, daemonState);
}

/**
 * Decides whether a candidate path is usable. Returning null rejects it and
 * the search moves on to the next candidate in priority order.
 */
type CandidateCheck<T> = (fullPath: string) => Promise<T | null>;

async function findIconInDir<T>(input: {
  dir: string;
  patterns: string[];
  check: CandidateCheck<T>;
}): Promise<T | null> {
  let entries: string[];
  try {
    entries = await readdir(input.dir);
  } catch {
    return null;
  }

  for (const pattern of input.patterns) {
    for (const entry of entries) {
      if (!matchesPattern(entry, pattern)) continue;
      const result = await input.check(join(input.dir, entry));
      if (result !== null) return result;
    }
  }
  return null;
}

async function searchPriorityDirs<T>(input: {
  basePath: string;
  ignoredDirsSet: Set<string>;
  remainingDepth: number;
  daemonState?: DaemonStateGuard;
  check: CandidateCheck<T>;
}): Promise<T | null> {
  const priorityPaths = PRIORITY_DIRS.map((priorityDir) => join(input.basePath, priorityDir));
  const existenceResults = await Promise.all(
    priorityPaths.map((priorityPath) => isExistingDirectory(priorityPath, input.daemonState)),
  );
  const searchResults = await Promise.all(
    priorityPaths.map((priorityPath, index) =>
      existenceResults[index]
        ? searchDirRecursively({
            dir: priorityPath,
            patterns: ICON_PATTERNS,
            ignoredDirs: input.ignoredDirsSet,
            maxDepth: input.remainingDepth,
            currentDepth: 0,
            daemonState: input.daemonState,
            check: input.check,
          })
        : Promise.resolve(null),
    ),
  );
  return searchResults.find((result): result is Awaited<T> => result !== null) ?? null;
}

async function searchDirRecursively<T>(input: {
  dir: string;
  patterns: string[];
  ignoredDirs: Set<string>;
  maxDepth: number;
  currentDepth?: number;
  daemonState?: DaemonStateGuard;
  check: CandidateCheck<T>;
}): Promise<T | null> {
  const currentDepth = input.currentDepth ?? 0;
  if (currentDepth > input.maxDepth) {
    return null;
  }

  // First check this directory for icons
  const found = await findIconInDir({
    dir: input.dir,
    patterns: input.patterns,
    check: input.check,
  });
  if (found) {
    return found;
  }

  // Then recurse into subdirectories
  let entries: string[];
  try {
    entries = await readdir(input.dir);
  } catch {
    return null;
  }

  const candidatePaths = entries
    .filter((entry) => !input.ignoredDirs.has(entry))
    .map((entry) => join(input.dir, entry));
  const isDirResults = await Promise.all(
    candidatePaths.map((fullPath) => isExistingDirectory(fullPath, input.daemonState)),
  );
  const recursionResults = await Promise.all(
    candidatePaths.map((fullPath, index) =>
      isDirResults[index]
        ? searchDirRecursively({
            dir: fullPath,
            patterns: input.patterns,
            ignoredDirs: input.ignoredDirs,
            maxDepth: input.maxDepth,
            currentDepth: currentDepth + 1,
            daemonState: input.daemonState,
            check: input.check,
          })
        : Promise.resolve(null),
    ),
  );
  return recursionResults.find((result): result is Awaited<T> => result !== null) ?? null;
}

/**
 * Find a project icon/favicon in the given directory.
 * Searches priority directories first, then falls back to scanning the root.
 *
 * @param projectDir - The root directory of the project to search
 * @param options - Optional search configuration including maxDepth and daemonState guard
 * @returns The absolute path to the found icon, or null if not found
 */
export async function findProjectIcon(
  projectDir: string,
  options?: FindProjectIconOptions,
): Promise<string | null> {
  const daemonState = options?.daemonState;
  return searchProjectIcon({
    projectDir,
    maxDepth: options?.maxDepth ?? 3,
    daemonState,
    check: async (fullPath) => ((await isExistingFile(fullPath, daemonState)) ? fullPath : null),
  });
}

async function searchProjectIcon<T>(input: {
  projectDir: string;
  maxDepth: number;
  daemonState?: DaemonStateGuard;
  check: CandidateCheck<T>;
}): Promise<T | null> {
  const { projectDir, maxDepth, daemonState, check } = input;
  if (isBlockedByDaemonState(projectDir, daemonState)) {
    return null;
  }

  const ignoredDirsSet = new Set(IGNORED_DIRS);

  // First search priority directories
  const priorityResult = await searchPriorityDirs({
    basePath: projectDir,
    ignoredDirsSet,
    remainingDepth: maxDepth - 1,
    daemonState,
    check,
  });
  if (priorityResult) {
    return priorityResult;
  }

  // Then search monorepo package directories (packages/*, apps/*)
  const monoPaths = MONOREPO_PACKAGE_DIRS.map((monoDir) => join(projectDir, monoDir));
  const monoIsDirs = await Promise.all(
    monoPaths.map((monoPath) => isExistingDirectory(monoPath, daemonState)),
  );
  const monoEntries = await Promise.all(
    monoPaths.map(async (monoPath, idx): Promise<string[] | null> => {
      if (!monoIsDirs[idx]) return null;
      try {
        return await readdir(monoPath);
      } catch {
        return null;
      }
    }),
  );
  const monoResults = await Promise.all(
    monoPaths.map(async (monoPath, monoIdx): Promise<T | null> => {
      const packageEntries = monoEntries[monoIdx];
      if (!packageEntries) return null;
      const packagePaths = packageEntries.map((packageName) => join(monoPath, packageName));
      const isDirResults = await Promise.all(
        packagePaths.map((packagePath) => isExistingDirectory(packagePath, daemonState)),
      );
      const packageResults = await Promise.all(
        packagePaths.map(async (packagePath, idx): Promise<T | null> => {
          if (!isDirResults[idx]) return null;
          const packagePriorityResult = await searchPriorityDirs({
            basePath: packagePath,
            ignoredDirsSet,
            remainingDepth: maxDepth - 1,
            daemonState,
            check,
          });
          if (packagePriorityResult) return packagePriorityResult;
          return await findIconInDir({
            dir: packagePath,
            patterns: ICON_PATTERNS,
            check,
          });
        }),
      );
      return packageResults.find((result): result is Awaited<T> => result !== null) ?? null;
    }),
  );
  const monoMatch = monoResults.find((result): result is Awaited<T> => result !== null);
  if (monoMatch) {
    return monoMatch;
  }

  // Then search root and any other non-priority directories
  const found = await findDirRecursively({ dir: projectDir, daemonState, check });
  if (found) {
    return found;
  }

  return null;
}

async function findDirRecursively<T>(input: {
  dir: string;
  maxDepth?: number;
  currentDepth?: number;
  daemonState?: DaemonStateGuard;
  check: CandidateCheck<T>;
}): Promise<T | null> {
  const maxDepth = input.maxDepth ?? 2;
  const currentDepth = input.currentDepth ?? 0;
  const ignoredDirsSet = new Set(IGNORED_DIRS);
  const priorityDirsSet = new Set(PRIORITY_DIRS);

  if (currentDepth > maxDepth) {
    return null;
  }

  // Check root for icons
  const found = await findIconInDir({
    dir: input.dir,
    patterns: ICON_PATTERNS,
    check: input.check,
  });
  if (found) {
    return found;
  }

  // Don't recurse further from root - we already searched priority dirs
  if (currentDepth === 0) {
    return null;
  }

  let entries: string[];
  try {
    entries = await readdir(input.dir);
  } catch {
    return null;
  }

  const candidatePaths = entries
    .filter((entry) => !ignoredDirsSet.has(entry) && !priorityDirsSet.has(entry))
    .map((entry) => join(input.dir, entry));
  const isDirResults = await Promise.all(
    candidatePaths.map((fullPath) => isExistingDirectory(fullPath, input.daemonState)),
  );
  const recursionResults = await Promise.all(
    candidatePaths.map((fullPath, index) =>
      isDirResults[index]
        ? findDirRecursively({
            dir: fullPath,
            maxDepth,
            currentDepth: currentDepth + 1,
            daemonState: input.daemonState,
            check: input.check,
          })
        : Promise.resolve(null),
    ),
  );
  return recursionResults.find((result): result is Awaited<T> => result !== null) ?? null;
}

/**
 * Find and read a project icon/favicon, returning it as base64.
 * Only returns square icons smaller than MAX_ICON_SIZE (32KB). A candidate that
 * fails these checks is skipped and the search moves on to the next one.
 *
 * @param projectDir - The root directory of the project to search
 * @param options - Optional search configuration including daemon-state guarding
 * @returns The icon data with mime type, or null if not found
 */
export async function getProjectIcon(
  projectDir: string,
  options?: ProjectIconSearchOptions,
): Promise<ProjectIcon | null> {
  const daemonState = options?.daemonState;
  return searchProjectIcon({
    projectDir,
    maxDepth: 3,
    daemonState,
    check: async (iconPath) =>
      (await isExistingFile(iconPath, daemonState)) ? loadIcon(iconPath) : null,
  });
}

async function loadIcon(iconPath: string): Promise<ProjectIcon | null> {
  try {
    const stats = await stat(iconPath);
    if (stats.size > MAX_ICON_SIZE) {
      return null;
    }

    const fileBuffer = await readFile(iconPath);
    const { buffer, mimeType } = unwrapIcoPngFrame(
      fileBuffer,
      sniffMimeType(fileBuffer) ?? getMimeType(iconPath),
    );

    // Only return square images
    if (!isSquareImage(buffer, mimeType)) {
      return null;
    }

    const data = buffer.toString("base64");
    return { data, mimeType };
  } catch {
    return null;
  }
}
