import { useFetchQuery } from "@/data/query";
import {
  getDesktopHost,
  type BrowserProfileCatalogEntry,
  type BrowserProfileColor,
  type BrowserProfileEntry,
} from "@/desktop/host";
import { IDENTITY_COLOR_NAMES, identityForeground } from "@/styles/identity-colors";
import type { Theme } from "@/styles/theme";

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
 * One stable mapping per profile color for `withUnistyles` glyphs so theme switches
 * repaint icons without React re-renders or banned `useUnistyles()` calls.
 */
export const BROWSER_PROFILE_ICON_MAPPINGS: Record<
  BrowserProfileColor,
  (theme: Theme) => { color: string }
> = Object.fromEntries(
  BROWSER_PROFILE_COLORS.map((color) => [
    color,
    (theme: Theme) => ({ color: identityForeground(color, theme.colorScheme) }),
  ]),
) as Record<BrowserProfileColor, (theme: Theme) => { color: string }>;

export const DEFAULT_BROWSER_PROFILE_ICON_MAPPING = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});

export function browserProfileIconMapping(
  color: BrowserProfileColor | null,
): (theme: Theme) => { color: string } {
  return color ? BROWSER_PROFILE_ICON_MAPPINGS[color] : DEFAULT_BROWSER_PROFILE_ICON_MAPPING;
}

/** One catalog cache shared across browser panes and Settings. */
export function useBrowserProfileCatalog() {
  const list = getDesktopHost()?.browser?.listProfiles;
  return useFetchQuery({
    dataShape: "list",
    queryKey: BROWSER_PROFILES_QUERY_KEY,
    enabled: list !== undefined,
    queryFn: () => (list ? list() : Promise.resolve([])),
    staleTimeMs: 30_000,
    retry: false,
  });
}
