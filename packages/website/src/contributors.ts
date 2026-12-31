import { readCachedValue, type WebsiteCacheContext } from "./github-cache.ts";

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

/**
 * Serves the pre-computed contributor snapshot from KV without calling GitHub on page views.
 * The scheduled sync workflow refreshes `CONTRIBUTORS_CACHE_KEY` from GitHub GraphQL commit
 * history so co-authored commits are counted accurately.
 */
export async function loadContributors(context: WebsiteCacheContext): Promise<Contributors | null> {
  const cached = await readCachedValue(context.cache, CONTRIBUTORS_CACHE_KEY, isContributors);
  return cached?.value ?? null;
}
