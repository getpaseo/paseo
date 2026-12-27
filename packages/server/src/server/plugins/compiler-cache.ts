import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

export interface PluginBundles {
  clientBundle: string | null;
  serverBundle: string | null;
}

/** What a cached compilation of one plugin directory belongs to. */
export interface PluginBundleCache {
  directory: string;
  cacheDirectory: string;
  /** The daemon version whose compiler wrote the bundles. */
  version: string;
  builtinId?: string;
}

export interface PluginBundleBuild {
  bundles: PluginBundles;
  /** Files the build read, as the esbuild metafiles list them. */
  inputs: readonly string[];
}

// Bump when the compiler's output changes for unchanged sources, so entries written by an older
// compiler are compiled again instead of being trusted.
const CACHE_FORMAT = 1;
const ENTRY_FILENAME = "bundle.json";
// Plugin directories carry development dependencies a build never reads (hundreds of megabytes on
// an installed daemon). The fingerprint covers every file the plugin itself ships plus only those
// dependency files the previous build consumed.
const UNHASHED_DIRECTORY_NAMES = new Set(["node_modules", ".git", ".hg", ".svn"]);
// One read at a time costs half a millisecond per file on Windows. Batches keep a plugin of
// several hundred files well under a second while bounding the open file handles.
const FILE_READ_BATCH_SIZE = 16;

const CachedPluginBuildSchema = z.strictObject({
  format: z.literal(CACHE_FORMAT),
  version: z.string(),
  builtinId: z.string().optional(),
  ownFilesDigest: z.string(),
  dependencyInputs: z.array(z.string()),
  dependencyInputsDigest: z.string(),
  clientBundle: z.string().nullable(),
  serverBundle: z.string().nullable(),
});
type CachedPluginBuild = z.infer<typeof CachedPluginBuildSchema>;

/**
 * Returns the stored bundles while the plugin's own files, the dependency files its last build
 * read and the daemon version are unchanged.
 */
export async function readCachedPluginBundles(
  cache: PluginBundleCache,
): Promise<PluginBundles | null> {
  try {
    return await readValidatedBuild(cache);
  } catch {
    // An entry that is missing, unreadable or malformed, or sources that cannot be read, all mean
    // the same thing for a cache: nothing is known, so compile from disk.
    return null;
  }
}

export async function writeCachedPluginBundles(
  cache: PluginBundleCache,
  build: PluginBundleBuild,
): Promise<void> {
  try {
    const directory = await realpath(cache.directory);
    const ownFiles = await listOwnFiles(directory);
    const dependencyInputs = await selectDependencyInputs(directory, ownFiles.paths, build.inputs);
    const entry: CachedPluginBuild = {
      format: CACHE_FORMAT,
      version: cache.version,
      builtinId: cache.builtinId,
      ownFilesDigest: await digestItems(ownFiles.items),
      dependencyInputs,
      dependencyInputsDigest: await hashDependencyInputs(directory, dependencyInputs),
      clientBundle: build.bundles.clientBundle,
      serverBundle: build.bundles.serverBundle,
    };
    const file = entryPath(cache.cacheDirectory, directory);
    await mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(entry));
    await replaceFile(temporary, file);
  } catch {
    // The cache only saves time: a plugin must load even when its entry cannot be written.
  }
}

async function readValidatedBuild(cache: PluginBundleCache): Promise<PluginBundles | null> {
  const directory = await realpath(cache.directory);
  const contents = await readFile(entryPath(cache.cacheDirectory, directory), "utf8");
  const parsed = CachedPluginBuildSchema.safeParse(JSON.parse(contents));
  if (!parsed.success) return null;
  const entry = parsed.data;
  if (entry.version !== cache.version || entry.builtinId !== cache.builtinId) return null;
  const ownFilesDigest = await digestItems((await listOwnFiles(directory)).items);
  if (ownFilesDigest !== entry.ownFilesDigest) return null;
  const dependencyInputsDigest = await hashDependencyInputs(directory, entry.dependencyInputs);
  if (dependencyInputsDigest !== entry.dependencyInputsDigest) return null;
  return { clientBundle: entry.clientBundle, serverBundle: entry.serverBundle };
}

