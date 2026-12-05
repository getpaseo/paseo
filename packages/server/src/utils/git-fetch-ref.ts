import { runGitCommand } from "./run-git-command.js";

interface GitFetchMapping {
  remoteName: string;
  refspecs: string[];
}

interface TrackingRefOwner {
  remoteName: string;
  sourceRef: string;
}

export async function readGitFetchMappings(cwd: string): Promise<GitFetchMapping[]> {
  const [remotes, config] = await Promise.all([
    runGitCommand(["remote"], { cwd }),
    runGitCommand(["config", "--null", "--get-regexp", "^remote\\..*\\.fetch$"], {
      cwd,
      acceptExitCodes: [0, 1],
    }),
  ]);
  const mappings = new Map<string, string[]>();
  for (const name of remotes.stdout.trim().split("\n").filter(Boolean)) mappings.set(name, []);
  for (const entry of config.stdout.split("\0")) {
    const separator = entry.indexOf("\n");
    if (separator === -1) continue;
    const remoteName = entry.slice("remote.".length, separator - ".fetch".length);
    mappings.get(remoteName)?.push(entry.slice(separator + 1));
  }
  return [...mappings].map(([remoteName, refspecs]) => ({ remoteName, refspecs }));
}

function captureFetchRefPattern({ pattern, ref }: { pattern: string; ref: string }): string | null {
  const wildcard = pattern.indexOf("*");
  if (wildcard === -1) return pattern === ref ? "" : null;
  if (pattern.indexOf("*", wildcard + 1) !== -1) return null;
  const prefix = pattern.slice(0, wildcard);
  const suffix = pattern.slice(wildcard + 1);
  if (
    !ref.startsWith(prefix) ||
    !ref.endsWith(suffix) ||
    ref.length < prefix.length + suffix.length
  )
    return null;
  return ref.slice(prefix.length, ref.length - suffix.length);
}

function canonicalFetchSourceRef(source: string): string {
  // Git accepts namespace-qualified sources with the leading refs/ omitted.
  return /^(heads|tags|remotes)\//.test(source) ? `refs/${source}` : source;
}

interface ResolveTrackingRefOwnershipInput {
  trackingRef: string;
  mappings: GitFetchMapping[];
}

// Fetch destinations define ownership; their namespace need not contain the remote's name.
export function resolveTrackingRefOwnership({
  trackingRef,
  mappings,
}: ResolveTrackingRefOwnershipInput): TrackingRefOwner | null {
  const owners = new Map<string, TrackingRefOwner>();
  let destinationMatched = false;
  for (const { remoteName, refspecs } of mappings) {
    for (const refspec of refspecs) {
      const normalized = refspec.trim().replace(/^\+/, "");
      if (normalized.startsWith("^")) continue;
      const separator = normalized.indexOf(":");
      if (separator === -1) continue;
      const source = normalized.slice(0, separator);
      const destination = normalized.slice(separator + 1);
      const captured = captureFetchRefPattern({ pattern: destination, ref: trackingRef });
      if (captured === null) continue;
      destinationMatched = true;
      const sourceRef = canonicalFetchSourceRef(source.replace("*", captured));
      const excluded = refspecs.some((entry) => {
        const negative = entry.trim();
        return (
          negative.startsWith("^") &&
          captureFetchRefPattern({
            pattern: canonicalFetchSourceRef(negative.slice(1)),
            ref: sourceRef,
          }) !== null
        );
      });
      if (excluded) continue;
      owners.set(`${remoteName}\0${sourceRef}`, { remoteName, sourceRef });
    }
  }
  // Never refresh an ambiguous destination from an arbitrary remote.
  if (destinationMatched) return owners.size === 1 ? [...owners.values()][0] : null;
  // Ad-hoc refs outside a clone's mapping retain their conventional source.
  const remote = [...mappings]
    .sort((a, b) => b.remoteName.length - a.remoteName.length)
    .find(({ remoteName }) => trackingRef.startsWith(`refs/remotes/${remoteName}/`));
  return remote
    ? {
        remoteName: remote.remoteName,
        sourceRef: `refs/heads/${trackingRef.slice(`refs/remotes/${remote.remoteName}/`.length)}`,
      }
    : null;
}
