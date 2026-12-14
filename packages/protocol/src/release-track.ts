// Paseo ships Stable releases and Nightlies. A Nightly version is the next
// Stable patch plus `-nightly.YYYYMMDD.N`, so semver orders it after the Stable
// it follows and before the Stable it leads to. scripts/release-version-utils.mjs
// owns the full release version grammar; clients only need to tell the two apart.

/**
 * Every Nightly is published to this one rolling GitHub prerelease. scripts/nightly-release.mjs
 * and packages/desktop/src/features/app-update-feed.ts keep their own copies.
 */
export const NIGHTLY_RELEASE_TAG = "0.0.0-nightly";

const NIGHTLY_VERSION = /^v?\d+\.\d+\.\d+-nightly\.\d{8}\.[1-9]\d*$/;

export function isNightlyVersion(version: string): boolean {
  return NIGHTLY_VERSION.test(version.trim());
}
