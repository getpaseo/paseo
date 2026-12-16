import { FORGE_DEFINITIONS } from "@getpaseo/protocol/forge-manifest";
import { normalizeHost, parseGitRemoteLocation } from "@getpaseo/protocol/git-remote";
import type { ForgeReferencePath } from "@/git/client-forge-module";
import { forgeIdentityKey } from "@/git/forge-item-identity";
import { CLIENT_FORGE_LOGIC_MODULES } from "@/git/forges";

export interface ForgeRef {
  kind: ForgeReferencePath["kind"];
  number: number;
  /** `owner/repo` of a reference to another repository on the forge; absent for the workspace's own. */
  projectPath?: string;
}

const WEB_URL_PATTERN = /https?:\/\/[^\s<>"'`)\]]+/giu;
const TRAILING_SENTENCE_PUNCTUATION = /[.,;:!]+$/u;

interface RemoteReferenceTarget {
  webHosts: ReadonlySet<string>;
  repoPath: string;
  /** Known cloud forge ids, or null when a self-hosted domain is unresolved. */
  forgeIds: ReadonlySet<string> | null;
}

export interface ExtractForgeRefsOptions {
  /**
   * Also find references to other repositories on the same host, tagged with their `projectPath`.
   * GitHub only: its `/<owner>/<repo>/` route is unambiguous, and the daemon can look an item up in
   * a repository other than the workspace's. Off for every other forge.
   */
  otherRepositories?: boolean;
}

/**
 * Finds issue and change-request URLs belonging to the current repository (and, with
 * `otherRepositories` on GitHub, to other repositories on its host).
 * Route syntax comes entirely from the app forge registry: adding a forge's
 * `urlGrammar.referencePaths` makes composer auto-attachment work without a
 * central forge switch.
 */
export function extractForgeRefs(
  text: string | null | undefined,
  remoteUrl: string | null | undefined,
  options: ExtractForgeRefsOptions = {},
): ForgeRef[] {
  const target = resolveRemoteReferenceTarget(remoteUrl);
  const body = text?.trim();
  if (!target || !body) {
    return [];
  }

  const otherRepositories = options.otherRepositories === true && isGithubOnly(target.forgeIds);

  const refs: ForgeRef[] = [];
  const seen = new Set<string>();
  for (const match of body.matchAll(WEB_URL_PATTERN)) {
    const candidate = parsePastedWebUrl(match[0]);
    if (!candidate || !target.webHosts.has(normalizeHost(candidate.hostname))) {
      continue;
    }
    const pathname = decodePathname(candidate.pathname);
    if (!pathname) {
      continue;
    }
    const repoPath = otherRepositories
      ? (githubRepoPath(pathname) ?? target.repoPath)
      : target.repoPath;
    for (const referencePath of registeredReferencePaths(target.forgeIds)) {
      const parsed = parseReferencePath(pathname, repoPath, referencePath);
      const ref =
        parsed && repoPath.toLowerCase() !== target.repoPath.toLowerCase()
          ? { ...parsed, projectPath: repoPath }
          : parsed;
      if (!ref) {
        continue;
      }
      const key = forgeIdentityKey(ref, target.repoPath);
      if (!seen.has(key)) {
        seen.add(key);
        refs.push(ref);
      }
      break;
    }
  }
  return refs;
}

export function parseForgeRef(
  text: string | null | undefined,
  remoteUrl: string | null | undefined,
): ForgeRef | null {
  return extractForgeRefs(text, remoteUrl)[0] ?? null;
}

function resolveRemoteReferenceTarget(
  remoteUrl: string | null | undefined,
): RemoteReferenceTarget | null {
  if (!remoteUrl) {
    return null;
  }
  const remote = parseGitRemoteLocation(remoteUrl);
  if (!remote) {
    return null;
  }

  const webHosts = new Set([remote.host]);
  const forgeIds = new Set<string>();
  for (const definition of FORGE_DEFINITIONS) {
    const cloudHosts = definition.cloudHosts?.map(normalizeHost) ?? [];
    if (cloudHosts.includes(remote.host)) {
      forgeIds.add(definition.id);
      for (const host of cloudHosts) {
        webHosts.add(host);
      }
    }
  }
  return {
    webHosts,
    repoPath: remote.path,
    forgeIds: forgeIds.size > 0 ? forgeIds : null,
  };
}

function parsePastedWebUrl(raw: string): URL | null {
  try {
    const parsed = new URL(raw.replace(TRAILING_SENTENCE_PUNCTUATION, ""));
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null;
  } catch {
    return null;
  }
}

function decodePathname(pathname: string): string | null {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return null;
  }
}

/**
 * Whether pasted links in this workspace are read and looked up the GitHub way: by exact number,
 * and in other repositories on the host. github.com only: the app knows a host is GitHub from the
 * cloud host list, so a GitHub Enterprise host keeps the search, as do GitLab and Gitea.
 */
export function looksUpLinksByNumber(remoteUrl: string | null | undefined): boolean {
  const target = resolveRemoteReferenceTarget(remoteUrl);
  return target !== null && isGithubOnly(target.forgeIds);
}

function isGithubOnly(forgeIds: ReadonlySet<string> | null): boolean {
  return forgeIds !== null && forgeIds.size === 1 && forgeIds.has("github");
}

/** `owner/repo` from a GitHub web path such as `/owner/repo/pull/1`, or null for anything else. */
function githubRepoPath(pathname: string): string | null {
  return pathname.match(/^\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(?:pull|issues)\//u)?.[1] ?? null;
}

function registeredReferencePaths(
  forgeIds: ReadonlySet<string> | null,
): readonly ForgeReferencePath[] {
  return CLIENT_FORGE_LOGIC_MODULES.flatMap((module) =>
    !forgeIds || forgeIds.has(module.id) ? (module.urlGrammar?.referencePaths ?? []) : [],
  );
}

function parseReferencePath(
  pathname: string,
  repoPath: string,
  referencePath: ForgeReferencePath,
): ForgeRef | null {
  const prefix = `/${repoPath}${referencePath.infix}`;
  if (!pathname.toLowerCase().startsWith(prefix.toLowerCase())) {
    return null;
  }
  const suffix = pathname.slice(prefix.length);
  const numberText = suffix.match(/^(\d+)(?:\/|$)/u)?.[1];
  if (!numberText) {
    return null;
  }
  const number = Number.parseInt(numberText, 10);
  return Number.isSafeInteger(number) && number > 0 ? { kind: referencePath.kind, number } : null;
}

/** The workspace's `owner/repo` (or nested project path) from its remote, or null without one. */
export function workspaceProjectPath(remoteUrl: string | null | undefined): string | null {
  return (remoteUrl && parseGitRemoteLocation(remoteUrl)?.path) || null;
}
