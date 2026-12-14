import { NIGHTLY_RELEASE_TAG } from "@getpaseo/protocol/release-track";
import type { AppReleaseChannel } from "./app-update-rollout.js";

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

/** The subset of electron-updater's AppUpdater surface needed to configure a feed. */
export interface ConfigurableAppUpdater {
  setFeedURL(options: AppUpdateFeed["provider"]): void;
  allowPrerelease: boolean;
  channel: string | null;
  allowDowngrade: boolean;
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

/**
 * Configures an electron-updater instance for `releaseChannel`.
 * Applies properties in the required order: setting `channel` enables
 * downgrades inside electron-updater, so `allowDowngrade = false` must follow.
 */
export function configureAppUpdateFeed(
  updater: ConfigurableAppUpdater,
  releaseChannel: AppReleaseChannel,
): void {
  const feed = resolveAppUpdateFeed(releaseChannel);
  updater.setFeedURL(feed.provider);
  // A Nightly build counts as a prerelease, which would make the GitHub reader
  // pick prereleases. Stable reads only the latest release.
  updater.allowPrerelease = false;
  // Setting the channel allows downgrades, so turn them off afterwards.
  updater.channel = feed.channel;
  updater.allowDowngrade = false;
}
