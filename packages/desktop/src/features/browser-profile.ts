import { readdir, rm } from "node:fs/promises";
import { readdirSync } from "node:fs";
import path from "node:path";
import {
  getHostBrowserProxyPartition,
  isHostBrowserProxyPartition,
} from "./browser-proxy/partition.js";

export const PASEO_BROWSER_PROFILE_PARTITION = "persist:paseo-browser";
export const PASEO_BROWSER_NAMED_PROFILE_PREFIX = "paseo-profile-";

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

const NAMED_SLUG = /^(?=.{1,48}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const LEGACY_PREFIX = "paseo-browser-";
const LEGACY_BROWSER_ID_PATTERN =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|\d{13,}-[0-9a-f]+)$/i;
const MAX_LEGACY_BROWSER_PROFILES = 1000;
const MAX_HOST_BROWSER_PROFILES = 500;
const DISK_HOST_PARTITION_DIR_PATTERN = /^paseo-browser-host-[0-9a-f]{16}$/;

export function isNamedBrowserProfileSlug(slug: string): boolean {
  return NAMED_SLUG.test(slug) && slug !== "default";
}

export function getBrowserProfilePartition(slug: string): string {
  if (slug === "default") {
    return PASEO_BROWSER_PROFILE_PARTITION;
  }
  if (!isNamedBrowserProfileSlug(slug)) {
    throw new Error(`Invalid browser profile slug: ${slug}`);
  }
  return `persist:${PASEO_BROWSER_NAMED_PROFILE_PREFIX}${slug}`;
}

export function isNamedProfileDirectory(name: string): boolean {
  return (
    name.startsWith(PASEO_BROWSER_NAMED_PROFILE_PREFIX) &&
    isNamedBrowserProfileSlug(name.slice(PASEO_BROWSER_NAMED_PROFILE_PREFIX.length))
  );
}

export function isPaseoBrowserProfilePartition(partition: unknown): partition is string {
  return (
    partition === PASEO_BROWSER_PROFILE_PARTITION ||
    (typeof partition === "string" &&
      partition.startsWith("persist:") &&
      isNamedProfileDirectory(partition.slice("persist:".length)))
  );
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

export async function deleteBrowserProfilePartitionDirectory(
  userData: string,
  slug: string,
): Promise<void> {
  if (!isNamedBrowserProfileSlug(slug)) {
    throw new Error(`Cannot delete browser profile partition for slug: ${slug}`);
  }
  const partitionDir = path.join(
    userData,
    "Partitions",
    `${PASEO_BROWSER_NAMED_PROFILE_PREFIX}${slug}`,
  );
  await rm(partitionDir, { recursive: true, force: true });
}

export async function pruneOrphanedBrowserProfilePartitions(
  userData: string,
  activeSlugs: ReadonlySet<string>,
): Promise<string[]> {
  const directories = await listBrowserPartitionDirectories(userData);
  const removed: string[] = [];
  for (const name of directories) {
    if (!isNamedProfileDirectory(name)) continue;
    const slug = name.slice(PASEO_BROWSER_NAMED_PROFILE_PREFIX.length);
    if (activeSlugs.has(slug)) continue;
    await deleteBrowserProfilePartitionDirectory(userData, slug);
    removed.push(slug);
  }
  return removed;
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

interface ListBrowserProfileGuestsInput {
  profileSession?: object;
  profileSessions?: Iterable<object>;
  webContents: BrowserProfileWebContents[];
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
      isHostBrowserProxyPartition(trimmed) ? trimmed : getHostBrowserProxyPartition(trimmed),
    );
    if (partitions.size >= MAX_HOST_BROWSER_PROFILES) {
      break;
    }
  }
  return [...partitions];
}

export function listDiskHostBrowserProxyPartitions(userDataDir: string): string[] {
  try {
    const partitionsDir = path.join(userDataDir, "Partitions");
    const entries = readdirSync(partitionsDir, { withFileTypes: true });
    const result: string[] = [];
    for (const entry of entries) {
      if (entry.isDirectory() && DISK_HOST_PARTITION_DIR_PATTERN.test(entry.name)) {
        result.push(`persist:${entry.name}`);
      }
    }
    return result.sort();
  } catch {
    return [];
  }
}

export function getPaseoBrowserProfileSessions<S extends BrowserProfileSession>(
  sessions: { fromPartition(partition: string): S },
  directories: readonly string[],
  options: {
    hostPartitions?: readonly string[];
    liveSessions?: Iterable<S>;
    slug?: string;
  } = {},
): S[] {
  if (options.slug && options.slug !== "default") {
    if (!isNamedBrowserProfileSlug(options.slug)) {
      return [];
    }
    return [sessions.fromPartition(getBrowserProfilePartition(options.slug))];
  }

  const result = new Set<S>([sessions.fromPartition(PASEO_BROWSER_PROFILE_PARTITION)]);

  if (options.slug === "default") {
    // Clearing Default also sweeps legacy per-tab partitions and remote host-proxy partitions.
    for (const name of directories) {
      if (isLegacyDirectory(name)) {
        result.add(sessions.fromPartition(`persist:${name}`));
      }
    }
    for (const partition of options.hostPartitions ?? []) {
      if (isHostBrowserProxyPartition(partition)) {
        result.add(sessions.fromPartition(partition));
      }
    }
    return [...result];
  }

  for (const name of directories) {
    if (isNamedProfileDirectory(name) || isLegacyDirectory(name)) {
      result.add(sessions.fromPartition(`persist:${name}`));
    }
  }
  for (const partition of options.hostPartitions ?? []) {
    if (isHostBrowserProxyPartition(partition)) {
      result.add(sessions.fromPartition(partition));
    }
  }
  // A newly created profile's directory may not exist yet while its guest is live.
  for (const live of options.liveSessions ?? []) {
    result.add(live);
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

export function listPaseoBrowserProfileGuests(
  input: ListBrowserProfileGuestsInput,
): BrowserProfileGuest[] {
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
