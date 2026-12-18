/**
 * Azure DevOps remote parsing. Kept apart from `git-remote.ts` so the generic
 * remote parser stays forge-neutral: only the adapter, the forge registry, and
 * the client's Azure logic module import this module.
 */
import { normalizeHost } from "./git-remote.js";

/** Where a repository lives on Azure DevOps, which nests repos under a project. */
export interface AzureDevOpsRemoteIdentity {
  /** Organization (or collection for a legacy `visualstudio.com` host). */
  organization: string;
  /** Project the repository belongs to. */
  project: string;
  /** Repository slug, the last segment of the repository's web/API path. */
  repository: string;
  /** API host, e.g. `dev.azure.com` or `{org}.visualstudio.com`. */
  host: string;
  /** REST API root for this organization, without a trailing slash. */
  apiBaseUrl: string;
  /** Repository web path, e.g. `acme/My Project/_git/repo`. */
  webPath: string;
  /**
   * Browsable repository root, e.g.
   * `https://dev.azure.com/acme/My%20Project/_git/repo`. Azure nests a
   * repository under its project, so a URL builder cannot derive this from the
   * clone URL's raw path the way the flat GitHub/GitLab/Gitea grammars can.
   */
  webUrl: string;
}

const AZURE_DEVOPS_WEB_HOST = "dev.azure.com";
const AZURE_DEVOPS_SSH_HOST = "ssh.dev.azure.com";
const AZURE_DEVOPS_VISUAL_STUDIO_SUFFIX = ".visualstudio.com";
const AZURE_DEVOPS_GIT_INFIX = "_git";
const AZURE_DEVOPS_DEFAULT_COLLECTION = "DefaultCollection";
const GIT_SUFFIX = ".git";

/**
 * Parse any of the three clone URL shapes Azure DevOps hands out:
 *
 * - `https://dev.azure.com/{org}/{project}/_git/{repo}` (optionally with the org
 *   repeated as a URL user: `https://{org}@dev.azure.com/...`)
 * - `https://{org}.visualstudio.com/{project}/_git/{repo}`, with or without the
 *   legacy `DefaultCollection` prefix
 * - `git@ssh.dev.azure.com:v3/{org}/{project}/{repo}` and its
 *   `ssh://git@ssh.dev.azure.com:22/v3/...` form
 *
 * Project and repository names may contain spaces, which arrive URL-encoded.
 * Parsing runs on the raw URL rather than a parsed remote's path because a
 * project name may itself contain a slash and that is only distinguishable in
 * the original `/_git/` / `/v3/` framing.
 */
export function parseAzureDevOpsRemoteUrl(remoteUrl: string): AzureDevOpsRemoteIdentity | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;

  const scpLike = trimmed.includes("://") ? null : trimmed.match(/^[^@]+@([^:]+):(.+)$/u);
  if (scpLike) {
    const host = normalizeHost(scpLike[1] ?? "");
    return host === AZURE_DEVOPS_SSH_HOST ? parseAzureDevOpsSshPath(scpLike[2] ?? "") : null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const host = normalizeHost(parsed.hostname);
  const path = parsed.pathname;
  if (host === AZURE_DEVOPS_SSH_HOST) {
    return parseAzureDevOpsSshPath(path);
  }
  if (host === AZURE_DEVOPS_WEB_HOST) {
    // `https://{org}@dev.azure.com/{org}/{project}/_git/{repo}` repeats the org
    // as the clone URL's user; the path segment is authoritative either way.
    return parseAzureDevOpsHttpPath(path, host);
  }
  return parseVisualStudioOrganization(host) ? parseAzureDevOpsHttpPath(path, host) : null;
}

/** `{org}.visualstudio.com` → `{org}`; any other host → null. */
export function isAzureDevOpsHost(host: string): boolean {
  const normalized = normalizeHost(host);
  return (
    normalized === AZURE_DEVOPS_WEB_HOST ||
    normalized === AZURE_DEVOPS_SSH_HOST ||
    parseVisualStudioOrganization(normalized) !== null
  );
}

