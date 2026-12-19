import { z } from "zod";
import { isGitHubHost, parseGitHubRemoteIdentity, parseGitRemoteLocation } from "./git-remote.js";

export const PluginRegistryIdSchema = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const PluginRegistryIdentitySchema = z.object({
  url: z.string().url(),
  id: PluginRegistryIdSchema,
});
export const PluginRegistriesSchema = z.record(
  z.string(),
  z.object({ authorization: z.string().min(1) }),
);
export const PluginRegistryArtifactSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("npm"),
    package: z.string().regex(/^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/),
    version: z.string().regex(/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/),
    resolved: z.string().url(),
    integrity: z.string().regex(/^sha512-[A-Za-z0-9+/]+=*$/),
  }),
  z.object({
    kind: z.literal("git"),
    remote: z.string().min(1),
    commit: z.string().regex(/^[0-9a-f]{40,64}$/),
    tag: z.string().optional(),
    pluginPath: z
      .string()
      .regex(/^[^\\:]+$/)
      .optional(),
  }),
]);
/**
 * Listing text and media in other languages, keyed by language tag such as `zh-CN`. Missing fields
 * fall back to the English `name`, `description`, or `media`, which stay required so older clients
 * keep working.
 */
export const PluginListingTranslationSchema = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  media: z.array(z.string().url()).optional(),
});
export const PluginListingTranslationsSchema = z.record(z.string(), PluginListingTranslationSchema);
export const PluginActionLinkSchema = z.object({
  label: z.string().min(1),
  url: z.string().url(),
  /** Icon name such as "globe", "book", "bug", "message", "code", "heart", "changelog", "external". */
  icon: z.string().optional(),
});
export const PluginFundingLinkSchema = z.object({
  url: z.string().url(),
  platform: z.string().optional(),
  label: z.string().optional(),
});
export const PluginRequirementsSummarySchema = z.object({
  paseo: z.string().optional(),
  app: z.string().optional(),
});
/** Open wire string so future registry grades do not reject listings on older daemons. */
export const PluginHealthGradeSchema = z.string().min(1);
export const PluginHealthSignalSchema = z.object({
  /** Well-known keys ("hygiene", "maintenance", "responsiveness", "adoption") localize in clients; unknown keys fall back to `label ?? id`. */
  id: z.string().min(1),
  label: z.string().optional(),
  summary: z.string(),
});
export const PluginHealthSchema = z.object({
  grade: PluginHealthGradeSchema,
  summary: z.string(),
  signals: z.array(PluginHealthSignalSchema),
});
/** Open wire string so future registry review statuses do not reject listings on older daemons. */
export const PluginReviewStatusSchema = z.string().min(1);
export const PluginReviewItemSchema = z.object({
  id: z.string(),
  label: z.string().optional(),
  summary: z.string(),
  /** Progressive-disclosure detail shown only when expanded by the user. */
  details: z.string().optional(),
});
export const PluginReviewSchema = z.object({
  status: PluginReviewStatusSchema,
  score: z.number().int().min(1).max(4),
  reviewedAt: z.string().optional(),
  reviewUrl: z.string().url().optional(),
  policyUrl: z.string().url().optional(),
  platforms: z.array(z.string()).optional(),
  /** Actual review caveats or inspection gaps that affect status and score. */
  notes: z.array(PluginReviewItemSchema),
  /** Baseline safety and packaging checks cleared before publication. */
  passed: z.array(PluginReviewItemSchema),
  /** Neutral capabilities and access disclosures; informational only, never lowers score. */
  capabilities: z.array(PluginReviewItemSchema),
});
export const PluginRevisionSchema = z.object({
  /** Human label: npm version ("1.4.2"), git tag ("v0.4.0"), or short commit SHA ("d4f691d"). */
  label: z.string(),
  kind: z.string(),
  version: z.string().optional(),
  commit: z.string().optional(),
  tag: z.string().optional(),
  publishedAt: z.string(),
  /** Best external destination: GitHub release, GitHub commit snapshot, or npm version URL. */
  url: z.string().url().optional(),
  /** Link to the registry review PR that approved this artifact. */
  reviewUrl: z.string().url().optional(),
});
export const PluginScorecardSummarySchema = z.object({
  health: z.object({ grade: PluginHealthGradeSchema }).optional(),
  review: z
    .object({
      status: PluginReviewStatusSchema,
      score: z.number().int().min(1).max(4),
      noteCount: z.number().int().nonnegative().optional(),
    })
    .optional(),
});
export const PublishedPluginSchema = z.object({
  id: PluginRegistryIdSchema,
  name: z.string(),
  description: z.string(),
  translations: PluginListingTranslationsSchema.optional(),
  license: z.string().optional(),
  requirements: PluginRequirementsSummarySchema.optional(),
  categories: z.array(z.string()),
  author: z.object({
    github: z.string(),
    name: z.string().optional(),
    npm: z.string().optional(),
    bio: z.string().optional(),
    website: z.string().url().optional(),
  }),
  repository: z.object({ url: z.string().url(), commit: z.string().optional() }),
  artifact: PluginRegistryArtifactSchema,
  icon: z.string().url().optional(),
  /** Images and videos in display order; see `pluginMediaKind`. */
  media: z.array(z.string().url()),
  links: z.array(PluginActionLinkSchema).optional(),
  funding: z.array(PluginFundingLinkSchema).optional(),
  scorecardSummary: PluginScorecardSummarySchema.optional(),
  submittedAt: z.string(),
  reviewedAt: z.string(),
  updatedAt: z.string(),
  publishedAt: z.string(),
  installs: z.number().int().nonnegative().optional(),
});
const VIDEO_EXTENSIONS = new Set(["mp4", "webm"]);

