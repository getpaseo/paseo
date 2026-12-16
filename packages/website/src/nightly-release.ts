import { isNightlyVersion, NIGHTLY_RELEASE_TAG } from "@getpaseo/protocol/release-track";

const NIGHTLY_RELEASE_URL = `https://github.com/getpaseo/paseo/releases/download/${NIGHTLY_RELEASE_TAG}`;
const NIGHTLY_RECORD_URL = `${NIGHTLY_RELEASE_URL}/nightly.json`;
export const NIGHTLY_CHANGES_URL = `https://github.com/getpaseo/paseo/releases/tag/${NIGHTLY_RELEASE_TAG}`;
export const NIGHTLY_ISSUE_URL =
  "https://github.com/getpaseo/paseo/issues/new?template=bug-report.yml";

/**
 * The newest Nightly on each platform. A platform whose build failed keeps
 * offering its previous Nightly, so platforms can differ, and a platform with
 * no Nightly yet is null. scripts/nightly-release.mjs writes the record.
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
}

const PLATFORMS = ["macos", "windows", "linux", "npm", "android", "ios"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isVersion(value: unknown): value is string {
  return typeof value === "string" && isNightlyVersion(value);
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
  const headOf = (platform: (typeof PLATFORMS)[number]) =>
    nightlies.find((entry) => entry.platforms[platform] !== undefined)?.version ?? null;
  return {
    newest: newest.version,
    macos: headOf("macos"),
    windows: headOf("windows"),
    linux: headOf("linux"),
    npm: headOf("npm"),
    android: headOf("android"),
    ios: headOf("ios"),
  };
}

export function isNightlyRelease(value: unknown): value is NightlyRelease {
  if (!isRecord(value)) return false;
  return (
    isVersion(value.newest) &&
    PLATFORMS.every((platform) => value[platform] === null || isVersion(value[platform]))
  );
}

export async function fetchNightlyRelease(): Promise<NightlyRelease | null> {
  const response = await fetch(NIGHTLY_RECORD_URL, {
    headers: { "User-Agent": "paseo-website" },
    cf: { cacheEverything: true, cacheTtl: 60, cacheKey: "github-nightly-record" },
  } as RequestInit);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`nightly record ${response.status}`);
  return parseNightlyRecord(await response.json());
}

export function nightlyDownloadUrls(release: NightlyRelease) {
  const file = (version: string | null, name: (version: string) => string) =>
    version === null ? null : `${NIGHTLY_RELEASE_URL}/${name(version)}`;
  return {
    macAppleSilicon: file(release.macos, (v) => `Paseo-${v}-arm64.dmg`),
    macIntel: file(release.macos, (v) => `Paseo-${v}-x64.dmg`),
    windowsExeX64: file(release.windows, (v) => `Paseo-Setup-${v}-x64.exe`),
    windowsExeArm64: file(release.windows, (v) => `Paseo-Setup-${v}-arm64.exe`),
    // An unversioned copy of the newest Linux Nightly. electron-updater keeps an
    // installed AppImage's path only when its name has no version.
    linuxAppImage: file(release.linux, () => "Paseo-nightly-x86_64.AppImage"),
    linuxDeb: file(release.linux, (v) => `Paseo-${v}-amd64.deb`),
    linuxRpm: file(release.linux, (v) => `Paseo-${v}-x86_64.rpm`),
    androidApk: file(release.android, (v) => `Paseo-${v}-android.apk`),
  };
}
