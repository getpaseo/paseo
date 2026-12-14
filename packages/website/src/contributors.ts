import { getBlockingColdCache, type WebsiteCacheContext } from "./github-cache";

export const CONTRIBUTORS_URL = "https://github.com/getpaseo/paseo/graphs/contributors";

/** The maintainer is thanked elsewhere; the wall is for everyone else. */
const MAINTAINER_LOGIN = "boudra";
/** Enough to fill the widest avatar wall, which shows 62 faces and a "+N" tile. */
export const SHOWN_CONTRIBUTOR_LIMIT = 64;
const AVATAR_SIZE = 96;
const PAGE_SIZE = 100;
/** GitHub lists at most 500 contributors by login; past that the list is empty. */
const MAX_PAGES = 5;
const FETCH_TIMEOUT_MS = 5000;

const GITHUB_CONTRIBUTORS_URL = "https://api.github.com/repos/getpaseo/paseo/contributors";
const CONTRIBUTORS_CACHE_KEY = "github-contributors:v1";

export interface GitHubContributor {
  login: string;
  type: string;
  avatar_url: string;
  html_url: string;
}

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

function isHuman(contributor: GitHubContributor): boolean {
  return contributor.type === "User" && contributor.login !== MAINTAINER_LOGIN;
}

function sizedAvatarUrl(avatarUrl: string): string {
  const url = new URL(avatarUrl);
  url.searchParams.set("s", String(AVATAR_SIZE));
  return url.toString();
}

/** Human contributors from GitHub's list, which comes sorted by contributions. */
export function summarizeContributors(list: ReadonlyArray<GitHubContributor>): Contributors {
  const humans = list.filter(isHuman);
  return {
    total: humans.length,
    shown: humans.slice(0, SHOWN_CONTRIBUTOR_LIMIT).map((contributor) => ({
      login: contributor.login,
      avatarUrl: sizedAvatarUrl(contributor.avatar_url),
      htmlUrl: contributor.html_url,
    })),
  };
}

async function fetchContributorPage(page: number): Promise<GitHubContributor[]> {
  const res = await fetch(`${GITHUB_CONTRIBUTORS_URL}?per_page=${PAGE_SIZE}&page=${page}`, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "paseo-website",
    },
    // Pages render after this on a cold cache; a slow GitHub must not hold them.
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    cf: {
      cacheEverything: true,
      cacheTtl: 3600,
      cacheKey: `github-repo-contributors:${page}`,
    },
  } as RequestInit);
  if (!res.ok) throw new Error(`github contributors ${res.status}`);
  return (await res.json()) as GitHubContributor[];
}

async function fetchContributors(): Promise<Contributors> {
  const list: GitHubContributor[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const entries = await fetchContributorPage(page);
    list.push(...entries);
    if (entries.length < PAGE_SIZE) break;
  }
  return summarizeContributors(list);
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

export function loadContributors(context: WebsiteCacheContext): Promise<Contributors> {
  return getBlockingColdCache({
    context,
    key: CONTRIBUTORS_CACHE_KEY,
    isValue: isContributors,
    fetchFresh: fetchContributors,
  });
}
