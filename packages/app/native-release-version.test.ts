import { afterEach, describe, expect, it } from "vitest";

const easConfig = require("./eas.json");
const loadAppConfig = require("./app.config");
const {
  FDROID_ABI_VERSION_CODE_SUFFIXES,
  NIGHTLY_IOS_APP_VERSION,
  getAppConfigVersion,
  getFdroidVersionCodes,
  getNativeReleaseVersion,
  getNightlyNativeBuildNumber,
} = require("./native-release-version");

const MANAGED_ENV_KEYS = [
  "APP_VARIANT",
  "PASEO_FDROID_BUILD",
  "PASEO_IOS_NIGHTLY",
  "PASEO_ANDROID_NIGHTLY",
  "PASEO_NIGHTLY_VERSION",
  "PASEO_NIGHTLY_COMMIT",
  "GOOGLE_SERVICES_FILE_PROD",
  "GOOGLE_SERVICES_FILE_NIGHTLY",
] as const;

const originalEnv = Object.fromEntries(MANAGED_ENV_KEYS.map((key) => [key, process.env[key]]));

function withEnv(
  overrides: Partial<Record<(typeof MANAGED_ENV_KEYS)[number], string | undefined>>,
) {
  for (const key of MANAGED_ENV_KEYS) {
    if (!(key in overrides)) {
      continue;
    }
    const value = overrides[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

afterEach(() => {
  for (const key of MANAGED_ENV_KEYS) {
    const value = originalEnv[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

describe("native release version", () => {
  it("reserves the final iOS build slot for a stable release", () => {
    expect(getNativeReleaseVersion("0.2.6")).toEqual({
      appVersion: "0.2.6",
      androidVersionCode: 2006,
      iosBuildNumber: "2006999",
    });
  });

  it("gives each beta a unique iOS build slot under the stable app version", () => {
    expect(getNativeReleaseVersion("0.2.6-beta.2")).toEqual({
      appVersion: "0.2.6",
      androidVersionCode: 2006,
      iosBuildNumber: "2006002",
    });
  });

  it("rejects beta numbers that consume the stable iOS build slot", () => {
    expect(() => getNativeReleaseVersion("0.2.6-beta.999")).toThrow(
      "iOS beta number must be between 1 and 998",
    );
  });

  it("derives one F-Droid version code per published ABI", () => {
    expect(FDROID_ABI_VERSION_CODE_SUFFIXES).toEqual({
      "armeabi-v7a": 1,
      "arm64-v8a": 2,
      x86: 3,
      x86_64: 4,
    });
    expect(getFdroidVersionCodes("0.5.0")).toEqual([
      { abi: "armeabi-v7a", versionCode: 50001 },
      { abi: "arm64-v8a", versionCode: 50002 },
      { abi: "x86", versionCode: 50003 },
      { abi: "x86_64", versionCode: 50004 },
    ]);
  });

  it("gives Stable and Beta app configs their native build numbers", () => {
    expect(getAppConfigVersion("0.2.6")).toEqual({
      version: "0.2.6",
      native: { appVersion: "0.2.6", androidVersionCode: 2006, iosBuildNumber: "2006999" },
    });
    expect(getAppConfigVersion("0.2.6-beta.2")).toEqual({
      version: "0.2.6",
      native: { appVersion: "0.2.6", androidVersionCode: 2006, iosBuildNumber: "2006002" },
    });
  });

  it("names a Nightly app config by its own version and takes no native build number", () => {
    expect(getAppConfigVersion("0.21.4-nightly.20261214.1")).toEqual({
      version: "0.21.4-nightly.20261214.1",
      native: null,
    });
  });

  it("still rejects versions that are neither Stable, Beta nor Nightly", () => {
    expect(() => getAppConfigVersion("0.21.4-nightly.1")).toThrow(
      "Cannot derive native release version from unsupported version",
    );
    expect(() => getAppConfigVersion("0.21.4-nightly.20261214.0")).toThrow(
      "Cannot derive native release version from unsupported version",
    );
    expect(() => getNativeReleaseVersion("0.21.4-nightly.20261214.1")).toThrow(
      "Cannot derive native release version from unsupported version",
    );
  });

  it("reserves minor version 999 for iOS Nightly builds", () => {
    expect(NIGHTLY_IOS_APP_VERSION).toBe("0.999.0");
    expect(() => getNativeReleaseVersion("0.999.0")).toThrow(/999.*reserved/i);
    expect(() => getNativeReleaseVersion("0.999.1-beta.1")).toThrow(/999.*reserved/i);
    expect(() => getNativeReleaseVersion("1.999.0")).toThrow(/999.*reserved/i);
    expect(getNativeReleaseVersion("0.998.999")).toEqual({
      appVersion: "0.998.999",
      androidVersionCode: 998999,
      iosBuildNumber: "998999999",
    });
  });

  it("derives deterministic YYYYMMDDNN Nightly native build numbers and rejects N > 99", () => {
    expect(getNightlyNativeBuildNumber("0.21.4-nightly.20261214.1")).toBe(2026121401);
    expect(getNightlyNativeBuildNumber("0.21.4-nightly.20261214.99")).toBe(2026121499);
    expect(() => getNightlyNativeBuildNumber("0.21.4-nightly.20261214.100")).toThrow(
      /between 1 and 99/i,
    );
    expect(() => getNightlyNativeBuildNumber("0.21.4")).toThrow(/unsupported version/i);
  });

  it("builds app.config.js with native numbers for Stable and Beta and omits them for Web/Desktop Nightly", () => {
    const stable = loadAppConfig({ config: { version: "0.21.4" } });
    expect(stable.version).toBe("0.21.4");
    expect(stable.ios.buildNumber).toBe("21004999");
    expect(stable.android.versionCode).toBe(21004);
    expect(stable.extra.nightlyVersion).toBeUndefined();
    expect(stable.extra.nightlyCommit).toBeUndefined();

    const beta = loadAppConfig({ config: { version: "0.21.4-beta.2" } });
    expect(beta.version).toBe("0.21.4");
    expect(beta.ios.buildNumber).toBe("21004002");
    expect(beta.android.versionCode).toBe(21004);

    const nightly = loadAppConfig({ config: { version: "0.21.4-nightly.20261214.1" } });
    expect(nightly.version).toBe("0.21.4-nightly.20261214.1");
    expect(nightly.ios.buildNumber).toBeUndefined();
    expect(nightly.android.versionCode).toBeUndefined();
  });

  it("builds iOS Nightly app.config.js with pinned 0.999.0 version, YYYYMMDDNN build number, and shared sh.paseo bundle ID", () => {
    withEnv({
      PASEO_IOS_NIGHTLY: "1",
      PASEO_NIGHTLY_VERSION: "0.21.4-nightly.20261214.2",
      PASEO_NIGHTLY_COMMIT: "428d938735f8abcdef0123456789abcdef012345",
    });

    const iosNightly = loadAppConfig({ config: { version: "0.21.3" } });
    expect(iosNightly.name).toBe("Paseo");
    expect(iosNightly.version).toBe("0.999.0");
    expect(iosNightly.ios.bundleIdentifier).toBe("sh.paseo");
    expect(iosNightly.ios.buildNumber).toBe("2026121402");
    expect(iosNightly.android.versionCode).toBeUndefined();
    expect(iosNightly.extra.nightlyVersion).toBe("0.21.4-nightly.20261214.2");
    expect(iosNightly.extra.nightlyCommit).toBe("428d938735f8abcdef0123456789abcdef012345");
  });

  it("supports iOS Nightly from a stamped package version when PASEO_NIGHTLY_VERSION is unset", () => {
    withEnv({
      PASEO_IOS_NIGHTLY: "1",
      PASEO_NIGHTLY_VERSION: undefined,
      PASEO_NIGHTLY_COMMIT: undefined,
    });

    const iosNightly = loadAppConfig({ config: { version: "0.21.4-nightly.20261214.3" } });
    expect(iosNightly.version).toBe("0.999.0");
    expect(iosNightly.ios.buildNumber).toBe("2026121403");
    expect(iosNightly.extra.nightlyVersion).toBe("0.21.4-nightly.20261214.3");
  });

  it("builds Android Nightly app.config.js with sh.paseo.nightly, Paseo Nightly name, YYYYMMDDNN versionCode, and optional Firebase file", () => {
    withEnv({
      PASEO_ANDROID_NIGHTLY: "1",
      PASEO_NIGHTLY_VERSION: "0.21.4-nightly.20261214.1",
      PASEO_NIGHTLY_COMMIT: "428d938735f8",
      GOOGLE_SERVICES_FILE_PROD: "/tmp/prod-google-services.json",
      GOOGLE_SERVICES_FILE_NIGHTLY: undefined,
    });

    const withoutFirebase = loadAppConfig({ config: { version: "0.21.3" } });
    expect(withoutFirebase.name).toBe("Paseo Nightly");
    expect(withoutFirebase.version).toBe("0.21.4-nightly.20261214.1");
    expect(withoutFirebase.android.package).toBe("sh.paseo.nightly");
    expect(withoutFirebase.android.versionCode).toBe(2026121401);
    expect(withoutFirebase.android.googleServicesFile).toBeUndefined();
    expect(withoutFirebase.ios.buildNumber).toBeUndefined();
    expect(withoutFirebase.extra.nightlyVersion).toBe("0.21.4-nightly.20261214.1");
    expect(withoutFirebase.extra.nightlyCommit).toBe("428d938735f8");

    withEnv({ GOOGLE_SERVICES_FILE_NIGHTLY: "/tmp/nightly-google-services.json" });
    const withFirebase = loadAppConfig({ config: { version: "0.21.3" } });
    expect(withFirebase.android.googleServicesFile).toBe("/tmp/nightly-google-services.json");
  });

  it("rejects conflicting or non-nightly mobile Nightly env flags", () => {
    withEnv({
      PASEO_IOS_NIGHTLY: "1",
      PASEO_ANDROID_NIGHTLY: "1",
      PASEO_NIGHTLY_VERSION: "0.21.4-nightly.20261214.1",
    });
    expect(() => loadAppConfig({ config: { version: "0.21.3" } })).toThrow(/mutually exclusive/i);

    withEnv({
      PASEO_IOS_NIGHTLY: "1",
      PASEO_ANDROID_NIGHTLY: undefined,
      PASEO_NIGHTLY_VERSION: undefined,
    });
    expect(() => loadAppConfig({ config: { version: "0.21.3" } })).toThrow(/unsupported version/i);
  });

  it("keeps F-Droid build config untouched", () => {
    withEnv({ PASEO_FDROID_BUILD: "1" });
    const fdroid = loadAppConfig({ config: { version: "0.21.4" } });
    expect(fdroid.version).toBe("0.21.4");
    expect(fdroid.android.package).toBe("sh.paseo");
    expect(fdroid.android.versionCode).toBe(21004);
    expect(fdroid.extra.fdroidBuild).toBe(true);
  });

  it("configures nightly-ios and nightly-apk EAS build profiles with local app version source", () => {
    expect(easConfig.cli.appVersionSource).toBe("local");
    expect(easConfig.build["nightly-ios"]).toMatchObject({
      extends: "production",
      environment: "production",
      env: {
        APP_VARIANT: "production",
        PASEO_IOS_NIGHTLY: "1",
      },
    });
    expect(easConfig.build["nightly-apk"]).toMatchObject({
      extends: "production-apk",
      environment: "production",
    });
    expect(easConfig.build["nightly-apk"].env).toEqual({
      PASEO_ANDROID_NIGHTLY: "1",
    });
  });
});
