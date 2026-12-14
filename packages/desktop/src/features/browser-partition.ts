import { createHash } from "node:crypto";

/**
 * A browser tab's Electron session partition is the pair (route, profile).
 * Electron binds `session.setProxy` per partition, so the route lives in the name,
 * and the profile keeps cookies and storage apart on that route.
 *
 *   local + default   persist:paseo-browser
 *   local + <slug>    persist:paseo-profile-<slug>
 *   host  + default   persist:paseo-browser-host-<16hex>
 *   host  + <slug>    persist:paseo-browser-host-<16hex>-profile-<slug>
 *
 * The first three names predate this module and must not change: they hold the user's
 * existing cookies and storage on disk.
 */
export type BrowserRoute = { kind: "local" } | { kind: "host"; serverId: string };

export interface ParsedBrowserPartition {
  route: BrowserRoute["kind"];
  profileSlug: string;
}

export const DEFAULT_BROWSER_PROFILE_SLUG = "default";
export const PASEO_BROWSER_PROFILE_PARTITION = "persist:paseo-browser";

const PERSIST = "persist:";
const LOCAL_PROFILE_PREFIX = "paseo-profile-";
const HOST_PREFIX = "paseo-browser-host-";
const HOST_PROFILE_INFIX = "-profile-";
const NAMED_SLUG = /^(?=.{1,48}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const HOST_PARTITION = /^paseo-browser-host-([0-9a-f]{16})(?:-profile-(.+))?$/;

export function isNamedBrowserProfileSlug(slug: string): boolean {
  return NAMED_SLUG.test(slug) && slug !== DEFAULT_BROWSER_PROFILE_SLUG;
}

function hostKey(serverId: string): string {
  const normalized = serverId.trim();
  if (!normalized) {
    throw new Error("Host serverId is required to derive a browser partition");
  }
  return createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 16);
}

export function getBrowserPartition(route: BrowserRoute, profileSlug: string): string {
  const isDefault = profileSlug === DEFAULT_BROWSER_PROFILE_SLUG;
  if (!isDefault && !isNamedBrowserProfileSlug(profileSlug)) {
    throw new Error(`Invalid browser profile slug: ${profileSlug}`);
  }
  if (route.kind === "local") {
    return isDefault
      ? PASEO_BROWSER_PROFILE_PARTITION
      : `${PERSIST}${LOCAL_PROFILE_PREFIX}${profileSlug}`;
  }
  const hostPartition = `${PERSIST}${HOST_PREFIX}${hostKey(route.serverId)}`;
  return isDefault ? hostPartition : `${hostPartition}${HOST_PROFILE_INFIX}${profileSlug}`;
}

/** Returns the (route, profile) of a Paseo browser partition, or null for any other partition. */
export function parseBrowserPartition(partition: unknown): ParsedBrowserPartition | null {
  if (typeof partition !== "string" || !partition.startsWith(PERSIST)) {
    return null;
  }
  if (partition === PASEO_BROWSER_PROFILE_PARTITION) {
    return { route: "local", profileSlug: DEFAULT_BROWSER_PROFILE_SLUG };
  }
  const name = partition.slice(PERSIST.length);
  if (name.startsWith(LOCAL_PROFILE_PREFIX)) {
    const slug = name.slice(LOCAL_PROFILE_PREFIX.length);
    return isNamedBrowserProfileSlug(slug) ? { route: "local", profileSlug: slug } : null;
  }
  const host = HOST_PARTITION.exec(name);
  if (!host) {
    return null;
  }
  const slug = host[2];
  if (slug === undefined) {
    return { route: "host", profileSlug: DEFAULT_BROWSER_PROFILE_SLUG };
  }
  return isNamedBrowserProfileSlug(slug) ? { route: "host", profileSlug: slug } : null;
}
