import type { AppReleaseChannel } from "./app-update-rollout.js";

/**
 * Every Nightly is published to this one rolling GitHub prerelease. It matches
 * NIGHTLY_RELEASE_TAG in scripts/nightly-release.mjs and @getpaseo/protocol. The tag is semver-shaped
 * with a custom prerelease channel, so the Beta updater shipped before Nightly
 * skips it and keeps finding Stable releases in the GitHub feed.
 */
const NIGHTLY_RELEASE_TAG = "0.0.0-nightly";
const REPOSITORY = { owner: "getpaseo", repo: "paseo" } as const;

/** Where an installed app looks for its next update. */
export interface AppUpdateFeed {
  /** The electron-updater provider options to read from. */
  provider:
    | { provider: "github"; owner: string; repo: string }
    | { provider: "generic"; url: string };
  /** The electron-updater channel. It names the manifest the app reads, like `nightly-mac.yml`. */
  channel: "latest" | "nightly";
}

/**
 * Stable reads the latest GitHub release, which never includes a prerelease.
 * Nightly reads the manifests on the rolling Nightly release. Neither allows a
 * downgrade, so switching from Nightly to Stable keeps the installed build
 * until a newer Stable ships.
 */
export function resolveAppUpdateFeed(releaseChannel: AppReleaseChannel): AppUpdateFeed {
  if (releaseChannel === "nightly") {
    return {
      provider: {
        provider: "generic",
        url: `https://github.com/${REPOSITORY.owner}/${REPOSITORY.repo}/releases/download/${NIGHTLY_RELEASE_TAG}`,
      },
      channel: "nightly",
    };
  }
  return {
    provider: { provider: "github", ...REPOSITORY },
    channel: "latest",
  };
}
