import { describe, expect, it } from "vitest";
import {
  isNightlyRelease,
  nightlyChangesUrl,
  nightlyDownloadUrls,
  type NightlyGitHubRelease,
  parseNightlyRecord,
  selectNightlyRelease,
} from "./nightly-release";

function nightly(version: string, platforms: string[]) {
  return {
    version,
    commit: "a".repeat(40),
    platforms: Object.fromEntries(
      platforms.map((platform) => [platform, { availableAt: "2026-12-14T05:40:00.000Z" }]),
    ),
  };
}

function githubNightly(
  version: string,
  {
    desktop = true,
    android = true,
    gpuiMacos = false,
    gpuiLinux = false,
    prerelease = true,
    draft = false,
  }: {
    desktop?: boolean;
    android?: boolean;
    gpuiMacos?: boolean;
    gpuiLinux?: boolean;
    prerelease?: boolean;
    draft?: boolean;
  } = {},
): NightlyGitHubRelease {
  const assets: { name: string }[] = [];
  if (desktop) {
    assets.push(
      { name: `Paseo-${version}-arm64.dmg` },
      { name: `Paseo-${version}-x64.dmg` },
      { name: `Paseo-Setup-${version}-x64.exe` },
      { name: `Paseo-Setup-${version}-arm64.exe` },
      { name: "Paseo-x86_64.AppImage" },
      { name: `Paseo-${version}-amd64.deb` },
      { name: `Paseo-${version}-x86_64.rpm` },
    );
  }
  if (android) {
    assets.push({ name: `Paseo-${version}-android.apk` });
  }
  if (gpuiMacos) {
    assets.push({ name: `Paseo-GPUI-NATIVE-EXPERIMENTAL-macOS-arm64-${version}.dmg` });
  }
  if (gpuiLinux) {
    assets.push({ name: `Paseo-GPUI-NATIVE-EXPERIMENTAL-Linux-x64-${version}.tar.gz` });
  }
  return { tag_name: `v${version}`, assets, prerelease, draft };
}

