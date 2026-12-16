/**
 * Marks a build of the djbclark fork so About can tell it from the upstream release of the same
 * version. Only the fork's build branch carries this file. The number counts fork desktop builds:
 * 1 was the first 0.17.1 install, so the next build is 2. Raise it in the commit that starts each
 * new build. The package version stays as upstream's, because the app and daemon compare it.
 */
export const FORK_BUILD = { name: "djbclark", build: 14 } as const;

export function formatForkBuild(fork: { name: string; build: number } = FORK_BUILD): string {
  return `${fork.name} fork ${fork.build}`;
}

/** The About / UI version line: upstream's version, then the fork marker. */
export function formatVersionWithForkBuild(versionText: string): string {
  const marker = formatForkBuild();
  const trimmed = versionText.trim();
  if (!trimmed || trimmed === "\u2014") return marker;
  if (trimmed.includes(marker)) return trimmed;
  return `${trimmed} · ${marker}`;
}

/** Appends a remote daemon's advertised `forkBuild` marker when present. */
export function formatVersionWithOptionalForkBuild(
  versionText: string,
  forkBuild: string | null | undefined,
): string {
  const marker = forkBuild?.trim();
  if (!marker) return versionText;
  const trimmed = versionText.trim();
  if (!trimmed || trimmed === "\u2014") return marker;
  if (trimmed.includes(marker)) return trimmed;
  return `${trimmed} · ${marker}`;
}