/** Whether a registry media entry is a video or an image, from its path extension. */
export function pluginMediaKind(url: string): "image" | "video" {
  const extension = new URL(url).pathname.split(".").pop()?.toLowerCase() ?? "";
  return VIDEO_EXTENSIONS.has(extension) ? "video" : "image";
}

type PluginListingTranslation = z.infer<typeof PluginListingTranslationSchema>;

function translationBaseTag(locale: string): string {
  return locale.split("-")[0] ?? locale;
}

function isEnglishLocale(locale: string): boolean {
  return translationBaseTag(locale).toLowerCase() === "en";
}

interface TranslationFieldLookup<T> {
  plugin: Pick<PluginListing, "translations">;
  locale: string;
  pick: (entry: PluginListingTranslation) => T | undefined;
}

function resolveTranslationField<T>({
  plugin,
  locale,
  pick,
}: TranslationFieldLookup<T>): T | undefined {
  if (isEnglishLocale(locale)) return undefined;
  const translations = plugin.translations;
  if (!translations) return undefined;
  const exact = translations[locale];
  if (exact) {
    const value = pick(exact);
    if (value !== undefined) return value;
  }
  const base = translationBaseTag(locale);
  if (base !== locale) {
    const baseEntry = translations[base];
    if (baseEntry) {
      const value = pick(baseEntry);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

function isAllowedImageUrl(url: string, isAllowedUrl?: (url: string) => boolean): boolean {
  if (isAllowedUrl && !isAllowedUrl(url)) return false;
  try {
    return pluginMediaKind(url) === "image";
  } catch {
    return false;
  }
}

/**
 * Listing name and description in `locale`: exact tag -> base tag -> default English.
 * English locales (`en`, `en-*`) always resolve to the default listing fields.
 */
export function pluginLocalizedText(
  plugin: Pick<PluginListing, "name" | "description" | "translations">,
  locale: string,
): { name: string; description: string } {
  return {
    name: resolveTranslationField({ plugin, locale, pick: (entry) => entry.name }) ?? plugin.name,
    description:
      resolveTranslationField({ plugin, locale, pick: (entry) => entry.description }) ??
      plugin.description,
  };
}

/**
 * Listing media in `locale`: exact tag -> base tag -> default `media`.
 * English locales (`en`, `en-*`) and empty localized arrays always return default `media`.
 */
export function pluginLocalizedMedia(
  plugin: Pick<PluginListing, "media" | "translations">,
  locale: string,
): string[] {
  const localized = resolveTranslationField({ plugin, locale, pick: (entry) => entry.media });
  return localized && localized.length > 0 ? localized : plugin.media;
}

/**
 * Listing overview in `locale`: exact tag -> base tag -> default English `readme`.
 * English locales (`en`, `en-*`) always resolve to `readme` with `localized: false`.
 */
export function pluginLocalizedOverview(
  plugin: Pick<PluginListingDetail, "readme" | "overviewTranslations">,
  locale: string,
): { overview: string; localized: boolean } {
  if (isEnglishLocale(locale)) return { overview: plugin.readme, localized: false };
  const translations = plugin.overviewTranslations;
  if (!translations) return { overview: plugin.readme, localized: false };
  if (Object.hasOwn(translations, locale)) {
    const exact = translations[locale];
    if (exact !== undefined && exact.trim().length > 0) {
      return { overview: exact, localized: true };
    }
  }
  const base = translationBaseTag(locale);
  if (base !== locale && Object.hasOwn(translations, base)) {
    const baseEntry = translations[base];
    if (baseEntry !== undefined && baseEntry.trim().length > 0) {
      return { overview: baseEntry, localized: true };
    }
  }
  return { overview: plugin.readme, localized: false };
}

export interface PluginFirstMediaImageOptions {
  plugin: Pick<PluginListing, "media" | "translations">;
  locale: string;
  isAllowedUrl?: (url: string) => boolean;
}

/**
 * First image URL for card thumbnails and social previews in `locale`. Falls back to default
 * `media`'s first image if localized `media` has no allowed image (such as a video-only entry).
 */
export function pluginFirstMediaImage({
  plugin,
  locale,
  isAllowedUrl,
}: PluginFirstMediaImageOptions): string | undefined {
  const localized = pluginLocalizedMedia(plugin, locale);
  const localizedImage = localized.find((url) => isAllowedImageUrl(url, isAllowedUrl));
  if (localizedImage) return localizedImage;
  if (localized === plugin.media) return undefined;
  return plugin.media.find((url) => isAllowedImageUrl(url, isAllowedUrl));
}

/** Whether `url` appears in default `media` or any localized `translations[locale].media`. */
export function pluginHasMediaUrl(
  plugin: Pick<PluginListing, "media" | "translations">,
  url: string,
): boolean {
  if (plugin.media.includes(url)) return true;
  if (!plugin.translations) return false;
  for (const translation of Object.values(plugin.translations)) {
    if (translation.media?.includes(url)) return true;
  }
  return false;
}
export const PublishedPluginDetailSchema = PublishedPluginSchema.extend({
  readme: z.string(),
  /** The overview in other languages, keyed like `translations`. Each one replaces `readme` whole. */
  overviewTranslations: z.record(z.string(), z.string()).optional(),
  health: PluginHealthSchema.optional(),
  review: PluginReviewSchema.optional(),
  history: z.array(PluginRevisionSchema).optional(),
});
export const PluginRegistryIndexSchema = z.object({
  schemaVersion: z.number().int(),
  registry: z.object({
    name: z.string(),
    url: z.string().url(),
    reviewPolicyUrl: z.string().url().optional(),
  }),
  categories: z.array(
    z.object({ slug: z.string(), label: z.string(), description: z.string().optional() }),
  ),
  plugins: z.array(PublishedPluginSchema),
  /** Plugin IDs the maintainer features, in display order. An ID may name a plugin that is not listed. */
  featured: z.array(z.string()),
  generatedAt: z.string(),
});

/**
 * A listing as a host sends it to apps. The registry's schema is closed, so its artifact is open
 * here: an app older than its host keeps listing plugins whose artifact kind it does not know, and
 * installs them through the host by ID.
 */
const PluginListingArtifactSchema = z.object({
  kind: z.string(),
  package: z.string().optional(),
  version: z.string().optional(),
  commit: z.string().optional(),
  tag: z.string().optional(),
});
export const PluginListingSchema = PublishedPluginSchema.extend({
  artifact: PluginListingArtifactSchema,
});
export const PluginListingDetailSchema = PublishedPluginDetailSchema.extend({
  artifact: PluginListingArtifactSchema,
});
export const PluginListingIndexSchema = PluginRegistryIndexSchema.extend({
  schemaVersion: z.number().int(),
  plugins: z.array(PluginListingSchema),
});
export type PluginListing = z.infer<typeof PluginListingSchema>;
export type PluginListingDetail = z.infer<typeof PluginListingDetailSchema>;
export type PluginListingIndex = z.infer<typeof PluginListingIndexSchema>;

export type PluginActionLink = z.infer<typeof PluginActionLinkSchema>;
export type PluginFundingLink = z.infer<typeof PluginFundingLinkSchema>;
export type PluginHealthGrade = z.infer<typeof PluginHealthGradeSchema>;
export type PluginHealthSignal = z.infer<typeof PluginHealthSignalSchema>;
export type PluginHealth = z.infer<typeof PluginHealthSchema>;
export type PluginReviewStatus = z.infer<typeof PluginReviewStatusSchema>;
export type PluginReviewItem = z.infer<typeof PluginReviewItemSchema>;
export type PluginReview = z.infer<typeof PluginReviewSchema>;
export type PluginRevision = z.infer<typeof PluginRevisionSchema>;
export type PluginScorecardSummary = z.infer<typeof PluginScorecardSummarySchema>;

export type PluginRegistryIdentity = z.infer<typeof PluginRegistryIdentitySchema>;
export type PluginRegistries = z.infer<typeof PluginRegistriesSchema>;
export type PublishedPlugin = z.infer<typeof PublishedPluginSchema>;
export type PublishedPluginDetail = z.infer<typeof PublishedPluginDetailSchema>;
export type PluginRegistryIndex = z.infer<typeof PluginRegistryIndexSchema>;

export const DEFAULT_PLUGIN_REGISTRY_URL = "https://plugins.paseo.sh";

export type PluginMeterTone = "success" | "warning" | "danger";

export type KnownPluginHealthGrade = "excellent" | "good" | "fair" | "low";
export type KnownPluginReviewStatus = "passed" | "passed_with_notes" | "unreviewed";

export function pluginKnownHealthGrade(grade: string): KnownPluginHealthGrade | undefined {
  if (grade === "excellent" || grade === "good" || grade === "fair" || grade === "low") {
    return grade;
  }
  return undefined;
}

export function pluginKnownReviewStatus(status: string): KnownPluginReviewStatus | undefined {
  if (status === "passed" || status === "passed_with_notes" || status === "unreviewed") {
    return status;
  }
  return undefined;
}

export function pluginHealthScore(grade: PluginHealthGrade): 1 | 2 | 3 | 4 {
  switch (grade) {
    case "excellent":
      return 4;
    case "good":
      return 3;
    case "fair":
      return 2;
    case "low":
      return 1;
    default:
      return 2;
  }
}

export function pluginHealthTone(grade: PluginHealthGrade): PluginMeterTone {
  if (grade === "excellent" || grade === "good") return "success";
  if (grade === "low") return "danger";
  return "warning";
}

export function pluginReviewTone(status: PluginReviewStatus): PluginMeterTone {
  if (status === "passed") return "success";
  if (status === "passed_with_notes") return "warning";
  return "danger";
}

export interface PluginScorecardGlance {
  health?: { grade: PluginHealthGrade; score: 1 | 2 | 3 | 4; tone: PluginMeterTone };
  review?: { status: PluginReviewStatus; score: number; tone: PluginMeterTone };
}

/**
 * Resolves the Health and Review meters from a listing and optional full detail document.
 * Leaves a meter absent when no scorecard data exists so clients never fabricate a passing grade.
 */
export function pluginScorecardGlance(
  listing: Pick<PluginListing, "scorecardSummary">,
  detail?: Pick<PluginListingDetail, "health" | "review">,
): PluginScorecardGlance {
  const healthGrade = detail?.health?.grade ?? listing.scorecardSummary?.health?.grade;
  const review = detail?.review ?? listing.scorecardSummary?.review;
  return {
    ...(healthGrade
      ? {
          health: {
            grade: healthGrade,
            score: pluginHealthScore(healthGrade),
            tone: pluginHealthTone(healthGrade),
          },
        }
      : {}),
    ...(review
      ? {
          review: {
            status: review.status,
            score: review.score,
            tone: pluginReviewTone(review.status),
          },
        }
      : {}),
  };
}

/** Count of review notes affecting the current listing, preferring full detail when loaded. */
export function pluginReviewNoteCount(
  listing: Pick<PluginListing, "scorecardSummary">,
  detail?: Pick<PluginListingDetail, "review">,
): number {
  if (detail?.review) return detail.review.notes.length;
  return listing.scorecardSummary?.review?.noteCount ?? 0;
}

/** Allows only https:// URLs for external plugin links, sponsor links, and revision targets. */
export function pluginSafeHttpsUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** Every author-declared action link with a valid https:// URL. */
export function pluginSafeLinks(
  plugin: Pick<PluginListing, "links">,
): Array<{ label: string; url: string; icon?: string }> {
  const links: Array<{ label: string; url: string; icon?: string }> = [];
  for (const entry of plugin.links ?? []) {
    const safeUrl = pluginSafeHttpsUrl(entry.url);
    if (safeUrl) links.push({ label: entry.label, url: safeUrl, icon: entry.icon });
  }
  return links;
}

export const KNOWN_PLUGIN_FUNDING_PLATFORMS = [
  "github",
  "kofi",
  "buymeacoffee",
  "opencollective",
  "patreon",
  "polar",
  "liberapay",
  "paypal",
] as const;

export type KnownPluginFundingPlatform = (typeof KNOWN_PLUGIN_FUNDING_PLATFORMS)[number];

export interface ResolvedPluginFundingLink {
  url: string;
  platform?: KnownPluginFundingPlatform;
  label?: string;
}

const FUNDING_PLATFORM_ALIASES = new Map<string, KnownPluginFundingPlatform>([
  ["github", "github"],
  ["githubsponsors", "github"],
  ["gh", "github"],
  ["ghsponsors", "github"],
  ["kofi", "kofi"],
  ["buymeacoffee", "buymeacoffee"],
  ["bmc", "buymeacoffee"],
  ["opencollective", "opencollective"],
  ["oc", "opencollective"],
  ["patreon", "patreon"],
  ["polar", "polar"],
  ["polarsh", "polar"],
  ["liberapay", "liberapay"],
  ["paypal", "paypal"],
  ["paypalme", "paypal"],
]);

const CASE_INSENSITIVE_FUNDING_HOSTS = new Set([
  "github.com",
  "ko-fi.com",
  "buymeacoffee.com",
  "buymeacoff.ee",
  "opencollective.com",
  "patreon.com",
  "polar.sh",
  "liberapay.com",
  "paypal.me",
  "paypal.com",
]);

function inferPluginFundingPlatformFromUrl(url: string): KnownPluginFundingPlatform | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const host = parsed.hostname.replace(/^www\./, "").toLowerCase();
  const path = parsed.pathname.toLowerCase();
  if (host === "github.com") {
    const segments = path.split("/").filter(Boolean);
    return segments[0] === "sponsors" && segments.length >= 2 ? "github" : undefined;
  }
  if (host === "ko-fi.com") return "kofi";
  if (host === "buymeacoffee.com" || host === "buymeacoff.ee") return "buymeacoffee";
  if (host === "opencollective.com") return "opencollective";
  if (host === "patreon.com") return "patreon";
  if (host === "polar.sh") return "polar";
  if (host === "liberapay.com") return "liberapay";
  if (host === "paypal.me") return "paypal";
  if (
    host === "paypal.com" &&
    (path.startsWith("/paypalme/") ||
      path.startsWith("/donate") ||
      path.startsWith("/cgi-bin/webscr"))
  ) {
    return "paypal";
  }
  return undefined;
}

/**
 * Resolves a funding platform identifier to a recognized platform key, falling back to URL host/path
 * detection when the platform string is absent, generic, or from a custom/older registry.
 */
export function normalizePluginFundingPlatform(
  platform: string | undefined,
  url?: string,
): KnownPluginFundingPlatform | undefined {
  const key =
    platform
      ?.trim()
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "") ?? "";
  const aliased = key ? FUNDING_PLATFORM_ALIASES.get(key) : undefined;
  if (aliased) return aliased;
  if (url) return inferPluginFundingPlatformFromUrl(url);
  return undefined;
}

function canonicalFundingUrlKey(url: string): string {
  const parsed = new URL(url);
  const hostname = parsed.hostname.replace(/^www\./, "").toLowerCase();
  const host = parsed.port ? `${hostname}:${parsed.port}` : hostname;
  const trimmedPath = parsed.pathname.replace(/\/+$/, "");
  const path = CASE_INSENSITIVE_FUNDING_HOSTS.has(hostname)
    ? trimmedPath.toLowerCase()
    : trimmedPath;
  return `${host}${path}${parsed.search}${parsed.hash}`;
}

/**
 * Every valid https:// funding/sponsor link, normalized to known platform keys and deduplicated
 * by canonical URL in first-seen order.
 */
export function pluginFundingLinks(
  plugin: Pick<PluginListing, "funding">,
): ResolvedPluginFundingLink[] {
  const seen = new Set<string>();
  const links: ResolvedPluginFundingLink[] = [];
  for (const entry of plugin.funding ?? []) {
    const safeUrl = pluginSafeHttpsUrl(entry.url);
    if (!safeUrl) continue;
    const dedupKey = canonicalFundingUrlKey(safeUrl);
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    const platform = normalizePluginFundingPlatform(entry.platform, safeUrl);
    const label = entry.label?.trim() || undefined;
    links.push({
      url: safeUrl,
      ...(platform ? { platform } : {}),
      ...(label ? { label } : {}),
    });
  }
  return links;
}

function githubRepoSlug(repositoryUrl: string): string | undefined {
  const location = parseGitRemoteLocation(repositoryUrl);
  if (!location || !isGitHubHost(location.host)) return undefined;
  // A monorepo source points at the plugin's folder; issues and releases belong to the repository.
  return parseGitHubRemoteIdentity(location.path.split("/").slice(0, 2).join("/"))?.repo;
}

/** A new issue URL on GitHub; absent when the source is hosted elsewhere. */
export function pluginReportBugUrl(repositoryUrl: string): string | undefined {
  const repo = githubRepoSlug(repositoryUrl);
  return repo ? `https://github.com/${repo}/issues/new` : undefined;
}

/** GitHub releases URL when the source is on GitHub; absent otherwise. */
export function pluginReleasesUrl(repositoryUrl: string): string | undefined {
  const repo = githubRepoSlug(repositoryUrl);
  return repo ? `https://github.com/${repo}/releases` : undefined;
}

export type PluginRevisionDestinationKind = "release" | "commit" | "npm" | "source";

/** Classifies a revision destination from its artifact fields instead of sniffing URL strings. */
export function pluginRevisionDestinationKind(
  revision: Pick<PluginRevision, "kind" | "tag" | "commit">,
): PluginRevisionDestinationKind {
  if (revision.kind === "npm") return "npm";
  if (revision.tag) return "release";
  if (revision.commit) return "commit";
  return "source";
}

/** Compact artifact badge label for a revision row (e.g. "npm", "git", or "git · d4f691d"). */
export function pluginRevisionBadge(
  revision: Pick<PluginRevision, "kind" | "tag" | "commit">,
): string {
  if (revision.kind === "git" && revision.tag && revision.commit) {
    return `git · ${revision.commit.slice(0, 7)}`;
  }
  return revision.kind;
}

const SLASH_CHAR_CODE = 47;
const BOUNDED_RELATED_PLUGIN_LIMIT = 64;

function hasPluginOwner(id: string, owner: string, ownerLen: number): boolean {
  return (
    (id.length === ownerLen || id.charCodeAt(ownerLen) === SLASH_CHAR_CODE) && id.startsWith(owner)
  );
}

/** Number of plugins in the directory owned by the given namespace. */
export function pluginAuthorCount(plugins: readonly Pick<PluginListing, "id">[], owner: string) {
  if (owner.includes("/")) return 1;
  const ownerLen = owner.length;
  let count = 0;
  for (let i = 0; i < plugins.length; i += 1) {
    if (hasPluginOwner(plugins[i].id, owner, ownerLen)) count += 1;
  }
  return count > 1 ? count : 1;
}

function normalizeRelatedLimit(limit: number, pluginCount: number): number {
  if (Number.isFinite(limit)) return Math.trunc(limit);
  if (limit === Number.POSITIVE_INFINITY) return pluginCount;
  return 0;
}

interface CategoryMatcher {
  single: string | undefined;
  second: string | undefined;
  set: Set<string> | undefined;
  hasCategories: boolean;
}

function createCategoryMatcher(categories: readonly string[]): CategoryMatcher {
  const len = categories.length;
  if (len === 0) {
    return { single: undefined, second: undefined, set: undefined, hasCategories: false };
  }
  if (len === 1) {
    return { single: categories[0], second: undefined, set: undefined, hasCategories: true };
  }
  if (len === 2) {
    const first = categories[0];
    const second = categories[1];
    return {
      single: first,
      second: second !== first ? second : undefined,
      set: undefined,
      hasCategories: true,
    };
  }
  const set = new Set(categories);
  if (set.size === 1) {
    return { single: categories[0], second: undefined, set: undefined, hasCategories: true };
  }
  if (set.size === 2) {
    const iter = set.values();
    return {
      single: iter.next().value,
      second: iter.next().value,
      set: undefined,
      hasCategories: true,
    };
  }
  return { single: undefined, second: undefined, set, hasCategories: true };
}

function countSharedCategories(categories: readonly string[], matcher: CategoryMatcher): number {
  const len = categories.length;
  if (!matcher.hasCategories || len === 0) return 0;
  let shared = 0;
  if (matcher.set !== undefined) {
    const set = matcher.set;
    for (let j = 0; j < len; j += 1) {
      if (set.has(categories[j])) shared += 1;
    }
    return shared;
  }
  const single = matcher.single;
  const second = matcher.second;
  if (second !== undefined) {
    for (let j = 0; j < len; j += 1) {
      const cat = categories[j];
      if (cat === single || cat === second) shared += 1;
    }
    return shared;
  }
  for (let j = 0; j < len; j += 1) {
    if (categories[j] === single) shared += 1;
  }
  return shared;
}

function selectRelatedPluginsSorted<
  T extends { id: string; categories: readonly string[]; installs?: number },
>(
  plugins: readonly T[],
  currentId: string,
  currentOwner: string,
  currentOwnerLen: number,
  matcher: CategoryMatcher,
  maxResults: number,
  installsById?: Record<string, number>,
): T[] {
  const scored: { candidate: T; index: number; relevance: number; installs: number }[] = [];
  for (let i = 0; i < plugins.length; i += 1) {
    const candidate = plugins[i];
    const id = candidate.id;
    if (id === currentId) continue;

    const sharedCategories = countSharedCategories(candidate.categories, matcher);
    const sameOwner = hasPluginOwner(id, currentOwner, currentOwnerLen) ? 2 : 0;
    const installs = installsById?.[id] ?? candidate.installs ?? 0;
    scored.push({
      candidate,
      index: i,
      relevance: sharedCategories * 4 + sameOwner,
      installs,
    });
  }

  scored.sort(
    (left, right) =>
      right.relevance - left.relevance ||
      right.installs - left.installs ||
      left.index - right.index,
  );

  const outLength = Math.min(maxResults, scored.length);
  const result: T[] = [];
  for (let i = 0; i < outLength; i += 1) {
    result.push(scored[i].candidate);
  }
  return result;
}

function insertTopRelated<T>(
  topItems: T[],
  topRelevance: number[],
  topInstalls: number[],
  filled: number,
  maxResults: number,
  candidate: T,
  relevance: number,
  installs: number,
): number {
  let pos = filled < maxResults ? filled : maxResults - 1;
  const nextFilled = filled < maxResults ? filled + 1 : filled;

  while (pos > 0) {
    const prev = pos - 1;
    const prevRelevance = topRelevance[prev];
    if (
      relevance < prevRelevance ||
      (relevance === prevRelevance && installs <= topInstalls[prev])
    ) {
      break;
    }
    topItems[pos] = topItems[prev];
    topRelevance[pos] = prevRelevance;
    topInstalls[pos] = topInstalls[prev];
    pos = prev;
  }

  topItems[pos] = candidate;
  topRelevance[pos] = relevance;
  topInstalls[pos] = installs;
  return nextFilled;
}

function selectRelatedPluginsBounded<
  T extends { id: string; categories: readonly string[]; installs?: number },
>(
  plugins: readonly T[],
  currentId: string,
  currentOwner: string,
  currentOwnerLen: number,
  matcher: CategoryMatcher,
  maxResults: number,
  installsById?: Record<string, number>,
): T[] {
  const topItems: T[] = [];
  const topRelevance: number[] = [];
  const topInstalls: number[] = [];
  let filled = 0;
  let minRelevance = -1;
  let minInstalls = Number.NEGATIVE_INFINITY;
  const hasCategories = matcher.hasCategories;

  for (let i = 0; i < plugins.length; i += 1) {
    const candidate = plugins[i];
    const id = candidate.id;
    if (id === currentId) continue;

    const categories = candidate.categories;
    const isFull = filled === maxResults;
    if (isFull && (hasCategories ? categories.length * 4 : 0) + 2 < minRelevance) continue;

    const baseRelevance = countSharedCategories(categories, matcher) * 4;
    if (isFull && baseRelevance + 2 < minRelevance) continue;

    const relevance = baseRelevance + (hasPluginOwner(id, currentOwner, currentOwnerLen) ? 2 : 0);
    if (isFull && relevance < minRelevance) continue;

    const installs = installsById?.[id] ?? candidate.installs ?? 0;
    if (isFull && relevance === minRelevance && installs <= minInstalls) continue;

    filled = insertTopRelated(
      topItems,
      topRelevance,
      topInstalls,
      filled,
      maxResults,
      candidate,
      relevance,
      installs,
    );

    if (filled === maxResults) {
      minRelevance = topRelevance[maxResults - 1];
      minInstalls = topInstalls[maxResults - 1];
    }
  }

  return topItems;
}

/**
 * Picks up to `limit` related plugins: shared categories rank highest, then same author, then
 * install count. Excludes the current plugin itself.
 */
export function selectRelatedPlugins<
  T extends { id: string; categories: readonly string[]; installs?: number },
>(plugins: readonly T[], current: T, limit = 6, installsById?: Record<string, number>): T[] {
  const maxResults = normalizeRelatedLimit(limit, plugins.length);
  if (maxResults <= 0 || plugins.length === 0) return [];

  const currentId = current.id;
  const slashIndex = currentId.indexOf("/");
  const currentOwner = slashIndex === -1 ? currentId : currentId.slice(0, slashIndex);
  const currentOwnerLen = currentOwner.length;
  const matcher = createCategoryMatcher(current.categories);

  if (maxResults > BOUNDED_RELATED_PLUGIN_LIMIT) {
    return selectRelatedPluginsSorted(
      plugins,
      currentId,
      currentOwner,
      currentOwnerLen,
      matcher,
      maxResults,
      installsById,
    );
  }

  return selectRelatedPluginsBounded(
    plugins,
    currentId,
    currentOwner,
    currentOwnerLen,
    matcher,
    maxResults,
    installsById,
  );
}

/**
 * Returns the plugin's published artifact revisions, newest first. Falls back to the current pin
 * when a registry has not yet emitted full history.
 */
export function pluginRevisions(
  plugin: Pick<PluginListingDetail, "artifact" | "repository" | "updatedAt" | "history">,
): PluginRevision[] {
  if (plugin.history && plugin.history.length > 0) return plugin.history;
  const repoUrl = plugin.repository.url.replace(/\/+$/, "");
  if (plugin.artifact.kind === "npm" && plugin.artifact.package && plugin.artifact.version) {
    return [
      {
        label: plugin.artifact.version,
        kind: "npm",
        version: plugin.artifact.version,
        commit: plugin.repository.commit,
        publishedAt: plugin.updatedAt,
        url: `https://www.npmjs.com/package/${plugin.artifact.package}/v/${plugin.artifact.version}`,
      },
    ];
  }
  const commit = plugin.artifact.commit ?? plugin.repository.commit;
  const repoSlug = githubRepoSlug(repoUrl);
  return [
    {
      label: commit ? commit.slice(0, 7) : (plugin.artifact.version ?? plugin.artifact.kind),
      kind: plugin.artifact.kind,
      commit,
      publishedAt: plugin.updatedAt,
      url:
        commit && repoSlug
          ? `https://github.com/${repoSlug}/commit/${commit}`
          : pluginSafeHttpsUrl(repoUrl),
    },
  ];
}

export function parsePluginRegistryReference(
  source: string,
  defaultUrl = DEFAULT_PLUGIN_REGISTRY_URL,
): PluginRegistryIdentity | null {
  const segments = source.split("/");
  if (segments.length === 2 && PluginRegistryIdSchema.safeParse(source).success)
    return { url: defaultUrl.replace(/\/+$/, ""), id: source };
  const [host, ...rest] = segments;
  if (segments.length !== 3 || !host || !/[.:]/.test(host) || /[@?#\\]/.test(host)) return null;
  const id = rest.join("/");
  if (!PluginRegistryIdSchema.safeParse(id).success) return null;
  const url = new URL(`https://${host}`);
  return { url: url.origin, id };
}
