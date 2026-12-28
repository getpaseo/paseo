import { isNightlyVersion } from "@getpaseo/protocol/release-track";

const GITHUB_RELEASES_BASE = "https://github.com/getpaseo/paseo/releases";

export const NIGHTLY_ISSUE_URL =
  "https://github.com/getpaseo/paseo/issues/new?template=bug-report.yml";
export const NATIVE_DESKTOP_ISSUE_URL = `${NIGHTLY_ISSUE_URL}&title=${encodeURIComponent("bug: [GPUI] ")}`;

export function nightlyChangesUrl(version: string): string {
  return `${GITHUB_RELEASES_BASE}/tag/v${version}`;
}

export interface NightlyGitHubRelease {
  tag_name: string;
  assets: { name: string }[];
  prerelease: boolean;
  draft: boolean;
}

/**
 * The newest Nightly on each platform. Desktop platforms publish atomically per
 * Nightly release; optional platforms (Android, iOS, npm) can lag by a build
 * or be null before their first publication.
 */
export interface NightlyRelease {
  /** The newest Nightly available on any platform. */
  newest: string;
  macos: string | null;
  windows: string | null;
  linux: string | null;
  npm: string | null;
  android: string | null;
  ios: string | null;
  /** Experimental native desktop builds (GPUI), which can fail while the Electron ones publish. */
  gpuiMacos: string | null;
  gpuiLinux: string | null;
  /** Resolved Windows x64 installer filename (supports split or combined NSIS `.exe`). */
  windowsX64Asset?: string | null;
  /** Resolved Windows ARM64 installer filename (supports split or combined NSIS `.exe`). */
  windowsArm64Asset?: string | null;
}

const PLATFORMS = ["macos", "windows", "linux", "npm", "android", "ios"] as const;
const GPUI_PLATFORMS = ["gpuiMacos", "gpuiLinux"] as const;

// Must match gpuiNightlyAssetNames in scripts/nightly-release.mjs.
const gpuiMacosAsset = (version: string) =>
  `Paseo-GPUI-NATIVE-EXPERIMENTAL-macOS-arm64-${version}.dmg`;
const gpuiLinuxAsset = (version: string) =>
  `Paseo-GPUI-NATIVE-EXPERIMENTAL-Linux-x64-${version}.tar.gz`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isVersion(value: unknown): value is string {
  return typeof value === "string" && isNightlyVersion(value);
}

function stripLeadingV(tag: string): string {
  return tag.replace(/^v/, "");
}

/** Reads nightly.json, whose entries are newest first. Null when nothing has published. */
export function parseNightlyRecord(record: unknown): NightlyRelease | null {
  if (!isRecord(record) || !Array.isArray(record.nightlies)) return null;
  const nightlies = record.nightlies.filter(
    (entry): entry is { version: string; platforms: Record<string, unknown> } =>
      isRecord(entry) && isVersion(entry.version) && isRecord(entry.platforms),
  );
  const newest = nightlies.find((entry) =>
    PLATFORMS.some((platform) => entry.platforms[platform] !== undefined),
  );
  if (!newest) return null;
  const headOf = (platform: string) =>
    nightlies.find((entry) => entry.platforms[platform] !== undefined)?.version ?? null;
  return {
    newest: newest.version,
    macos: headOf("macos"),
    windows: headOf("windows"),
    linux: headOf("linux"),
    npm: headOf("npm"),
    android: headOf("android"),
    ios: headOf("ios"),
    gpuiMacos: headOf("gpui-macos"),
    gpuiLinux: headOf("gpui-linux"),
  };
}

function isOptionalWindowsAsset(value: unknown, version: string | null): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== "string" || version === null) return false;
  const escaped = version.replaceAll(".", "\\.");
  return new RegExp(`^Paseo-Setup-${escaped}(?:-(?:x64|arm64))?\\.exe$`).test(value);
}

function hasValidNightlyVersions(record: Record<string, unknown>): boolean {
  if (!isVersion(record.newest)) return false;
  return [...PLATFORMS, ...GPUI_PLATFORMS].every(
    (platform) => record[platform] === null || isVersion(record[platform]),
  );
}

function hasValidWindowsAssets(
  record: Record<string, unknown>,
  windowsVersion: string | null,
): boolean {
  const validX64 = isOptionalWindowsAsset(record.windowsX64Asset, windowsVersion);
  const validArm64 = isOptionalWindowsAsset(record.windowsArm64Asset, windowsVersion);
  return validX64 && validArm64;
}

export function isNightlyRelease(value: unknown): value is NightlyRelease {
  if (!isRecord(value)) return false;
  const windowsVersion = isVersion(value.windows) ? value.windows : null;
  return hasValidNightlyVersions(value) && hasValidWindowsAssets(value, windowsVersion);
}

function hasAllAssets(release: NightlyGitHubRelease, names: string[]): boolean {
  const present = new Set(release.assets.map((asset) => asset.name));
  return names.every((name) => present.has(name));
}

