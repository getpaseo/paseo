import { useLocalQuery } from "@/data/query";
import {
  getDesktopHost,
  type BrowserProfileCatalogEntry,
  type BrowserProfileColor,
  type BrowserProfileEntry,
} from "@/desktop/host";
import { IDENTITY_COLOR_NAMES } from "@/styles/identity-colors";
import { BROWSER_ZOOM_DEFAULT_PERCENT, clampBrowserZoomPercent } from "@/desktop/browser/find-zoom";

export const DEFAULT_BROWSER_PROFILE_SLUG = "default";
export const PASEO_BROWSER_DEFAULT_PARTITION = "persist:paseo-browser";
export const PASEO_BROWSER_NAMED_PROFILE_PREFIX = "paseo-profile-";
export const BROWSER_PROFILES_QUERY_KEY = ["browser-profiles"] as const;

export const BROWSER_PROFILE_COLORS = IDENTITY_COLOR_NAMES;

const NAMED_SLUG = /^(?=.{1,48}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isNamedBrowserProfileSlug(slug: string): boolean {
  return NAMED_SLUG.test(slug) && slug !== DEFAULT_BROWSER_PROFILE_SLUG;
}

export function getBrowserProfilePartition(slug: string): string {
  if (slug === DEFAULT_BROWSER_PROFILE_SLUG || !isNamedBrowserProfileSlug(slug)) {
    return PASEO_BROWSER_DEFAULT_PARTITION;
  }
  return `persist:${PASEO_BROWSER_NAMED_PROFILE_PREFIX}${slug}`;
}

export function pickNextBrowserProfileColor(
  catalog: readonly BrowserProfileCatalogEntry[],
): BrowserProfileColor {
  const used = new Set(catalog.map((profile) => profile.color));
  for (const color of BROWSER_PROFILE_COLORS) {
    if (!used.has(color)) return color;
  }
  return BROWSER_PROFILE_COLORS[catalog.length % BROWSER_PROFILE_COLORS.length];
}

export function resolveBrowserProfile(
  slug: string,
  catalog: readonly BrowserProfileCatalogEntry[],
  defaultName: string,
): BrowserProfileEntry {
  if (slug !== DEFAULT_BROWSER_PROFILE_SLUG) {
    const match = catalog.find((entry) => entry.slug === slug);
    if (match) {
      return match;
    }
  }
  return {
    slug: DEFAULT_BROWSER_PROFILE_SLUG,
    name: defaultName,
    color: null,
  };
}

/**
 * Persisted per-profile pane zoom (Q-D2), owned by the desktop-main profile
 * catalog. Fail-safe: without the bridge or on any error the pane keeps the
 * session zoom and reports the 100% default on restore.
 */
export async function getBrowserProfileZoom(slug: string): Promise<number> {
  const getProfileZoom = getDesktopHost()?.browser?.getProfileZoom;
  if (typeof getProfileZoom !== "function") {
    return BROWSER_ZOOM_DEFAULT_PERCENT;
  }
  try {
    const percent = await getProfileZoom({ slug });
    return percent === null ? BROWSER_ZOOM_DEFAULT_PERCENT : clampBrowserZoomPercent(percent);
  } catch {
    return BROWSER_ZOOM_DEFAULT_PERCENT;
  }
}

export async function setBrowserProfileZoom(slug: string, percent: number): Promise<number | null> {
  const setProfileZoom = getDesktopHost()?.browser?.setProfileZoom;
  if (typeof setProfileZoom !== "function") {
    return null;
  }
  try {
    return await setProfileZoom({ slug, percent: clampBrowserZoomPercent(percent) });
  } catch {
    return null;
  }
}

/** One catalog cache shared across browser panes and Settings. */
export function useBrowserProfileCatalog() {
  const list = getDesktopHost()?.browser?.listProfiles;
  return useLocalQuery({
    dataShape: "list",
    queryKey: BROWSER_PROFILES_QUERY_KEY,
    enabled: list !== undefined,
    queryFn: () => (list ? list() : Promise.resolve([])),
    staleTimeMs: 30_000,
    retry: false,
  });
}
