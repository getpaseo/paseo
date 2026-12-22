import { describe, expect, it } from "vitest";
import { formatNightlyBuildDetails, resolveAppVersion } from "./app-version";
import { buildBugReportUrl } from "./bug-report";

describe("app-version", () => {
  it("prefers expoConfig.extra.nightlyVersion over package.json and expoConfig.version on iOS Nightly", () => {
    const iosNightlySource = {
      packageVersion: "0.21.3",
      expoConfig: {
        version: "0.999.0",
        ios: { buildNumber: "2026121401" },
        extra: {
          nightlyVersion: "0.21.4-nightly.20261214.1",
          nightlyCommit: "428d938735f8abcdef0123456789abcdef012345",
        },
      },
      platformOs: "ios",
    };

    const resolved = resolveAppVersion(iosNightlySource);
    expect(resolved).toBe("0.21.4-nightly.20261214.1");
    expect(buildBugReportUrl(resolved)).toBe(
      "https://github.com/getpaseo/paseo/issues/new?template=bug-report.yml&paseo-version=0.21.4-nightly.20261214.1",
    );
    expect(formatNightlyBuildDetails(iosNightlySource)).toBe("428d938 · 0.999.0 (2026121401)");
  });

  it("reports Nightly version, short commit, and versionCode on Android Nightly", () => {
    const androidNightlySource = {
      packageVersion: "0.21.4-nightly.20261214.2",
      expoConfig: {
        version: "0.21.4-nightly.20261214.2",
        android: { versionCode: 2026121402 },
        extra: {
          nightlyVersion: "0.21.4-nightly.20261214.2",
          nightlyCommit: "abcdef1234567890",
        },
      },
      platformOs: "android",
    };

    expect(resolveAppVersion(androidNightlySource)).toBe("0.21.4-nightly.20261214.2");
    expect(formatNightlyBuildDetails(androidNightlySource)).toBe("abcdef1 · build 2026121402");
  });

  it("omits Nightly build details for Stable and Beta builds", () => {
    const stableSource = {
      packageVersion: "0.21.3",
      expoConfig: {
        version: "0.21.3",
        ios: { buildNumber: "21003999" },
        extra: {},
      },
      platformOs: "ios",
    };

    expect(resolveAppVersion(stableSource)).toBe("0.21.3");
    expect(formatNightlyBuildDetails(stableSource)).toBeNull();
  });

  it("handles Nightly builds without a commit SHA or without native build numbers", () => {
    expect(
      formatNightlyBuildDetails({
        packageVersion: "0.21.3",
        expoConfig: {
          version: "0.999.0",
          ios: { buildNumber: "2026121401" },
          extra: { nightlyVersion: "0.21.4-nightly.20261214.1" },
        },
        platformOs: "ios",
      }),
    ).toBe("0.999.0 (2026121401)");

    expect(
      formatNightlyBuildDetails({
        packageVersion: "0.21.4-nightly.20261214.1",
        expoConfig: {
          version: "0.21.4-nightly.20261214.1",
          extra: {},
        },
        platformOs: "web",
      }),
    ).toBeNull();
  });
});