function pickNightlyWindowsAssets(release: NightlyGitHubRelease, version: string) {
  const present = new Set(release.assets.map((asset) => asset.name));
  const x64 = `Paseo-Setup-${version}-x64.exe`;
  const arm64 = `Paseo-Setup-${version}-arm64.exe`;
  const combined = `Paseo-Setup-${version}.exe`;
  if (present.has(x64) && present.has(arm64)) {
    return { x64, arm64 };
  }
  if (present.has(combined)) {
    return {
      x64: present.has(x64) ? x64 : combined,
      arm64: present.has(arm64) ? arm64 : combined,
    };
  }
  return null;
}

function isPublishedNightly(release: NightlyGitHubRelease): boolean {
  const isLivePrerelease = release.prerelease && !release.draft;
  return isLivePrerelease && isNightlyVersion(release.tag_name);
}

function publishedNightlies(releases: NightlyGitHubRelease[]) {
  return releases
    .filter(isPublishedNightly)
    .map((release) => ({ release, version: stripLeadingV(release.tag_name) }));
}

function findNightlyWindowsRelease(
  candidates: { release: NightlyGitHubRelease; version: string }[],
) {
  for (const { release, version } of candidates) {
    const assets = pickNightlyWindowsAssets(release, version);
    if (assets) {
      return { version, assets };
    }
  }
  return null;
}

/**
 * Resolves Nightly desktop and Android availability directly from published
 * per-Nightly GitHub prereleases (`v<version>`), enriched with `npm` and `ios`
 * availability from `nightly.json` when available.
 */
export function selectNightlyRelease(
  releases: NightlyGitHubRelease[],
  record: NightlyRelease | null = null,
): NightlyRelease | null {
  const candidates = publishedNightlies(releases);
  if (candidates.length === 0) return null;

  const findFor = (requiredAssets: (version: string) => string[]) =>
    candidates.find(({ release, version }) => hasAllAssets(release, requiredAssets(version)))
      ?.version ?? null;

  const macos = findFor((v) => [`Paseo-${v}-arm64.dmg`, `Paseo-${v}-x64.dmg`]);
  const windowsMatch = findNightlyWindowsRelease(candidates);
  const windows = windowsMatch?.version ?? null;
  const linux = findFor((v) => [
    "Paseo-x86_64.AppImage",
    `Paseo-${v}-amd64.deb`,
    `Paseo-${v}-x86_64.rpm`,
  ]);
  const android = findFor((v) => [`Paseo-${v}-android.apk`]);
  const gpuiMacos = findFor((v) => [gpuiMacosAsset(v)]);
  const gpuiLinux = findFor((v) => [gpuiLinuxAsset(v)]);
  const npm = record?.npm ?? null;
  const ios = record?.ios ?? null;

  const newest = macos ?? windows ?? linux ?? android ?? npm ?? ios;
  if (!newest) return null;

  const result: NightlyRelease = {
    newest,
    macos,
    windows,
    linux,
    npm,
    android,
    ios,
    gpuiMacos,
    gpuiLinux,
  };
  if (windowsMatch) {
    result.windowsX64Asset = windowsMatch.assets.x64;
    result.windowsArm64Asset = windowsMatch.assets.arm64;
  }
  return result;
}

export async function fetchNightlyRecordForVersion(
  version: string,
  fetchGitHub: typeof fetch,
  signal: AbortSignal,
): Promise<NightlyRelease | null> {
  const url = `${GITHUB_RELEASES_BASE}/download/v${version}/nightly.json`;
  const response = await fetchGitHub(url, {
    headers: { "User-Agent": "paseo-website" },
    signal,
    cf: { cacheEverything: true, cacheTtl: 60, cacheKey: `github-nightly-record:v${version}` },
  } as RequestInit);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`nightly record ${response.status}`);
  return parseNightlyRecord(await response.json());
}

export function nightlyDownloadUrls(release: NightlyRelease) {
  const file = (version: string | null, name: (version: string) => string) =>
    version === null ? null : `${GITHUB_RELEASES_BASE}/download/v${version}/${name(version)}`;
  let windowsExeArm64: string | null = null;
  if (release.windowsArm64Asset !== null) {
    windowsExeArm64 = file(
      release.windows,
      (v) => release.windowsArm64Asset ?? `Paseo-Setup-${v}-arm64.exe`,
    );
  }
  return {
    macAppleSilicon: file(release.macos, (v) => `Paseo-${v}-arm64.dmg`),
    macIntel: file(release.macos, (v) => `Paseo-${v}-x64.dmg`),
    windowsExeX64: file(
      release.windows,
      (v) => release.windowsX64Asset ?? `Paseo-Setup-${v}-x64.exe`,
    ),
    windowsExeArm64,
    // Unversioned filename matches Stable so electron-updater replaces the
    // installed AppImage in place and preserves shortcuts and CLI symlinks.
    linuxAppImage: file(release.linux, () => "Paseo-x86_64.AppImage"),
    linuxDeb: file(release.linux, (v) => `Paseo-${v}-amd64.deb`),
    linuxRpm: file(release.linux, (v) => `Paseo-${v}-x86_64.rpm`),
    androidApk: file(release.android, (v) => `Paseo-${v}-android.apk`),
    gpuiMacAppleSilicon: file(release.gpuiMacos, gpuiMacosAsset),
    gpuiLinuxX64: file(release.gpuiLinux, gpuiLinuxAsset),
  };
}
