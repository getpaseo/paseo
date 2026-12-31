import type { WebsiteCacheContext } from "./github-cache";

export const CONTRIBUTORS_URL = "https://github.com/getpaseo/paseo/graphs/contributors";
export const CONTRIBUTORS_CACHE_KEY = "github-contributors:v1";

/** Enough to fill the widest avatar wall, which shows 62 faces and a "+N" tile. */
export const SHOWN_CONTRIBUTOR_LIMIT = 64;
const AVATAR_SIZE = 96;

export interface Contributor {
  login: string;
  avatarUrl: string;
  htmlUrl: string;
}

export interface Contributors {
  /** Every human contributor, maintainer excluded. */
  total: number;
  /** The first `SHOWN_CONTRIBUTOR_LIMIT` of them, most contributions first. */
  shown: Contributor[];
}

export interface CachedContributors {
  fetchedAt: number;
  value: Contributors;
}

export function sizedAvatarUrl(avatarUrl: string): string {
  const url = new URL(avatarUrl);
  url.searchParams.set("s", String(AVATAR_SIZE));
  return url.toString();
}

function isContributor(value: unknown): value is Contributor {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.login === "string" &&
    typeof record.avatarUrl === "string" &&
    typeof record.htmlUrl === "string"
  );
}

export function isContributors(value: unknown): value is Contributors {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.total === "number" &&
    Array.isArray(record.shown) &&
    record.shown.every(isContributor)
  );
}

function isCachedContributors(value: unknown): value is CachedContributors {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.fetchedAt === "number" && isContributors(record.value);
}

/**
 * Serves the pre-computed contributor snapshot from KV without calling GitHub on page views.
 * The scheduled sync workflow refreshes `CONTRIBUTORS_CACHE_KEY` from GitHub GraphQL commit
 * history so co-authored commits are counted accurately.
 */
export async function loadContributors(context: WebsiteCacheContext): Promise<Contributors | null> {
  if (!context.cache) return null;
  const cached = await context.cache.get(CONTRIBUTORS_CACHE_KEY, { cacheTtl: 60, type: "json" });
  return isCachedContributors(cached) ? cached.value : null;
}
