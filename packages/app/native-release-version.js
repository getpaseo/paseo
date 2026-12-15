const versionPattern = /^(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+))?$/;
// Matches NIGHTLY_VERSION_SOURCE in scripts/release-version-utils.mjs.
const nightlyVersionPattern = /^(\d+)\.(\d+)\.(\d+)-nightly\.(\d{8})\.([1-9]\d*)$/;
const stableIosBuildSlot = 999;
const NIGHTLY_IOS_RESERVED_MINOR = 999;
const NIGHTLY_IOS_APP_VERSION = "0.999.0";
const MAX_NIGHTLY_DAILY_BUILD = 99;
const FDROID_ABI_VERSION_CODE_SUFFIXES = {
  "armeabi-v7a": 1,
  "arm64-v8a": 2,
  x86: 3,
  x86_64: 4,
};

function getNativeReleaseVersion(version) {
  const match = versionPattern.exec(version);
  if (!match) {
    throw new Error(`Cannot derive native release version from unsupported version: ${version}`);
  }

  const [, majorText, minorText, patchText, betaText] = match;
  const major = Number(majorText);
  const minor = Number(minorText);
  const patch = Number(patchText);
  const betaNumber = betaText === undefined ? null : Number(betaText);

  if (minor === NIGHTLY_IOS_RESERVED_MINOR) {
    throw new Error(`Minor version 999 is reserved for iOS Nightly builds: ${version}`);
  }
  if (minor > 999 || patch > 999) {
    throw new Error(`Cannot derive collision-free native version from: ${version}`);
  }
  if (betaNumber !== null && (betaNumber < 1 || betaNumber >= stableIosBuildSlot)) {
    throw new Error(`iOS beta number must be between 1 and 998: ${version}`);
  }

  const versionCode = major * 1_000_000 + minor * 1_000 + patch;
  if (
    !Number.isSafeInteger(versionCode) ||
    versionCode <= 0 ||
    versionCode * 10 + 9 > 2_100_000_000
  ) {
    throw new Error(`Derived Android versionCode is out of range: ${versionCode}`);
  }

  const iosBuildSlot = betaNumber ?? stableIosBuildSlot;
  const iosBuildNumber = versionCode * 1_000 + iosBuildSlot;
  if (!Number.isSafeInteger(iosBuildNumber)) {
    throw new Error(`Derived iOS buildNumber is out of range: ${iosBuildNumber}`);
  }

  return {
    appVersion: `${major}.${minor}.${patch}`,
    androidVersionCode: versionCode,
    iosBuildNumber: String(iosBuildNumber),
  };
}

/**
 * Deterministic Nightly native build number YYYYMMDDNN derived from
 * X.Y.Z-nightly.YYYYMMDD.N (1 <= N <= 99). Shared by iOS CFBundleVersion
 * and Android versionCode so same-day builds stay monotonic and unique.
 */
function getNightlyNativeBuildNumber(version) {
  const match = nightlyVersionPattern.exec(typeof version === "string" ? version.trim() : "");
  if (!match) {
    throw new Error(
      `Cannot derive Nightly native build number from unsupported version: ${version}`,
    );
  }

  const [, , , , dateText, buildText] = match;
  const dailyBuild = Number(buildText);
  if (!Number.isInteger(dailyBuild) || dailyBuild < 1 || dailyBuild > MAX_NIGHTLY_DAILY_BUILD) {
    throw new Error(
      `Nightly daily build number must be between 1 and ${MAX_NIGHTLY_DAILY_BUILD}: ${version}`,
    );
  }

  const buildNumber = Number(dateText) * 100 + dailyBuild;
  if (!Number.isSafeInteger(buildNumber) || buildNumber <= 0 || buildNumber > 2_100_000_000) {
    throw new Error(`Derived Nightly native build number is out of range: ${buildNumber}`);
  }
  return buildNumber;
}

/**
 * The version the Expo config declares.
 * - Stable and Beta carry their native build numbers.
 * - Web/Desktop Nightly exports keep the full Nightly version and omit native build numbers.
 * - Mobile Nightlies (`iosNightly` / `androidNightly`) derive YYYYMMDDNN for their target platform;
 *   iOS pins marketing version `0.999.0` while Android uses the Nightly version directly.
 */
function getAppConfigVersion(version, { iosNightly = false, androidNightly = false } = {}) {
  if (iosNightly && androidNightly) {
    throw new Error("PASEO_IOS_NIGHTLY and PASEO_ANDROID_NIGHTLY are mutually exclusive.");
  }

  if (iosNightly) {
    const buildNumber = getNightlyNativeBuildNumber(version);
    return {
      version: NIGHTLY_IOS_APP_VERSION,
      native: {
        appVersion: NIGHTLY_IOS_APP_VERSION,
        androidVersionCode: null,
        iosBuildNumber: String(buildNumber),
      },
      nightlyVersion: version.trim(),
    };
  }

  if (androidNightly) {
    const buildNumber = getNightlyNativeBuildNumber(version);
    const trimmed = version.trim();
    return {
      version: trimmed,
      native: {
        appVersion: trimmed,
        androidVersionCode: buildNumber,
        iosBuildNumber: null,
      },
      nightlyVersion: trimmed,
    };
  }

  if (nightlyVersionPattern.test(version)) {
    return { version, native: null };
  }
  const native = getNativeReleaseVersion(version);
  return { version: native.appVersion, native };
}

function getFdroidVersionCodes(version) {
  const { androidVersionCode } = getNativeReleaseVersion(version);
  return Object.entries(FDROID_ABI_VERSION_CODE_SUFFIXES).map(([abi, suffix]) => ({
    abi,
    versionCode: androidVersionCode * 10 + suffix,
  }));
}

module.exports = {
  FDROID_ABI_VERSION_CODE_SUFFIXES,
  NIGHTLY_IOS_APP_VERSION,
  getAppConfigVersion,
  getFdroidVersionCodes,
  getNativeReleaseVersion,
  getNightlyNativeBuildNumber,
};
