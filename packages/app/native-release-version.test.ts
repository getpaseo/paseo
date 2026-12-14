import { describe, expect, it } from "vitest";

const loadAppConfig = require("./app.config");
const {
  FDROID_ABI_VERSION_CODE_SUFFIXES,
  getAppConfigVersion,
  getFdroidVersionCodes,
  getNativeReleaseVersion,
} = require("./native-release-version");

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

  it("builds app.config.js with native numbers for Stable and Beta and omits them for Nightly", () => {
    const stable = loadAppConfig({ config: { version: "0.21.4" } });
    expect(stable.version).toBe("0.21.4");
    expect(stable.ios.buildNumber).toBe("21004999");
    expect(stable.android.versionCode).toBe(21004);

    const beta = loadAppConfig({ config: { version: "0.21.4-beta.2" } });
    expect(beta.version).toBe("0.21.4");
    expect(beta.ios.buildNumber).toBe("21004002");
    expect(beta.android.versionCode).toBe(21004);

    const nightly = loadAppConfig({ config: { version: "0.21.4-nightly.20261214.1" } });
    expect(nightly.version).toBe("0.21.4-nightly.20261214.1");
    expect(nightly.ios.buildNumber).toBeUndefined();
    expect(nightly.android.versionCode).toBeUndefined();
  });
});
