import { execCommand } from "./spawn.js";

export interface GitVersion {
  major: number;
  minor: number;
  patch: number;
}

export function parseGitVersion(versionOutput: string): GitVersion | null {
  const match = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(versionOutput);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3] ?? 0) };
}

export function isGitVersionAtLeast(
  version: GitVersion | null,
  min: readonly [number, number],
): boolean {
  if (!version) return false;
  return version.major > min[0] || (version.major === min[0] && version.minor >= min[1]);
}

let cachedGitVersion: Promise<GitVersion | null> | null = null;

/** Reads `git --version` once per process. */
export function readGitVersion(): Promise<GitVersion | null> {
  // Started like every daemon git command, directly and without a PATH lookup in Node.
  cachedGitVersion ??= execCommand("git", ["--version"], { shell: false }).then(
    ({ stdout }) => parseGitVersion(stdout),
    () => null,
  );
  return cachedGitVersion;
}