describe("selectNightlyRelease", () => {
  it("resolves per-Nightly v<version> releases, falls back per platform, and builds per-tag URLs", () => {
    const record = parseNightlyRecord({
      schemaVersion: 1,
      nightlies: [
        nightly("0.21.5-nightly.20261215.1", ["macos", "windows", "linux", "npm", "ios"]),
        nightly("0.21.4-nightly.20261214.1", ["macos", "windows", "linux", "npm", "android"]),
      ],
    });
    const release = selectNightlyRelease(
      [
        { tag_name: "v0.21.4", assets: [], prerelease: false, draft: false },
        githubNightly("0.21.5-nightly.20261216.1", { draft: true }),
        githubNightly("0.21.5-nightly.20261215.1", { desktop: true, android: false }),
        githubNightly("0.21.4-nightly.20261214.1", { desktop: true, android: true }),
      ],
      record,
    );

    expect(release).toEqual({
      newest: "0.21.5-nightly.20261215.1",
      macos: "0.21.5-nightly.20261215.1",
      windows: "0.21.5-nightly.20261215.1",
      linux: "0.21.5-nightly.20261215.1",
      npm: "0.21.5-nightly.20261215.1",
      android: "0.21.4-nightly.20261214.1",
      ios: "0.21.5-nightly.20261215.1",
      gpuiMacos: null,
      gpuiLinux: null,
      windowsX64Asset: "Paseo-Setup-0.21.5-nightly.20261215.1-x64.exe",
      windowsArm64Asset: "Paseo-Setup-0.21.5-nightly.20261215.1-arm64.exe",
    });
    expect(isNightlyRelease(release)).toBe(true);
    expect(nightlyChangesUrl(release!.newest)).toBe(
      "https://github.com/getpaseo/paseo/releases/tag/v0.21.5-nightly.20261215.1",
    );
    expect(nightlyDownloadUrls(release!)).toEqual({
      macAppleSilicon:
        "https://github.com/getpaseo/paseo/releases/download/v0.21.5-nightly.20261215.1/Paseo-0.21.5-nightly.20261215.1-arm64.dmg",
      macIntel:
        "https://github.com/getpaseo/paseo/releases/download/v0.21.5-nightly.20261215.1/Paseo-0.21.5-nightly.20261215.1-x64.dmg",
      windowsExeX64:
        "https://github.com/getpaseo/paseo/releases/download/v0.21.5-nightly.20261215.1/Paseo-Setup-0.21.5-nightly.20261215.1-x64.exe",
      windowsExeArm64:
        "https://github.com/getpaseo/paseo/releases/download/v0.21.5-nightly.20261215.1/Paseo-Setup-0.21.5-nightly.20261215.1-arm64.exe",
      linuxAppImage:
        "https://github.com/getpaseo/paseo/releases/download/v0.21.5-nightly.20261215.1/Paseo-x86_64.AppImage",
      linuxDeb:
        "https://github.com/getpaseo/paseo/releases/download/v0.21.5-nightly.20261215.1/Paseo-0.21.5-nightly.20261215.1-amd64.deb",
      linuxRpm:
        "https://github.com/getpaseo/paseo/releases/download/v0.21.5-nightly.20261215.1/Paseo-0.21.5-nightly.20261215.1-x86_64.rpm",
      androidApk:
        "https://github.com/getpaseo/paseo/releases/download/v0.21.4-nightly.20261214.1/Paseo-0.21.4-nightly.20261214.1-android.apk",
      gpuiMacAppleSilicon: null,
      gpuiLinuxX64: null,
    });
  });

  it("offers the newest native build of each platform, even from an older Nightly", () => {
    const release = selectNightlyRelease([
      githubNightly("0.21.5-nightly.20261216.1"),
      githubNightly("0.21.5-nightly.20261215.1", { gpuiMacos: true }),
      githubNightly("0.21.5-nightly.20261214.1", { gpuiMacos: true, gpuiLinux: true }),
    ]);

    expect(release).toMatchObject({
      newest: "0.21.5-nightly.20261216.1",
      gpuiMacos: "0.21.5-nightly.20261215.1",
      gpuiLinux: "0.21.5-nightly.20261214.1",
    });
    expect(isNightlyRelease(release)).toBe(true);
    expect(nightlyDownloadUrls(release!)).toMatchObject({
      gpuiMacAppleSilicon:
        "https://github.com/getpaseo/paseo/releases/download/v0.21.5-nightly.20261215.1/Paseo-GPUI-NATIVE-EXPERIMENTAL-macOS-arm64-0.21.5-nightly.20261215.1.dmg",
      gpuiLinuxX64:
        "https://github.com/getpaseo/paseo/releases/download/v0.21.5-nightly.20261214.1/Paseo-GPUI-NATIVE-EXPERIMENTAL-Linux-x64-0.21.5-nightly.20261214.1.tar.gz",
    });
  });

  it("still resolves desktop and Android when nightly.json is unavailable", () => {
    const release = selectNightlyRelease([githubNightly("0.21.5-nightly.20261215.1")], null);

    expect(release).toEqual({
      newest: "0.21.5-nightly.20261215.1",
      macos: "0.21.5-nightly.20261215.1",
      windows: "0.21.5-nightly.20261215.1",
      linux: "0.21.5-nightly.20261215.1",
      npm: null,
      android: "0.21.5-nightly.20261215.1",
      ios: null,
      gpuiMacos: null,
      gpuiLinux: null,
      windowsX64Asset: "Paseo-Setup-0.21.5-nightly.20261215.1-x64.exe",
      windowsArm64Asset: "Paseo-Setup-0.21.5-nightly.20261215.1-arm64.exe",
    });
  });

  it("supports the combined universal Windows NSIS installer when split executables are absent", () => {
    const version = "0.21.5-nightly.20261215.1";
    const release = selectNightlyRelease(
      [
        {
          tag_name: `v${version}`,
          prerelease: true,
          draft: false,
          assets: [
            { name: `Paseo-${version}-arm64.dmg` },
            { name: `Paseo-${version}-x64.dmg` },
            { name: `Paseo-Setup-${version}.exe` },
            { name: "Paseo-x86_64.AppImage" },
            { name: `Paseo-${version}-amd64.deb` },
            { name: `Paseo-${version}-x86_64.rpm` },
          ],
        },
      ],
      null,
    );

    expect(release?.windows).toBe(version);
    expect(release?.windowsX64Asset).toBe(`Paseo-Setup-${version}.exe`);
    expect(release?.windowsArm64Asset).toBe(`Paseo-Setup-${version}.exe`);
    expect(isNightlyRelease(release)).toBe(true);
    const urls = nightlyDownloadUrls(release!);
    expect(urls.windowsExeX64).toBe(
      `https://github.com/getpaseo/paseo/releases/download/v${version}/Paseo-Setup-${version}.exe`,
    );
    expect(urls.windowsExeArm64).toBe(
      `https://github.com/getpaseo/paseo/releases/download/v${version}/Paseo-Setup-${version}.exe`,
    );
  });

  it("returns null before any Nightly prerelease has published", () => {
    expect(
      selectNightlyRelease([
        { tag_name: "v0.21.4", assets: [], prerelease: false, draft: false },
        { tag_name: "v0.21.5-beta.1", assets: [], prerelease: true, draft: false },
        githubNightly("0.21.5-nightly.20261215.1", { draft: true }),
      ]),
    ).toBeNull();
  });
});

