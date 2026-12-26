import { Platform } from "react-native";
import Constants from "expo-constants";
import { isNightlyVersion } from "@getpaseo/protocol/release-track";
import appPackage from "../../package.json";

export interface AppVersionSource {
  packageVersion?: unknown;
  expoConfig?: {
    version?: unknown;
    ios?: { buildNumber?: unknown } | null;
    android?: { versionCode?: unknown } | null;
    extra?: Record<string, unknown> | null;
  } | null;
  manifest?: { version?: unknown } | null;
  platformOs?: string;
}

function toVersionOrNull(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }

  return trimmed;
}

function toBuildNumberOrNull(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return String(Math.trunc(value));
  }
  return toVersionOrNull(value);
}

function getDefaultSource(): AppVersionSource {
  return {
    packageVersion: appPackage?.version,
    expoConfig: Constants.expoConfig as AppVersionSource["expoConfig"],
    manifest: (Constants as unknown as { manifest?: { version?: unknown } }).manifest,
    platformOs: Platform.OS,
  };
}

export function resolveAppVersion(source: AppVersionSource = getDefaultSource()): string | null {
  const nightlyVersion = toVersionOrNull(source.expoConfig?.extra?.nightlyVersion);
  if (nightlyVersion) {
    return nightlyVersion;
  }

  const packageVersion = toVersionOrNull(source.packageVersion);
  if (packageVersion) {
    return packageVersion;
  }

  const expoVersion = toVersionOrNull(source.expoConfig?.version);
  if (expoVersion) {
    return expoVersion;
  }

  const manifestVersion = toVersionOrNull(source.manifest?.version);
  if (manifestVersion) {
    return manifestVersion;
  }

  return null;
}

/**
 * Formats the short commit and native build identifier shown under Settings -> About
 * when running a Nightly build (e.g. `428d938 · 0.999.0 (2026121401)` on iOS or
 * `428d938 · build 2026121401` on Android). Returns null for Stable/Beta builds.
 */
export function formatNightlyBuildDetails(
  source: AppVersionSource = getDefaultSource(),
): string | null {
  const appVersion = resolveAppVersion(source);
  if (!appVersion || !isNightlyVersion(appVersion)) {
    return null;
  }

  const parts: string[] = [];
  const nightlyCommit = toVersionOrNull(source.expoConfig?.extra?.nightlyCommit);
  if (nightlyCommit) {
    parts.push(nightlyCommit.slice(0, 7));
  }

  if (source.platformOs === "ios") {
    const iosBuild = toBuildNumberOrNull(source.expoConfig?.ios?.buildNumber);
    const expoVersion = toVersionOrNull(source.expoConfig?.version);
    if (iosBuild) {
      parts.push(expoVersion ? `${expoVersion} (${iosBuild})` : `(${iosBuild})`);
    }
  } else if (source.platformOs === "android") {
    const androidCode = toBuildNumberOrNull(source.expoConfig?.android?.versionCode);
    if (androidCode) {
      parts.push(`build ${androidCode}`);
    }
  }

  return parts.length > 0 ? parts.join(" · ") : null;
}
