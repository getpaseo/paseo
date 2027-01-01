import type { PluginListItem, PluginUpdatePreview } from "@getpaseo/protocol/messages";
import {
  pluginFirstMediaImage,
  pluginLocalizedMedia,
  pluginLocalizedOverview,
  pluginLocalizedText,
  pluginMediaKind,
  type PluginListingDetail,
  type PluginListing,
} from "@getpaseo/protocol/plugin-registry";
import type { PluginDirectory } from "./directory";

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

/** The listing's overview in the reader's language, falling back to English `readme`. */
export function listingOverview(listing: PluginListingDetail, language: string): string {
  return pluginLocalizedOverview(listing, language).overview.trim();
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

/** Public GitHub installs can resolve the packaged PNG at their installed commit. */
export function installedPluginIcon(plugin: PluginListItem | undefined): string | undefined {
  const identity = plugin?.installation?.identity;
  if (identity?.kind !== "git" || !plugin?.icon) return undefined;
  const repository = /^https:\/\/github\.com\/([\w-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(
    identity.remote,
  );
  const revision = plugin.installation?.currentRevision;
  if (!repository || !revision || !/^[0-9a-f]{40,64}$/.test(revision)) return undefined;
  const path = [identity.pluginPath, plugin.icon].filter((part) => part && part !== ".").join("/");
  const parts = path.split("/");
  if (
    !/\.png$/i.test(path) ||
    parts.some((part) => !part || part === "." || part === ".." || /[\\:?#%]/.test(part))
  ) {
    return undefined;
  }
  return `https://raw.githubusercontent.com/${repository[1]}/${repository[2]}/${revision}/${parts.map(encodeURIComponent).join("/")}`;
}

/** The version installed: the npm version, or the short Git commit. */
export function installedVersion(plugin: PluginListItem): string | undefined {
  return shortRevision(plugin.installation?.currentRevision);
}

/** The version an update brings: the npm version, or the short Git commit. */
export function updateVersion(update: PluginUpdatePreview | undefined): string | undefined {
  const target = update?.target;
  return target?.kind === "npm" ? target.version : shortRevision(target?.commit);
}

export function shortRevision(revision: string | undefined): string | undefined {
  return revision && /^[0-9a-f]{40,64}$/.test(revision) ? revision.slice(0, 7) : revision;
}

export function matchesListingText(
  listing: PluginListing,
  language: string,
  normalizedQuery: string,
): boolean {
  const localized = listingText(listing, language);
  return [listing.name, listing.description, localized.name, localized.description].some((field) =>
    field.toLowerCase().includes(normalizedQuery),
  );
}

function matches(listing: PluginListing, language: string, query: string): boolean {
  return (
    !query ||
    listing.id.toLowerCase().includes(query) ||
    listingAuthor(listing).toLowerCase().includes(query) ||
    matchesListingText(listing, language, query)
  );
}

const SORTS: Record<DirectorySort, (left: PluginListing, right: PluginListing) => number> = {
  popular: (left, right) => (right.installs ?? 0) - (left.installs ?? 0),
  recent: (left, right) => right.updatedAt.localeCompare(left.updatedAt),
  name: (left, right) => left.name.localeCompare(right.name),
};

/** The directory's listings that pass the filter, in the chosen order. */
export function filterDirectory(
  index: PluginDirectory,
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
export function featuredListings(index: PluginDirectory): PluginListing[] {
  const byId = new Map(index.plugins.map((listing) => [listing.id, listing]));
  return index.featured.flatMap((id) => byId.get(id) ?? []);
}

export function categoryLabel(index: PluginDirectory, slug: string): string {
  return index.categories.find((category) => category.slug === slug)?.label ?? slug;
}