describe("parseNightlyRecord", () => {
  it("treats pendingPlatforms.ios as unavailable while keeping published platforms available", () => {
    const release = parseNightlyRecord({
      schemaVersion: 1,
      nightlies: [
        {
          ...nightly("0.21.5-nightly.20261215.1", ["macos", "windows", "linux", "npm", "android"]),
          pendingPlatforms: {
            ios: {
              appVersion: "0.999.0",
              buildNumber: "2026121501",
              submittedAt: "2026-12-15T05:30:00.000Z",
            },
          },
        },
      ],
    });

    expect(release).toEqual({
      newest: "0.21.5-nightly.20261215.1",
      macos: "0.21.5-nightly.20261215.1",
      windows: "0.21.5-nightly.20261215.1",
      linux: "0.21.5-nightly.20261215.1",
      npm: "0.21.5-nightly.20261215.1",
      android: "0.21.5-nightly.20261215.1",
      ios: null,
      gpuiMacos: null,
      gpuiLinux: null,
    });
    expect(nightlyDownloadUrls(release!).androidApk).toBe(
      "https://github.com/getpaseo/paseo/releases/download/v0.21.5-nightly.20261215.1/Paseo-0.21.5-nightly.20261215.1-android.apk",
    );
  });

  it("handles mobile-only Nightly availability for either Android or iOS", () => {
    const androidOnly = parseNightlyRecord({
      schemaVersion: 1,
      nightlies: [nightly("0.21.5-nightly.20261215.1", ["android"])],
    });
    expect(androidOnly).toEqual({
      newest: "0.21.5-nightly.20261215.1",
      macos: null,
      windows: null,
      linux: null,
      npm: null,
      android: "0.21.5-nightly.20261215.1",
      ios: null,
      gpuiMacos: null,
      gpuiLinux: null,
    });

    const iosOnly = parseNightlyRecord({
      schemaVersion: 1,
      nightlies: [nightly("0.21.5-nightly.20261215.1", ["ios"])],
    });
    expect(iosOnly).toEqual({
      newest: "0.21.5-nightly.20261215.1",
      macos: null,
      windows: null,
      linux: null,
      npm: null,
      android: null,
      ios: "0.21.5-nightly.20261215.1",
      gpuiMacos: null,
      gpuiLinux: null,
    });
    expect(nightlyDownloadUrls(iosOnly!).androidApk).toBeNull();
  });

  it("has no Nightly before the first one publishes or when the record is unreadable", () => {
    expect(parseNightlyRecord({ schemaVersion: 1, nightlies: [] })).toBeNull();
    expect(
      parseNightlyRecord({ nightlies: [nightly("0.21.4-nightly.20261215.1", [])] }),
    ).toBeNull();
    expect(parseNightlyRecord("not json")).toBeNull();
    expect(
      isNightlyRelease({
        newest: "0.21.4-nightly.20261214.1",
        macos: "0.21.4-nightly.20261214.1",
        windows: null,
        linux: null,
        npm: null,
      }),
    ).toBe(false);
  });
});
