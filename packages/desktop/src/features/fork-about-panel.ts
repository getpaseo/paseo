import type { AboutPanelOptionsOptions } from "electron";

export const DESKTOP_FORK_BUILD = "djbclark fork 15";

/**
 * Formats Electron's native About panel options so the djbclark fork marker is
 * visible without mutating package.json / Info.plist SemVer comparisons.
 *
 * macOS renders `Version <applicationVersion> (<version>)`; non-macOS platforms
 * render only `<applicationVersion>`.
 */
export function forkAboutPanelOptions(
  appVersion: string,
  platform: NodeJS.Platform = process.platform,
): AboutPanelOptionsOptions {
  const version = appVersion.trim();
  if (platform === "darwin") {
    return {
      applicationVersion: version || DESKTOP_FORK_BUILD,
      version: DESKTOP_FORK_BUILD,
    };
  }
  return {
    applicationVersion: version ? `${version} · ${DESKTOP_FORK_BUILD}` : DESKTOP_FORK_BUILD,
  };
}
