export type AppReleaseChannel = "stable" | "nightly";

export type AppUpdateCheckIntent = "manual" | "automatic";

export interface AppUpdateCheckResult {
  hasUpdate: boolean;
  readyToInstall: boolean;
  currentVersion: string;
  latestVersion: string;
  releaseChannel: AppReleaseChannel;
  checkedAt: string;
  errorMessage: string | null;
}

export interface AppUpdateDownloadProgress {
  percent: number;
  bytesPerSecond: number;
  transferred: number;
  total: number;
}

export interface AppUpdateInstallResult {
  started: boolean;
  errorMessage: string | null;
}
