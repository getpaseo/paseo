import type { PluginListItem } from "@getpaseo/protocol/messages";
import {
  pluginFirstMediaImage,
  pluginLocalizedMedia,
  pluginLocalizedText,
  pluginMediaKind,
  type PluginListingIndex,
  type PluginListing,
} from "@getpaseo/protocol/plugin-registry";

export type DirectorySort = "popular" | "recent" | "name";
export const ALL_CATEGORIES = "all";

export interface DirectoryFilter {
  query: string;
  category: string;
  sort: DirectorySort;
}

/** The listing's name and description in the reader's language, falling back to English. */
export function listingText(listing: PluginListing, language: string) {
  return pluginLocalizedText(listing, language);
}

export function listingAuthor(listing: PluginListing): string {
  return listing.author.name ?? listing.author.github;
}

/** The author's GitHub avatar, the same picture the website shows. */
export function listingAuthorAvatar(listing: PluginListing): string {
  return `https://github.com/${encodeURIComponent(listing.author.github)}.png?size=40`;
}

/** The version a listing pins: the npm version, or the short Git commit. */
export function listingVersion(listing: PluginListing): string | undefined {
  return listing.artifact.version ?? listing.artifact.commit?.slice(0, 7);
}

/** Where a listing's code comes from: the npm package, or the repository. */
export function listingSource(listing: PluginListing): string {
  return listing.artifact.package ?? listing.repository.url;
}

/** Image media in display order for `language`, falling back to default images when localized media is video-only. */
export function listingImages(listing: PluginListing, language: string): string[] {
  const media = pluginLocalizedMedia(listing, language);
  const images = media.filter((url) => pluginMediaKind(url) === "image");
  if (images.length > 0 || media === listing.media) return images;
  return listing.media.filter((url) => pluginMediaKind(url) === "image");
}

const SUPPORTED_MEDIA_IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "gif"]);

export type LocalPluginMediaEntry =
  | { kind: "remote"; key: string; url: string }
  | { kind: "local"; key: string; path: string };

function hasSupportedImageExtension(pathname: string): boolean {
  const segment = pathname.split("/").pop() ?? "";
  const dot = segment.lastIndexOf(".");
  if (dot <= 0) return false;
  return SUPPORTED_MEDIA_IMAGE_EXTENSIONS.has(segment.slice(dot + 1).toLowerCase());
}

function isRelativeAssetPath(value: string): boolean {
  return (
    value.length > 0 &&
    value === value.trim() &&
    !value.startsWith("/") &&
    !/[\\:?#\p{Cc}]/u.test(value) &&
    !value.split("/").includes("..") &&
    !value.endsWith("/") &&
    value.split("/").at(-1) !== "."
  );
}

/** Supported image entries from an installed plugin's manifest `media`, in display order. */
export function installedPluginMediaEntries(
  media: readonly string[] | undefined,
): LocalPluginMediaEntry[] {
  if (!media || media.length === 0) return [];
  const seen = new Set<string>();
  const entries: LocalPluginMediaEntry[] = [];
  for (const entry of media) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    if (entry.startsWith("https://")) {
      try {
        const parsed = new URL(entry);
        if (parsed.protocol === "https:" && hasSupportedImageExtension(parsed.pathname)) {
          entries.push({ kind: "remote", key: entry, url: entry });
        }
      } catch {
        // Ignore malformed URLs.
      }
      continue;
    }
    if (isRelativeAssetPath(entry) && hasSupportedImageExtension(entry)) {
      entries.push({ kind: "local", key: entry, path: entry });
    }
  }
  return entries;
}

/** First image URL for a card thumbnail in `language`, falling back to default media if localized media is video-only. */
export function listingFirstImage(listing: PluginListing, language: string): string | undefined {
  return pluginFirstMediaImage({ plugin: listing, locale: language });
}

/** "1.1k" style counts: one decimal below ten thousand, whole thousands above. */
export function formatInstallCount(count: number): string {
  if (count < 1000) return String(count);
  if (count < 10_000) return `${(count / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return `${Math.round(count / 1000)}k`;
}

/** Formats an ISO timestamp like "Sep 26, 2026" in UTC, falling back to YYYY-MM-DD. */
export function formatPluginDate(iso: string): string {
  const timestamp = Date.parse(iso);
  if (Number.isNaN(timestamp)) return iso.slice(0, 10);
  return new Date(timestamp).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

/** The registry listing an installed plugin came from, if it came from one. */
export function installedListingId(plugin: PluginListItem): string | undefined {
  const identity = plugin.installation?.identity;
  if (!identity || identity.kind === "directory") return undefined;
  return identity.registry?.id;
}

/** Installed plugins by the listing they came from. */
export function installedByListing(plugins: readonly PluginListItem[]) {
  const byListing = new Map<string, PluginListItem>();
  for (const plugin of plugins) {
    const listingId = installedListingId(plugin);
    if (listingId) byListing.set(listingId, plugin);
  }
  return byListing;
}

function matches(listing: PluginListing, language: string, query: string): boolean {
  if (!query) return true;
  const { name, description } = listingText(listing, language);
  const haystack = [name, description, listing.id, listingAuthor(listing)].join("\n").toLowerCase();
  return haystack.includes(query);
}

const SORTS: Record<DirectorySort, (left: PluginListing, right: PluginListing) => number> = {
  popular: (left, right) => (right.installs ?? 0) - (left.installs ?? 0),
  recent: (left, right) => right.updatedAt.localeCompare(left.updatedAt),
  name: (left, right) => left.name.localeCompare(right.name),
};

/** The directory's listings that pass the filter, in the chosen order. */
export function filterDirectory(
  index: PluginListingIndex,
  filter: DirectoryFilter,
  language: string,
): PluginListing[] {
  const query = filter.query.trim().toLowerCase();
  return index.plugins
    .filter(
      (listing) =>
        (filter.category === ALL_CATEGORIES || listing.categories.includes(filter.category)) &&
        matches(listing, language, query),
    )
    .sort(SORTS[filter.sort]);
}

/** Featured listings that exist, in the maintainer's order. */
export function featuredListings(index: PluginListingIndex): PluginListing[] {
  const byId = new Map(index.plugins.map((listing) => [listing.id, listing]));
  return index.featured.flatMap((id) => byId.get(id) ?? []);
}

export function categoryLabel(index: PluginListingIndex, slug: string): string {
  return index.categories.find((category) => category.slug === slug)?.label ?? slug;
}
