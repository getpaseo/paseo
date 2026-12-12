import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { clearBrowserSessionPermissions } from "./session-permissions.js";
import {
  DEFAULT_BROWSER_PROFILE_SLUG,
  getBrowserPartition,
  isNamedBrowserProfileSlug,
  PASEO_BROWSER_PROFILE_PARTITION,
  parseBrowserPartition,
} from "./browser-partition.js";

export const BROWSER_PROFILE_COLORS = [
  "violet",
  "sky",
  "emerald",
  "orange",
  "pink",
  "indigo",
  "teal",
  "red",
  "amber",
  "blue",
] as const;

export type BrowserProfileColor = (typeof BROWSER_PROFILE_COLORS)[number];

const LEGACY_PREFIX = "paseo-browser-";
const LEGACY_BROWSER_ID_PATTERN =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|\d{13,}-[0-9a-f]+)$/i;
const MAX_LEGACY_BROWSER_PROFILES = 1000;
const MAX_HOST_BROWSER_PROFILES = 500;

/** The profile a partition directory under `<userData>/Partitions` belongs to, on any route. */
function readDirectoryProfileSlug(name: string): string | null {
  return parseBrowserPartition(`persist:${name}`)?.profileSlug ?? null;
}

export async function listBrowserPartitionDirectories(userData: string): Promise<string[]> {
  try {
    const entries = await readdir(path.join(userData, "Partitions"), { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** Deletes a named profile's partition directories on the local route and every host route. */
export async function deleteBrowserProfilePartitionDirectories(
  userData: string,
  slug: string,
): Promise<void> {
  if (!isNamedBrowserProfileSlug(slug)) {
    throw new Error(`Cannot delete browser profile partitions for slug: ${slug}`);
  }
  const directories = await listBrowserPartitionDirectories(userData);
  await Promise.all(
    directories
      .filter((name) => readDirectoryProfileSlug(name) === slug)
      .map((name) => rm(path.join(userData, "Partitions", name), { recursive: true, force: true })),
  );
}

export async function pruneOrphanedBrowserProfilePartitions(
  userData: string,
  activeSlugs: ReadonlySet<string>,
): Promise<string[]> {
  const directories = await listBrowserPartitionDirectories(userData);
  const orphanedSlugs = new Set<string>();
  for (const name of directories) {
    const slug = readDirectoryProfileSlug(name);
    if (slug && isNamedBrowserProfileSlug(slug) && !activeSlugs.has(slug)) {
      orphanedSlugs.add(slug);
    }
  }
  for (const slug of orphanedSlugs) {
    await deleteBrowserProfilePartitionDirectories(userData, slug);
  }
  return [...orphanedSlugs];
}

const PASEO_BROWSER_STORAGE_TYPES = [
  "cookies",
  "filesystem",
  "indexdb",
  "localstorage",
  "serviceworkers",
  "cachestorage",
  "shadercache",
] as const;

interface BrowserProfileSession {
  clearStorageData(options: {
    storages: Array<(typeof PASEO_BROWSER_STORAGE_TYPES)[number]>;
  }): Promise<void>;
  clearCache(): Promise<void>;
  clearAuthCache(): Promise<void>;
  flushStorageData?: () => void;
}

interface BrowserProfileGuest {
  readonly id: number;
  isDestroyed(): boolean;
  reload(): void;
}

interface BrowserProfileWebContents extends BrowserProfileGuest {
  readonly session: object;
  getType(): string;
}

interface ListBrowserProfileGuestsInput<W extends BrowserProfileWebContents> {
  profileSession?: object;
  profileSessions?: Iterable<object>;
  webContents: W[];
}

interface ClearBrowserProfileInput {
  profileSessions: BrowserProfileSession[];
  listGuests(): BrowserProfileGuest[];
  logReloadError(guestId: number, error: unknown): void;
}

interface ElectronSessions {
  fromPartition(partition: string): BrowserProfileSession;
}

// COMPAT(browserProfile): added in v0.1.108; remove after 2027-01-15.
// Old per-tab partitions. Open only those already on disk: fromPartition creates the directory.
function isLegacyDirectory(name: string): boolean {
  return (
    name.startsWith(LEGACY_PREFIX) &&
    LEGACY_BROWSER_ID_PATTERN.test(name.slice(LEGACY_PREFIX.length))
  );
}

export function getPaseoBrowserProfileSession<S extends BrowserProfileSession>(sessions: {
  fromPartition(partition: string): S;
}): S {
  return sessions.fromPartition(PASEO_BROWSER_PROFILE_PARTITION);
}

export function readLegacyPaseoBrowserIds(input: unknown): string[] {
  if (!Array.isArray(input)) {
    return [];
  }
  const browserIds = new Set<string>();
  for (const value of input) {
    if (typeof value === "string" && LEGACY_BROWSER_ID_PATTERN.test(value)) {
      browserIds.add(value);
      if (browserIds.size >= MAX_LEGACY_BROWSER_PROFILES) {
        break;
      }
    }
  }
  return [...browserIds];
}

/** Default-profile host partitions for renderer-supplied host server ids. */
export function readHostBrowserProxyPartitions(input: unknown): string[] {
  if (!Array.isArray(input)) {
    return [];
  }
  const partitions = new Set<string>();
  for (const value of input) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    partitions.add(
      parseBrowserPartition(trimmed)?.route === "host"
        ? trimmed
        : getBrowserPartition({ kind: "host", serverId: trimmed }, DEFAULT_BROWSER_PROFILE_SLUG),
    );
    if (partitions.size >= MAX_HOST_BROWSER_PROFILES) {
      break;
    }
  }
  return [...partitions];
}

/**
 * Sessions that hold a profile's data on every route. With a slug, only that profile
 * (Default also owns legacy per-tab partitions). Without a slug, every Paseo profile.
 * Host partitions come from disk directories and from `hostPartitions`, the ones
 * this process bound to a host proxy.
 */
export function getPaseoBrowserProfileSessions<S extends BrowserProfileSession>(
  sessions: { fromPartition(partition: string): S },
  directories: readonly string[],
  options: {
    hostPartitions?: readonly string[];
    liveSessions?: Iterable<S>;
    slug?: string;
  } = {},
): S[] {
  const { slug } = options;
  if (
    slug !== undefined &&
    slug !== DEFAULT_BROWSER_PROFILE_SLUG &&
    !isNamedBrowserProfileSlug(slug)
  ) {
    return [];
  }
  const includes = (profileSlug: string) => slug === undefined || profileSlug === slug;

  const partitions = new Set<string>([
    getBrowserPartition({ kind: "local" }, slug ?? DEFAULT_BROWSER_PROFILE_SLUG),
  ]);
  for (const name of directories) {
    const profileSlug = readDirectoryProfileSlug(name);
    if (
      profileSlug !== null
        ? includes(profileSlug)
        : isLegacyDirectory(name) && includes(DEFAULT_BROWSER_PROFILE_SLUG)
    ) {
      partitions.add(`persist:${name}`);
    }
  }
  for (const partition of options.hostPartitions ?? []) {
    const parsed = parseBrowserPartition(partition);
    if (parsed?.route === "host" && includes(parsed.profileSlug)) {
      partitions.add(partition);
    }
  }

  const result = new Set<S>([...partitions].map((partition) => sessions.fromPartition(partition)));
  if (slug === undefined) {
    // A newly created profile's directory may not exist yet while its guest is live.
    for (const live of options.liveSessions ?? []) {
      result.add(live);
    }
  }
  return [...result];
}

export function getLegacyPaseoBrowserProfileSession(
  sessions: ElectronSessions,
  browserId: string,
  directories: readonly string[],
): BrowserProfileSession | null {
  const name = LEGACY_PREFIX + browserId;
  return isLegacyDirectory(name) && directories.includes(name)
    ? sessions.fromPartition(`persist:${name}`)
    : null;
}

export function listPaseoBrowserProfileGuests<W extends BrowserProfileWebContents>(
  input: ListBrowserProfileGuestsInput<W>,
): W[] {
  const allowedSessions = new Set<object>(input.profileSessions ?? []);
  if (input.profileSession) {
    allowedSessions.add(input.profileSession);
  }
  return input.webContents.filter(
    (contents) =>
      !contents.isDestroyed() &&
      (contents.getType() === "webview" || contents.getType() === "window") &&
      allowedSessions.has(contents.session),
  );
}

export async function clearPaseoBrowserProfile(input: ClearBrowserProfileInput): Promise<void> {
  for (const profileSession of input.profileSessions) {
    clearBrowserSessionPermissions(profileSession);
  }

  await Promise.all(
    input.profileSessions.flatMap((profileSession) => [
      profileSession.clearStorageData({ storages: [...PASEO_BROWSER_STORAGE_TYPES] }),
      profileSession.clearCache(),
      profileSession.clearAuthCache(),
    ]),
  );

  for (const guest of input.listGuests()) {
    if (guest.isDestroyed()) {
      continue;
    }
    try {
      guest.reload();
    } catch (error) {
      input.logReloadError(guest.id, error);
    }
  }
}