function parseVisualStudioOrganization(host: string): string | null {
  if (!host.endsWith(AZURE_DEVOPS_VISUAL_STUDIO_SUFFIX)) return null;
  const organization = host.slice(0, -AZURE_DEVOPS_VISUAL_STUDIO_SUFFIX.length);
  return organization && !organization.includes(".") ? organization : null;
}

/** Split a raw URL path into decoded, non-empty segments. */
function decodeAzureDevOpsSegments(path: string): string[] | null {
  try {
    return path
      .split("/")
      .filter(Boolean)
      .map((segment) => decodeURIComponent(segment));
  } catch {
    return null;
  }
}

function trimGitSuffix(name: string): string {
  return name.endsWith(GIT_SUFFIX) ? name.slice(0, -GIT_SUFFIX.length) : name;
}

function buildAzureDevOpsIdentity(input: {
  organization: string;
  project: string;
  repository: string;
  host: string;
}): AzureDevOpsRemoteIdentity | null {
  const organization = input.organization.trim();
  const project = input.project.trim();
  const repository = trimGitSuffix(input.repository.trim());
  if (!organization || !project || !repository) return null;
  const webHost = input.host === AZURE_DEVOPS_SSH_HOST ? AZURE_DEVOPS_WEB_HOST : input.host;
  // On `dev.azure.com` the organization is the first path segment; on a legacy
  // `{org}.visualstudio.com` host it is the subdomain and the path starts at the
  // project.
  const organizationSegment =
    webHost === AZURE_DEVOPS_WEB_HOST ? `${encodeURIComponent(organization)}/` : "";
  const repositorySegment = `${encodeURIComponent(project)}/${AZURE_DEVOPS_GIT_INFIX}/${encodeURIComponent(repository)}`;
  return {
    organization,
    project,
    repository,
    host: input.host,
    apiBaseUrl:
      webHost === AZURE_DEVOPS_WEB_HOST
        ? `https://${AZURE_DEVOPS_WEB_HOST}/${encodeURIComponent(organization)}`
        : `https://${webHost}`,
    webPath: `${organizationSegment}${repositorySegment}`,
    webUrl: `https://${webHost}/${organizationSegment}${repositorySegment}`,
  };
}

/**
 * `/{org}/{project}/_git/{repo}` (or `/{collection}/{project}/_git/{repo}` on a
 * legacy `visualstudio.com` host, where the collection segment is optional and an
 * explicit `DefaultCollection` is dropped). A project name may itself contain a
 * slash, so the `_git` infix is located from the right.
 */
function parseAzureDevOpsHttpPath(rawPath: string, host: string): AzureDevOpsRemoteIdentity | null {
  const segments = decodeAzureDevOpsSegments(rawPath);
  if (!segments) return null;
  const infixIndex = segments.lastIndexOf(AZURE_DEVOPS_GIT_INFIX);
  if (infixIndex < 1) return null;
  const repository = segments[infixIndex + 1];
  const projectSegments = segments.slice(0, infixIndex);
  let organization: string | undefined;
  if (host === AZURE_DEVOPS_WEB_HOST) {
    // `/{org}/{project}/_git/{repo}`: the leading segment is the organization.
    organization = projectSegments.shift();
  } else {
    organization = parseVisualStudioOrganization(host) ?? undefined;
    if (projectSegments[0] === AZURE_DEVOPS_DEFAULT_COLLECTION) {
      projectSegments.shift();
    }
  }
  if (!organization || !repository || projectSegments.length === 0) return null;
  return buildAzureDevOpsIdentity({
    organization,
    project: projectSegments.join("/"),
    repository,
    host,
  });
}

/** `/v3/{org}/{project}/{repo}` (or `{org}/{project}/{repo}`) on the SSH host. */
function parseAzureDevOpsSshPath(rawPath: string): AzureDevOpsRemoteIdentity | null {
  const segments = decodeAzureDevOpsSegments(rawPath);
  if (!segments) return null;
  if (segments[0] === "v3") segments.shift();
  if (segments.length !== 3) return null;
  const [organization, project, repository] = segments;
  if (!organization || !project || !repository) return null;
  return buildAzureDevOpsIdentity({
    organization,
    project,
    repository,
    host: AZURE_DEVOPS_WEB_HOST,
  });
}