async function replaceFile(source: string, target: string): Promise<void> {
  try {
    await rename(source, target);
  } catch (error) {
    await rm(source, { force: true });
    throw error;
  }
}

function entryPath(cacheDirectory: string, directory: string): string {
  const identity = createHash("sha256").update(directory).digest("hex").slice(0, 32);
  return path.join(cacheDirectory, identity, ENTRY_FILENAME);
}

interface HashingItem {
  label: string;
  /** Absolute path of the file to hash; null for structure markers that carry no content. */
  file: string | null;
}

async function digestItems(items: readonly HashingItem[]): Promise<string> {
  const hash = createHash("sha256");
  for (let start = 0; start < items.length; start += FILE_READ_BATCH_SIZE) {
    const batch = items.slice(start, start + FILE_READ_BATCH_SIZE);
    const fileDigests = await Promise.all(
      batch.map((item) => (item.file === null ? null : digestFile(item.file))),
    );
    batch.forEach((item, index) => {
      const digest = fileDigests[index];
      hash.update(digest === null ? `${item.label}\0` : `${item.label}\0${digest}\0`);
    });
  }
  return hash.digest("hex");
}

async function digestFile(file: string): Promise<string> {
  return createHash("sha256").update(await readFile(file)).digest("hex");
}

interface OwnFiles {
  items: HashingItem[];
  paths: Set<string>;
}

interface OwnDirectoryListing extends OwnFiles {
  root: string;
  current: string;
  /** Canonical directories already visited, so a linked directory cannot loop the walk. */
  visited: Set<string>;
}

async function listOwnFiles(directory: string): Promise<OwnFiles> {
  const root = await realpath(directory);
  const listing: OwnDirectoryListing = {
    root,
    current: root,
    items: [],
    paths: new Set(),
    visited: new Set([root]),
  };
  await listOwnDirectory(listing);
  return listing;
}

async function listOwnDirectory(listing: OwnDirectoryListing): Promise<void> {
  const entries = await readdir(listing.current, { withFileTypes: true });
  entries.sort((left, right) => compareNames(left.name, right.name));
  for (const entry of entries) {
    if (UNHASHED_DIRECTORY_NAMES.has(entry.name)) continue;
    const absolute = path.join(listing.current, entry.name);
    const relative = toPosixPath(path.relative(listing.root, absolute));
    if (entry.isDirectory()) {
      listing.items.push({ label: `d:${relative}`, file: null });
      await listOwnDirectory({ ...listing, current: absolute });
    } else if (entry.isFile()) {
      listing.items.push({ label: `f:${relative}`, file: absolute });
      listing.paths.add(relative);
    } else if (entry.isSymbolicLink()) {
      await listOwnLink(listing, absolute, relative);
    }
  }
}

async function listOwnLink(
  listing: OwnDirectoryListing,
  absolute: string,
  relative: string,
): Promise<void> {
  const canonical = await realpath(absolute).catch(() => null);
  if (canonical === null) {
    listing.items.push({ label: `l:${relative}:missing`, file: null });
    return;
  }
  listing.items.push({ label: `l:${relative}:${canonical}`, file: null });
  if (listing.visited.has(canonical)) return;
  const target = await stat(absolute);
  if (target.isDirectory()) {
    listing.visited.add(canonical);
    await listOwnDirectory({ ...listing, current: absolute });
  } else if (target.isFile()) {
    listing.items.push({ label: `f:${relative}`, file: absolute });
    listing.paths.add(relative);
  }
}

async function selectDependencyInputs(
  directory: string,
  ownPaths: ReadonlySet<string>,
  inputs: readonly string[],
): Promise<string[]> {
  const selected = new Set<string>();
  for (const input of inputs) {
    const normalized = toPosixPath(input);
    if (ownPaths.has(normalized)) continue;
    const info = await stat(path.resolve(directory, normalized)).catch(() => null);
    if (info?.isFile()) selected.add(normalized);
  }
  return [...selected].sort(compareNames);
}

async function hashDependencyInputs(directory: string, inputs: readonly string[]): Promise<string> {
  const items = inputs.map((input) => ({
    label: `i:${input}`,
    file: path.resolve(directory, input),
  }));
  return digestItems(items);
}

function toPosixPath(value: string): string {
  return path.sep === "/" ? value : value.split(path.sep).join("/");
}

function compareNames(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
