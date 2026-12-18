import { describe, expect, it } from "vitest";
import { isNightlyRelease, nightlyDownloadUrls, parseNightlyRecord } from "./nightly-release";

function nightly(version: string, platforms: string[]) {
  return {
    version,
    commit: "a".repeat(40),
    platforms: Object.fromEntries(
      platforms.map((platform) => [platform, { availableAt: "2026-12-14T05:40:00.000Z" }]),
    ),
  };
}

describe("parseNightlyRecord", () => {
  it("offers each platform its newest Nightly, so a failed platform keeps the previous one", () => {
    const release = parseNightlyRecord({
      schemaVersion: 1,
      nightlies: [
        nightly("0.21.5-nightly.20261215.1", ["macos", "linux", "npm", "android", "ios"]),
        nightly("0.21.4-nightly.20261214.1", ["macos", "windows", "linux", "npm", "android"]),
      ],
    });

    expect(release).toEqual({
      newest: "0.21.5-nightly.20261215.1",
      macos: "0.21.5-nightly.20261215.1",
      windows: "0.21.4-nightly.20261214.1",
      linux: "0.21.5-nightly.20261215.1",
      npm: "0.21.5-nightly.20261215.1",
      android: "0.21.5-nightly.20261215.1",
      ios: "0.21.5-nightly.20261215.1",
    });
    expect(isNightlyRelease(release)).toBe(true);
    expect(nightlyDownloadUrls(release!)).toMatchObject({
      macAppleSilicon:
        "https://github.com/getpaseo/paseo/releases/download/0.0.0-nightly/Paseo-0.21.5-nightly.20261215.1-arm64.dmg",
      windowsExeX64:
        "https://github.com/getpaseo/paseo/releases/download/0.0.0-nightly/Paseo-Setup-0.21.4-nightly.20261214.1-x64.exe",
      linuxAppImage:
        "https://github.com/getpaseo/paseo/releases/download/0.0.0-nightly/Paseo-nightly-x86_64.AppImage",
      androidApk:
        "https://github.com/getpaseo/paseo/releases/download/0.0.0-nightly/Paseo-0.21.5-nightly.20261215.1-android.apk",
    });
  });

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
    });
    expect(nightlyDownloadUrls(release!).androidApk).toBe(
      "https://github.com/getpaseo/paseo/releases/download/0.0.0-nightly/Paseo-0.21.5-nightly.20261215.1-android.apk",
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
    });
    expect(nightlyDownloadUrls(iosOnly!).androidApk).toBeNull();
  });

  it("skips a planned Nightly that has not published anywhere yet", () => {
    const release = parseNightlyRecord({
      nightlies: [
        nightly("0.21.4-nightly.20261215.1", []),
        nightly("0.21.4-nightly.20261214.1", ["linux"]),
      ],
    });

    expect(release?.newest).toBe("0.21.4-nightly.20261214.1");
    expect(release?.macos).toBeNull();
    expect(release?.android).toBeNull();
    expect(release?.ios).toBeNull();
    expect(nightlyDownloadUrls(release!).macAppleSilicon).toBeNull();
    expect(nightlyDownloadUrls(release!).androidApk).toBeNull();
  });

  it("has no Nightly before the first one publishes or when the record is unreadable", () => {
    expect(parseNightlyRecord({ schemaVersion: 1, nightlies: [] })).toBeNull();
    expect(
      parseNightlyRecord({ nightlies: [nightly("0.21.4-nightly.20261215.1", [])] }),
    ).toBeNull();
    expect(
      parseNightlyRecord({
        schemaVersion: 1,
        nightlies: [
          {
            ...nightly("0.21.4-nightly.20261215.1", []),
            pendingPlatforms: {
              ios: {
                appVersion: "0.999.0",
                buildNumber: "2026121501",
                submittedAt: "2026-12-15T05:30:00.000Z",
              },
            },
          },
        ],
      }),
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
