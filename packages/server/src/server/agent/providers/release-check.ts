import { realpath } from "node:fs/promises";
import type { ProviderUpdateCheck } from "@getpaseo/plugin/server/provider";

/**
 * Returns the newest version a provider's release channel offers for the installed executable.
 * Built-in providers inject this so tests can answer without the network.
 */
export type LatestReleaseLookup = (input: {
  /** The executable the provider launches, symlinks resolved. */
  executablePath: string;
  signal: AbortSignal;
}) => Promise<string>;

interface ReleaseVersion {
  /** The version as written, such as `0.200.0-alpha.1`. */
  text: string;
  numbers: [number, number, number];
  /** True for a prerelease such as `-alpha.1`, which comes before the release itself. */
  prerelease: boolean;
}

function parseReleaseVersion(value: string): ReleaseVersion | null {
  const match = value.match(/\b(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?/);
  if (!match) return null;
  return {
    text: match[0],
    numbers: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] !== undefined,
  };
}

/** Newer, older or the same release; `null` between two prereleases of one release. */
function compareReleases(latest: ReleaseVersion, installed: ReleaseVersion): number | null {
  for (let index = 0; index < 3; index += 1) {
    const difference = latest.numbers[index] - installed.numbers[index];
    if (difference !== 0) return difference;
  }
  if (latest.prerelease && installed.prerelease) return latest.text === installed.text ? 0 : null;
  if (installed.prerelease) return 1;
  if (latest.prerelease) return -1;
  return 0;
}

/**
 * Compares `major.minor.patch` releases, the scheme Claude Code, Codex and Pi publish. A
 * prerelease comes before the release with the same numbers.
 */
export function compareWithLatestRelease(input: {
  installed: string | null | undefined;
  latest: string;
}): ProviderUpdateCheck {
  const installed = input.installed ? parseReleaseVersion(input.installed) : null;
  const latest = parseReleaseVersion(input.latest);
  if (!installed) return { status: "unknown", message: "The installed version is not readable" };
  if (!latest) return { status: "unknown", message: `Unrecognized release ${input.latest}` };
  const order = compareReleases(latest, installed);
  if (order === null)
    return { status: "unknown", message: `Cannot compare ${installed.text} with ${latest.text}` };
  return order > 0
    ? { status: "available", versions: [input.latest.trim()] }
    : { status: "current" };
}

/** Resolves symlinks so Homebrew and npm installs show their real location. */
export async function resolveExecutablePath(executablePath: string): Promise<string> {
  try {
    return await realpath(executablePath);
  } catch {
    return executablePath;
  }
}

/** The cask name when the executable lives in a Homebrew Caskroom, such as `codex`. */
export function homebrewCaskOf(executablePath: string): string | null {
  return executablePath.match(/\/Caskroom\/([^/]+)\//)?.[1] ?? null;
}

function fetchRelease(url: string, signal: AbortSignal): Promise<Response> {
  return fetch(url, { signal, headers: { "User-Agent": "paseo" } });
}

function checkedRelease(url: string, response: Response): Response {
  if (!response.ok) throw new Error(`${url} returned ${response.status}`);
  return response;
}

export async function fetchReleaseText(url: string, signal: AbortSignal): Promise<string> {
  const response = await fetchRelease(url, signal);
  return (await checkedRelease(url, response).text()).trim();
}

function isThrottled(response: Response): boolean {
  return (
    response.status === 429 ||
    (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0")
  );
}

// Read the release tag without following the redirect or downloading the release page.
async function githubRedirectTag(page: string, signal: AbortSignal): Promise<string> {
  const response = await fetch(page, {
    method: "HEAD",
    redirect: "manual",
    signal,
    headers: { "User-Agent": "paseo" },
  });
  const location = response.headers.get("location");
  if (response.status !== 302 || !location) {
    throw new Error(`${page} did not redirect to a release tag`);
  }
  const target = new URL(location, page);
  const prefix = new URL("tag/", page);
  if (target.origin !== prefix.origin || !target.pathname.startsWith(prefix.pathname)) {
    throw new Error(`${page} did not redirect to a release tag`);
  }
  const tag = decodeURIComponent(target.pathname.slice(prefix.pathname.length));
  if (!tag || tag.includes("/")) throw new Error(`${page} returned an invalid release tag`);
  return tag;
}

type ReleaseFieldInput = {
  url: string;
  signal: AbortSignal;
} & (
  | { field: string; githubReleasePage?: never }
  | { field: "tag_name"; githubReleasePage: string }
);

/** Reads a string field from a JSON release document. */
export async function fetchReleaseField(input: ReleaseFieldInput): Promise<string> {
  const response = await fetchRelease(input.url, input.signal);
  if (input.githubReleasePage && isThrottled(response)) {
    await response.body?.cancel();
    return githubRedirectTag(input.githubReleasePage, input.signal);
  }
  const body: unknown = await checkedRelease(input.url, response).json();
  const value =
    body && typeof body === "object" ? (body as Record<string, unknown>)[input.field] : undefined;
  if (typeof value !== "string") throw new Error(`${input.url} has no ${input.field}`);
  return value;
}

/** The latest Homebrew cask version, which can lag the upstream release. */
export function fetchHomebrewCaskVersion(cask: string, signal: AbortSignal): Promise<string> {
  return fetchReleaseField({
    url: `https://formulae.brew.sh/api/cask/${encodeURIComponent(cask)}.json`,
    field: "version",
    signal,
  });
}
